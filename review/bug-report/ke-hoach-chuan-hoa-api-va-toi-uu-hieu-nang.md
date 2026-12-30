# Kế hoạch Tổng thể: Hoàn thiện Đặc tả Nhóm 2.1, Chuẩn hóa API (Zero-Trust) & Tối ưu Hiệu năng / Token

- **Dự án:** Code Documentation Generator (Nhóm 2.1 — tích hợp RAG Nhóm 2.2 & Web Portal)
- **Ngày cập nhật:** 2026-12-28
- **Phạm vi:** Backend `D:\HKDN-FPT\Documentation_AI` (giữ tương thích ngược 100% hợp đồng JSON với Nhóm 2.2, không làm giảm độ chính xác tài liệu).
- **Mốc đã hoàn thành (Baseline — không lặp lại trong danh sách việc cần làm):**
  - Đã hợp nhất xong các nhánh `KAN-29`, `ai-harness`, `docs/pdf-report-format` lên `main` cùng trọn bộ `docs/01..05_*.pdf` và logic chỉ drop Mermaid khi hết retry.
  - Đã hoàn tất Đầu việc `#2` (chặn fallback `mock` khi `ALLOW_MOCK_FALLBACK=false`, nâng trần `MAX_AI_MODULES=40` / `MAX_AI_NODE_BATCHES=60`, sửa `benchmark:prompts`, test `tests/jobQueueLlmGuard.test.ts`).
  - Đã triển khai hoàn chỉnh **Web Portal** (`D:\HKDN_FPT_WebPortal` + Portal API, RBAC, Dark/Light theme, Doc Tree/Call Graph, ZIP/PDF export và Live SSE Logs).

---

## 1. Bối cảnh & 3 Trụ cột cần hoàn thiện

Để vừa đáp ứng đầy đủ các mốc nghiệm thu trong tài liệu Mentor (`nhom-2.1.html`), vừa vận hành ổn định với Nhóm 2.2 và đạt hiệu năng cao trên repo lớn (`100–130+ file`), kế hoạch hợp nhất gồm **3 trụ cột**:

1. **Hoàn thiện 8 đầu việc còn lại theo đặc tả Mentor (`#3` → `#10`):** nâng độ chính xác hậu kiểm (`verifier.ts`, `checkMermaid.ts`), hoàn thiện ngữ cảnh 1-hop khi cập nhật cục bộ (`changed_files`), redeploy & stress-test Azure repo `100–130 file`, Cross-QA E2E 4 commit `C0..C3` với Nhóm 2.2, thực nghiệm A/B Tuần 8 trên 4 repo thật và đóng gói báo cáo PDF + `v1.0.0`.
2. **Độ tin cậy đầu vào từ client (Zero-Trust với `commit_sha`, `branch`, `changed_files`):** xử lý dứt điểm lỗi miss cache do `commit_fallback_to_head`, thống nhất hành vi khi `branch`/`commit_sha`/`changed_files` không hợp lệ và bổ sung `skipped_changed_files`, `force_refresh`, `language`.
3. **Tối ưu tốc độ xuất `result.json` & chi phí token (độc lập với việc đổi model AI):** tăng tốc **2x–5x** ở lần chạy đầu (giúp đạt KPI `< 10 phút` trên repo `100–130 file`) và **5x–20x** ở lần cập nhật commit mới mà vẫn giữ `0%` hallucination và `≥ 98%` Mermaid hợp lệ.

---

## 2. Phần A — Các Đầu việc còn lại theo Đặc tả Mentor (`#3` → `#10`)

### 2.1. Nhóm Code cốt lõi AI Harness & CLI `preview` (Tuần 2: `#3`, `#4`, `#5`)

#### Đầu việc `#3`: Tinh chỉnh bộ lọc backtick trong `src/ai_harness/verifier.ts`
- **Vị trí code:** [src/ai_harness/verifier.ts](../../src/ai_harness/verifier.ts) (`IGNORED_COMMON_IDENTIFIERS`, `extractReferencedCodeSymbols`, `verifyDocument`) & [src/ai_harness/overviewGenerator.ts](../../src/ai_harness/overviewGenerator.ts).
- **Việc cần làm:**
  1. Bổ sung rule loại trừ hợp lệ (khi **không** có ngoặc gọi hàm `()` ở cuối) cho:
     - Biến môi trường / hằng số `ALL_CAPS` đơn lẻ (`/^[A-Z][A-Z0-9_]{2,}$/`, VD: `LLM_API_KEY`, `MAX_AI_MODULES`).
     - HTTP route / CLI pattern (`/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/`) và biểu thức kiểu Generic (`Promise<DocItem[]>`, `Map<string, DocItem>`).
  2. Ở bước kiểm chứng `overview.md` trong `overviewGenerator.ts` (khi `referenceSourceText = undefined`), truyền tập tên file, tên module và các định danh đã vượt qua `verifyDocument` ở tầng `moduleDocs` làm từ vựng tham chiếu hợp lệ để không phạt nhầm các thuộc tính thật (`env.PORT`, `payload.repo_url`, `result.documents`).
  3. **Giữ chặt Recall = 100%** với mọi ký hiệu bịa: hàm có `()` (`fakePaymentProcess()`), mã `fn_...` không tồn tại (`fn_ghost_node`), lời gọi `Class.fakeMethod` không có trong `code_map` lẫn mã nguồn thật.
  4. Tạo bộ test đối chứng 2 chiều **`tests/verifierSymbolPrecision.test.ts`** (tối thiểu 12 test cases: ≥ 6 Positive hợp lệ không báo lỗi + ≥ 6 Negative bịa hàm bắt đủ 100%).
