# Tài liệu Thiết kế Hệ thống (HLD & LLD) — Chức năng HTTP API (Trụ cột 1)

- **Dự án:** Code Documentation Generator — **Nhóm 2.1**
- **Cập nhật lần cuối:** 02/12/2026 *(đồng bộ đầy đủ với `KAN-5`, `KAN-6`, `KAN-10`, `KAN-15`, `KAN-16`, `KAN-17`, `KAN-18`)*
- **Phạm vi:** Tầng HTTP API, Rate Limiter, Idempotency, Hàng đợi chạy ngầm FIFO + Bottom-Up Overview AI, Lưu trữ lai (Local JSON + Supabase + Stale Recovery) và Tiện ích nền tảng (`src/index.ts`, `src/api/*`, `src/storage/*`, `src/utils/*`, `supabase/schema.sql`)
- **Mục tiêu tài liệu:** Tách bạch rõ **High-Level Design (HLD — Bức tranh tổng thể)** và **Low-Level Design (LLD — Chi tiết thi công từng hàm, bảng, thuật toán)** theo cách trực quan, dễ hiểu nhất để đọc, ôn tập và trình bày trước Mentor / Hội đồng.

> **Cách phân biệt HLD và LLD trong 10 giây:**
> - **HLD (Thiết kế cấp cao):** Nhìn từ trên xuống như *bản vẽ mặt bằng căn nhà* — hệ thống có những khối lớn nào, giao tiếp với nhau bằng cách gì, vì sao lại chọn kiến trúc đó.
> - **LLD (Thiết kế cấp thấp):** Phóng to vào bên trong như *bản vẽ thi công chi tiết* — có những file/class/interface/hàm nào, JSON gửi nhận ra sao, thuật toán tính toán thế nào, bảng database gồm những cột gì.

---

# PHẦN I: HIGH-LEVEL DESIGN (HLD — THIẾT KẾ CẤP CAO)

## 1.1. Bài toán & Ý tưởng Kiến trúc (Ví dụ đời thực)

Khi **Nhóm 2.2** (Cổng đọc tài liệu & Hỏi đáp Q&A) muốn tạo tài liệu cho một dự án GitHub có 30–100+ file, máy chủ **Nhóm 2.1** phải làm 3 việc rất nặng:
1. Tải mã nguồn từ GitHub (`git clone` nông + tắt symlink).
2. Quét cú pháp AST bằng **Tree-sitter** để dựng bản đồ hàm & lời gọi hàm (`code_map`), tính **Cyclomatic Complexity** & **PageRank**.
3. Gọi mô hình AI (**Gemini / OpenRouter / OpenAI**) qua **AI Harness `v3`** (có 3 Tools + vòng tự kiểm tra sửa lỗi) để viết tài liệu module và tổng hợp trang kiến trúc **`overview.md` Bottom-Up**.

Toàn bộ quá trình này mất từ **15 giây đến vài phút**. Nếu dùng API kiểu đồng bộ thông thường (gửi request rồi đứng đợi làm xong mới trả `200 OK`), kết nối mạng sẽ bị **HTTP Timeout** (ngắt giữa chừng).

> **Giải pháp được chọn: Mô hình Bất đồng bộ (`202 Accepted` + Polling) + Idempotency — giống hệt đi mua trà sữa lấy số thứ tự!**
> 1. Khách (Nhóm 2.2) gọi `POST /api/v1/docs/analyze` đặt đơn ➔ Quầy lễ tân (HTTP API) kiểm tra `X-API-Key`, kiểm tra chống spam (`Rate Limiter`), kiểm tra xem đơn y hệt có đang làm/làm xong chưa (**Idempotency**), rồi phát ngay **phiếu số thứ tự (`job_id`)** kèm mã **`202 Accepted`** trong `< 200ms`.
> 2. Trong bếp (Background FIFO Queue), đầu bếp (Tree-sitter + AI Harness `v3` + Bottom-Up Overview AI) lặng lẽ xử lý từng đơn (giới hạn tối đa 2 đơn chạy song song).
> 3. Cứ mỗi 2–3 giây, khách cầm `job_id` ra hỏi `GET /api/v1/docs/jobs/:job_id`:
>    - Chưa xong ➔ trả `"processing"`.
>    - Nấu xong ➔ trả `"done"` kèm trọn bộ `code_map` + `documents`.
>    - Gặp sự cố (repo không tồn tại, mất mạng, hoặc quá hạn stale timeout) ➔ trả `"failed"` kèm lý do rõ ràng.

