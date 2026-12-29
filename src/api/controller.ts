import crypto from "node:crypto";
import type { RequestHandler } from "express";
import type { ApiKeyStore } from "../storage/apiKeyStore.js";
import type { JobStore } from "../storage/jobStore.js";
import type { DocGranularity } from "../types/index.js";
import { resolveGithubBranchHeadCommit } from "../utils/gitClient.js";
import { logger } from "../utils/logger.js";
import type { AuthenticatedRequest } from "./auth.js";
import { QueueOverloadedError, QueueShuttingDownError, type JobQueue } from "./jobQueue.js";
import { analyzeRequestSchema } from "./schemas.js";

export interface DocsControllerOptions {
  /** Hàm tra cứu nhanh commit HEAD từ GitHub qua `git ls-remote` (cho phép tiêm mock khi test). */
  resolveRemoteHeadCommit?: (repoUrl: string, branch: string) => Promise<string | null>;
  /** Kho lưu API key đa khách hàng (tùy chọn; dùng để kiểm tra hạn mức ngày & xác thực động). */
  apiKeyStore?: ApiKeyStore;
}

function isTruthyEnv(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined) return defaultValue;
  const normalized = value.trim().toLowerCase();
  if (normalized === "") return defaultValue;
  return normalized === "true" || normalized === "1" || normalized === "yes";
}

/**
 * Sinh mã định danh duy nhất cho mỗi job theo định dạng `doc_job_<timestamp>_<6 ký tự hex>`.
 * Vừa dễ sắp xếp theo thời gian tạo, vừa tránh trùng lặp khi nhiều request đến cùng mili-giây.
 */
function generateJobId(): string {
  const ts = Date.now();
  const suffix = crypto.randomBytes(3).toString("hex");
  return `doc_job_${ts}_${suffix}`;
}

/**
 * Factory đóng gói `jobStore` và `jobQueue` trong closure cho 2 hàm HTTP handler
 * (`analyzeRepo` và `getJobStatus`), giúp tách biệt hoàn toàn với `fs` / Supabase trực tiếp
 * và dễ dàng tiêm bản giả lập (Mock) khi chạy kiểm thử tự động.
 */
