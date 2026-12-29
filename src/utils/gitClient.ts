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

/** Mã commit đầy đủ: 40 ký tự hex (repo SHA-1) hoặc 64 ký tự hex (repo SHA-256). */
export const FULL_COMMIT_SHA_RE = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/;
/** Mã commit client gửi lên, có thể rút gọn. */
export const COMMIT_SHA_RE = /^[0-9a-fA-F]{6,64}$/;

export interface ClonedRepositoryInfo {
  repoDir: string;
  branch: string;
  commitSha: string;
  /** Thời điểm commit thực tế trên Git (ISO-8601 từ `git show -s --format=%cI HEAD`) */
  commitTimestamp?: string;
}

export interface CommitAncestryOptions {
  /** Tên nhánh cần fetch lịch sử commit (không tải blob) khi repo đang là shallow clone `--depth 1`. */
  branch?: string;
  /** Mốc thời gian ISO-8601 của `ancestorSha` để giới hạn `--shallow-since` (chỉ tải commit metadata mới hơn mốc này). */
  ancestorTimestamp?: string;
  timeoutMs?: number;
}

/**
 * Lỗi nghiêm ngặt khi tên nhánh client gửi lên không tồn tại trên remote GitHub (Zero-Trust Input).
 */
export class GitBranchNotFoundError extends Error {
  readonly code = "BRANCH_NOT_FOUND" as const;

  constructor(
    public readonly branch: string,
    public readonly repoUrl: string
  ) {
    super(`Branch '${branch}' does not exist on remote repository ${repoUrl}`);
    this.name = "GitBranchNotFoundError";
  }
}

/**
 * Lỗi nghiêm ngặt khi mã commit_sha client gửi lên không tồn tại hoặc không thể fetch từ remote GitHub (Zero-Trust Input).
 */
export class GitCommitNotFoundError extends Error {
  readonly code = "COMMIT_NOT_FOUND" as const;

