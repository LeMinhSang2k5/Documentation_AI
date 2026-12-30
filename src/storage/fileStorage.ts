import fs from "node:fs/promises";
import path from "node:path";
import type { LocalJobResult } from "../types/index.js";
import { fileExists, readJsonFile, writeJsonFile } from "../utils/fileIO.js";
import { logger } from "../utils/logger.js";

const SAFE_JOB_ID_RE = /^[a-zA-Z0-9_-]+$/;
const DAY_MS = 86_400_000;

/** Số ngày lưu tối đa các thư mục kết quả cục bộ `data/jobs/<job_id>` (mặc định 7 ngày; 0 để tắt theo tuổi). */
export const DEFAULT_LOCAL_JOB_RETENTION_DAYS = 7;
/** Số lượng thư mục job cục bộ giữ lại tối đa trên đĩa cho `pruneOldJobDirs` (mặc định 100; 0 để tắt theo số lượng). */
export const DEFAULT_MAX_LOCAL_JOB_DIRS = 100;

export interface PruneLocalJobsOptions {
  /** Xóa thư mục cũ hơn số ngày này (mặc định: env LOCAL_JOB_RETENTION_DAYS hoặc 7; 0 = không xóa theo ngày). */
  maxAgeDays?: number;
  /** Số thư mục job mới nhất tối đa giữ lại trên đĩa (mặc định: env MAX_LOCAL_JOB_DIRS hoặc 100; 0 = không giới hạn). */
  maxDirs?: number;
  /** Tập `job_id` đang hoạt động cần bảo vệ (không bao giờ xóa dù quá tuổi hoặc vượt `maxDirs`). */
  excludeJobIds?: Iterable<string>;
  /** Mốc thời gian hiện tại tính bằng ms (dùng để kiểm thử deterministic). */
  nowMs?: number;
}

export interface PruneLocalJobsResult {
  scanned: number;
  deletedJobIds: string[];
  kept: number;
}

function parseNonNegativeIntEnv(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw.trim());
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

export function isValidJobId(jobId: string): boolean {
  return SAFE_JOB_ID_RE.test(jobId);
}

export function assertSafeJobId(jobId: string): void {
  if (!isValidJobId(jobId)) {
    throw new Error(`Unsafe job_id rejected: ${jobId}`);
  }
}

export class LocalFileStorage {
  private readonly rootDir: string;
  private readonly jobsBaseDir: string;

  constructor(rootDir: string = process.cwd()) {
    this.rootDir = path.resolve(rootDir);
    this.jobsBaseDir = path.resolve(this.rootDir, "data", "jobs");
  }

  /**
   * Ghi kết quả JSON ra data/jobs/<job_id>/result.json và trả về đường dẫn tương đối chuẩn '/'.
   */
  async saveJobResult(jobId: string, result: LocalJobResult): Promise<string> {
    assertSafeJobId(jobId);

    const targetPath = path.resolve(this.jobsBaseDir, jobId, "result.json");
    if (!targetPath.startsWith(`${this.jobsBaseDir}${path.sep}`)) {
      throw new Error("Path traversal detected while resolving job result path");
    }

    await writeJsonFile(targetPath, result);
    return `data/jobs/${jobId}/result.json`;
  }

  /**
   * Ghi số liệu thực nghiệm ra data/jobs/<job_id>/metrics.json (cạnh result.json), cho CLI preview đọc.
   */
  async saveJobMetrics(jobId: string, metrics: Record<string, unknown>): Promise<string> {
    assertSafeJobId(jobId);

    const targetPath = path.resolve(this.jobsBaseDir, jobId, "metrics.json");
    if (!targetPath.startsWith(`${this.jobsBaseDir}${path.sep}`)) {
      throw new Error("Path traversal detected while resolving job metrics path");
    }

    await writeJsonFile(targetPath, metrics);
    return `data/jobs/${jobId}/metrics.json`;
  }

  /**
   * Ghi bảng AST node hashes (`node_id -> 12-hex SHA-256`) ra file cục bộ `data/jobs/<job_id>/node_hashes.json`
   * (cạnh `result.json`) thay vì nhồi vào cột `metadata` của Supabase để bảo vệ băng thông Egress
   * cho các truy vấn nhẹ (`LIGHTWEIGHT_JOB_COLUMNS`, `listPortalJobsPaginated`, `getUsageOverview`).
   */
  async saveJobNodeHashes(jobId: string, nodeHashes: Record<string, string>): Promise<string> {
    assertSafeJobId(jobId);

    const targetPath = path.resolve(this.jobsBaseDir, jobId, "node_hashes.json");
    if (!targetPath.startsWith(`${this.jobsBaseDir}${path.sep}`)) {
      throw new Error("Path traversal detected while resolving job node hashes path");
    }

    await writeJsonFile(targetPath, nodeHashes);
    return `data/jobs/${jobId}/node_hashes.json`;
  }