- **KPI nghiệm thu:** Recall bắt hàm bịa = `100%`; False Positive trên env var/route/generic = `0%`; giảm `≥ 30%` lượt retry thừa do phạt nhầm.

#### Đầu việc `#4`: Nâng cấp `autoFixMermaidSyntax()` 0-token & đồng bộ bảng chỉ số CLI `preview`
- **Vị trí code:** [src/ai_harness/tools/checkMermaid.ts](../../src/ai_harness/tools/checkMermaid.ts) (`repairFlowchartLine`, `autoFixMermaidSyntax`), [src/ai_harness/verifier.ts](../../src/ai_harness/verifier.ts) (dòng 421–425), [src/modules/cli/render/sections.ts](../../src/modules/cli/render/sections.ts) (`renderExperiment`).
- **Việc cần làm:**
  1. Mở rộng `repairFlowchartLine()` trong `checkMermaid.ts`:
     - Bọc nháy kép bên trong 4 hình nút kép đang bị bỏ qua: `id([label]) → id(["label"])`, `id[(label)] → id[("label")]`, `id[[label]] → id[["label"]]`, `id{{label}} → id{{"label"}}` khi chứa ký tự đặc biệt `():/,<>&;{}[]`.
     - Chuẩn hóa dòng `subgraph ...` có chứa `()` hoặc `:` nhưng chưa bọc `"..."` sang dạng hợp lệ `subgraph sub_N ["tiêu đề"]`.
     - Tách dòng an toàn khi phát hiện 2 nút/biểu thức dính liền nhau trên cùng 1 dòng ngoài chuỗi nháy kép (VD: `...B["Tính thứ"]C["Trả kết quả"]...` → chèn `\n  ` ở giữa).
     - *(Giữ nguyên nguyên tắc KHÔNG tự đoán sửa mũi tên sai cấu trúc như `->` để bảo toàn khả năng phát hiện lỗi thật.)*
  2. Trong `verifier.ts` (`generateDocumentWithSelfCheck`): đo nhanh `initialMermaidValid` trên bản thô ở `attempt === 0` để giữ trung thực số liệu *Sơ đồ trước sửa*, sau đó **chạy `autoFixMermaidSyntax()` ngay từ lượt 0** trước khi gọi `kiem_tra_cu_phap_so_do_chuan()` nhằm tránh tốn tiền retry các lỗi ngoặc đơn giản.
  3. Cập nhật bảng *Thực nghiệm* trên CLI `preview/index.html` (`src/modules/cli/render/sections.ts`) hiển thị đủ: `doc_granularity`, `mermaid_valid_before_percent → mermaid_valid_percent`, `hallucination_rate_percent`, `fallback_docs_count`, `dropped_mermaid_count`, và `reused_docs_count` (nếu có).
  4. Tạo bộ test **`tests/mermaidAutoFixHardening.test.ts`** kiểm chứng ≥ 6 mẫu Mermaid lỗi thật (nút kép `([...])`/`[(...)]`, Generic `<T>`, 2 nút dính dòng, `subgraph (...)`, node tên `end`) đi qua `await kiem_tra_cu_phap_so_do_chuan(autoFixMermaidSyntax(raw))` đạt `valid: true`.
- **KPI nghiệm thu:** Tỷ lệ sơ đồ Mermaid hợp lệ sau Auto-Fix + Self-check đạt **`≥ 98%`**; `0%` sơ đồ lỗi cú pháp lọt ra kết quả cuối cùng.

#### Đầu việc `#5`: Ngữ cảnh 1-hop xuyên file (`fullCodeMap`) khi `changed_files != []` không lệch `source_node_ids`
- **Vị trí code:** [src/ai_harness/nodeBatchGenerator.ts](../../src/ai_harness/nodeBatchGenerator.ts) (`buildCrossBatchContext`, dòng 639–675) & [src/api/jobQueue.ts](../../src/api/jobQueue.ts) (dòng 1510–1855).
- **Việc cần làm:**
  1. Trong `nodeBatchGenerator.ts` (`buildCrossBatchContext`): bổ sung đọc cả **`rel.calledBy` (callers ở file ngoài)** bên cạnh `rel.callsTo` (callees ở file ngoài) từ `fullRepoCodeMap` (trích chữ ký + tóm tắt từ `summaryCache` nếu có) để hàm thuộc `changed_files` hiểu đủ cả đầu gọi vào lẫn đầu gọi đi.
  2. Trong `jobQueue.ts` (nhánh `node`): khi `payload.changed_files.length > 0`, nếu trong DB đã có job `done` gần nhất của repo đó, nạp sẵn `reusedSummaryCache` của các hàm **ngoài** `changed_files` vào `initialSummaryCache` (không sinh lại file ngoài, chỉ cấp ngữ cảnh giàu thông tin hơn cho `buildCrossBatchContext`).
  3. Xác minh chế độ `module` (`jobQueue.ts:1723`): `toolContext.codeMap` luôn là `fullCodeMap` (gọi tool xuyên file bình thường), còn `codeMap` & `scopedNodes` chỉ giới hạn trong `changed_files` để `verifyDocument()` khóa chặt `source_node_ids`.
  4. Chốt với Nhóm 2.2 hành vi của `overview.md` khi `payload.changed_files.length > 0` (hoặc không sinh đè `overview.md` ở delta job, hoặc nếu giữ thì chỉ gắn `source_node_ids` từ `codeMap` đã lọc để luôn qua `validateFinalJobOutput` 100%).
  5. Tạo bài test tích hợp **`tests/incrementalChangedFilesContext.test.ts`** với repo giả 3 file nối nhau `src/controller.ts → src/service.ts → src/repo.ts`, chạy với `changed_files: ["src/service.ts"]` trên cả 2 chế độ `module` và `node`.
