import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const execFileMock = vi.fn();

vi.mock("node:child_process", () => ({
  execFile: (...args: unknown[]) => execFileMock(...args),
}));

import {
  cloneGithubRepository,
  diffChangedFilesBetweenCommits,
  DISABLED_GIT_HOOKS_PATH,
  resolveGithubBranchHeadCommit,
} from "../../../src/utils/gitClient.js";

describe("gitClient.cloneGithubRepository (TC-SEC-01, TC-SEC-02, TC-SEC-06)", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "docgen-gitclient-"));
    execFileMock.mockReset();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("Từ chối URL không an toàn trước khi gọi tiến trình git", async () => {
    await expect(
      cloneGithubRepository("http://localhost:8080/evil", path.join(tmpDir, "r1"))
    ).rejects.toThrow(/Unsupported or unsafe GitHub/i);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("Clone nông với -c core.symlinks=false, hỗ trợ fetch & checkout đúng commit_sha", async () => {
    execFileMock.mockImplementation(
      (
        _cmd: string,
        args: string[],
        _opts: unknown,
        cb: (err: Error | null, res?: { stdout: string; stderr: string }) => void
      ) => {
        if (args.includes("rev-parse") && args.includes("HEAD") && !args.includes("--abbrev-ref")) {
          const isSecond = execFileMock.mock.calls.filter((c) => (c[1] as string[]).includes("rev-parse")).length > 1;
          cb(null, { stdout: isSecond ? "abcdef1234567890\n" : "0000000000000000\n", stderr: "" });
          return;
        }
        if (args.includes("--abbrev-ref")) {
          cb(null, { stdout: "HEAD\n", stderr: "" });
          return;
        }
        cb(null, { stdout: "", stderr: "" });
      }
    );

    const out = await cloneGithubRepository(
      "https://github.com/example/sample-repo",
      path.join(tmpDir, "repo1"),
      "main",
      "abcdef12"
    );

    expect(out.branch).toBe("main");
    expect(out.commitSha).toBe("abcdef1234567890");
    // Xác minh lệnh clone luôn tắt core.symlinks, vô hiệu hóa hooks, chặn submodule & file:// và có `--` (SEC-04)
    const firstArgs = execFileMock.mock.calls[0]?.[1] as string[];
    const firstOpts = execFileMock.mock.calls[0]?.[2] as { env?: Record<string, string> };
    expect(firstArgs).toContain("core.symlinks=false");
    expect(firstArgs).toContain(`core.hooksPath=${DISABLED_GIT_HOOKS_PATH}`);
    expect(firstArgs).toContain("protocol.file.allow=never");
    expect(firstArgs).toContain("--no-recurse-submodules");
    expect(firstArgs).toContain("--branch");
    expect(firstArgs).toContain("--");
    expect(firstOpts.env?.GIT_TERMINAL_PROMPT).toBe("0");

    // Xác minh lệnh fetch & checkout commit_sha cũng áp dụng đầy đủ cờ chặn hooks/symlink/submodule
    const fetchCall = execFileMock.mock.calls.find((c) => (c[1] as string[]).includes("fetch"));
    const checkoutCall = execFileMock.mock.calls.find((c) => (c[1] as string[]).includes("checkout"));
    expect(fetchCall).toBeDefined();
    expect(checkoutCall).toBeDefined();
    expect(fetchCall![1] as string[]).toContain(`core.hooksPath=${DISABLED_GIT_HOOKS_PATH}`);
    expect(fetchCall![1] as string[]).toContain("--no-recurse-submodules");
    expect(checkoutCall![1] as string[]).toContain(`core.hooksPath=${DISABLED_GIT_HOOKS_PATH}`);
    expect(checkoutCall![1] as string[]).toContain("core.symlinks=false");
  });

  it("Tự fallback sang nhánh mặc định khi remote báo không tìm thấy nhánh yêu cầu, và ném lỗi thật khi lỗi mạng", async () => {
    let cloneAttempt = 0;
    execFileMock.mockImplementation(
      (
        _cmd: string,
        args: string[],
        _opts: unknown,
        cb: (err: Error | null, res?: { stdout: string; stderr: string }) => void
      ) => {
        if (args.includes("clone")) {
          cloneAttempt += 1;
          if (cloneAttempt === 1) {
            const err = Object.assign(new Error("fatal: Remote branch develop not found in upstream origin"), {
              stderr: "Remote branch develop not found in upstream origin",
            });
            cb(err);
            return;
          }
          cb(null, { stdout: "", stderr: "" });
          return;
        }
        if (args.includes("--abbrev-ref")) {
          cb(null, { stdout: "master\n", stderr: "" });
          return;
        }
        cb(null, { stdout: "998877665544\n", stderr: "" });
      }
    );

    const fallbackRes = await cloneGithubRepository(
      "https://github.com/example/sample-repo",
      path.join(tmpDir, "repo2"),
      "develop",
      null
    );
    expect(fallbackRes.branch).toBe("master");
    expect(fallbackRes.commitSha).toBe("998877665544");

    // Lệnh clone fallback nhánh mặc định cũng phải giữ đủ cờ chống submodule & git hooks (SEC-04)
    const fallbackCloneArgs = execFileMock.mock.calls[1]?.[1] as string[];
    expect(fallbackCloneArgs).toContain("--no-recurse-submodules");
    expect(fallbackCloneArgs).toContain(`core.hooksPath=${DISABLED_GIT_HOOKS_PATH}`);
    expect(fallbackCloneArgs).toContain("protocol.file.allow=never");

    // Lỗi mạng thật không được fallback mù quáng mà phải ném lỗi ngay
    execFileMock.mockImplementation(
      (_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null) => void) => {
        cb(new Error("fatal: unable to access repository: network unreachable"));
      }
    );
    await expect(
      cloneGithubRepository("https://github.com/example/sample-repo", path.join(tmpDir, "repo3"), "main")
    ).rejects.toThrow(/network unreachable/i);
  });

  it("Chịu lỗi an toàn khi commit_sha không tồn tại trên remote: fallback giữ HEAD đã clone thay vì crash", async () => {
    execFileMock.mockImplementation(
      (
        _cmd: string,
        args: string[],
        _opts: unknown,
        cb: (err: Error | null, res?: { stdout: string; stderr: string }) => void
      ) => {
        if (args.includes("fetch")) {
          cb(new Error("fatal: couldn't find remote ref deadbeefdeadbeef"));
          return;
        }
        if (args.includes("--abbrev-ref")) {
          cb(null, { stdout: "main\n", stderr: "" });
          return;
        }
        if (args.includes("rev-parse")) {
          cb(null, { stdout: "1111222233334444\n", stderr: "" });
          return;
        }
        cb(null, { stdout: "", stderr: "" });
      }
    );

    const out = await cloneGithubRepository(
      "https://github.com/example/sample-repo",
      path.join(tmpDir, "repo4"),
      "main",
      "deadbeefdeadbeef"
    );
    expect(out.branch).toBe("main");
    expect(out.commitSha).toBe("1111222233334444");
    expect(out.requestedCommitFallback).toBe(true);
  });
});

