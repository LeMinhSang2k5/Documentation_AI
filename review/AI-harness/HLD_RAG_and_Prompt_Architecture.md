# Tài liệu Thiết kế Kiến trúc Tổng thể (HLD) — Cơ chế Graph-RAG & Kiến trúc Prompt Mới

> **Sản phẩm:** Hệ thống Đọc Mã Nguồn và Sinh Tài Liệu Kỹ Thuật Tự Động (`code-doc-generator` — Nhóm 2.1)  
> **Loại tài liệu:** Thiết kế Kiến trúc Cấp cao (HLD) cho Chức năng Structural Graph-RAG (`DOC_GRANULARITY=node`), Bộ Prompt Thế hệ Mới & Đánh giá Thực nghiệm  
> **Đối tượng áp dụng:** Nhóm phát triển (Nhóm 2.1 & Nhóm 2.2), QA/UAT, Giảng viên hướng dẫn

## Phần 1: Kiến trúc & Quy trình Hoạt động Chức năng Graph-RAG

### 1.1. Bản chất & Định vị Cơ chế RAG trong Ứng dụng

Trong hệ thống **Code Documentation Generator (Nhóm 2.1)**, bài toán RAG được giải quyết bằng kiến trúc **Structural Graph-RAG (Graph-Lookup trên đồ thị gọi hàm Call Graph)** thay vì Vector RAG truyền thống dùng mô hình Embedding. Thiết kế này phục vụ đồng thời hai mục tiêu cốt lõi:

1. **Sinh ngữ cảnh truy xuất chính xác tuyệt đối bên trong AI Harness (`DOC_GRANULARITY=node`):** Khi lập trình viên hoặc Nhóm 2.2 kích hoạt chế độ sinh tài liệu chi tiết 1-1 (`1 node_id = 1 DocItem`), hệ thống không nhồi mã nguồn các hàm phụ thuộc vào prompt mà sắp xếp toàn bộ hàm theo thứ tự từ dưới lên (**Topological Bottom-Up**), viết tài liệu cho **hàm lá / hàm con trước**, lưu câu tóm tắt 1–2 câu vào bộ nhớ đệm `summaryCache`, sau đó tra đồ thị `code_map.calls` (**Graph-Lookup**) để bơm đúng tóm tắt của hàm con vào prompt khi viết tài liệu cho **hàm cha**.
2. **Tạo nguồn tri thức nguyên tử cho RAG Q&A & Doc-Drift phía Nhóm 2.2:** Mỗi `DocItem` ánh xạ 1-1 tới đúng 1 `node_id` kèm đường dẫn ảo dạng cây (`functions/<file_path>/<fn_name>.md`), bảng `specs` có cấu trúc và tọa độ dòng chính xác từ Tree-sitter — giúp hệ thống hỏi đáp của Nhóm 2.2 truy xuất đúng từng hàm mà không bị nhiễu ngữ cảnh module.

### 1.2. Đối chiếu Hai Chế độ Vận hành (`module` vs `node`)

| Khía cạnh kiến trúc | Chế độ mặc định (`DOC_GRANULARITY=module`) | Chế độ chi tiết 1-1 (`DOC_GRANULARITY=node`) | Mức độ |
| :--- | :--- | :--- | :---: |
| **Đơn vị tài liệu đầu ra** | 1 `DocItem` gom nhiều hàm cùng Feature hoặc thư mục (`modules/*.md`) | Đúng 1 `node_id` = 1 `DocItem` (`functions/<file>/<fn>.md`) | P0 |
| **Cơ chế lấy ngữ cảnh** | **Agentic Tool Calling:** chỉ gửi `code_map`, AI tự gọi `doc_ma_nguon_ham` theo nhu cầu | **Pre-load + Structural Graph-RAG:** nạp sẵn thân mã nguồn lô + bơm `summaryCache` ngoài lô qua `xem_ham_lien_quan` (kèm Hybrid Tool khi cần) | P0 |
| **Prompt sử dụng** | `system_prompt_v3.txt` (tối ưu rút gọn token) | `node_batch_prompt.txt` (ánh xạ 1-1 + `summary` + cờ `require_mermaid`) | P0 |
| **Chính sách sơ đồ Mermaid** | Mỗi tài liệu module sinh 1 sơ đồ kiến trúc/tuần tự | **Khóa cứng theo AST (`require_mermaid`):** lô `short` luôn `null`; lô `core` chỉ vẽ khi `calls >= 2 \|\| cc >= 3` | P1 |
| **Tổng hợp `overview.md`** | Tổng hợp trực tiếp từ `moduleDocs` (nằm **cuối** `documents[]`) | Gom nhanh `buildFeatureRollupDocs` trong RAM theo `nodeFeatureKeys` gốc (nằm **đầu** `documents[]`) | P1 |
| **Kịch bản tối ưu** | Đọc hiểu tổng quan, luồng tính năng đa tệp, tối ưu chi phí token | Hỏi đáp RAG chính xác từng hàm, phát hiện Doc-Drift mức hàm, cần độ phủ 100% | P0 |

