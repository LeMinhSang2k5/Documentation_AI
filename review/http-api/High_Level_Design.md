# High-Level Design (HLD) — Code Documentation Generator (Nhóm 2.1)

> **Dự án:** Hệ thống Đọc Mã Nguồn và Sinh Tài Liệu Kỹ Thuật Tự Động (`code-doc-generator`)
> **Vai trò:** Backend Engine & CLI cung cấp `code_map` và `documents` qua HTTP API cho **Nhóm 2.2 (Docs Portal & Codebase Q&A)**.
> **Cập nhật lần cuối:** 02/12/2026 *(đồng bộ đầy đủ sau các PR `KAN-5`, `KAN-6`, `KAN-10`, `KAN-15`, `KAN-16`, `KAN-17` và `KAN-18`)*
> **Phạm vi tài liệu:** Thiết kế kiến trúc tổng thể (Macro / System Level) phản ánh đúng hiện trạng mã nguồn trên nhánh `main`.

---

## 1. Tổng quan & Bối cảnh Hệ thống (System Context)

Hệ thống của **Nhóm 2.1** nhận đầu vào là một repository mã nguồn trên GitHub (kèm nhánh, `commit_sha` tùy chọn và danh sách `changed_files` khi cập nhật cục bộ), tự động phân tích cú pháp tĩnh (AST) để xây dựng bản đồ liên kết hàm (`code_map`), tính độ phức tạp rẽ nhánh (**Cyclomatic Complexity**) & xếp hạng đồ thị (**PageRank / Connected Components**), sau đó điều phối AI (**AI Harness `v3`** + Tool Calling + vòng tự kiểm tra Self-Check + **Bottom-Up Overview AI**) sinh bộ tài liệu kỹ thuật kèm sơ đồ Mermaid chính xác và tiết kiệm token.

### Ranh giới trách nhiệm giữa Nhóm 2.1 và Nhóm 2.2

| Thành phần | Nhóm 2.1 (Dự án này) | Nhóm 2.2 (Hệ thống đối tác) |
| :--- | :--- | :--- |
| **Vai trò chính** | Phân tích mã nguồn, dựng `code_map`, sinh `documents` (Markdown + `specs` Key-Value + Mermaid + `overview.md` Bottom-Up). | Giao diện Web đọc tài liệu, Chat Q&A có trích dẫn, phát hiện tài liệu cũ (Doc-Drift). |
| **Cơ sở dữ liệu** | **Supabase** (`public.doc_jobs` + RLS) + Local JSON (`data/jobs/<id>/result.json`, `metrics.json`). | Database riêng. **Không dùng chung DB.** |
| **Giao tiếp** | Cung cấp HTTP REST API bảo vệ bằng Header `X-API-Key` + Sliding-Window Rate Limiter (`429`). | Gọi `POST /api/v1/docs/analyze` và polling `GET /api/v1/docs/jobs/{job_id}`. |
| **Công cụ độc lập** | CLI Preview tại `src/modules/cli/` (`npm run preview` → `index.html` có Tech Stack badges & bảng `specs`), CLI `parse:sample`, `benchmark:prompts`, `docs:pdf`. | — |

---

## 2. Kiến trúc Tổng thể (System Architecture)

