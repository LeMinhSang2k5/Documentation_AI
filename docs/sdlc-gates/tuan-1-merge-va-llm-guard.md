# Phiếu Thiết Kế & Nghiệm Thu Tuần 1: Hợp Nhất 3 Nhánh Treo & Khóa An Toàn LLM Guard

- **Mốc lộ trình:** Tuần 1 (`28/12/2026 – 03/01/2027`) — Đầu việc #1 & Đầu việc #2
- **Nhánh tích hợp:** `feat/sprint1-unify-main` (xuất phát từ `origin/main` commit `dbd4b8a`)
- **Phạm vi:** Hợp nhất 3 nhánh tính năng đang treo vào `main`, chuẩn hóa chốt kiểm tra `validateFinalJobOutput`, khóa cờ `ALLOW_MOCK_FALLBACK=false`, nâng trần xử lý dự án lớn (`MAX_AI_MODULES=40`, `MAX_AI_NODE_BATCHES=60`) và sửa các đường dẫn gãy.

---

## 1. Soát diff & kế hoạch hợp nhất 3 nhánh (Đầu việc #1)

Kiểm toán `git branch -r --no-merged origin/main` xác nhận có đúng 3 nhánh đang treo trước `origin/main`:

| Thứ tự | Nhánh remote | Commit HEAD | Nội dung chính |
|---|---|---|---|
| 1 | `origin/KAN-29` | `28990e2` | Nén HTTP `gzip` (`src/api/compression.ts`), giới hạn `MAX_REPO_FILES`, tái sử dụng batch AST Parser (`src/parser/astReader.ts`, `core.ts`), tự dọn `data/jobs/` (`fileStorage.ts`), timeout tổng `JOB_TIMEOUT_MS` (`jobQueue.ts`), 397 dòng test `p1P2Optimizations.test.ts`. |
| 2 | `origin/ai-harness` | `448e258` | Bổ sung `validateFinalJobOutput(resultPayload)` với `.superRefine(...)` trong `src/ai_harness/schema.ts`, khóa đầu ra `overviewGenerator.ts` theo phạm vi `codeMap`, ngăn ghi `result.json` lỗi khi toàn bộ provider mất kết nối hoặc hết retry, bổ sung `finalJobOutput.test.ts`. |
| 3 | `origin/docs/pdf-report-format` | `bb330c2` | Bộ xuất 5 PDF chuẩn báo cáo trực tiếp tại `docs/01..05_*.pdf`, dọn `docs/new/` & `docs/old/`, nâng cấp `.agents/skills/doc-pdf-exporter/scripts/export-pdf.mjs`. |

### Xử lý giao thoa tại `src/api/jobQueue.ts` & `src/ai_harness/verifier.ts`

- Cả `origin/KAN-29` và `origin/ai-harness` cùng chỉnh sửa `src/api/jobQueue.ts` (giữ trọn vẹn cả `runRealJobWithTimeout` / `JOB_TIMEOUT_MS` lẫn `validateFinalJobOutput(resultPayload)` trước `this.fileStorage.saveJobResult(...)`).
- **Tách rạch ròi 2 tình huống hết 3 lượt retry ở chế độ `module`:**
  1. **Chỉ lỗi cú pháp Mermaid** (`!mermaidCheck.valid`, đồng thời `invalidSourceNodeIds.length === 0`, `hallucinatedSymbols.length === 0`, `promptLeakageFindings.length === 0`):
     - `generateDocumentWithSelfCheck()` trong `src/ai_harness/verifier.ts` giữ lại phần văn bản Markdown, `specs` và `source_node_ids` đã được xác minh, đồng thời gán `mermaid_diagram = null` (vẫn giữ `finalVerification.passed = false` & `mermaidCheck.valid = false` để bộ đo metrics ghi nhận trung thực).
     - `TreeSitterJobQueue.processRealJob()` trong `src/api/jobQueue.ts` tăng `droppedMermaidCount += 1` và tiếp tục hoàn tất job thay vì `throw INVALID_MODULE_OUTPUT` làm hỏng toàn bộ job 100+ file.
  2. **Còn lỗi bịa hàm, `source_node_ids` không tồn tại hoặc rò rỉ system prompt:**
     - `verifier.ts` không trả bản nháp lỗi ra ngoài; `jobQueue.ts` ném `INVALID_MODULE_OUTPUT`, ngăn tuyệt đối việc ghi `result.json` chứa dữ liệu bịa sang Nhóm 2.2.

---

## 2. Khóa an toàn LLM Guard, nâng trần xử lý & sửa đường dẫn (Đầu việc #2)