- **KPI nghiệm thu:** `100%` job delta vượt qua `validateFinalJobOutput`; `100%` hàm có gọi chéo nhận ngữ cảnh 1-hop từ `fullCodeMap`; `0` token lãng phí sinh lại file ngoài `changed_files`.

---

### 2.2. Nhóm Vận hành Azure SaaS & Cross-QA với Nhóm 2.2 (Tuần 3: `#6`, `#7`)

#### Đầu việc `#6`: Redeploy bản `main` lên Azure SaaS & Stress-Test Blind-Test repo lớn `100–130 file`
- **Việc cần làm:**
  1. Chốt cấu hình `.env` Production trên Azure VM (`codedoc-21.southeastasia.cloudapp.azure.com`): `NODE_ENV=production`, `ALLOW_MOCK_FALLBACK=false`, `MAX_AI_MODULES=40`, `MAX_AI_NODE_BATCHES=60`, `JOB_TIMEOUT_MS=900000` (hoặc rộng hơn nếu test `node` mode), `MAX_REPO_FILES=500`, đầy đủ khóa chính + backup failover.
  2. Pull bản `main` mới nhất (đã gồm `#3–#5` + tối ưu Phase 1), chạy `docker compose build --no-cache && docker compose up -d`, xác nhận `GET /health` trả `200 OK`.
  3. Chạy Stress-Test thật trên 1 repo mã nguồn mở `100–130 file` (`350–500 hàm`): theo dõi `docker stats` (đỉnh RAM RSS), kiểm tra `progress` tăng `2% → 100%`, kiểm tra `Content-Encoding: gzip` khi GET job JSON, và xuất thử `npm run preview -- generate` sang `./preview-large`.
- **Artifact nộp:**
  - `experiments/results/week8/stress_test_100plus_metrics.json`
  - Phần báo cáo vận hành + thông số RAM/Latency/`gzip` trong `docs/sdlc-gates/tuan-3-blindtest-va-cross-qa-2.2.md`
  - Gói `./preview-large/index.html` render sạch 100% SVG.
- **KPI nghiệm thu:** Hoàn tất repo `100–130 file` trong **`< 10 phút`**, RAM đỉnh **`< 750 MB`**, `0%` lỗi 5xx/OOM, `truncated_nodes_count === 0`, `llm_provider !== "mock"`, nén `gzip` giảm **`≥ 70%`** kích thước.

#### Đầu việc `#7`: Cross-QA End-to-End 4 commit `C0..C3` (`changed_files`) trực tiếp với Nhóm 2.2
- **Việc cần làm:**
  1. Dựng 1 repo GitHub thử nghiệm chung với Nhóm 2.2 gồm 4 mốc commit thật:
     - `C0`: Baseline ~25–30 file (`changed_files: []`).
     - `C1`: Sửa thuật toán bên trong 1 hàm (không thêm/bớt hàm).
     - `C2`: Chèn thêm endpoint/helper mới vào giữa file làm dịch chuyển `start_line`/`end_line` các hàm bên dưới.
     - `C3`: Đổi tên/chữ ký hàm ở `service` + cập nhật lời gọi ở `controller` & xóa 1 hàm cũ (`changed_files` gồm 2 file).
  2. Viết test hợp đồng tự động **`tests/crossGroup22DeltaContract.test.ts`** kiểm chứng đủ 3 ca `C1, C2, C3` (SHA 40 hex khớp đúng commit, tọa độ dòng chính xác, không dính cache nhầm giữa `["a.ts"]` và `["a.ts", "b.ts"]`).
  3. Chạy phiên Cross-QA trực tiếp với Backend Nhóm 2.2 qua 4 commit `C0 → C3` trên server Azure; xác nhận 0 lỗi HTTP 409/500 bên Nhóm 2.2 và Code Viewer nhảy đúng dòng mới ở `C2`/`C3`.
- **Artifact nộp:**
  - `tests/crossGroup22DeltaContract.test.ts`
  - Biên bản đối soát 4 `job_id` thật + request/response mẫu (đã che API key) trong `docs/sdlc-gates/tuan-3-blindtest-va-cross-qa-2.2.md`.
- **KPI nghiệm thu:** `4/4` commit đồng bộ thành công `100%`; độ lệch dòng `start_line`/`end_line` = `0`; lượng token ở `C1..C3` giảm **`≥ 75%`** so với `C0`.

---

### 2.3. Nhóm Thực nghiệm Tuần 8 & Đóng gói Bảo vệ (Tuần 4–5: `#8`, `#9`, `#10`)

#### Đầu việc `#8`: Chốt 4 dự án mã nguồn mở thật (`25 → 46 → 65 → 120+ file`) & trích xuất Ground-Truth AST
- **Việc cần làm:**
  1. Khóa cố định `commit_sha` 40 ký tự cho đủ 4 repo theo thang quy mô:
     - **Repo 1 (Nhỏ · ~22–30 file · ~60–90 hàm):** Backend REST API chuẩn (`routes → controllers → services → models`, có thể dùng chung repo test với Nhóm 2.2).
     - **Repo 2 (Vừa · 46 file · 188 hàm):** `TodoAppCloud` (giữ đúng `commit_sha` trong `BAO_CAO_NGAN.md`).
     - **Repo 3 (Monorepo · ~60–70 file · 99+ hàm):** `next-fast-turbo` (giữ đúng `commit_sha` đã đo).
     - **Repo 4 (Lớn · 100–130 file · ≥ 320 hàm):** 1 dự án TypeScript/Node.js mã nguồn mở thật (có sub-router, middleware, class kế thừa, hàm đệ quy).
  2. Chọn ít nhất **2 cặp commit thật** (`base_commit_sha → target_commit_sha` sửa 3–5 file, đặc biệt trên Repo 2 và Repo 4) để đo Incremental.
  3. Viết `experiments/week8/benchmarkRepos.json` và `experiments/week8/inspectRepoGraphs.ts` quét AST + Tarjan SCC + đồ thị gọi hàm xuất Ground-Truth.