export function createDocsController(
  jobStore: JobStore,
  jobQueue: JobQueue,
  options: DocsControllerOptions = {}
) {
  const resolveRemoteHeadCommit =
    options.resolveRemoteHeadCommit ?? resolveGithubBranchHeadCommit;

  /**
   * Handler cho `POST /api/v1/docs/analyze`:
   * 1. Validate request body bằng Zod (`analyzeRequestSchema`); sai trả ngay `400 INVALID_INPUT`.
   * 2. Áp dụng chính sách độ mịn (`granularity`) & kiểm tra cache thông minh theo commit (tắt bằng `DISABLE_JOB_CACHE=true`).
   * 3. Tạo bản ghi job (`status: "processing"`) vào `JobStore` (chờ `await` xong để chống lỗi 404 khi poll ngay).
   * 4. Đẩy tác vụ phân tích vào `jobQueue.enqueue(...)` mà KHÔNG `await`, trả ngay `202 Accepted`.
   */
  const analyzeRepo: RequestHandler = async (req, res, next) => {
    try {
      // Bước 1: Kiểm tra và chuẩn hóa dữ liệu đầu vào bằng Zod
      const parsed = analyzeRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        const firstIssue = parsed.error.issues[0];
        const fieldPath = firstIssue?.path.length ? `${firstIssue.path.join(".")}: ` : "";
        res.status(400).json({
          error: {
            code: "INVALID_INPUT",
            message: `${fieldPath}${firstIssue?.message ?? "Invalid request payload"}`,
          },
        });
        return;
      }

      const rawPayload = parsed.data;
      const envDefaultGranularity: DocGranularity =
        (process.env.DOC_GRANULARITY ?? "").trim().toLowerCase() === "node"
          ? "node"
          : "module";
      const defaultGranularity: DocGranularity =
        jobQueue.getDefaultGranularity?.() ?? envDefaultGranularity;
      const allowClientGranularity = isTruthyEnv(
        process.env.ALLOW_CLIENT_GRANULARITY,
        true
      );

      // Bảo vệ chính sách server: nếu khóa `ALLOW_CLIENT_GRANULARITY=false`, từ chối 403 khi client cố ép đổi chế độ
      if (
        !allowClientGranularity &&
        rawPayload.granularity !== undefined &&
        rawPayload.granularity !== defaultGranularity
      ) {
        res.status(403).json({
          error: {
            code: "GRANULARITY_OVERRIDE_DISABLED",
            message: "Client-specified granularity override is disabled by server policy",
          },
        });
        return;
      }

      const effectiveGranularity: DocGranularity =
        rawPayload.granularity ?? defaultGranularity;
      // Bảo vệ chống client lạ spam `force_refresh: true` đốt quota LLM: mặc định bỏ qua trừ khi server bật `ALLOW_CLIENT_FORCE_REFRESH=true`
      const allowClientForceRefresh = isTruthyEnv(
        process.env.ALLOW_CLIENT_FORCE_REFRESH,
        false
      );
      const effectiveForceRefresh =
        allowClientForceRefresh && Boolean(rawPayload.force_refresh);
      const payload = {
        ...rawPayload,
        granularity: effectiveGranularity,
        ...(effectiveForceRefresh ? { force_refresh: true } : { force_refresh: undefined }),
      };

      const disableJobCache =
        isTruthyEnv(process.env.DISABLE_JOB_CACHE, false) || effectiveForceRefresh;

      // Idempotency & Cache thông minh theo commit:
      // - Luôn chống bấm đúp khi job đang `processing` và tự dọn job mồ côi sau restart.
      // - Khi bật `DISABLE_JOB_CACHE=true` (Dev/QA test đo token), bỏ qua cache của job đã `done` (`skip_done_cache: true`) để luôn chạy mới.
      if (jobStore.findReusableJob) {
        const reusable = await jobStore.findReusableJob({
          repo_url: payload.repo_url,
          branch: payload.branch,
          commit_sha: payload.commit_sha,
          changed_files: payload.changed_files,
          doc_granularity: effectiveGranularity,
          skip_done_cache: disableJobCache,
          resolveLatestCommit: () =>
            resolveRemoteHeadCommit(payload.repo_url, payload.branch),
        });
        if (reusable) {
          // Chống kẹt job mồ côi: nếu DB còn trạng thái "processing" từ tiến trình server cũ đã tắt
          // nhưng hàng đợi RAM hiện tại không hề có job này -> đánh dấu failed và chạy job mới ngay
          const isOrphanProcessing =
            reusable.status === "processing" &&
            typeof jobQueue.hasJob === "function" &&
            !jobQueue.hasJob(reusable.job_id);

          if (isOrphanProcessing) {
            try {
              await jobStore.update(reusable.job_id, {
                status: "failed",
                error: {
                  code: "JOB_INTERRUPTED",
                  message:
                    "Previous worker process stopped before job completed; starting a new job.",
                },
              });
            } catch {
              // Không chặn tạo job mới nếu cập nhật bản ghi mồ côi gặp lỗi tạm thời
            }
          } else {
            res.status(202).json({
              job_id: reusable.job_id,
              status: reusable.status,
              deduplicated: true,
            });
            return;
          }
        }
      }

      // Từ chối nhận job mới khi server đang Graceful Shutdown (trước khi tạo bản ghi job để tránh orphan DB row)
      if (jobQueue.isShuttingDown?.()) {
        res.setHeader("Retry-After", "30");
        res.status(503).json({
          error: {
            code: "SERVER_SHUTTING_DOWN",
            message: "Server is shutting down. Please retry shortly.",
          },
        });
        return;
      }

      // Chống quá tải bộ nhớ (SEC-03): kiểm tra trần hàng đợi TRƯỚC khi tạo bản ghi job mới
      if (jobQueue.isFull?.()) {
        logger.warn("Rejecting analyze request because job queue is full", {
          pending_count: jobQueue.getPendingCount?.(),
        });
        res.setHeader("Retry-After", "30");
        res.status(503).json({
          error: {
            code: "QUEUE_OVERLOADED",
            message: "Analysis queue is temporarily full. Please retry later.",
          },
        });
        return;
      }

      // Kiểm tra hạn mức số job/ngày riêng cho từng API Key cấp phát từ Portal (chống đốt quota LLM)
      const apiAuth = (req as AuthenticatedRequest).apiAuth;
      if (
        apiAuth?.source === "db" &&
        apiAuth.keyId &&
        apiAuth.dailyJobQuota !== null &&
        apiAuth.dailyJobQuota > 0 &&
        options.apiKeyStore
      ) {
        const usedToday = await options.apiKeyStore.countJobsTodayForKey(apiAuth.keyId);
        if (usedToday >= apiAuth.dailyJobQuota) {
          res.setHeader("Retry-After", "3600");
          res.status(429).json({
            error: {
              code: "DAILY_QUOTA_EXCEEDED",
              message: `Daily job quota reached (${usedToday}/${apiAuth.dailyJobQuota}). Try again tomorrow or upgrade key quota.`,
            },
          });
          return;
        }
      }

      const jobId = generateJobId();

      // Bước 2: Lưu bản ghi job trạng thái "processing" trước khi trả 202 để tránh race condition
      await jobStore.create({
        job_id: jobId,
        repo_url: payload.repo_url,
        branch: payload.branch,
        commit_sha: payload.commit_sha,
        changed_files: payload.changed_files,
        status: "processing",
        result_path: null,
        code_map: null,
        documents: null,
        metadata: {
          doc_granularity: effectiveGranularity,
          ...(apiAuth?.keyId
            ? {
                api_key_id: apiAuth.keyId,
                owner_user_id: apiAuth.ownerUserId,
                api_key_name: apiAuth.name,
              }
            : {}),
        },
        error: null,
      });

      // Bước 3: Chạy nền bất đồng bộ — tuyệt đối không await trước khi trả 202
      try {
        jobQueue.enqueue(jobId, payload);
      } catch (enqueueErr) {
        if (enqueueErr instanceof QueueShuttingDownError) {
          await jobStore
            .update(jobId, {
              status: "failed",
              error: {
                code: "SERVER_SHUTDOWN",
                message: enqueueErr.message,
              },
            })
            .catch((updateErr) => {
              logger.error("Failed to mark rejected shutdown job as failed", {
                job_id: jobId,
                reason: updateErr instanceof Error ? updateErr.message : String(updateErr),
              });
            });
          res.setHeader("Retry-After", "30");
          res.status(503).json({
            error: {
              code: "SERVER_SHUTTING_DOWN",
              message: "Server is shutting down. Please retry shortly.",
            },
          });
          return;
        }
        if (enqueueErr instanceof QueueOverloadedError) {
          // Trường hợp hiếm: 2 request đến đồng thời lấp đầy slot cuối giữa bước create và enqueue
          await jobStore
            .update(jobId, {
              status: "failed",
              error: {
                code: "QUEUE_OVERLOADED",
                message: enqueueErr.message,
              },
            })
            .catch((updateErr) => {
              logger.error("Failed to mark rejected overloaded job as failed", {
                job_id: jobId,
                reason: updateErr instanceof Error ? updateErr.message : String(updateErr),
              });
            });
          res.setHeader("Retry-After", "30");
          res.status(503).json({
            error: {
              code: "QUEUE_OVERLOADED",
              message: "Analysis queue is temporarily full. Please retry later.",
            },
          });
          return;
        }
        throw enqueueErr;
      }

      // Bước 4: Phản hồi ngay 202 Accepted cho client (Nhóm 2.2) bắt đầu poll kết quả
      res.status(202).json({
        job_id: jobId,
        status: "processing",
      });
    } catch (err) {
      // Chuyển mọi ngoại lệ bất ngờ (VD: lỗi kết nối DB) xuống Global Error Handler ở src/index.ts
      next(err);
    }
  };

  /**
   * Handler cho `GET /api/v1/docs/jobs/:job_id`:
   * - Không tìm thấy job -> `404 Not Found` (`JOB_NOT_FOUND`).
   * - Đang xử lý -> `200 OK` với `{ job_id, status: "processing" }`.
   * - Thất bại -> `200 OK` với `{ job_id, status: "failed", error: { code, message } }`.
   * - Hoàn tất -> `200 OK` với `{ job_id, status: "done", commit_sha, code_map, documents }`.
   */
  const getJobStatus: RequestHandler = async (req, res, next) => {
    try {
      const rawParam = req.params.job_id;
      const jobId = Array.isArray(rawParam) ? rawParam[0] : rawParam;

      if (!jobId) {
        res.status(404).json({
          error: {
            code: "JOB_NOT_FOUND",
            message: "Job not found",
          },
        });
        return;
      }

      // Fast-path đọc tiến độ trực tiếp từ RAM khi job đang chờ/chạy trong tiến trình hiện tại
      // -> 0 query Supabase, phản hồi < 1ms dù client (Nhóm 2.2) poll định kỳ 3-5 giây/lần
      const liveProgress = jobQueue.getProgress?.(jobId) ?? null;
      if (liveProgress) {
        res.status(200).json({
          job_id: jobId,
          status: "processing",
          progress: liveProgress,
        });
        return;
      }

      // Tra cứu bản ghi job qua JobStore (tự ưu tiên file local & fallback sang Supabase nếu cần)
      const job = await jobStore.get(jobId);
      if (!job) {
        res.status(404).json({
          error: {
            code: "JOB_NOT_FOUND",
            message: `Job '${jobId}' not found`,
          },
        });
        return;
      }

      // Cách ly Multi-Tenant (chống BOLA/IDOR): khóa động của khách hàng B không thể xem job thuộc khách hàng A
      const apiAuth = (req as AuthenticatedRequest).apiAuth;
      if (apiAuth?.source === "db" && apiAuth.ownerUserId) {
        const jobOwner =
          job.owner_user_id ?? (job.metadata?.owner_user_id as string | undefined) ?? null;
        if (jobOwner && jobOwner !== apiAuth.ownerUserId) {
          res.status(404).json({
            error: {
              code: "JOB_NOT_FOUND",
              message: `Job '${jobId}' not found`,
            },
          });
          return;
        }
      }

      // Trạng thái 1: Tiến trình nền vẫn đang clone/parse/gọi AI
      if (job.status === "processing") {
        res.status(200).json({
          job_id: job.job_id,
          status: "processing",
        });
        return;
      }

      // Trạng thái 2: Tiến trình nền gặp sự cố -> vẫn trả 200 OK kèm chi tiết lỗi nghiệp vụ
      if (job.status === "failed") {
        res.status(200).json({
          job_id: job.job_id,
          status: "failed",
          error: job.error ?? {
            code: "JOB_PROCESSING_FAILED",
            message: "Documentation generation failed",
          },
        });
        return;
      }

      // Trạng thái 3: Hoàn tất thành công -> gắn ETag bất biến để client gửi If-None-Match nhận 304 (0 byte)
      const commitSha = job.commit_sha ?? "";
      const etag = `W/"${job.job_id}-${commitSha || "done"}"`;
      res.setHeader("ETag", etag);
      res.setHeader("Cache-Control", "private, max-age=0, must-revalidate");

      const ifNoneMatch = req.header("if-none-match")?.trim();
      if (ifNoneMatch && (ifNoneMatch === etag || ifNoneMatch === `*` || ifNoneMatch === `"${job.job_id}-${commitSha || "done"}"`)) {
        res.status(304).end();
        return;
      }

      res.status(200).json({
        job_id: job.job_id,
        status: "done",
        commit_sha: commitSha,
        code_map: job.code_map ?? [],
        documents: job.documents ?? [],
      });
    } catch (err) {
      next(err);
    }
  };

  return {
    analyzeRepo,
    getJobStatus,
  };
}