### 1.3. Sơ đồ Quy trình Hoạt động Luồng Structural Graph-RAG (`DOC_GRANULARITY=node`)

<svg viewBox="0 0 820 402" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;display:block;margin:8px 0 10px 0;page-break-inside:avoid;break-inside:avoid;font-family:'Segoe UI','Roboto','Arial',sans-serif;">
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

  <rect x="2" y="2" width="816" height="398" rx="10" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1.2"/>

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
  <rect x="18" y="106" width="784" height="202" rx="8" fill="#ffffff" stroke="#2563eb" stroke-dasharray="5 3" stroke-width="1.2"/>
  <rect x="18" y="106" width="320" height="19" rx="4" fill="#dbeafe"/>
  <text x="28" y="119" font-size="8.3" font-weight="700" fill="#1e3a8a">VÒNG LẶP XỬ LÝ TỪNG LÔ TÔ-PÔ (HÀM LÁ → HÀM CHA)</text>

  <!-- Arrow Phase 3 -> Step 4 -->
  <line x1="684" y1="88" x2="684" y2="134" stroke="#1d4ed8" stroke-width="1.5" marker-end="url(#rag-blue)"/>

  <!-- Step 4: Prompt & LLM -->
  <rect x="536" y="136" width="250" height="74" rx="6" fill="#2563eb"/>
  <text x="661" y="154" text-anchor="middle" font-size="9.2" font-weight="700" fill="#ffffff">4. Gọi LLM (node_batch_prompt.txt)</text>
  <text x="661" y="169" text-anchor="middle" font-size="8" fill="#dbeafe">Gắn require_mermaid từ AST (calls&gt;=2 || cc&gt;=3)</text>
  <text x="661" y="182" text-anchor="middle" font-size="8" fill="#dbeafe">Ép khuôn AI_NODE_BATCH_JSON_SCHEMA</text>
  <text x="661" y="195" text-anchor="middle" font-size="7.8" fill="#bfdbfe">temperature=0 · Hybrid Tools · Diverse Fallback</text>

  <!-- Fail-Fast branch from Step 4 -->
  <line x1="661" y1="210" x2="661" y2="244" stroke="#dc2626" stroke-width="1.4" marker-end="url(#rag-red)"/>
  <text x="669" y="231" font-size="7.8" font-weight="700" fill="#dc2626">401/403 (isFatalLlmAuthError)</text>
  <rect x="556" y="246" width="210" height="46" rx="5" fill="#fef2f2" stroke="#fca5a5" stroke-width="1.1"/>
  <text x="661" y="264" text-anchor="middle" font-size="8.6" font-weight="700" fill="#991b1b">Fail-Fast: Dừng cả Job ngay</text>
  <text x="661" y="279" text-anchor="middle" font-size="7.7" fill="#7f1d1d">Không retry · Tránh tạo khung mẫu giả</text>

  <!-- Arrow Step 4 -> Step 5 -->
  <line x1="536" y1="173" x2="508" y2="173" stroke="#1d4ed8" stroke-width="1.5" marker-end="url(#rag-blue)"/>

  <!-- Step 5: Unpack + Verify + Guard -->
  <rect x="260" y="136" width="246" height="74" rx="6" fill="#eff6ff" stroke="#2563eb" stroke-width="1.2"/>
  <text x="383" y="154" text-anchor="middle" font-size="9.2" font-weight="700" fill="#1e3a8a">5. Unpack &amp; Kiểm định từng Node</text>
  <text x="383" y="169" text-anchor="middle" font-size="8" fill="#1e293b">Kiểm đủ 100% node_id · Lọc XSS (SEC-02)</text>
  <text x="383" y="182" text-anchor="middle" font-size="8" fill="#1e293b">verifyDocument (chống bịa &amp; rò prompt)</text>
  <text x="383" y="195" text-anchor="middle" font-size="7.8" fill="#475569">kiem_tra_cu_phap_so_do_chuan (mermaid.parse)</text>

  <!-- Partial Retry Loop arrow Step 5 -> Step 4 -->
  <path d="M 383 210 L 383 268 L 516 268 L 516 192 L 534 192" fill="none" stroke="#d97706" stroke-width="1.4" stroke-dasharray="4 2" marker-end="url(#rag-blue)"/>
  <rect x="272" y="246" width="234" height="46" rx="5" fill="#fffbeb" stroke="#fcd34d" stroke-width="1.1"/>
  <text x="389" y="264" text-anchor="middle" font-size="8.4" font-weight="700" fill="#92400e">Partial Retry (&lt;= 2 lần cho node lỗi/thiếu)</text>
  <text x="389" y="279" text-anchor="middle" font-size="7.6" fill="#78350f">Hết lượt: hạ sơ đồ hỏng về null / Static Fallback</text>

  <!-- Arrow Step 5 -> Step 6 (Cache) -->
  <line x1="260" y1="173" x2="234" y2="173" stroke="#16a34a" stroke-width="1.6" marker-end="url(#rag-green)"/>

  <!-- Step 6: summaryCache + Accepted Docs -->
  <rect x="32" y="136" width="200" height="74" rx="6" fill="#ecfdf5" stroke="#16a34a" stroke-width="1.3"/>
  <text x="132" y="154" text-anchor="middle" font-size="9.2" font-weight="700" fill="#166534">6. Lưu Doc &amp; summaryCache</text>
  <text x="132" y="169" text-anchor="middle" font-size="8" fill="#166534">Lưu DocItem đạt vào acceptedEntries</text>
  <text x="132" y="182" text-anchor="middle" font-size="8" fill="#1e293b">Sanitize summary → summaryCache</text>
  <text x="132" y="195" text-anchor="middle" font-size="7.8" fill="#15803d">Cấp ngữ cảnh cho lô cha tiếp theo</text>

  <!-- Cache Feedback to Step 3 (routed cleanly via left margin to avoid crossing loop header) -->
  <path d="M 32 173 L 10 173 L 10 97 L 642 97 L 642 90" fill="none" stroke="#16a34a" stroke-width="1.3" stroke-dasharray="4 2" marker-end="url(#rag-green)"/>
  <rect x="292" y="89" width="248" height="14" rx="3" fill="#f8fafc"/>
  <text x="416" y="99" text-anchor="middle" font-size="7.6" font-weight="700" fill="#15803d">Bơm summaryCache (Graph-Lookup) cho các lô kế tiếp</text>

  <!-- Step 6 -> Phase 7 (Bottom Row) -->
  <line x1="132" y1="210" x2="132" y2="324" stroke="#1d4ed8" stroke-width="1.6" marker-end="url(#rag-blue)"/>

  <!-- Bottom Row: Phase 7 -> Phase 8 -->
  <rect x="18" y="326" width="384" height="58" rx="7" fill="#eff6ff" stroke="#1e3a8a" stroke-width="1.2"/>
  <text x="210" y="345" text-anchor="middle" font-size="9.2" font-weight="700" fill="#1e3a8a">7. Feature Rollup &amp; Bottom-Up Overview AI</text>
  <text x="210" y="360" text-anchor="middle" font-size="8" fill="#1e293b">buildFeatureRollupDocs gom theo nodeFeatureKeys gốc trong RAM</text>
  <text x="210" y="373" text-anchor="middle" font-size="7.8" fill="#475569">generateOverviewDocumentWithSelfCheck (overview_prompt.txt) → overview.md</text>

  <line x1="402" y1="355" x2="430" y2="355" stroke="#16a34a" stroke-width="1.6" marker-end="url(#rag-green)"/>

  <rect x="432" y="326" width="370" height="58" rx="7" fill="#ecfdf5" stroke="#16a34a" stroke-width="1.3"/>
  <text x="617" y="345" text-anchor="middle" font-size="9.2" font-weight="700" fill="#166534">8. Lưu trữ Kép &amp; Trả Hợp đồng JSON cho Nhóm 2.2</text>
  <text x="617" y="360" text-anchor="middle" font-size="8" fill="#1e293b">documents = [overview.md, ...nodeDocs] · result.json + metrics.json</text>
  <text x="617" y="373" text-anchor="middle" font-size="7.8" fill="#15803d">Backup Supabase public.doc_jobs · 100% tương thích CLI Preview</text>
