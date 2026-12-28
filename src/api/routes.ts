import { Router } from "express";
import type { JobStore } from "../storage/jobStore.js";
import { createApiKeyAuthMiddleware, requireApiScope } from "./auth.js";
import { createDocsController, type DocsControllerOptions } from "./controller.js";
import type { JobQueue } from "./jobQueue.js";
import { createApiKeyRateLimiter } from "./rateLimit.js";

/**
 * Tạo Express Router cho nhánh `/api/v1/docs` (được gắn tiền tố tại `src/index.ts`).
 * - Chỉ phụ thuộc vào interface `JobStore` (CRUD trạng thái job) và `JobQueue` (hàng đợi chạy ngầm).
 * - Hỗ trợ cả khóa tĩnh `.env` (Nhóm 2.2) lẫn khóa đa khách hàng cấp phát từ Web Portal (`apiKeyStore`).
 */
export function createDocsRouter(
  jobStore: JobStore,
  jobQueue: JobQueue,
  options?: DocsControllerOptions
): Router {
  const router = Router();
  const controller = createDocsController(jobStore, jobQueue, options);

  // Bắt buộc mọi endpoint dưới /api/v1/docs/* phải đi qua xác thực X-API-Key (env hoặc bảng api_keys)
  router.use(createApiKeyAuthMiddleware(options?.apiKeyStore));

  // Tách Rate Limit riêng giữa endpoint nặng (POST /analyze: clone/parse/LLM) và endpoint tra cứu (GET /jobs/:job_id)
  const analyzeRateLimiter = createApiKeyRateLimiter({
    scope: "analyze",
    maxRequestsEnvVar: "ANALYZE_RATE_LIMIT_MAX",
    defaultMaxRequests: 15,
  });
  const jobsReadRateLimiter = createApiKeyRateLimiter({
    scope: "jobs",
    defaultMaxRequests: 120,
  });

  // POST /api/v1/docs/analyze -> Yêu cầu scope `docs:analyze`, tạo job phân tích bất đồng bộ và trả 202 Accepted ngay
  router.post("/analyze", requireApiScope("docs:analyze"), analyzeRateLimiter, controller.analyzeRepo);

  // GET /api/v1/docs/jobs/:job_id -> Yêu cầu scope `docs:read`, tra cứu trạng thái (processing | done | failed) và kết quả JSON
  router.get("/jobs/:job_id", requireApiScope("docs:read"), jobsReadRateLimiter, controller.getJobStatus);

  return router;
}
