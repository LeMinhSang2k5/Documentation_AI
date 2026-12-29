import type { SupabaseClient } from "@supabase/supabase-js";
import type { DocGranularity, JobPatch, JobRecord, NewJobRecord } from "../types/index.js";
import { FULL_COMMIT_SHA_RE, parseSafeGithubRepoUrl } from "../utils/gitClient.js";
import { publishJobRecord } from "../utils/jobEventBus.js";
import { logger } from "../utils/logger.js";
import { isValidJobId, LocalFileStorage } from "./fileStorage.js";

export interface ReusableJobQuery {
  repo_url: string;
  branch: string;
  commit_sha: string | null;
  changed_files: string[];
  /** Độ mịn tài liệu của request hiện tại để không trả nhầm cache giữa `module` và `node` */
  doc_granularity?: DocGranularity;
  /** Bỏ qua cache của job đã `done` (dùng khi dev bật `DISABLE_JOB_CACHE=true` để test AI/token) */
  skip_done_cache?: boolean;
  /** Hàm tra cứu lười (lazy) mã commit HEAD mới nhất qua `git ls-remote` — chỉ gọi khi DB đã có job `done` của repo này */
  resolveLatestCommit?: () => Promise<string | null>;
}

export interface JobStore {
  create(job: NewJobRecord): Promise<JobRecord>;
  get(jobId: string): Promise<JobRecord | null>;
  update(jobId: string, patch: JobPatch): Promise<JobRecord>;
  findReusableJob?(query: ReusableJobQuery): Promise<JobRecord | null>;
  findLatestDoneJob?(
    repoUrl: string,
    docGranularity: DocGranularity,
    branch?: string
  ): Promise<JobRecord | null>;
  markStaleProcessingJobsFailed?(maxAgeMs?: number): Promise<number>;
}

function normalizeChangedFilesKey(files: string[]): string {
  return [...files].sort((a, b) => a.localeCompare(b)).join("|");
}

function getRepoUrlQueryVariants(rawUrl: string): string[] {
  const trimmed = rawUrl.trim();
  const safeRepo = parseSafeGithubRepoUrl(trimmed);
  if (!safeRepo) {
    return trimmed ? [trimmed] : [];
  }
  return Array.from(
    new Set([trimmed, safeRepo.normalizedUrl, `${safeRepo.normalizedUrl}.git`])
  );
}

function resolveRecordGranularity(record: JobRecord): DocGranularity {
  const raw = record.metadata?.doc_granularity;
  return raw === "node" ? "node" : "module";
}

function resolveRecordBranch(record: JobRecord): string {
  const resolved = record.metadata?.resolved_branch;
  return typeof resolved === "string" && resolved.trim().length > 0
    ? resolved.trim()
    : record.branch;
}

/**
 * Khóa sắp xếp độ mới của một job `done`:
 * Ưu tiên `metadata.commit_timestamp` (thời gian commit thật trên Git) trước `created_at`
 * để một job chạy lại commit lịch sử `abc1` không bao giờ cướp mốc mới nhất của commit `abc2`.
 */
function resolveRecordRecencyKey(record: JobRecord): string {
  const rawTs = record.metadata?.commit_timestamp;
  if (typeof rawTs === "string" && !Number.isNaN(Date.parse(rawTs))) {
    return new Date(rawTs).toISOString();
  }
  return String(record.created_at ?? "");
}

/**
 * Loại bỏ ký tự NUL (`\u0000`) và lone UTF-16 surrogates khỏi chuỗi trước khi ghi vào cột `jsonb`
 * của PostgreSQL/Supabase (Postgres từ chối `\u0000` bằng lỗi `unsupported Unicode escape sequence`).
 */
export function sanitizePostgresString(input: string): string {
  // Xóa toàn bộ ký tự NUL và thay lone surrogate (high không kèm low, hoặc low đứng lẻ) bằng ký tự trống
  let out = input.includes("\u0000") ? input.replace(/\u0000/g, "") : input;
  // eslint-disable-next-line no-control-regex
  if (/[\uD800-\uDFFF]/.test(out)) {
    let cleaned = "";
    for (let i = 0; i < out.length; i++) {
      const code = out.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = out.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          cleaned += out[i]! + out[i + 1]!;
          i += 1;
        }
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        // Bỏ qua low surrogate đứng lẻ
      } else {
        cleaned += out[i]!;
      }
    }
    out = cleaned;
  }
  return out;
}