</svg>

### 1.4. Các Thành phần Kỹ thuật Cốt lõi của Luồng Graph-RAG

1. **Chia lô Tô-pô & Gộp lô thông minh (`planTopologicalNodeBatches` — `nodeBatchGenerator.ts`):**
   - Dùng `sortNodesBottomUp(codeMap)` (`graphMetrics.ts`) kết hợp thuật toán **Tarjan** phát hiện đệ quy / gọi vòng để đưa toàn bộ **hàm lá** lên trước, sau đó mới tới các hàm gọi nó.
   - Tách 2 tầng: **`core`** (`complexity >= 2 || calls > 0 || dòng >= 5`, tối đa 6 hàm/lô) và **`short`** (getter/helper ngắn, tối đa 15 hàm/lô).
   - **Gộp lô siêu nhỏ:** Gom các mảnh `short` dưới 50% sức chứa thành lô `Short Utilities`; trên repo lớn (`> 20` lô), ghép các lô `core` 1–2 hàm **không có cạnh gọi trực tiếp lẫn nhau** thành `Core Modules` (bảo toàn `nodeFeatureKeys` gốc để không làm hỏng `overview.md`).
   - Sắp xếp thứ tự chạy các lô bằng **thuật toán Kahn** (lô B được lô A gọi thì B chạy trước A).
2. **Graph-Lookup (`buildCrossBatchContext`) & `summaryCache`:**
   - Với mỗi lô đang xử lý, hệ thống dùng `xem_ham_lien_quan` rút toàn bộ hàm **ngoài lô** được gọi tới.
   - Nếu hàm đó đã chạy ở lô trước (nhờ thứ tự Tô-pô), lấy ngay câu tóm tắt 1–2 câu từ `summaryCache`; nếu chưa có (gọi vòng hoặc vượt giới hạn lô), fallback đọc 3 dòng chữ ký đầu tiên qua `readFunctionSignatureSnippet`.
   - Ngữ cảnh rút gọn được bọc trong `<untrusted_source_code file="cross_batch_context">` trước khi bơm vào prompt.
