import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { logger } from "./logger.js";

const execFileAsync = promisify(execFile);

const GITHUB_REPO_PATH_RE = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/;
const SAFE_BRANCH_RE = /^[A-Za-z0-9._/-]{1,128}$/;

/** Đường dẫn vô hiệu hóa hoàn toàn git hooks trên cả Windows và POSIX (SEC-04). */
export const DISABLED_GIT_HOOKS_PATH = process.platform === "win32" ? "NUL" : "/dev/null";

/** Bộ cờ cấu hình bảo mật dùng chung cho mọi lệnh git (chặn symlink escape, git hooks, fsmonitor và giao thức file://). */
const SAFE_GIT_CONFIG_ARGS = [
  "-c",
  "core.symlinks=false",
  "-c",
  `core.hooksPath=${DISABLED_GIT_HOOKS_PATH}`,
  "-c",
  "core.fsmonitor=false",
  "-c",
  "protocol.file.allow=never",
] as const;

const SAFE_GIT_ENV_ALLOWLIST = [
  "PATH",
  "Path",
  "PATHEXT",
  "SYSTEMROOT",
  "SystemRoot",
  "COMSPEC",
  "ComSpec",
  "WINDIR",
  "TEMP",
  "TMP",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "LANG",
  "LC_ALL",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
] as const;

/**
 * Xây dựng môi trường tối thiểu cho tiến trình con `git` (SEC-08):
 * Tuyệt đối KHÔNG copy `...process.env` để ngăn rò rỉ `API_KEY`, `SUPABASE_SERVICE_ROLE_KEY`,
 * `LLM_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY` xuống tiến trình con xử lý repo không tin cậy.
 */
export function buildSafeGitEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
  const safeEnv: NodeJS.ProcessEnv = {};
  for (const key of SAFE_GIT_ENV_ALLOWLIST) {
    const val = sourceEnv[key];
    if (typeof val === "string" && val.length > 0) {
      safeEnv[key] = val;
    }
  }
  safeEnv.GIT_TERMINAL_PROMPT = "0";
  safeEnv.GIT_CONFIG_NOSYSTEM = "1";
  // Dùng "/dev/null" thay cho os.devNull ("\\.\nul") vì Git for Windows (MSYS2) báo lỗi Invalid argument với "\\.\nul"
  safeEnv.GIT_CONFIG_GLOBAL = "/dev/null";
  return safeEnv;
}

export interface ParsedGithubRepo {
  owner: string;
  repo: string;
  normalizedUrl: string;
}