- **Artifact nộp:** `experiments/week8/benchmarkRepos.json`, `experiments/week8/inspectRepoGraphs.ts`, `experiments/results/week8/repos_ast_ground_truth.json`.

#### Đầu việc `#9`: Thực nghiệm A/B LLM thật (`runFullAbBenchmark.ts`) trên 4 dự án & đo Incremental
- **Việc cần làm:**
  1. Viết `experiments/week8/runFullAbBenchmark.ts` (khóa cùng 1 model LLM thật, `temperature = 0`, `ALLOW_MOCK_FALLBACK=false`, hỗ trợ `--repo=repo1..4|all` và checkpoint ra đĩa).
  2. Chạy đối chứng đủ 3 phép đo trên cùng điều kiện:
     - **Phương án A (Baseline `v1` rời rạc):** gửi từng file rời rạc (`system_prompt_v1.txt`), tắt `code_map` xuyên file, tắt 3 tools, tắt Auto-Fix & retry; chỉ đưa đầu ra thô qua `verifyDocument()` + `kiem_tra_cu_phap_so_do_chuan()` để chấm điểm.
     - **Phương án B1 (`module v3` — giữ 3 tools thật + Self-check 3 lượt)** & **Phương án B2 (`node Graph-Lookup` theo sóng tô-pô)**.
     - **Phép đo Incremental (Repo 2 & Repo 4):** so sánh Full Run (`base_commit_sha`) vs Delta (`changed_files` 3–5 file) và `Auto-Incremental 1-hop Reuse` ở chế độ `node`.
  3. Tự động xuất số liệu gốc & bảng tổng hợp CSV.
- **Artifact nộp:** `experiments/week8/runFullAbBenchmark.ts`, `experiments/results/week8/raw_runs.json`, `experiments/results/week8/ab_benchmark_summary.csv`, `experiments/results/week8/incremental_token_savings.csv`.
- **KPI nghiệm thu:** `4/4` repo chạy LLM thật (`0` bản ghi mock); Phương án B đạt `hallucination_final_pct = 0.0%`, `mermaid_final_valid_pct ≥ 98%`; Incremental tiết kiệm **`≥ 70%`** tổng token.

#### Đầu việc `#10`: Báo cáo tổng kết Tuần 8, xuất PDF chuẩn, đóng gói demo offline & Release `v1.0.0`
- **Việc cần làm:**
  1. Viết báo cáo thực nghiệm tổng kết **`docs/reports/week-08-full-experiment-report.md`** khớp 100% số liệu từ `experiments/results/week8/`.
  2. Xuất bản PDF chuẩn qua `npm run docs:pdf` tạo **`docs/06_Week8_Experiment_Report.pdf`** (và rà soát đồng bộ trọn bộ `docs/01..05_*.pdf`).
  3. Đóng gói sẵn 2 bộ trang tĩnh offline `preview/` (gồm 1 repo vừa + 1 repo lớn `100–130 file`) để dự phòng demo khi bảo vệ.
  4. Kiểm tra toàn bộ `npm run verify:prepush`, `npm run build`, cập nhật `README.md`, gắn **`git tag v1.0.0`** và tổ chức diễn tập demo 15 phút + vấn đáp 4 câu hỏi cốt lõi cho cả 5 thành viên.

---

## 3. Phần B — Chuẩn hóa Đầu vào & Hợp đồng API với Nhóm 2.2 (Zero-Trust Input)

Nguyên tắc chung: **Không tin mù quáng dữ liệu client gửi lên** (`commit_sha`, `branch`, `changed_files`), luôn đối chiếu thực tế với GitHub/AST, minh bạch hóa trạng thái trong `metadata` và đảm bảo Cache/Idempotency không bị lọt lưới (phục vụ trực tiếp cho **Đầu việc `#5` và `#7`**).

### 3.1. Bảng hành vi hiện tại & Phương án cần chốt với Nhóm 2.2

