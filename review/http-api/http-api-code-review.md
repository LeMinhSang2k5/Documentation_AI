# Báo cáo Code Review — Trụ cột 1: HTTP API & Lưu trữ (`src/api/`, `src/storage/`, `src/index.ts`)

- **Ngày cập nhật review:** 02/12/2026 *(cập nhật sau các PR `KAN-5`, `KAN-6`, `KAN-10`, `KAN-15`, `KAN-16`, `KAN-17`, `KAN-18`)*
- **Phạm vi review:**
  - Entry point & App Factory: [`src/index.ts`](../../src/index.ts)
  - Tầng HTTP API: [`src/api/auth.ts`](../../src/api/auth.ts), [`src/api/rateLimit.ts`](../../src/api/rateLimit.ts), [`src/api/schemas.ts`](../../src/api/schemas.ts), [`src/api/routes.ts`](../../src/api/routes.ts), [`src/api/controller.ts`](../../src/api/controller.ts), [`src/api/jobQueue.ts`](../../src/api/jobQueue.ts)
  - Tầng Lưu trữ lai (Local JSON + Supabase): [`src/storage/supabaseClient.ts`](../../src/storage/supabaseClient.ts), [`src/storage/fileStorage.ts`](../../src/storage/fileStorage.ts), [`src/storage/jobStore.ts`](../../src/storage/jobStore.ts), [`supabase/schema.sql`](../../supabase/schema.sql)
  - Tiện ích liên quan: [`src/utils/gitClient.ts`](../../src/utils/gitClient.ts), [`src/utils/logger.ts`](../../src/utils/logger.ts), [`src/utils/fileIO.ts`](../../src/utils/fileIO.ts)
- **Tiêu chuẩn đối chiếu:** [`.agent/rules/http-api-contract.md`](../../.agent/rules/http-api-contract.md), [`.agent/rules/http-api-security.md`](../../.agent/rules/http-api-security.md), [`docs/API_Contract_and_Security.pdf`](../../docs/API_Contract_and_Security.pdf), [`docs/QA_UAT_Specification.pdf`](../../docs/QA_UAT_Specification.pdf)

---

## 1. Tổng quan đánh giá (Executive Summary)

| Hạng mục đánh giá | Điểm | Trạng thái | Nhận xét tóm tắt |
| :--- | :---: | :---: | :--- |
| **1. Tuân thủ Hợp đồng API (Endpoints & JSON)** | **10 / 10** | Đạt chuẩn | Đúng tuyệt đối đường dẫn, mã HTTP (`202`, `200`, `400`, `401`, `404`, `429`), có Idempotency (`deduplicated: true`), không `await` tác vụ nền trước khi trả `202`. |
| **2. Bảo mật (`X-API-Key`, Rate Limit, SSRF, Symlink, Traversal, RLS)** | **9.9 / 10** | Xuất sắc | `crypto.timingSafeEqual`, sliding-window Rate Limiter (`429`), chặn `..` ngay trên raw URL, tắt `core.symlinks=false`, RLS trên Supabase, tự che secret trong logger. |
| **3. Kiến trúc tách tầng & Dependency Injection** | **9.8 / 10** | Xuất sắc | `routes.ts` và `controller.ts` chỉ phụ thuộc interface `JobStore` và `JobQueue`; dễ test với 42+ test Vitest + Supertest + Chaos Engineering và CI GitHub Actions. |
| **4. Lưu trữ lai & Tự phục hồi (Fault-Tolerance)** | **9.8 / 10** | Xuất sắc | Lưu song song `result.json` + `metrics.json` (kèm Tech Stack) + backup `jsonb` Supabase; tự fallback khi mất file local & tự dọn job treo `JOB_STALE_TIMEOUT` lúc khởi động. |
| **5. Sẵn sàng cho vận hành thực tế (Production Readiness)** | **9.8 / 10** | Xuất sắc | Hàng đợi FIFO (`MAX_CONCURRENT_JOBS`), chống 429 (`AI_INTER_DOC_DELAY_MS` + OpenRouter/Gemini retry), PageRank + Cyclomatic Complexity, Bottom-Up Overview AI sống trong `jobQueue.ts`. |

> **Kết luận chung:** Sau các đợt nâng cấp **`KAN-15` → `KAN-18`**, tầng HTTP API & Lưu trữ đã **đạt mức hoàn thiện chuẩn sản phẩm thực tế**: toàn bộ các đề xuất ưu tiên cao và trung bình từ các lần review trước (FIFO Concurrency, Stale Job Recovery, `commit_sha` thực tế, Rate Limiter, Idempotency, Bottom-Up Overview AI, bộ test Vitest + CI Coverage Gate) **đều đã được triển khai và kiểm chứng tự động**.

