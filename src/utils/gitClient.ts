import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const GITHUB_REPO_PATH_RE = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/;
const SAFE_BRANCH_RE = /^[A-Za-z0-9._/-]{1,128}$/;

/** Đường dẫn vô hiệu hóa hoàn toàn git hooks trên cả Windows và POSIX (SEC-04). */
export const DISABLED_GIT_HOOKS_PATH = process.platform === "win32" ? "NUL" : "/dev/null";

/** Bộ cờ cấu hình bảo mật dùng chung cho mọi lệnh git (chặn symlink escape, git hooks và giao thức file://). */
const SAFE_GIT_CONFIG_ARGS = [
  "-c",
  "core.symlinks=false",
  "-c",
  `core.hooksPath=${DISABLED_GIT_HOOKS_PATH}`,
  "-c",
  "protocol.file.allow=never",
] as const;

export interface ParsedGithubRepo {
  owner: string;
  repo: string;
  normalizedUrl: string;
}

export interface ClonedRepositoryInfo {
  repoDir: string;
  branch: string;
  commitSha: string;
}

/**
 * Kiểm tra chặt URL chỉ chấp nhận https://github.com/<owner>/<repo>
 * (phục vụ validate API ở Tuần 1 và git clone ở Tuần 2).
 */
export function parseSafeGithubRepoUrl(rawUrl: string): ParsedGithubRepo | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.includes("..")) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:") return null;
  if (parsed.hostname !== "github.com") return null;
  if (parsed.port !== "" || parsed.username !== "" || parsed.password !== "") return null;
  if (parsed.search !== "" || parsed.hash !== "") return null;
  if (parsed.pathname.includes("..")) return null;

  const match = GITHUB_REPO_PATH_RE.exec(parsed.pathname);
  if (!match) return null;

  const owner = match[1];
  const repo = match[2];
  if (!owner || !repo || owner === "." || owner === ".." || repo === "." || repo === "..") {
    return null;
  }

  return {
    owner,
    repo,
    normalizedUrl: `https://github.com/${owner}/${repo}`,
  };
}

function isRemoteBranchNotFoundError(err: unknown): boolean {
  const details =
    err && typeof err === "object"
      ? `${"stderr" in err ? String((err as { stderr?: unknown }).stderr ?? "") : ""} ${
          "message" in err ? String((err as { message?: unknown }).message ?? "") : ""
        }`
      : String(err);
  return /remote branch .+ not found|could not find remote branch|not found in upstream/i.test(
    details
  );
}

/**
 * Clone nông (shallow clone) một repository GitHub công khai vào thư mục targetDir.
 * Defense-in-depth (SEC-04):
 * - Dùng `execFile("git", [...])` để tránh hoàn toàn shell injection.
 * - Tắt `core.symlinks=false`, vô hiệu hóa `core.hooksPath`, chặn `protocol.file.allow=never`
 *   và thêm `--no-recurse-submodules` để không kéo submodule từ host ngoài GitHub.
 * - Tắt tương tác mật khẩu bằng `GIT_TERMINAL_PROMPT=0`.
 * Nếu nhánh yêu cầu (vd "main") không tồn tại trên remote, tự động fallback sang nhánh mặc định của repo.
 */
export async function cloneGithubRepository(
  rawRepoUrl: string,
  targetDir: string,
  requestedBranch?: string,
  requestedCommitSha?: string | null
): Promise<ClonedRepositoryInfo> {
  const safeRepo = parseSafeGithubRepoUrl(rawRepoUrl);
  if (!safeRepo) {
    throw new Error(`Unsupported or unsafe GitHub repository URL: ${rawRepoUrl}`);
  }

  const cloneUrl = `${safeRepo.normalizedUrl}.git`;
  const resolvedTarget = path.resolve(targetDir);
  await fs.rm(resolvedTarget, { recursive: true, force: true });
  await fs.mkdir(path.dirname(resolvedTarget), { recursive: true });

  const trimmedBranch = requestedBranch?.trim();
  const hasValidBranch =
    Boolean(trimmedBranch) &&
    SAFE_BRANCH_RE.test(trimmedBranch!) &&
    !trimmedBranch!.startsWith("-") &&
    !trimmedBranch!.includes("..");

  const gitEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
  };

  let cloned = false;
  if (hasValidBranch && trimmedBranch) {
    try {
      await execFileAsync(
        "git",
        [
          ...SAFE_GIT_CONFIG_ARGS,
          "clone",
          "--depth",
          "1",
          "--single-branch",
          "--no-recurse-submodules",
          "--branch",
          trimmedBranch,
          "--",
          cloneUrl,
          resolvedTarget,
        ],
        { env: gitEnv, timeout: 60_000 }
      );
      cloned = true;
    } catch (err) {
      await fs.rm(resolvedTarget, { recursive: true, force: true });
      // Chỉ fallback sang nhánh mặc định khi đúng là nhánh yêu cầu không tồn tại trên remote
      if (!isRemoteBranchNotFoundError(err)) {
        throw err;
      }
    }
  }

  if (!cloned) {
    await execFileAsync(
      "git",
      [
        ...SAFE_GIT_CONFIG_ARGS,
        "clone",
        "--depth",
        "1",
        "--no-recurse-submodules",
        "--",
        cloneUrl,
        resolvedTarget,
      ],
      { env: gitEnv, timeout: 60_000 }
    );
  }

  const trimmedCommit = requestedCommitSha?.trim();
  if (trimmedCommit && /^[0-9a-fA-F]{6,40}$/.test(trimmedCommit)) {
    const { stdout: currentHead } = await execFileAsync(
      "git",
      ["-C", resolvedTarget, "rev-parse", "HEAD"],
      { env: gitEnv, timeout: 10_000 }
    );
    if (!currentHead.trim().toLowerCase().startsWith(trimmedCommit.toLowerCase())) {
      try {
        await execFileAsync(
          "git",
          [
            ...SAFE_GIT_CONFIG_ARGS,
            "-C",
            resolvedTarget,
            "fetch",
            "--depth",
            "1",
            "--no-recurse-submodules",
            "origin",
            trimmedCommit,
          ],
          { env: gitEnv, timeout: 60_000 }
        );
        await execFileAsync(
          "git",
          [...SAFE_GIT_CONFIG_ARGS, "-C", resolvedTarget, "checkout", "--detach", "FETCH_HEAD"],
          { env: gitEnv, timeout: 10_000 }
        );
      } catch {
        // Nếu server remote không cho fetch trực tiếp theo short SHA thì giữ nguyên HEAD hiện tại
      }
    }
  }

  const [{ stdout: shaOut }, { stdout: branchOut }] = await Promise.all([
    execFileAsync("git", ["-C", resolvedTarget, "rev-parse", "HEAD"], {
      env: gitEnv,
      timeout: 10_000,
    }),
    execFileAsync("git", ["-C", resolvedTarget, "rev-parse", "--abbrev-ref", "HEAD"], {
      env: gitEnv,
      timeout: 10_000,
    }),
  ]);

  const resolvedBranch = branchOut.trim();
  return {
    repoDir: resolvedTarget,
    branch:
      resolvedBranch && resolvedBranch !== "HEAD"
        ? resolvedBranch
        : trimmedBranch || "main",
    commitSha: shaOut.trim(),
  };
}