| Tham số đầu vào | Hành vi hiện tại trong code | Vấn đề thực tế | Phương án A (Strict — Khuyên dùng cho Production) | Phương án B (Fallback mềm + Vá Cache) |
| :--- | :--- | :--- | :--- | :--- |
| **`commit_sha`** không tồn tại / short SHA cũ | [gitClient.ts:285-327](../../src/utils/gitClient.ts) tự fallback về `HEAD`, gắn `commit_fallback_to_head: true`, ghi đè `commit_sha` thật vào DB | Client tưởng đã phân tích đúng commit cũ; lần gọi sau gửi lại cùng SHA bị **miss cache** ([jobStore.ts:326-340](../../src/storage/jobStore.ts)) | Kiểm tra commit hợp lệ; nếu không fetch được → đánh dấu job `failed` với mã lỗi rõ ràng **`COMMIT_NOT_FOUND`** | Giữ fallback về `HEAD`, lưu thêm `metadata.requested_commit_sha` để `findReusableJob()` khớp cache & tránh chạy lại tốn token |
| **`branch`** không tồn tại | [gitClient.ts:237-281](../../src/utils/gitClient.ts) tự fallback clone nhánh mặc định, ghi `metadata.resolved_branch` | Nếu client gõ sai tên nhánh feature (`feat/sai`), hệ thống vẫn âm thầm chạy nhánh `main` | Chỉ cho phép khớp nhánh thật; không tồn tại → trả lỗi **`BRANCH_NOT_FOUND`** *(có thể cân nhắc du di `main ↔ master` nếu 2.2 cần)* | Giữ fallback nhánh mặc định + ghi rõ `metadata.branch_fallback: true` và `requested_branch` |
| **`changed_files`** không tồn tại / đã xóa / file phi-code (`.md`, `.json`) | [parser/index.ts:146-155](../../src/parser/index.ts) âm thầm lọc bỏ; nếu rỗng hết thì trả `done` với `code_map: []` | An toàn cho webhook nhưng client không biết file nào bị bỏ qua | **Giữ nguyên hành vi lọc an toàn** (không làm fail job webhook), bổ sung **`metadata.skipped_changed_files: string[]`** | Tương tự Phương án A |
| **`overview.md`** khi `changed_files != []` | [jobQueue.ts:1808-1852](../../src/api/jobQueue.ts) vẫn gọi LLM sinh `overview.md` chỉ từ vài file lẻ | Dễ làm lệch kiến trúc tổng quan nếu Nhóm 2.2 ghi đè vào DB | Chốt rõ với 2.2: **bỏ qua `overview.md`** ở delta job (chỉ trả docs thuộc `changed_files`), hoặc chỉ gắn `source_node_ids` thuộc `codeMap` đã lọc | Tương tự Phương án A |
| **Cache / Idempotency** (`DISABLE_JOB_CACHE=false`) | Trùng `(repo_url, commit_sha, changed_files, granularity)` → trả `202` kèm `job_id` cũ & `deduplicated: true` | Một số client muốn ép chạy lại khi đổi prompt/model; cần đảm bảo mảng JSONB `changed_files` khác nhau không bị dính cache nhầm | Giữ mặc định ăn cache; bổ sung cờ tùy chọn **`force_refresh?: boolean`** (mặc định `false`) | Tương tự Phương án A |
| **Ngôn ngữ tài liệu** | Cố định Tiếng Việt (giữ nguyên tên hàm/class tiếng Anh) | Sau này có nhu cầu song ngữ Anh–Việt | Thêm tham số tùy chọn **`language?: "vi" \| "en"`** (mặc định `"vi"`); lưu 1 bản chuẩn cho RAG Nhóm 2.2, còn Web Portal hỗ trợ **dịch on-demand + cache** từng tài liệu | Giữ nguyên Tiếng Việt ở Sprint hiện tại |

### 3.2. Checklist 5 câu hỏi chốt nhanh với Nhóm 2.2
1. Khi `branch` hoặc `commit_sha` không tồn tại trên GitHub: Nhóm 2.2 chọn **Strict (`BRANCH_NOT_FOUND` / `COMMIT_NOT_FOUND`)** hay **Fallback mềm về nhánh mặc định/`HEAD`**?
2. Khi gửi `changed_files != []` (cập nhật Drift): Nhóm 2.2 muốn bỏ qua `overview.md` hay vẫn giữ 1 mục `overview.md` phạm vi cục bộ?
3. Xác nhận quy ước gọi chuẩn: phân tích mới nhất toàn repo dùng `commit_sha: null` + `changed_files: []`; phân tích theo commit webhook gửi đủ 40 ký tự SHA + `changed_files` thực tế; chấp nhận lọc bỏ file đã xóa/phi-code kèm `metadata.skipped_changed_files`.
4. Phía Nhóm 2.2 đã xử lý response `202` có `"deduplicated": true, "status": "done"` chưa, và có cần thêm `force_refresh: true` không?
5. Phía Chatbot RAG giữ nguyên bản Tiếng Việt hay cần thêm tham số `language: "vi" | "en"` ngay?

---

## 4. Phần C — Kế hoạch 5 Bước Tối ưu Tốc độ & Token (Không đổi Model AI)

### Bước 1: Đổi `Promise.all(slice)` sang Sliding Worker Pool (Semaphore) trong từng Wave
- **Vị trí code:** [src/ai_harness/nodeBatchGenerator.ts](../../src/ai_harness/nodeBatchGenerator.ts) (dòng 1462–1477).
- **Vấn đề hiện tại:** Chia các batch cùng Wave thành lát cắt cố định `slice` rồi `await Promise.all(slice)`. Khi 1 batch trong lát cắt dính retry/chậm 50s, các worker còn lại phải ngồi chờ không làm gì.
- **Giải pháp:** Dùng **Worker Pool trượt liên tục** trong nội bộ từng Wave (worker xong việc lập tức bốc batch kế tiếp; chỉ chờ đồng bộ ở ranh giới sang Wave tiếp theo để bảo toàn 100% thứ tự Bottom-Up và `summaryCache`).
- **Ưu điểm:**
  - Code gọn (~30–40 dòng), không đổi prompt/schema/output.
  - Giảm **25–40% thời gian chờ đuôi dài** ngay ở lần chạy đầu tiên (chế độ `node`).
- **Nhược điểm & Cách kiểm soát:**
  - Nếu chạy trên API Free Tier (≤ 10 RPM), song song dễ chạm `429` nhanh hơn → giữ biến `NODE_BATCH_CONCURRENCY` cho phép hạ về `1` khi cần.
  - Log stream xen kẽ giữa các batch → đã có `batch_id` trong mỗi dòng log để lọc dễ dàng.

---

