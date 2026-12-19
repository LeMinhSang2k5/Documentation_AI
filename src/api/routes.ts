import { Router } from "express";
import type { JobStore } from "../storage/jobStore.js";
import { requireApiKey } from "./auth.js";
import { createDocsController, type DocsControllerOptions } from "./controller.js";
import type { JobQueue } from "./jobQueue.js";
import { createApiKeyRateLimiter } from "./rateLimit.js";

/**
 * Tạo Express Router cho nhánh `/api/v1/docs` (được gắn tiền tố tại `src/index.ts`).
 * - Chỉ phụ thuộc vào interface `JobStore` (CRUD trạng thái job) và `JobQueue` (hàng đợi chạy ngầm).
 * - Gắn middleware `requireApiKey` ở cấp router để khóa bảo vệ toàn bộ endpoint bên dưới.
 */
export function createDocsRouter(
  jobStore: JobStore,
  jobQueue: JobQueue,
  options?: DocsControllerOptions
): Router {
  const router = Router();
  const controller = createDocsController(jobStore, jobQueue, options);

  // Bắt buộc mọi endpoint dưới /api/v1/docs/* phải đi qua xác thực X-API-Key
  router.use(requireApiKey);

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

  // POST /api/v1/docs/analyze -> Tạo job phân tích bất đồng bộ và trả 202 Accepted ngay
  router.post("/analyze", analyzeRateLimiter, controller.analyzeRepo);

  // GET /api/v1/docs/jobs/:job_id -> Tra cứu trạng thái (processing | done | failed) và kết quả JSON
  router.get("/jobs/:job_id", jobsReadRateLimiter, controller.getJobStatus);

  return router;
}
