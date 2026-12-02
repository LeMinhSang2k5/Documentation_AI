# Tài liệu Kiến trúc, Quy trình Hoạt động & Giải thích Chi tiết Mã nguồn HTTP API (Trụ cột 1)

- **Dự án:** Code Documentation Generator (Nhóm 2.1)
- **Cập nhật lần cuối:** 02/12/2026 *(đồng bộ đầy đủ các nâng cấp từ `KAN-5`, `KAN-6`, `KAN-10`, `KAN-15`, `KAN-16`, `KAN-17`, `KAN-18`: Rate Limiter `429`, Idempotency, Stale Job Recovery, Hàng đợi FIFO Concurrency, PageRank + AST Cyclomatic Complexity, Bottom-Up Overview AI sống trong `jobQueue.ts`, Tech Stack trong `metrics.json`, và 42+ test Vitest CI)*
- **Phạm vi tài liệu:** Toàn bộ tầng **HTTP API**, **Background Job Queue**, **Lưu trữ lai (Local JSON + Supabase)** và **Tiện ích nền tảng** (`src/index.ts`, `src/api/*`, `src/storage/*`, `src/utils/*`, `src/types/index.ts`, `supabase/schema.sql`).

---

## 1. Tổng quan Kiến trúc & Lý do Thiết kế

### 1.1. Bài toán cần giải quyết
Khi Nhóm 2.2 gửi yêu cầu phân tích một repository GitHub (30–100+ file mã nguồn), hệ thống của Nhóm 2.1 phải thực hiện chuỗi tác vụ nặng:
1. Tải mã nguồn từ GitHub (`git clone` nông + tắt symlink).
2. Quét và phân tích cú pháp AST đa ngôn ngữ bằng **Tree-sitter** để dựng đồ thị lời gọi hàm (`code_map`), tính **Cyclomatic Complexity** và **PageRank**.
3. Phân nhóm module thông minh theo **Call Graph**, cắt batch tránh tràn token, gọi **AI Harness `v3`** (3 Tools + Self-Check Loop) rồi tổng hợp tầng kiến trúc tổng quan **`overview.md` Bottom-Up bằng LLM**.

Tổng thời gian xử lý thực tế dao động từ **15 giây đến vài phút**, nên hệ thống sử dụng **Mô hình Bất đồng bộ (`202 Accepted` + Polling)** + **Idempotency** + **Hàng đợi FIFO** + **Lưu trữ lai (Hybrid Storage)**.

### 1.2. Sơ đồ Kiến trúc Phân tầng (4 Lớp)

```mermaid
flowchart TD
  Client["Client (Nhóm 2.2 / Postman)"]

  subgraph Layer1["Lớp 1: Entry Point, Bảo mật & Chống Spam (src/index.ts, auth.ts, rateLimit.ts)"]
    ExpressApp["Express App + Stale Job Recovery lúc khởi động"]
    AuthMW["Middleware requireApiKey (crypto.timingSafeEqual)"]
    RateMW["Middleware createApiKeyRateLimiter (120 req/60s -> 429)"]
    ErrMW["Global Error Handler (400 JSON lỗi / 404 / 500)"]
  end

  subgraph Layer2["Lớp 2: Điều hướng, Validate & Idempotency (routes.ts, schemas.ts, controller.ts)"]
    Router["Docs Router (/api/v1/docs)"]
    ZodSchema["Zod Schema (analyzeRequestSchema - chống SSRF & Path Traversal)"]
    Controller["Docs Controller (findReusableJob Idempotency + analyzeRepo + getJobStatus)"]
  end

  subgraph Layer3["Lớp 3: Hàng đợi FIFO & Pipeline Ngầm (src/api/jobQueue.ts)"]
    Queue["TreeSitterJobQueue (FIFO maxConcurrency=2 + delay chống 429 | MockJobQueue cho test)"]
    GitClone["gitClient.cloneGithubRepository (Shallow Clone + core.symlinks=false)"]
    Parser["Tree-sitter AST (CC + PageRank) + Feature/Folder Grouping + Round-Robin"]
    Harness["AI Harness v3 (3 Tools + Self-Check <= 3) + Map-Reduce + Bottom-Up Overview AI"]
  end

  subgraph Layer4["Lớp 4: Lưu trữ lai & Tự phục hồi (src/storage/*)"]
    JobStore["SupabaseJobStore (Auto-Fallback + Idempotency + Stale Recovery)"]
    LocalFS["LocalFileStorage (result.json + metrics.json kèm Tech Stack)"]
    SupabaseDB["Supabase PostgreSQL (bảng public.doc_jobs + RLS)"]
  end

  Client -->|"HTTP Request + Header X-API-Key"| ExpressApp
  ExpressApp --> Router
  Router --> AuthMW --> RateMW --> Controller
  Controller -->|"Validate POST body"| ZodSchema
  Controller -->|"1. findReusableJob / create / get"| JobStore
  Controller -->|"2. enqueue FIFO (không await)"| Queue
  ExpressApp -.->|"Bắt ngoại lệ"| ErrMW

  Queue --> GitClone
  GitClone --> Parser
  Parser --> Harness
  Harness -->|"3a. Ghi result.json + metrics.json"| LocalFS
  Harness -->|"3b. Backup JSONB + Metadata + Tech Stack"| JobStore

  JobStore -->|"Ưu tiên đọc nhanh"| LocalFS
  JobStore -->|"Insert / Update / Fallback / Recovery"| SupabaseDB
```