```mermaid
flowchart TB
  subgraph ExternalClients["Người dùng & Hệ thống gọi vào"]
    G22["Nhóm 2.2 Backend (Docs Portal & Q&A)"]
    DevCLI["Lập trình viên / QA / CI (Postman, Vitest & Local CLI)"]
  end

  subgraph Team21["Hệ thống Nhóm 2.1 — Code Documentation Generator (Node.js / TypeScript)"]
    subgraph APILayer["Tầng HTTP API (Express)"]
      Auth["Auth Middleware (X-API-Key timingSafeEqual)"]
      RateLim["Rate Limiter (Sliding Window 120 req/phút -> 429)"]
      Validator["Input Validator (Zod v4 Schema + Anti-SSRF/Traversal)"]
      Controller["Docs Controller (Idempotency + POST /analyze + GET /jobs/:id)"]
    end

    subgraph WorkerPipeline["Tầng Xử lý Bất đồng bộ (TreeSitterJobQueue — FIFO maxConcurrency)"]
      FIFO["FIFO Queue & Drain (MAX_CONCURRENT_JOBS=2, delay chống 429)"]
      GitClient["Git Client (Shallow Clone + core.symlinks=false + commit_sha)"]
      ASTParser["Multi-Language AST Parser (Tree-sitter WASM + TS, Py, Java, C#, Generic)"]
      CodeMapEngine["Call Graph, Cyclomatic Complexity & PageRank (code_map + Connected Components)"]
      FeaturePlanner["Feature Grouper & Batch Planner (PageRank + CC Score + <=60 nodes/batch)"]
      AIHarness["AI Harness v3 (3 Tools + Self-Check <= 3 + Map-Reduce + Bottom-Up Overview AI)"]
    end

    subgraph StorageLayer["Tầng Lưu trữ Kép & Tự phục hồi (Dual Storage)"]
      LocalFS["Local File Storage (result.json + metrics.json)"]
      JobStore["SupabaseJobStore (Read Local -> Fallback Cloud + Idempotency + Stale Recovery)"]
    end

    PreviewCLI["Preview CLI (src/modules/cli: Tech Stack Badges + specs Table + Mermaid -> index.html)"]
  end

  subgraph ThirdParty["Dịch vụ Bên thứ 3 (External Integrations)"]
    GitHub["GitHub HTTPS (Public Repositories)"]
    LLMAPI["LLM Providers (Google Gemini / OpenRouter / OpenAI-compatible)"]
    Supabase["Supabase PostgreSQL (Bảng public.doc_jobs + RLS)"]
  end

  G22 -->|"HTTPS + X-API-Key"| Auth
  DevCLI -->|"HTTP + X-API-Key"| Auth
  Auth --> RateLim --> Validator --> Controller
  Controller -->|"Idempotency / Create / Read Job"| JobStore
  Controller -->|"202 Accepted (Async FIFO)"| FIFO

  FIFO --> GitClient
  GitClient -->|"git -c core.symlinks=false clone --depth 1"| GitHub
  GitClient --> ASTParser --> CodeMapEngine --> FeaturePlanner --> AIHarness
  AIHarness -->|"Tool Calling + JSON Schema + 429 Retry"| LLMAPI
  AIHarness -->|"Lưu result.json & metrics.json"| LocalFS
  AIHarness -->|"Backup status=done + Tech Stack"| JobStore

  JobStore -->|"Service Role Key"| Supabase
  JobStore -->|"Đọc ưu tiên"| LocalFS
  LocalFS --> PreviewCLI
  DevCLI -.->|"npm run preview"| PreviewCLI
```

---

## 3. Lựa chọn Công nghệ (Tech Stack & Rationale)