describe("gitClient.resolveGithubBranchHeadCommit", () => {
  beforeEach(() => {
    execFileMock.mockReset();
  });

  it("từ chối URL không an toàn (trả null, không gọi git)", async () => {
    const sha = await resolveGithubBranchHeadCommit("http://localhost:8080/secret", "main");
    expect(sha).toBeNull();
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("trả về đúng 40-char SHA của nhánh yêu cầu và fallback sang HEAD nếu nhánh không khớp", async () => {
    const mainSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const headSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    execFileMock.mockImplementation(
      (
        _cmd: string,
        _args: string[],
        _opts: unknown,
        cb: (err: Error | null, res?: { stdout: string; stderr: string }) => void
      ) => {
        cb(null, {
          stdout: `${headSha}\tHEAD\n${mainSha}\trefs/heads/main\n`,
          stderr: "",
        });
      }
    );

    const exact = await resolveGithubBranchHeadCommit(
      "https://github.com/example/sample-repo",
      "main"
    );
    expect(exact).toBe(mainSha);

    const firstArgs = execFileMock.mock.calls[0]?.[1] as string[];
    const firstOpts = execFileMock.mock.calls[0]?.[2] as { env?: Record<string, string> };
    expect(firstArgs).toContain("ls-remote");
    expect(firstArgs).toContain("core.symlinks=false");
    expect(firstArgs).toContain(`core.hooksPath=${DISABLED_GIT_HOOKS_PATH}`);
    expect(firstArgs).toContain("protocol.file.allow=never");
    expect(firstArgs).toContain("--");
    expect(firstOpts.env?.GIT_TERMINAL_PROMPT).toBe("0");

    // Khi nhánh yêu cầu ("develop") không có trên remote -> fallback sang HEAD
    const fallbackHead = await resolveGithubBranchHeadCommit(
      "https://github.com/example/sample-repo",
      "develop"
    );
    expect(fallbackHead).toBe(headSha);
  });

  it("trả null an toàn khi lệnh git ls-remote gặp lỗi mạng/timeout", async () => {
    execFileMock.mockImplementation(
      (_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null) => void) => {
        cb(new Error("ETIMEDOUT"));
      }
    );

    const sha = await resolveGithubBranchHeadCommit(
      "https://github.com/example/sample-repo",
      "main"
    );
    expect(sha).toBeNull();
  });
});

describe("gitClient.diffChangedFilesBetweenCommits", () => {
  beforeEach(() => {
    execFileMock.mockReset();
  });

  it("fetch commit nền bằng cờ an toàn SEC-04/SEC-08 và trả danh sách file thay đổi đã chuẩn hóa", async () => {
    const baseSha = "1".repeat(40);
    const targetSha = "2".repeat(40);

    execFileMock.mockImplementation(
      (
        _cmd: string,
        args: string[],
        _opts: unknown,
        cb: (err: Error | null, res?: { stdout: string; stderr: string }) => void
      ) => {
        if (args.includes("diff")) {
          cb(null, { stdout: "src\\api\\controller.ts\nsrc/utils/gitClient.ts\nsrc/utils/gitClient.ts\n", stderr: "" });
          return;
        }
        cb(null, { stdout: "", stderr: "" });
      }
    );

    const files = await diffChangedFilesBetweenCommits("/tmp/repo", baseSha, targetSha);
    expect(files).toEqual(["src/api/controller.ts", "src/utils/gitClient.ts"]);
    expect(execFileMock).toHaveBeenCalledTimes(2);
    const fetchArgs = execFileMock.mock.calls[0]?.[1] as string[];
    expect(fetchArgs).toContain("fetch");
    expect(fetchArgs).toContain("core.fsmonitor=false");
  });

  it("trả null an toàn nếu fetch/diff commit nền thất bại", async () => {
    execFileMock.mockImplementation(
      (_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null) => void) => {
        cb(new Error("fatal: couldn't find remote ref"));
      }
    );

    const files = await diffChangedFilesBetweenCommits("/tmp/repo", "a".repeat(40), "b".repeat(40));
    expect(files).toBeNull();
  });
});