1. **Khóa cờ `ALLOW_MOCK_FALLBACK` (mặc định `false`):**
   - Bổ sung `isAllowMockFallbackEnabled()` và tùy chọn `allowMockFallback` trong `src/api/jobQueue.ts`, đồng bộ vào `.env.example`.
   - Trong `TreeSitterJobQueue.createJobLLMClient()`: nếu không truyền `llmProvider: "mock"` tường minh và thiếu/sai API key (hoặc `LLM_PROVIDER` trống/`mock`) trong khi `ALLOW_MOCK_FALLBACK=false`, ném ngay lỗi `LLM_API_KEY_NOT_CONFIGURED: Missing or invalid LLM API key while ALLOW_MOCK_FALLBACK=false` → job chuyển `status: "failed"` với mã lỗi `LLM_API_KEY_NOT_CONFIGURED`, không ghi bất kỳ tài liệu mock giả nào.
   - Bổ sung cảnh báo sớm lúc khởi động trong `src/index.ts` (`startServer()`) khi thiếu key mà `ALLOW_MOCK_FALLBACK=false`.
2. **Nâng trần xử lý dự án lớn:**
   - `DEFAULT_MAX_AI_MODULES`: `8 → 40` (`MAX_AI_MODULES=40` trong `.env.example`).
   - `DEFAULT_MAX_AI_NODE_BATCHES`: `40 → 60` (`MAX_AI_NODE_BATCHES=60` trong `.env.example`).
3. **Sửa 2 đường dẫn hỏng:**
   - `MockJobQueue.resolveMockSamplePath()` trong `src/api/jobQueue.ts` ưu tiên fallback sang `experiments/results/week1/sample_for_group_2_2.json` trước khi thử đường dẫn cũ.
   - Script `"benchmark:prompts"` trong `package.json` trỏ đúng về `tsx experiments/week3/benchmarkVersions.ts --mock`.

---

## 3. Ghi chú trả lời câu hỏi vấn đáp Tuần 1

### Câu hỏi Đầu việc #1 (`LocalJobResultSchema.superRefine`)
> *Vì sao `node.calls` được phép chứa `node_id` nằm ngoài `code_map` (khi chạy `changed_files`), nhưng `doc.source_node_ids` thì bắt buộc 100% phải nằm trong `code_map` trả về?*

- Khi Nhóm 2.2 chạy cập nhật cục bộ (`changed_files: ["src/a.ts"]`), `code_map` trả về chỉ chứa các node thuộc `src/a.ts`. Một hàm trong `src/a.ts` hoàn toàn có thể gọi sang một hàm ở `src/b.ts` (không nằm trong `changed_files`), nên `node.calls` hợp lệ khi giữ cạnh trỏ ra `node_id` thuộc phần còn lại của repo để đồ thị liên kết bên Nhóm 2.2 không bị đứt.
- Ngược lại, `doc.source_node_ids` là khóa ngoại gắn tài liệu vừa sinh với tọa độ dòng (`file_path`, `start_line`, `end_line`) trong chính `code_map` của gói kết quả trả về. Nếu `doc.source_node_ids` chứa ID không có trong `code_map`, bộ trích dẫn (`CitationVerifier`) và Code Viewer bên Nhóm 2.2 sẽ gặp tham chiếu mồ côi (orphan reference) hoặc lỗi `409 Conflict` khi upsert DB.

### Câu hỏi Đầu việc #2 (Thứ tự failover trong `llmClient.ts` khi lỗi `429/503` vs `401`)
> *Khi cấu hình cả `LLM_API_KEY` (Gemini), `GROQ_API_KEY` và `OPENROUTER_API_KEY`, thứ tự failover trong `llmClient.ts` hoạt động ra sao khi gặp 429/503 so với 401?*

- `LLMClient` giữ provider chính (Gemini) và danh sách `fallbackProviders` theo đúng thứ tự cấu hình trong `LLM_FALLBACK_PROVIDERS` (chỉ nạp các provider có API key hợp lệ qua `isUsableApiKey`).
- Khi gặp lỗi tạm thời (`429` rate limit / `503` quá tải / timeout): client retry backoff ngắn trên provider/model chính (kèm xoay model dự phòng cùng provider nếu có), sau đó chuyển sang backup provider tiếp theo và đặt cooldown tạm thời (`DEFAULT_FALLBACK_COOLDOWN_MS`) cho provider vừa lỗi để các request kế tiếp không đâm lại ngay vào node đang nghẽn.
- Khi gặp lỗi xác thực/phân quyền (`401` / `403`): client không retry vô ích cùng key sai mà lập tức đánh dấu provider đó cooldown cả phiên (`session` / vô hiệu hóa trong phiên chạy hiện tại) và chuyển ngay sang provider kế tiếp; nếu mọi provider đều lỗi auth/permission thì abort job ngay với thông báo rõ ràng.