### 1.3. Bản đồ Thư mục & Trách nhiệm từng File *(15 file)*

| Đường dẫn File | Lớp kiến trúc | Vai trò chính |
| :--- | :--- | :--- |
| [`src/index.ts`](../../src/index.ts) | Entry Point | Đọc `.env`, tiêm phụ thuộc (`SupabaseClient`, `LocalFileStorage`, `SupabaseJobStore`, `TreeSitterJobQueue`), chạy `markStaleProcessingJobsFailed()` khi khởi động và mở cổng HTTP. |
| [`src/api/auth.ts`](../../src/api/auth.ts) | Bảo mật | Middleware `requireApiKey` kiểm tra header `X-API-Key` bằng `crypto.timingSafeEqual`. |
| [`src/api/rateLimit.ts`](../../src/api/rateLimit.ts) | Chống Spam | Middleware `createApiKeyRateLimiter` giới hạn tần suất cửa sổ trượt (`120 req / 60s`), trả `429 RATE_LIMITED` + header `Retry-After`. |
| [`src/api/schemas.ts`](../../src/api/schemas.ts) | Validate Input | `analyzeRequestSchema` (Zod) lọc sạch `repo_url`, `branch`, `commit_sha`, `changed_files`. |
| [`src/api/routes.ts`](../../src/api/routes.ts) | Routing | Gắn `requireApiKey` + `createApiKeyRateLimiter()` cho toàn nhánh `/api/v1/docs/*` và khai báo `POST /analyze`, `GET /jobs/:job_id`. |
| [`src/api/controller.ts`](../../src/api/controller.ts) | Controller | Validate Zod, kiểm tra Idempotency (`findReusableJob`), sinh `job_id`, gọi `JobStore`/`JobQueue` và trả JSON chuẩn hợp đồng. |
| [`src/api/jobQueue.ts`](../../src/api/jobQueue.ts) | Background Worker | Hàng đợi FIFO `TreeSitterJobQueue` (7 chặng: Git + Tree-sitter + PageRank/CC Grouping + AI Harness `v3` + Map-Reduce + Bottom-Up Overview AI + `metrics.json`) và `MockJobQueue`. |
| [`src/storage/supabaseClient.ts`](../../src/storage/supabaseClient.ts) | Database Client | Kiểm tra `.env` và khởi tạo `SupabaseClient` với quyền `service_role`. |
| [`src/storage/fileStorage.ts`](../../src/storage/fileStorage.ts) | Local Storage | Đọc/ghi `data/jobs/<job_id>/result.json` và ghi `metrics.json` kèm 2 lớp chống Path Traversal. |
| [`src/storage/jobStore.ts`](../../src/storage/jobStore.ts) | Repository / Store | `SupabaseJobStore`: `create`, `get` (Auto-Fallback), `update`, `findReusableJob` (Idempotency), `markStaleProcessingJobsFailed` (Stale Recovery). |
| [`src/utils/gitClient.ts`](../../src/utils/gitClient.ts) | Git & Anti-SSRF | Chặn `..` ngay trên chuỗi thô trước `new URL()`, whitelist `https://github.com/<owner>/<repo>`, clone `--depth 1` + `-c core.symlinks=false`. |
| [`src/utils/logger.ts`](../../src/utils/logger.ts) | Logging | Ghi log ISO-8601 (`INFO`, `WARN`, `ERROR`) và tự ẩn (`[REDACTED]`) các khóa bí mật. |
| [`src/utils/fileIO.ts`](../../src/utils/fileIO.ts) | File Helper | `fileExists`, `readJsonFile<T>`, `writeJsonFile` (tự tạo thư mục cha). |
| [`src/types/index.ts`](../../src/types/index.ts) | Data Contracts | Kiểu dữ liệu TypeScript dùng chung giữa HTTP API, Storage, Parser và AI Harness. |
| [`supabase/schema.sql`](../../supabase/schema.sql) | Database DDL | Tạo bảng `public.doc_jobs`, index và bật Row Level Security (`RLS`). |