3. **Chính sách Mermaid Tất định (`shouldRequireMermaidDiagram`):**
   - Khóa cứng theo AST để số sơ đồ ổn định tuyệt đối giữa các lần chạy: hàm `short` luôn nhận `require_mermaid: false` (`mermaid_diagram: null`); hàm `core` nhận `require_mermaid: true` khi `calls.length >= 2` hoặc `cyclomatic_complexity >= 3`.
   - Nếu `require_mermaid = false` mà AI tự vẽ thêm → code tự động ép về `null`; ngược lại nếu `true` mà AI bỏ trống → đánh dấu lỗi và kích hoạt **Partial Retry**.
4. **Phòng thủ Prompt Injection & Output Guard (`promptGuard.ts` — SEC-01 / SEC-02):**
   - **Đầu vào:** Trung hòa các chỉ thị tiêm lệnh tiếng Anh/Việt, giả mạo thẻ chat (`<|im_start|>`, `<system>`), và thoát thẻ đóng giả `</untrusted_source_code>` bằng `[REDACTED_INJECTION_DIRECTIVE]` và `[ESCAPED_UNTRUSTED_TAG]`.
   - **Chống Second-order Injection:** Tóm tắt `summary` do AI viết trước khi đưa vào `summaryCache` cũng được lọc qua `sanitizeMarkdownOutput` và `sanitizeUntrustedSourceCode`.
   - **Đầu ra:** `detectOutputPromptLeakage` trong `verifier.ts` chặn rò rỉ system prompt hoặc khóa bí mật thật (Gemini key, OpenAI/OpenRouter key, JWT, `X-API-Key`); `sanitizeDocItemOutput` lọc Stored XSS trên `title`, `markdown` và `specs`.
5. **Độ bền khi gọi LLM (`llmClient.ts` & `nodeBatchGenerator.ts`):**
   - `LLM_TEMPERATURE` mặc định là `0` (thay vì ghi cứng `0.2`) giúp đầu ra ổn định giữa các lần chạy.
   - **Fail-Fast lỗi `401/403` (`isFatalLlmAuthError`):** Dừng ngay toàn bộ job khi sai khóa/khóa quyền thay vì retry vô ích và sinh hàng trăm tài liệu khung mẫu.
   - **Diverse Gemini Fallback (`selectDiverseGeminiFallbackModels`):** Chọn tối đa 4 model dự phòng phân bổ đa dạng (`flash-lite`, `flash`, `pro`) và đưa model trả `404` vào danh sách bỏ qua suốt phiên.

---

## Phần 2: Kiến trúc Bộ Prompt Mới (`src/ai_harness/prompts/`) & Luồng Xử lý

### 2.1. Tổng quan Hệ thống 5 Tập tin Prompt

Thư mục `src/ai_harness/prompts/` hiện quản lý có phiên bản **5 prompt chuyên biệt**, phục vụ từ thí nghiệm đối chứng Baseline đến vận hành sản phẩm ở cả hai chế độ `module` và `node`:

| Tập tin Prompt | Vai trò & Chế độ áp dụng | Thay đổi / Điểm mới nổi bật | Nơi gọi trong mã nguồn |
| :--- | :--- | :--- | :--- |
| **`node_batch_prompt.txt`** | **Mới hoàn toàn** — Sinh tài liệu 1-1 theo lô hàm (`DOC_GRANULARITY=node`) | Ánh xạ 1-1 đủ 100% `node_id`; bắt buộc trường `summary` nuôi Graph-Lookup; phân tầng `core` (4 cặp `specs`) / `short` (2 cặp); ép tuân thủ cờ `require_mermaid`; luật `<untrusted_source_code>` | `src/ai_harness/nodeBatchGenerator.ts` |
| **`system_prompt_v3.txt`** | **Tối ưu lại (Mới)** — Chế độ mặc định `DOC_GRANULARITY=module` | Rút gọn mạnh độ dài chỉ thị; gom đọc **1 lượt duy nhất** (`node_ids[]`); bỏ qua hàm 1–3 dòng; **bỏ gọi thừa tool kiểm tra Mermaid** (để Self-Check chạy `mermaid.parse()`); `specs` đúng 5 cặp cô đọng; thêm luật `<untrusted_source_code>` | `src/api/jobQueue.ts` → `verifier.ts` |
| **`system_prompt_v2.txt`** | Chế độ đầy đủ 3 Tools (dùng đối chứng benchmark `v1 → v2 → v3`) | Bổ sung luật chống Indirect Prompt Injection & thẻ `<untrusted_source_code>` đồng bộ SEC-01 | `experiments/week3/benchmarkVersions.ts` |
| **`overview_prompt.txt`** | Tổng hợp kiến trúc tổng quan toàn dự án (`overview.md`, tầng trên cùng) | Dùng chung cho cả `moduleDocs` (chế độ `module`) và `featureRollupDocs` (chế độ `node`); ép 5 cặp `specs` kiến trúc + sơ đồ phụ thuộc liên-module | `src/ai_harness/overviewGenerator.ts` |
| **`system_prompt_v1.txt`** | Baseline thuần (gửi mã nguồn trực tiếp, không `code_map`, không Tools) | Giữ nguyên làm chuẩn đối chứng đánh giá tỷ lệ ảo giác và lỗi Mermaid | `experiments/week3/benchmarkVersions.ts` |