---

## 1.2. Sơ đồ Ngữ cảnh Hệ thống (System Context Diagram)

```mermaid
flowchart LR
  Team22["Nhóm 2.2 (Portal & Q&A) / Postman"]
  API["Backend HTTP API Nhóm 2.1 (Node.js + Express)"]
  GitHub["GitHub Public Repos (HTTPS)"]
  LLM["AI Provider (Gemini / OpenRouter / OpenAI)"]
  LocalDisk["Ổ đĩa Local (result.json, metrics.json, repos tạm)"]
  Supabase["Supabase PostgreSQL RIÊNG của Nhóm 2.1 (public.doc_jobs + RLS)"]
  CLI["CLI Preview Nhóm 2.1 (npm run preview)"]

  Team22 -->|"1. POST /analyze & GET /jobs/:id + X-API-Key"| API
  API -->|"2. Trả 202 Accepted / 200 JSON / 429 Rate Limit"| Team22
  API -->|"3. Shallow Git Clone (HTTPS, core.symlinks=false)"| GitHub
  API -->|"4. AI Harness v3 (3 Tools) + Bottom-Up Overview AI"| LLM
  API -->|"5a. Ghi & đọc nhanh file JSON + Tech Stack"| LocalDisk
  API -->|"5b. Lưu trạng thái, Idempotency, Stale Recovery & Backup"| Supabase
  LocalDisk -->|"6. Đọc result.json & metrics.json"| CLI
```

**Ranh giới quan trọng của hệ thống:**
- **Cô lập dữ liệu tuyệt đối:** Cơ sở dữ liệu Supabase thuộc **quyền quản lý riêng của Nhóm 2.1**, tuyệt đối không dùng chung database và không gửi khóa Supabase cho Nhóm 2.2. Hai nhóm chỉ giao tiếp duy nhất qua **HTTP API + `X-API-Key`**.

---

## 1.3. Kiến trúc 4 Tầng bên trong Dịch vụ HTTP API (Component Architecture)

```mermaid
flowchart TD
  Client["Client (Nhóm 2.2 / Postman)"]

  subgraph T1["Tầng 1: Cửa ngõ, Xác thực & Chống Spam (Entry, Auth & Rate Limit)"]
    Express["Express Server + Stale Recovery lúc khởi động (src/index.ts)"]
    Auth["Chốt kiểm tra X-API-Key (src/api/auth.ts)"]
    RateLim["Sliding-Window Rate Limiter 120 req/phút (src/api/rateLimit.ts)"]
    Err["Bộ bắt lỗi toàn cục 400 / 404 / 500"]
  end

  subgraph T2["Tầng 2: Điều hướng, Validate & Idempotency (Routing & Controller)"]
    Router["Docs Router /api/v1/docs (src/api/routes.ts)"]
    Zod["Bộ lọc Zod chống SSRF & Path Traversal (src/api/schemas.ts)"]
    Ctrl["Docs Controller + Check Idempotency (src/api/controller.ts)"]
  end

  subgraph T3["Tầng 3: Xử lý ngầm có kiểm soát (Background Worker)"]
    FIFO["Hàng đợi FIFO maxConcurrency=2 (src/api/jobQueue.ts)"]
    Pipeline["Git Clone -> Tree-sitter (CC + PageRank) -> AI Harness v3 -> Map-Reduce -> Bottom-Up Overview AI"]
  end

  subgraph T4["Tầng 4: Lưu trữ Lai & Tự phục hồi (Hybrid Storage)"]
    Store["SupabaseJobStore + findReusableJob + markStaleProcessingJobsFailed (src/storage/jobStore.ts)"]
    FileFS["LocalFileStorage: result.json + metrics.json (src/storage/fileStorage.ts)"]
    DB["Supabase Postgres public.doc_jobs + RLS (supabase/schema.sql)"]
  end

  Client --> Express
  Express --> Router
  Router --> Auth --> RateLim --> Ctrl
  Ctrl --> Zod
  Ctrl -->|"Idempotency / Create / Get"| Store
  Ctrl -->|"Đẩy job không await"| FIFO
  Express -.-> Err

  FIFO --> Pipeline
  Pipeline --> FileFS
  Pipeline --> Store
  Store -->|"Ưu tiên đọc nhanh"| FileFS
  Store -->|"Backup, Auto-Fallback & Recovery"| DB
```