---

## 2. Review chi tiết từng file (Điểm mạnh & Nâng cấp mới nhất)

### 2.1. [`src/index.ts`](../../src/index.ts) *(107 dòng)* — Khởi tạo Express, Stale Recovery & Xử lý lỗi
- Tách hàm `createApp(jobStore, jobQueue)` (dòng 14–58) khỏi `startServer()` (dòng 60–92) theo Dependency Injection.
- Tắt header `x-powered-by` (dòng 17), giới hạn body `1mb` (dòng 18), bắt riêng JSON sai cú pháp trả `400 INVALID_INPUT` (dòng 32–41).
- **Mới (`KAN-16`, dòng 83–87):** Gọi bất đồng bộ `jobStore.markStaleProcessingJobsFailed()` ngay khi server khởi động để tự động dọn sạch các job bị treo `processing` từ lần chạy trước nếu server restart đột ngột.

### 2.2. [`src/api/auth.ts`](../../src/api/auth.ts) *(46 dòng)* & [`src/api/rateLimit.ts`](../../src/api/rateLimit.ts) *(73 dòng)* — Bảo mật Cửa ngõ & Chống Spam
- `requireApiKey` (`auth.ts` dòng 10–46): So sánh `X-API-Key` bằng `crypto.timingSafeEqual` sau khi kiểm tra độ dài buffer; không log bí mật.
- **Mới (`KAN-16`, `rateLimit.ts` dòng 20–73):** `createApiKeyRateLimiter()` triển khai bộ đếm cửa sổ trượt (sliding-window) trong bộ nhớ theo từng `X-API-Key` (`API_RATE_LIMIT_MAX = 120`, `API_RATE_LIMIT_WINDOW_MS = 60000`), trả `429 RATE_LIMITED` kèm header `Retry-After` và tự dọn bucket khi vượt 500 key.

### 2.3. [`src/api/schemas.ts`](../../src/api/schemas.ts) *(82 dòng)* & [`src/utils/gitClient.ts`](../../src/utils/gitClient.ts) *(188 dòng)* — Validate Input, Chống SSRF & Symlink Escape
- **Mới (`KAN-16`, `gitClient.ts` dòng 28–29):** Chặn `..` ngay trên chuỗi `rawUrl.trim()` **trước khi** truyền vào `new URL()` (vì `new URL()` tự rút gọn đường dẫn `/a/../b`), gia cố chặt thêm lớp chống SSRF/Path Traversal.
- Dùng `execFile("git", ["-c", "core.symlinks=false", "clone", "--depth", "1", ...])` không đi qua shell, kèm `isRemoteBranchNotFoundError()` để chỉ fallback nhánh mặc định khi đúng lỗi thiếu nhánh.

### 2.4. [`src/api/routes.ts`](../../src/api/routes.ts) *(28 dòng)* & [`src/api/controller.ts`](../../src/api/controller.ts) *(170 dòng)* — Điều hướng & Idempotency
- `routes.ts` (dòng 18–19) khóa chuỗi bảo vệ toàn nhánh `/api/v1/docs/*`: `router.use(requireApiKey)` → `router.use(createApiKeyRateLimiter())`.
- **Mới (`KAN-16`, `controller.ts` dòng 48–64):** `analyzeRepo` gọi `jobStore.findReusableJob(...)` trước khi tạo job mới — nếu trùng job đang `processing` hoặc trùng đúng `commit_sha` đã `done` thì trả ngay `202 Accepted` kèm `{ job_id, status, deduplicated: true }`, tránh chạy lặp tốn token LLM.

### 2.5. [`src/api/jobQueue.ts`](../../src/api/jobQueue.ts) *(1.147 dòng)* — Hàng đợi FIFO, PageRank+CC & Bottom-Up Overview AI
- **Hàng đợi FIFO (`drainQueue`, dòng 832–855):** Giới hạn `maxConcurrency` (`MAX_CONCURRENT_JOBS = 2`).
- **Mới (`KAN-16`, dòng 353–431):** Nâng cấp `computeModuleImportanceScore` dùng **PageRank + Cross-Module Calls + AST Cyclomatic Complexity** (`buildComplexityLookup`) thay hoàn toàn ngưỡng LOC `>= 8` dòng cũ.
- **Mới (`KAN-16`, dòng 988–1036):** Nối sống **`generateOverviewDocumentWithSelfCheck`** (`overviewGenerator.ts`, `maxRetries = 3`) vào Chặng 5 của `processRealJob`, tự fallback về `buildOverviewDocument` tĩnh nếu gặp lỗi mạng/quota; lưu thêm `overview_mode`, `overview_module_edges_count`, `primary_language`, `languages`, `frameworks` vào `metadata` & `metrics.json`.

