# Low-Level Design (LLD) — Code Documentation Generator (Nhóm 2.1)

> **Dự án:** `code-doc-generator` (Nhóm 2.1)  
> **Cập nhật lần cuối:** 02/12/2026 *(đồng bộ đầy đủ sau các PR `KAN-5`, `KAN-6`, `KAN-10`, `KAN-15`, `KAN-16`, `KAN-17` và `KAN-18`)*  
> **Phạm vi tài liệu:** Thiết kế chi tiết cấp mã nguồn (Micro / Code Level) — bao gồm Database Schema, API Contract đầy đủ, Class Diagram, Sequence Diagrams, Pseudo-code các thuật toán cốt lõi và bảng cấu hình thực tế đang chạy trong repository.

---

## 1. Cấu trúc Mã nguồn (Module Layout)

```text
src/
├── index.ts                         # Entrypoint Express app, DI wiring, stale job recovery, error middleware
├── types/index.ts                   # Toàn bộ TypeScript interfaces chung (API, DB, Parser)
├── api/
│   ├── routes.ts                    # Khai báo route /api/v1/docs/* + requireApiKey + createApiKeyRateLimiter
│   ├── auth.ts                      # Middleware xác thực X-API-Key (timingSafeEqual)
│   ├── rateLimit.ts                 # Sliding-window rate limiter theo X-API-Key (429 RATE_LIMITED)
│   ├── schemas.ts                   # Zod v4 schema validate POST /analyze
│   ├── controller.ts                # Handlers analyzeRepo (có Idempotency) & getJobStatus
│   └── jobQueue.ts                  # JobQueue, MockJobQueue, TreeSitterJobQueue (FIFO + Bottom-Up Overview)
├── parser/
│   ├── index.ts                     # Facade analyzeRepositoryToCodeMap()
│   ├── core.ts                      # Singleton web-tree-sitter init + cache 13 WASM grammars
│   ├── scanner.ts                   # Quét đệ quy repo & lọc changed_files (chống traversal & symlink)
│   ├── astReader.ts                 # Chạy parser.parse(), gọi adapter, tính CC, giải phóng WASM an toàn
│   ├── complexity.ts                # Tính AST Cyclomatic Complexity cho từng hàm/phương thức
│   ├── graphMetrics.ts              # Tính PageRank & Connected Components trên Call Graph
│   ├── callGraph.ts                 # buildCodeMap() — sinh node_id & nối cạnh calls 5 tầng (có cache)
│   ├── projectDetector.ts           # Tự nhận diện ngôn ngữ, frameworks & tsconfig paths
│   ├── featureGrouper.ts            # Gom Feature Module theo Domain Stem + Call Graph / Connected Components
│   └── languages/
│       ├── types.ts                 # Interface LanguageAdapter, ExtractedAstData
│       ├── registry.ts              # Map SupportedGrammar -> LanguageAdapter
│       ├── typescript.ts            # Adapter TS/TSX/JS/JSX (useCallback, JSX, Express, API obj)
│       ├── python.ts                # Adapter Python (FastAPI/Flask/Django, self.*, imports)
│       ├── java.ts                  # Adapter Java chuyên biệt (Spring Boot, classes, imports, annotations)
│       ├── csharp.ts                # Adapter C# (.NET/ASP.NET Core, namespaces, methods)
│       └── generic.ts               # Adapter tổng quát cho Go, PHP, Rust, Ruby, C/C++
├── ai_harness/
│   ├── index.ts                     # Public Facade của AI Harness
│   ├── harnessTypes.ts              # Interfaces cho LLM, Tool Calling, Verification
│   ├── schema.ts                    # Zod + JSON Schema ép đầu ra { title, specs, markdown, ... }
│   ├── llmClient.ts                 # Client Gemini / OpenAI / OpenRouter / Mock + auto 429/503 retry & fallback
│   ├── verifier.ts                  # verifyDocument(), generateDocumentWithSelfCheck() + initial metrics
│   ├── overviewGenerator.ts         # Bottom-Up Overview AI: buildModuleDependencyEdges(), generateOverviewDocumentWithSelfCheck()
│   ├── metrics.ts                   # MetricsTracker (token, hallucination %, Mermaid %)
│   ├── prompts/                     # system_prompt_v1.txt, v2.txt, v3.txt, overview_prompt.txt
│   └── tools/
│       ├── toolRegistry.ts          # Khai báo & thực thi 3 tool cho LLM (hỗ trợ đọc batch node_ids)
│       ├── readSource.ts            # Tool 1: doc_ma_nguon_ham(node_id / node_ids) + Path Traversal guard
│       ├── relatedFunctions.ts      # Tool 2: xem_ham_lien_quan(node_id)
│       └── checkMermaid.ts          # Tool 3: kiem_tra_cu_phap_so_do(mermaid_code)
├── storage/
│   ├── supabaseClient.ts            # Khởi tạo Supabase Admin Client (service_role)
│   ├── fileStorage.ts               # LocalFileStorage (saveJobResult, saveJobMetrics, readJobResult)
│   └── jobStore.ts                  # JobStore + SupabaseJobStore (fallback + findReusableJob + stale recovery)
├── modules/cli/                     # CLI Preview (KAN-10 + KAN-16): Tech Stack badges + doc.specs table -> index.html
│   ├── index.ts                     # Entrypoint CLI (commander) cho `npm run preview`
│   ├── constants.ts                 # Hằng số cấu hình CLI & đường dẫn mặc định
│   ├── errors.ts                    # Lớp lỗi chuẩn hóa cho CLI
│   ├── types.ts                     # Kiểu dữ liệu nội bộ CLI (result + metrics + tech stack)
│   ├── utils.ts                     # Tiện ích định dạng & escape HTML
│   ├── core/                        # reader.ts, generator.ts, writer.ts
│   ├── render/                      # order.ts, renderer.ts, script.ts, sections.ts, templates.ts
│   └── assets/                      # index.html, style.css
└── utils/
    ├── gitClient.ts                 # parseSafeGithubRepoUrl (chặn '..' trước URL), isRemoteBranchNotFoundError, cloneGithubRepository
    ├── fileIO.ts                    # fileExists, readJsonFile, writeJsonFile
    └── logger.ts                    # Structured JSON logger (tự động redact bí mật)
```