---

## 1.4. Các Quyết định Kiến trúc Cốt lõi (Architecture Decisions — Vì sao làm vậy?)

| Quyết định (ADR) | Lựa chọn đã áp dụng | Lý do (Lợi ích thực tế) |
| :--- | :--- | :--- |
| **ADR-1: Đồng bộ hay Bất đồng bộ?** | Bất đồng bộ (`POST` trả `202` + `GET` polling) | Phân tích repo mất 15s–vài phút; trả `202` ngay giúp không bao giờ bị HTTP Timeout. |
| **ADR-2: Lưu trữ lai + Tự phục hồi** | **Local JSON (`result.json` + `metrics.json`) + Supabase `jsonb` Auto-Fallback + Stale Recovery** | Đọc local nhanh & nuôi CLI `npm run preview`; mất file local vẫn tự lấy từ Supabase; restart server giữa chừng tự dọn job treo > 15 phút sang `JOB_STALE_TIMEOUT`. |
| **ADR-3: Chống spam & chạy lặp tốn token** | **Sliding-Window Rate Limiter (`429`) + Idempotency (`findReusableJob`) + FIFO Queue (`maxConcurrency = 2`)** | Không cần cài Redis mà vẫn chống spam API (`120 req/60s`), tự tái sử dụng job trùng (`deduplicated: true`) và giới hạn số job chạy đồng thời chống tràn RAM/429. |
| **ADR-4: Tách tầng bằng Interface** | Controller chỉ gọi `JobStore` và `JobQueue` | Chạy thật tiêm `SupabaseJobStore` + `TreeSitterJobQueue`; chạy **42+ test Vitest + Supertest** & `npm run test:api` tiêm Mock mà không sửa code Controller/Routes. |
| **ADR-5: Bảo mật 6 lớp** | `X-API-Key` (`timingSafeEqual`), Rate Limit (`429`), Anti-SSRF (chặn `..` trước `new URL()`), `core.symlinks=false`, Path Traversal 4 lớp, RLS + Redact Log | Ngăn toàn diện Timing Attack, Spam/DoS, SSRF, Command Injection, Symlink Escape, Path Traversal và lộ bí mật. |

---

## 1.5. Tóm tắt Công nghệ sử dụng (Tech Stack)

| Thành phần | Công nghệ | Vai trò |
| :--- | :--- | :--- |
| Runtime & Ngôn ngữ | **Node.js ≥ 22 + TypeScript (ESM)** | Chạy server bất đồng bộ, kiểm soát chặt kiểu dữ liệu (`tsc --noEmit`). |
| HTTP Framework & Bảo vệ | **Express 4 + Zod 4 + Sliding-Window Rate Limiter** | Nhận request, xác thực `X-API-Key`, giới hạn tần suất `429`, validate đầu vào. |
| Lưu trữ dữ liệu | **Local JSON + Supabase (`@supabase/supabase-js`)** | Lưu `result.json`/`metrics.json` + backup PostgreSQL `jsonb` bật RLS. |
| Tải mã nguồn | **`git` qua `child_process.execFile`** | Clone nông (`--depth 1`, `-c core.symlinks=false`) không mở shell. |
| Kiểm thử & CI | **Vitest 5 + Supertest + V8 Coverage + GitHub Actions** | 42+ Unit / Integration Blackbox / AI Chaos tests chạy tự động mỗi khi push. |

---