/** Đệ quy làm sạch mọi chuỗi trong payload trước khi đẩy vào cột `jsonb` của Supabase/PostgreSQL. */
export function sanitizeForPostgresJsonb<T>(value: T): T {
  if (typeof value === "string") {
    return sanitizePostgresString(value) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeForPostgresJsonb(item)) as unknown as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[sanitizePostgresString(k)] = sanitizeForPostgresJsonb(v);
    }
    return out as T;
  }
  return value;
}

const TABLE_NAME = "doc_jobs";

/**
 * Danh sách cột nhẹ không kèm 2 cột JSONB nặng (`code_map`, `documents`) để tiết kiệm tối đa
 * băng thông Supabase Egress khi kiểm tra cache hoặc khi file `result.json` local đã tồn tại sẵn.
 */
const LIGHTWEIGHT_JOB_COLUMNS =
  "job_id, repo_url, branch, commit_sha, changed_files, status, result_path, metadata, error, created_at, updated_at";

export class SupabaseJobStore implements JobStore {
  constructor(
    private readonly supabase: SupabaseClient,
    private readonly fileStorage: LocalFileStorage = new LocalFileStorage()
  ) {}

  async create(job: NewJobRecord): Promise<JobRecord> {
    const { data, error } = await this.supabase
      .from(TABLE_NAME)
      .insert(
        sanitizeForPostgresJsonb({
          job_id: job.job_id,
          repo_url: job.repo_url,
          branch: job.branch,
          commit_sha: job.commit_sha,
          changed_files: job.changed_files,
          status: job.status,
          result_path: job.result_path,
          code_map: job.code_map,
          documents: job.documents,
          metadata: job.metadata,
          error: job.error,
        })
      )
      .select("*")
      .single();

    if (error || !data) {
      throw new Error(`Supabase insert failed: ${error?.message ?? "No row returned"}`);
    }

    publishJobRecord(data as JobRecord);
    return data as JobRecord;
  }

  async get(jobId: string): Promise<JobRecord | null> {
    if (!isValidJobId(jobId)) {
      return null;
    }

    // Truy vấn các cột nhẹ trước để tránh kéo hàng MB `code_map`/`documents` từ Supabase Cloud khi đã có file local
    const { data, error } = await this.supabase
      .from(TABLE_NAME)
      .select(LIGHTWEIGHT_JOB_COLUMNS)
      .eq("job_id", jobId)
      .maybeSingle();

    if (error) {
      throw new Error(`Supabase select failed: ${error.message}`);
    }

    if (!data) {
      return null;
    }

    const record: JobRecord = {
      ...(data as JobRecord),
      code_map: (data as JobRecord).code_map ?? null,
      documents: (data as JobRecord).documents ?? null,
    };

    // Ưu tiên đọc từ file JSON local nếu job đã hoàn tất và có result_path;
    // Chỉ truy vấn bổ sung 2 cột backup (`code_map`, `documents`) từ Supabase khi file local bị thiếu hoặc không đọc được.
    if (record.status === "done") {
      if (record.result_path) {
        try {
          const localData = await this.fileStorage.readJobResult(record.result_path);
          if (localData) {
            return {
              ...record,
              commit_sha: localData.commit_sha,
              code_map: localData.code_map,
              documents: localData.documents,
            };
          }
          logger.warn("Local result file missing; falling back to Supabase backup", {
            job_id: jobId,
            result_path: record.result_path,
          });
        } catch (readErr) {
          logger.warn("Failed reading local result file; falling back to Supabase backup", {
            job_id: jobId,
            reason: readErr instanceof Error ? readErr.message : String(readErr),
          });
        }
      }

      if (record.code_map === null || record.documents === null) {
        const { data: backupData, error: backupError } = await this.supabase
          .from(TABLE_NAME)
          .select("code_map, documents")
          .eq("job_id", jobId)
          .maybeSingle();

        if (!backupError && backupData) {
          const payload = backupData as Pick<JobRecord, "code_map" | "documents">;
          return {
            ...record,
            code_map: payload.code_map ?? null,
            documents: payload.documents ?? null,
          };
        }
      }
    }

    return record;
  }