  constructor(
    public readonly commitSha: string,
    public readonly repoUrl: string
  ) {
    super(
      `Commit '${commitSha}' could not be fetched from remote repository ${repoUrl} (verify commit exists or pass the full SHA)`
    );
    this.name = "GitCommitNotFoundError";
  }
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

async function safeRemoveDir(dirPath: string): Promise<void> {
  await fs
    .rm(dirPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
    .catch(() => undefined);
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
 * Tra cứu nhanh mã commit SHA đầy đủ mới nhất của một nhánh GitHub bằng `git ls-remote`
 * mà KHÔNG cần clone mã nguồn (tốn ~0.3–0.5s, dùng cho kiểm tra cache thông minh khi `commit_sha = null`).
 * - Chính sách Strict (Zero-Trust): nếu `requestedBranch` được chỉ định thì CHỈ khớp đúng `refs/heads/<branch>`;
 *   nếu nhánh không tồn tại trên remote thì trả về `null` (tuyệt đối không fallback sang `HEAD` nhánh khác để tránh hit cache sai).
 * - Chỉ truy vấn `HEAD` mặc định khi `requestedBranch` bỏ trống.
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
  const hasExplicitBranch = Boolean(trimmedBranch);
  const hasValidBranch =
    hasExplicitBranch &&
    SAFE_BRANCH_RE.test(trimmedBranch!) &&
    !trimmedBranch!.startsWith("-") &&
    !trimmedBranch!.includes("..");

  if (hasExplicitBranch && !hasValidBranch) {
    return null;
  }

  const cloneUrl = `${safeRepo.normalizedUrl}.git`;
  const branchRef = hasValidBranch && trimmedBranch ? `refs/heads/${trimmedBranch}` : null;
  const refsToQuery = branchRef ? [branchRef] : ["HEAD"];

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
      if (!sha || !ref || !FULL_COMMIT_SHA_RE.test(sha)) continue;
      if (branchRef && ref === branchRef) {
        branchSha = sha.toLowerCase();
      } else if (!branchRef && ref === "HEAD") {
        headSha = sha.toLowerCase();
      }
    }

    return branchRef ? branchSha : headSha;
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
 * Defense-in-depth (SEC-04) + Zero-Trust Strict Ref Validation:
 * - Dùng `execFile("git", [...])` để tránh hoàn toàn shell injection.
 * - Tắt `core.symlinks=false`, vô hiệu hóa `core.hooksPath`, chặn `protocol.file.allow=never`
 *   và thêm `--no-recurse-submodules` để không kéo submodule từ host ngoài GitHub.
 * - Tắt tương tác mật khẩu bằng `GIT_TERMINAL_PROMPT=0`.
 * - Chính sách Strict: nếu `requestedBranch` không tồn tại trên remote -> ném `GitBranchNotFoundError` (`BRANCH_NOT_FOUND`);
 *   nếu `requestedCommitSha` không tồn tại hoặc không thể fetch -> ném `GitCommitNotFoundError` (`COMMIT_NOT_FOUND`).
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
  await safeRemoveDir(resolvedTarget);
  await fs.mkdir(path.dirname(resolvedTarget), { recursive: true });

  const trimmedBranch = requestedBranch?.trim();
  const hasExplicitBranch = Boolean(trimmedBranch);
  const hasValidBranch =
    hasExplicitBranch &&
    SAFE_BRANCH_RE.test(trimmedBranch!) &&
    !trimmedBranch!.startsWith("-") &&
    !trimmedBranch!.includes("..");

  if (hasExplicitBranch && !hasValidBranch) {
    throw new GitBranchNotFoundError(trimmedBranch!, safeRepo.normalizedUrl);
  }

  const trimmedCommit = requestedCommitSha?.trim();
  if (trimmedCommit && !COMMIT_SHA_RE.test(trimmedCommit)) {
    throw new GitCommitNotFoundError(trimmedCommit, safeRepo.normalizedUrl);
  }

  const gitEnv = buildSafeGitEnv();

  // Tối ưu Fast-Fail khi có `commit_sha`:
  // - Nếu có kèm `branch`: kiểm tra nhanh `git ls-remote` (~0.3s) để xác nhận nhánh tồn tại và so khớp HEAD.
  // - Nếu `commit_sha` khác HEAD (hoặc không truyền branch): `init + fetch --depth 1 origin <commit_sha>` trực tiếp
  //   thay vì tốn 5–15s clone toàn bộ nhánh HEAD rồi mới phát hiện `COMMIT_NOT_FOUND`.
  let useDirectCommitFetch = false;
  let branchHeadSha: string | null = null;
  if (trimmedCommit) {
    if (hasValidBranch && trimmedBranch) {
      const branchRef = `refs/heads/${trimmedBranch}`;
      const { stdout: lsOut } = await execFileAsync(
        "git",
        [...SAFE_GIT_CONFIG_ARGS, "ls-remote", "--", cloneUrl, branchRef],
        { env: gitEnv, timeout: 15_000 }
      );
      for (const rawLine of lsOut.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const [sha, ref] = line.split(/\s+/);
        if (sha && ref === branchRef && FULL_COMMIT_SHA_RE.test(sha)) {
          branchHeadSha = sha.toLowerCase();
          break;
        }
      }
      if (!branchHeadSha) {
        throw new GitBranchNotFoundError(trimmedBranch, safeRepo.normalizedUrl);
      }
      useDirectCommitFetch = !branchHeadSha.startsWith(trimmedCommit.toLowerCase());
    } else {
      useDirectCommitFetch = true;
    }
  }

  if (useDirectCommitFetch && trimmedCommit) {
    await fs.mkdir(resolvedTarget, { recursive: true });
    // `git init` mặc định tạo repo SHA-1, không fetch được từ repo SHA-256
    const objectFormat = (branchHeadSha ?? trimmedCommit).length === 64 ? "sha256" : "sha1";
    try {
      await execFileAsync(
        "git",
        [...SAFE_GIT_CONFIG_ARGS, "-C", resolvedTarget, "init", `--object-format=${objectFormat}`],
        { env: gitEnv, timeout: 10_000 }
      );
      await execFileAsync(
        "git",
        [...SAFE_GIT_CONFIG_ARGS, "-C", resolvedTarget, "remote", "add", "origin", "--", cloneUrl],
        { env: gitEnv, timeout: 10_000 }
      );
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
      await safeRemoveDir(resolvedTarget);
      logger.warn("Strict commit_sha validation failed: could not fetch/checkout requested commit", {
        repo_url: safeRepo.normalizedUrl,
        requested_commit_sha: trimmedCommit,
        reason: err instanceof Error ? err.message : String(err),
      });
      throw new GitCommitNotFoundError(trimmedCommit, safeRepo.normalizedUrl);
    }
  } else if (hasValidBranch && trimmedBranch) {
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
    } catch (err) {
      await safeRemoveDir(resolvedTarget);
      if (isRemoteBranchNotFoundError(err)) {
        throw new GitBranchNotFoundError(trimmedBranch, safeRepo.normalizedUrl);
      }
      throw err;
    }
  } else {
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

  const [{ stdout: shaOut }, { stdout: branchOut }, commitTsRes] = await Promise.all([
    execFileAsync("git", ["-C", resolvedTarget, "rev-parse", "HEAD"], {
      env: gitEnv,
      timeout: 10_000,
    }),
    execFileAsync("git", ["-C", resolvedTarget, "rev-parse", "--abbrev-ref", "HEAD"], {
      env: gitEnv,
      timeout: 10_000,
    }),
    execFileAsync("git", ["-C", resolvedTarget, "show", "-s", "--format=%cI", "HEAD"], {
      env: gitEnv,
      timeout: 10_000,
    }).catch(() => ({ stdout: "" })),
  ]);

  const resolvedCommitSha = shaOut.trim();
  if (
    trimmedCommit &&
    !resolvedCommitSha.toLowerCase().startsWith(trimmedCommit.toLowerCase())
  ) {
    await safeRemoveDir(resolvedTarget);
    throw new GitCommitNotFoundError(trimmedCommit, safeRepo.normalizedUrl);
  }

  const rawCommitTs = commitTsRes.stdout.trim();
  const commitTimestamp =
    rawCommitTs && !Number.isNaN(Date.parse(rawCommitTs))
      ? new Date(rawCommitTs).toISOString()
      : undefined;

  const resolvedBranch = branchOut.trim();
  return {
    repoDir: resolvedTarget,
    branch:
      resolvedBranch && resolvedBranch !== "HEAD"
        ? resolvedBranch
        : trimmedBranch || "main",
    commitSha: resolvedCommitSha,
    ...(commitTimestamp ? { commitTimestamp } : {}),
  };
}

/**
 * Kiểm tra chính xác quan hệ tổ tiên Git (`git merge-base --is-ancestor <ancestorSha> <descendantSha>`):
 * - Trả về `true` CHỈ KHI `ancestorSha` thực sự là commit tổ tiên của `descendantSha` (tức chiều lịch sử đi tới `abc1 -> abc2`).
 * - Hỗ trợ shallow clone (`--depth 1`): nếu kiểm tra trực tiếp chưa thấy lịch sử cha-con, tự động fetch nhẹ commit graph
 *   không tải blob (`--filter=blob:none --shallow-since=...` hoặc `--deepen=50`) rồi kiểm tra lại.
 * - Fail-closed: trả `false` trong mọi tình huống không chắc chắn (commit đi lùi `abc2 -> abc1`, force-push, khác nhánh, lỗi mạng).
 */
export async function isCommitAncestor(
  repoDir: string,
  ancestorSha: string,
  descendantSha: string,
  options: CommitAncestryOptions = {}
): Promise<boolean> {
  const baseSha = ancestorSha.trim();
  const targetSha = descendantSha.trim();
  if (!/^[0-9a-fA-F]{7,64}$/.test(baseSha) || !/^[0-9a-fA-F]{7,64}$/.test(targetSha)) {
    return false;
  }
  if (baseSha.toLowerCase() === targetSha.toLowerCase()) {
    return true;
  }

  const resolvedRepo = path.resolve(repoDir);
  const gitEnv = buildSafeGitEnv();
  const timeoutMs = options.timeoutMs ?? 15_000;

  const checkDirect = async (): Promise<boolean> => {
    try {
      await execFileAsync(
        "git",
        [...SAFE_GIT_CONFIG_ARGS, "-C", resolvedRepo, "merge-base", "--is-ancestor", baseSha, targetSha],
        { env: gitEnv, timeout: 10_000 }
      );
      return true;
    } catch {
      return false;
    }
  };

  if (await checkDirect()) {
    return true;
  }

  // Trên shallow clone `--depth 1`, nạp thêm metadata cây commit (không tải nội dung file/blob) để dựng chuỗi cha-con
  const trimmedBranch = options.branch?.trim();
  const safeBranch =
    trimmedBranch &&
    SAFE_BRANCH_RE.test(trimmedBranch) &&
    !trimmedBranch.startsWith("-") &&
    !trimmedBranch.includes("..")
      ? trimmedBranch
      : null;
  const fetchRef = safeBranch ?? targetSha;

  const fetchArgs: string[] = [
    ...SAFE_GIT_CONFIG_ARGS,
    "-C",
    resolvedRepo,
    "fetch",
    "--filter=blob:none",
    "--no-recurse-submodules",
  ];

  const parsedTs = options.ancestorTimestamp ? Date.parse(options.ancestorTimestamp) : Number.NaN;
  if (!Number.isNaN(parsedTs)) {
    const sinceIso = new Date(parsedTs - 24 * 60 * 60 * 1000).toISOString();
    fetchArgs.push(`--shallow-since=${sinceIso}`);
  } else {
    fetchArgs.push("--deepen=50");
  }
  fetchArgs.push("origin", fetchRef);

  try {
    await execFileAsync("git", fetchArgs, { env: gitEnv, timeout: timeoutMs });
  } catch (err) {
    logger.warn("Could not deepen shallow commit history for ancestry check; treating as non-ancestor", {
      ancestor_sha: baseSha.slice(0, 12),
      descendant_sha: targetSha.slice(0, 12),
      reason: err instanceof Error ? err.message : String(err),
    });
    return false;
  }

  return checkDirect();
}

/**
 * Lấy danh sách các đường dẫn tệp tương đối (POSIX `/`) đã thay đổi giữa `baseCommitSha` (từ job `done` cũ)
 * và `targetCommitSha` (commit hiện tại của repo vừa clone) để phục vụ **Auto-Incremental Doc Reuse**.
 * - Dùng `buildSafeGitEnv()` (SEC-08) và `SAFE_GIT_CONFIG_ARGS` (SEC-04).
 * - Nếu không thể fetch commit nền (VD: repo vừa force-push/rebase hoặc thiếu SHA đầy đủ),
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
  if (!FULL_COMMIT_SHA_RE.test(baseSha) || !/^[0-9a-fA-F]{7,64}$/.test(targetSha)) {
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