# PHẦN II: LOW-LEVEL DESIGN (LLD — THIẾT KẾ CẤP THẤP CHI TIẾT)

## 2.1. Hợp đồng Giao tiếp HTTP API (API Specification)

Mọi endpoint dưới `/api/v1/docs/*` đều đi qua chuỗi: `requireApiKey` → `createApiKeyRateLimiter`:
```http
X-API-Key: <giá_trị_API_KEY_trong_.env>
Content-Type: application/json
```

### Endpoint 1: `POST /api/v1/docs/analyze`
- **Request Body (`analyzeRequestSchema` tại [`src/api/schemas.ts`](../../src/api/schemas.ts#L25-L79)):**
  ```json
  {
    "repo_url": "https://github.com/LeMinhSang2k5/TodoAppCloud",
    "branch": "master",
    "commit_sha": null,
    "changed_files": ["server/routes/tasks.js"]
  }
  ```
- **Response Thành công — `202 Accepted` (tạo mới):**
  ```json
  { "job_id": "doc_job_1796010301915_1b2055", "status": "processing" }
  ```
- **Response Thành công — `202 Accepted` (tái sử dụng Idempotency — `KAN-16`):**
  ```json
  { "job_id": "doc_job_1796010301915_1b2055", "status": "processing", "deduplicated": true }
  ```
- **Response Lỗi — `400 INVALID_INPUT` / `401 UNAUTHORIZED` / `429 RATE_LIMITED` (kèm header `Retry-After`).**

### Endpoint 2: `GET /api/v1/docs/jobs/:job_id`
- **Đang chờ FIFO hoặc đang chạy (`200 OK`):** `{ "job_id": "...", "status": "processing" }`
- **Hoàn tất (`200 OK`):** `{ "job_id": "...", "status": "done", "commit_sha": "...", "code_map": [...], "documents": [...] }`
- **Thất bại (`200 OK`):** `{ "job_id": "...", "status": "failed", "error": { "code": "JOB_PROCESSING_FAILED" | "JOB_STALE_TIMEOUT", "message": "..." } }`
- **Không tìm thấy (`404 Not Found`):** `{ "error": { "code": "JOB_NOT_FOUND", "message": "..." } }`

---

## 2.2. Thiết kế Lớp & Giao diện (Class & Interface Diagram)

```mermaid
classDiagram
  class JobStore {
    <<interface>>
    +create(job NewJobRecord) Promise~JobRecord~
    +get(jobId string) Promise~JobRecord | null~
    +update(jobId string, patch JobPatch) Promise~JobRecord~
    +findReusableJob(query ReusableJobQuery) Promise~JobRecord | null~
    +markStaleProcessingJobsFailed(maxAgeMs) Promise~number~
  }

  class JobQueue {
    <<interface>>
    +enqueue(jobId string, payload AnalyzeRequest) void
  }

  class DocsController {
    +analyzeRepo(req, res, next) Promise~void~
    +getJobStatus(req, res, next) Promise~void~
  }

  class SupabaseJobStore {
    -supabase SupabaseClient
    -fileStorage LocalFileStorage
    +create(job) Promise~JobRecord~
    +get(jobId) Promise~JobRecord | null~
    +update(jobId, patch) Promise~JobRecord~
    +findReusableJob(query) Promise~JobRecord | null~
    +markStaleProcessingJobsFailed(maxAgeMs) Promise~number~
  }

  class LocalFileStorage {
    -rootDir string
    -jobsBaseDir string
    +saveJobResult(jobId, result) Promise~string~
    +saveJobMetrics(jobId, metrics) Promise~string~
    +readJobResult(resultPath) Promise~LocalJobResult | null~
  }

  class TreeSitterJobQueue {
    -pendingQueue Array
    -activeJobs number
    -maxConcurrency number
    -maxModuleDocs number
    -maxNodesPerDoc number
    -interDocDelayMs number
    +enqueue(jobId, payload) void
    -drainQueue() void
    -createJobLLMClient(metrics) LLMClient
    -processRealJob(jobId, payload, startedAt) Promise~void~
  }

  class MockJobQueue {
    -delayMs number
    -sampleFilePath string
    +enqueue(jobId, payload) void
    -resolveMockSamplePath() Promise~string~
    -processMockJob(jobId, payload, startedAt) Promise~void~
  }

  DocsController --> JobStore : gọi qua interface
  DocsController --> JobQueue : gọi qua interface
  SupabaseJobStore ..|> JobStore : implements
  SupabaseJobStore --> LocalFileStorage : ưu tiên đọc local
  TreeSitterJobQueue ..|> JobQueue : implements
  MockJobQueue ..|> JobQueue : implements
  TreeSitterJobQueue --> JobStore : cập nhật done / failed
  TreeSitterJobQueue --> LocalFileStorage : lưu result.json & metrics.json
```

---

## 2.3. Luồng Tuần tự Chi tiết Mức Hàm (Sequence Diagrams)

### Luồng A: Khi nhận `POST /api/v1/docs/analyze` (kèm Rate Limit & Idempotency)
```mermaid
sequenceDiagram
  autonumber
  participant C as Client
  participant A as requireApiKey()
  participant R as createApiKeyRateLimiter()
  participant Ctrl as analyzeRepo()
  participant Z as analyzeRequestSchema
  participant S as SupabaseJobStore
  participant Q as TreeSitterJobQueue

  C->>A: POST /api/v1/docs/analyze + X-API-Key
  alt Sai hoặc thiếu key
    A-->>C: 401 UNAUTHORIZED
  else Khớp timingSafeEqual
    A->>R: next()
    alt Vượt quá 120 req / 60s
      R-->>C: 429 RATE_LIMITED + Retry-After
    else Trong hạn mức
      R->>Ctrl: next()
      Ctrl->>Z: safeParse(req.body)
      alt Sai schema / SSRF / Path Traversal
        Z-->>Ctrl: success = false
        Ctrl-->>C: 400 INVALID_INPUT
      else Hợp lệ
        Ctrl->>S: findReusableJob(repo_url, branch, commit_sha, changed_files)
        alt Tìm thấy job trùng đang chạy hoặc done cùng commit_sha
          S-->>Ctrl: reusableJob
          Ctrl-->>C: 202 Accepted { job_id, status, deduplicated: true }
        else Tạo job mới
          Ctrl->>Ctrl: generateJobId() -> "doc_job_<ts>_<hex>"
          Ctrl->>S: await create({ status: "processing" })
          Ctrl->>Q: enqueue(jobId, payload) [KHÔNG AWAIT]
          Ctrl-->>C: 202 Accepted { job_id, status: "processing" }
        end
      end
    end
  end
```

### Luồng B: Khi nhận `GET /api/v1/docs/jobs/:job_id` (kèm Auto-Fallback)
```mermaid
sequenceDiagram
  autonumber
  participant C as Client
  participant Ctrl as getJobStatus()
  participant Store as SupabaseJobStore.get()
  participant SB as Supabase (doc_jobs)
  participant FS as LocalFileStorage.readJobResult()

  C->>Ctrl: GET /api/v1/docs/jobs/:job_id (đã qua auth + rateLimit)
  Ctrl->>Store: await get(jobId)
  Store->>Store: isValidJobId(jobId)?
  alt Sai regex ^[a-zA-Z0-9_-]+$
    Store-->>Ctrl: null
    Ctrl-->>C: 404 JOB_NOT_FOUND
  else Hợp lệ
    Store->>SB: SELECT * FROM doc_jobs WHERE job_id = ?
    alt Không có dòng nào
      SB-->>Store: null
      Ctrl-->>C: 404 JOB_NOT_FOUND
    else status === "processing" hoặc "failed"
      SB-->>Store: record
      Ctrl-->>C: 200 OK (processing hoặc failed + error)
    else status === "done"
      SB-->>Store: record (result_path + backup jsonb)
      Store->>FS: readJobResult(record.result_path)
      alt File local còn tồn tại
        FS-->>Store: localData (code_map, documents)
      else File local bị xóa / lỗi đọc
        Store->>Store: logger.warn("falling back to Supabase backup")
      end
      Ctrl-->>C: 200 OK { job_id, status: "done", commit_sha, code_map, documents }
    end
  end
```

---

## 2.4. Thiết kế 6 Cơ chế / Thuật toán Cốt lõi ở Tầng HTTP API & Worker

1. **Sliding-Window Rate Limiter ([`src/api/rateLimit.ts`](../../src/api/rateLimit.ts#L20-L73)):** Lưu mảng mốc thời gian gọi gần nhất cho mỗi `X-API-Key`; lọc các timestamp lớn hơn `now - windowMs`; nếu `recent.length >= maxRequests` trả `429 RATE_LIMITED` + header `Retry-After` (tự dọn bucket khi vượt 500 key).
2. **Idempotency & Stale Job Recovery ([`src/storage/jobStore.ts`](../../src/storage/jobStore.ts#L133-L211)):**
   - `findReusableJob`: so sánh `repo_url`, `branch`, tập `changed_files` đã chuẩn hóa sắp xếp; tái sử dụng job đang `processing` trùng hoặc job `done` trùng `commit_sha`.
   - `markStaleProcessingJobsFailed`: tự động chạy lúc `startServer()` ở [`src/index.ts`](../../src/index.ts#L83-L87), chuyển các job `processing` có `updated_at < now - 15 phút` sang `failed` (`JOB_STALE_TIMEOUT`).
3. **Hàng đợi FIFO giới hạn chạy song song (`enqueue` & `drainQueue` tại [`src/api/jobQueue.ts`](../../src/api/jobQueue.ts#L832-L855)):** `pendingQueue` + `activeJobs < maxConcurrency` (mặc định `2`); job xong tự gọi lại `drainQueue()` trong `.finally()`.
4. **Chấm điểm Module bằng PageRank + Cyclomatic Complexity ([`src/api/jobQueue.ts`](../../src/api/jobQueue.ts#L376-L431)):**
   $$\text{Score} = \text{PageRank}_{\text{norm}} \times 4 + \text{externalInCalls} \times 3 + \text{externalOutCalls} \times 1.5 + \text{extraBranches} \times 2 + \text{branchingFunctions}$$
   Thay thế hoàn toàn ngưỡng đếm số dòng tĩnh; ưu tiên các module trung tâm có nhiều nhánh rẽ nghiệp vụ (`CC >= 2`) lên trước DTO/getter-setter (`CC = 1`).
5. **Cắt Batch `60` node + Chọn lịch Round-Robin + Gộp Map-Reduce ([`src/api/jobQueue.ts`](../../src/api/jobQueue.ts#L284-L603)):** Cắt các module lớn thành `_part1`, `_part2`... tối đa `MAX_NODES_PER_DOC = 60`, phủ đều `part1` của mọi module trọng yếu trước theo vòng Round-Robin, nghỉ `interDocDelayMs` chống `429`, rồi gộp lại thành 1 `DocItem` duy nhất.
6. **Tổng hợp Kiến trúc Bottom-Up bằng LLM ([`src/api/jobQueue.ts`](../../src/api/jobQueue.ts#L988-L1036)):** Gọi trực tiếp `generateOverviewDocumentWithSelfCheck` (`overviewGenerator.ts`, `maxRetries = 3`) từ toàn bộ `moduleDocs` + `buildModuleDependencyEdges`, tự fallback về `buildOverviewDocument` tĩnh nếu gặp sự cố và lưu `overview_mode` + Tech Stack vào `metadata` & `metrics.json`.

---

## 2.5. Ma trận Bảo mật & Xử lý Lỗi ở Mức Code

| Rủi ro / Lỗ hổng | Cơ chế chặn trong Code | File & Dòng |
| :--- | :--- | :--- |
| **Timing Attack** | So sánh độ dài buffer + `crypto.timingSafeEqual(clientBuf, serverBuf)`. Trả `401`. | [`src/api/auth.ts`](../../src/api/auth.ts#L26-L39) |
| **Spam / DoS API** | Sliding-window rate limiter theo `X-API-Key` (`120 req / 60s`). Trả `429` + `Retry-After`. | [`src/api/rateLimit.ts`](../../src/api/rateLimit.ts#L20-L57) |
| **SSRF (Quét mạng nội bộ)** | Chặn `..` ngay trên chuỗi thô trước `new URL()`, khóa cứng `https://github.com/<owner>/<repo>`. Trả `400`. | [`src/utils/gitClient.ts`](../../src/utils/gitClient.ts#L27-L58) |
| **Command Injection & Symlink Escape** | Chặn `-` ở đầu branch; gọi `execFile("git", ["-c", "core.symlinks=false", "clone", ..., "--", url, dir])` không qua `/bin/sh`. | [`src/api/schemas.ts`](../../src/api/schemas.ts#L44), [`gitClient.ts`](../../src/utils/gitClient.ts#L108-L124) |
| **Path Traversal (4 lớp)** | Regex + `path.resolve` kiểm tra biên tại `schemas.ts`, `scanner.ts`, `fileStorage.ts` và `ai_harness/tools/readSource.ts`. | [`fileStorage.ts`](../../src/storage/fileStorage.ts#L5-L68), [`readSource.ts`](../../src/ai_harness/tools/readSource.ts#L23-L31) |
| **Lộ Secret ra Log & DB** | `sanitizeMeta` che thành `"[REDACTED]"`; Supabase bật `ENABLE ROW LEVEL SECURITY`. | [`logger.ts`](../../src/utils/logger.ts#L1-L21), [`schema.sql`](../../supabase/schema.sql#L25) |
| **Job treo khi server restart** | `markStaleProcessingJobsFailed()` tự dọn job `processing` quá 15 phút sang `JOB_STALE_TIMEOUT`. | [`src/index.ts`](../../src/index.ts#L83-L87), [`jobStore.ts`](../../src/storage/jobStore.ts#L184-L211) |

---

# PHẦN III: KỊCH BẢN TRÌNH BÀY NHANH 2 PHÚT TRƯỚC MENTOR

1. **Về HLD (30 giây):**
   > *"Ở mức **High-Level Design**, vì phân tích repo 30–100+ file mất từ vài chục giây đến vài phút nên em thiết kế HTTP API theo mô hình **Bất đồng bộ (`202 Accepted` + Polling)** với 2 endpoint `POST /api/v1/docs/analyze` và `GET /api/v1/docs/jobs/:job_id`. Hệ thống chia 4 tầng rõ ràng, sử dụng **Lưu trữ lai** (Local JSON + Supabase riêng bật RLS có Auto-Fallback), kèm Rate Limiter chống spam, Idempotency chống chạy lặp và tự phục hồi job treo khi khởi động lại server."*

2. **Về LLD (90 giây):**
   > *"Đi sâu vào **Low-Level Design**:
   > - Về **bảo mật**, mọi request đi qua `requireApiKey` (`timingSafeEqual`) → `createApiKeyRateLimiter` (`429`), Zod khóa cứng `https://github.com/<owner>/<repo>` (chặn `..` ngay trước `new URL()`), còn `gitClient` dùng `execFile` tắt `core.symlinks=false`.
   > - Về **tách tầng & tự phục hồi**, `controller.ts` chỉ gọi qua interface `JobStore` và `JobQueue` — kiểm tra `findReusableJob` (Idempotency) trước, `await jobStore.create` để chống lỗi `404` khi poll ngay, không `await` hàng đợi nền, và lúc khởi động `src/index.ts` tự chạy `markStaleProcessingJobsFailed` dọn các job treo quá 15 phút.
   > - Về **xử lý ngầm (`TreeSitterJobQueue`)**, em cài hàng đợi FIFO `maxConcurrency = 2`, chấm điểm module bằng **PageRank + Cross-Module Calls + AST Cyclomatic Complexity**, cắt batch `60` node, chọn lịch Round-Robin, giãn cách chống `429`, gộp Map-Reduce rồi gọi **Bottom-Up Overview AI (`overviewGenerator.ts`)** có fallback tĩnh, lưu `result.json` + `metrics.json` (kèm Tech Stack cho CLI preview) và đã được kiểm chứng bởi bộ **42+ test Vitest + Supertest + Chaos** trên GitHub Actions CI."*
