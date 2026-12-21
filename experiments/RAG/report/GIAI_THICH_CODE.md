# Giải thích code phần RAG từ 06/12 đến 20/12/2026

> **Phạm vi:** các thay đổi liên quan tới chế độ sinh tài liệu theo từng hàm (`DOC_GRANULARITY=node`) và phần Graph-Lookup, từ PR #19 (06/12) đến `main` tại `634d661` (20/12, sau khi merge PR #26–#30).<br>
> **Số dòng trong link** lấy theo `634d661`.<br>
> **Bản giải thích lần đầu (chỉ PR #19):** [history/GIAI_THICH_CODE.md](history/GIAI_THICH_CODE.md)<br>
> **Số liệu đo:** [BAO_CAO_NGAN.md](BAO_CAO_NGAN.md), [BAO_CAO_DAY_DU.md](BAO_CAO_DAY_DU.md)

## 1. Tóm tắt theo thời gian

| Ngày | Commit / PR | Người làm | Phần liên quan tới RAG | Xem mục |
| :--- | :--- | :--- | :--- | :--- |
| 06/12 | `ad64071`, `5d2f754`, `fdcc14b` (PR #19) | BinhLN1105 | Tạo chế độ `node`: chia lô theo thứ tự Tô-pô, Graph-Lookup, Partial Retry; nối vào pipeline | 2 |
| 07/12 | `baa4ebf` | duykhanh465 | SEC-01/SEC-02: bọc mã nguồn và ngữ cảnh Graph-Lookup trong thẻ "không tin cậy", lọc đầu ra; thêm `sortNodesBottomUp` | 4, 8 |
| 09/12 | `25b7bc4` (PR #22) | duykhanh465 | Rút gọn prompt v3 của `module`; cắt bớt hàm quá dài khi đọc mã nguồn | 12 |
| 09/12 | `6c69546` (PR #21) | LeMinhSang2k5 | Escape toàn bộ `<` `>` trong markdown đầu ra | 8.3 |
| 09/12 | `cdb33b9`, `2cce860` (PR #24) | BinhLN1105 | Cờ `require_mermaid`, dừng khi lỗi 401/403, `LLM_TEMPERATURE`, ghép tiền tố route; gom lô từ dưới lên, gộp lô nhỏ, model Gemini dự phòng | 3, 5, 9, 13 |
| 10/12 | `921b63b` (PR #26) | Minh Sang | Sửa các lỗi trong báo cáo đo trên `8b15cb6`: gọi Gemini hai lần, Partial Retry gửi lại cả lô, lỗi 429, kiểm tra `summary`, tỷ lệ Mermaid, escape trong code span, kiểm tra schema theo từng item | 5, 6, 7, 8.3, 9 |
| 14/12 | `1466266`, `0c1cf8e` (PR #27, KAN-26) | BinhLN1105 | `granularity` theo từng request và cache job theo commit; thêm Groq, OpenRouter và tự chuyển nhà cung cấp | 10.3, 9.4 |
| 17/12 | `ddadf08` (PR #28) | BinhLN1105 | **Tự sửa Mermaid** (`autoFixMermaidSyntax`), tách cụm quá lớn trong overview, ngưỡng 429 còn 20%, SEC-08 | 5.3, 9.2, 11 |
| 17/12 | `7b22be1`, `084e952`, `0f1f12b` (PR #28) | BinhLN1105 | **Chạy song song theo làn sóng Tô-pô**, **tái dùng tài liệu cũ** khi commit đổi, tách prompt `core`/`short` | 3.4, 10.1, 10.2 |
| 17–19/12 | `b056d46`, `fed1be6`, `5d857b4`, `c8dc03c` (PR #28) | BinhLN1105 | Docker, `/health`, Swagger; preview có cây thư mục và link Calls/Called by; `progress` trong `GET /jobs/:id`; ETag 304 | 10.4 |
| 20/12 | `4572cde` (PR #29, KAN-28) | Minh Sang | **Tài liệu còn tên bịa sau retry bị thay bằng bản tĩnh**, `path` không trùng, đếm tên bịa đúng hơn, `truncated_nodes_count`, nhận diện framework bỏ qua thư mục ví dụ, graceful shutdown | 3.3, 6.3, 7.2, 10.4 |
| 20/12 | `8ab6d98` (PR #30) | BinhLN1105 | `stop_grace_period` của Docker (không đổi code RAG) | – |

PR #23, #25 và `c99b570` (trong PR #26) là báo cáo đo, không đổi code chạy. PR #31 (KAN-29: gzip, dọn dữ liệu cũ, tối ưu parser) đang mở và không thuộc phần RAG.

**Vài từ dùng trong bài**

- **node**: một hàm hoặc phương thức. Mỗi node có mã `node_id`.
- **`code_map`**: danh sách mọi node, gồm tên, file, dòng bắt đầu và kết thúc, và `calls` (các hàm mà nó gọi).
- **Lô (batch)**: nhóm hàm được gửi cho AI trong một lần hỏi.
- **Làn sóng (wave)**: nhóm các lô không phụ thuộc nhau, có thể chạy cùng lúc.
- **Hàm lá**: hàm không gọi hàm nội bộ nào khác.
- **Graph-Lookup**: phần "RAG" của dự án. Hệ thống không dùng embedding mà tra đồ thị gọi hàm, rồi lấy câu tóm tắt của hàm con đã viết trước để đưa vào prompt của hàm cha.

---

## 2. Luồng chạy hiện tại khi `DOC_GRANULARITY=node`

Pipeline gọi vào chế độ này ở [jobQueue.ts:1433](../../../src/api/jobQueue.ts#L1433). Hàm chính là [`generateNodeDocsInBatches`](../../../src/ai_harness/nodeBatchGenerator.ts#L868).

```mermaid
flowchart TD
  A["processRealJob: có code_map"] --> R{"Có job done của commit cũ?"}
  R -->|"Có"| R1["planIncrementalNodeReuse: giữ tài liệu hàm không đổi, chỉ viết lại hàm đổi và hàm gọi nó"]
  R -->|"Không"| B
  R1 --> B["planTopologicalNodeBatches: chia lô"]
  B --> B1["sortNodesBottomUp, gộp lô nhỏ, cắt theo MAX_AI_NODE_BATCHES, xếp bằng Kahn"]
  B1 --> W["groupBatchesIntoTopologicalWaves: chia làn sóng"]
  W --> C["Mỗi lô: đọc mã nguồn, dựng Graph-Lookup (retry: chỉ hàm còn lỗi)"]
  C --> E["Prompt core hoặc short, 1 request kèm JSON Schema"]
  E --> F{"LLMClient.generate (Gemini, rồi Groq/OpenRouter nếu cấu hình)"}
  F -->|"Lỗi 401/403"| X["Dừng cả job"]
  F -->|"Có kết quả"| G0["autoFixMermaidSyntax (0 token)"]
  G0 --> G{"Từng item: đúng schema, không bịa tên, không rò prompt, sơ đồ đúng, summary sạch?"}
  G -->|"Đạt"| H["Lưu tài liệu, lưu summary vào summaryCache"]
  G -->|"Lỗi, còn lượt"| C
  G -->|"Hết lượt"| I["Tài liệu bẩn: thay bằng bản tĩnh. Sơ đồ hỏng: bỏ. Summary bẩn: bản tĩnh"]
  I --> Q{"Hơn 20% số hàm phải dùng khung mẫu vì 429?"}
  Q -->|"Có"| Y["Dừng job: LLM_QUOTA_EXCEEDED"]
  Q -->|"Không"| J["Hết làn sóng thì sang làn sóng kế tiếp"]
  H --> J
  J -->|"Còn"| C
  J -->|"Hết"| K["buildFeatureRollupDocs (tách cụm lớn) để viết overview.md"]
```

**So với 06/12, có những thay đổi chính sau:**

1. Thứ tự hàm trong lô và cách gom lô đã khác. Từ 17/12, các lô cùng tầng có thể chạy song song (mục 3).
2. Mã nguồn và tóm tắt được bọc trong thẻ `<untrusted_source_code>`. Từ #26, tóm tắt còn được kiểm tra tên bịa (mục 4).
3. Có cờ `require_mermaid` cho từng hàm, tỷ lệ Mermaid được tính đúng mẫu số (#26), và từ 17/12 sơ đồ được tự sửa bằng code trước khi kiểm tra (mục 5).
4. Mỗi lần gọi chỉ còn 1 request kèm JSON Schema (#26, mục 9.3).
5. Lượt retry chỉ gửi các hàm còn lỗi, mỗi item được kiểm tra schema riêng (#26), và từ #29 tài liệu vẫn bẩn sau retry bị thay bằng bản tĩnh (mục 6, 7).
6. Lỗi 401/403 dừng cả job ngay. Lỗi 429 dừng job khi làm hơn 20% số hàm phải dùng khung mẫu (#26 đặt 50%, `ddadf08` hạ còn 20%; mục 9.2).
7. Từ 17/12, job có thể tái dùng tài liệu của commit cũ, nên chỉ viết lại những hàm bị ảnh hưởng (mục 10.1).

---

## 3. Chia lô: từ dưới lên, gộp lô nhỏ, chạy theo làn sóng

Hàm chính: [`planTopologicalNodeBatches`](../../../src/ai_harness/nodeBatchGenerator.ts#L266).

**Kết quả đo được:**

- Số lô trên TodoAppCloud giảm từ 39 xuống 32, trên monorepo từ 26 xuống 18.
- 239/239 lời gọi giữa hai lô khác nhau có hàm con được viết trước (lúc đầu là 202/220).

### 3.1. Sắp xếp từ dưới lên (`baa4ebf`, dùng từ `2cce860`)

**[`sortNodesBottomUp(codeMap)`](../../../src/parser/graphMetrics.ts#L283)** (file `graphMetrics.ts`)

- Sắp mọi hàm của repo theo thứ tự: hàm lá, rồi hàm gọi hàm lá, rồi tầng trên nữa.
- Trả về `orderedNodeIds`, `leafNodeIds` và các vòng gọi phát hiện được: đệ quy trực tiếp `A → A` hoặc gọi vòng `A → B → A`.
- Vòng gọi được phát hiện bằng thuật toán Tarjan (`findRemainingSccs`) để không bị treo.

**Bộ so sánh [`byBottomUpAndLocation`](../../../src/ai_harness/nodeBatchGenerator.ts#L313)** xếp hàm lá trước, rồi theo thứ hạng từ dưới lên, cuối cùng mới theo file và số dòng. Nhờ vậy, khi cắt thành lô 6 hàm (`core`) hoặc 15 hàm (`short`), hàm con thường rơi vào lô sớm hơn hàm cha.

### 3.2. Gộp lô nhỏ (`2cce860`)

| Bước | Điều kiện | Kết quả | Dòng |
| :--- | :--- | :--- | :--- |
| Gộp hàm `short` | Một tính năng có ít hơn nửa lô hàm ngắn (dưới 8 hàm) | Gom chung với hàm ngắn của tính năng khác vào lô `Short Utilities (...)` | [L398](../../../src/ai_harness/nodeBatchGenerator.ts#L398) |
| Gộp lô `core` 1–2 hàm | Repo có hơn 20 lô | Ghép các lô nhỏ **không gọi trực tiếp lẫn nhau** vào lô `Core Modules (...)`, tối đa 6 hàm | [L450](../../../src/ai_harness/nodeBatchGenerator.ts#L450) |

- **Giữ tính năng gốc:** lô gộp ghi lại `nodeFeatureKeys`, nên `overview.md` vẫn gom tài liệu đúng tính năng.
- **Không gộp hàm gọi nhau:** nếu hàm con nằm cùng lô với hàm cha thì hàm cha sẽ không có sẵn tóm tắt của hàm con.

### 3.3. Giới hạn số lô và thứ tự chạy

- **Khi vượt `MAX_AI_NODE_BATCHES`** ([L461](../../../src/ai_harness/nodeBatchGenerator.ts#L461)): giữ trước các lô `core` có PageRank cao. Lô bị loại **không có tài liệu**. Trên TodoAppCloud cần 32/40 lô.
- **#29 thêm cảnh báo** ([L903](../../../src/ai_harness/nodeBatchGenerator.ts#L903)): số hàm bị cắt được đếm vào `truncatedNodesCount`, ghi log và lưu thành `truncated_nodes_count` trong `metrics.json` và `metadata`. Giới hạn 40 lô không đổi.
- **Thứ tự chạy** ([L495](../../../src/ai_harness/nodeBatchGenerator.ts#L495)): thuật toán Kahn. Nếu lô A gọi hàm trong lô B thì B chạy trước A. Nếu các lô gọi vòng nhau, chọn lô còn chờ ít nhất.

### 3.4. Chạy song song theo làn sóng Tô-pô (`7b22be1`)

Trước đây các lô luôn chạy lần lượt từng lô một. Giờ:

1. **[`groupBatchesIntoTopologicalWaves`](../../../src/ai_harness/nodeBatchGenerator.ts#L543)** chia các lô đã xếp thành làn sóng. Lô nào chỉ phụ thuộc vào lô của các làn sóng trước thì vào cùng một làn sóng. Gọi tại [L913](../../../src/ai_harness/nodeBatchGenerator.ts#L913).
2. **[`resolveBatchConcurrency`](../../../src/ai_harness/nodeBatchGenerator.ts#L607)** đọc `NODE_BATCH_CONCURRENCY`, giới hạn trong 1–5, **mặc định 1**.
3. **Thực thi** ([L1461](../../../src/ai_harness/nodeBatchGenerator.ts#L1461)): mỗi làn sóng được cắt thành nhóm `effectiveConcurrency` lô và chạy bằng `Promise.all`. Vì các lô trong một làn sóng không phụ thuộc nhau, hàm cha vẫn luôn có tóm tắt của hàm con.
4. **Tự hạ tốc độ khi gặp 429** ([L1504](../../../src/ai_harness/nodeBatchGenerator.ts#L1504)): nếu một nhóm gặp lỗi quota, `effectiveConcurrency` bị hạ về 1 cho phần còn lại của job.

Với giá trị mặc định 1, thứ tự chạy giống hệt trước. **Lần đo 21/12 đặt giá trị này bằng 1, nên chưa có số liệu về tốc độ khi chạy song song.**

---

## 4. Graph-Lookup: lấy ngữ cảnh hàm liên quan

**[`buildCrossBatchContext(...)`](../../../src/ai_harness/nodeBatchGenerator.ts#L639)**

- Tìm mọi hàm **ngoài lô** mà các hàm trong lô gọi tới.
- Hàm nào đã có trong `summaryCache` thì dùng câu tóm tắt. Chưa có thì đọc 3 dòng đầu của hàm bằng [`readFunctionSignatureSnippet`](../../../src/ai_harness/nodeBatchGenerator.ts#L617).
- **`baa4ebf`:** cả danh sách được bọc trong `<untrusted_source_code file="cross_batch_context">`.
- **#26:** ở lượt retry, ngữ cảnh chỉ được dựng cho các hàm còn lỗi (mục 6).
- **`084e952`:** `summaryCache` có thể được nạp sẵn từ job cũ qua `initialSummaryCache` ([L893](../../../src/ai_harness/nodeBatchGenerator.ts#L893)). Nhờ vậy, khi chỉ viết lại một phần repo, hàm cha vẫn có tóm tắt của hàm con không bị viết lại (mục 10.1).

Ví dụ thật từ lượt đo:

```text
=== NGỮ CẢNH HÀM LIÊN QUAN NGOÀI LÔ (GRAPH-LOOKUP) ===
<untrusted_source_code file="cross_batch_context">
- fn_server_models_user_user_schema_compare_password | userSchema.comparePassword (server/models/User.js): So sánh mật khẩu dạng văn bản thuần túy với mật khẩu đã mã hóa của người dùng.
- fn_server_routes_auth_sign_token | signToken (server/routes/auth.js): Ký và tạo JSON Web Token (JWT) cho mã định danh người dùng.
</untrusted_source_code>
```

### 4.1. Câu tóm tắt trước khi vào `summaryCache`

Tóm tắt do AI viết sẽ được đưa vào prompt của các lô sau. Nếu tóm tắt chứa câu lệnh độc hoặc tên bịa, lỗi đó sẽ lan sang hàm cha ("second-order prompt injection"). Vì vậy tóm tắt phải qua ba lớp:

| Lớp | Từ | Làm gì | Dòng |
| :--- | :--- | :--- | :--- |
| Làm sạch | `baa4ebf` | `sanitizeMarkdownOutput` lọc XSS, rồi `sanitizeUntrustedSourceCode` xoá câu lệnh tiêm prompt | [L1222](../../../src/ai_harness/nodeBatchGenerator.ts#L1222) |
| Kiểm tra | #26 | [`findHallucinatedSymbolsInText`](../../../src/ai_harness/verifier.ts#L208) tìm tên trong backtick không có trong `code_map` hay mã nguồn; `detectOutputPromptLeakage` tìm dấu hiệu rò rỉ. Có lỗi thì hàm đó được hỏi lại | [L1253](../../../src/ai_harness/nodeBatchGenerator.ts#L1253) |
| Dự phòng | #26 | Hết lượt retry mà tóm tắt vẫn bẩn thì cache dùng tóm tắt tĩnh | [L1388](../../../src/ai_harness/nodeBatchGenerator.ts#L1388) |

**Mô phỏng:** cài 1 tên bịa vào tóm tắt của một hàm lá có 2 hàm gọi nó. Ở `8b15cb6`, tên bịa lan vào prompt của cả 2 hàm cha. Từ #26, không prompt Graph-Lookup nào bị nhiễm.

### 4.2. Đọc mã nguồn của lô

[`doc_nhieu_ma_nguon_ham`](../../../src/ai_harness/tools/readSource.ts#L100) đọc tối đa 25 hàm. Mỗi hàm được bọc thẻ `<untrusted_source_code file=... lines=...>`. Từ #22, hàm quá dài được rút gọn bằng [`truncateLongFunctionSnippet`](../../../src/ai_harness/tools/readSource.ts#L15): dài hơn 200 dòng thì giữ 140 dòng đầu và 60 dòng cuối; dài hơn 12.000 ký tự thì giữ 70% đầu và 25% cuối.

---

## 5. Sơ đồ Mermaid: `require_mermaid`, tỷ lệ đúng, tự sửa

### 5.1. Code quyết định hàm nào phải có sơ đồ (`cdb33b9`)

[`shouldRequireMermaidDiagram(node, complexity)`](../../../src/ai_harness/nodeBatchGenerator.ts#L188):

- Hàm `short`: luôn `false`.
- Hàm `core`: `true` khi được gọi từ 2 hàm khác trở lên, **hoặc** có độ phức tạp nhánh từ 3.

Cờ này được dùng ở ba chỗ:

1. **Gửi cho AI** ([L1034](../../../src/ai_harness/nodeBatchGenerator.ts#L1034)): mỗi hàm trong danh sách có thêm `cyclomatic_complexity` và `require_mermaid`.
2. **Ép kết quả** ([L1205](../../../src/ai_harness/nodeBatchGenerator.ts#L1205)): nếu `require_mermaid = false`, code luôn đặt `mermaid_diagram = null`.
3. **Kiểm tra:** nếu `require_mermaid = true` mà AI để `null` hoặc sơ đồ sai, hàm đó được hỏi lại.

### 5.2. Tính đúng tỷ lệ Mermaid (#26)

Trước #26, mọi tài liệu đều được đếm vào mẫu số (kể cả tài liệu không cần sơ đồ), và sơ đồ bị bỏ vẫn được ghi là hợp lệ. Pipeline báo 92% trong khi đo lại chỉ được 86%.

- [`MetricsTracker.recordDocumentCheck`](../../../src/ai_harness/metrics.ts#L39) có cờ `hasDiagram`. Chỉ hàm có `require_mermaid = true` mới được đếm vào `diagramsChecked`.
- Sơ đồ bị bỏ được ghi `validAfterRetry: false` và cộng vào `dropped_mermaid_count`.

### 5.3. Tự sửa sơ đồ bằng code (`ddadf08`)

PR #26 tắt công cụ ở `node`, nên AI không còn tự gọi `kiem_tra_cu_phap_so_do` trước khi trả lời. Lỗi phổ biến nhất là nhãn có `()` mà không bọc nháy, ví dụ `E[Try JSON.parse(raw)]`. Mỗi lỗi như vậy tốn một lượt retry, và hết lượt thì sơ đồ bị bỏ.

[`autoFixMermaidSyntax`](../../../src/ai_harness/tools/checkMermaid.ts#L188) sửa các lỗi này mà không gọi AI:

- Gỡ rào ```` ```mermaid ```` và ký tự NBSP.
- Với `flowchart`/`graph`: [`repairFlowchartLine`](../../../src/ai_harness/tools/checkMermaid.ts#L58) và [`quoteFlowchartLabelIfNeeded`](../../../src/ai_harness/tools/checkMermaid.ts#L45) bọc nháy kép quanh nhãn nút hoặc nhãn cạnh có chứa một trong các ký tự `( ) : / , < > & ; { } [ ] "`.
- Đổi nút tên `end` (từ khoá của Mermaid) thành `endNode`.
- **Cố ý không sửa** mũi tên sai như `->` hay cấu trúc hỏng, để không che lỗi thật.

Hàm này chạy ở ba chỗ, ngay trước khi kiểm tra bằng `mermaid.parse()`:

| Chế độ | Dòng |
| :--- | :--- |
| `node` | [nodeBatchGenerator.ts:1206-1209](../../../src/ai_harness/nodeBatchGenerator.ts#L1206-L1209) |
| `module` (vòng tự kiểm tra) | [verifier.ts:420](../../../src/ai_harness/verifier.ts#L420) |
| Overview | [overviewGenerator.ts:437](../../../src/ai_harness/overviewGenerator.ts#L437) |

**Kết quả đo** (Todo, `node`, so với PR #26):

| | `921b63b` | `634d661` |
| :--- | ---: | ---: |
| Sơ đồ đúng ngay lượt đầu (pipeline báo) | 81,9% | **89,5%** |
| Lần retry mỗi lượt | 15,5 | **8,5** |
| Sơ đồ bắt buộc bị bỏ (cả 2 repo) | 10/256 | **6/256** |

Ở `module`, bản nháp đầu đúng hơn nên AI gọi công cụ kiểm tra sơ đồ ít hơn; token của `module` giảm 15–18%. Sơ đồ còn bị bỏ là lỗi cấu trúc, ví dụ hai nút dính liền trên một dòng hoặc `{ }` bên trong nút `([...])`.

---

## 6. Partial Retry và kiểm tra schema theo từng item (#26, #29)

### 6.1. Retry chỉ gửi các hàm còn lỗi

[L1007](../../../src/ai_harness/nodeBatchGenerator.ts#L1007): `isNarrowedRetry = attempt > 0 && pendingNodes.length < batch.nodes.length`.

- **Lượt đầu** dùng mã nguồn và ngữ cảnh Graph-Lookup của cả lô.
- **Lượt retry** chỉ đọc mã nguồn và dựng Graph-Lookup cho `pendingNodes`.
- **Nếu cả lô đều lỗi** (ví dụ JSON hỏng) thì vẫn gửi lại cả lô. Đây là hành vi đúng.

| Nguồn đo | Trước #26 | `921b63b` | `634d661` |
| :--- | :--- | :--- | :--- |
| Lượt chạy thật: retry gửi lại cả lô | 100% | 2/36 | **0/23** |
| Mô phỏng: prompt tiết kiệm khi retry | 11,2% | 23,0% | 23,4% |

### 6.2. Kiểm tra schema theo từng item

[L1154](../../../src/ai_harness/nodeBatchGenerator.ts#L1154). Mỗi item được kiểm tra bằng `AINodeDocItemSchema.safeParse`. Item sai được ghi lý do cụ thể và chỉ hàm đó được hỏi lại. **Mô phỏng** với lô 6 hàm có 1 item sai: số hàm phải hỏi lại đổi từ [6, 6] thành [6, 1].

### 6.3. Đếm tên bịa tách riêng tài liệu và `summary` (#29)

Từ [L1272](../../../src/ai_harness/nodeBatchGenerator.ts#L1272), kết quả kiểm tra ghi riêng `docHallucinatedCount` và `summaryHallucinatedCount`. `hallucinatedCount` đưa vào metrics chỉ đếm tên bịa trong những gì thật sự được lưu. Trước đây, `summary` bẩn đã bị thay bằng bản tĩnh mà vẫn bị đếm vào `hallucinatedAfterRetry`. Mô phỏng giờ báo 0.

---

## 7. Khi hết lượt retry mà tài liệu vẫn lỗi

### 7.1. Tài liệu còn tên bịa bị thay bằng bản tĩnh (#29)

Trước #29, hết lượt retry mà `markdown` hoặc `specs` vẫn có tên bịa hay rò rỉ prompt thì tài liệu vẫn được nhận.

Giờ:

- [L1262](../../../src/ai_harness/nodeBatchGenerator.ts#L1262): `docClean` chỉ đúng khi không có tên bịa, không rò rỉ và `source_node_ids` hợp lệ.
- [L1344](../../../src/ai_harness/nodeBatchGenerator.ts#L1344): ở lượt cuối, nếu `!docClean`, tài liệu bị thay bằng [`buildStaticFallbackNodeDoc`](../../../src/ai_harness/nodeBatchGenerator.ts#L712), tức khung mẫu dựng từ chữ ký hàm, và được đếm vào `fallback_docs_count`.

**Mô phỏng:** sau 3 lần thử, tài liệu cuối không còn tên bịa.

### 7.2. `path` không trùng (#29)

[`buildNodeDocPath`](../../../src/ai_harness/nodeBatchGenerator.ts#L197) dựng `path` từ file và tên hàm, nên hai hàm nạp chồng (Java) hoặc hai route chuẩn hoá ra cùng tên sẽ trùng `path`.

[`buildUniqueNodeDocPaths`](../../../src/ai_harness/nodeBatchGenerator.ts#L209) chạy một lần cho cả job ([L896](../../../src/ai_harness/nodeBatchGenerator.ts#L896)):

- Hàm không bị trùng giữ nguyên `path` cũ.
- Nhóm bị trùng được thêm hậu tố `_L<dòng bắt đầu>`. Nếu vẫn trùng, thêm `_2`, `_3`.

**Mô phỏng:** 2 hàm Java nạp chồng và 2 route trùng tên cho ra 4/4 `path` khác nhau. Hai repo test không bị trùng.

---

## 8. Bảo mật đầu vào và đầu ra

File: [promptGuard.ts](../../../src/ai_harness/promptGuard.ts).

### 8.1. Đầu vào: chặn tiêm lệnh qua mã nguồn (SEC-01)

| Hàm | Làm gì |
| :--- | :--- |
| [`detectPromptInjectionPatterns(text)`](../../../src/ai_harness/promptGuard.ts#L111) | Tìm các mẫu như "ignore previous instructions", "reveal system prompt", thẻ hệ thống giả |
| [`sanitizeUntrustedSourceCode(code)`](../../../src/ai_harness/promptGuard.ts#L128) | Thay câu lệnh độc bằng `[REDACTED_INJECTION_DIRECTIVE]`; thẻ đóng giả bị thay bằng `[ESCAPED_UNTRUSTED_TAG]` |
| [`wrapUntrustedSourceCode(code, meta)`](../../../src/ai_harness/promptGuard.ts#L172) | Làm sạch rồi bọc trong `<untrusted_source_code file=... lines=...>` |

### 8.2. Kiểm tra rò rỉ trong đầu ra

[`verifyDocument`](../../../src/ai_harness/verifier.ts#L229) dùng [`detectOutputPromptLeakage`](../../../src/ai_harness/promptGuard.ts#L204) để phát hiện tài liệu chép lại system prompt hoặc chứa khoá bí mật thật. Có rò rỉ thì tài liệu được hỏi lại; hết lượt thì bị thay bằng bản tĩnh (mục 7.1).

### 8.3. Đầu ra: chống Stored XSS (SEC-02)

[`sanitizeDocItemOutput`](../../../src/ai_harness/promptGuard.ts#L257) làm sạch `title`, `markdown` và `specs` trước khi lưu.

| Phiên bản | [`sanitizeMarkdownOutput`](../../../src/ai_harness/promptGuard.ts#L240) làm gì | Hệ quả |
| :--- | :--- | :--- |
| `baa4ebf` | Chỉ xoá `<script>`, `<iframe>`, `on*=` và URL `javascript:` | – |
| #21 | Đổi **mọi** `<` `>` thành `&lt;` `&gt;` | Trong code span người đọc thấy nguyên văn `` `Promise&lt;void&gt;` `` (6–23% tài liệu `node`) |
| #26 | Chỉ escape phần văn bản thường; code span và khối code chỉ bị chặn `javascript:`/`vbscript:` | 0 tài liệu bị escape sai ở cả 2 lần đo sau |

### 8.4. Git an toàn hơn (SEC-08, `ddadf08`)

[`buildSafeGitEnv`](../../../src/utils/gitClient.ts#L59) dựng biến môi trường tối thiểu cho mọi lệnh `git` (clone, `ls-remote`, diff). Nó chỉ chép một danh sách biến an toàn (PATH, HOME, proxy...), không chép `process.env`, nên các key như `LLM_API_KEY`, `GROQ_API_KEY`, `SUPABASE_SERVICE_ROLE_KEY` không lọt xuống tiến trình `git` đang xử lý repo không tin cậy. Nó cũng tắt hỏi mật khẩu và không đọc cấu hình git của hệ thống. Thay đổi này không ảnh hưởng nội dung tài liệu.

---

## 9. Gọi AI: temperature, lỗi xác thực, quota, model và nhà cung cấp dự phòng

### 9.1. `LLM_TEMPERATURE` (`cdb33b9`)

[`resolveTemperature`](../../../src/ai_harness/llmClient.ts#L292): tham số truyền vào, rồi biến `LLM_TEMPERATURE` (0–2), mặc định `0`.

### 9.2. Dừng job khi lỗi xác thực và khi hết quota

| Loại lỗi | Hàm nhận diện | Xử lý |
| :--- | :--- | :--- |
| `401`, `403`, `PERMISSION_DENIED`, `API_KEY_INVALID`... | [`isFatalLlmAuthError`](../../../src/ai_harness/nodeBatchGenerator.ts#L682) | Ném lỗi ngay, cả job thất bại |
| `429`, `RESOURCE_EXHAUSTED`, `quota`, `rate limit` | [`isLlmQuotaOrRateLimitError`](../../../src/ai_harness/nodeBatchGenerator.ts#L696) | Lô vẫn retry. Hết lượt mà lỗi cuối là 429 thì các hàm dùng khung mẫu được đếm vào `quotaFallbackNodesCount`. Vượt `maxQuotaFallbackRatio` ([L889](../../../src/ai_harness/nodeBatchGenerator.ts#L889)) thì ném `LLM_QUOTA_EXCEEDED` ([L1516-L1525](../../../src/ai_harness/nodeBatchGenerator.ts#L1516-L1525)) |

`maxQuotaFallbackRatio`: 50% ở #26, **20%** từ `ddadf08`. Ví dụ hết quota từ lô 20/32 của TodoAppCloud (khoảng 40% số hàm) giờ sẽ làm job thất bại thay vì báo `done`.

Ba bộ đếm `fallback_docs_count`, `dropped_mermaid_count`, `truncated_nodes_count` được ghi vào `metrics.json` và cột `metadata` ([jobQueue.ts:1710](../../../src/api/jobQueue.ts#L1710)). **Chúng vẫn chưa có trong `GET /jobs/:id`.**

### 9.3. Lỗi gọi Gemini hai lần (#26)

[`runGeminiConversation`](../../../src/ai_harness/llmClient.ts#L559) có hai nhánh:

| Nhánh | Khi nào | Request |
| :--- | :--- | :--- |
| Không có công cụ | `enableTools = false` | **1 request** kèm JSON Schema (`responseJsonSchema`) |
| Có công cụ | `enableTools = true` | Request đầu không kèm schema. Nếu câu trả lời không qua [`isValidStructuredDocumentJson`](../../../src/ai_harness/llmClient.ts#L1206), gửi thêm 1 request kèm schema |

Trước #26, `node` luôn bật công cụ nên đi nhánh thứ hai, tốn 30–38% token. #26 tắt công cụ ở `node` theo mặc định ([nodeBatchGenerator.ts:887](../../../src/ai_harness/nodeBatchGenerator.ts#L887), [jobQueue.ts:1362](../../../src/api/jobQueue.ts#L1362); bật lại bằng `NODE_ENABLE_TOOLS=true`) và ghi rõ định dạng `specs` trong prompt. `module` vẫn dùng công cụ.

### 9.4. Model và nhà cung cấp dự phòng (`2cce860`, `0c1cf8e`)

**Model Gemini dự phòng** (`2cce860`): khi model chính trả 404 hoặc vẫn quá tải, [`generateGemini`](../../../src/ai_harness/llmClient.ts#L468) tìm model khác bằng [`discoverAvailableGeminiFlashModels`](../../../src/ai_harness/llmClient.ts#L1406). [`selectDiverseGeminiFallbackModels`](../../../src/ai_harness/llmClient.ts#L1351) chọn tối đa 4 model thuộc các nhóm khác nhau (`flash-lite`, `flash`, `pro`) để không rơi vào cùng nhóm đang quá tải.

**Nhà cung cấp khác** (`0c1cf8e`, PR #27):

- Thêm Groq và OpenRouter, gọi qua API kiểu OpenAI (`generateOpenAICompatible`, `runOpenAICompatibleConversation`).
- `LLM_FALLBACK_PROVIDERS` ([L191](../../../src/ai_harness/llmClient.ts#L191)) là danh sách nhà cung cấp dự phòng, thử lần lượt.
- [`generate`](../../../src/ai_harness/llmClient.ts#L348): khi nhà cung cấp chính lỗi 429/503/401/403 ([`isProviderFailoverEligibleError`](../../../src/ai_harness/llmClient.ts#L272)), chuyển sang nhà cung cấp kế tiếp.
- Nhà cung cấp dự phòng bị lỗi sẽ bị tạm khoá ([L389-L426](../../../src/ai_harness/llmClient.ts#L389-L426)): 60 giây nếu quá tải, cả phiên nếu sai key.

Khi đo benchmark, công cụ đo **chặn** cả hai cơ chế để mọi lượt dùng cùng một model.

### 9.5. Prompt tách `core` và `short` (`ddadf08`, `0f1f12b`)

| Prompt | Kích thước | Dùng cho | Hàm tải |
| :--- | ---: | :--- | :--- |
| [node_batch_core_prompt.txt](../../../src/ai_harness/prompts/node_batch_core_prompt.txt) | 2.559 ký tự | Lô `core`: `specs` 4 cặp, có thể có sơ đồ | [L133](../../../src/ai_harness/nodeBatchGenerator.ts#L133) |
| [node_batch_short_prompt.txt](../../../src/ai_harness/prompts/node_batch_short_prompt.txt) | 800 ký tự | Lô `short`: `specs` 2 cặp, `summary` 1 câu, `mermaid_diagram` luôn `null` | [L142](../../../src/ai_harness/nodeBatchGenerator.ts#L142) |

Trước đây cả hai loại lô dùng chung `node_batch_prompt.txt` (2.100 ký tự). Lô `short` giờ có prompt ngắn hơn khoảng 60%. Trên TodoAppCloud chỉ có 1/32 lô là `short`, nên tác dụng lên tổng token nhỏ.

---

## 10. Pipeline và API

### 10.1. Tái dùng tài liệu cũ khi commit đổi (`084e952`)

Trước đây mỗi commit mới phải viết lại tài liệu cho toàn bộ repo. Giờ, với job `node`, nếu `changed_files` rỗng và đã có job `done` của cùng repo ở commit khác ([jobQueue.ts:1363-1430](../../../src/api/jobQueue.ts#L1363-L1430)):

1. `diffChangedFilesBetweenCommits` lấy danh sách file đổi giữa hai commit.
2. [`planIncrementalNodeReuse`](../../../src/api/jobQueue.ts#L70) chọn hàm phải viết lại:
   - Hàm nằm trong file đổi, hàm mới, hoặc hàm có danh sách `calls` khác trước.
   - **Mở rộng 1 bước:** hàm gọi trực tiếp tới các hàm trên cũng phải viết lại, vì tóm tắt của hàm con có thể đã đổi.
3. Các hàm còn lại giữ nguyên tài liệu cũ, và tóm tắt của chúng được nạp sẵn vào `summaryCache` qua `initialSummaryCache`.

Bật mặc định (`ENABLE_AUTO_INCREMENTAL_REUSE=true`), tắt khi `DISABLE_JOB_CACHE=true`. **Lần đo 21/12 tắt tính năng này.**

### 10.2. Cache job và `granularity` theo request (`1466266`)

- **Cache theo commit:** [controller.ts:102](../../../src/api/controller.ts#L102). Server dùng [`resolveGithubBranchHeadCommit`](../../../src/utils/gitClient.ts#L145) (`git ls-remote`) để lấy commit mới nhất của branch mà không cần clone. Nếu đã có job `done` cho đúng repo, commit và chế độ ([`findReusableJob`](../../../src/storage/jobStore.ts#L192)) thì trả lại luôn. Tắt bằng `DISABLE_JOB_CACHE=true`.
- **`granularity` trong body của `POST /analyze`:** client có thể chọn `module` hoặc `node` cho từng request. Server có thể khoá lại bằng `ALLOW_CLIENT_GRANULARITY=false`; khi đó request đòi chế độ khác mặc định bị trả 403.

### 10.3. Overview: tách cụm quá lớn (`ddadf08`)

Ở repo có các hàm gọi nhau chặt chẽ, một tính năng có thể gom hơn 40% số hàm, và sơ đồ overview không còn cạnh nào giữa các tính năng. [`buildFeatureRollupDocs`](../../../src/ai_harness/nodeBatchGenerator.ts#L781) giờ tách cụm đó theo thư mục cấp 2 ([`extractSubsystemBucketKey`](../../../src/ai_harness/nodeBatchGenerator.ts#L761), ví dụ `src/api`, `src/parser`) khi nó trải trên ít nhất 2 thư mục.

### 10.4. Các thay đổi không ảnh hưởng nội dung tài liệu

| Thay đổi | Commit | Ghi chú |
| :--- | :--- | :--- |
| `progress` trong `GET /jobs/:id` khi job đang chạy, lấy từ RAM | `5d857b4` | [controller.ts:292](../../../src/api/controller.ts#L292) |
| ETag cho job `done`; `If-None-Match` trả 304 | `c8dc03c` | [controller.ts:331](../../../src/api/controller.ts#L331) |
| Giảm truy vấn Supabase; rate limit tách riêng POST và GET (mặc định 120 request mỗi 60 giây) | `c8dc03c` | [rateLimit.ts](../../../src/api/rateLimit.ts) |
| Dockerfile, docker-compose, `/health`, Swagger (chỉ ở dev) | `b056d46`, `4572cde`, `8ab6d98` | [index.ts:34](../../../src/index.ts#L34) |
| Graceful shutdown: khi nhận SIGTERM/SIGINT, chờ job đang chạy tối đa 15 giây rồi đánh dấu `failed` | `4572cde` | [index.ts:123](../../../src/index.ts#L123), [jobQueue.ts:1140](../../../src/api/jobQueue.ts#L1140) |
| Nhận diện framework bỏ qua `examples/`, `fixtures/`, `tests/`, `docs/`... | `4572cde` | [projectDetector.ts:172](../../../src/parser/projectDetector.ts#L172) |
| Preview HTML: cây thư mục, tìm kiếm, link Calls/Called by, chặn XSS (SEC-02/12) | `fed1be6` | `src/modules/cli/render/` |

---

## 11. Prompt `node` qua các phiên bản

| Nội dung | Trước #26 | #26 | Từ `ddadf08` / `0f1f12b` |
| :--- | :--- | :--- | :--- |
| File | `node_batch_prompt.txt` | `node_batch_prompt.txt` (2.100 ký tự) | `node_batch_core_prompt.txt` (2.559) và `node_batch_short_prompt.txt` (800) |
| Công cụ | "Có thể gọi `doc_ma_nguon_ham`" | Bỏ: đã cung cấp đủ mã nguồn và ngữ cảnh | Như #26 |
| `specs` | "4 cặp" | Mảng `{ "key", "value" }`; `core` 4, `short` 2 | Như #26, mỗi prompt chỉ mô tả loại của nó |
| Sơ đồ | Bọc nháy nhãn có dấu cách hoặc `()` | Thêm `:`; chỉ dùng `flowchart TD/LR` hoặc `sequenceDiagram` | Như #26; `short` luôn `null`. Phần lỗi nháy được code tự sửa (mục 5.3) |

---

## 12. Thay đổi ở `module` ảnh hưởng tới phép so sánh

Phần này không thuộc chế độ `node`, nhưng giải thích vì sao token của `module` thay đổi giữa các lần đo.

- **`25b7bc4` (PR #22), là lý do `module` rẻ hơn 40–44% từ `8b15cb6`:**
  - [system_prompt_v3.txt](../../../src/ai_harness/prompts/system_prompt_v3.txt) được rút gọn; `specs` là "đúng 5 cặp ngắn gọn".
  - Hàm dài được rút gọn khi đọc (mục 4.2).
  - [verifier.ts](../../../src/ai_harness/verifier.ts) bỏ qua thêm các tên phổ biến như `err.message`, `res.status`, `req.body`.
  - `compactPrompt` chưa được dùng trong pipeline, nên con số −63,7% trong tên commit không phải mức giảm khi chạy qua API.
- **`ddadf08`, là lý do `module` rẻ thêm 15–18% ở lần đo 21/12:** `autoFixMermaidSyntax` cũng chạy trong vòng tự kiểm tra của `module` (mục 5.3), nên AI ít phải gọi công cụ kiểm tra sơ đồ và ít lượt gọi lại.

---

## 13. Parser: tên route có đủ tiền tố (`cdb33b9`)

- [`computeFileMountPrefixes`](../../../src/parser/callGraph.ts#L179) đọc các lệnh `app.use("/api", apiRouter)` và `router.use("/projects", projectsRouter)` để suy ra tiền tố đầy đủ của từng file router. Hỗ trợ mount nhiều tầng, router tạo bằng hàm factory, `require(...)` viết trực tiếp và file re-export.
- [`applyMountPrefixToRouteName`](../../../src/parser/callGraph.ts#L158) ghép tiền tố vào tên route. Ví dụ `POST /login` thành `POST /api/auth/login`, và `path` thành `functions/server/routes/auth.js/POST_api_auth_login.md`.
- TodoAppCloud vẫn có 188 hàm trong `code_map`.

---

## 14. Kiểm thử được thêm

| File | Kiểm tra gì |
| :--- | :--- |
| `tests/vitest/chaos/node-batch-generator.test.ts` (`cdb33b9`, `2cce860`, #26) | `require_mermaid`, dừng khi lỗi 401/403, gộp lô nhỏ, model dự phòng; retry chỉ gửi hàm còn lỗi, ngưỡng 429, `<` `>` trong code span, schema từng item, tên bịa trong `summary`, mẫu số Mermaid |
| `tests/vitest/unit/ai_harness/optimizationsAndSec08.test.ts` (`ddadf08`) | `autoFixMermaidSyntax`, tách cụm overview, prompt `short`, ngưỡng 429 = 20%, `buildSafeGitEnv` |
| `tests/vitest/unit/ai_harness/multiProviderFailover.test.ts` (`0c1cf8e`) | Chuyển sang Groq/OpenRouter, thời gian tạm khoá |
| `tests/vitest/unit/ai_harness/nodeBatchHardening.test.ts` (#29) | Tài liệu bẩn bị thay bằng bản tĩnh, `path` không trùng, đếm tên bịa tách riêng, `truncated_nodes_count` |
| `tests/vitest/integration/jobQueue.pipeline.test.ts` (`1466266`, `084e952`, #29) | Cache job, tái dùng tài liệu cũ với phạm vi 1 bước |
| `tests/vitest/unit/api/*.test.ts` (#27–#29) | `granularity`, cache theo commit, `/health`, Swagger, graceful shutdown |
| `tests/vitest/unit/parser/projectDetector.test.ts` (#29) | Bỏ qua `examples/`, `fixtures/`... |
| `tests/vitest/unit/roadmapFeatures.test.ts` (`fed1be6`) | Preview: cây thư mục, tìm kiếm, link Calls/Called by, chặn XSS |
| `tests/vitest/unit/parser/routeMountPrefix.test.ts` | Ghép tiền tố Express sub-router |
| `tests/ai-harness.test.ts` | SEC-01/SEC-02: chặn tiêm lệnh ở cả nguồn và tóm tắt Graph-Lookup; rút gọn hàm dài |

Khi chạy với LLM mock trên `634d661`, cả bộ đều đạt: typecheck không lỗi, Vitest 114/114 (17 file), AI Harness 23/23.

---

## 15. Những gì còn cần làm cho phần RAG

Chi tiết và bằng chứng ở [mục 7 của báo cáo đầy đủ](BAO_CAO_DAY_DU.md#7-trạng-thái-các-lỗi).

| Ưu tiên | Việc | Nơi sửa |
| :--- | :--- | :--- |
| P1 | Đo `NODE_BATCH_CONCURRENCY` (1/3/5) và tái dùng tài liệu cũ (chạy lại sau một commit nhỏ) | `experiments/RAG/tools/runBenchmark.ts` (hiện đang tắt cả hai) |
| P1 | Đưa `fallback_docs_count` và `truncated_nodes_count` vào `GET /jobs/:id` | `src/api/controller.ts`, `src/api/schemas.ts` |
| P1 | Mermaid sai cấu trúc vẫn là lý do retry chính (28/29 lần trên Todo): thêm ví dụ sai/đúng vào prompt `core`, hoặc sửa thêm dạng nút `([...])` và hai nút trên một dòng | `node_batch_core_prompt.txt`, [`repairFlowchartLine`](../../../src/ai_harness/tools/checkMermaid.ts#L58) |
| P2 | Giới hạn 40 lô vẫn cố định; repo trên khoảng 235 hàm sẽ thiếu tài liệu | [L461](../../../src/ai_harness/nodeBatchGenerator.ts#L461) |
| P2 | Đổi tên chỉ số `laterPromptsContainingFakeSymbol` của công cụ mô phỏng (nó đếm cả phản hồi retry) | `experiments/RAG/tools/mechanismProbe.ts` |