  async update(jobId: string, patch: JobPatch): Promise<JobRecord> {
    const updatePayload: Record<string, unknown> = sanitizeForPostgresJsonb({
      ...patch,
      updated_at: new Date().toISOString(),
    });

    const { data, error } = await this.supabase
      .from(TABLE_NAME)
      .update(updatePayload)
      .eq("job_id", jobId)
      .select(LIGHTWEIGHT_JOB_COLUMNS)
      .single();

    if (error || !data) {
      throw new Error(`Supabase update failed: ${error?.message ?? "No row returned"}`);
    }

    publishJobRecord(data as JobRecord);
    return data as JobRecord;
  }

  /**
   * Kiểm tra Idempotency / Cache thông minh theo `(repo_url, commit_sha, changed_files, doc_granularity)`:
   * - Chuẩn hóa biến thể URL có/không có `.git` để không bị miss cache.
   * - Nếu có job đang `processing` trùng khớp -> tái sử dụng ngay để tránh chạy trùng tốn token.
   * - Nếu có job đã `done` (trừ khi `skip_done_cache = true`):
   *   - Nếu client ghim sẵn `commit_sha`: so trực tiếp với `record.commit_sha`.
   *   - Nếu client để `commit_sha = null`: chỉ gọi `resolveLatestCommit()` (`git ls-remote`) khi DB thực sự có job `done`
   *     của repo đó, rồi so với commit HEAD mới nhất trên GitHub.
   */
  async findReusableJob(query: ReusableJobQuery): Promise<JobRecord | null> {
    try {
      const urlVariants = getRepoUrlQueryVariants(query.repo_url);
      if (urlVariants.length === 0) {
        return null;
      }

      const byJobId = new Map<string, JobRecord>();
      for (const candidateUrl of urlVariants) {
        const builder = this.supabase
          .from(TABLE_NAME)
          .select(LIGHTWEIGHT_JOB_COLUMNS)
          .eq("repo_url", candidateUrl);

        if (typeof builder.order !== "function") {
          return null;
        }

        const { data, error } = await builder
          .order("created_at", { ascending: false })
          .limit(20);

        if (error || !Array.isArray(data)) {
          continue;
        }

        for (const raw of data) {
          const rec = raw as JobRecord;
          if (rec?.job_id && !byJobId.has(rec.job_id)) {
            byJobId.set(rec.job_id, rec);
          }
        }
      }

      if (byJobId.size === 0) {
        return null;
      }

      const sortedRecords = [...byJobId.values()].sort((a, b) =>
        String(b.created_at ?? "").localeCompare(String(a.created_at ?? ""))
      );

      const targetFilesKey = normalizeChangedFilesKey(query.changed_files);
      const matchingScopeRecords = sortedRecords.filter((record) => {
        const recordFilesKey = normalizeChangedFilesKey(
          Array.isArray(record.changed_files) ? record.changed_files : []
        );
        if (recordFilesKey !== targetFilesKey) return false;
        if (
          query.doc_granularity &&
          resolveRecordGranularity(record) !== query.doc_granularity
        ) {
          return false;
        }
        return true;
      });

      // Ưu tiên 1: Chống spam khi có job cùng phạm vi đang chạy (`processing`)
      for (const record of matchingScopeRecords) {
        if (record.status !== "processing") continue;
        if (record.branch !== query.branch) continue;
        if (
          query.commit_sha === null ||
          (record.commit_sha !== null &&
            record.commit_sha.toLowerCase().startsWith(query.commit_sha.toLowerCase()))
        ) {
          return record;
        }
      }

      // Ưu tiên 2: Cache theo commit đã hoàn tất (`done`)
      if (query.skip_done_cache) {
        return null;
      }

      const doneRecords = matchingScopeRecords.filter((record) => {
        if (record.status !== "done") return false;
        if (typeof record.commit_sha !== "string" || record.commit_sha.trim().length === 0) {
          return false;
        }
        // Chính sách Strict branch: chỉ tái sử dụng cache thuộc đúng nhánh được yêu cầu
        const resolvedBranch =
          typeof record.metadata?.resolved_branch === "string" &&
          record.metadata.resolved_branch.trim().length > 0
            ? record.metadata.resolved_branch.trim()
            : record.branch;
        return resolvedBranch === query.branch || record.branch === query.branch;
      });
      if (doneRecords.length === 0) {
        return null;
      }

      let targetCommitSha = query.commit_sha ? query.commit_sha.trim().toLowerCase() : null;
      if (!targetCommitSha && typeof query.resolveLatestCommit === "function") {
        const latestRemoteSha = await query.resolveLatestCommit();
        targetCommitSha = latestRemoteSha ? latestRemoteSha.trim().toLowerCase() : null;
      }

      if (!targetCommitSha) {
        return null;
      }

      for (const record of doneRecords) {
        const recordSha = record.commit_sha!.trim().toLowerCase();
        if (recordSha.startsWith(targetCommitSha)) {
          return record;
        }
      }

      return null;
    } catch {
      return null;
    }
  }