---

## 2. Database Schema & Data Models

### 2.1. Sơ đồ ERD (`supabase/schema.sql`)

```mermaid
erDiagram
  DOC_JOBS {
    text job_id PK "Khóa chính (VD: doc_job_1795713668903_16b553)"
    text repo_url "URL GitHub HTTPS (NOT NULL)"
    text branch "Nhánh mục tiêu (DEFAULT 'main')"
    text commit_sha "Mã commit SHA thực tế đã checkout (NULLABLE)"
    jsonb changed_files "Mảng đường dẫn file sửa (DEFAULT '[]')"
    text status "CHECK IN ('processing', 'done', 'failed')"
    text result_path "Đường dẫn local data/jobs/<id>/result.json"
    jsonb code_map "Backup mảng CodeMapNode[]"
    jsonb documents "Backup mảng DocItem[]"
    jsonb metadata "Thống kê: model, tokens, tool_calls, overview_mode, languages, frameworks..."
    jsonb error "Chi tiết lỗi { code, message } khi failed / JOB_STALE_TIMEOUT"
    timestamptz created_at "Thời điểm tạo (DEFAULT now())"
    timestamptz updated_at "Thời điểm cập nhật gần nhất"
  }
```

- **Indexes:**
  - `idx_doc_jobs_status` trên cột `status`
  - `idx_doc_jobs_repo_url` trên cột `repo_url`
- **Bảo mật (RLS):** `alter table public.doc_jobs enable row level security;` — không có policy cho role `anon`; chỉ backend Nhóm 2.1 dùng `SUPABASE_SERVICE_ROLE_KEY` được thao tác.

### 2.2. Cấu trúc các Kiểu Dữ liệu JSONB (`src/types/index.ts`)