### 2.2. Những Cải tiến Trọng tâm ở Thế hệ Prompt Mới

1. **Rút gọn mật độ & Cắt vòng gọi thừa ở `system_prompt_v3.txt` (`module` mode):**
   - Trước đây AI phải gọi nhiều lượt `doc_ma_nguon_ham` lẻ rồi gọi thêm `kiem_tra_cu_phap_so_do`, tốn nhiều input token lặp lại lịch sử hội thoại.
   - Bản mới ép AI **gom toàn bộ hàm chính (`> 4` dòng hoặc có `calls`) vào đúng 1 lượt `doc_ma_nguon_ham({ node_ids })`** (kết hợp `truncateLongFunctionSnippet` cắt bớt hàm >200 dòng hoặc >12.000 ký tự), sau đó **xuất thẳng JSON** để vòng Self-Check tự chạy `mermaid.parse()`. Kết quả đo thực tế giảm **40–44% tổng token** trên chế độ `module`.
2. **Thiết kế Prompt theo lô đa nút `node_batch_prompt.txt` (`node` mode):**
   - Thay vì gọi 1 request/hàm (gây nổ chi phí và chạm rate-limit `429`), prompt mới nhận **1 lô gồm 6–15 `node_id`** kèm thân mã nguồn thật và ngữ cảnh `NGỮ CẢNH HÀM LIÊN QUAN NGOÀI LÔ (GRAPH-LOOKUP)`, trả về 1 JSON duy nhất chứa mảng `items[]` có cấu trúc: `{ node_id, title, summary, specs, markdown, mermaid_diagram }`.
   - Ràng buộc cứng **2 lớp phân loại**: chi tiết theo tier (`core`/`short`) và vẽ sơ đồ theo cờ AST `require_mermaid` (`true`/`false`), giúp kiểm soát đồng thời độ dài tài liệu lẫn tính nhất quán của sơ đồ.
3. **Chuẩn hóa ranh giới bảo mật `<untrusted_source_code>` trên toàn bộ Prompt:**
   - Cả `system_prompt_v2.txt`, `system_prompt_v3.txt` và `node_batch_prompt.txt` đều thống nhất quy tắc cách ly dữ liệu: mọi mã nguồn, comment, string và tóm tắt liên lô nằm trong thẻ `<untrusted_source_code>` là **dữ liệu không tin cậy**, tuyệt đối không thực thi chỉ thị giả mạo và không tiết lộ system prompt hay bí mật.

### 2.3. Sơ đồ Luồng Xử lý Song song của Hai Bản Prompt Mới