---

## 2. Quy trình Hoạt động & Luồng Xử lý Chi tiết

### 2.1. Luồng Khởi động Server (`npm run dev` hoặc `npm start`)
1. Nạp `.env` (`import "dotenv/config"`).
2. Kiểm tra entry point (`src/index.ts` dòng 97–107) để file test `import { createApp }` không tự mở cổng.
3. Fail-fast kiểm tra `API_KEY`, `PORT`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`.
4. Tiêm phụ thuộc (`SupabaseClient` → `SupabaseJobStore` → `TreeSitterJobQueue` → `createApp`).
5. **Tự động dọn Job treo (dòng 83–87):** Gọi `jobStore.markStaleProcessingJobsFailed()` đánh dấu `failed` (`JOB_STALE_TIMEOUT`) mọi job kẹt `processing` quá 15 phút từ lần chạy trước.
6. Mở cổng `app.listen(port)`.

### 2.2. Luồng 1: Tiếp nhận Yêu cầu (`POST /api/v1/docs/analyze`)
```mermaid
sequenceDiagram
  autonumber
  participant C as Client (Nhóm 2.2)
  participant Auth as requireApiKey + RateLimiter
  participant Ctrl as analyzeRepo (controller.ts)
  participant Zod as analyzeRequestSchema
  participant Store as SupabaseJobStore
  participant Queue as TreeSitterJobQueue

  C->>Auth: POST /api/v1/docs/analyze (X-API-Key + JSON Body)
  alt Thiếu/sai key hoặc vượt 120 req/60s
    Auth-->>C: 401 UNAUTHORIZED hoặc 429 RATE_LIMITED
  else Hợp lệ
    Auth->>Ctrl: next()
    Ctrl->>Zod: safeParse(req.body)
    alt Sai dữ liệu / SSRF / Path Traversal
      Zod-->>Ctrl: success = false
      Ctrl-->>C: 400 INVALID_INPUT
    else Hợp lệ
      Ctrl->>Store: findReusableJob(repo_url, branch, commit_sha, changed_files)
      alt Trùng job đang chạy hoặc done cùng commit_sha
        Store-->>Ctrl: reusableJob
        Ctrl-->>C: 202 Accepted { job_id, status, deduplicated: true }
      else Tạo mới
        Ctrl->>Ctrl: generateJobId() -> "doc_job_<ts>_<hex>"
        Ctrl->>Store: await jobStore.create({ status: "processing", ... })
        Ctrl->>Queue: jobQueue.enqueue(jobId, payload) [KHÔNG AWAIT]
        Ctrl-->>C: 202 Accepted { job_id, status: "processing" }
      end
    end
  end