### Bước 2: Tối ưu chế độ `module` — Bơm sẵn mã nguồn + Kiểm Mermaid cục bộ + Worker Pool
- **Vị trí code:** [src/api/jobQueue.ts](../../src/api/jobQueue.ts) (dòng 1696–1735) & [src/ai_harness/verifier.ts](../../src/ai_harness/verifier.ts).
- **Vấn đề hiện tại:**
  - Vòng `for` chạy tuần tự 100% từng module (`concurrency = 1`).
  - Mỗi module bật `codeMapOnly: true` + `enableTools: true` → tốn **3–4 vòng gọi LLM nối tiếp** (`code_map` → `doc_ma_nguon_ham` → `kiem_tra_cu_phap_so_do` → JSON cuối), kéo dài thời gian và nhân đôi input token do gửi lặp lịch sử chat.
- **Giải pháp:**
  - Đóng gói sẵn mã nguồn các hàm của module vào prompt ngay lượt đầu (khi tổng source nằm trong ngân sách an toàn).
  - Kiểm định Mermaid bằng `autoFixMermaidSyntax()` + `kiem_tra_cu_phap_so_do_chuan()` cục bộ trên Node.js thay vì gọi tool qua LLM.
  - Chạy song song các module độc lập bằng Worker Pool (`MODULE_CONCURRENCY = 2..4`).
- **Ưu điểm:**
  - Tăng tốc **3x–5x** và giảm **~40–50% token** ở chế độ `module` ngay từ lần chạy đầu.
  - Ổn định hơn với các model OpenAI-compatible hay gọi sai cú pháp tool.
- **Nhược điểm & Lưu ý BẮT BUỘC cho Benchmark Tuần 8 (`#9`):**
  - Bật pre-pack sẽ làm `tool_calls_count = 0`, trong khi **Tab 5 của `nhom-2.1.html`** định nghĩa Phương án **B1 (`module v3`)** là dùng **3 tools thật (`tool_calls_count > 0`) + Self-check 3 lượt**.
  - **Bắt buộc đặt cờ `MODULE_PREPACK_SOURCE=false` (mặc định tắt khi chạy benchmark `#9` và demo Tool Calling)**, chỉ bật `MODULE_PREPACK_SOURCE=true` khi cần chế độ tốc độ cao trên Production.
  - Module quá lớn vượt ngân sách token → tự tách nhỏ hoặc fallback sang tool-calling.

---

### Bước 3: Thay `sleep` cứng 2.5s bằng Token-Bucket RPM + AIMD Adaptive Concurrency
- **Vị trí code:** [src/api/jobQueue.ts](../../src/api/jobQueue.ts) (dòng 1119) & [src/ai_harness/nodeBatchGenerator.ts](../../src/ai_harness/nodeBatchGenerator.ts) (dòng 1467, 1506).
- **Vấn đề hiện tại:**
  - `AI_INTER_DOC_DELAY_MS = 2500` ép ngủ 2.5 giây sau mỗi lượt bất kể request trước đã chạy 15–30s (100 batch lãng phí > 4 phút).
  - Cơ chế `Adaptive Throttling` hiện tại hạ concurrency về `1` **vĩnh viễn** chỉ sau 1 lỗi `429`, không bao giờ tăng lại.
- **Giải pháp:**
  - Thêm bộ điều tiết nhịp (**Token-Bucket RPM** theo `LLM_TARGET_RPM` + khoảng giãn phóng tối thiểu `minStartGapMs ≈ 300–500ms` chống burst limit).
  - Nâng cấp **AIMD**: gặp `429` thì giảm ngay concurrency (`4 → 2 → 1`) + cooldown ngắn; sau **5 batch liên tiếp thành công** thì tự nâng dần lại (`1 → 2 → 3 → 4`).
- **Ưu điểm:** Giảm **20–40% tổng thời gian**, tận dụng sát trần RPM thật của API key mà vẫn bền bỉ khi gặp 429 cục bộ (giúp đạt KPI `< 10 phút` ở `#6`).
- **Nhược điểm & Cách kiểm soát:** Nếu đặt `LLM_TARGET_RPM` cao hơn gói thật sẽ gây dao động răng cưa → mặc định bảo thủ (`20 RPM`) và cho phép tinh chỉnh qua `.env`.

---

### Bước 4: Gom batch theo Ngân sách 3 chiều (Triple-Cap Token Budget) + Auto-Split
- **Vị trí code:** [src/ai_harness/nodeBatchGenerator.ts](../../src/ai_harness/nodeBatchGenerator.ts) (dòng 176–179, 266–460) & [src/ai_harness/llmClient.ts](../../src/ai_harness/llmClient.ts).
- **Vấn đề hiện tại:** Mọi hàm `>= 5 dòng` vào `core` với số lượng cố định **6 hàm/batch**:
  - Gặp 6 hàm ngắn → prompt chỉ ~900 token nhưng vẫn tốn 1 lượt gọi LLM.
  - Gặp 6 hàm dài 150 dòng → prompt vọt lên ~10.000 token dễ **Lost-in-the-Middle** và tràn output (`Unexpected end of JSON input`).

#### Công thức ước lượng & tính trần token an toàn
1. **Ước lượng token từng hàm (không cần cài thư viện tokenizer nặng):**
   - Input: `input(f) = ceil(asciiChars / 3.2 + nonAsciiChars / 1.5) + 100` *(cộng 100 token overhead metadata + Graph-Lookup)*.
   - Output dự kiến: hàm `core` có Mermaid ≈ `650`, `core` không Mermaid ≈ `350`, `short` ≈ `180` *(nhân thêm `1.5×` nếu là model có Thinking/Reasoning)*.