<svg viewBox="0 0 820 356" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;display:block;margin:8px 0 10px 0;page-break-inside:avoid;break-inside:avoid;font-family:'Segoe UI','Roboto','Arial',sans-serif;">
  <defs>
    <marker id="pr-blue" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="#1d4ed8"/>
    </marker>
    <marker id="pr-green" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="#16a34a"/>
    </marker>
  </defs>

  <rect x="2" y="2" width="816" height="352" rx="10" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1.2"/>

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
  <text x="590" y="100" text-anchor="middle" font-size="7.4" fill="#166534" font-weight="700">Giảm 40–44% token</text>
  <text x="590" y="112" text-anchor="middle" font-size="7.3" fill="#475569">so với v3 cũ</text>

  <!-- Branch B: node (Bottom half) -->
  <path d="M 154 192 L 178 192 L 178 242 L 198 242" fill="none" stroke="#1d4ed8" stroke-width="1.6" marker-end="url(#pr-blue)"/>
  <rect x="198" y="152" width="468" height="148" rx="8" fill="#eff6ff" stroke="#1e3a8a" stroke-width="1.3"/>
  <text x="210" y="168" font-size="8.6" font-weight="700" fill="#1e3a8a">NHÁNH B: DOC_GRANULARITY=node → node_batch_prompt.txt (Graph-RAG 1-1)</text>

  <rect x="208" y="178" width="142" height="110" rx="5" fill="#ffffff" stroke="#1e3a8a" stroke-width="1"/>
  <text x="279" y="194" text-anchor="middle" font-size="8.3" font-weight="700" fill="#0f172a">B1. Pre-load + RAG</text>
  <text x="279" y="208" text-anchor="middle" font-size="7.5" fill="#475569">Lô Tô-pô (core 6 / short 15)</text>
  <text x="279" y="220" text-anchor="middle" font-size="7.5" fill="#475569">Nạp sẵn mã nguồn lô</text>
  <text x="279" y="232" text-anchor="middle" font-size="7.5" fill="#1d4ed8">Bơm Graph-Lookup</text>
  <text x="279" y="244" text-anchor="middle" font-size="7.5" fill="#1d4ed8">(summaryCache ngoài lô)</text>
  <text x="279" y="257" text-anchor="middle" font-size="7.4" fill="#475569">Gắn cờ require_mermaid</text>
  <text x="279" y="270" text-anchor="middle" font-size="7.3" fill="#991b1b">Bọc &lt;untrusted_source_code&gt;</text>

  <line x1="350" y1="233" x2="366" y2="233" stroke="#1d4ed8" stroke-width="1.3" marker-end="url(#pr-blue)"/>

  <rect x="368" y="178" width="138" height="110" rx="5" fill="#ffffff" stroke="#1e3a8a" stroke-width="1"/>
  <text x="437" y="194" text-anchor="middle" font-size="8.3" font-weight="700" fill="#0f172a">B2. Batch Unpack</text>
  <text x="437" y="208" text-anchor="middle" font-size="7.5" fill="#475569">AINodeBatchOutputSchema</text>
  <text x="437" y="220" text-anchor="middle" font-size="7.5" fill="#475569">Mảng items[] đủ 100%</text>
  <text x="437" y="232" text-anchor="middle" font-size="7.5" fill="#1d4ed8">Kiểm từng node độc lập</text>
  <text x="437" y="244" text-anchor="middle" font-size="7.5" fill="#475569">Ép null khi cờ = false</text>
  <text x="437" y="257" text-anchor="middle" font-size="7.4" fill="#92400e">Partial Retry (&lt;=2 lần)</text>
  <text x="437" y="270" text-anchor="middle" font-size="7.3" fill="#166534">Lưu summary → Cache</text>

  <line x1="506" y1="233" x2="522" y2="233" stroke="#1d4ed8" stroke-width="1.3" marker-end="url(#pr-blue)"/>

  <rect x="524" y="178" width="132" height="110" rx="5" fill="#dbeafe" stroke="#1e3a8a" stroke-width="1"/>
  <text x="590" y="194" text-anchor="middle" font-size="8.3" font-weight="700" fill="#1e3a8a">B3. Feature Rollup</text>
  <text x="590" y="209" text-anchor="middle" font-size="7.5" fill="#1e293b">1 node_id = 1 DocItem</text>
  <text x="590" y="222" text-anchor="middle" font-size="7.5" fill="#1e293b">buildFeatureRollupDocs</text>
  <text x="590" y="235" text-anchor="middle" font-size="7.5" fill="#1e293b">trong RAM theo Feature</text>
  <text x="590" y="252" text-anchor="middle" font-size="7.4" fill="#166534" font-weight="700">Độ phủ 100% số hàm</text>
  <text x="590" y="266" text-anchor="middle" font-size="7.3" fill="#475569">0 lượt AI gọi tool thêm</text>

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

  <!-- Bottom note strip: 2-step Gemini call behavior -->
  <rect x="16" y="312" width="790" height="32" rx="6" fill="#fef2f2" stroke="#fca5a5" stroke-width="1"/>
  <text x="26" y="325" font-size="7.9" font-weight="700" fill="#991b1b">Lưu ý kỹ thuật tại llmClient.ts (L316–344 — Điểm nghẽn P0 cần tối ưu):</text>
  <text x="26" y="338" font-size="7.7" fill="#7f1d1d">Khi bật Tools, request Gemini đầu tiên không đính kèm JSON Schema; nếu output đầu không khớp AINodeBatchOutputSchema, client gửi thêm request thứ 2 kèm schema (tốn 30–38% token của chế độ node).</text>
</svg>

---

## Phần 3: Tổng hợp Kết quả Chạy thử & Đánh giá Thực nghiệm

Số liệu dưới đây được tổng hợp từ đợt đo kiểm soát trên mã nguồn mới nhất (`8b15cb6`, đối chứng trực tiếp với bản đo trước trên `93e1cdd`) trong `experiments/RAG/report/BAO_CAO_DAY_DU.md` và `experiments/RAG/report/so_lieu.json`.

### 3.1. Thiết lập Môi trường Thực nghiệm

| Tham số thực nghiệm | Giá trị khóa cứng |
| :--- | :--- |
| **Phiên bản mã nguồn** | `8b15cb6` (sau đợt cập nhật tối ưu prompt v3, SEC-01/SEC-02, cờ `require_mermaid`, Bottom-Up Batch Packing và Express route mount prefix) |
| **Mô hình & Nhiệt độ** | `gemini-3.5-flash-lite` (tắt chuyển model dự phòng khi đo để đảm bảo công bằng), `LLM_TEMPERATURE = 0`, `AI_INTER_DOC_DELAY_MS = 8000` |
| **Tập repository chuẩn** | (1) Fullstack `TodoAppCloud` (`46` tệp, `188` hàm) @ `58629bb`; (2) Monorepo `next-fast-turbo` (`99` hàm) @ `0b135d7` |
| **Quy mô chạy** | `2` repo × `2` chế độ × `2` lượt = **8 lượt hợp lệ** đi qua HTTP API thật (`POST /analyze` → `GET /jobs/:job_id`), `0` lỗi `429`, `0` tài liệu khung mẫu |

