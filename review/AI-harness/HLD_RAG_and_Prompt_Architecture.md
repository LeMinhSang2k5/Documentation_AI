# Tài liệu Thiết kế Kiến trúc Tổng thể (HLD) — Cơ chế Graph-RAG & Kiến trúc Prompt Mới

> **Sản phẩm:** Hệ thống Đọc Mã Nguồn và Sinh Tài Liệu Kỹ Thuật Tự Động (`code-doc-generator` — Nhóm 2.1)  
> **Loại tài liệu:** Thiết kế Kiến trúc Cấp cao (HLD) cho Chức năng Structural Graph-RAG (`DOC_GRANULARITY=node`), Bộ Prompt Thế hệ Mới & Đánh giá Thực nghiệm (cập nhật theo báo cáo benchmark PR #26 trên `921b63b`)  
> **Đối tượng áp dụng:** Nhóm phát triển (Nhóm 2.1 & Nhóm 2.2), QA/UAT, Giảng viên hướng dẫn

## Phần 1: Kiến trúc & Quy trình Hoạt động Chức năng Graph-RAG

### 1.1. Bản chất & Định vị Cơ chế RAG trong Ứng dụng

Trong hệ thống **Code Documentation Generator (Nhóm 2.1)**, bài toán RAG được giải quyết bằng kiến trúc **Structural Graph-RAG (Graph-Lookup trên đồ thị gọi hàm Call Graph)** thay vì Vector RAG truyền thống dùng mô hình Embedding. Thiết kế này phục vụ đồng thời hai mục tiêu cốt lõi:

1. **Sinh ngữ cảnh truy xuất chính xác tuyệt đối bên trong AI Harness (`DOC_GRANULARITY=node`):** Khi lập trình viên hoặc Nhóm 2.2 kích hoạt chế độ sinh tài liệu chi tiết 1-1 (`1 node_id = 1 DocItem`), hệ thống không nhồi mã nguồn các hàm phụ thuộc vào prompt mà sắp xếp toàn bộ hàm theo thứ tự từ dưới lên (**Topological Bottom-Up**), viết tài liệu cho **hàm lá / hàm con trước**, kiểm định câu tóm tắt 1–2 câu rồi lưu vào bộ nhớ đệm `summaryCache`, sau đó tra đồ thị `code_map.calls` (**Graph-Lookup**) để bơm đúng tóm tắt của hàm con vào prompt khi viết tài liệu cho **hàm cha**.
2. **Tạo nguồn tri thức nguyên tử cho RAG Q&A & Doc-Drift phía Nhóm 2.2:** Mỗi `DocItem` ánh xạ 1-1 tới đúng 1 `node_id` kèm đường dẫn ảo dạng cây (`functions/<file_path>/<fn_name>.md`), bảng `specs` có cấu trúc và tọa độ dòng chính xác từ Tree-sitter — giúp hệ thống hỏi đáp của Nhóm 2.2 truy xuất đúng từng hàm mà không bị nhiễu ngữ cảnh module.

### 1.2. Đối chiếu Hai Chế độ Vận hành (`module` vs `node`)

| Khía cạnh kiến trúc | Chế độ mặc định (`DOC_GRANULARITY=module`) | Chế độ chi tiết 1-1 (`DOC_GRANULARITY=node`) | Mức độ |
| :--- | :--- | :--- | :---: |
| **Đơn vị tài liệu đầu ra** | 1 `DocItem` gom nhiều hàm cùng Feature hoặc thư mục (`modules/*.md`) | Đúng 1 `node_id` = 1 `DocItem` (`functions/<file>/<fn>.md`) | P0 |
| **Cơ chế lấy ngữ cảnh** | **Agentic Tool Calling:** chỉ gửi `code_map`, AI tự gọi `doc_ma_nguon_ham` theo nhu cầu | **Pre-load + Structural Graph-RAG (1-shot JSON Schema):** nạp sẵn thân mã nguồn lô + bơm `summaryCache` ngoài lô qua `xem_ham_lien_quan` (`NODE_ENABLE_TOOLS=false` mặc định) | P0 |
| **Prompt sử dụng** | `system_prompt_v3.txt` (tối ưu rút gọn token) | `node_batch_prompt.txt` (rút gọn 2.100 ký tự + khóa khuôn `specs` + `summary` + `require_mermaid`) | P0 |
| **Chính sách sơ đồ Mermaid** | Mỗi tài liệu module sinh 1 sơ đồ kiến trúc/tuần tự | **Khóa cứng theo AST (`require_mermaid`):** lô `short` luôn `null`; lô `core` chỉ vẽ khi `calls >= 2 \|\| cc >= 3`; thống kê riêng trên mẫu số `hasDiagram = true` | P1 |
| **Tổng hợp `overview.md`** | Tổng hợp trực tiếp từ `moduleDocs` (nằm **cuối** `documents[]`) | Gom nhanh `buildFeatureRollupDocs` trong RAM theo `nodeFeatureKeys` gốc (nằm **đầu** `documents[]`) | P1 |
| **Kịch bản tối ưu** | Đọc hiểu tổng quan, luồng tính năng đa tệp, cần tốc độ nhanh hơn (`1,4–2,7×`) | Hỏi đáp RAG chính xác từng hàm, phát hiện Doc-Drift mức hàm, độ phủ **100%** với chi phí token **ngang hoặc rẻ hơn `module`** (`−3%` đến `−47%`) | P0 |

### 1.3. Sơ đồ Quy trình Hoạt động Luồng Structural Graph-RAG (`DOC_GRANULARITY=node`)

<svg viewBox="0 0 820 406" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;display:block;margin:8px 0 10px 0;page-break-inside:avoid;break-inside:avoid;font-family:'Segoe UI','Roboto','Arial',sans-serif;">
  <defs>
    <marker id="rag-blue" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="#1d4ed8"/>
    </marker>
    <marker id="rag-green" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="#16a34a"/>
    </marker>
    <marker id="rag-red" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="#dc2626"/>
    </marker>
  </defs>

  <rect x="2" y="2" width="816" height="402" rx="10" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1.2"/>

  <!-- Top Row: Phase 1 -> Phase 2 -> Phase 3 -->
  <rect x="18" y="16" width="234" height="72" rx="7" fill="#1e3a8a"/>
  <text x="135" y="34" text-anchor="middle" font-size="9.2" font-weight="700" fill="#ffffff">1. AST &amp; Call Graph (Tree-sitter)</text>
  <text x="135" y="49" text-anchor="middle" font-size="8" fill="#dbeafe">Trích xuất code_map, CC &amp; PageRank</text>
  <text x="135" y="62" text-anchor="middle" font-size="8" fill="#dbeafe">Ghép tiền tố Express sub-router</text>
  <text x="135" y="75" text-anchor="middle" font-size="7.8" fill="#93c5fd">Lọc changed_files · Giữ fullCodeMap</text>

  <line x1="252" y1="52" x2="274" y2="52" stroke="#1d4ed8" stroke-width="1.6" marker-end="url(#rag-blue)"/>

  <rect x="276" y="16" width="266" height="72" rx="7" fill="#eff6ff" stroke="#2563eb" stroke-width="1.3"/>
  <text x="409" y="34" text-anchor="middle" font-size="9.2" font-weight="700" fill="#1e3a8a">2. Topological Batching (Bottom-Up)</text>
  <text x="409" y="49" text-anchor="middle" font-size="8" fill="#1e293b">sortNodesBottomUp (lá trước · Tarjan phá vòng)</text>
  <text x="409" y="62" text-anchor="middle" font-size="8" fill="#1e293b">Tách core (&lt;=6) / short (&lt;=15) · Gộp lô nhỏ</text>
  <text x="409" y="75" text-anchor="middle" font-size="7.8" fill="#475569">Cắt MAX_AI_NODE_BATCHES · Xếp lô Kahn</text>

  <line x1="542" y1="52" x2="564" y2="52" stroke="#1d4ed8" stroke-width="1.6" marker-end="url(#rag-blue)"/>

  <rect x="566" y="16" width="236" height="72" rx="7" fill="#eff6ff" stroke="#2563eb" stroke-width="1.3"/>
  <text x="684" y="34" text-anchor="middle" font-size="9.2" font-weight="700" fill="#1e3a8a">3. Nạp Mã nguồn &amp; Graph-Lookup</text>
  <text x="684" y="49" text-anchor="middle" font-size="8" fill="#1e293b">doc_nhieu_ma_nguon_ham (&lt;=25, cắt &gt;200d)</text>
  <text x="684" y="62" text-anchor="middle" font-size="8" fill="#1e293b">buildCrossBatchContext (xem_ham_lien_quan)</text>
  <text x="684" y="75" text-anchor="middle" font-size="7.8" fill="#1d4ed8">Bọc &lt;untrusted_source_code&gt; (SEC-01)</text>

  <!-- Loop container for per-batch execution -->
  <rect x="18" y="106" width="784" height="206" rx="8" fill="#ffffff" stroke="#2563eb" stroke-dasharray="5 3" stroke-width="1.2"/>
  <rect x="18" y="106" width="320" height="19" rx="4" fill="#dbeafe"/>
  <text x="28" y="119" font-size="8.3" font-weight="700" fill="#1e3a8a">VÒNG LẶP XỬ LÝ TỪNG LÔ TÔ-PÔ (HÀM LÁ → HÀM CHA)</text>

  <!-- Arrow Phase 3 -> Step 4 -->
  <line x1="684" y1="88" x2="684" y2="134" stroke="#1d4ed8" stroke-width="1.5" marker-end="url(#rag-blue)"/>

  <!-- Step 4: Prompt & LLM -->
  <rect x="536" y="136" width="250" height="76" rx="6" fill="#2563eb"/>
  <text x="661" y="154" text-anchor="middle" font-size="9.2" font-weight="700" fill="#ffffff">4. Gọi LLM (node_batch_prompt.txt)</text>
  <text x="661" y="169" text-anchor="middle" font-size="8" fill="#dbeafe">Gắn require_mermaid từ AST (calls&gt;=2 || cc&gt;=3)</text>
  <text x="661" y="182" text-anchor="middle" font-size="8" fill="#dbeafe">1-shot JSON Schema (NODE_ENABLE_TOOLS=false)</text>
  <text x="661" y="195" text-anchor="middle" font-size="7.8" fill="#bfdbfe">temperature=0 · specs=[{key,value}] · Fallback</text>

  <!-- Fail-Fast branch from Step 4 -->
  <line x1="661" y1="212" x2="661" y2="246" stroke="#dc2626" stroke-width="1.4" marker-end="url(#rag-red)"/>
  <text x="669" y="233" font-size="7.6" font-weight="700" fill="#dc2626">401/403 hoặc 429 &gt; 50%</text>
  <rect x="546" y="248" width="230" height="48" rx="5" fill="#fef2f2" stroke="#fca5a5" stroke-width="1.1"/>
  <text x="661" y="266" text-anchor="middle" font-size="8.5" font-weight="700" fill="#991b1b">Fail-Fast: Dừng Job (AUTH / QUOTA)</text>
  <text x="661" y="281" text-anchor="middle" font-size="7.6" fill="#7f1d1d">Báo LLM_QUOTA_EXCEEDED · Không báo done giả</text>

  <!-- Arrow Step 4 -> Step 5 -->
  <line x1="536" y1="174" x2="508" y2="174" stroke="#1d4ed8" stroke-width="1.5" marker-end="url(#rag-blue)"/>

  <!-- Step 5: Unpack + Verify + Guard -->
  <rect x="260" y="136" width="246" height="76" rx="6" fill="#eff6ff" stroke="#2563eb" stroke-width="1.2"/>
  <text x="383" y="154" text-anchor="middle" font-size="9.2" font-weight="700" fill="#1e3a8a">5. Unpack &amp; Kiểm định từng Node</text>
  <text x="383" y="169" text-anchor="middle" font-size="8" fill="#1e293b">Validate schema từng item · Lọc XSS (giữ code)</text>
  <text x="383" y="182" text-anchor="middle" font-size="8" fill="#1e293b">verifyDocument + Kiểm ảo giác/rò rỉ summary</text>
  <text x="383" y="195" text-anchor="middle" font-size="7.8" fill="#475569">mermaid.parse() (chỉ tính mẫu số hasDiagram)</text>

  <!-- Partial Retry Loop arrow Step 5 -> Step 4 -->
  <path d="M 383 212 L 383 272 L 516 272 L 516 194 L 534 194" fill="none" stroke="#d97706" stroke-width="1.4" stroke-dasharray="4 2" marker-end="url(#rag-blue)"/>
  <rect x="266" y="248" width="242" height="48" rx="5" fill="#fffbeb" stroke="#fcd34d" stroke-width="1.1"/>
  <text x="387" y="266" text-anchor="middle" font-size="8.3" font-weight="700" fill="#92400e">Partial Retry (&lt;=2 lần · chỉ nạp pendingNodes)</text>
  <text x="387" y="281" text-anchor="middle" font-size="7.5" fill="#78350f">Hết lượt: hạ sơ đồ hỏng về null / Static Fallback</text>

  <!-- Arrow Step 5 -> Step 6 (Cache) -->
  <line x1="260" y1="174" x2="234" y2="174" stroke="#16a34a" stroke-width="1.6" marker-end="url(#rag-green)"/>

  <!-- Step 6: summaryCache + Accepted Docs -->
  <rect x="32" y="136" width="200" height="76" rx="6" fill="#ecfdf5" stroke="#16a34a" stroke-width="1.3"/>
  <text x="132" y="154" text-anchor="middle" font-size="9.2" font-weight="700" fill="#166534">6. Lưu Doc &amp; summaryCache</text>
  <text x="132" y="169" text-anchor="middle" font-size="8" fill="#166534">Lưu DocItem đạt vào acceptedEntries</text>
  <text x="132" y="182" text-anchor="middle" font-size="8" fill="#1e293b">Chỉ lưu summary sạch (hoặc tĩnh)</text>
  <text x="132" y="195" text-anchor="middle" font-size="7.8" fill="#15803d">Cấp ngữ cảnh cho lô cha tiếp theo</text>

  <!-- Cache Feedback to Step 3 -->
  <path d="M 32 174 L 10 174 L 10 97 L 642 97 L 642 90" fill="none" stroke="#16a34a" stroke-width="1.3" stroke-dasharray="4 2" marker-end="url(#rag-green)"/>
  <rect x="292" y="89" width="248" height="14" rx="3" fill="#f8fafc"/>
  <text x="416" y="99" text-anchor="middle" font-size="7.6" font-weight="700" fill="#15803d">Bơm summaryCache (Graph-Lookup) cho các lô kế tiếp</text>

  <!-- Step 6 -> Phase 7 (Bottom Row) -->
  <line x1="132" y1="212" x2="132" y2="328" stroke="#1d4ed8" stroke-width="1.6" marker-end="url(#rag-blue)"/>

  <!-- Bottom Row: Phase 7 -> Phase 8 -->
  <rect x="18" y="330" width="384" height="58" rx="7" fill="#eff6ff" stroke="#1e3a8a" stroke-width="1.2"/>
  <text x="210" y="349" text-anchor="middle" font-size="9.2" font-weight="700" fill="#1e3a8a">7. Feature Rollup &amp; Bottom-Up Overview AI</text>
  <text x="210" y="364" text-anchor="middle" font-size="8" fill="#1e293b">buildFeatureRollupDocs gom theo nodeFeatureKeys gốc trong RAM</text>
  <text x="210" y="377" text-anchor="middle" font-size="7.8" fill="#475569">generateOverviewDocumentWithSelfCheck (overview_prompt.txt) → overview.md</text>

  <line x1="402" y1="359" x2="430" y2="359" stroke="#16a34a" stroke-width="1.6" marker-end="url(#rag-green)"/>

  <rect x="432" y="330" width="370" height="58" rx="7" fill="#ecfdf5" stroke="#16a34a" stroke-width="1.3"/>
  <text x="617" y="349" text-anchor="middle" font-size="9.2" font-weight="700" fill="#166534">8. Lưu trữ Kép &amp; Trả Hợp đồng JSON cho Nhóm 2.2</text>
  <text x="617" y="364" text-anchor="middle" font-size="8" fill="#1e293b">documents = [overview.md, ...nodeDocs] · fallback &amp; dropped metrics</text>
  <text x="617" y="377" text-anchor="middle" font-size="7.8" fill="#15803d">result.json + metrics.json · Backup Supabase public.doc_jobs</text>
</svg>

### 1.4. Các Thành phần Kỹ thuật Cốt lõi của Luồng Graph-RAG

1. **Chia lô Tô-pô & Gộp lô thông minh (`planTopologicalNodeBatches` — `nodeBatchGenerator.ts`):**
   - Dùng `sortNodesBottomUp(codeMap)` (`graphMetrics.ts`) kết hợp thuật toán **Tarjan** phát hiện đệ quy / gọi vòng để đưa toàn bộ **hàm lá** lên trước, sau đó mới tới các hàm gọi nó.
   - Tách 2 tầng: **`core`** (`complexity >= 2 || calls > 0 || dòng >= 5`, tối đa 6 hàm/lô) và **`short`** (getter/helper ngắn, tối đa 15 hàm/lô).
   - **Gộp lô siêu nhỏ:** Gom các mảnh `short` dưới 50% sức chứa thành lô `Short Utilities`; trên repo lớn (`> 20` lô), ghép các lô `core` 1–2 hàm **không có cạnh gọi trực tiếp lẫn nhau** thành `Core Modules` (bảo toàn `nodeFeatureKeys` gốc để không làm hỏng `overview.md`). Sắp xếp thứ tự chạy các lô bằng **thuật toán Kahn**.
2. **Graph-Lookup (`buildCrossBatchContext`) & `summaryCache` được kiểm định:**
   - Với mỗi lô đang xử lý, hệ thống dùng `xem_ham_lien_quan` rút toàn bộ hàm **ngoài lô** được gọi tới, lấy câu tóm tắt 1–2 câu từ `summaryCache` (hoặc fallback đọc 3 dòng chữ ký đầu qua `readFunctionSignatureSnippet` nếu gặp gọi vòng).
   - **Chặn lan truyền ảo giác qua `summaryCache`:** Trước khi ghi vào cache, trường `summary` đi qua `findHallucinatedSymbolsInText` (`verifier.ts`) và `detectOutputPromptLeakage`. Nếu hết lượt Partial Retry vẫn bẩn, hệ thống thay bằng tóm tắt tĩnh an toàn (`buildStaticFallbackNodeDoc().summary`) để không làm nhiễm lô cha.
3. **Chính sách Mermaid Tất định & Thống kê Trung thực (`shouldRequireMermaidDiagram` & `MetricsTracker`):**
   - Khóa cứng theo AST: hàm `short` luôn `require_mermaid = false` (`mermaid_diagram: null`); hàm `core` chỉ vẽ khi `calls.length >= 2` hoặc `cyclomatic_complexity >= 3`.
   - `MetricsTracker.recordDocumentCheck` nhận cờ `hasDiagram: requireMermaid`; chỉ các node yêu cầu vẽ sơ đồ mới được cộng vào `diagramsChecked`. Khi sơ đồ hỏng bị hạ về `null` sau 2 lần retry, hệ thống ghi nhận trung thực `validAfterRetry = false` và tăng `dropped_mermaid_count`.
4. **Phòng thủ 2 lớp Prompt Injection & Output Guard (`promptGuard.ts` — SEC-01 / SEC-02):**
   - **Đầu vào:** Trung hòa chỉ thị tiêm lệnh, giả mạo thẻ chat và thoát thẻ đóng giả `</untrusted_source_code>` bằng `[REDACTED_INJECTION_DIRECTIVE]` và `[ESCAPED_UNTRUSTED_TAG]`.
   - **Đầu ra (Stored XSS thông minh):** `sanitizeMarkdownOutput` phân tách inline code span (`` `...` ``) và fenced code block (`` ```...``` ``) — **giữ nguyên dấu `<` `>` bên trong code** (`Promise<User>`, `Array<T>`), đồng thời escape toàn bộ thẻ HTML nguy hiểm bên ngoài code và chặn `javascript:`/`vbscript:` ở mọi vị trí.
5. **1-shot JSON Schema, Cách ly Schema từng Item & Thu hẹp Partial Retry (`llmClient.ts`, `nodeBatchGenerator.ts`):**
   - **Mặc định tắt Tool Calling (`NODE_ENABLE_TOOLS=false`):** Vì mã nguồn lô và Graph-Lookup đã nạp sẵn, chế độ `node` gửi thẳng `responseJsonSchema` ngay lượt đầu (1-shot), loại bỏ hoàn toàn request sửa khuôn thứ 2.
   - **Cách ly lỗi schema từng phần tử & Thu hẹp Partial Retry:** Parse từng item bằng `AINodeDocItemSchema.safeParse`; từ `attempt > 0`, chỉ đọc mã nguồn và Graph-Lookup cho đúng tập `pendingNodes` còn lỗi.
   - **Fail-Fast `401/403` & Cơ chế `429`/Quota:** Dừng ngay job khi lỗi xác thực; ném `LLM_QUOTA_EXCEEDED` nếu tỷ lệ node fallback do `429` vượt `maxQuotaFallbackRatio` (50%); ghi `fallback_docs_count` và `dropped_mermaid_count` vào `metrics.json` & Supabase `metadata`.

---

## Phần 2: Kiến trúc Bộ Prompt Mới (`src/ai_harness/prompts/`) & Luồng Xử lý

### 2.1. Tổng quan Hệ thống 5 Tập tin Prompt

| Tập tin Prompt | Vai trò & Chế độ áp dụng | Thay đổi / Điểm mới nổi bật | Nơi gọi trong mã nguồn |
| :--- | :--- | :--- | :--- |
| **`node_batch_prompt.txt`** | **Tối ưu mới (PR #26)** — Sinh tài liệu 1-1 theo lô hàm (`DOC_GRANULARITY=node`) | Rút gọn còn **2.100 ký tự** (trước `2.397`); **khóa tường minh `specs` là mảng `[{ "key", "value" }]`** (`core` 4 mục / `short` 2 mục); ánh xạ 1-1 đủ 100% `node_id`; bắt buộc `summary` không bịa tên; cờ `require_mermaid`; luật `<untrusted_source_code>` | `src/ai_harness/nodeBatchGenerator.ts` |
| **`system_prompt_v3.txt`** | **Tối ưu lại** — Chế độ mặc định `DOC_GRANULARITY=module` | Gom đọc **1 lượt duy nhất** (`node_ids[]`); bỏ qua hàm 1–3 dòng; **bỏ gọi thừa tool kiểm tra Mermaid**; `specs` đúng 5 cặp cô đọng; luật `<untrusted_source_code>` | `src/api/jobQueue.ts` → `verifier.ts` |
| **`system_prompt_v2.txt`** | Chế độ đầy đủ 3 Tools (đối chứng benchmark `v1 → v2 → v3`) | Bổ sung luật chống Indirect Prompt Injection & thẻ `<untrusted_source_code>` đồng bộ SEC-01 | `experiments/week3/benchmarkVersions.ts` |
| **`overview_prompt.txt`** | Tổng hợp kiến trúc tổng quan toàn dự án (`overview.md`, tầng trên cùng) | Dùng chung cho cả `moduleDocs` (`module`) và `featureRollupDocs` (`node`); ép 5 cặp `specs` kiến trúc + sơ đồ phụ thuộc liên-module | `src/ai_harness/overviewGenerator.ts` |
| **`system_prompt_v1.txt`** | Baseline thuần (gửi mã nguồn trực tiếp, không `code_map`, không Tools) | Giữ nguyên làm chuẩn đối chứng đánh giá tỷ lệ ảo giác và lỗi Mermaid | `experiments/week3/benchmarkVersions.ts` |

### 2.2. Những Cải tiến Trọng tâm ở Thế hệ Prompt Mới

1. **Rút gọn mật độ & Cắt vòng gọi thừa ở `system_prompt_v3.txt` (`module` mode):** Gom toàn bộ hàm chính (`> 4` dòng hoặc có `calls`) vào đúng 1 lượt `doc_ma_nguon_ham({ node_ids })` (cắt hàm >200 dòng / >12.000 ký tự), xuất thẳng JSON để vòng Self-Check chạy `mermaid.parse()` — giảm **40–44% tổng token** trên `module`.
2. **Tinh gọn `node_batch_prompt.txt` kết hợp 1-shot JSON Schema (`node` mode — PR #26):** Rút gọn prompt hệ thống xuống **2.100 ký tự**, chỉ rõ định dạng mảng `specs: [{ "key", "value" }]` và gửi kèm `responseJsonSchema` ngay lượt đầu. Kết quả đo thực tế: tỷ lệ hàm `core` có đủ 4 mục `specs` tăng mạnh (`105/175 → 119/175` trên Todo; `26/83 → 69/83` trên Monorepo) và **0 lượt gọi bị gửi 2 request**.
3. **Chuẩn hóa ranh giới bảo mật `<untrusted_source_code>`:** Thống nhất trên toàn bộ prompt (`v2`, `v3`, `node_batch`, `overview`): mọi mã nguồn, comment, string và tóm tắt liên lô nằm trong thẻ là dữ liệu không tin cậy, không thực thi lệnh giả mạo và không tiết lộ bí mật.

### 2.3. Sơ đồ Luồng Xử lý Song song của Hai Bản Prompt Mới

<svg viewBox="0 0 820 358" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;display:block;margin:8px 0 10px 0;page-break-inside:avoid;break-inside:avoid;font-family:'Segoe UI','Roboto','Arial',sans-serif;">
  <defs>
    <marker id="pr-blue" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="#1d4ed8"/>
    </marker>
    <marker id="pr-green" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="#16a34a"/>
    </marker>
  </defs>

  <rect x="2" y="2" width="816" height="354" rx="10" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1.2"/>

  <!-- Left Entry: jobQueue Router -->
  <rect x="16" y="132" width="138" height="82" rx="7" fill="#1e3a8a"/>
  <text x="85" y="154" text-anchor="middle" font-size="9.2" font-weight="700" fill="#ffffff">TreeSitterJobQueue</text>
  <text x="85" y="169" text-anchor="middle" font-size="7.9" fill="#dbeafe">src/api/jobQueue.ts</text>
  <text x="85" y="185" text-anchor="middle" font-size="7.8" fill="#93c5fd">Rẽ nhánh theo biến</text>
  <text x="85" y="198" text-anchor="middle" font-size="8.2" font-weight="700" fill="#ffffff">DOC_GRANULARITY</text>

  <!-- Branch A: module (Top half) -->
  <path d="M 154 152 L 178 152 L 178 72 L 198 72" fill="none" stroke="#1d4ed8" stroke-width="1.6" marker-end="url(#pr-blue)"/>
  <rect x="198" y="16" width="468" height="122" rx="8" fill="#eff6ff" stroke="#2563eb" stroke-width="1.2"/>
  <text x="210" y="32" font-size="8.6" font-weight="700" fill="#1e3a8a">NHÁNH A: DOC_GRANULARITY=module → system_prompt_v3.txt (Mặc định)</text>

  <rect x="208" y="42" width="142" height="84" rx="5" fill="#ffffff" stroke="#3b82f6" stroke-width="1"/>
  <text x="279" y="58" text-anchor="middle" font-size="8.3" font-weight="700" fill="#0f172a">A1. Prompt code_map</text>
  <text x="279" y="72" text-anchor="middle" font-size="7.5" fill="#475569">Gom Feature &lt;=60 nút</text>
  <text x="279" y="84" text-anchor="middle" font-size="7.5" fill="#475569">Chỉ gửi code_map</text>
  <text x="279" y="96" text-anchor="middle" font-size="7.5" fill="#1d4ed8">AI gọi 1 lượt batch tool</text>
  <text x="279" y="109" text-anchor="middle" font-size="7.4" fill="#475569">Cắt hàm &gt;200 dòng</text>

  <line x1="350" y1="84" x2="366" y2="84" stroke="#1d4ed8" stroke-width="1.3" marker-end="url(#pr-blue)"/>

  <rect x="368" y="42" width="138" height="84" rx="5" fill="#ffffff" stroke="#3b82f6" stroke-width="1"/>
  <text x="437" y="58" text-anchor="middle" font-size="8.3" font-weight="700" fill="#0f172a">A2. JSON &amp; Self-Check</text>
  <text x="437" y="72" text-anchor="middle" font-size="7.5" fill="#475569">AIDocumentOutputSchema</text>
  <text x="437" y="84" text-anchor="middle" font-size="7.5" fill="#475569">5 cặp specs cô đọng</text>
  <text x="437" y="96" text-anchor="middle" font-size="7.5" fill="#1d4ed8">verifyDocument + Leak</text>
  <text x="437" y="109" text-anchor="middle" font-size="7.4" fill="#475569">mermaid.parse() · &lt;=3 lần</text>

  <line x1="506" y1="84" x2="522" y2="84" stroke="#1d4ed8" stroke-width="1.3" marker-end="url(#pr-blue)"/>

  <rect x="524" y="42" width="132" height="84" rx="5" fill="#dbeafe" stroke="#2563eb" stroke-width="1"/>
  <text x="590" y="58" text-anchor="middle" font-size="8.3" font-weight="700" fill="#1e3a8a">A3. Map-Reduce</text>
  <text x="590" y="73" text-anchor="middle" font-size="7.5" fill="#1e293b">Gộp part1..N cùng</text>
  <text x="590" y="85" text-anchor="middle" font-size="7.5" fill="#1e293b">module → moduleDocs</text>
  <text x="590" y="100" text-anchor="middle" font-size="7.4" fill="#166534" font-weight="700">Nhanh hơn 1,4–2,7×</text>
  <text x="590" y="112" text-anchor="middle" font-size="7.3" fill="#475569">Độ phủ ~51% số hàm</text>

  <!-- Branch B: node (Bottom half) -->
  <path d="M 154 192 L 178 192 L 178 242 L 198 242" fill="none" stroke="#1d4ed8" stroke-width="1.6" marker-end="url(#pr-blue)"/>
  <rect x="198" y="152" width="468" height="148" rx="8" fill="#eff6ff" stroke="#1e3a8a" stroke-width="1.3"/>
  <text x="210" y="168" font-size="8.6" font-weight="700" fill="#1e3a8a">NHÁNH B: DOC_GRANULARITY=node → node_batch_prompt.txt (Graph-RAG 1-1)</text>

  <rect x="208" y="178" width="142" height="110" rx="5" fill="#ffffff" stroke="#1e3a8a" stroke-width="1"/>
  <text x="279" y="194" text-anchor="middle" font-size="8.3" font-weight="700" fill="#0f172a">B1. Pre-load + RAG</text>
  <text x="279" y="208" text-anchor="middle" font-size="7.5" fill="#475569">Lô Tô-pô (core 6 / short 15)</text>
  <text x="279" y="220" text-anchor="middle" font-size="7.5" fill="#475569">Nạp sẵn mã nguồn lô</text>
  <text x="279" y="232" text-anchor="middle" font-size="7.5" fill="#1d4ed8">Bơm Graph-Lookup</text>
  <text x="279" y="244" text-anchor="middle" font-size="7.5" fill="#1d4ed8">(summaryCache sạch)</text>
  <text x="279" y="257" text-anchor="middle" font-size="7.4" fill="#475569">1-shot JSON Schema</text>
  <text x="279" y="270" text-anchor="middle" font-size="7.3" fill="#991b1b">Bọc &lt;untrusted_source_code&gt;</text>

  <line x1="350" y1="233" x2="366" y2="233" stroke="#1d4ed8" stroke-width="1.3" marker-end="url(#pr-blue)"/>

  <rect x="368" y="178" width="138" height="110" rx="5" fill="#ffffff" stroke="#1e3a8a" stroke-width="1"/>
  <text x="437" y="194" text-anchor="middle" font-size="8.3" font-weight="700" fill="#0f172a">B2. Batch Unpack</text>
  <text x="437" y="208" text-anchor="middle" font-size="7.5" fill="#475569">Schema từng item độc lập</text>
  <text x="437" y="220" text-anchor="middle" font-size="7.5" fill="#475569">Kiểm định doc + summary</text>
  <text x="437" y="232" text-anchor="middle" font-size="7.5" fill="#1d4ed8">Lọc XSS (giữ code span)</text>
  <text x="437" y="244" text-anchor="middle" font-size="7.5" fill="#475569">Mẫu số Mermaid trung thực</text>
  <text x="437" y="257" text-anchor="middle" font-size="7.4" fill="#92400e">Retry chỉ nạp pendingNodes</text>
  <text x="437" y="270" text-anchor="middle" font-size="7.3" fill="#166534">Lưu summary sạch → Cache</text>

  <line x1="506" y1="233" x2="522" y2="233" stroke="#1d4ed8" stroke-width="1.3" marker-end="url(#pr-blue)"/>

  <rect x="524" y="178" width="132" height="110" rx="5" fill="#dbeafe" stroke="#1e3a8a" stroke-width="1"/>
  <text x="590" y="194" text-anchor="middle" font-size="8.3" font-weight="700" fill="#1e3a8a">B3. Feature Rollup</text>
  <text x="590" y="209" text-anchor="middle" font-size="7.5" fill="#1e293b">1 node_id = 1 DocItem</text>
  <text x="590" y="222" text-anchor="middle" font-size="7.5" fill="#1e293b">buildFeatureRollupDocs</text>
  <text x="590" y="235" text-anchor="middle" font-size="7.5" fill="#1e293b">trong RAM theo Feature</text>
  <text x="590" y="252" text-anchor="middle" font-size="7.4" fill="#166534" font-weight="700">Độ phủ 100% · −63% token</text>
  <text x="590" y="266" text-anchor="middle" font-size="7.3" fill="#475569">0 lượt gọi đúp Gemini</text>

  <!-- Convergence to Overview Prompt -->
  <path d="M 666 84 L 688 84 L 688 156 L 700 156" fill="none" stroke="#16a34a" stroke-width="1.5" marker-end="url(#pr-green)"/>
  <path d="M 666 233 L 688 233 L 688 182 L 700 182" fill="none" stroke="#16a34a" stroke-width="1.5" marker-end="url(#pr-green)"/>

  <rect x="702" y="114" width="104" height="114" rx="7" fill="#ecfdf5" stroke="#16a34a" stroke-width="1.3"/>
  <text x="754" y="134" text-anchor="middle" font-size="8.6" font-weight="700" fill="#166534">Tổng hợp</text>
  <text x="754" y="147" text-anchor="middle" font-size="8.2" font-weight="700" fill="#166534">overview.md</text>
  <text x="754" y="164" text-anchor="middle" font-size="7.4" fill="#1e293b">overview_prompt.txt</text>
  <text x="754" y="178" text-anchor="middle" font-size="7.4" fill="#1e293b">5 cặp specs +</text>
  <text x="754" y="191" text-anchor="middle" font-size="7.4" fill="#1e293b">sơ đồ liên module</text>
  <text x="754" y="206" text-anchor="middle" font-size="7.3" fill="#15803d">Fallback tĩnh khi</text>
  <text x="754" y="218" text-anchor="middle" font-size="7.3" fill="#15803d">lỗi 429 / 503</text>

  <!-- Bottom note strip: Verified real Gemini result on 921b63b -->
  <rect x="16" y="312" width="790" height="34" rx="6" fill="#ecfdf5" stroke="#86efac" stroke-width="1"/>
  <text x="26" y="325" font-size="7.9" font-weight="700" fill="#166534">Kết quả đo thực tế trên Gemini (PR #26 — 921b63b, ngày 10/12/2026):</text>
  <text x="26" y="339" font-size="7.7" fill="#14532d">Tắt Tool Calling mặc định (1-shot JSON Schema) + thu hẹp Partial Retry giúp node giảm 62,4–63,8% tổng token (0 lượt gọi đúp), rẻ ngang/hơn module (−3,1% trên Todo, −47,3% trên Monorepo).</text>
</svg>

---

## Phần 3: Tổng hợp Kết quả Thực nghiệm Gemini (PR #26 — `921b63b`)

Số liệu dưới đây tổng hợp từ đợt đo kiểm soát trên **Gemini thật** trong `experiments/RAG/report/BAO_CAO_DAY_DU.md`, `BAO_CAO_NGAN.md` và `so_lieu.json` (**ngày 10/12/2026**): **8 lượt chạy hợp lệ** qua HTTP API thật (`POST /analyze` → `GET /jobs/:job_id`, `2` repo × `2` chế độ × `2` lượt) trên cùng `gemini-3.5-flash-lite`, `LLM_TEMPERATURE = 0`, `AI_INTER_DOC_DELAY_MS = 8000`, `0` lỗi `429`, `0` tài liệu khung mẫu; đối chiếu trực tiếp qua 3 mốc mã nguồn (`93e1cdd` → `8b15cb6` → `921b63b`).

### 3.1. Tiến hóa Chi phí Token qua 3 Phiên bản Mã nguồn

| Cấu hình đo (TB 2 lượt) | `93e1cdd` (06/12) | `8b15cb6` (09/12) | **`921b63b` (PR #26)** | Biến động `921b63b` vs `8b15cb6` |
| :--- | :---: | :---: | :---: | :---: |
| **TodoAppCloud (`46` tệp, `188` hàm): `module`** | `466.411` | `263.676` | `268.443` | `+1,8%` (giữ ổn định) |
| **TodoAppCloud (`46` tệp, `188` hàm): `node`** | `680.216` | `718.857` | **`260.008`** | **`−63,8%`** |
| **Monorepo `next-fast-turbo` (`99` hàm): `module`** | `281.422` | `169.312` | `207.954` | `+22,8%` *(dao động retry sơ đồ)* |
| **Monorepo `next-fast-turbo` (`99` hàm): `node`** | `316.348` | `291.458` | **`109.569`** | **`−62,4%`** |
| **Chênh lệch `node` so với `module` (Todo / Mono)** | `+46%` / `+12%` | `+173%` / `+72%` | **`−3,1%` / `−47,3%`** | **`node` không còn đắt hơn `module`** |

> **Nguyên nhân `node` giảm ~63% token và nhanh hơn 3–4×:** (1) Số request thành công giảm hơn một nửa (`102 → 49,5` trên Todo; `49,5 → 21,5` trên Monorepo) với **0 lượt gọi đúp** (trước đây lãng phí `30,1–37,8%` token); (2) Mỗi request ngắn hơn ~30% (`5.276 → 3.446` và `4.455 → 3.291` input token/request) nhờ bỏ khai báo tool, rút gọn `node_batch_prompt.txt` (`2.397 → 2.100` ký tự) và thu hẹp Partial Retry. Một lượt `node` trên Todo giờ chỉ tiêu khoảng **1/10 quota miễn phí ngày** (50/500 request, trước là 1/5).

### 3.2. Bảng So sánh Định lượng trên `921b63b`: Độ phủ, Chất lượng & Hiệu năng

| Chỉ số đo lường (TB 2 lượt; ảo giác/sơ đồ: tổng 2 lượt) | Todo: `module` | Todo: `node` | Mono: `module` | Mono: `node` | Ghi chú & So với `8b15cb6` |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **Số tài liệu (gồm overview)** | `13` | `189` | `14` | `100` | `node` tách 1-1 cho mọi hàm |
| **Độ phủ hàm (`source_node_ids`)** | `51,6%` | **100%** | `50,5%` | **100%** | `node` phủ gấp đôi `module` |
| **Độ dài TB mỗi tài liệu (ký tự)** | `2.191` | `606` | `1.559` | `583` | `node` gọn hơn (`690 → 606` trên Todo); `core` đủ 4 `specs` tăng `105 → 119/175` & `26 → 69/83` |
| **Tên bịa ở bản cuối (2 lượt)** | **0/174** | **0/1.096** | **0/105** | **0/471** | **PASS** — 0% ảo giác bản cuối cả 8 lượt |
| **Sơ đồ hợp lệ (nháp → cuối)** | `84,6%` → `24/24` | `81,9%` → `202/202` | `76,9%` → `25/26` | `93,5%` → `44/44` | `node` bỏ **10/256** (`8/210` Todo, `2/46` Mono) sơ đồ lỗi nhãn `()` sau 2 retry |
| **`diagramsChecked` (pipeline báo)** | `13 / 13` | **`105 / 105`** | `13 / 13` | **`23 / 23`** | **PASS** — khớp 100% với số đo lại (trước: `188` & `99`) |
| **Lỗi `&lt; &gt;` trong code span** | `0` | **`0 / 0`** | `0` | **`0 / 0`** | **PASS** — giảm từ `11–16/188` & `19–23/99` về `0` |
| **Token đầu vào / đầu ra** | `247.806` / `20.637` | `170.564` / `89.444` | `188.655` / `19.299` | `70.748` / `38.821` | Input token của `node` thấp hơn `module` **31% – 62%** |
| **Tổng token tiêu thụ** | `268.443` | **`260.008`** (`−3,1%`) | `207.954` | **`109.569`** (`−47,3%`) | Giảm **63,8%** (Todo) và **62,4%** (Mono) so với `8b15cb6` |
| **Request thành công / Gọi đúp** | `36` / – | **`49,5`** / **`0`** | `37,5` / – | **`21,5`** / **`0`** | Trước đây `node` tốn `102` & `49,5` req (`32` & `19,5` gọi đúp) |
| **Thời gian request thành công** | `121s` | **`327s`** (`×2,7`) | `102s` | **`138s`** (`×1,4`) | Nhanh hơn **70–76%** so với `8b15cb6` (`1.089s` & `584s`) |

### 3.3. Hiệu quả của 4 Cơ chế Cốt lõi & Kiểm chứng Hợp đồng (`921b63b`)

| Cơ chế / Hạng mục | Kết quả đo thật & mô phỏng trên `921b63b` | So với `8b15cb6` | Đánh giá |
| :--- | :--- | :--- | :---: |
| **1. Topological Batching** | **239/239 (100%)** hàm con chạy trước hàm cha; `32` lô (Todo) và `18` lô (Monorepo) | Giữ vững **100%** (từ `91,8%` ở `93e1cdd`) | **PASS** |
| **2. Structural Graph-Lookup & `summaryCache`** | **156/156** (Todo) & **40/40** (Mono) có sẵn tóm tắt ngoài lô; ngắn hơn **82,3–82,6%** & **68,8–69,4%** so với mã nguồn; **0** prompt lô cha bị nhiễm tên bịa từ `summary` | Chặn triệt để lan truyền ảo giác `summary` (`2` → **`0`** prompt cha) | **PASS** |
| **3. Partial Retry & Cách ly Schema** | Đo thật: gửi lại cả lô giảm còn **`1/31`** (Todo) & **`1/5`** (Mono — đúng khi cả lô cùng lỗi), prompt retry chỉ còn ~1/3 lượt đầu (`3.357–3.862` vs `10.632` ký tự); mô phỏng: **`0/188`**, tiết kiệm **`23,0%`** prompt (**`51,8%`** tổng), schema lỗi `[6, 6] →` **`[6, 1]`** | Todo retry tăng `9 → 15,5` lần/lượt do tắt tool kiểm tra Mermaid (50/53 lý do là lỗi nhãn `()`) | **PASS** |
| **4. Monorepo Detection, Hợp đồng API & Test Suite** | Phát hiện đúng 100% framework (`FastAPI, Next.js, React, Tailwind CSS`; `Express, Mongoose, React, Vite`); `GET /jobs/:id` khớp `4/4` schema & `result.json`; Typecheck `0` lỗi, Vitest **`66/66`**, AI Harness **`23/23`** | Giữ ổn định 100% hợp đồng với Nhóm 2.2 | **100% PASS** |

---

## Phần 4: Trạng thái Vấn đề Kỹ thuật, Khuyến nghị & Lộ trình Kế tiếp

### 4.1. Bảng Theo dõi Toàn bộ Vấn đề Kỹ thuật (Cập nhật từ Thực nghiệm `921b63b`)

| Mức độ | Vấn đề kỹ thuật | Trạng thái & Bằng chứng trên `921b63b` | Trạng thái |
| :---: | :--- | :--- | :---: |
| P0 | **`node` gọi Gemini hai lần (30–38% token thừa)** | **`0`** lượt gọi bị gửi 2 request (trước: `32` & `19,5`); tổng token `node` giảm **62,4–63,8%** | **Closed (Fixed)** |
| P1 | **Partial Retry gửi lại mã nguồn của cả lô** | Đo thật: giảm từ `100%` (`25/25`) xuống chỉ gửi cả lô khi cả lô cùng lỗi (`2/36`); mô phỏng: **`0/188`** | **Closed (Fixed)** |
| P1 | **Tỷ lệ Mermaid lạm phát & sơ đồ bỏ vẫn tính đạt** | `diagramsChecked` khớp `105/105` & `23/23`; có `dropped_mermaid_count`; mô phỏng sơ đồ luôn hỏng báo trung thực `49,5%` | **Closed (Fixed)** |
| P2 | **1 item sai schema loại cả lô; `&lt; &gt;` trong code span; `summary` chưa kiểm định** | Schema lỗi `[6, 6] → [6, 1]`; `&lt; &gt;` trong code span còn **`0/0`** cả 8 lượt; **`0`** prompt lô cha bị nhiễm tên bịa | **Closed (Fixed)** |
| P0 | **Hết quota (`429`) mới sửa một phần** | `401/403` đã Fail-Fast; `429` mới dừng job khi **`> 50%`** hàm rơi về khung mẫu và `fallback_docs_count` chưa có trong `GET /jobs/:id` → nên hạ ngưỡng (VD `10%`) hoặc trả thêm cờ cảnh báo | Pending |
| P1 | **Mới — Tắt công cụ khiến 10/256 (3,9%) sơ đồ bị bỏ** | AI viết nhãn có `()` không bọc nháy (VD `G[Bắt lỗi catch (err)]`) làm tăng retry (`9 → 15,5`) → nên tự bọc nháy nhãn chứa `()` `{}` `:` bằng code trước `mermaid.parse()` (0 tốn thêm request) | Pending |
| P1 | **Hết retry mà còn tên bịa trong `markdown`** | Mô phỏng cho thấy tài liệu vẫn được nhận thay vì xử lý như `summary` → cần xóa định danh bịa hoặc dùng khung mẫu an toàn | Pending |
| P2 | **Tồn đọng phụ & chỉ số nhỏ** | `hallucinatedAfterRetry` vẫn cộng tên bịa của `summary` đã thay bằng bản tĩnh; cảnh báo vượt trần `40` lô; hậu tố chống trùng `path` hàm Java overload; bỏ `examples/` khi dò framework; rà luật nhãn `[...]` trong `checkMermaid` | Pending |

### 4.2. Khuyến nghị Sử dụng & Thứ tự Triển khai Tiếp theo

| Kịch bản sử dụng thực tế | Chế độ | Ghi chú vận hành & tích hợp (từ `921b63b`) |
| :--- | :---: | :--- |
| Đọc hiểu tổng quan, luồng đa tệp, cần nhanh nhất | **`module`** | Nhanh hơn `1,4–2,7×` (`102–121s` vs `138–327s`), tài liệu mạch lạc theo nghiệp vụ |
| Hỏi đáp RAG từng hàm, Doc-Drift, độ phủ 100% | **`node`** | Ngang/rẻ hơn `module` (`−3%` đến `−47%`), tốn ~1/10 quota ngày cho repo ~190 hàm; tăng `MAX_AI_NODE_BATCHES` nếu repo `> 250` hàm |
| Tích hợp `overview.md` & metadata (Nhóm 2.2) | **Theo `doc_id`** | `doc_overview` đứng **đầu** `documents[]` ở `node` và **cuối** ở `module`; `fallback_docs_count` & `dropped_mermaid_count` nằm trong `metrics.json` và Supabase `metadata` |

**3 hạng mục ưu tiên tiếp theo (sau PR #26):**
1. **Tự bọc nháy nhãn Mermaid bằng code (`P1`):** Xử lý nhãn chứa `()` `{}` `:` trước `mermaid.parse()` để kéo `dropped_mermaid_count` về `0` và giảm retry mà không cần bật lại tool calling.
2. **Siết ngưỡng Fail-Fast `429` (`P0`):** Hạ `maxQuotaFallbackRatio` từ `50%` xuống ~`10%` và cân nhắc phản ánh cảnh báo khung mẫu qua API.
3. **Khóa chặt bản cuối (`P1/P2`):** Lọc/fallback `markdown` còn tên bịa sau hết retry, sửa bộ đếm `hallucinatedAfterRetry`, cảnh báo chạm trần lô và tách `path` hàm nạp chồng.
