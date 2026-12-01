import type { SupabaseClient } from "@supabase/supabase-js";
import type { JobPatch, JobRecord, NewJobRecord } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { isValidJobId, LocalFileStorage } from "./fileStorage.js";

export interface ReusableJobQuery {
  repo_url: string;
  branch: string;
  commit_sha: string | null;
  changed_files: string[];
}

export interface JobStore {
  create(job: NewJobRecord): Promise<JobRecord>;
  get(jobId: string): Promise<JobRecord | null>;
  update(jobId: string, patch: JobPatch): Promise<JobRecord>;
  findReusableJob?(query: ReusableJobQuery): Promise<JobRecord | null>;
  markStaleProcessingJobsFailed?(maxAgeMs?: number): Promise<number>;
}

function normalizeChangedFilesKey(files: string[]): string {
  return [...files].sort((a, b) => a.localeCompare(b)).join("|");
}

const TABLE_NAME = "doc_jobs";

export class SupabaseJobStore implements JobStore {
  constructor(
    private readonly supabase: SupabaseClient,
    private readonly fileStorage: LocalFileStorage = new LocalFileStorage()
  ) {}

  async create(job: NewJobRecord): Promise<JobRecord> {
    const { data, error } = await this.supabase
      .from(TABLE_NAME)
      .insert({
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
      .select("*")
      .single();

    if (error || !data) {
      throw new Error(`Supabase insert failed: ${error?.message ?? "No row returned"}`);
    }

    return data as JobRecord;
  }

  async get(jobId: string): Promise<JobRecord | null> {
    if (!isValidJobId(jobId)) {
      return null;
    }

    const { data, error } = await this.supabase
      .from(TABLE_NAME)
      .select("*")
      .eq("job_id", jobId)
      .maybeSingle();

    if (error) {
      throw new Error(`Supabase select failed: ${error.message}`);
    }

    if (!data) {
      return null;
    }

    const record = data as JobRecord;

    // Ưu tiên đọc từ file JSON local nếu job đã hoàn tất và có result_path;
    // Nếu file local bị xóa hoặc chạy trên máy khác, tự động fallback sang bản backup trên Supabase.
    if (record.status === "done" && record.result_path) {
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

    return record;
  }

  async update(jobId: string, patch: JobPatch): Promise<JobRecord> {
    const updatePayload: Record<string, unknown> = {
      ...patch,
      updated_at: new Date().toISOString(),
    };

    const { data, error } = await this.supabase
      .from(TABLE_NAME)
      .update(updatePayload)
      .eq("job_id", jobId)
      .select("*")
      .single();

    if (error || !data) {
      throw new Error(`Supabase update failed: ${error?.message ?? "No row returned"}`);
    }

    return data as JobRecord;
  }

  /**
   * Kiểm tra Idempotency / chống spam job trùng theo `(repo_url, branch, commit_sha, changed_files)`:
   * - Nếu có job đang `processing` trùng khớp -> tái sử dụng ngay để tránh chạy trùng tốn token.
   * - Nếu client ghim rõ `commit_sha` (không null) và đã có job `done` trùng khớp -> tái sử dụng cache kết quả.
   */
  async findReusableJob(query: ReusableJobQuery): Promise<JobRecord | null> {
    try {
      const builder = this.supabase
        .from(TABLE_NAME)
        .select("*")
        .eq("repo_url", query.repo_url);

      if (typeof builder.order !== "function") {
        return null;
      }

      const { data, error } = await builder
        .order("created_at", { ascending: false })
        .limit(20);

      if (error || !Array.isArray(data)) {
        return null;
      }

      const targetFilesKey = normalizeChangedFilesKey(query.changed_files);
      for (const raw of data) {
        const record = raw as JobRecord;
        if (record.branch !== query.branch) continue;
        const recordFilesKey = normalizeChangedFilesKey(
          Array.isArray(record.changed_files) ? record.changed_files : []
        );
        if (recordFilesKey !== targetFilesKey) continue;

        if (record.status === "processing") {
          if (query.commit_sha === null || record.commit_sha === query.commit_sha) {
            return record;
          }
        } else if (
          record.status === "done" &&
          query.commit_sha !== null &&
          record.commit_sha !== null &&
          record.commit_sha.toLowerCase().startsWith(query.commit_sha.toLowerCase())
        ) {
          return record;
        }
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