### 3.2. Bảng So sánh Định lượng: Độ phủ, Chất lượng & Chi phí Token

*(Số liệu thể hiện trung bình 2 lượt đo thực tế trên `8b15cb6`)*

| Chỉ số đo lường | Todo: `module` | Todo: `node` | Mono: `module` | Mono: `node` | Ghi chú & So với bản cũ (`93e1cdd`) |
| :--- | :---: | :---: | :---: | :---: | :--- |
| **Số tài liệu (gồm overview)** | `13` | `189` | `14` | `100` | `node` tách 1-1 cho mọi hàm |
| **Độ phủ hàm (`source_node_ids`)** | `52,9%` | **100%** | `51,0%` | **100%** | `module` giảm nhẹ từ `56–59%` sau khi rút gọn prompt v3 |
| **Độ dài TB mỗi tài liệu (ký tự)** | `2.172` | `690` | `1.540` | `559` | `module` gọn còn một nửa (`−44%` đến `−49%`) |
| **Tên bịa ở bản cuối** | **0/165** | **0/1.066** | **0/102** | **0/404** | **PASS** — 0% ảo giác ở bản cuối cả 8 lượt |
| **Sơ đồ hợp lệ (nháp → cuối)** | `84,6% → 100%` | `85,9% → 100%` | `88,5% → 100%` | `84,8% → 100%` | **PASS** — `24/24`, `210/210`, `26/26`, `46/46` |
| **Lượt gọi LLM (`totalCalls`)** | `18` | `42,5` | `16` | `23` | `node` gọi nhiều hơn `+44%` đến `+136%` |
| **Token đầu vào (Prompt)** | `239.757` | `538.119` | `152.917` | `220.529` | `module` giảm mạnh nhờ prompt v3 mới |
| **Token đầu ra (Output)** | `23.920` | `180.739` | `16.395` | `70.929` | `node` viết nhiều hơn `4,3×` – `7,6×` |
| **Tổng token tiêu thụ** | **263.676** | **718.857** | **169.312** | **291.458** | `module` giảm **40–44%**; `node` đắt gấp **1,7× – 2,7×** `module` |
| **Thời gian request thành công** | `265s` | `1.089s` | `199s` | `584s` | `node` chậm hơn `2,9×` – `4,1×` trong cùng đợt đo |

### 3.3. Hiệu quả Đo được của 4 Cơ chế Cốt lõi & Kiểm chứng Hợp đồng

| Cơ chế / Hạng mục | Số liệu đo được trên bản mới (`8b15cb6`) | So với bản trước (`93e1cdd`) | Đánh giá |
| :--- | :--- | :--- | :---: |
| **1. Topological Batching** | **239/239 (100%)** lời gọi chéo lô có hàm con chạy trước; số lô giảm còn **32** (Todo) và **18** (Monorepo) | Tăng từ `91,8%` (`202/220`); giảm từ `39` & `26` lô | **PASS** |
| **2. Structural Graph-Lookup** | **156/156 (100%)** trên Todo & **40/40 (100%)** trên Monorepo có sẵn tóm tắt ngoài lô; ngữ cảnh gọn hơn **68,5–82,7%** so với gửi nguyên mã nguồn; **0 lượt** AI gọi thêm tool đọc code | Tăng từ `133/143` và `40/41` | **PASS** |
| **3. Partial Retry** | Số lần retry trung bình giảm còn **9** (Todo) và **3,5** (Monorepo); mức tiết kiệm prompt hiện tại mới đạt `11,2%` do vẫn gửi kèm mã nguồn cả lô | Giảm từ `15,5` và `6,5` lần retry | Pending |
| **4. Monorepo Detection & API Contract** | Phát hiện đúng 100% framework (`FastAPI, Next.js, React, Tailwind CSS`; `Express, Mongoose, React, Vite`); `GET /jobs/:id` khớp 100% schema & `result.json`; Vitest `64/64`, AI Harness `23/23` | Giữ ổn định 100%; tên route có đầy đủ tiền tố mount (`/api/auth/login`) | **PASS** |

> **Phân tích chênh lệch chi phí giữa 2 đợt đo:** Nhờ đợt tối ưu `system_prompt_v3.txt` và `truncateLongFunctionSnippet`, tổng token của `module` giảm sâu (**−43,5%** trên TodoAppCloud và **−39,8%** trên Monorepo). Trong khi đó, `node` dùng prompt riêng `node_batch_prompt.txt` và vướng lỗi gọi Gemini hai lần nên tổng token gần như đi ngang (`+5,7%` và `−7,9%`), đẩy khoảng cách chi phí từ `+12%..+46%` lên `+72%..+173%`.

---

## Phần 4: Vấn đề Tồn đọng, Khuyến nghị Vận hành & Lộ trình Tối ưu

### 4.1. Các Vấn đề Kỹ thuật đã Định vị từ Thực nghiệm