  /**
   * Tìm job `done` toàn phần (`changed_files = []`) gần nhất của cùng `(repo_url, doc_granularity[, branch])`
   * để làm điểm tựa cho **Auto-Incremental Doc Reuse** và **Incremental Overview Patch**.
   * Sắp xếp ưu tiên theo `metadata.commit_timestamp DESC` (fallback `created_at DESC`) để chống ô nhiễm mốc mới nhất
   * khi có request chạy lại commit lịch sử.
   */
  async findLatestDoneJob(
    repoUrl: string,
    docGranularity: DocGranularity,
    branch?: string
  ): Promise<JobRecord | null> {
    try {
      const urlVariants = getRepoUrlQueryVariants(repoUrl);
      if (urlVariants.length === 0) return null;

      const byJobId = new Map<string, JobRecord>();
      for (const candidateUrl of urlVariants) {
        const builder = this.supabase
          .from(TABLE_NAME)
          .select(LIGHTWEIGHT_JOB_COLUMNS)
          .eq("repo_url", candidateUrl);

        if (typeof builder.order !== "function") return null;

        const { data, error } = await builder
          .order("created_at", { ascending: false })
          .limit(20);

        if (error || !Array.isArray(data)) continue;
        for (const raw of data) {
          const rec = raw as JobRecord;
          if (rec?.job_id && !byJobId.has(rec.job_id)) {
            byJobId.set(rec.job_id, rec);
          }
        }
      }

      const sorted = [...byJobId.values()].sort(
        (a, b) =>
          resolveRecordRecencyKey(b).localeCompare(resolveRecordRecencyKey(a)) ||
          String(b.created_at ?? "").localeCompare(String(a.created_at ?? ""))
      );

      for (const record of sorted) {
        if (record.status !== "done") continue;
        if (!record.commit_sha || !FULL_COMMIT_SHA_RE.test(record.commit_sha.trim())) continue;
        if (Array.isArray(record.changed_files) && record.changed_files.length > 0) continue;
        if (resolveRecordGranularity(record) !== docGranularity) continue;
        if (branch) {
          const recBranch = resolveRecordBranch(record);
          if (recBranch !== branch && record.branch !== branch) continue;
        }
        // Hydrate đầy đủ code_map & documents qua `this.get` (tận dụng Dual Storage Local/Supabase)
        return (await this.get(record.job_id)) ?? record;
      }

      return null;
    } catch {
      return null;
    }
  }

  /**
   * Tự động đánh dấu `failed` các job bị treo ở trạng thái `processing` quá thời gian quy định
   * (thường xảy ra nếu server bị restart đột ngột giữa lúc worker đang chạy).
   */
  async markStaleProcessingJobsFailed(maxAgeMs: number = 15 * 60 * 1000): Promise<number> {
    const cutoffIso = new Date(Date.now() - maxAgeMs).toISOString();
    const { data, error } = await this.supabase
      .from(TABLE_NAME)
      .update({
        status: "failed",
        updated_at: new Date().toISOString(),
        error: {
          code: "JOB_STALE_TIMEOUT",
          message: "Job exceeded stale processing timeout (server restarted or worker interrupted)",
        },
      })
      .eq("status", "processing")
      .lt("updated_at", cutoffIso)
      .select("job_id");

    if (error) {
      throw new Error(`Failed to recover stale processing jobs: ${error.message}`);
    }

    const recoveredCount = Array.isArray(data) ? data.length : 0;
    if (recoveredCount > 0) {
      logger.warn("Marked stale processing jobs as failed on recovery", {
        recovered_count: recoveredCount,
      });
    }
    return recoveredCount;
  }
}