2. **Tính trần Input & Output theo năng lực model (`ModelBudgetProfile`):**
   - `safeInputBudget = min(0.25 * contextWindow, 0.40 * (TPM / concurrency), 4500) - systemPromptTokens`
   - `safeOutputBudget = min(0.55 * modelMaxOutput, 4000)`
   - Khóa đồng thời **4 điều kiện khi gom batch**: `inputTokens <= safeInputBudget`, `outputTokens <= safeOutputBudget`, `mermaidCount <= maxMermaids (3–4)`, `nodesCount <= hardMaxNodes (8–10 core / 15–18 short)`.
3. **Chống Lost-in-the-Middle & Failover an toàn:**
   - **Bookend Checklist + U-Curve:** In danh sách `node_id` bắt buộc ở đầu & cuối prompt; xếp các hàm phức tạp/có Mermaid ở đầu và cuối batch.
   - **Auto-Split:** Khi gặp `Unexpected end of JSON input`, `finish_reason === "length"`, `413` hoặc `context_length_exceeded` (kể cả khi failover sang backup model yếu hơn) → tự động **chẻ đôi batch** thay vì retry lại nguyên cục to.

- **Ưu điểm:**
  - Tự co giãn 2 chiều: giảm **25–40% số lượt gọi LLM** cho cụm hàm ngắn, đồng thời **giảm lỗi cụt JSON & Lost-in-the-Middle** khi gặp cụm hàm lớn.
- **Nhược điểm & Cách kiểm soát:**
  - Độ phức tạp cao nhất trong 5 bước; cần rà lại các unit test đang assert số lượng batch theo `coreBatchSize = 6`.
  - **Cách làm gọn đề xuất:** Dùng bộ ngưỡng mặc định bảo thủ đọc từ `.env` (`BATCH_MAX_INPUT_TOKENS=3500`, `BATCH_MAX_OUTPUT_TOKENS=3600`, `BATCH_MAX_MERMAIDS=3`, `BATCH_MAX_CORE_NODES=9`) kết hợp `Auto-Split`, thay vì bảo trì bảng hàng chục tên model custom.

---

### Bước 5: Cache cấp độ Từng Hàm bằng AST Hash (`file_header_hash + body_hash`)
- **Vị trí code:** [src/api/jobQueue.ts](../../src/api/jobQueue.ts) (`planIncrementalNodeReuse`, dòng 71–137).
- **Vấn đề hiện tại:** Khi có commit mới, Bước 1 (`directlyDirty`) đánh dấu bẩn ở **mức file** → sửa 1 hàm trong file 30 hàm làm cả 30 hàm bị gọi AI lại và lan 1-hop sang hàng chục hàm cha khác.
- **Giải pháp (nâng cấp Bước 1 ngay trước 1-hop Blast Radius):**
  - Tính `file_header_hash = SHA-256(phần code nằm ngoài mọi thân hàm trong file: imports, const, type, class fields)`.
  - Với mỗi hàm, tính `node_hash = SHA-256(file_header_hash + normalized_function_body)` (chuẩn hóa `\r\n → \n` và trim khoảng trắng đầu/cuối dòng, **giữ nguyên comment**).
  - Lưu bảng rút gọn (12 ký tự hex/node) vào `metadata.node_hashes` của job `done`.
  - Lần chạy commit mới: chỉ hàm nào có `node_hash` thay đổi mới vào Bước 1 (`directlyDirty`), sau đó giữ nguyên **Bước 2 (1-hop Blast Radius)** để cập nhật đúng các hàm cha gọi trực tiếp tới nó.
- **Ưu điểm:**
  - Tăng tốc **5x–20x** và tiết kiệm **80–95% token** cho các lần phân tích cập nhật commit mới / CI-CD (giúp vượt xa KPI `≥ 70–75%` ở `#7` và `#9`).
  - Kẹp `file_header_hash` khắc phục nhược điểm mù `import`/`const`/class field đầu file.
- **Nhược điểm & Cách kiểm soát:**
  - **Không tăng tốc lần chạy đầu tiên (Cold Start)**.
  - Trường hợp biên hiếm: sửa `interface / DTO` ở file khác (`types.ts`) mà không sửa thân hàm ở `service.ts` sẽ không đổi hash của `service.ts` → cho phép dùng `force_refresh: true` khi cần quét sạch.
  - Tăng nhẹ dung lượng `metadata` (~18 KB cho 350 hàm, ~100 KB cho 2.000 hàm).

---

### Bonus: HTTP Streaming nội bộ (`stream: true`) trong `llmClient.ts`
- **Mục tiêu:** Đọc phản hồi LLM theo từng chunk SSE rồi ghép lại thành JSON hoàn chỉnh (không đổi output và bộ kiểm định) để tránh bị proxy trung gian (Cloudflare / Render / ckey) cắt kết nối idle 45–60s → giảm triệt để các pha retry timeout mất oan 60–120 giây.

---

## 5. Phần D — Lộ trình Triển khai Hợp nhất & Tiêu chí Nghiệm thu

### 5.1. Thứ tự ưu tiên theo từng giai đoạn (đồng bộ cả Đặc tả Mentor lẫn Tối ưu)

