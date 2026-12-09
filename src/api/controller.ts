import crypto from "node:crypto";
import type { RequestHandler } from "express";
import type { JobStore } from "../storage/jobStore.js";
import { logger } from "../utils/logger.js";
import { QueueOverloadedError, type JobQueue } from "./jobQueue.js";
import { analyzeRequestSchema } from "./schemas.js";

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
export function createDocsController(jobStore: JobStore, jobQueue: JobQueue) {
  /**
   * Handler cho `POST /api/v1/docs/analyze`:
   * 1. Validate request body bằng Zod (`analyzeRequestSchema`); sai trả ngay `400 INVALID_INPUT`.
   * 2. Tạo bản ghi job (`status: "processing"`) vào `JobStore` (chờ `await` xong để chống lỗi 404 khi poll ngay).
   * 3. Đẩy tác vụ phân tích vào `jobQueue.enqueue(...)` mà KHÔNG `await`.
   * 4. Trả ngay `202 Accepted` kèm `{ job_id, status: "processing" }`.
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

      const payload = parsed.data;

      // Idempotency: tái sử dụng job đang chạy trùng hoặc job đã hoàn tất trùng đúng commit_sha
      if (jobStore.findReusableJob) {
        const reusable = await jobStore.findReusableJob({
          repo_url: payload.repo_url,
          branch: payload.branch,
          commit_sha: payload.commit_sha,
          changed_files: payload.changed_files,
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
        metadata: {},
        error: null,
      });

      // Bước 3: Chạy nền bất đồng bộ — tuyệt đối không await trước khi trả 202
      try {
        jobQueue.enqueue(jobId, payload);
      } catch (enqueueErr) {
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

      // Trạng thái 3: Hoàn tất thành công -> trả trọn bộ bản đồ code_map & tài liệu documents
      res.status(200).json({
        job_id: job.job_id,
        status: "done",
        commit_sha: job.commit_sha ?? "",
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