```ts
export interface CodeMapNode {
  node_id: string;     // VD: "fn_src_api_auth_auth_service_login"
  name: string;        // VD: "AuthService.login"
  file_path: string;   // Đường dẫn tương đối chuẩn '/': "src/api/auth.ts"
  start_line: number;  // Dòng bắt đầu (1-based)
  end_line: number;    // Dòng kết thúc (1-based)
  calls: string[];     // Danh sách node_id mà hàm này gọi tới
}

export interface DocSpecItem {
  key: string;         // VD: "Mục đích & Vai trò", "Luồng gọi hàm & Phụ thuộc chéo"
  value: string;       // Mô tả kỹ thuật chi tiết bám sát mã nguồn
}

export interface DocItem {
  doc_id: string;              // VD: "doc_module_feature_auth"
  title: string;               // Tiêu đề trang tài liệu
  path: string;                // VD: "modules/feature_auth.md" hoặc "overview.md"
  specs?: DocSpecItem[];       // Danh sách đặc tả chi tiết dạng list [<key, value>]
  markdown: string;            // Nội dung Markdown đầy đủ
  mermaid_diagram: string | null; // Mã Mermaid thuần (không bọc ```mermaid)
  source_node_ids: string[];   // Danh sách node_id trong code_map mà tài liệu mô tả
}
```

---

## 3. API Contract (Đặc tả Chi tiết Endpoints)

**Base URL:** `/api/v1/docs`  
**Chuỗi bảo vệ bắt buộc cho mọi endpoint:** `requireApiKey` (`src/api/auth.ts` dùng `crypto.timingSafeEqual`) → `createApiKeyRateLimiter` (`src/api/rateLimit.ts`, mặc định `120 req / 60s`).

### 3.1. `POST /api/v1/docs/analyze`
Khởi tạo một tác vụ phân tích bất đồng bộ (hoặc tái sử dụng job trùng theo Idempotency) cho repository GitHub.

- **Request Headers:**
  - `Content-Type: application/json`
  - `X-API-Key: <secret-key>`
- **Request Body & Validation Rules (`src/api/schemas.ts`):**
  ```json
  {
    "repo_url": "https://github.com/LeMinhSang2k5/TodoAppCloud",
    "branch": "master",
    "commit_sha": "58629bb",
    "changed_files": []
  }
  ```
  - `repo_url` *(required, string)*: Phải khớp chặt `https://github.com/<owner>/<repo>` (chặn `..` ngay trên chuỗi thô trước `new URL()`, không port, không query).
  - `branch` *(optional, default `"main"`)*: Chuỗi 1–200 ký tự, không bắt đầu bằng `-`, không chứa `..`.
  - `commit_sha` *(optional, default `null`)*: Chuỗi hex `^[0-9a-fA-F]{6,40}$` hoặc `null` (chuỗi rỗng `""` tự chuẩn hóa về `null`).
  - `changed_files` *(optional, default `[]`)*: Mảng đường dẫn tương đối dùng dấu `/`, không bắt đầu bằng `/`, không chứa `\` hoặc `..`.
- **Response `202 Accepted` (tạo mới):**
  ```json
  {
    "job_id": "doc_job_1795713668903_16b553",
    "status": "processing"
  }
  ```
- **Response `202 Accepted` (tái sử dụng Idempotency — `KAN-16`):**
  ```json
  {
    "job_id": "doc_job_1795713668903_16b553",
    "status": "processing",
    "deduplicated": true
  }
  ```

### 3.2. `GET /api/v1/docs/jobs/:job_id`
Lấy trạng thái hoặc kết quả hoàn tất của job.

- **Response `200 OK` (đang chờ FIFO hoặc đang chạy):**
  ```json
  {
    "job_id": "doc_job_1795713668903_16b553",
    "status": "processing"
  }
  ```
- **Response `200 OK` (hoàn tất):**
  ```json
  {
    "job_id": "doc_job_1795713668903_16b553",
    "status": "done",
    "commit_sha": "68d80863...",
    "code_map": [
      {
        "node_id": "fn_scraper_main_main",
        "name": "main",
        "file_path": "Scraper/main.py",
        "start_line": 46,
        "end_line": 63,
        "calls": ["fn_scraper_rss_parser_parse_rss_feeds"]
      }
    ],
    "documents": [
      {
        "doc_id": "doc_module_scraper",
        "title": "Tài liệu kỹ thuật Module Scraper",
        "path": "modules/scraper.md",
        "specs": [{ "key": "Mục đích & Vai trò", "value": "..." }],
        "markdown": "## ...",
        "mermaid_diagram": "sequenceDiagram\n...",
        "source_node_ids": ["fn_scraper_main_main"]
      }
    ]
  }
  ```
- **Response `200 OK` (thất bại hoặc quá hạn stale timeout):**
  ```json
  {
    "job_id": "doc_job_1795713668903_16b553",
    "status": "failed",
    "error": {
      "code": "JOB_PROCESSING_FAILED",
      "message": "Chi tiết lỗi xử lý nền"
    }
  }
  ```

### 3.3. Bảng Mã lỗi HTTP Chuẩn
| HTTP Status | Error Code | Khi nào xảy ra |
| :---: | :--- | :--- |
| `400` | `INVALID_INPUT` | JSON sai cú pháp, `repo_url` không phải HTTPS GitHub hoặc chứa `..`, `commit_sha` sai regex, hoặc `changed_files` có `..` (Path Traversal). |
| `401` | `UNAUTHORIZED` | Thiếu hoặc sai Header `X-API-Key`. |
| `404` | `JOB_NOT_FOUND` / `NOT_FOUND` | Không tìm thấy `job_id` hợp lệ hoặc sai endpoint. |
| `429` | `RATE_LIMITED` | Vượt quá hạn mức sliding-window theo `X-API-Key` (`API_RATE_LIMIT_MAX` trong `API_RATE_LIMIT_WINDOW_MS`), kèm Header `Retry-After`. |
| `500` | `INTERNAL_ERROR` | Lỗi không mong đợi (vd mất kết nối Supabase). |

---

## 4. Class Diagram (Các Class & Interface cốt lõi)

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

  class SupabaseJobStore {
    -supabase SupabaseClient
    -fileStorage LocalFileStorage
    +create(job)
    +get(jobId)
    +update(jobId, patch)
    +findReusableJob(query)
    +markStaleProcessingJobsFailed(maxAgeMs)
  }

  class LocalFileStorage {
    -rootDir string
    -jobsBaseDir string
    +saveJobResult(jobId, result) Promise~string~
    +saveJobMetrics(jobId, metrics) Promise~string~
    +readJobResult(resultPath) Promise~LocalJobResult | null~
  }

  class JobQueue {
    <<interface>>
    +enqueue(jobId string, payload AnalyzeRequest) void
  }

  class TreeSitterJobQueue {
    -maxModuleDocs number
    -maxNodesPerDoc number
    -interDocDelayMs number
    -maxConcurrency number
    -pendingQueue Array
    -activeJobs number
    +enqueue(jobId, payload)
    -drainQueue()
    -createJobLLMClient(metrics)
    -processRealJob(jobId, payload, startedAt)
  }

  class MockJobQueue {
    -delayMs number
    -sampleFilePath string
    +enqueue(jobId, payload)
    -resolveMockSamplePath()
    -processMockJob(jobId, payload, startedAt)
  }

  class LanguageAdapter {
    <<interface>>
    +id string
    +extract(rootNode Node) ExtractedAstData
    +resolveImportTarget(ctx ImportResolveContext) string | null
  }

  class TypeScriptAdapter
  class PythonAdapter
  class JavaAdapter
  class CSharpAdapter
  class GenericAdapter

  class LLMClient {
    -provider LLMProviderName
    -activeModel string
    +generate(request LLMGenerateRequest) Promise~LLMGenerateResponse~
    +hasValidApiKey() boolean
    +getProviderInfo()
  }

  class OverviewGenerator {
    <<module>>
    +buildModuleDependencyEdges(moduleDocs, fullCodeMap)
    +generateOverviewDocumentWithSelfCheck(params)
    +buildStaticFallbackOverviewDoc(params)
  }

  class MetricsTracker {
    +recordLLMUsage(usage TokenUsage)
    +recordDocumentCheck(stats)
    +summarize() RunSummaryMetrics
  }

  JobStore <|.. SupabaseJobStore
  SupabaseJobStore --> LocalFileStorage
  JobQueue <|.. TreeSitterJobQueue
  JobQueue <|.. MockJobQueue
  TreeSitterJobQueue --> JobStore
  TreeSitterJobQueue --> LocalFileStorage
  TreeSitterJobQueue --> LLMClient
  TreeSitterJobQueue --> MetricsTracker
  TreeSitterJobQueue --> OverviewGenerator
  OverviewGenerator --> LLMClient
  LanguageAdapter <|.. TypeScriptAdapter
  LanguageAdapter <|.. PythonAdapter
  LanguageAdapter <|.. JavaAdapter
  LanguageAdapter <|.. CSharpAdapter
  LanguageAdapter <|.. GenericAdapter
```

