# Báo cáo Chẩn đoán Lỗi Output & Kế hoạch Tối ưu Pipeline

> **Dự án:** Hệ thống Đọc Mã Nguồn và Sinh Tài Liệu Kỹ Thuật Tự Động (`code-doc-generator` — Nhóm 2.1)  
> **Loại tài liệu:** Báo cáo Phân tích Nguyên nhân Gốc rễ (Root Cause Analysis), Luồng Lỗi & Lộ trình Vá lỗi — Tối ưu Hiệu năng  
> **Mẫu đối chiếu thực tế:** Job `doc_job_1798303551874_6e87aa` trên repository `1-1-Assessment-Detection/code-similarity-detection` (`commit 743a6dba`, model `pandaka/deepseek-v4.1-flash-1214`, chế độ `DOC_GRANULARITY=node`)  
> **Đối tượng áp dụng:** Nhóm phát triển (Nhóm 2.1 & Nhóm 2.2), QA/UAT, Giảng viên hướng dẫn

---

## Phần 1: Tóm tắt Điều hành & Các Chỉ số Bất thường (Executive Summary)

Khi chạy thử nghiệm pipeline phân tích ở chế độ `DOC_GRANULARITY=node` trên dự án đa ngôn ngữ `code-similarity-detection` (C# .NET backend + React/Vite TypeScript frontend + thư mục dữ liệu bài tập `dataset/`), hệ thống mất gần **2,5 giờ**, tiêu thụ hơn **5,3 triệu token**, nhưng đầu ra lại có chất lượng rất thấp khi dùng để đọc hiểu kiến trúc hoặc phục vụ hỏi đáp (Q&A / RAG) về các hàm cấu trúc quan trọng.

Đối chiếu trực tiếp dữ liệu từ `metrics.json`, `result.json` và mã nguồn trong `src/parser/` cùng `src/ai_harness/` cho thấy vấn đề **không nằm ở một điểm đơn lẻ**, mà là **hiệu ứng domino của 6 lỗi cốt lõi** trải dài từ khâu quét tệp (`scanner.ts`), phân tích cú pháp C# (`csharp.ts`), dựng đồ thị gọi hàm (`callGraph.ts`), điều phối LLM (`nodeBatchGenerator.ts`) cho tới tổng hợp kiến trúc (`overviewGenerator.ts`).

### 1.1. Bảng Đối chiếu Chỉ số Thực tế vs Ngưỡng Mục tiêu

| Chỉ số đo đạc (`metrics.json` & `result.json`) | Thực tế Job `6e87aa` | Ngưỡng mục tiêu sau tối ưu (1–2 phút) | Đánh giá | Mức độ |
| :--- | :---: | :---: | :---: | :---: |
| **Tổng thời gian xử lý (`duration_ms`)** | **2 giờ 28 phút 48 giây** (`8.927.915 ms`) | **45 – 90 giây (1 – 1,5 phút)** | **FAIL** | P0 |
| **Tổng lượng token tiêu thụ (`total_tokens`)** | **5.349.751 tokens** (`613` lượt gọi LLM) | **~250.000 – 450.000 tokens** (`~16–22` lượt) | **FAIL** | P0 |
| **Tỷ lệ mã nguồn thật (`src/`) trên tổng node** | **333 / 1.707 node (`19,5%`)** — `80,5%` là rác | **333 / 333 node (`100%` mã sản phẩm)** | **FAIL** | P0 |
| **Top 5 hàm có nhiều caller nhất (PageRank Hubs)** | **5 / 5 là cạnh giả (False Hubs)** | **0 cạnh giả xuyên ngôn ngữ / built-in** | **FAIL** | P0 |
| **Đường dẫn chết trong `overview.md`** | **41 / 41 link `modules/*.md` không tồn tại** | **0 link chết** (đủ **Hybrid 3-Tier Docs**) | **FAIL** | P0 |
| **Mermaid hợp lệ lần đầu / Bị loại bỏ (`dropped`)** | **53,91%** lần đầu · **153 sơ đồ bị rớt** | **100%** hàm lẻ (AST) · **>= 90%** cấp Module/Ov | **FAIL** | P1 |

### 1.2. Biểu đồ Phân bố Node & Lãng phí Tài nguyên theo Thư mục

<svg viewBox="0 0 820 278" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;display:block;margin:8px 0 12px 0;page-break-inside:avoid;break-inside:avoid;font-family:'Segoe UI','Roboto','Arial',sans-serif;">
  <rect x="2" y="2" width="816" height="274" rx="10" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1.2"/>
  <text x="20" y="24" font-size="10.2" font-weight="700" fill="#1e3a8a">HÌNH 1: PHÂN BỐ 1.707 NODE TRONG RESULT.JSON — 80,5% TÀI NGUYÊN BỊ ĐỐT CHO MÃ NON-PRODUCTION</text>
  <!-- Left Panel: Horizontal Bar Chart -->
  <rect x="18" y="36" width="510" height="224" rx="8" fill="#ffffff" stroke="#e2e8f0" stroke-width="1"/>
  <text x="32" y="55" font-size="8.8" font-weight="700" fill="#334155">SỐ LƯỢNG HÀM (CODE_MAP NODES) THEO THƯ MỤC GỐC</text>
  <!-- Row 1: dataset/ -->
  <text x="32" y="84" font-size="8.8" font-weight="700" fill="#991b1b">dataset/</text>
  <text x="32" y="96" font-size="7.4" fill="#64748b">630 C++ · 628 Python (bài mẫu)</text>
  <rect x="176" y="72" width="290" height="26" rx="4" fill="#fee2e2" stroke="#dc2626" stroke-width="1"/>
  <rect x="176" y="72" width="290" height="26" rx="4" fill="#dc2626"/>
  <text x="458" y="89" text-anchor="end" font-size="8.6" font-weight="700" fill="#ffffff">1.258 node (73,7%) — RÁC</text>
  <!-- Row 2: src/ -->
  <text x="32" y="130" font-size="8.8" font-weight="700" fill="#166534">src/</text>
  <text x="32" y="142" font-size="7.4" fill="#64748b">227 C# · 106 TS/TSX (MÃ THẬT)</text>
  <rect x="176" y="118" width="290" height="26" rx="4" fill="#f1f5f9"/>
  <rect x="176" y="118" width="77" height="26" rx="4" fill="#16a34a"/>
  <text x="260" y="135" font-size="8.6" font-weight="700" fill="#166534">333 node (19,5%) — MÃ SẢN PHẨM THẬT</text>
  <!-- Row 3: experiments/ -->
  <text x="32" y="176" font-size="8.8" font-weight="700" fill="#b45309">experiments/</text>
  <text x="32" y="188" font-size="7.4" fill="#64748b">64 C# (benchmark thử nghiệm)</text>
  <rect x="176" y="164" width="290" height="26" rx="4" fill="#f1f5f9"/>
  <rect x="176" y="164" width="16" height="26" rx="4" fill="#f59e0b"/>
  <text x="199" y="181" font-size="8.4" font-weight="600" fill="#92400e">64 node (3,7%) — Nhiễu &amp; tạo cạnh giả Worker.Map</text>
  <!-- Row 4: tests/ -->
  <text x="32" y="222" font-size="8.8" font-weight="700" fill="#b45309">tests/</text>
  <text x="32" y="234" font-size="7.4" fill="#64748b">52 C# (fixture &amp; test helper)</text>
  <rect x="176" y="210" width="290" height="26" rx="4" fill="#f1f5f9"/>
  <rect x="176" y="210" width="13" height="26" rx="4" fill="#f59e0b"/>
  <text x="196" y="227" font-size="8.4" font-weight="600" fill="#92400e">52 node (3,0%) — Tạo cạnh giả Data.Scan / Data.Zip</text>
  <!-- Right Panel: Impact KPI Stack -->
  <rect x="542" y="36" width="260" height="224" rx="8" fill="#ffffff" stroke="#e2e8f0" stroke-width="1"/>
  <text x="556" y="55" font-size="8.8" font-weight="700" fill="#334155">TỔN THẤT ĐO ĐƯỢC TRÊN JOB 6e87aa</text>
  <rect x="556" y="66" width="232" height="40" rx="5" fill="#fef2f2" stroke="#fca5a5"/>
  <text x="568" y="82" font-size="7.6" font-weight="700" fill="#991b1b">THỜI GIAN CHẠY THỰC TẾ</text>
  <text x="568" y="98" font-size="11.2" font-weight="700" fill="#dc2626">2h 28m 48s</text>
  <text x="652" y="98" font-size="7.6" fill="#7f1d1d">(613 lượt gọi LLM)</text>
  <rect x="556" y="114" width="232" height="40" rx="5" fill="#fef2f2" stroke="#fca5a5"/>
  <text x="568" y="130" font-size="7.6" font-weight="700" fill="#991b1b">TOKEN BỊ LÃNG PHÍ CHO NON-SRC</text>
  <text x="568" y="146" font-size="11.2" font-weight="700" fill="#dc2626">~4,3M / 5,35M</text>
  <text x="676" y="146" font-size="7.6" fill="#7f1d1d">(~80,5% tổng token)</text>
  <rect x="556" y="162" width="232" height="40" rx="5" fill="#fffbeb" stroke="#fcd34d"/>
  <text x="568" y="178" font-size="7.6" font-weight="700" fill="#92400e">SƠ ĐỒ MERMAID THỪA &amp; BỊ RỚT</text>
  <text x="568" y="194" font-size="11.2" font-weight="700" fill="#b45309">568 sơ đồ rác</text>
  <text x="672" y="194" font-size="7.6" fill="#78350f">· 153 sơ đồ bị drop</text>
  <rect x="556" y="210" width="232" height="40" rx="5" fill="#eff6ff" stroke="#93c5fd"/>
  <text x="568" y="226" font-size="7.6" font-weight="700" fill="#1e3a8a">ĐỘ NHIỄU KHO TÀI LIỆU Q&amp;A (RAG)</text>
  <text x="568" y="242" font-size="11.2" font-weight="700" fill="#1d4ed8">4 : 1 rác/thật</text>
  <text x="665" y="242" font-size="7.6" fill="#1e40af">+ 41 link chết ở ov</text>
</svg>

---

## Phần 2: Sơ đồ Luồng Lỗi — Vì sao Lỗi Lan truyền tới Q&A?

Điểm nguy hiểm nhất của sự cố này là **lỗi ở các tầng đầu vào (Scanner, Parser, Call Graph) không tự dừng lại mà khuếch đại theo cấp số nhân** khi đi qua AI Harness và `overview.md`, làm sụp đổ độ chính xác của cả hệ thống hỏi đáp ở phía Nhóm 2.2:

<svg viewBox="0 0 820 356" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;display:block;margin:8px 0 12px 0;page-break-inside:avoid;break-inside:avoid;font-family:'Segoe UI','Roboto','Arial',sans-serif;">
  <defs>
    <marker id="err-arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="#dc2626"/>
    </marker>
    <marker id="blue-arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="#1d4ed8"/>
    </marker>
  </defs>
  <rect x="2" y="2" width="816" height="352" rx="10" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1.2"/>
  <text x="20" y="24" font-size="10.2" font-weight="700" fill="#1e3a8a">HÌNH 2: CHUỖI LAN TRUYỀN LỖI (DOMINO EFFECT) TỪ SCANNER ĐẾN HỎI ĐÁP Q&amp;A</text>
  <!-- Step 1: Scanner -->
  <rect x="18" y="38" width="244" height="92" rx="7" fill="#fef2f2" stroke="#dc2626" stroke-width="1.4"/>
  <rect x="18" y="38" width="244" height="22" rx="6" fill="#dc2626"/>
  <text x="140" y="53" text-anchor="middle" font-size="8.6" font-weight="700" fill="#ffffff">1. scanner.ts — BUG-01 (P0)</text>
  <text x="28" y="74" font-size="8" font-weight="700" fill="#7f1d1d">Lọt dataset/, experiments/, tests/</text>
  <text x="28" y="88" font-size="7.6" fill="#334155">• Đưa +1.374 hàm rác (80,5%) vào pipeline</text>
  <text x="28" y="101" font-size="7.6" fill="#334155">• Phình 5,1× số lô LLM &amp; số token</text>
  <text x="28" y="114" font-size="7.6" fill="#334155">• Đưa tên file Claude/Grok/GPT vào đồ thị</text>
  <line x1="262" y1="84" x2="286" y2="84" stroke="#dc2626" stroke-width="1.8" marker-end="url(#err-arr)"/>
  <!-- Step 2: C# Parser -->
  <rect x="288" y="38" width="244" height="92" rx="7" fill="#fef2f2" stroke="#dc2626" stroke-width="1.4"/>
  <rect x="288" y="38" width="244" height="22" rx="6" fill="#dc2626"/>
  <text x="410" y="53" text-anchor="middle" font-size="8.6" font-weight="700" fill="#ffffff">2. csharp.ts — BUG-02 (P0)</text>
  <text x="298" y="74" font-size="8" font-weight="700" fill="#7f1d1d">Lỗi C# 12 Primary Constructor</text>
  <text x="298" y="88" font-size="7.6" fill="#334155">• Grammar cũ error-recover sai tên class</text>
  <text x="298" y="101" font-size="7.6" fill="#334155">• 14 hàm AuthController → ILogger.*</text>
  <text x="298" y="114" font-size="7.6" fill="#334155">• Tạo nút giả ILogger.Error gây nhiễu TS</text>
  <line x1="532" y1="84" x2="556" y2="84" stroke="#dc2626" stroke-width="1.8" marker-end="url(#err-arr)"/>
  <!-- Step 3: Call Graph -->
  <rect x="558" y="38" width="244" height="92" rx="7" fill="#fef2f2" stroke="#dc2626" stroke-width="1.4"/>
  <rect x="558" y="38" width="244" height="22" rx="6" fill="#dc2626"/>
  <text x="680" y="53" text-anchor="middle" font-size="8.6" font-weight="700" fill="#ffffff">3. callGraph.ts — BUG-03 (P0)</text>
  <text x="568" y="74" font-size="8" font-weight="700" fill="#7f1d1d">Nối sai built-in &amp; chéo ngôn ngữ</text>
  <text x="568" y="88" font-size="7.6" fill="#334155">• Thiếu PascalCase: List/Split/Parse/Trim</text>
  <text x="568" y="101" font-size="7.6" fill="#334155">• Top 5 PageRank đều là False Hubs!</text>
  <text x="568" y="114" font-size="7.6" fill="#334155">• Frontend TSX nối thẳng sang C# backend</text>
  <!-- Connector down from Step 3 to Step 4 -->
  <path d="M 680 130 L 680 150 L 140 150 L 140 164" fill="none" stroke="#dc2626" stroke-width="1.8" marker-end="url(#err-arr)"/>
  <!-- Step 4: Node Batch Generator -->
  <rect x="18" y="166" width="380" height="98" rx="7" fill="#fffbeb" stroke="#d97706" stroke-width="1.4"/>
  <rect x="18" y="166" width="380" height="22" rx="6" fill="#d97706"/>
  <text x="208" y="181" text-anchor="middle" font-size="8.6" font-weight="700" fill="#ffffff">4. nodeBatchGenerator.ts — BUG-05 &amp; BUG-06 (P1)</text>
  <text x="28" y="202" font-size="8" font-weight="700" fill="#92400e">Chậm 2h28p + Bơm nhầm ngữ cảnh + Thiếu chiều ngược</text>
  <text x="28" y="216" font-size="7.6" fill="#334155">• Concurrency=1 + delay 2,5s + model flash lỗi 46% Mermaid → 613 lượt LLM</text>
  <text x="28" y="229" font-size="7.6" fill="#334155">• Graph-Lookup bơm nhầm tóm tắt AnalysisController.List vào hàm Service</text>
  <text x="28" y="242" font-size="7.6" fill="#334155">• Chỉ bơm chiều xuôi (calls), chưa bơm chiều ngược (called_by)</text>
  <text x="28" y="255" font-size="7.6" fill="#334155">• featureRollupDocs chỉ giữ trong RAM rồi vứt bỏ → thiếu tầng Module</text>
  <line x1="398" y1="215" x2="422" y2="215" stroke="#dc2626" stroke-width="1.8" marker-end="url(#err-arr)"/>
  <!-- Step 5: Overview Generator -->
  <rect x="424" y="166" width="378" height="98" rx="7" fill="#fef2f2" stroke="#dc2626" stroke-width="1.4"/>
  <rect x="424" y="166" width="378" height="22" rx="6" fill="#dc2626"/>
  <text x="613" y="181" text-anchor="middle" font-size="8.6" font-weight="700" fill="#ffffff">5. overviewGenerator.ts — BUG-04 (P0)</text>
  <text x="434" y="202" font-size="8" font-weight="700" fill="#7f1d1d">Bức tranh kiến trúc sai lệch &amp; 41 liên kết chết</text>
  <text x="434" y="216" font-size="7.6" fill="#334155">• Hiểu nhầm file dataset (Claude/Grok/GPT L0–L4) là LLM Providers!</text>
  <text x="434" y="229" font-size="7.6" fill="#334155">• Dẫn tới 41 đường dẫn modules/*.md không tồn tại trong documents[]</text>
  <text x="434" y="242" font-size="7.6" fill="#334155">• Ép phân hệ lõi (Matching, Tokenizer, ScanWorker) xuống 1 dòng cụt</text>
  <text x="434" y="255" font-size="7.6" fill="#334155">• Sơ đồ tổng quan vẽ sai cạnh Auth ↔ Analysis ↔ tests vì False Hubs</text>
  <!-- Final Consequence Box -->
  <line x1="208" y1="264" x2="208" y2="284" stroke="#dc2626" stroke-width="1.6" marker-end="url(#err-arr)"/>
  <line x1="613" y1="264" x2="613" y2="284" stroke="#dc2626" stroke-width="1.6" marker-end="url(#err-arr)"/>
  <rect x="18" y="286" width="784" height="54" rx="7" fill="#1e3a8a"/>
  <text x="410" y="305" text-anchor="middle" font-size="9.4" font-weight="700" fill="#ffffff">HỆ QUẢ TẠI NGƯỜI DÙNG &amp; HỆ THỐNG HỎI ĐÁP (Q&amp;A / RAG NHÓM 2.2)</text>
  <text x="410" y="321" text-anchor="middle" font-size="8.1" fill="#dbeafe">Kho vector ngập 80,5% bài tập mẫu · Mất tên AuthController · Sai đồ thị gọi hàm · Thiếu tài liệu luồng cấp Module</text>
  <text x="410" y="333" text-anchor="middle" font-size="8.1" fill="#fde68a">→ Khi đặt câu hỏi về các hàm cấu trúc quan trọng hoặc luồng xử lý tổng thể, RAG truy xuất sai hoặc trả lời mơ hồ!</text>
</svg>

---

## Phần 3: Phân tích Chi tiết 6 Nguyên nhân Gốc rễ (Root Cause Analysis)

### BUG-01 (`P0`): Bộ quét tệp (`scanner.ts`) không loại trừ thư mục non-production

- **Hiện tượng & Bằng chứng:** Trong `result.json`, tổng số node lên tới `1.707`, nhưng `1.258` node đến từ `dataset/` (630 hàm C++ và 628 hàm Python bài mẫu), `64` node từ `experiments/` và `52` node từ `tests/`. Mã sản phẩm thật trong `src/` chỉ có `333` node (`19,5%`).
- **Vì sao xảy ra:** File `src/parser/projectDetector.ts` đã định nghĩa danh sách loại trừ `IGNORED_PROJECT_DETECTION_DIRS` (có `examples`, `fixtures`, `tests`, `samples`...), nhưng `IGNORED_DIRS` trong `src/parser/scanner.ts` (dòng 12–38) lại **thiếu hoàn toàn** các thư mục `dataset`, `datasets`, `experiments`, `tests`, `test`, `__tests__`, `examples`, `fixtures`, `samples`, `benchmarks`, `testdata`, `mocks`. Ngoài ra `IGNORED_FILE_PATTERNS` chỉ lọc tên file kết thúc bằng `Tests?.cs` chứ không lọc các file helper trong thư mục `tests/` (như `tests/CodeSimilarity.Api.Tests/Infrastructure.cs` có tới `31` node!).
- **Tác động:** Nhân **5,1 lần** thời gian và chi phí token, tạo ra `568` sơ đồ Mermaid cho các bài tập LeetCode, làm loãng không gian tìm kiếm RAG và trực tiếp làm sai lệch `overview.md`.

### BUG-02 (`P0`): Lỗi trích xuất tên Class với C# 12 Primary Constructor (`csharp.ts`)

- **Hiện tượng & Bằng chứng:** Toàn bộ **14 phương thức** trong `src/backend/CodeSimilarity.Api/Controllers/AuthController.cs` đều bị gán nhầm tên thành **`ILogger.*`** (`ILogger.Config`, `ILogger.Me`, `ILogger.Register`, `ILogger.Login`, `ILogger.VerifyEmail`, `ILogger.Error`...) thay vì `AuthController.*`.
- **Vì sao xảy ra:** Gói `tree-sitter-wasms` tích hợp phiên bản `tree-sitter-c-sharp` cũ chưa hỗ trợ đầy đủ cú pháp **C# 12 Primary Constructor** (`public sealed class AuthController(AuthService auth, ILogger<AuthController> log) : ControllerBase`). Khi gặp cú pháp này kèm attribute/generic, bộ parse thực hiện *error recovery* tạo node `(ERROR ...)`, khiến `node.childForFieldName("name")` trong `walkCSharpNode` (`src/parser/languages/csharp.ts`, dòng 99–108) đọc nhầm định danh kiểu tham số `ILogger` thay cho tên class thật `AuthController`.
- **Tác động:** Mọi truy vấn Q&A về `AuthController` đều bị trượt tên; tệ hơn nữa, phương thức giả `ILogger.Error` còn lọt vào chỉ mục `bySimpleName.get("Error")`, gây ô nhiễm ngược sang cả mã TypeScript ở Frontend!

### BUG-03 (`P0`): Đồ thị `calls` nối sai built-in PascalCase & nối xuyên ngôn ngữ (`callGraph.ts`)

- **Hiện tượng & Bằng chứng:** Thống kê bậc vào (*in-degree*) toàn bộ đồ thị `code_map` trong `result.json` cho thấy **cả 5 hàm đứng đầu bảng xếp hạng quan trọng nhất hệ thống đều là cạnh giả (False Hubs)**:

| Hạng | Node đích bị nối nhầm trong `result.json` | Số caller giả | Nguồn gây nối nhầm thực tế trong mã nguồn |
| :---: | :--- | :---: | :--- |
| **#1** | `AnalysisController.cs :: AnalysisController.List` | **34 callers** | Mọi lệnh C# `new List<T>()` (tầng Service, Matching, AIHarness...) |
| **#2** | `EmptySubmissionChecker.cs :: EmptySubmissionChecker.Split` | **15 callers** | Mọi lệnh chuẩn C# `str.Split(...)` |
| **#3** | `AiPairChecker.cs :: AiPairChecker.Parse` | **14 callers** | Mọi lệnh chuẩn C# `int.Parse(...)`, `JsonDocument.Parse(...)` |
| **#4** | `AuthController.cs :: ILogger.Error` | **10 callers** | Mọi lệnh `new Error(...)` *(kể cả từ TypeScript frontend!)* |
| **#5** | `AnalysisPipeline.cs :: AnalysisPipeline.Trim` | **8 callers** | Mọi lệnh chuẩn C# `str.Trim()` |

- **Vì sao xảy ra (3 lỗ hổng phối hợp trong `src/parser/callGraph.ts`):**
  1. **`COMMON_BUILTIN_METHODS` (dòng 9–103) phân biệt chữ hoa/thường và thiếu chuẩn C#:** Danh sách chỉ chứa `split`, `parse`, `trim`, `error`, `map`, `start`, `read`, `write` viết thường (JS/Python), hoàn toàn bỏ sót dạng **PascalCase của .NET/C#** (`Split`, `Parse`, `Trim`, `Error`, `List`, `Map`, `Zip`, `Fill`, `Start`, `Dictionary`, `HashSet`...).
  2. **Tước tiền tố `new ` trước khi rơi xuống Tầng 5 (dòng 416–419 & 519–527):** `csharp.ts` ghi `new List<T>()` thành `"new List"`. Hàm `resolveSingleCall` bỏ chữ `"new "` còn `"List"`, không tìm thấy trong file hiện tại nên rơi thẳng xuống Tầng 5 (`bySimpleName.get("List")`) — và vì cả dự án chỉ có đúng 1 method tên `List` là `AnalysisController.List`, cả **34 lời gọi `new List<T>()`** bị gán cạnh gọi ngược lên Controller!
  3. **Tầng 4 & Tầng 5 không kiểm tra cùng ngôn ngữ lập trình:** Không có ràng buộc ngôn ngữ giữa `caller.filePath` và `target.filePath`, dẫn đến các cạnh phi lý tuyệt đối như Frontend `.tsx/.ts` gọi thẳng sang C# `.cs` (`ComparePage.tsx::rangesByLine` → `experiments/Layer1Benchmark/Program.cs::Worker.Map`).

<svg viewBox="0 0 820 264" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;display:block;margin:8px 0 12px 0;page-break-inside:avoid;break-inside:avoid;font-family:'Segoe UI','Roboto','Arial',sans-serif;">
  <defs>
    <marker id="bad-arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="#dc2626"/>
    </marker>
    <marker id="ok-arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="#16a34a"/>
    </marker>
  </defs>
  <rect x="2" y="2" width="816" height="260" rx="10" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1.2"/>
  <text x="20" y="24" font-size="10.2" font-weight="700" fill="#1e3a8a">HÌNH 3: GIẢI PHẪU CẠNH GIẢ TRONG CALL GRAPH (TRƯỚC VÁ) VS ĐỒ THỊ SẠCH (SAU VÁ)</text>
  <!-- Left: Current Polluted Graph -->
  <rect x="18" y="36" width="430" height="212" rx="8" fill="#ffffff" stroke="#fca5a5" stroke-width="1.2"/>
  <rect x="18" y="36" width="430" height="22" rx="7" fill="#fef2f2"/>
  <text x="30" y="51" font-size="8.4" font-weight="700" fill="#991b1b">HIỆN TẠI (callGraph.ts CHƯA VÁ) — Ô NHIỄM PAGERANK &amp; GRAPH-LOOKUP</text>
  <!-- Bad Edge 1 -->
  <rect x="30" y="68" width="166" height="34" rx="4" fill="#eff6ff" stroke="#2563eb"/>
  <text x="113" y="82" text-anchor="middle" font-size="7.8" font-weight="700" fill="#1e3a8a">AnalysisPipeline.RunAsync</text>
  <text x="113" y="94" text-anchor="middle" font-size="7.1" fill="#475569">Service [C#] · gọi new List&lt;T&gt;()</text>
  <line x1="196" y1="85" x2="262" y2="85" stroke="#dc2626" stroke-width="1.5" stroke-dasharray="4 2" marker-end="url(#bad-arr)"/>
  <text x="229" y="80" text-anchor="middle" font-size="7" font-weight="700" fill="#dc2626">34× giả</text>
  <rect x="264" y="68" width="172" height="34" rx="4" fill="#fef2f2" stroke="#dc2626"/>
  <text x="350" y="82" text-anchor="middle" font-size="7.8" font-weight="700" fill="#991b1b">AnalysisController.List</text>
  <text x="350" y="94" text-anchor="middle" font-size="7.1" fill="#7f1d1d">Controller [C#] (Top #1 ảo!)</text>
  <!-- Bad Edge 2 -->
  <rect x="30" y="112" width="166" height="34" rx="4" fill="#eff6ff" stroke="#2563eb"/>
  <text x="113" y="126" text-anchor="middle" font-size="7.8" font-weight="700" fill="#1e3a8a">ComparePage.tsx</text>
  <text x="113" y="138" text-anchor="middle" font-size="7.1" fill="#475569">Frontend [TSX] · gọi new Map()</text>
  <line x1="196" y1="129" x2="262" y2="129" stroke="#dc2626" stroke-width="1.5" stroke-dasharray="4 2" marker-end="url(#bad-arr)"/>
  <text x="229" y="124" text-anchor="middle" font-size="7" font-weight="700" fill="#dc2626">TS → C#!</text>
  <rect x="264" y="112" width="172" height="34" rx="4" fill="#fef2f2" stroke="#dc2626"/>
  <text x="350" y="126" text-anchor="middle" font-size="7.8" font-weight="700" fill="#991b1b">experiments/.../Worker.Map</text>
  <text x="350" y="138" text-anchor="middle" font-size="7.1" fill="#7f1d1d">Benchmark [C#] (sai ngôn ngữ)</text>
  <!-- Bad Edge 3 -->
  <rect x="30" y="156" width="166" height="34" rx="4" fill="#eff6ff" stroke="#2563eb"/>
  <text x="113" y="170" text-anchor="middle" font-size="7.8" font-weight="700" fill="#1e3a8a">portalApi.ts :: call / getDocs</text>
  <text x="113" y="182" text-anchor="middle" font-size="7.1" fill="#475569">Frontend [TS] · gọi new Error()</text>
  <line x1="196" y1="173" x2="262" y2="173" stroke="#dc2626" stroke-width="1.5" stroke-dasharray="4 2" marker-end="url(#bad-arr)"/>
  <text x="229" y="168" text-anchor="middle" font-size="7" font-weight="700" fill="#dc2626">TS → C#!</text>
  <rect x="264" y="156" width="172" height="34" rx="4" fill="#fef2f2" stroke="#dc2626"/>
  <text x="350" y="170" text-anchor="middle" font-size="7.8" font-weight="700" fill="#991b1b">AuthController :: ILogger.Error</text>
  <text x="350" y="182" text-anchor="middle" font-size="7.1" fill="#7f1d1d">Tên class sai + built-in Error</text>
  <!-- Bad Edge 4 -->
  <rect x="30" y="200" width="166" height="34" rx="4" fill="#eff6ff" stroke="#2563eb"/>
  <text x="113" y="214" text-anchor="middle" font-size="7.8" font-weight="700" fill="#1e3a8a">CodeTokenizer.SameTokens</text>
  <text x="113" y="226" text-anchor="middle" font-size="7.1" fill="#475569">Tokenizer [C#] · LINQ .Zip()</text>
  <line x1="196" y1="217" x2="262" y2="217" stroke="#dc2626" stroke-width="1.5" stroke-dasharray="4 2" marker-end="url(#bad-arr)"/>
  <text x="229" y="212" text-anchor="middle" font-size="7" font-weight="700" fill="#dc2626">src → test</text>
  <rect x="264" y="200" width="172" height="34" rx="4" fill="#fef2f2" stroke="#dc2626"/>
  <text x="350" y="214" text-anchor="middle" font-size="7.8" font-weight="700" fill="#991b1b">tests/.../Data.Zip</text>
  <text x="350" y="226" text-anchor="middle" font-size="7.1" fill="#7f1d1d">Test Helper (lọt từ scanner)</text>
  <!-- Right: Fixed Clean Call Graph -->
  <rect x="462" y="36" width="340" height="212" rx="8" fill="#ffffff" stroke="#86efac" stroke-width="1.2"/>
  <rect x="462" y="36" width="340" height="22" rx="7" fill="#ecfdf5"/>
  <text x="474" y="51" font-size="8.4" font-weight="700" fill="#166534">SAU KHI VÁ (PATCH-01 + 02 + 03) — LUỒNG LÕI CHUẨN XÁC</text>
  <!-- Clean Vertical Flow -->
  <rect x="488" y="68" width="288" height="28" rx="5" fill="#1e3a8a"/>
  <text x="632" y="86" text-anchor="middle" font-size="8.3" font-weight="700" fill="#ffffff">AnalysisController.Create → ScanWorker.ProcessAsync</text>
  <line x1="632" y1="96" x2="632" y2="112" stroke="#16a34a" stroke-width="1.6" marker-end="url(#ok-arr)"/>
  <rect x="488" y="114" width="288" height="28" rx="5" fill="#2563eb"/>
  <text x="632" y="132" text-anchor="middle" font-size="8.3" font-weight="700" fill="#ffffff">AnalysisPipeline.RunAsync (Điều phối 2 tầng)</text>
  <line x1="560" y1="142" x2="560" y2="160" stroke="#16a34a" stroke-width="1.5" marker-end="url(#ok-arr)"/>
  <line x1="704" y1="142" x2="704" y2="160" stroke="#16a34a" stroke-width="1.5" marker-end="url(#ok-arr)"/>
  <rect x="476" y="162" width="150" height="36" rx="5" fill="#ecfdf5" stroke="#16a34a"/>
  <text x="551" y="177" text-anchor="middle" font-size="7.8" font-weight="700" fill="#166534">Layer 1: Static Matching</text>
  <text x="551" y="190" text-anchor="middle" font-size="7.1" fill="#334155">CodeTokenizer · Winnowing</text>
  <rect x="638" y="162" width="152" height="36" rx="5" fill="#ecfdf5" stroke="#16a34a"/>
  <text x="714" y="177" text-anchor="middle" font-size="7.8" font-weight="700" fill="#166534">Layer 2: AI Verification</text>
  <text x="714" y="190" text-anchor="middle" font-size="7.1" fill="#334155">AiTemplateDetector · PairCheck</text>
  <rect x="476" y="208" width="314" height="30" rx="5" fill="#eff6ff" stroke="#93c5fd"/>
  <text x="633" y="221" text-anchor="middle" font-size="7.5" font-weight="700" fill="#1e3a8a">✓ 0 cạnh chéo ngôn ngữ · 0 built-in giả · Đúng tên AuthController.*</text>
  <text x="633" y="232" text-anchor="middle" font-size="7.2" fill="#334155">PageRank &amp; Graph-Lookup phản ánh đúng kiến trúc thật 100%</text>
</svg>

### BUG-04 (`P0`): `overview.md` chứa 41 đường dẫn chết & bị đầu độc ngữ cảnh

- **Hiện tượng & Bằng chứng:**
  - `overview.md` liệt kê **41 đường dẫn dạng `modules/*.md`** (VD: `modules/feature_auth.md`, `modules/src_backend_codesimilarity_matching.md`), nhưng trong chế độ `node`, mảng `documents[]` **không hề chứa bất kỳ file `modules/*.md` nào** (chỉ có `overview.md` và `functions/.../*.md`).
  - Do hơn 30 cụm rác từ `dataset/` chen chiếm prompt đầu vào của `overviewGenerator.ts`, LLM hiểu sai kiến trúc dự án (*"tích hợp 5 họ LLM provider Gemini, Grok, ChatGPT, Claude, DeepSeek với biến thể L0–L4"*), còn các phân hệ lõi thực sự như `CodeSimilarity.Matching` bị ép xuống đúng **1 dòng cụt lủn**.
- **Vì sao xảy ra:** `buildFeatureRollupDocs()` trong `nodeBatchGenerator.ts` gán trường `path: "modules/..."` cho các object tóm tắt tạm trong RAM nuôi `overviewGenerator.ts`, nhưng sau đó **không lưu chúng vào `documents[]`** và cũng không nhắc prompt của `overviewGenerator` chỉ được tham chiếu đường dẫn tồn tại thật.

### BUG-05 (`P1`): Chế độ `node` thiếu tầng tài liệu Module/Flow & thiếu chiều gọi ngược (`called_by`)

- **Hiện tượng:** Khi hỏi Q&A câu hỏi chi tiết 1 hàm nhỏ thì trả lời khá ổn, nhưng khi hỏi về **hàm cấu trúc quan trọng hoặc luồng xử lý liên hàm** (*"ScanWorker phối hợp với AnalysisPipeline và WinnowingMatcher ra sao?"*), kết quả rời rạc hoặc bỏ sót bước.
- **Vì sao xảy ra:**
  1. Dữ liệu chỉ có **2 cực**: `overview.md` (quá tổng quát) và hàng trăm/hàng nghìn file `functions/.../*.md` rời rạc (độ dài trung vị chỉ `294` ký tự/hàm) — **thiếu hẳn tầng trung gian (Module / Feature Flow)** nối kết 5–15 hàm cốt lõi trong cùng một luồng nghiệp vụ.
  2. Trong `nodeBatchGenerator.ts`, Graph-Lookup mới bơm **chiều xuôi (`calls` — hàm này gọi ai)**, chưa bơm **chiều ngược (`called_by` — ai đang gọi hàm này)** từ `fullRepoCodeMap`. Vì thế khi viết tài liệu cho `WinnowingMatcher.Compare` hay `AiPairChecker.RunAsync`, AI không biết chúng được gọi ở chặng nào trong `ScanWorker → AnalysisPipeline`.

### BUG-06 (`P1`): Hiệu năng chậm (2h28p) do tuần tự, delay dài & model rớt Mermaid cao

- **Hiện tượng & Bằng chứng (`metrics.json`):** `duration_ms = 8.927.915 ms`, `llm_calls_count = 613`, `mermaid_valid_before_percent = 53,91%`, `dropped_mermaid_count = 153` (mất sơ đồ ngay ở các hàm trọng tâm như `Program.Main`, `AnalysisPipeline.MatchImports`, `CodeTokenizer.FindShortFunctionRegions`, `ComparePage`).
- **Vì sao xảy ra:**
  1. Cấu hình chạy mặc định `NODE_BATCH_CONCURRENCY=1` (chạy nối tiếp từng lô) + `AI_INTER_DOC_DELAY_MS=2500` (nghỉ 2,5 giây giữa mỗi lượt gọi — riêng thời gian nghỉ đã chiếm hơn 25 phút!).
  2. Ngưỡng bắt buộc vẽ Mermaid (`calls >= 2 || CC >= 3`) khá rộng nên áp lên cả hàng trăm hàm phụ ít giá trị trực quan; kết hợp model nhẹ (`deepseek-v4.1-flash`) có tỷ lệ sai cú pháp Mermaid lần đầu tới `46,1%`, buộc vòng Partial Retry phải gọi lại liên tục.

---

## Phần 4: Kiến trúc Tăng tốc 1–2 Phút (5 Thuật toán) & Lộ trình Vá lỗi

### 4.1. Luồng Pipeline Mục tiêu & So sánh Hiệu năng (Mục tiêu 45 – 90 giây)

Về mặt vật lý, một LLM nhanh sinh trung bình **`60–100 output tokens/giây`**. Nếu bắt LLM viết văn dài + vẽ Mermaid cho hàng nghìn hàm một cách tuần tự (`600.000+ output tokens`), hệ thống bắt buộc mất trên 2 giờ. Để rút thời gian toàn trình xuống **1–2 phút** mà **giữ nguyên ~85% nền tảng Structural Graph-RAG hiện có** và **không phá vỡ hợp đồng JSON với Nhóm 2.2**, hệ thống được nâng cấp theo luồng mục tiêu dưới đây:

<svg viewBox="0 0 820 270" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;display:block;margin:8px 0 12px 0;page-break-inside:avoid;break-inside:avoid;font-family:'Segoe UI','Roboto','Arial',sans-serif;">
  <defs>
    <marker id="t-arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="#1d4ed8"/>
    </marker>
    <marker id="g-arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="#16a34a"/>
    </marker>
  </defs>
  <rect x="2" y="2" width="816" height="266" rx="10" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1.2"/>
  <text x="20" y="24" font-size="10.2" font-weight="700" fill="#1e3a8a">HÌNH 4: LUỒNG PIPELINE TĂNG TỐC 1–2 PHÚT (PATCH-01 → PATCH-08) &amp; KẾT QUẢ KỲ VỌNG</text>
  <!-- Row 1: 4 Fixed Stages -->
  <rect x="18" y="38" width="180" height="84" rx="6" fill="#ecfdf5" stroke="#16a34a" stroke-width="1.3"/>
  <text x="108" y="54" text-anchor="middle" font-size="8.3" font-weight="700" fill="#166534">1. Clean Scan + Zero-LLM Short</text>
  <text x="108" y="67" text-anchor="middle" font-size="7.3" fill="#334155">Loại dataset/ · tests/ · exp/</text>
  <text x="108" y="79" text-anchor="middle" font-size="7.3" fill="#334155">~130 hàm short sinh từ AST</text>
  <rect x="28" y="90" width="160" height="22" rx="4" fill="#16a34a"/>
  <text x="108" y="104" text-anchor="middle" font-size="7.5" font-weight="700" fill="#ffffff">1.707 → ~200 hàm gọi LLM (-88%)</text>
  <line x1="198" y1="80" x2="216" y2="80" stroke="#1d4ed8" stroke-width="1.5" marker-end="url(#t-arr)"/>
  <rect x="218" y="38" width="186" height="84" rx="6" fill="#eff6ff" stroke="#2563eb" stroke-width="1.3"/>
  <text x="311" y="54" text-anchor="middle" font-size="8.3" font-weight="700" fill="#1e3a8a">2. Clean Graph &amp; RepoMap</text>
  <text x="311" y="67" text-anchor="middle" font-size="7.3" fill="#334155">C# 12 guard · Cùng ngôn ngữ</text>
  <text x="311" y="79" text-anchor="middle" font-size="7.3" fill="#334155">Skeleton 2 chiều calls + called_by</text>
  <rect x="230" y="90" width="162" height="22" rx="4" fill="#2563eb"/>
  <text x="311" y="104" text-anchor="middle" font-size="7.5" font-weight="700" fill="#ffffff">0 False Hubs · AST Mermaid 100%</text>
  <line x1="404" y1="80" x2="422" y2="80" stroke="#1d4ed8" stroke-width="1.5" marker-end="url(#t-arr)"/>
  <rect x="424" y="38" width="186" height="84" rx="6" fill="#eff6ff" stroke="#2563eb" stroke-width="1.3"/>
  <text x="517" y="54" text-anchor="middle" font-size="8.3" font-weight="700" fill="#1e3a8a">3. 2-Pass Parallel Map-Reduce</text>
  <text x="517" y="67" text-anchor="middle" font-size="7.3" fill="#334155">Concurrency 6–8 · Token-Bucket</text>
  <text x="517" y="79" text-anchor="middle" font-size="7.3" fill="#334155">Compact JSON · Prefix KV-Cache</text>
  <rect x="436" y="90" width="162" height="22" rx="4" fill="#1e3a8a"/>
  <text x="517" y="104" text-anchor="middle" font-size="7.5" font-weight="700" fill="#ffffff">613 → ~18 lượt · 45–90 giây!</text>
  <line x1="610" y1="80" x2="628" y2="80" stroke="#1d4ed8" stroke-width="1.5" marker-end="url(#t-arr)"/>
  <rect x="630" y="38" width="172" height="84" rx="6" fill="#ecfdf5" stroke="#16a34a" stroke-width="1.3"/>
  <text x="716" y="54" text-anchor="middle" font-size="8.3" font-weight="700" fill="#166534">4. Hybrid 3-Tier Output</text>
  <text x="716" y="67" text-anchor="middle" font-size="7.3" fill="#334155">Tầng 1: overview.md (Top-12 PR)</text>
  <text x="716" y="79" text-anchor="middle" font-size="7.3" fill="#334155">Tầng 2: modules/*.md (luồng)</text>
  <rect x="642" y="90" width="148" height="22" rx="4" fill="#16a34a"/>
  <text x="716" y="104" text-anchor="middle" font-size="7.5" font-weight="700" fill="#ffffff">Tầng 3: 333 functions/*.md</text>
  <!-- Row 2: Visual Comparison Bar (Before vs After) -->
  <rect x="18" y="140" width="784" height="114" rx="8" fill="#ffffff" stroke="#e2e8f0" stroke-width="1"/>
  <text x="32" y="158" font-size="8.6" font-weight="700" fill="#334155">SO SÁNH TÁC ĐỘNG DỰ KIẾN TRÊN REPO CODE-SIMILARITY-DETECTION (333 HÀM THẬT)</text>
  <!-- Col 1: Time -->
  <text x="32" y="180" font-size="8" font-weight="700" fill="#0f172a">Thời gian chạy toàn trình</text>
  <rect x="32" y="186" width="215" height="18" rx="3" fill="#dc2626"/>
  <text x="38" y="198" font-size="7.4" font-weight="700" fill="#ffffff">Trước: 148,8 phút (2h28p)</text>
  <rect x="32" y="210" width="8" height="18" rx="2" fill="#16a34a"/>
  <text x="46" y="222" font-size="7.6" font-weight="700" fill="#166534">Sau: 45–90 giây (nhanh hơn 100×)</text>
  <text x="32" y="242" font-size="7.1" fill="#64748b">~18 lô Feature · 6–8 luồng song song · 0ms sleep cứng</text>
  <!-- Col 2: Tokens -->
  <text x="292" y="180" font-size="8" font-weight="700" fill="#0f172a">Chi phí Token LLM</text>
  <rect x="292" y="186" width="215" height="18" rx="3" fill="#dc2626"/>
  <text x="298" y="198" font-size="7.4" font-weight="700" fill="#ffffff">Trước: 5.349.751 tokens</text>
  <rect x="292" y="210" width="18" height="18" rx="3" fill="#16a34a"/>
  <text x="316" y="222" font-size="7.6" font-weight="700" fill="#166534">Sau: ~0,25–0,45M (-92%)</text>
  <text x="292" y="242" font-size="7.1" fill="#64748b">Zero-LLM short + AST Mermaid + Compact JSON Pass 1</text>
  <!-- Col 3: Accuracy -->
  <text x="552" y="180" font-size="8" font-weight="700" fill="#0f172a">Độ chính xác Q&amp;A / Kiến trúc</text>
  <rect x="552" y="186" width="234" height="18" rx="3" fill="#fef2f2" stroke="#fca5a5"/>
  <text x="560" y="198" font-size="7.3" font-weight="600" fill="#991b1b">Trước: 41 link chết · 5 False Hubs · Sai Auth</text>
  <rect x="552" y="210" width="234" height="18" rx="3" fill="#ecfdf5" stroke="#16a34a"/>
  <text x="560" y="222" font-size="7.3" font-weight="700" fill="#166534">Sau: 0 link chết · 0 False Hubs · Đủ 3 tầng</text>
  <text x="552" y="242" font-size="7.1" fill="#64748b">Trả lời chuẩn cả câu hỏi kiến trúc vĩ mô &amp; hàm chi tiết</text>
</svg>

### 4.2. Năm Thuật toán & Kỹ thuật Chạy 1–2 Phút mà JSON Chuẩn & Q&A Đúng

Thay vì đập đi xây lại, kiến trúc mới là **bản nâng cấp trực tiếp trên ~85% mã nguồn Structural Graph-RAG sẵn có** (`promptGuard`, `verifier`, `Partial Retry`, `Auto-Incremental 1-hop`, `overviewGenerator`, `JobStore` giữ nguyên 100%), chỉ bổ sung 5 kỹ thuật then chốt:

1. **Thuật toán 1 — Lọc Non-Production + Zero-LLM AST Docs cho tầng `short`:**
   - Sau khi lọc `dataset/`, `tests/`, `experiments/` (`1.707 → 333` hàm thật), khoảng **35–40% (~130 hàm)** là hàm ngắn 1–4 dòng (`CC = 1`, `calls = 0`) như getter/setter, factory 1 dòng (`ChatMessage.System`, `AuthCodeStore.CodeKey`, `ApiKeys.Mask`).
   - Thay vì gửi các lô `tier: "short"` lên LLM, hệ thống dùng **Deterministic AST Doc Builder** (trích trực tiếp chữ ký, tham số, kiểu trả về, câu lệnh return từ AST) để sinh `DocItem` trong **`0 ms` và `0 token`** (0% ảo giác). Toàn dự án chỉ còn **`~190–210` hàm lõi (`core`)** thực sự cần gọi LLM.
2. **Thuật toán 2 — 2-Pass Parallel Map-Reduce kèm AST RepoMap 2 chiều (Gỡ nút thắt chờ Wave):**
   - **Điểm nghẽn cũ:** Chia `6 hàm/lô` rồi xếp tuần tự theo chiều sâu đồ thị (6–10 tầng Wave nối tiếp) khiến các lô phải chờ nhau và xé lẻ các hàm cùng một file sang nhiều lô khác nhau.
   - **Cải tiến:** Ở **Pass 0** (`< 1s`, 0 token), Tree-sitter dựng **Clean Call Graph** + **Skeleton RepoMap** gồm chữ ký và tóm tắt AST cho cả **chiều xuôi (`calls`)** lẫn **chiều ngược (`called_by`)**. Nhờ đã có sẵn Skeleton 2 chiều, **Pass 1** gom theo **Feature/File** (`12–20` hàm lõi/lô → chỉ **`~15–20` lô** cho cả repo) và **bắn song song `6–8` request cùng lúc** (`18 lô ÷ 6 luồng = 3 đợt × ~12–15s ≈ 40 giây`). Mỗi request Pass 1 trả đồng thời **tài liệu luồng Module (Tầng 2)** và **thẻ từng hàm lõi (Tầng 3)**. Cuối cùng **Pass 2** gọi đúng **1 lượt LLM (`~10–15 giây`)** sinh `overview.md` với danh sách hàm đại diện đã **sắp xếp theo PageRank giảm dần** trước khi `.slice(0, 12)` *(khắc phục lỗi dòng 837 của `nodeBatchGenerator.ts` hiện đang cắt 12 hàm lá/tiện ích đầu mảng!)*.
3. **Thuật toán 3 — AST-First Mermaid (Xóa sổ 90% lỗi Partial Retry):**
   - Với **333 hàm lẻ (`functions/*.md`)**, sơ đồ gọi hàm (`called_by → hàm hiện tại → calls`) được dựng **100% bằng thuật toán tất định từ `code_map`** (`0 token`, `0 ms`, **100% hợp lệ cú pháp**, 0% bị drop).
   - **Chỉ giao LLM vẽ Mermaid cho Tầng 2 (`modules/*.md`) và Tầng 1 (`overview.md`)** (~10–15 sơ đồ kiến trúc/luồng nghiệp vụ thật sự có giá trị thay vì ép vẽ 718 sơ đồ rời rạc).
4. **Kỹ thuật 4 — Nén Mật độ JSON Pass 1 + Prefix KV-Cache + Token-Bucket Concurrency:**
   - **Nén có chọn lọc:** Giảm văn xuôi lặp lại ở Pass 1 từ ~400 xuống **`120–150` output tokens/hàm** (giữ nguyên mật độ cao: `summary` 1–2 câu chuẩn xác, mục đích, tham số/kết quả, quy tắc nghiệp vụ chính, `called_by`/`calls`, xử lý lỗi). **Tuyệt đối KHÔNG nén `overview.md` (Pass 2)** — vì `overviewGenerator.ts` vốn chỉ tiêu thụ trường `summary` + `moduleEdges`, việc nén Pass 1 không làm yếu xương sườn `overview.md` mà còn giúp giảm nhiễu và nhanh hơn ~3×.
   - **Tắt Reasoning/Thinking thừa ở Pass 1** (`temperature = 0`, `thinkingBudget = 0/low` với Structured Outputs `responseJsonSchema`), chỉ dùng model mạnh/thinking cho Pass 2 (`overview.md`).
   - **Prefix Prompt Caching:** Đặt `system_prompt` + `RepoMap Skeleton` cố định ở đầu mọi request Pass 1 để tận dụng KV-Cache của Gemini/OpenAI/DeepSeek.
   - **Token-Bucket / Semaphore động:** Loại bỏ `AI_INTER_DOC_DELAY_MS=2500` ngủ cứng; chỉ tự giảm tốc khi thực sự dính `429` và hỗ trợ rải song song qua pool nhiều provider/key (`Gemini`, `Groq`, `OpenRouter`).
5. **Kiến trúc 5 — Hybrid 3-Tier Docs (Giữ nguyên 100% hợp đồng `DocItem` với Nhóm 2.2):**

<svg viewBox="0 0 820 310" xmlns="http://www.w3.org/2000/svg" style="width:100%;height:auto;display:block;margin:4px 0 6px 0;page-break-inside:avoid;break-inside:avoid;font-family:'Segoe UI','Roboto','Arial',sans-serif;">
  <defs>
    <marker id="h5-blue" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="#1d4ed8"/>
    </marker>
    <marker id="h5-green" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="#16a34a"/>
    </marker>
  </defs>
  <rect x="2" y="2" width="816" height="306" rx="10" fill="#f8fafc" stroke="#cbd5e1" stroke-width="1.2"/>
  <text x="20" y="24" font-size="10.2" font-weight="700" fill="#1e3a8a">HÌNH 5: KIẾN TRÚC 2-PASS PARALLEL MAP-REDUCE &amp; HYBRID 3-TIER DOCS (45 – 90 GIÂY)</text>
  <!-- Left Column: 2-Pass Engine -->
  <rect x="18" y="38" width="446" height="256" rx="8" fill="#ffffff" stroke="#93c5fd" stroke-width="1.2"/>
  <rect x="18" y="38" width="446" height="22" rx="7" fill="#eff6ff"/>
  <text x="30" y="53" font-size="8.4" font-weight="700" fill="#1e3a8a">LUỒNG CHẠY 2-PASS PARALLEL MAP-REDUCE (NÂNG CẤP TRÊN GRAPH-RAG)</text>
  <!-- Pass 0 -->
  <rect x="30" y="68" width="422" height="48" rx="5" fill="#ecfdf5" stroke="#16a34a" stroke-width="1.1"/>
  <text x="42" y="83" font-size="8.2" font-weight="700" fill="#166534">PASS 0 — Tĩnh 100% (&lt; 1 giây · 0 token)</text>
  <text x="42" y="96" font-size="7.4" fill="#334155">• Clean Scanner (333 hàm src/) + Clean Call Graph + Skeleton RepoMap (calls &amp; called_by)</text>
  <text x="42" y="108" font-size="7.4" fill="#334155">• Sinh sẵn ~130 hàm short từ AST + Sơ đồ Mermaid gọi hàm cho 333 hàm lẻ</text>
  <line x1="241" y1="116" x2="241" y2="132" stroke="#1d4ed8" stroke-width="1.5" marker-end="url(#h5-blue)"/>
  <!-- Pass 1 -->
  <rect x="30" y="134" width="422" height="76" rx="5" fill="#eff6ff" stroke="#2563eb" stroke-width="1.2"/>
  <text x="42" y="149" font-size="8.2" font-weight="700" fill="#1e3a8a">PASS 1 — Parallel Feature Map (35–45 giây · 6–8 luồng song song)</text>
  <text x="42" y="162" font-size="7.4" fill="#334155">• Gom ~200 hàm lõi thành ~15–20 lô theo Feature/File · Bơm Prefix RepoMap (KV-Cache)</text>
  <rect x="42" y="170" width="124" height="30" rx="4" fill="#2563eb"/>
  <text x="104" y="183" text-anchor="middle" font-size="7.5" font-weight="700" fill="#ffffff">Worker 1..3</text>
  <text x="104" y="194" text-anchor="middle" font-size="6.9" fill="#dbeafe">Auth · Account · Portal</text>
  <rect x="178" y="170" width="126" height="30" rx="4" fill="#2563eb"/>
  <text x="241" y="183" text-anchor="middle" font-size="7.5" font-weight="700" fill="#ffffff">Worker 4..6</text>
  <text x="241" y="194" text-anchor="middle" font-size="6.9" fill="#dbeafe">Scan · Pipeline · Match</text>
  <rect x="316" y="170" width="124" height="30" rx="4" fill="#2563eb"/>
  <text x="378" y="183" text-anchor="middle" font-size="7.5" font-weight="700" fill="#ffffff">Worker 7..8</text>
  <text x="378" y="194" text-anchor="middle" font-size="6.9" fill="#dbeafe">AIHarness · Frontend</text>
  <line x1="241" y1="210" x2="241" y2="226" stroke="#1d4ed8" stroke-width="1.5" marker-end="url(#h5-blue)"/>
  <!-- Pass 2 -->
  <rect x="30" y="228" width="422" height="54" rx="5" fill="#1e3a8a"/>
  <text x="42" y="244" font-size="8.2" font-weight="700" fill="#ffffff">PASS 2 — Overview Reduce (10–15 giây · đúng 1 request model mạnh)</text>
  <text x="42" y="258" font-size="7.4" fill="#dbeafe">• Sort Top-12 hàm PageRank cao nhất mỗi cụm + Clean moduleEdges → sinh overview.md đầy đủ</text>
  <text x="42" y="271" font-size="7.4" fill="#fde68a">• Giữ nguyên Verifier + PromptGuard SEC-01/02 + Partial Retry + Auto-Incremental 1-hop</text>
  <!-- Connector Left -> Right -->
  <line x1="464" y1="168" x2="486" y2="168" stroke="#16a34a" stroke-width="1.8" marker-end="url(#h5-green)"/>
  <!-- Right Column: Hybrid 3-Tier Output -->
  <rect x="488" y="38" width="314" height="256" rx="8" fill="#ffffff" stroke="#86efac" stroke-width="1.2"/>
  <rect x="488" y="38" width="314" height="22" rx="7" fill="#ecfdf5"/>
  <text x="500" y="53" font-size="8.4" font-weight="700" fill="#166534">OUTPUT: HYBRID 3-TIER DOCS (documents[])</text>
  <!-- Tier 1 -->
  <rect x="500" y="68" width="290" height="58" rx="5" fill="#1e3a8a"/>
  <text x="512" y="84" font-size="8.3" font-weight="700" fill="#ffffff">TẦNG 1: overview.md (1 file — Không nén)</text>
  <text x="512" y="98" font-size="7.3" fill="#dbeafe">• Kiến trúc tổng thể + Sơ đồ liên phân hệ sạch</text>
  <text x="512" y="111" font-size="7.3" fill="#fde68a">• Hỏi vĩ mô: "Hệ thống gồm phần nào, nối ra sao?"</text>
  <line x1="645" y1="126" x2="645" y2="140" stroke="#16a34a" stroke-width="1.5" marker-end="url(#h5-green)"/>
  <!-- Tier 2 -->
  <rect x="500" y="142" width="290" height="62" rx="5" fill="#eff6ff" stroke="#2563eb" stroke-width="1.2"/>
  <text x="512" y="158" font-size="8.3" font-weight="700" fill="#1e3a8a">TẦNG 2: modules/*.md (~8–15 file luồng)</text>
  <text x="512" y="172" font-size="7.3" fill="#334155">• Luồng đầu-cuối các hàm lõi + 1 Mermaid/module</text>
  <text x="512" y="184" font-size="7.3" fill="#334155">• Sinh chung ở Pass 1 (0 request thừa · 0 link chết)</text>
  <text x="512" y="196" font-size="7.3" fill="#1d4ed8">• Hỏi cấu trúc: "ScanWorker → Pipeline chạy thế nào?"</text>
  <line x1="645" y1="204" x2="645" y2="218" stroke="#16a34a" stroke-width="1.5" marker-end="url(#h5-green)"/>
  <!-- Tier 3 -->
  <rect x="500" y="220" width="290" height="62" rx="5" fill="#ecfdf5" stroke="#16a34a" stroke-width="1.2"/>
  <text x="512" y="236" font-size="8.3" font-weight="700" fill="#166534">TẦNG 3: functions/.../*.md (333 thẻ 1-1)</text>
  <text x="512" y="250" font-size="7.3" fill="#334155">• Compact 120–150 tok/hàm lõi + 0 tok hàm short</text>
  <text x="512" y="262" font-size="7.3" fill="#334155">• Đủ 2 chiều called_by &amp; calls + AST Mermaid 100%</text>
  <text x="512" y="274" font-size="7.3" fill="#15803d">• Hỏi vi mô &amp; Doc-Drift: chính xác tới từng dòng mã</text>
</svg>

### 4.3. Danh mục Các Hạng mục Vá & Nâng cấp Chi tiết (Ưu tiên P0 → P1)

| Mã | Hạng mục vá lỗi & nâng cấp | Tệp mã nguồn cần sửa | Chi tiết kỹ thuật triển khai | Mức độ |
| :---: | :--- | :--- | :--- | :---: |
| **PATCH-01** | **Lọc thư mục non-production khi quét repo** | `src/parser/scanner.ts` | Thêm vào `IGNORED_DIRS`: `dataset`, `datasets`, `experiments`, `tests`, `test`, `__tests__`, `examples`, `example`, `samples`, `fixtures`, `benchmarks`, `benchmark`, `testdata`, `mocks`, `__mocks__`. Bổ sung đọc `.docignore` và biến môi trường `IGNORED_SCAN_DIRS`. | P0 |
| **PATCH-02** | **Làm sạch Call Graph (chống cạnh giả & chéo ngôn ngữ)** | `src/parser/callGraph.ts` | (1) Ràng buộc **cùng họ ngôn ngữ** ở Tầng 4 & Tầng 5 (`ts/tsx/js` không nối sang `.cs/.py/.cpp`); (2) Khi `isNewCall = true` (`new List<T>()`), chỉ khớp constructor/class, **không rơi xuống method thường** ở Tầng 5; (3) Chuẩn hóa kiểm tra `COMMON_BUILTIN_METHODS` theo **case-insensitive** và bổ sung nhóm built-in .NET/Java/TS (`list`, `dictionary`, `hashset`, `map`, `set`, `error`, `split`, `parse`, `trim`, `zip`, `fill`, `start`, `stop`, `read`, `write`, `format`, `task`, `span`, `range`, `any`, `first`, `last`, `orderby`, `groupby`). | P0 |
| **PATCH-03** | **Sửa Parser C# cho Primary Constructor (C# 12)** | `src/parser/languages/csharp.ts` | Khi duyệt `class_declaration` / `struct_declaration` / `record_declaration`, nếu `node.hasError` hoặc `nameNode` nghi sai, trích tên class trực tiếp từ phần đầu `node.text` bằng regex `/\b(?:class\|struct\|record(?:\s+(?:class\|struct))?)\s+([A-Za-z_][A-Za-z0-9_]*)/`. Đảm bảo `AuthController` không bao giờ bị nhận nhầm thành `ILogger`. | P0 |
| **PATCH-04** | **Xuất Hybrid 3-Tier Docs & Top-12 PageRank Rollup** | `src/ai_harness/overviewGenerator.ts`, `src/ai_harness/nodeBatchGenerator.ts`, `src/api/jobQueue.ts` | Đưa các tài liệu cấp phân hệ (`modules/*.md` có luồng đầu-cuối + 1 Mermaid/module) vào mảng `documents[]` cùng `overview.md` và `functions/.../*.md` (0 link chết). Trong `buildFeatureRollupDocs()`, **sắp xếp `items` theo PageRank giảm dần** trước `.slice(0, 12)` để xương sườn `overview.md` luôn chứa đúng 12 hàm cấu trúc quan trọng nhất mỗi cụm. | P0 |
| **PATCH-05** | **Zero-LLM AST Short & AST Mermaid** | `src/ai_harness/nodeBatchGenerator.ts`, `src/ai_harness/tools/checkMermaid.ts` | (1) Lô `tier: "short"` sinh trực tiếp `DocItem` từ AST (`0 token, 0 ms`); (2) Mọi hàm lẻ ở Tầng 3 dựng sơ đồ Mermaid gọi hàm (`called_by → fn → calls`) từ `code_map` (`0 token`, **100% đúng cú pháp**), chỉ giao LLM vẽ Mermaid cho Tầng 2 (`modules/*.md`) & Tầng 1 (`overview.md`). | P0 |
| **PATCH-06** | **2-Pass Parallel Map-Reduce & RepoMap** | `src/ai_harness/nodeBatchGenerator.ts`, `src/ai_harness/prompts/node_batch_core_prompt.txt` | Bơm sẵn **AST Skeleton 2 chiều (`calls` + `called_by`)** vào `buildCrossBatchContext()`; gom lô theo Feature/File (`12–20` hàm lõi/lô) và bắn song song `6–8` luồng ở Pass 1 (trả đồng thời Tầng 2 + Tầng 3). Hỗ trợ cờ `NODE_FAST_MODE=true/false`. | P1 |
| **PATCH-07** | **Nén JSON Pass 1 + Prefix KV-Cache** | `src/ai_harness/prompts/node_batch_core_prompt.txt`, `src/ai_harness/schema.ts` | Rút gọn output Pass 1 xuống `120–150` tokens/hàm (`summary`, quy tắc nghiệp vụ, `calls`/`called_by`, lỗi — **không nén `overview.md`**); cố định prefix `system_prompt + RepoMap` đầu mỗi request để hit KV-Cache. | P1 |
| **PATCH-08** | **Token-Bucket & Phân tầng Model** | `src/ai_harness/llmClient.ts`, `.env` | Thay `AI_INTER_DOC_DELAY_MS=2500` bằng **Token-Bucket / Semaphore động** (`NODE_BATCH_CONCURRENCY=6..8`, tự hạ khi `429`); tắt thinking thừa ở Pass 1 (`thinkingBudget=0/low`); tách `LLM_OVERVIEW_MODEL` & hỗ trợ pool nhiều provider/key. | P1 |

## Phần 5: Bộ Tiêu chí Kiểm chứng & Test Hồi quy (Verification Checklist)

Sau khi áp dụng **PATCH-01 → PATCH-08**, chạy test Vitest và chạy lại `code-similarity-detection` theo 7 tiêu chí:

| STT | Hạng mục kiểm chứng | Điều kiện đạt (Acceptance Criteria) | Trạng thái | Mức độ |
| :---: | :--- | :--- | :---: | :---: |
| **1** | **Unit Test `scanner.ts` (PATCH-01)** | Trả về **0 file** thuộc `dataset/`, `experiments/`, `tests/`; tổng node quanh `~333` trong `src/`. | Pending | P0 |
| **2** | **Unit Test `csharp.ts` (PATCH-03)** | Parse C# 12 Primary Constructor `AuthController(..., ILogger<AuthController>)` ra đúng `AuthController.Login`, 0 `ILogger.*`. | Pending | P0 |
| **3** | **Unit Test `callGraph.ts` (PATCH-02)** | `new List<T>()` không nối `AnalysisController.List`; `str.Split()` không nối `EmptySubmissionChecker.Split`; 0 cạnh `.ts`/`.tsx` → `.cs`/`.py`. | Pending | P0 |
| **4** | **Zero-LLM Short & AST Mermaid (PATCH-05)** | 100% hàm `short` sinh trong `0 ms` (`0 token`); 100% Mermaid hàm lẻ từ `code_map` đạt `mermaid.parse()` lượt đầu (`0` dropped). | Pending | P0 |
| **5** | **Hybrid 3-Tier & `overview.md` (PATCH-04)** | Đủ 3 tầng (`overview.md` + `modules/*.md` + `functions/*.md`), **0 link chết**, Top-12 theo PageRank giảm dần, sạch `Claude/Grok L0–L4`. | Pending | P0 |
| **6** | **Benchmark Tốc độ 1–2 Phút (PATCH-06..08)** | Thời gian giảm từ `2h28p` xuống **<= 2 phút (`45–90 giây`)**; tổng **`<= 25` lượt LLM**; **`< 500.000 tokens`** (`-90%+`). | Pending | P1 |
| **7** | **Kiểm thử Q&A End-to-End (Nhóm 2.2)** | 6 câu hỏi đủ 3 tầng (*tổng quan*, *luồng `ScanWorker → AnalysisPipeline → WinnowingMatcher → AiPairChecker`*, *`AuthController`*, *`Compare`*) trả lời đúng kèm `source_node_ids`. | Pending | P0 |