  /**
   * Đọc bảng AST node hashes cục bộ từ `data/jobs/<job_id>/node_hashes.json`.
   * Trả về `null` nếu job_id không hợp lệ, file đã bị dọn bởi retention hoặc nội dung hỏng.
   */
  async readJobNodeHashes(jobId: string): Promise<Record<string, string> | null> {
    if (!isValidJobId(jobId)) {
      return null;
    }

    const absPath = path.resolve(this.jobsBaseDir, jobId, "node_hashes.json");
    if (!absPath.startsWith(`${this.jobsBaseDir}${path.sep}`)) {
      return null;
    }

    if (!(await fileExists(absPath))) {
      return null;
    }

    try {
      const raw = await readJsonFile<unknown>(absPath);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return null;
      }
      const validated: Record<string, string> = {};
      let count = 0;
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof value === "string" && /^[0-9a-f]{8,64}$/i.test(value)) {
          validated[key] = value.toLowerCase();
          count += 1;
        }
      }
      return count > 0 ? validated : null;
    } catch {
      return null;
    }
  }

  /**
   * Đọc kết quả JSON từ đường dẫn tương đối result_path (trả về null nếu file không tồn tại).
   */
  async readJobResult(resultPath: string): Promise<LocalJobResult | null> {
    if (!resultPath || resultPath.startsWith("/") || resultPath.includes("..")) {
      return null;
    }

    const absPath = path.resolve(this.rootDir, resultPath);
    if (!absPath.startsWith(`${this.jobsBaseDir}${path.sep}`)) {
      return null;
    }

    if (!(await fileExists(absPath))) {
      return null;
    }

    return readJsonFile<LocalJobResult>(absPath);
  }

  /**
   * Tự động dọn các thư mục kết quả cục bộ quá cũ hoặc vượt trần số lượng trong `data/jobs/`
   * để chống đầy ổ cứng khi chạy lâu dài (các job cũ bị xóa trên đĩa vẫn tự fallback đọc từ Supabase).
   */
  async pruneOldJobDirs(options: PruneLocalJobsOptions = {}): Promise<PruneLocalJobsResult> {
    const maxAgeDays =
      options.maxAgeDays !== undefined &&
      Number.isInteger(options.maxAgeDays) &&
      options.maxAgeDays >= 0
        ? options.maxAgeDays
        : parseNonNegativeIntEnv(
            process.env.LOCAL_JOB_RETENTION_DAYS,
            DEFAULT_LOCAL_JOB_RETENTION_DAYS
          );

    const maxDirs =
      options.maxDirs !== undefined &&
      Number.isInteger(options.maxDirs) &&
      options.maxDirs >= 0
        ? options.maxDirs
        : parseNonNegativeIntEnv(process.env.MAX_LOCAL_JOB_DIRS, DEFAULT_MAX_LOCAL_JOB_DIRS);

    if (maxAgeDays === 0 && maxDirs === 0) {
      return { scanned: 0, deletedJobIds: [], kept: 0 };
    }

    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(this.jobsBaseDir, { withFileTypes: true });
    } catch {
      return { scanned: 0, deletedJobIds: [], kept: 0 };
    }

    const candidates: Array<{ jobId: string; absPath: string; mtimeMs: number }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !isValidJobId(entry.name)) continue;

      const absPath = path.resolve(this.jobsBaseDir, entry.name);
      if (!absPath.startsWith(`${this.jobsBaseDir}${path.sep}`)) continue;

      try {
        const stat = await fs.stat(absPath);
        candidates.push({
          jobId: entry.name,
          absPath,
          mtimeMs: stat.mtimeMs,
        });
      } catch {
        // Bỏ qua thư mục vừa bị xóa song song
      }
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.jobId.localeCompare(b.jobId));

    const nowMs = options.nowMs ?? Date.now();
    const cutoffMs = maxAgeDays > 0 ? nowMs - maxAgeDays * DAY_MS : -Infinity;
    const excludeSet = new Set<string>(options.excludeJobIds ?? []);

    const toDelete: typeof candidates = [];
    let unprotectedKept = 0;

    for (const item of candidates) {
      if (excludeSet.has(item.jobId)) {
        continue;
      }
      const expiredByAge = maxAgeDays > 0 && item.mtimeMs < cutoffMs;
      const exceedsMaxDirs = maxDirs > 0 && unprotectedKept >= maxDirs;

      if (expiredByAge || exceedsMaxDirs) {
        toDelete.push(item);
      } else {
        unprotectedKept += 1;
      }
    }

    const deletedJobIds: string[] = [];
    for (const item of toDelete) {
      try {
        await fs.rm(item.absPath, { recursive: true, force: true });
        deletedJobIds.push(item.jobId);
      } catch (err) {
        logger.warn("Failed to prune old local job directory", {
          job_id: item.jobId,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const keptCount = candidates.length - deletedJobIds.length;
    if (deletedJobIds.length > 0) {
      logger.info("Pruned old local job directories", {
        deleted_count: deletedJobIds.length,
        kept_count: keptCount,
        max_age_days: maxAgeDays,
        max_dirs: maxDirs,
      });
    }

    return {
      scanned: candidates.length,
      deletedJobIds,
      kept: keptCount,
    };
  }
}