---

## 5. Sequence Diagrams (Chi tiết Gọi Hàm)

### 5.1. Luồng End-to-End `POST /analyze` → `TreeSitterJobQueue` (FIFO + Bottom-Up Overview) → `GET /jobs/:job_id`

```mermaid
sequenceDiagram
  autonumber
  participant Client as "Nhóm 2.2 / Postman"
  participant Gate as "auth.ts + rateLimit.ts"
  participant Ctrl as "controller.ts"
  participant Store as "SupabaseJobStore"
  participant Queue as "TreeSitterJobQueue"
  participant Git as "gitClient.ts"
  participant Parser as "parser/index.ts"
  participant Verifier as "verifier.ts + overviewGenerator.ts"
  participant FS as "LocalFileStorage"

  Client->>Gate: POST /api/v1/docs/analyze (X-API-Key)
  Gate->>Ctrl: Xác thực timingSafeEqual + Sliding Window OK
  Ctrl->>Ctrl: analyzeRequestSchema.safeParse(req.body)
  Ctrl->>Store: findReusableJob(repo_url, branch, commit_sha, changed_files)
  alt Không trùng job -> tạo mới
    Ctrl->>Store: await create({ job_id, status: "processing", ... })
    Ctrl->>Queue: enqueue(job_id, payload) [pendingQueue + setImmediate(drainQueue)]
    Ctrl-->>Client: 202 Accepted { job_id, status: "processing" }
  else Trùng job -> tái sử dụng (Idempotency)
    Ctrl-->>Client: 202 Accepted { job_id, status, deduplicated: true }
  end

  Queue->>Queue: drainQueue() [giới hạn activeJobs < maxConcurrency]
  Queue->>Git: cloneGithubRepository(repo_url, cloneDir, branch, commit_sha) [-c core.symlinks=false]
  Git-->>Queue: { repoDir, branch, commitSha }
  Queue->>Parser: analyzeRepositoryToCodeMap(repoDir, changed_files) [AST + CC + PageRank]
  Parser-->>Queue: { projectInfo, parsedFiles, codeMap, fullCodeMap }
  Queue->>Queue: resolvedCommitSha = cloned.commitSha
  Queue->>Queue: groupFilesForDocumentation() [Feature/Folder + PageRank+CC Score + <=60 nodes + Round-Robin]

  loop Cho từng ModuleGroup trong moduleGroups
    Queue->>Queue: Nghỉ interDocDelayMs (nếu là LLM thật & i > 0)
    Queue->>Verifier: generateDocumentWithSelfCheck({ codeMapOnly: true, scopedNodes, fullRepoCodeMap, repoDir })
    Verifier-->>Queue: { document, attemptsUsed, toolCallsCount, finalVerification }
  end

  Queue->>Queue: mergeMultiPartModuleDocs()
  Queue->>Verifier: generateOverviewDocumentWithSelfCheck({ moduleDocs, fullCodeMap, projectInfo, maxRetries: 3 })
  Verifier-->>Queue: overviewDoc (hoặc static fallback nếu lỗi)
  Queue->>FS: saveJobResult(job_id, resultPayload) -> "data/jobs/<id>/result.json"
  Queue->>FS: saveJobMetrics(job_id, jobMetrics + tech stack) -> "data/jobs/<id>/metrics.json"
  Queue->>Store: update(job_id, { status: "done", commit_sha, result_path, code_map, documents, metadata })
  Queue->>Queue: finally: fs.rm(cloneDir, recursive) + drainQueue()

  Client->>Ctrl: GET /api/v1/docs/jobs/{job_id}
  Ctrl->>Store: get(job_id) -> readJobResult(local) ?? supabaseBackup
  Ctrl-->>Client: 200 OK { job_id, status: "done", commit_sha, code_map, documents }
```