| Giai đoạn | Hạng mục triển khai | Tác động & Mốc đáp ứng | Mức rủi ro |
| :--- | :--- | :--- | :---: |
| **Phase 0** *(Chốt hợp đồng với Nhóm 2.2)* | Chốt 5 câu hỏi Zero-Trust (`branch`/`commit_sha` Strict vs Fallback, `overview.md` khi delta, `skipped_changed_files`, `force_refresh`, `language`) & thống nhất repo test 4 commit `C0..C3` | Khóa hợp đồng API trước khi viết `#5` và `#7` | Rất thấp |
| **Phase 1** *(Code cốt lõi Tuần 2 — Bắt buộc trước Azure)* | 1. **Đầu việc `#3`:** Tinh chỉnh backtick trong `verifier.ts` + từ vựng `overviewGenerator.ts` + `tests/verifierSymbolPrecision.test.ts`<br>2. **Đầu việc `#4`:** Nâng cấp `autoFixMermaidSyntax()` + chạy từ lượt 0 + cập nhật bảng CLI `preview` + `tests/mermaidAutoFixHardening.test.ts`<br>3. **Đầu việc `#5`:** 1-hop `calledBy + callsTo` & nạp `initialSummaryCache` khi `changed_files != []` + `tests/incrementalChangedFilesContext.test.ts`<br>4. **Zero-Trust API:** Vá miss cache `commit_fallback_to_head` (hoặc Strict), bổ sung `skipped_changed_files`, `force_refresh` | Đạt 100% mốc Chủ nhật Buổi 2 (`#3, #4, #5`); tăng Mermaid `≥ 98%`, giảm retry giả `≥ 30%`, hết miss cache | Thấp |
| **Phase 2** *(Quick-Win Hiệu năng — chạy trước Stress-Test)* | 5. **Tối ưu Bước 1:** Sliding Worker Pool trong Wave<br>6. **Tối ưu Bước 3:** Token-Bucket RPM + AIMD Adaptive Concurrency<br>7. **Tối ưu Bước 2:** Worker Pool + Pre-pack `module` mode *(có cờ `MODULE_PREPACK_SOURCE`, mặc định `false` khi benchmark)* | Tăng tốc **2.5x–4x** ngay lần chạy đầu; đảm bảo vượt KPI `< 10 phút` cho repo `100–130 file` ở `#6` | Thấp |
| **Phase 3** *(Tuần 3 — Azure SaaS & Cross-QA 2.2)* | 8. **Đầu việc `#6`:** Redeploy `main` lên Azure VM + Stress-Test repo `100–130 file` (`docker stats`, `gzip`, `preview-large`) + xuất `stress_test_100plus_metrics.json`<br>9. **Đầu việc `#7`:** `tests/crossGroup22DeltaContract.test.ts` + phiên Cross-QA 4 commit `C0..C3` với Nhóm 2.2 + biên bản `tuan-3-blindtest-va-cross-qa-2.2.md` | Đạt 100% mốc Chủ nhật Buổi 3 (`#6, #7`); xác nhận Production chạy ổn định end-to-end | Trung bình |
| **Phase 4** *(Tối ưu nâng cao — chọn lọc trước Benchmark)* | 10. **Tối ưu Bước 4 (bản gọn):** Triple-Cap Token Budget + Bookend/U-Curve + Auto-Split<br>11. **Tối ưu Bước 5:** AST Function-Body Hash (`file_header_hash + body_hash`)<br>12. **Bonus:** `stream: true` nội bộ trong `llmClient.ts` *(và `language` on-demand trên Web Portal nếu cần)* | Giảm thêm `25–40%` lượt gọi LLM, đẩy Incremental savings lên `80–95%`, chống idle timeout | Trung bình |
| **Phase 5** *(Tuần 4–5 — Benchmark Tuần 8 & Đóng gói `v1.0.0`)* | 13. **Đầu việc `#8`:** `benchmarkRepos.json`, `inspectRepoGraphs.ts`, `repos_ast_ground_truth.json` (4 repo `25 → 120+ file`)<br>14. **Đầu việc `#9`:** `runFullAbBenchmark.ts` (LLM thật, `MODULE_PREPACK_SOURCE=false` cho B1) → `raw_runs.json`, `ab_benchmark_summary.csv`, `incremental_token_savings.csv`<br>15. **Đầu việc `#10`:** `docs/reports/week-08-full-experiment-report.md`, `docs/06_Week8_Experiment_Report.pdf` (`npm run docs:pdf`), 2 gói `preview/` offline, `git tag v1.0.0` & diễn tập bảo vệ | Đạt 100% mốc Buổi 4 & Buổi 5 (`#8, #9, #10`), hoàn tất hồ sơ khóa luận | Thấp |

### 5.2. Tiêu chí nghiệm thu tổng thể (Acceptance Criteria)
1. **Chất lượng AI Harness:** `hallucination_rate_percent === 0%`, `mermaid_valid_percent >= 98%`, `fallback_docs_count === 0`, `truncated_nodes_count === 0`, `0%` bản ghi `mock` trên Production & Benchmark.
2. **Vận hành & Tích hợp:** Repo `100–130 file` trên Azure đạt `status: "done"` trong `< 10 phút`, RAM đỉnh `< 750 MB`, `gzip ≥ 70%`; `4/4` commit `C0..C3` đồng bộ với Nhóm 2.2 đạt `0` lỗi 409/500 và tiết kiệm `≥ 75%` token ở delta.
3. **Thực nghiệm Tuần 8 & Hồ sơ:** Đủ `4/4` repo thật khóa SHA 40 ký tự, có đủ 3 file số liệu gốc + báo cáo `06_Week8_Experiment_Report.pdf` + 2 gói `preview/` offline + `git tag v1.0.0`.
4. **Toàn vẹn kiểm thử & hợp đồng JSON:**
   - `npm run verify:prepush` (typecheck + `test:harness` + `parser-hardening` + toàn bộ Vitest & V8 coverage thresholds, bao gồm 4 bộ test mới ở `#3, #4, #5, #7`) và `npm run build` đạt **PASS 100%**.
   - Schema output `result.json` (`job_id`, `status`, `commit_sha`, `code_map[]`, `documents[]`) giữ nguyên tương thích ngược 100% với Nhóm 2.2.