| Mức độ | Vấn đề kỹ thuật | Tác động thực tế đo được | Vị trí & Hướng khắc phục |
| :---: | :--- | :--- | :--- |
| P0 | **Chế độ `node` gọi Gemini hai lần cho 1 câu trả lời** | Xảy ra ở `64/69` lượt không dùng tool trên TodoAppCloud, gây lãng phí **30–38% tổng token** của `node` | `llmClient.ts` (L316–344) & `node_batch_prompt.txt`: gửi JSON Schema ngay từ request đầu hoặc ghi tường minh định dạng `specs: [{ key, value }]` |
| P0 | **Hết quota (`429`) ở `node` vẫn báo `done` bằng khung mẫu** | Lỗi `401/403` đã Fail-Fast, nhưng `429` kéo dài vẫn rơi về `buildStaticFallbackNodeDoc` và báo `0%` ảo giác | `nodeBatchGenerator.ts` (L743, L937): đếm riêng số tài liệu fallback trong `metrics.json` và báo lỗi khi vượt ngưỡng |
| P1 | **Partial Retry vẫn gửi lại mã nguồn của toàn bộ lô** | `25/25` lần retry chỉ tiết kiệm `11,2%` prompt thay vì mức tiềm năng **54,7–61,2%** | `nodeBatchGenerator.ts`: chỉ đọc mã nguồn và rút ngữ cảnh Graph-Lookup cho đúng tập `pendingNodes` đang lỗi |
| P1 | **Chỉ số `mermaidSuccessBeforePercent` của `node` cao hơn thực tế** | Hàm có `mermaid_diagram = null` vẫn tính là hợp lệ (pipeline báo `92%`, đo lại thực tế `86%`) | `nodeBatchGenerator.ts`: tách mẫu số thống kê chỉ tính trên các node có `require_mermaid = true` và đếm riêng sơ đồ bị bỏ |
| P2 | **`sanitizeMarkdownOutput` escape `<` `>` trong cả code span** | Hiển thị nguyên văn `Promise&lt;void&gt;` ở `12–23%` tài liệu `node` và câu tóm tắt Graph-Lookup | `promptGuard.ts` (L223): chỉ escape thẻ HTML nguy hiểm, bảo toàn dấu `<` `>` bên trong inline backtick / code block |
| P2 | **Chưa kiểm tra tên bịa trên `summary` và trần 40 lô** | Tên bịa trong `summary` có thể lan vào prompt lô cha; repo `> 235` hàm sẽ chạm trần 40 lô; nạp chồng hàm Java cùng tên trùng `path` | Chạy `verifyDocument` trên `summary`, cảnh báo khi chạm `MAX_AI_NODE_BATCHES`, thêm hậu tố phân biệt `path` trùng |

### 4.2. Khuyến nghị Sử dụng & Thứ tự Ưu tiên Tối ưu

| Kịch bản sử dụng thực tế | Chế độ khuyến nghị | Lý do & Lưu ý tích hợp |
| :--- | :---: | :--- |
| Đọc hiểu tổng quan, làm quen dự án, xem luồng tính năng đa tệp | **`module`** | Rẻ hơn `1,7–2,7×`, nhanh hơn `3–4×`, tài liệu mạch lạc theo nghiệp vụ |
| Chạy bằng API key miễn phí (giới hạn 500 request/ngày) | **`module`** | 1 lượt `node` trên repo ~190 hàm tốn ~100 request thành công (~1/5 quota ngày) |
| Hỏi đáp RAG chính xác từng hàm & phát hiện Doc-Drift mức hàm | **`node`** | Độ phủ **100%** hàm, ánh xạ 1-1 `node_id`, không nhiễu ngữ cảnh module |
| Tích hợp hiển thị `overview.md` phía Nhóm 2.2 | **Tra theo `doc_id`** | Ở `node`, `doc_overview` đứng **đầu** mảng `documents[]`; ở `module`, đứng **cuối** mảng |

**Thứ tự 3 hạng mục ưu tiên triển khai tiếp theo (giảm ~45–50% chi phí token của chế độ `node`):**
1. **Xử lý triệt để lỗi gọi Gemini 2 lần (`P0`):** Khai báo rõ cấu trúc `specs: [{ "key", "value" }]` trong `node_batch_prompt.txt` và gửi JSON Schema phù hợp ngay từ lượt đầu để cắt ngay **30–38% token** lãng phí.
2. **Tối ưu Partial Retry theo đúng `pendingNodes` (`P1`):** Chỉ gửi mã nguồn và Graph-Lookup của các hàm còn lỗi để nâng mức tiết kiệm prompt khi retry từ `11,2%` lên **55–61%**.
3. **Đồng bộ kỹ thuật rút gọn của `system_prompt_v3.txt` sang `node_batch_prompt.txt` & chuẩn hóa `promptGuard.ts` (`P2`):** Rút gọn chỉ thị lặp, giữ nguyên `< >` trong code span và bổ sung bộ đếm tài liệu dự phòng vào `metrics.json`.