### 5.2. Luồng Chi tiết Bên trong `generateDocumentWithSelfCheck` (AI Harness `v3`)

```mermaid
sequenceDiagram
  autonumber
  participant V as "verifier.ts"
  participant LLM as "llmClient.ts (Gemini / OpenRouter)"
  participant Tools as "toolRegistry.ts"

  V->>V: loadReferenceSourceForNodes(nodesForPrompt, repoDir)
  loop attempt = 0..3 (maxRetries = 3)
    V->>LLM: generate({ systemPrompt v3, userPrompt: code_map, expectJsonSchema: true, toolContext })
    loop Tool Calling Rounds (tối đa maxToolRounds)
      LLM-->>Tools: call doc_ma_nguon_ham(node_id/node_ids) / xem_ham_lien_quan(node_id) / kiem_tra_cu_phap_so_do(code)
      Tools-->>LLM: Trả mã nguồn thật (batch + Path Traversal guard) / callsTo+calledBy / kết quả check Mermaid
    end
    LLM-->>V: JSON rawText (tự retry khi gặp 429/503)

    V->>V: stripJsonWrapper -> AIDocumentOutputSchema.parse()
    V->>V: normalizeVerifiedExternalBackticks(markdown & specs, referenceSourceText)
    V->>V: verifyDocument(candidateDoc, codeMap, fullMap, referenceSourceText)

    alt verification.passed == true
      V-->>V: Return { document, attemptsUsed, finalVerification }
    else verification.passed == false
      V->>V: Gắn verification.feedbackForRetry + bản nháp cũ vào currentUserPrompt
    end
  end
```

