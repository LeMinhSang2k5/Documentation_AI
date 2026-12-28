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
  GitBranchNotFoundError,
  GitCommitNotFoundError,
  isCommitAncestor,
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

  it("Clone nông với -c core.symlinks=false, hỗ trợ fetch trực tiếp & checkout đúng commit_sha (không clone thừa nhánh HEAD)", async () => {
    const headSha = "0".repeat(40);
    execFileMock.mockImplementation(
      (
        _cmd: string,
        args: string[],
        _opts: unknown,
        cb: (err: Error | null, res?: { stdout: string; stderr: string }) => void
      ) => {
        if (args.includes("ls-remote")) {
          cb(null, { stdout: `${headSha}\trefs/heads/main\n`, stderr: "" });
          return;
        }
        if (args.includes("rev-parse") && args.includes("HEAD") && !args.includes("--abbrev-ref")) {
          cb(null, { stdout: "abcdef1234567890\n", stderr: "" });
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
    // Xác minh không tốn bước `git clone` nhánh HEAD thừa khi commit_sha != HEAD
    expect(execFileMock.mock.calls.some((c) => (c[1] as string[]).includes("clone"))).toBe(false);

    // Xác minh lệnh ls-remote, fetch & checkout áp dụng đầy đủ cờ SEC-04
    const lsRemoteCall = execFileMock.mock.calls.find((c) => (c[1] as string[]).includes("ls-remote"));
    const fetchCall = execFileMock.mock.calls.find((c) => (c[1] as string[]).includes("fetch"));
    const checkoutCall = execFileMock.mock.calls.find((c) => (c[1] as string[]).includes("checkout"));
    expect(lsRemoteCall).toBeDefined();
    expect(fetchCall).toBeDefined();
    expect(checkoutCall).toBeDefined();
    const firstArgs = lsRemoteCall![1] as string[];
    const firstOpts = lsRemoteCall![2] as { env?: Record<string, string> };
    expect(firstArgs).toContain("core.symlinks=false");
    expect(firstArgs).toContain(`core.hooksPath=${DISABLED_GIT_HOOKS_PATH}`);
    expect(firstArgs).toContain("protocol.file.allow=never");
    expect(firstArgs).toContain("--");
    expect(firstOpts.env?.GIT_TERMINAL_PROMPT).toBe("0");
    expect(fetchCall![1] as string[]).toContain(`core.hooksPath=${DISABLED_GIT_HOOKS_PATH}`);
    expect(fetchCall![1] as string[]).toContain("--no-recurse-submodules");
    expect(checkoutCall![1] as string[]).toContain(`core.hooksPath=${DISABLED_GIT_HOOKS_PATH}`);
    expect(checkoutCall![1] as string[]).toContain("core.symlinks=false");
  });

  it("Chính sách Strict: ném BRANCH_NOT_FOUND khi nhánh không tồn tại (không fallback) và clone nhánh mặc định khi bỏ trống branch", async () => {
    execFileMock.mockImplementation(
      (
        _cmd: string,
        args: string[],
        _opts: unknown,
        cb: (err: Error | null, res?: { stdout: string; stderr: string }) => void
      ) => {
        if (args.includes("clone") && args.includes("develop")) {
          const err = Object.assign(new Error("fatal: Remote branch develop not found in upstream origin"), {
            stderr: "Remote branch develop not found in upstream origin",
          });
          cb(err);
          return;
        }
        if (args.includes("--abbrev-ref")) {
          cb(null, { stdout: "master\n", stderr: "" });
          return;
        }
        cb(null, { stdout: "998877665544\n", stderr: "" });
      }
    );

    // 1. Chỉ định nhánh không tồn tại -> ném GitBranchNotFoundError (BRANCH_NOT_FOUND), không fallback clone lần 2
    await expect(
      cloneGithubRepository(
        "https://github.com/example/sample-repo",
        path.join(tmpDir, "repo2"),
        "develop",
        null
      )
    ).rejects.toMatchObject({
      name: "GitBranchNotFoundError",
      code: "BRANCH_NOT_FOUND",
    });
    expect(execFileMock).toHaveBeenCalledTimes(1);

    // 2. Bỏ trống branch -> clone nhánh mặc định với đủ cờ bảo mật SEC-04
    execFileMock.mockClear();
    const defaultBranchRes = await cloneGithubRepository(
      "https://github.com/example/sample-repo",
      path.join(tmpDir, "repo2-default"),
      undefined,
      null
    );
    expect(defaultBranchRes.branch).toBe("master");
    expect(defaultBranchRes.commitSha).toBe("998877665544");
    const defaultCloneArgs = execFileMock.mock.calls[0]?.[1] as string[];
    expect(defaultCloneArgs).toContain("--no-recurse-submodules");
    expect(defaultCloneArgs).toContain(`core.hooksPath=${DISABLED_GIT_HOOKS_PATH}`);
    expect(defaultCloneArgs).toContain("protocol.file.allow=never");

    // 3. Lỗi mạng thật không được bọc thành BRANCH_NOT_FOUND mà phải ném lỗi gốc
    execFileMock.mockImplementation(
      (_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null) => void) => {
        cb(new Error("fatal: unable to access repository: network unreachable"));
      }
    );
    await expect(
      cloneGithubRepository("https://github.com/example/sample-repo", path.join(tmpDir, "repo3"), "main")
    ).rejects.toThrow(/network unreachable/i);
  });

  it("Chính sách Strict Fast-Fail: ném COMMIT_NOT_FOUND ngay khi fetch thất bại (không clone nhánh HEAD trước)", async () => {
    const headSha = "1".repeat(40);
    execFileMock.mockImplementation(
      (
        _cmd: string,
        args: string[],
        _opts: unknown,
        cb: (err: Error | null, res?: { stdout: string; stderr: string }) => void
      ) => {
        if (args.includes("ls-remote")) {
          cb(null, { stdout: `${headSha}\trefs/heads/main\n`, stderr: "" });
          return;
        }
        if (args.includes("fetch")) {
          cb(new Error("fatal: couldn't find remote ref deadbeefdeadbeef"));
          return;
        }
        cb(null, { stdout: "", stderr: "" });
      }
    );

    await expect(
      cloneGithubRepository(
        "https://github.com/example/sample-repo",
        path.join(tmpDir, "repo4"),
        "main",
        "deadbeefdeadbeef"
      )
    ).rejects.toMatchObject({
      name: "GitCommitNotFoundError",
      code: "COMMIT_NOT_FOUND",
    });
    // Không tốn 1 lệnh `git clone` thừa tải toàn bộ repo về đĩa
    expect(execFileMock.mock.calls.some((c) => (c[1] as string[]).includes("clone"))).toBe(false);

    // Kể cả khi Windows báo EBUSY lúc dọn thư mục tạm sau khi fetch thất bại, vẫn phải ném COMMIT_NOT_FOUND
    vi.spyOn(fs, "rm").mockRejectedValueOnce(new Error("EBUSY: resource busy or locked"));
    vi.spyOn(fs, "rm").mockRejectedValueOnce(new Error("EBUSY: resource busy or locked"));
    await expect(
      cloneGithubRepository(
        "https://github.com/example/sample-repo",
        path.join(tmpDir, "repo4-ebusy"),
        "main",
        "deadbeefdeadbeef"
      )
    ).rejects.toMatchObject({
      name: "GitCommitNotFoundError",
      code: "COMMIT_NOT_FOUND",
    });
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

  it("chỉ khớp đúng 40-char SHA của nhánh yêu cầu (không fallback sang HEAD khi nhánh sai) và đọc HEAD khi bỏ trống branch", async () => {
    const mainSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const headSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    execFileMock.mockImplementation(
      (
        _cmd: string,
        args: string[],
        _opts: unknown,
        cb: (err: Error | null, res?: { stdout: string; stderr: string }) => void
      ) => {
        if (args.includes("refs/heads/main")) {
          cb(null, { stdout: `${mainSha}\trefs/heads/main\n`, stderr: "" });
          return;
        }
        if (args.includes("refs/heads/develop")) {
          cb(null, { stdout: "", stderr: "" });
          return;
        }
        cb(null, { stdout: `${headSha}\tHEAD\n`, stderr: "" });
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
    expect(firstArgs).toContain("refs/heads/main");
    expect(firstArgs).not.toContain("HEAD");
    expect(firstOpts.env?.GIT_TERMINAL_PROMPT).toBe("0");

    // Khi nhánh yêu cầu ("develop") không có trên remote -> trả null (tuyệt đối không fallback sang HEAD)
    const missingBranch = await resolveGithubBranchHeadCommit(
      "https://github.com/example/sample-repo",
      "develop"
    );
    expect(missingBranch).toBeNull();

    // Khi không truyền branch -> tra cứu HEAD mặc định
    const defaultHead = await resolveGithubBranchHeadCommit(
      "https://github.com/example/sample-repo"
    );
    expect(defaultHead).toBe(headSha);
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

describe("gitClient.isCommitAncestor (Đầu việc #5b)", () => {
  beforeEach(() => {
    execFileMock.mockReset();
  });

  it("trả true ngay (fast-path) nếu lịch sử local đã có quan hệ tổ tiên, hoặc tự deepen blobless với --shallow-since rồi kiểm tra lại", async () => {
    const baseSha = "1".repeat(40);
    const targetSha = "2".repeat(40);

    // 1. Fast-path: merge-base --is-ancestor thành công ngay lần đầu
    execFileMock.mockImplementationOnce(
      (_cmd: string, _args: string[], _opts: unknown, cb: (err: Error | null, res?: { stdout: string; stderr: string }) => void) => {
        cb(null, { stdout: "", stderr: "" });
      }
    );
    expect(await isCommitAncestor("/tmp/repo", baseSha, targetSha)).toBe(true);
    expect(execFileMock).toHaveBeenCalledTimes(1);

    // 2. Shallow clone: lần đầu fail, fetch --filter=blob:none --shallow-since=..., lần 2 pass
    execFileMock.mockReset();
    let mergeBaseAttempt = 0;
    execFileMock.mockImplementation(
      (_cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, res?: { stdout: string; stderr: string }) => void) => {
        if (args.includes("merge-base")) {
          mergeBaseAttempt += 1;
          if (mergeBaseAttempt === 1) {
            cb(new Error("exit code 1"));
            return;
          }
          cb(null, { stdout: "", stderr: "" });
          return;
        }
        cb(null, { stdout: "", stderr: "" });
      }
    );

    const ok = await isCommitAncestor("/tmp/repo", baseSha, targetSha, {
      branch: "main",
      ancestorTimestamp: "2026-12-20T10:00:00.000Z",
    });
    expect(ok).toBe(true);
    const fetchArgs = execFileMock.mock.calls[1]?.[1] as string[];
    expect(fetchArgs).toContain("fetch");
    expect(fetchArgs).toContain("--filter=blob:none");
    expect(fetchArgs).toContain("--no-recurse-submodules");
    expect(fetchArgs.some((a) => a.startsWith("--shallow-since=2026-12-19T10:00:00.000Z"))).toBe(true);
  });

  it("fail-closed trả false khi commit không phải tổ tiên (out-of-order abc2 -> abc1) hoặc fetch lỗi hoặc SHA không hợp lệ", async () => {
    expect(await isCommitAncestor("/tmp/repo", "bad", "2".repeat(40))).toBe(false);
    expect(await isCommitAncestor("/tmp/repo", "a".repeat(40), "a".repeat(40))).toBe(true);

    execFileMock.mockImplementation(
      (_cmd: string, args: string[], _opts: unknown, cb: (err: Error | null, res?: { stdout: string; stderr: string }) => void) => {
        if (args.includes("fetch")) {
          cb(new Error("fatal: network timeout"));
          return;
        }
        cb(new Error("exit code 1"));
      }
    );

    const res = await isCommitAncestor("/tmp/repo", "2".repeat(40), "1".repeat(40), { branch: "main" });
    expect(res).toBe(false);
    const fetchArgs = execFileMock.mock.calls[1]?.[1] as string[];
    expect(fetchArgs).toContain("--deepen=50");
  });
});