```

### 2.3. Luồng 2: Hàng đợi FIFO & 7 Chặng Ngầm (`TreeSitterJobQueue`)
0. **Chặng 0 — Hàng đợi FIFO (`enqueue` & `drainQueue`, dòng 832–855):** Giữ tối đa `maxConcurrency` (`MAX_CONCURRENT_JOBS = 2`) job chạy song song.
1. **Chặng 1 — Clone nông an toàn ([`cloneGithubRepository`](../../src/utils/gitClient.ts#L77-L188)):** `--depth 1` + `-c core.symlinks=false`, fallback nhánh mặc định khi đúng `isRemoteBranchNotFoundError`, hỗ trợ checkout `commit_sha`.
2. **Chặng 2 — Quét AST Tree-sitter (`analyzeRepositoryToCodeMap`):** Trích `codeMap`, `fullCodeMap`, tính `cyclomatic_complexity` (`complexity.ts`), chốt `resolvedCommitSha = cloned.commitSha`.
3. **Chặng 3 — Phân nhóm, PageRank + Cyclomatic Complexity, Cắt Batch & Round-Robin (`groupFilesForDocumentation`, dòng 433–527):** Chấm điểm bằng **PageRank + Cross-Module Calls + AST Cyclomatic Complexity** (`computeModuleImportanceScore`, dòng 376–431), cắt batch tối đa `60` node, chọn vòng Round-Robin.
4. **Chặng 4 — AI Harness `v3` (`generateDocumentWithSelfCheck`, dòng 930–983):** Nghỉ `interDocDelayMs` chống `429`, gửi `codeMapOnly` + 3 Tools (đọc batch `node_ids` + chống Path Traversal) + Self-Check `<= 3` lần.
5. **Chặng 5 — Gộp Map-Reduce & Tổng hợp `overview.md` Bottom-Up bằng LLM (dòng 986–1038):** `mergeMultiPartModuleDocs` gộp các phần cùng module; sau đó gọi trực tiếp **`generateOverviewDocumentWithSelfCheck`** (`overviewGenerator.ts`, `maxRetries = 3`) dựng `overview.md` từ các `moduleDocs` & `moduleEdges` (tự fallback về `buildOverviewDocument` tĩnh nếu lỗi).
6. **Chặng 6 — Lưu trữ kép & Tech Stack (dòng 1041–1104):** Ghi `result.json`, ghi `metrics.json` (kèm `overview_mode`, `overview_module_edges_count`, `primary_language`, `languages`, `frameworks` cho CLI preview), cập nhật Supabase `status = "done"`.
7. **Chặng 7 — Bắt lỗi & Dọn dẹp (dòng 1117–1145):** `catch` ghi `status = "failed"`, `finally` luôn xóa thư mục tạm `data/repos/<job_id>`.

### 2.4. Luồng 3: Tra cứu Trạng thái & Auto-Fallback (`GET /api/v1/docs/jobs/:job_id`)
- Kiểm tra `isValidJobId(jobId)` → truy vấn Supabase → khi `status === "done"`, ưu tiên đọc file local `data/jobs/<job_id>/result.json`, nếu file vắng mặt hoặc lỗi đọc sẽ ghi `logger.warn` và tự động trả bản backup `jsonb` trên Supabase.

### 2.5. Luồng 4: 6 Lớp Phòng thủ Bảo mật (Defense-in-Depth)
1. Giới hạn body `1mb`, ẩn `X-Powered-By`, bắt JSON lỗi (`400`).
2. Xác thực `X-API-Key` bằng `crypto.timingSafeEqual` (`401`).
3. Sliding-Window Rate Limiter theo `X-API-Key` (`429 RATE_LIMITED` + `Retry-After`).
4. Chống SSRF (chặn `..` trước `new URL()`, whitelist `https://github.com/<owner>/<repo>`), chống Shell Injection (`execFile` + `--`) & Symlink Escape (`-c core.symlinks=false`).
5. Chống Path Traversal 4 lớp (`schemas.ts`, `scanner.ts`, `fileStorage.ts`, `readSource.ts`).
6. Tự che bí mật log (`[REDACTED]`), bật Supabase RLS và tự dọn job treo (`JOB_STALE_TIMEOUT`).

---

## 3. Giải thích Chi tiết Từng File & Từng Hàm *(Đúng số dòng hiện tại)*

### 3.1. [`src/index.ts`](../../src/index.ts) *(107 dòng)*
| Tên hàm / Thành phần | Dòng | Tham số | Trả về | Nhiệm vụ chi tiết |
| :--- | :---: | :--- | :--- | :--- |
| **`createApp`** | 14–58 | `jobStore`, `jobQueue` | `Express` | Khởi tạo Express, tắt `x-powered-by`, gắn `express.json({ limit: "1mb" })`, gắn router `/api/v1/docs`, bộ bắt `404` và `errorHandler`. |
| **`errorHandler`** | 32–54 | `(err, _req, res, _next)` | `void` | JSON lỗi cú pháp trả `400 INVALID_INPUT`; lỗi khác ghi log và trả `500 INTERNAL_ERROR`. |
| **`startServer`** | 60–92 | — | `void` | Kiểm tra `API_KEY`/`PORT`, khởi tạo DI, chạy `jobStore.markStaleProcessingJobsFailed()` dọn job treo, mở cổng `app.listen(port)`. |
| **Entry Point Check** | 97–107 | `process.argv[1]` | `void` | Chỉ gọi `startServer()` khi chạy trực tiếp file này. |