---

## 6. Thuật toán Cốt lõi & Pseudo-Code (Core Algorithms)

### 6.1. Thuật toán Dựng Call Graph 5 Tầng (`src/parser/callGraph.ts`)
```text
FUNCTION buildCodeMap(parsedFiles, pathAliases):
  1. Dựng 3 chỉ mục O(1): byFile, bySimpleName, byClassAndMethod (kèm cache kết quả tra cứu)
     - Gán node_id = "fn_" + slug(file_path_no_ext) + "_" + slug(fn.name)
     - Nếu trùng node_id trong usedIds -> thêm hậu tố "_2", "_3"...

  2. FOR mỗi hàm caller trong indexedAll:
       resolvedCalls = Set()
       FOR mỗi rawCall trong caller.fn.raw_calls:
         targetId = resolveSingleCall(caller, rawCall):
           // Tầng 1: Cùng class (`this.foo` hoặc Python `self.foo` đã chuẩn hóa)
           IF rawCall bắt đầu bằng "this." AND caller có class_name:
             Tìm "${class_name}.${method}" trong byFile[caller.filePath]
           // Tầng 2: Cùng file (hàm top-level, constructor sau khi bỏ "new ", hoặc nested fn)
           Tìm normalizedCall hoặc "${caller.name}.${normalizedCall}" trong byFile[caller.filePath]
           // Tầng 3: Chéo file qua LanguageAdapter.resolveImportTarget()
           FOR mỗi imp trong currentFile.imports:
             targetFile = adapter.resolveImportTarget(fromFile, imp.source, allFilePaths, pathAliases)
             Tra theo imp.aliases[root] ?? root (named import) hoặc default/namespace import
           // Tầng 4: Khớp chính xác ClassName.MethodName duy nhất (Java / C#)
           IF byClassAndMethod[normalizedCall].length == 1: RETURN nodeId
           // Tầng 5: Fallback theo tên hàm duy nhất (CÓ CHẶN COMMON_BUILTIN_METHODS)
           methodName = phần sau dấu '.' (hoặc toàn chuỗi)
           IF methodName NOT IN COMMON_BUILTIN_METHODS AND bySimpleName[methodName].length == 1:
             RETURN nodeId
         IF targetId != null AND targetId != caller.nodeId:
           resolvedCalls.add(targetId)
       Xuất CodeMapNode { node_id, name, file_path, start_line, end_line, calls }
```

### 6.2. Thuật toán Gom Feature Nghiệp vụ (`src/parser/featureGrouper.ts` + `graphMetrics.ts`)
```text
FUNCTION groupFilesByBusinessFeature(parsedFiles, codeMap, fallbackFolderKey):
  1. Domain Stemming:
     FOR mỗi file:
       words = splitCamelOrSnake(basename(file))
       Bỏ tiền tố "use" (React Hook), bỏ chuỗi hậu tố vai trò ở cuối
         (Controller, Service, Repository, DAO, Model, DTO, Page, Context, Hook...)
       Bỏ chữ số cuối, chuẩn hóa số ít (singularize) -> stem
       Gom file theo stem vào stemToFiles[stem]

  2. Xác nhận cụm Feature:
     FOR mỗi (stem, files) trong stemToFiles:
       IF files.length >= 2:
         Đánh dấu tất cả files thuộc "Feature: <Title(stem)>"

  3. Lan truyền qua Call Graph & Connected Components (File-to-File):
     Dựng đồ thị vô hướng fileNeighbors từ các cạnh codeMap.calls khác file
     FOR mỗi file chưa thuộc Feature nào:
       Tính tổng trọng số cạnh nối từ file tới các Feature lân cận
       IF tồn tại bestFeature với weight >= 1:
         Gán file vào bestFeature
       ELSE:
         Gom theo Connected Components / fallbackFolderKey(file.file_path)
```