### 2.6. [`src/storage/fileStorage.ts`](../../src/storage/fileStorage.ts) *(75 dòng)* & [`src/storage/jobStore.ts`](../../src/storage/jobStore.ts) *(212 dòng)* — Lưu trữ lai & Tự phục hồi
- `LocalFileStorage` chống Path Traversal 2 lớp cho cả `saveJobResult`, `saveJobMetrics` và `readJobResult`.
- `SupabaseJobStore` hiện có đầy đủ 5 năng lực: `create`, `get` (Auto-Fallback sang Supabase khi mất file local), `update`, **`findReusableJob`** (Idempotency, dòng 133–178) và **`markStaleProcessingJobsFailed`** (Stale Recovery > 15 phút → `JOB_STALE_TIMEOUT`, dòng 184–211).

---

## 3. Trạng thái Các điểm Cải thiện (Actionable Findings)

### Đã hoàn tất 100% các mục ưu tiên Cao & Trung bình
- [x] **[Đã xong — `KAN-5`]** Hàng đợi FIFO giới hạn chạy đồng thời (`MAX_CONCURRENT_JOBS`, mặc định `2`).
- [x] **[Đã xong — `KAN-5`]** Ghi nhận đúng `commit_sha` thực tế (`cloned.commitSha`) & chặn symlink (`-c core.symlinks=false`).
- [x] **[Đã xong — `KAN-16`]** Xử lý job bị treo `processing` khi server restart (`markStaleProcessingJobsFailed` → `JOB_STALE_TIMEOUT`).
- [x] **[Đã xong — `KAN-16`]** Sliding-Window Rate Limiter theo `X-API-Key` (`429 RATE_LIMITED`) & Idempotency chống spam job trùng (`deduplicated: true`).
- [x] **[Đã xong — `KAN-16`]** Nối sống Bottom-Up Overview AI (`generateOverviewDocumentWithSelfCheck`) vào `TreeSitterJobQueue`.
- [x] **[Đã xong — `KAN-15`, `KAN-17`, `KAN-18`]** Xuất đặc tả chuẩn PDF (`API_Contract_and_Security.pdf`, `QA_UAT_Specification.pdf`) và xây bộ **42+ test Vitest + Supertest + Chaos Engineering** kèm GitHub Actions CI.

### 1 đề xuất tùy chọn còn lại (Mức ưu tiên: Thấp)
- **[Tùy chọn] Bổ sung CORS Middleware trong [`src/index.ts`](../../src/index.ts#L14-L21):** Chỉ cần bổ sung nếu Frontend của Nhóm 2.2 gọi trực tiếp API từ trình duyệt thay vì gọi qua Backend Nhóm 2.2.

---

## 4. Checklist Đối chiếu Bảo mật, Hợp đồng & Kiểm thử Tự động

- [x] `POST /api/v1/docs/analyze` trả `202 Accepted` ngay lập tức (có Idempotency `deduplicated: true`), không `await` tác vụ nền.
- [x] `GET /api/v1/docs/jobs/:job_id` trả đúng `200` (`processing` | `done` | `failed`) và `404`.
- [x] Xác thực `X-API-Key` bằng `crypto.timingSafeEqual` + Rate Limiter `429` trên toàn bộ `/api/v1/docs/*`.
- [x] Không hardcode `API_KEY`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` trong code/SQL/tài liệu.
- [x] Chặn SSRF (`https://github.com/<owner>/<repo>`, chặn `..` trước `new URL()`), chặn Symlink Escape (`core.symlinks=false`), chặn Path Traversal ở cả 4 lớp (`schemas`, `scanner`, `fileStorage`, `readSource`).
- [x] Bật Row Level Security (`RLS`) trên bảng `public.doc_jobs` và tự động dọn job treo `JOB_STALE_TIMEOUT`.
- [x] Tự động fallback sang bản backup trên Supabase khi file `data/jobs/<job_id>/result.json` bị xóa.
- [x] Cổng kiểm thử toàn diện `npm run verify:prepush` (`typecheck` + `test:harness` + `parser-hardening` + 42 Vitest tests + V8 Coverage Gate) và `npm run test:api`.