export interface ClonedRepositoryInfo {
  repoDir: string;
  branch: string;
  commitSha: string;
  /** True nếu người dùng gửi commit_sha cụ thể nhưng remote không cho fetch (VD: short SHA cũ) nên phải fallback về HEAD của nhánh */
  requestedCommitFallback?: boolean;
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
 * Tra cứu nhanh mã commit SHA (40 ký tự hex) mới nhất của một nhánh GitHub bằng `git ls-remote`
 * mà KHÔNG cần clone mã nguồn (tốn ~0.3–0.5s, dùng cho kiểm tra cache thông minh khi `commit_sha = null`).
 * - Ưu tiên khớp đúng `refs/heads/<branch>`; nếu nhánh không tồn tại trên remote thì fallback lấy `HEAD` mặc định.
 * - Mọi lỗi mạng/timeout trả về `null` an toàn để không chặn luồng tạo job nền.
 */
export async function resolveGithubBranchHeadCommit(
  rawRepoUrl: string,
  requestedBranch?: string,
  timeoutMs: number = 5_000
): Promise<string | null> {
  const safeRepo = parseSafeGithubRepoUrl(rawRepoUrl);
  if (!safeRepo) {
    return null;
  }

  const trimmedBranch = requestedBranch?.trim();
  const hasValidBranch =
    Boolean(trimmedBranch) &&
    SAFE_BRANCH_RE.test(trimmedBranch!) &&
    !trimmedBranch!.startsWith("-") &&
    !trimmedBranch!.includes("..");

  const cloneUrl = `${safeRepo.normalizedUrl}.git`;
  const branchRef = hasValidBranch && trimmedBranch ? `refs/heads/${trimmedBranch}` : null;
  const refsToQuery = branchRef ? [branchRef, "HEAD"] : ["HEAD"];

  const gitEnv = buildSafeGitEnv();

  try {
    const { stdout } = await execFileAsync(
      "git",
      [...SAFE_GIT_CONFIG_ARGS, "ls-remote", "--", cloneUrl, ...refsToQuery],
      { env: gitEnv, timeout: timeoutMs }
    );

    let branchSha: string | null = null;
    let headSha: string | null = null;
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split(/\s+/);
      const sha = parts[0];
      const ref = parts[1];
      if (!sha || !ref || !/^[0-9a-fA-F]{40}$/.test(sha)) continue;
      if (branchRef && ref === branchRef) {
        branchSha = sha.toLowerCase();
      } else if (ref === "HEAD") {
        headSha = sha.toLowerCase();
      }
    }

    return branchSha ?? headSha;
  } catch (err) {
    logger.warn("Could not resolve remote HEAD commit via git ls-remote; bypassing commit cache lookup", {
      repo_url: safeRepo.normalizedUrl,
      branch: trimmedBranch ?? "HEAD",
      reason: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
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

  const gitEnv = buildSafeGitEnv();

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

  let requestedCommitFallback = false;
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
      } catch (err) {
        // Nếu server remote không cho fetch trực tiếp (VD: short SHA cũ hoặc commit không tồn tại) thì ghi cảnh báo rõ và giữ nguyên HEAD hiện tại
        requestedCommitFallback = true;
        logger.warn(
          "Could not fetch requested commit_sha from remote; falling back to branch HEAD (use full 40-char SHA for historical commits)",
          {
            repo_url: safeRepo.normalizedUrl,
            requested_commit_sha: trimmedCommit,
            fallback_head_sha: currentHead.trim(),
            reason: err instanceof Error ? err.message : String(err),
          }
        );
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
    ...(requestedCommitFallback ? { requestedCommitFallback: true } : {}),
  };
}

/**
 * Lấy danh sách các đường dẫn tệp tương đối (POSIX `/`) đã thay đổi giữa `baseCommitSha` (từ job `done` cũ)
 * và `targetCommitSha` (commit hiện tại của repo vừa clone) để phục vụ **Auto-Incremental Doc Reuse**.
 * - Dùng `buildSafeGitEnv()` (SEC-08) và `SAFE_GIT_CONFIG_ARGS` (SEC-04).
 * - Nếu không thể fetch commit nền (VD: repo vừa force-push/rebase hoặc không đủ 40-char SHA),
 *   trả về `null` an toàn để pipeline tự fallback về phân tích toàn phần.
 */
export async function diffChangedFilesBetweenCommits(
  repoDir: string,
  baseCommitSha: string,
  targetCommitSha: string,
  timeoutMs: number = 15_000
): Promise<string[] | null> {
  const baseSha = baseCommitSha.trim();
  const targetSha = targetCommitSha.trim();
  if (!/^[0-9a-fA-F]{40}$/.test(baseSha) || !/^[0-9a-fA-F]{7,40}$/.test(targetSha)) {
    return null;
  }
  if (targetSha.toLowerCase().startsWith(baseSha.toLowerCase())) {
    return [];
  }

  const resolvedRepo = path.resolve(repoDir);
  const gitEnv = buildSafeGitEnv();

  try {
    await execFileAsync(
      "git",
      [
        ...SAFE_GIT_CONFIG_ARGS,
        "-C",
        resolvedRepo,
        "fetch",
        "--depth",
        "1",
        "--no-recurse-submodules",
        "origin",
        baseSha,
      ],
      { env: gitEnv, timeout: timeoutMs }
    );

    const { stdout } = await execFileAsync(
      "git",
      [
        ...SAFE_GIT_CONFIG_ARGS,
        "-C",
        resolvedRepo,
        "diff",
        "--name-only",
        baseSha,
        targetSha,
      ],
      { env: gitEnv, timeout: timeoutMs }
    );

    const files = stdout
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/\\/g, "/"))
      .filter((line) => line.length > 0);
    return Array.from(new Set(files));
  } catch (err) {
    logger.warn("Could not compute incremental git diff against previous commit; running full analysis", {
      base_commit_sha: baseSha.slice(0, 12),
      target_commit_sha: targetSha.slice(0, 12),
      reason: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