### 6.3. Thuật toán FIFO Concurrency, Chấm điểm PageRank + Cyclomatic Complexity, Cắt Batch & Map-Reduce (`src/api/jobQueue.ts`)
```text
FUNCTION TreeSitterJobQueue.enqueue(jobId, payload):
  pendingQueue.push({ jobId, payload, startedAt: Date.now() })
  setImmediate(() => drainQueue())

FUNCTION TreeSitterJobQueue.drainQueue():
  WHILE activeJobs < maxConcurrency AND pendingQueue.length > 0:
    next = pendingQueue.shift()
    activeJobs += 1
    processRealJob(next).finally(() => {
      activeJobs = max(0, activeJobs - 1)
      drainQueue()
    })

FUNCTION computeModuleImportanceScore(moduleNodes, allCodeMap, pageRankMap, complexityLookup):
  // Không dùng ngưỡng số dòng tĩnh; kết hợp đồ thị PageRank + Cross-Module Calls + AST Cyclomatic Complexity
  externalInCalls = số cạnh từ ngoài module gọi vào moduleNodes
  externalOutCalls = số cạnh từ moduleNodes gọi ra ngoài module
  normalizedPageRankSum = tổng (pageRankMap[node] * totalNodes) của moduleNodes
  extraBranchesSum = tổng (cc - 1) với các hàm có Cyclomatic Complexity >= 2
  branchingFunctions = số hàm có Cyclomatic Complexity >= 2
  RETURN normalizedPageRankSum * 4 + externalInCalls * 3 + externalOutCalls * 1.5 + extraBranchesSum * 2 + branchingFunctions

FUNCTION groupFilesForDocumentation(parsedFiles, codeMap, maxModuleDocs, maxNodesPerDoc = 60):
  IF parsedFiles.length <= 6:
    RETURN mỗi file 1 ModuleGroup (cắt lát nếu 1 file > maxNodesPerDoc)

  1. Tính pageRankMap = computePageRank(codeMap) & complexityLookup = buildComplexityLookup(parsedFiles)
  2. buckets = (DOC_GROUPING_MODE == "folder")
               ? groupByFolder(parsedFiles)
               : groupFilesByBusinessFeature(parsedFiles, codeMap, resolveModuleKey)
  3. Chấm điểm từng bucket qua computeModuleImportanceScore() & cắt batch <= maxNodesPerDoc
     Sắp xếp buckets theo score GIẢM DẦN
  4. Chọn theo vòng Round-Robin (phủ part1 của mọi module trọng yếu trước) tới trần maxModuleDocs

FUNCTION mergeMultiPartModuleDocs(entries):
  Gom các DocItem có cùng group.moduleKey thành 1 DocItem duy nhất (nối Markdown, khử trùng specs & source_node_ids, chọn Mermaid đầy đủ nhất)
```

### 6.4. Thuật toán Verify Chống Bịa & Chuẩn hóa Backtick (`src/ai_harness/verifier.ts`)
```text
FUNCTION verifyDocument(doc, codeMap, fullRepoCodeMap, referenceSourceText?):
  1. validNodeIds = Set(codeMap.map(n => n.node_id))
     invalidSourceNodeIds = doc.source_node_ids.filter(id => !validNodeIds.has(id))

  2. Trích xuất định danh trong inline backtick `...` (ngoài code block ```...```)
     từ cả doc.markdown lẫn doc.specs:
     - Bỏ qua annotation (@...), đường dẫn (/), đuôi file (.ts, .py...), hằng số ALL_CAPS (Role.MEMBER)
     - Bỏ qua root nằm trong IGNORED_COMMON_IDENTIFIERS (document.*, Promise.*, JSON.*, fetch...)
     - Cắt sạch phần tham số từ dấu '(' đầu tiên (kể cả ngoặc lồng nhau)

  3. Kiểm tra hallucinatedSymbols:
     Một symbol được coi là HỢP LỆ nếu thỏa ÍT NHẤT 1 điều kiện:
       (a) Tồn tại trong validSymbolNames (tên hàm, class, file_path trong fullRepoCodeMap)
       (b) Dạng instance.method khớp biến instance chữ thường với tên class trong code_map
       (c) Xuất hiện nguyên văn (word-boundary regex) trong referenceSourceText của module

  4. Trước khi lưu (khi có referenceSourceText):
     normalizeVerifiedExternalBackticks(): chuyển `X` -> **X** nếu X không có trong code_map
     nhưng CÓ THẬT trong mã nguồn (giúp preview offline không báo nhầm).

  5. Kiểm tra Mermaid: mermaidCheck = kiem_tra_cu_phap_so_do(doc.mermaid_diagram)
  6. passed = (invalidSourceNodeIds == 0) AND (hallucinatedSymbols == 0) AND mermaidCheck.valid
```

