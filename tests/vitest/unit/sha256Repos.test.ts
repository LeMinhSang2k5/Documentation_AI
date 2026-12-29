import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const execFileMock = vi.fn();

vi.mock("node:child_process", () => ({
  execFile: (...args: unknown[]) => execFileMock(...args),
}));

import { analyzeRequestSchema } from "../../../src/api/schemas.js";
import {
  cloneGithubRepository,
  diffChangedFilesBetweenCommits,
  isCommitAncestor,
  resolveGithubBranchHeadCommit,
} from "../../../src/utils/gitClient.js";

type GitCallback = (err: Error | null, res?: { stdout: string; stderr: string }) => void;

const REPO = "https://github.com/example/sha256-repo";
const HEAD_256 = "c".repeat(64);
const OLD_256 = "d".repeat(64);
const HEAD_1 = "a".repeat(40);
const OLD_1 = "b".repeat(40);

/** Git giả: `head` là HEAD của nhánh main, `checkedOut` là commit sau khi checkout. */
function mockGit(head: string, checkedOut: string): void {
  execFileMock.mockImplementation((_cmd: string, args: string[], _opts: unknown, cb: GitCallback) => {
    if (args.includes("ls-remote")) {
      cb(null, { stdout: `${head}\trefs/heads/main\n`, stderr: "" });
    } else if (args.includes("rev-parse") && !args.includes("--abbrev-ref")) {
      cb(null, { stdout: `${checkedOut}\n`, stderr: "" });
    } else {
      cb(null, { stdout: "", stderr: "" });
    }
  });
}

const gitCalls = (): string[][] => execFileMock.mock.calls.map((call) => call[1] as string[]);

describe("Repo dùng SHA-256 (mã commit 64 ký tự)", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "docgen-sha256-"));
    execFileMock.mockReset();
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("schema nhận commit_sha 6-64 ký tự hex và từ chối giá trị khác", () => {
    const parse = (commit_sha: string) =>
      analyzeRequestSchema.safeParse({ repo_url: REPO, commit_sha }).success;
    expect(parse("abc123")).toBe(true);
    expect(parse(HEAD_1)).toBe(true);
    expect(parse(HEAD_256)).toBe(true);
    expect(parse("abc12")).toBe(false);
    expect(parse("c".repeat(65))).toBe(false);
    expect(parse("HEAD")).toBe(false);
  });

  it("đọc được commit mới nhất của nhánh", async () => {
    mockGit(HEAD_256, HEAD_256);
    expect(await resolveGithubBranchHeadCommit(REPO, "main")).toBe(HEAD_256);
  });

  it("commit cũ: tạo repo đúng định dạng SHA-256 rồi mới fetch", async () => {
    mockGit(HEAD_256, OLD_256);
    const out = await cloneGithubRepository(REPO, path.join(tmpDir, "old"), "main", OLD_256);
    expect(out.commitSha).toBe(OLD_256);
    expect(gitCalls().find((args) => args.includes("init"))).toContain("--object-format=sha256");
    expect(gitCalls().find((args) => args.includes("fetch"))).toContain(OLD_256);
  });

  it("repo SHA-1 vẫn được tạo theo định dạng SHA-1", async () => {
    mockGit(HEAD_1, OLD_1);
    await cloneGithubRepository(REPO, path.join(tmpDir, "sha1"), "main", OLD_1);
    expect(gitCalls().find((args) => args.includes("init"))).toContain("--object-format=sha1");
  });

  it("commit trùng HEAD của nhánh: clone bình thường", async () => {
    mockGit(HEAD_256, HEAD_256);
    const out = await cloneGithubRepository(REPO, path.join(tmpDir, "head"), "main", HEAD_256);
    expect(out.commitSha).toBe(HEAD_256);
    expect(gitCalls().some((args) => args.includes("clone"))).toBe(true);
  });

  it("so sánh hai commit để tái sử dụng tài liệu", async () => {
    execFileMock.mockImplementation((_cmd: string, args: string[], _opts: unknown, cb: GitCallback) =>
      cb(null, { stdout: args.includes("diff") ? "src/a.ts\n" : "", stderr: "" })
    );
    expect(await diffChangedFilesBetweenCommits(tmpDir, OLD_256, HEAD_256)).toEqual(["src/a.ts"]);
    expect(await isCommitAncestor(tmpDir, OLD_256, HEAD_256)).toBe(true);
  });
});