| Lớp hệ thống | Công nghệ đang sử dụng | Lý do lựa chọn (Trade-offs) |
| :--- | :--- | :--- |
| **Runtime & Ngôn ngữ** | **Node.js ≥ 22**, **TypeScript 5.7** (ESM), **tsx** | Hệ sinh thái mạnh cho xử lý JSON/HTTP bất đồng bộ; kiểm tra kiểu chặt giúp giữ ổn định hợp đồng JSON với Nhóm 2.2; tương thích Vitest 5 & GitHub Actions CI. |
| **HTTP Server & Bảo vệ** | **Express 4**, **Zod 4**, **Sliding-Window Rate Limiter** | Nhẹ, dễ gắn chuỗi middleware `requireApiKey` → `createApiKeyRateLimiter` → Zod validation và xử lý lỗi tập trung; chống spam request không cần Redis. |
| **Phân tích cú pháp (AST) & Đồ thị** | **web-tree-sitter**, **tree-sitter-wasms**, **Cyclomatic Complexity**, **PageRank** | Chạy bằng **WASM** không cần biên dịch C++/node-gyp; có 5 adapter (**TS/JS, Python, Java, C#, Generic**); tính độ phức tạp AST (`complexity.ts`) và xếp hạng đồ thị (`graphMetrics.ts`) hoàn toàn không cần build repo khách. |
| **AI / LLM Integration** | **@google/genai** (Gemini), OpenAI-compatible REST (`fetch` — OpenAI/OpenRouter/Ollama), **Mock Provider** | Hỗ trợ **Function Calling (3 Tools — đọc batch `node_ids`)**, **Structured JSON Output**, **Bottom-Up Overview Generator** có fallback tĩnh, tự retry `429/503` cho cả Gemini lẫn OpenRouter, và `mock` provider cho test offline. |
| **Cơ sở dữ liệu** | **Supabase (PostgreSQL)** (`@supabase/supabase-js`) | Cột `JSONB` lưu trọn `code_map`, `documents`, `metadata` (kèm Tech Stack); hỗ trợ Idempotency lookup, Stale Job Recovery lúc khởi động và bật **Row Level Security (RLS)**. |
| **Xem trước tài liệu (CLI)** | **commander**, **marked**, **mermaid** (`src/modules/cli/`) | Đọc `result.json` + `metrics.json` xuất `index.html` độc lập hiển thị Tech Stack badges, bảng `doc.specs`, bảng chỉ số thực nghiệm và sơ đồ Mermaid trực tiếp trên trình duyệt. |
| **Kiểm thử & CI/CD** | **Vitest 5**, **Supertest**, **@vitest/coverage-v8**, **GitHub Actions** | 42+ ca kiểm thử Unit, Integration Blackbox & AI Chaos với ngưỡng phủ code V8 và cổng kiểm tra tự động trong `.github/workflows/ci.yml`. |

---

## 4. Luồng Dữ liệu Chính & Tích hợp Bên thứ 3 (Data Flow & Integrations)

### 4.1. Luồng phân tích lần đầu (`changed_files: []`)

1. **Tiếp nhận, Bảo vệ & Chống trùng lặp (Idempotency):** Nhóm 2.2 gửi `POST /api/v1/docs/analyze` → `requireApiKey` kiểm tra `X-API-Key` → `createApiKeyRateLimiter` kiểm tra hạn mức trượt (mặc định `120 req / 60s`, vượt trả `429 RATE_LIMITED`) → Zod kiểm tra đầu vào → `jobStore.findReusableJob()` kiểm tra job trùng `(repo_url, branch, commit_sha, changed_files)` (nếu trùng đang chạy hoặc trùng `commit_sha` đã `done` thì trả ngay `202` kèm `deduplicated: true`) → tạo dòng `processing` mới trên Supabase → đẩy vào hàng đợi FIFO (`MAX_CONCURRENT_JOBS = 2`) → trả ngay `202 Accepted`.
2. **Clone nông mã nguồn an toàn:** Worker chạy `git -c core.symlinks=false clone --depth 1` vào `data/repos/<job_id>`, chỉ fallback nhánh mặc định khi đúng lỗi `isRemoteBranchNotFoundError`, hỗ trợ checkout `commit_sha` và chốt `resolvedCommitSha = cloned.commitSha`.
3. **Phân tích AST đa ngôn ngữ, Complexity & PageRank:** Tree-sitter quét file hợp lệ (chặn symlink ngoài repo), chạy qua đúng **Language Adapter** (`typescript.ts`, `python.ts`, `java.ts`, `csharp.ts`, `generic.ts`), tính **Cyclomatic Complexity** từng hàm (`complexity.ts`), dựng đồ thị gọi hàm `code_map` và tính điểm **PageRank / Connected Components** (`graphMetrics.ts`).
4. **Gom Feature & Lập lịch Batch:** Gom file theo **Chức năng nghiệp vụ (`DOC_GROUPING_MODE=feature`)** hoặc thư mục (`folder`), chấm điểm ưu tiên kết hợp **PageRank + Cross-Module Calls + Cyclomatic Complexity** (`computeModuleImportanceScore`), cắt batch tối đa `60` node/lượt và chọn theo vòng **Round-Robin**.
5. **Sinh tài liệu qua AI Harness `v3`:** Nghỉ giãn cách `interDocDelayMs` chống `429`; gửi **chỉ `code_map`** sang LLM → LLM tự gọi 3 tool (`doc_ma_nguon_ham` hỗ trợ đọc batch `node_ids` + chống Path Traversal, `xem_ham_lien_quan`, `kiem_tra_cu_phap_so_do`) → chạy vòng **Self-Check** (`<= 3` lần retry).
6. **Gộp Map-Reduce & Tổng hợp `overview.md` Bottom-Up bằng LLM:** `mergeMultiPartModuleDocs` gộp các phần `part1..partN` cùng module thành 1 `DocItem`. Tiếp theo, `jobQueue.ts` gọi trực tiếp **`generateOverviewDocumentWithSelfCheck`** (`overviewGenerator.ts`, `maxRetries = 3`) tổng hợp toàn bộ `moduleDocs` + liên kết liên-module (`buildModuleDependencyEdges`) thành trang kiến trúc `overview.md` (tự động fallback về `buildOverviewDocument` tĩnh nếu gặp lỗi mạng/quota).
7. **Lưu trữ Kép & Dọn dẹp:** Ghi `data/jobs/<job_id>/result.json`, ghi `data/jobs/<job_id>/metrics.json` (kèm `overview_mode`, `primary_language`, `languages`, `frameworks` cho CLI preview), cập nhật Supabase `status = "done"` và **luôn xóa thư mục tạm `data/repos/<job_id>`** trong `finally`.

### 4.2. Luồng cập nhật cục bộ (`changed_files: ["src/..."]`)

- Khi Nhóm 2.2 phát hiện Doc-Drift và gửi danh sách file sửa:
  - Tree-sitter vẫn quét local toàn repo (< 1 giây, 0 token) để giữ **đầy đủ ngữ cảnh liên kết `calls` chéo file** (`fullCodeMap`), sau đó **chỉ lọc đúng các file trong `changed_files`** đưa vào AI Harness.
  - Tiết kiệm mạnh token và thời gian; trả kết quả để Nhóm 2.2 upsert vào DB của họ.

### 4.3. Tổng hợp các Tích hợp Bên thứ 3 (External Integrations)

| Bên thứ 3 | Giao thức / Phương thức | Mục đích sử dụng |
| :--- | :--- | :--- |
| **GitHub** | HTTPS via `git` CLI (`execFile`) | Clone nông repository công khai theo `branch` / `commit_sha` kèm `-c core.symlinks=false`. |
| **Google Gemini API** *(chính)* | HTTPS via `@google/genai` SDK | Sinh tài liệu JSON có cấu trúc, Tool Calling, Self-Check & Bottom-Up Overview. |
| **OpenAI-compatible / OpenRouter API** *(tùy chọn)* | HTTPS REST (`fetch` + auto 429 retry) | Hỗ trợ chuyển đổi provider sang OpenAI / OpenRouter / Ollama qua `LLM_PROVIDER=openai` & `LLM_BASE_URL`. |
| **Supabase** | HTTPS via `@supabase/supabase-js` | Lưu trữ trạng thái job, Idempotency lookup, Stale Recovery, metadata Tech Stack & bản backup `code_map` + `documents`. |
| **Nhóm 2.2** | HTTP REST API (`X-API-Key` + Rate Limit) | Gửi yêu cầu phân tích và polling nhận bộ JSON kết quả. |

---

## 5. Chiến lược Cơ sở Dữ liệu & Lưu trữ (Database & Storage)

- **Loại Database:** **SQL (PostgreSQL trên Supabase)** kết hợp cột **`JSONB`** (Hybrid Relational + Document).
- **Chiến lược Lưu trữ Kép (Dual Storage + Graceful Fallback + Recovery):**
  - **Primary Read (Tốc độ cao):** `data/jobs/<job_id>/result.json` + `data/jobs/<job_id>/metrics.json` trên đĩa local (phục vụ trực tiếp cho CLI `npm run preview`).
  - **Cloud Backup & Auto-Fallback:** Mọi kết quả đều backup lên bảng `public.doc_jobs` trên Supabase; khi mất file local, `SupabaseJobStore.get()` tự động fallback đọc từ Supabase.
  - **Idempotency & Stale Recovery (`KAN-16`):** `findReusableJob()` tái sử dụng job trùng đang chạy hoặc trùng `commit_sha` đã `done`; `markStaleProcessingJobsFailed()` tự động chạy lúc `startServer()` để đánh dấu `failed` (`JOB_STALE_TIMEOUT`) các job bị kẹt `processing` quá 15 phút do restart server.

---

## 6. Yêu cầu Phi chức năng, Bảo mật & Hướng Mở rộng

### Bảo mật & Độ tin cậy đã triển khai

- **Xác thực & Chống Spam:** So sánh `X-API-Key` bằng `crypto.timingSafeEqual`, **Sliding-Window Rate Limiter** theo từng API key (`429 RATE_LIMITED` + header `Retry-After`), ẩn `X-Powered-By`, giới hạn body JSON `1mb`, tự động che trường nhạy cảm (`[REDACTED]`) trong `logger.ts`.
- **Chống SSRF, Shell Injection & Symlink Escape:** Chặn `..` ngay trên chuỗi URL thô trước `new URL()` (`gitClient.ts`), khóa cứng `https://github.com/<owner>/<repo>`, gọi `execFile("git", ["-c", "core.symlinks=false", ...])` không qua shell, kèm symlink guard trong parser.
- **Chống Path Traversal 4 lớp:** Chặn `..`, `\0` và xác minh `path.resolve` tại `schemas.ts`, `scanner.ts`, `fileStorage.ts` (`result.json` & `metrics.json`) và `ai_harness/tools/readSource.ts`.
- **Bảo vệ DB & Tự phục hồi:** Bật RLS trên `public.doc_jobs`, không mở quyền `anon`; tự động dọn job treo `JOB_STALE_TIMEOUT` lúc khởi động và đảm bảo Idempotency.
- **Cổng Chất lượng Tự động (QA/CI — `KAN-18`):** Bộ **42+ test Vitest** (Unit, API Blackbox Supertest, Pipeline Integration, AI Chaos Engineering) kèm V8 Coverage Gate chạy tự động trên GitHub Actions (Node.js 22).

### Các hạng mục đã nâng cấp xong trong `KAN-16` → `KAN-18` & Hướng mở rộng Production

- ✅ **Đã hoàn thành (`KAN-16`):** Nâng cấp chấm điểm module từ LOC heuristic sang **AST Cyclomatic Complexity + PageRank + Cross-Module Calls**; bổ sung **Java Adapter riêng (`java.ts`)**; nối sống **Bottom-Up Overview AI (`overviewGenerator.ts`)** vào `jobQueue.ts`; hoàn thiện **Rate Limiter (`429`)**, **Idempotency (`deduplicated: true`)**, **Stale Job Recovery** và **CLI Tech Stack + `specs` table**.
- ✅ **Đã hoàn thành (`KAN-17`, `KAN-18`, `KAN-15`):** Xuất tài liệu chuẩn PDF (`QA_UAT_Specification.pdf`, `API_Contract_and_Security.pdf`), skill `doc-pdf-exporter`, script `npm run benchmark:prompts` và CI/CD Vitest coverage gate.
- 🔜 **Hướng mở rộng quy mô Production lớn:**
  1. Chuyển hàng đợi FIFO & Rate Limiter từ bộ nhớ tiến trình Node.js sang **Redis + BullMQ** khi scale đa instance (Horizontal Scaling).
  2. Bổ sung **CORS Middleware** nếu Frontend Nhóm 2.2 gọi trực tiếp từ trình duyệt thay vì gọi qua Backend Nhóm 2.2.
  3. Chạy thực nghiệm đối chứng `v1` → `v2` → `v3` bằng LLM thật trên 3–5 repo mã nguồn mở (25–100+ file) thông qua `experiments/benchmark-v1-v2-v3.ts` để tổng hợp bảng số liệu cuối kỳ.