### 3.2. [`src/api/auth.ts`](../../src/api/auth.ts) *(46 dòng)* & [`src/api/rateLimit.ts`](../../src/api/rateLimit.ts) *(73 dòng)*
| Tên hàm | File & Dòng | Tham số | Trả về | Nhiệm vụ chi tiết |
| :--- | :---: | :--- | :--- | :--- |
| **`requireApiKey`** | `auth.ts` (10–46) | `(req, res, next)` | `void` | Kiểm tra header `x-api-key` với `process.env.API_KEY` bằng `crypto.timingSafeEqual`; sai/thiếu trả `401 UNAUTHORIZED`. |
| **`createApiKeyRateLimiter`** | `rateLimit.ts` (20–73) | `options?: RateLimitOptions` | `RequestHandler` | Đếm request cửa sổ trượt theo `X-API-Key` (`API_RATE_LIMIT_MAX = 120`, `API_RATE_LIMIT_WINDOW_MS = 60000`); vượt ngưỡng trả `429 RATE_LIMITED` + header `Retry-After`; tự dọn bucket khi > 500 key. |

### 3.3. [`src/api/schemas.ts`](../../src/api/schemas.ts) *(82 dòng)*, [`src/api/routes.ts`](../../src/api/routes.ts) *(28 dòng)* & [`src/api/controller.ts`](../../src/api/controller.ts) *(170 dòng)*
| Tên hàm / Schema | File & Dòng | Nhiệm vụ chi tiết |
| :--- | :---: | :--- |
| **`isSafeRelativeFilePath`** | `schemas.ts` (10–19) | Chặn `/`, `\`, `\0`, `.` và `..` trong `changed_files`. |
| **`analyzeRequestSchema`** | `schemas.ts` (25–79) | Validate & chuẩn hóa `repo_url`, `branch` (`"main"`), `commit_sha` (`""` → `null`), `changed_files` (`[]`). |
| **`createDocsRouter`** | `routes.ts` (13–28) | Gắn `requireApiKey` → `createApiKeyRateLimiter()` cho toàn nhánh `/api/v1/docs/*`, khai báo `POST /analyze` & `GET /jobs/:job_id`. |
| **`generateJobId`** | `controller.ts` (11–15) | Sinh mã `doc_job_<Date.now()>_<6 hex>`. |
| **`createDocsController`** | `controller.ts` (22–170) | Factory đóng gói `jobStore` & `jobQueue` vào `analyzeRepo` (có Idempotency `findReusableJob` trả `deduplicated: true` tại dòng 48–64) và `getJobStatus` (dòng 104–164). |

### 3.4. [`src/api/jobQueue.ts`](../../src/api/jobQueue.ts) *(1.147 dòng)*
| Tên lớp / Hàm | Dòng | Nhiệm vụ chi tiết |
| :--- | :---: | :--- |
| **`MockJobQueue`** | 53–165 | Hàng đợi giả lập cho `npm run test:api` (`enqueue`, `resolveMockSamplePath`, `processMockJob`). |
| **`parsePositiveInt` / `parseNonNegativeInt`** | 188–201 | Parse an toàn các biến `.env` số nguyên. |
| **`slugifyId` / `resolveModuleKey`** | 228–277 | Chuẩn hóa slug `doc_id` và khóa module cho cả repo đơn & monorepo. |
| **`splitBucketByMaxNodes`** | 284–350 | Cắt nhóm module thành các batch tối đa `maxNodesPerDoc` (`60`) node (`_part1`, `_part2`...). |
| **`buildComplexityLookup` & `computeModuleImportanceScore`** | 353–431 | Chấm điểm ưu tiên module dựa trên **PageRank + Cross-Module Calls + AST Cyclomatic Complexity** (`CC >= 2`). |
| **`groupFilesForDocumentation`** | 433–527 | $\le 6$ file tách lẻ; $> 6$ file gom theo `feature`/`folder`, xếp hạng PageRank+CC, cắt batch và chọn lịch **Round-Robin**. |
| **`mergeMultiPartModuleDocs`** | 538–603 | Gộp **Map-Reduce** các phần cùng module thành 1 `DocItem`. |
| **`readBundledSourceContent` / `buildOverviewDocument` / `loadSystemPromptV3`** | 611–763 | Đọc mã nguồn fallback (`<= 18.000` ký tự), dựng `overview.md` tĩnh (dùng làm fallback khi LLM lỗi) và tải `system_prompt_v3.txt`. |
| **`TreeSitterJobQueue`** (`enqueue`, `drainQueue`, `createJobLLMClient`, `processRealJob`) | 776–1147 | Hàng đợi FIFO `maxConcurrency = 2`, chạy 7 chặng ngầm, gọi **Bottom-Up Overview AI (`generateOverviewDocumentWithSelfCheck`)** ở dòng 999–1036, ghi `result.json` + `metrics.json` (kèm Tech Stack) + cập nhật Supabase. |

### 3.5. Tầng Lưu trữ Lai (`src/storage/*`) & Tiện ích (`src/utils/*`)
| File & Hàm | Dòng | Nhiệm vụ chi tiết |
| :--- | :---: | :--- |
| `supabaseClient.ts`: **`createSupabaseAdminClient`** | 3–25 | Khởi tạo client quyền `service_role`, chặn giá trị placeholder. |
| `fileStorage.ts`: **`saveJobResult` / `saveJobMetrics` / `readJobResult`** | 29–74 | Đọc/ghi `result.json` & `metrics.json` kèm 2 lớp chống Path Traversal. |
| `jobStore.ts`: **`create` / `get` / `update`** | 33–126 | CRUD bảng `doc_jobs`; `get()` ưu tiên file local & tự fallback sang Supabase. |
| `jobStore.ts`: **`findReusableJob`** | 133–178 | Kiểm tra Idempotency theo `(repo_url, branch, commit_sha, changed_files)`. |
| `jobStore.ts`: **`markStaleProcessingJobsFailed`** | 184–211 | Tự đánh dấu `failed` (`JOB_STALE_TIMEOUT`) các job treo `processing` quá 15 phút. |
| `gitClient.ts`: **`parseSafeGithubRepoUrl` / `isRemoteBranchNotFoundError` / `cloneGithubRepository`** | 27–188 | Chặn `..` trên raw URL trước `new URL()`, whitelist GitHub HTTPS, clone nông `-c core.symlinks=false`. |
| `logger.ts` / `fileIO.ts` | 10–41 / 4–21 | Log chuẩn ISO-8601 tự che bí mật (`[REDACTED]`) và đọc/ghi JSON an toàn. |

---

## 4. Bảng Tra cứu Nhanh Mã Trạng thái HTTP & Mã Lỗi

| Endpoint | Tình huống | HTTP Status | `status` / `error.code` | Nguồn phát sinh |
| :--- | :--- | :---: | :--- | :--- |
| **Mọi `/api/v1/docs/*`** | Thiếu hoặc sai `X-API-Key` | **`401 Unauthorized`** | `UNAUTHORIZED` | [`src/api/auth.ts`](../../src/api/auth.ts) |
| **Mọi `/api/v1/docs/*`** | Vượt hạn mức tần suất theo `X-API-Key` (`120 req / 60s`) | **`429 Too Many Requests`** | `RATE_LIMITED` *(+ header `Retry-After`)* | [`src/api/rateLimit.ts`](../../src/api/rateLimit.ts) |
| **`POST /analyze`** | JSON hỏng cú pháp hoặc sai schema / SSRF / Path Traversal | **`400 Bad Request`** | `INVALID_INPUT` | [`src/index.ts`](../../src/index.ts), [`schemas.ts`](../../src/api/schemas.ts) |
| **`POST /analyze`** | Hợp lệ (tạo mới hoặc tái sử dụng Idempotency `deduplicated: true`) | **`202 Accepted`** | `status = "processing"` *(hoặc `"done"` khi hit cache `commit_sha`)* | [`src/api/controller.ts`](../../src/api/controller.ts) |
| **`GET /jobs/:job_id`** | Mã `job_id` không tồn tại hoặc sai định dạng | **`404 Not Found`** | `JOB_NOT_FOUND` | [`src/api/controller.ts`](../../src/api/controller.ts) |
| **`GET /jobs/:job_id`** | Đang chờ FIFO hoặc đang chạy nền | **`200 OK`** | `status = "processing"` | [`src/api/controller.ts`](../../src/api/controller.ts) |
| **`GET /jobs/:job_id`** | Hoàn tất thành công | **`200 OK`** | `status = "done"` *(+ `commit_sha`, `code_map`, `documents`)* | [`src/api/controller.ts`](../../src/api/controller.ts) |
| **`GET /jobs/:job_id`** | Thất bại hoặc bị thu hồi do treo quá hạn restart | **`200 OK`** | `status = "failed"`, `JOB_PROCESSING_FAILED` / `JOB_STALE_TIMEOUT` | [`jobQueue.ts`](../../src/api/jobQueue.ts), [`jobStore.ts`](../../src/storage/jobStore.ts) |
| **Đường dẫn khác / Lỗi hạ tầng** | Sai endpoint / Lỗi DB không mong đợi | **`404`** / **`500`** | `NOT_FOUND` / `INTERNAL_ERROR` | [`src/index.ts`](../../src/index.ts) |