### 6.5. Thuật toán Tổng hợp Kiến trúc Bottom-Up (`src/ai_harness/overviewGenerator.ts` — nối sống trong `jobQueue.ts`)
```text
FUNCTION buildModuleDependencyEdges(moduleDocs, fullCodeMap):
  1. Ánh xạ từng node_id trong moduleDocs[].source_node_ids -> doc sở hữu (nodeToDoc)
  2. Duyệt toàn bộ cạnh (node -> targetId) trong fullCodeMap:
       fromDoc = nodeToDoc[node.node_id], toDoc = nodeToDoc[targetId]
       IF fromDoc != null AND toDoc != null AND fromDoc.doc_id != toDoc.doc_id:
         Tăng bộ đếm callCount cho cặp (fromDoc.doc_id -> toDoc.doc_id)
  3. Trả về danh sách ModuleDependencyEdge sắp xếp theo callCount giảm dần

FUNCTION generateOverviewDocumentWithSelfCheck(params):
  1. Tính moduleEdges = buildModuleDependencyEdges(moduleDocs, fullCodeMap)
  2. Tóm tắt gọn mỗi module (doc_id, title, path, specs, representative_node_ids) + moduleEdges
  3. Lặp attempt = 0..maxRetries (maxRetries = 3 trong jobQueue.ts):
       - Gọi llm.generate() với prompts/overview_prompt.txt & expectJsonSchema = true
       - Parse qua AIDocumentOutputSchema, lọc source_node_ids hợp lệ, kiểm tra Mermaid
       - Nếu hợp lệ -> trả { document, usedFallback: false, moduleEdges, mermaidValid: true }
  4. Nếu mọi lần thử đều lỗi / hết quota -> trả buildStaticFallbackOverviewDoc(...) với usedFallback: true
```

---

## 7. Bảng Cấu hình Biến Môi trường (`.env`)

| Biến môi trường | Bắt buộc | Mặc định | Tác dụng |
| :--- | :---: | :---: | :--- |
| `PORT` | Không | `3000` | Cổng chạy HTTP Express Server. |
| `API_KEY` | **Có** *(khi chạy server)* | — | Khóa tĩnh so khớp với Header `X-API-Key`. |
| `API_RATE_LIMIT_MAX` | Không | `120` | Số request tối đa cho mỗi `X-API-Key` trong 1 cửa sổ trượt (`0` để tắt). |
| `API_RATE_LIMIT_WINDOW_MS` | Không | `60000` | Độ dài cửa sổ trượt rate-limit tính bằng ms (mặc định 60 giây). |
| `SUPABASE_URL` | **Có** *(khi chạy server)* | — | URL Project Supabase riêng của Nhóm 2.1. |
| `SUPABASE_SERVICE_ROLE_KEY` | **Có** *(khi chạy server)* | — | Service Role Key đọc/ghi bảng `doc_jobs` (bỏ qua RLS). |
| `LLM_PROVIDER` | Không | `mock` | Chọn nhà cung cấp LLM: `gemini` \| `openai` \| `mock`. |
| `LLM_MODEL` | Không | `gemini-2.5-flash` / `gpt-4o-mini` | Tên model ưu tiên (tự fallback/retry nếu bận hoặc gặp `429/503`). |
| `LLM_API_KEY` | Có *(nếu không mock)* | — | API Key của Gemini hoặc OpenAI/OpenRouter. |
| `LLM_BASE_URL` | Không | *(trống)* | Endpoint tùy chỉnh cho `openai` (VD: `https://openrouter.ai/api/v1`); để trống với Gemini. |
| `MAX_CONCURRENT_JOBS` | Không | `2` | Số lượng job tối đa chạy nền song song trong hàng đợi FIFO của `TreeSitterJobQueue`. |
| `MAX_AI_MODULES` | Không | `8` | Số batch LLM tối đa cho 1 job (đặt `30–50` cho repo 100+ file). |
| `MAX_NODES_PER_DOC` | Không | `60` | Số node `code_map` tối đa mỗi lượt gọi LLM. |
| `AI_INTER_DOC_DELAY_MS` | Không | `2500` | Thời gian nghỉ (ms) giữa các lượt LLM để tránh lỗi `429` Free Tier. |
| `DOC_GROUPING_MODE` | Không | `feature` | `feature` (gom theo chức năng nghiệp vụ) \| `folder` (gom theo thư mục). |
