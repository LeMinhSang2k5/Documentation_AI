# Giải thích code phần RAG từ 06/12 đến 10/12/2026

> **Phạm vi:** các thay đổi liên quan tới chế độ sinh tài liệu theo từng hàm (`DOC_GRANULARITY=node`) và phần Graph-Lookup, từ PR #19 (06/12) đến PR #26 (10/12, branch KAN-25, commit `921b63b`, chưa merge).<br>
> **Số dòng trong link** lấy theo `921b63b`. Nếu đang ở `main`, số dòng của `nodeBatchGenerator.ts` sẽ lệch.<br>
> **Bản giải thích lần trước (chỉ PR #19):** [history/GIAI_THICH_CODE.md](history/GIAI_THICH_CODE.md)<br>
> **Số liệu đo:** [BAO_CAO_NGAN.md](BAO_CAO_NGAN.md), [BAO_CAO_DAY_DU.md](BAO_CAO_DAY_DU.md)

## 1. Tóm tắt theo thời gian

| Ngày | Commit / PR | Người làm | Phần liên quan tới RAG | Xem mục |
| :--- | :--- | :--- | :--- | :--- |
| 06/12 | `ad64071`, `5d2f754`, `fdcc14b` (PR #19) | BinhLN1105 | Tạo chế độ `node`: chia lô theo thứ tự Tô-pô, Graph-Lookup, Partial Retry; nối vào pipeline | 2 |
| 07/12 | `baa4ebf` | duykhanh465 | SEC-01/SEC-02: bọc mã nguồn và ngữ cảnh Graph-Lookup trong thẻ "không tin cậy", lọc đầu ra; thêm hàm sắp xếp từ dưới lên `sortNodesBottomUp` | 4, 7 |
| 09/12 | `25b7bc4` (PR #22) | duykhanh465 | Rút gọn prompt v3 của `module`; cắt bớt hàm quá dài khi đọc mã nguồn | 10 |
| 09/12 | `6c69546` (PR #21) | LeMinhSang2k5 | Escape toàn bộ `<` `>` trong markdown đầu ra | 7.3 |
| 09/12 | `507944d` (PR #23) | Phat Hiep Le | Báo cáo đo RAG lần 1 (chỉ thêm tài liệu) | – |
| 09/12 | `cdb33b9` (PR #24) | BinhLN1105 | Cờ `require_mermaid`, dừng ngay khi lỗi 401/403, `LLM_TEMPERATURE`, ghép tiền tố Express sub-router vào `code_map` | 5, 8, 11 |
| 09/12 | `2cce860` (PR #24) | BinhLN1105 | Gom lô từ dưới lên, gộp các lô quá nhỏ, chọn model Gemini dự phòng đa dạng hơn | 3, 8 |
| 10/12 | `308cf94` (PR #25) | Phat Hiep Le | Báo cáo đo RAG trên `8b15cb6` và công cụ đo `experiments/RAG/tools/` (không đổi code chạy) | – |
| 10/12 | **`921b63b` (PR #26, branch KAN-25)** | LeMinhSang2k5 | **Sửa các lỗi trong báo cáo PR #25:** gọi Gemini hai lần, Partial Retry gửi lại cả lô, lỗi 429, kiểm tra `summary`, tỷ lệ Mermaid, escape trong code span, kiểm tra schema theo từng item | 5, 6, 7.3, 8, 9 |

`0e6bc51` (TanPhat, API và parser) và `328aa46` (khôi phục job bị treo khi khởi động lại) cũng vào trong đợt này, nhưng không chạm vào phần RAG nên không giải thích ở đây.

**Vài từ dùng trong bài**

- **node**: một hàm hoặc phương thức. Mỗi node có mã `node_id`.
- **`code_map`**: danh sách mọi node, gồm tên, file, dòng bắt đầu và kết thúc, và `calls` (các hàm mà nó gọi).
- **Lô (batch)**: nhóm hàm được gửi cho AI trong một lần hỏi.
- **Hàm lá**: hàm không gọi hàm nội bộ nào khác.
- **Graph-Lookup**: phần "RAG" của dự án. Hệ thống không dùng embedding mà tra đồ thị gọi hàm, rồi lấy câu tóm tắt của hàm con đã viết trước để đưa vào prompt của hàm cha.

---

## 2. Luồng chạy hiện tại khi `DOC_GRANULARITY=node`

Pipeline gọi vào chế độ này ở [jobQueue.ts:1014](../../../src/api/jobQueue.ts#L1014). Hàm chính là [`generateNodeDocsInBatches`](../../../src/ai_harness/nodeBatchGenerator.ts#L620).

```mermaid
flowchart TD
  A["processRealJob: có code_map"] --> B["planTopologicalNodeBatches: chia lô"]
  B --> B1["sortNodesBottomUp: hàm lá trước"]
  B1 --> B2["Gộp lô short nhỏ và lô core 1–2 hàm"]
  B2 --> B3["Cắt theo MAX_AI_NODE_BATCHES, xếp lô bằng Kahn"]
  B3 --> C["Đọc mã nguồn và dựng Graph-Lookup (lượt đầu: cả lô; retry: chỉ hàm còn lỗi)"]
  C --> E["Gắn require_mermaid cho từng hàm, gửi 1 request kèm JSON Schema"]
  E --> F{"LLMClient.generate"}
  F -->|"Lỗi 401/403"| X["Dừng cả job"]
  F -->|"Lỗi khác (503, 429...)"| E
  F -->|"Có kết quả"| G{"Từng item: đúng schema, không bịa tên, không rò prompt, sơ đồ đúng, summary sạch?"}
  G -->|"Đạt"| H["Lưu tài liệu, lưu summary vào summaryCache"]
  G -->|"Lỗi, còn lượt"| C
  G -->|"Hết lượt"| I["Bản nháp cuối (bỏ sơ đồ hỏng, summary tĩnh nếu bẩn) hoặc khung mẫu"]
  I --> Q{"Hơn 50% số hàm phải dùng khung mẫu vì 429?"}
  Q -->|"Có"| Y["Dừng job: LLM_QUOTA_EXCEEDED"]
  Q -->|"Không"| J["Sang lô kế tiếp"]
  H --> J
  J -->|"Còn lô"| C
  J -->|"Hết lô"| K["buildFeatureRollupDocs để viết overview.md"]
```

**So với 06/12, có những thay đổi chính sau:**

1. Thứ tự hàm trong lô và cách gom lô đã khác (mục 3).
2. Mã nguồn và tóm tắt được bọc trong thẻ `<untrusted_source_code>`. Từ #26, tóm tắt còn được kiểm tra tên bịa (mục 4).
3. Có thêm cờ `require_mermaid` cho từng hàm. Từ #26, tỷ lệ Mermaid được tính đúng mẫu số (mục 5).
4. Từ #26, mỗi lần gọi chỉ còn 1 request kèm JSON Schema, không còn gọi Gemini hai lần (mục 8.4).
5. Từ #26, lượt retry chỉ gửi các hàm còn lỗi, và mỗi item được kiểm tra schema riêng (mục 6).
6. Lỗi 401/403 dừng cả job ngay. Từ #26, lỗi 429 cũng dừng job nếu làm hơn 50% số hàm phải dùng khung mẫu (mục 8.2).

---

## 3. Chia lô: từ dưới lên và gộp lô nhỏ

Hàm chính: [`planTopologicalNodeBatches`](../../../src/ai_harness/nodeBatchGenerator.ts#L163). PR #26 không đổi phần này.

**Kết quả đo được:**

- Số lô trên TodoAppCloud giảm từ 39 xuống 32, trên monorepo từ 26 xuống 18.
- 239/239 lời gọi giữa hai lô khác nhau có hàm con được viết trước (trước đây là 202/220).

### 3.1. Sắp xếp từ dưới lên (`baa4ebf`, dùng từ `2cce860`)

**[`sortNodesBottomUp(codeMap)`](../../../src/parser/graphMetrics.ts#L283)** (file `graphMetrics.ts`)

- Sắp mọi hàm của repo theo thứ tự: hàm lá, rồi hàm gọi hàm lá, rồi tầng trên nữa.
- Trả về `orderedNodeIds`, `leafNodeIds` và các vòng gọi phát hiện được: đệ quy trực tiếp `A → A` hoặc gọi vòng `A → B → A`.
- Vòng gọi được phát hiện bằng thuật toán Tarjan (`findRemainingSccs`) để không bị treo.

**Bộ so sánh [`byBottomUpAndLocation`](../../../src/ai_harness/nodeBatchGenerator.ts#L210)** thay cho cách cũ chỉ xếp theo file và số dòng:

1. Hàm lá đứng trước.
2. Sau đó theo thứ hạng từ dưới lên.
3. Cuối cùng mới theo file và số dòng.

Nhờ vậy, khi cắt thành lô 6 hàm (`core`) hoặc 15 hàm (`short`), hàm con thường rơi vào lô sớm hơn hàm cha.

### 3.2. Gộp lô nhỏ (`2cce860`)

Trước đây mỗi tính năng luôn tạo lô riêng, kể cả khi chỉ có 1–2 hàm, nên tốn một lần gọi AI cho rất ít việc. Giờ có hai bước gộp:

| Bước | Điều kiện | Kết quả | Dòng |
| :--- | :--- | :--- | :--- |
| Gộp hàm `short` | Một tính năng có ít hơn nửa lô hàm ngắn (dưới 8 hàm) | Gom chung với hàm ngắn của tính năng khác vào lô `Short Utilities (...)` | [L281](../../../src/ai_harness/nodeBatchGenerator.ts#L281) |
| Gộp lô `core` 1–2 hàm | Repo có hơn 20 lô | Ghép các lô nhỏ **không gọi trực tiếp lẫn nhau** vào lô `Core Modules (...)`, tối đa 6 hàm | [L308](../../../src/ai_harness/nodeBatchGenerator.ts#L308) |

- **Giữ tính năng gốc:** lô gộp ghi lại `nodeFeatureKeys`, tức tính năng gốc của từng hàm. Nhờ đó `overview.md` vẫn gom tài liệu đúng tính năng.
- **Không gộp hàm gọi nhau:** nếu hàm con nằm cùng lô với hàm cha thì hàm cha sẽ không có sẵn tóm tắt của hàm con. Vì vậy các lô nhỏ chỉ được ghép khi không gọi trực tiếp lẫn nhau.

### 3.3. Giới hạn số lô và thứ tự chạy

- **Khi vượt `MAX_AI_NODE_BATCHES`** ([L360](../../../src/ai_harness/nodeBatchGenerator.ts#L360)):
  - Hệ thống giữ trước các lô `core` có PageRank cao. Lô bị loại sẽ **không có tài liệu**.
  - Trên TodoAppCloud giờ cần 32/40 lô. Trung bình khoảng 6 hàm một lô, nên repo trên khoảng 235 hàm sẽ chạm trần.
- **Thứ tự chạy** ([L392](../../../src/ai_harness/nodeBatchGenerator.ts#L392)):
  - Dùng thuật toán Kahn: nếu lô A gọi hàm trong lô B thì B chạy trước A.
  - Nếu các lô gọi vòng nhau, chọn lô còn chờ ít nhất.

---

## 4. Graph-Lookup: lấy ngữ cảnh hàm liên quan

Ý tưởng vẫn như ngày 06/12. Các thay đổi chủ yếu để **an toàn hơn** và **rẻ hơn khi retry**.

**[`buildCrossBatchContext(...)`](../../../src/ai_harness/nodeBatchGenerator.ts#L457)**

- Tìm mọi hàm **ngoài lô** mà các hàm trong lô gọi tới.
- Hàm nào đã có trong `summaryCache` thì dùng câu tóm tắt. Chưa có thì đọc 3 dòng đầu của hàm bằng [`readFunctionSignatureSnippet`](../../../src/ai_harness/nodeBatchGenerator.ts#L435).
- **`baa4ebf`:** cả danh sách được bọc trong `<untrusted_source_code file="cross_batch_context">`.
- **#26:** ở lượt retry, ngữ cảnh chỉ được dựng cho các hàm còn lỗi (mục 6).

Ví dụ thật từ lượt đo:

```text
=== NGỮ CẢNH HÀM LIÊN QUAN NGOÀI LÔ (GRAPH-LOOKUP) ===
<untrusted_source_code file="cross_batch_context">
- fn_server_models_user_user_schema_compare_password | userSchema.comparePassword (server/models/User.js): So sánh mật khẩu dạng văn bản thuần túy với mật khẩu đã mã hóa của người dùng.
- fn_server_routes_auth_sign_token | signToken (server/routes/auth.js): Ký và tạo JSON Web Token (JWT) cho mã định danh người dùng.
</untrusted_source_code>
```

### 4.1. Câu tóm tắt trước khi vào `summaryCache`

Tóm tắt do AI viết sẽ được đưa vào prompt của các lô sau. Nếu tóm tắt chứa câu lệnh độc hoặc tên bịa, lỗi đó sẽ lan sang hàm cha. Kiểu tấn công này gọi là "second-order prompt injection". Vì vậy tóm tắt phải qua hai lớp kiểm tra:

| Lớp | Từ | Làm gì | Dòng |
| :--- | :--- | :--- | :--- |
| Làm sạch | `baa4ebf` | Chạy `sanitizeMarkdownOutput` để lọc XSS, rồi `sanitizeUntrustedSourceCode` để xoá câu lệnh tiêm prompt | [L919](../../../src/ai_harness/nodeBatchGenerator.ts#L919) |
| Kiểm tra | **#26** | [`findHallucinatedSymbolsInText`](../../../src/ai_harness/verifier.ts#L207) tìm tên trong backtick không có trong `code_map` hay mã nguồn. `detectOutputPromptLeakage` tìm dấu hiệu rò rỉ prompt hoặc khoá bí mật. Có lỗi thì hàm đó bị coi là chưa đạt và được hỏi lại | [L950](../../../src/ai_harness/nodeBatchGenerator.ts#L950) |
| Dự phòng | **#26** | Hết lượt retry mà tóm tắt vẫn bẩn thì cache dùng tóm tắt tĩnh của `buildStaticFallbackNodeDoc`, không dùng bản của AI | [L1046](../../../src/ai_harness/nodeBatchGenerator.ts#L1046) |

**Kết quả mô phỏng:** cài 1 tên bịa vào tóm tắt của một hàm lá có 2 hàm gọi nó.

- Ở `8b15cb6`, tên bịa lan vào prompt của cả 2 hàm cha.
- Ở `921b63b`, không prompt Graph-Lookup nào bị nhiễm.

### 4.2. Đọc mã nguồn của lô

[`doc_nhieu_ma_nguon_ham`](../../../src/ai_harness/tools/readSource.ts#L100) đọc tối đa 25 hàm. Mỗi hàm được bọc thẻ `<untrusted_source_code file=... lines=...>`.

Từ #22, hàm quá dài được rút gọn bằng [`truncateLongFunctionSnippet`](../../../src/ai_harness/tools/readSource.ts#L15):

- Dài hơn 200 dòng: giữ 140 dòng đầu và 60 dòng cuối.
- Dài hơn 12.000 ký tự: giữ 70% đầu và 25% cuối.

---

## 5. Cờ `require_mermaid` và tỷ lệ Mermaid

### 5.1. Code quyết định hàm nào phải có sơ đồ (`cdb33b9`)

Trước đây prompt chỉ dặn AI "vẽ sơ đồ khi hàm phức tạp", nên số sơ đồ thay đổi theo từng lần chạy. Giờ code tự quyết định cho từng hàm bằng [`shouldRequireMermaidDiagram(node, complexity)`](../../../src/ai_harness/nodeBatchGenerator.ts#L143):

- Hàm `short`: luôn `false`.
- Hàm `core`: `true` khi gọi từ 2 hàm khác trở lên, **hoặc** có độ phức tạp nhánh từ 3.

Cờ này được dùng ở ba chỗ:

1. **Gửi cho AI** ([L730](../../../src/ai_harness/nodeBatchGenerator.ts#L730)): mỗi hàm trong danh sách gửi đi có thêm `cyclomatic_complexity` và `require_mermaid`. Prompt [node_batch_prompt.txt](../../../src/ai_harness/prompts/node_batch_prompt.txt) bắt AI làm theo cờ.
2. **Ép kết quả:** nếu `require_mermaid = false`, code luôn đặt `mermaid_diagram = null`, kể cả khi AI vẫn vẽ.
3. **Kiểm tra** ([L924](../../../src/ai_harness/nodeBatchGenerator.ts#L924)): nếu `require_mermaid = true` mà AI để `null`, hàm đó bị coi là lỗi và được hỏi lại.

### 5.2. Tính đúng tỷ lệ Mermaid (#26)

**Trước #26 có hai chỗ sai:**

- Mọi tài liệu đều được đếm vào mẫu số, kể cả tài liệu không cần sơ đồ (`null`), và chúng được tính là "hợp lệ".
- Sơ đồ hỏng bị bỏ sau khi hết lượt retry vẫn được ghi là hợp lệ.

Hệ quả là pipeline báo 92% trong khi đo lại chỉ được 86%.

**#26 sửa như sau:**

- [`MetricsTracker.recordDocumentCheck`](../../../src/ai_harness/metrics.ts#L55) có thêm cờ `hasDiagram`. Chỉ hàm có `require_mermaid = true` mới được đếm vào `diagramsChecked`.
- Sơ đồ bị bỏ được ghi `validAfterRetry: false` và cộng vào `dropped_mermaid_count` ([L1040](../../../src/ai_harness/nodeBatchGenerator.ts#L1040)).

**Kết quả đo:**

| | `8b15cb6` | `921b63b` |
| :--- | :--- | :--- |
| `diagramsChecked` trên TodoAppCloud | 188 | 105 |
| Số pipeline báo so với số đo lại | Lệch | Khớp |
| `mermaidSuccessAfterPercent` | Luôn 100% | 91–100% |

---

## 6. Partial Retry và kiểm tra schema theo từng item (#26)

### 6.1. Retry chỉ gửi các hàm còn lỗi

[L708](../../../src/ai_harness/nodeBatchGenerator.ts#L708): `isNarrowedRetry = attempt > 0 && pendingNodes.length < batch.nodes.length`.

- **Lượt đầu** dùng mã nguồn và ngữ cảnh Graph-Lookup của cả lô.
- **Lượt retry** gọi lại `doc_nhieu_ma_nguon_ham` và `buildCrossBatchContext` nhưng chỉ cho `pendingNodes`.
- **Nếu cả lô đều lỗi** (ví dụ JSON hỏng) thì vẫn phải gửi lại cả lô. Đây là hành vi đúng.

Trước #26, lượt retry chỉ bớt danh sách hàm, còn mã nguồn và ngữ cảnh vẫn của cả lô.

**Kết quả:**

| Nguồn đo | Trước #26 | Sau #26 |
| :--- | :--- | :--- |
| Lượt chạy thật | 100% lần retry gửi lại cả lô | 2/36 |
| Mô phỏng | Tiết kiệm 11,2% prompt khi retry | Tiết kiệm 23,0% |

Trong lượt chạy thật, một lần retry chỉ tốn khoảng 1/3 lượt đầu.

### 6.2. Kiểm tra schema theo từng item

[L852](../../../src/ai_harness/nodeBatchGenerator.ts#L852). Trước đây cả câu trả lời được kiểm tra bằng `AINodeBatchOutputSchema`, nên chỉ cần 1 item sai (ví dụ `specs` là object) là cả lô bị loại. Giờ quy trình là:

1. Kiểm tra JSON có mảng `items` không rỗng.
2. Kiểm tra từng item bằng `AINodeDocItemSchema.safeParse`.
3. Item sai được ghi lý do cụ thể (`node_id "..." sai schema JSON: specs: ...`) và chỉ hàm đó được hỏi lại.

**Mô phỏng** với lô 6 hàm có 1 item sai: số hàm phải hỏi lại đổi từ [6, 6] thành [6, 1].

---

## 7. Bảo mật đầu vào và đầu ra (`baa4ebf`, `6c69546`, #26)

File mới: [promptGuard.ts](../../../src/ai_harness/promptGuard.ts).

### 7.1. Đầu vào: chặn tiêm lệnh qua mã nguồn (SEC-01)

| Hàm | Làm gì |
| :--- | :--- |
| [`detectPromptInjectionPatterns(text)`](../../../src/ai_harness/promptGuard.ts#L111) | Tìm các mẫu như "ignore previous instructions", "reveal system prompt", thẻ hệ thống giả |
| [`sanitizeUntrustedSourceCode(code)`](../../../src/ai_harness/promptGuard.ts#L128) | Thay câu lệnh độc bằng `[REDACTED_INJECTION_DIRECTIVE]`. Thẻ đóng giả `</untrusted_source_code>` bị thay bằng `[ESCAPED_UNTRUSTED_TAG]`. Tên hàm và cấu trúc code giữ nguyên |
| [`wrapUntrustedSourceCode(code, meta)`](../../../src/ai_harness/promptGuard.ts#L172) | Làm sạch rồi bọc trong `<untrusted_source_code file=... lines=...>` |

Prompt `node_batch_prompt.txt` và `system_prompt_v3.txt` đều dặn AI: mọi nội dung trong thẻ này chỉ là dữ liệu, không được làm theo.

### 7.2. Kiểm tra rò rỉ trong đầu ra

[`verifyDocument`](../../../src/ai_harness/verifier.ts#L228) có thêm `promptLeakageFindings`. Hàm này dùng [`detectOutputPromptLeakage`](../../../src/ai_harness/promptGuard.ts#L204) để phát hiện hai trường hợp:

- Tài liệu chép lại system prompt.
- Tài liệu chứa khoá bí mật thật (API key, JWT).

Có rò rỉ thì tài liệu bị coi là lỗi và được hỏi lại. Từ #26, `summary` cũng được kiểm tra theo cách này (mục 4.1).

### 7.3. Đầu ra: chống Stored XSS (SEC-02)

[`sanitizeDocItemOutput`](../../../src/ai_harness/promptGuard.ts#L257) làm sạch `title`, `markdown` và `specs` của mọi tài liệu trước khi lưu. Cách làm đã đổi qua ba phiên bản:

| Phiên bản | [`sanitizeMarkdownOutput`](../../../src/ai_harness/promptGuard.ts#L240) làm gì | Hệ quả |
| :--- | :--- | :--- |
| `baa4ebf` | Chỉ xoá `<script>`, `<iframe>`, thuộc tính `on*=` và URL `javascript:` | – |
| #21 (`6c69546`) | Đổi **mọi** `<` `>` thành `&lt;` `&gt;` | Trong code span, Markdown không giải mã lại nên người đọc thấy nguyên văn `` `Promise&lt;void&gt;` ``. Gặp ở 6–9% tài liệu `node` trên Todo và 19–23% trên monorepo |
| **#26** | Tách văn bản theo code span `` `...` `` và khối ```` ``` ````. Phần code chỉ bị chặn `javascript:`/`vbscript:`; phần văn bản thường mới bị escape `<` `>` | 0 tài liệu bị escape trong code span. Chú thích "bảo toàn `Promise<User>`" giờ đã đúng |

---

## 8. Gọi AI: temperature, lỗi xác thực, quota, model dự phòng

### 8.1. `LLM_TEMPERATURE` (`cdb33b9`)

[`resolveTemperature`](../../../src/ai_harness/llmClient.ts#L38) thay cho giá trị ghi cứng `0.2`. Thứ tự ưu tiên:

1. Tham số truyền vào.
2. Biến môi trường `LLM_TEMPERATURE` (0–2).
3. Mặc định `0`, để kết quả ổn định hơn giữa các lần chạy.

### 8.2. Dừng job khi lỗi xác thực (`cdb33b9`) và khi hết quota (#26)

| Loại lỗi | Hàm nhận diện | Xử lý |
| :--- | :--- | :--- |
| `401`, `403`, `PERMISSION_DENIED`, `API_KEY_INVALID`, `CONSUMER_SUSPENDED`... | [`isFatalLlmAuthError`](../../../src/ai_harness/nodeBatchGenerator.ts#L500) | Ném lỗi ngay ([L793](../../../src/ai_harness/nodeBatchGenerator.ts#L793)), cả job thất bại |
| `429`, `RESOURCE_EXHAUSTED`, `quota`, `rate limit` (**#26**) | [`isLlmQuotaOrRateLimitError`](../../../src/ai_harness/nodeBatchGenerator.ts#L514) | Lô vẫn retry như cũ. Nếu hết lượt mà lỗi cuối là 429, các hàm dùng khung mẫu được đếm vào `quotaFallbackNodesCount`. Khi số này vượt **50%** tổng số hàm (`maxQuotaFallbackRatio`), job ném `LLM_QUOTA_EXCEEDED` ([L1088](../../../src/ai_harness/nodeBatchGenerator.ts#L1088)) |

**#26 thêm 2 bộ đếm** vào `metrics.json` và cột `metadata` ([jobQueue.ts:1203](../../../src/api/jobQueue.ts#L1203)):

- `fallback_docs_count`: số tài liệu khung mẫu.
- `dropped_mermaid_count`: số sơ đồ bắt buộc bị bỏ.

**Còn thiếu:**

- Dưới ngưỡng 50%, job vẫn báo `done`. Ví dụ hết quota từ lô 20/32 của TodoAppCloud thì khoảng 40% số tài liệu là khung mẫu.
- Hai bộ đếm trên không có trong `GET /jobs/:id`.

### 8.3. Model Gemini dự phòng (`2cce860`)

Khi model chính trả 404, hoặc vẫn quá tải sau 2 lần thử, [`generateGemini`](../../../src/ai_harness/llmClient.ts#L112) tìm model khác bằng [`discoverAvailableGeminiFlashModels`](../../../src/ai_harness/llmClient.ts#L924):

- **Chọn model đa dạng hơn:** [`selectDiverseGeminiFallbackModels`](../../../src/ai_harness/llmClient.ts#L869) lấy tối đa 4 model: 1 `flash-lite` mới nhất, 2 `flash` thường, rồi `flash-lite` và `pro`. Cách cũ có thể lấy cả 4 model `flash-lite`, tức cùng nhóm đang quá tải.
- **Không gọi lại model đã hỏng:** model trả 404 được ghi vào `unavailableModels` và bị bỏ qua trong cả phiên.
- **Không treo:** việc tải danh sách model có hạn 10 giây.
- **Chờ lâu hơn:** khi một model trả 503/429, thời gian chờ trước lần thử lại tăng từ `attempt × 3` lên `attempt × 4` giây. Các nhánh retry khác vẫn là 3 giây.

Khi đo benchmark, công cụ đo **chặn** cơ chế này để mọi lượt dùng cùng một model.

### 8.4. Lỗi gọi Gemini hai lần: nguyên nhân và cách #26 sửa

[`runGeminiConversation`](../../../src/ai_harness/llmClient.ts#L200) có hai nhánh:

| Nhánh | Khi nào | Request |
| :--- | :--- | :--- |
| Không có công cụ ([L215](../../../src/ai_harness/llmClient.ts#L215)) | `enableTools = false` | **1 request** gửi kèm JSON Schema (`responseJsonSchema`), trả kết quả luôn |
| Có công cụ | `enableTools = true` | Request đầu gửi danh sách công cụ nhưng **không kèm schema**. Nếu câu trả lời không qua được [`isValidStructuredDocumentJson`](../../../src/ai_harness/llmClient.ts#L729), code gửi thêm 1 request kèm schema ([L316-L348](../../../src/ai_harness/llmClient.ts#L316-L348)) |

**Trước #26:** `node` luôn bật công cụ, nên đi nhánh thứ hai. Phần lớn câu trả lời đầu không qua được schema, có lẽ vì prompt không ghi rõ `specs` là mảng `{ key, value }`. Hệ quả: 64/69 lượt gọi không dùng công cụ bị gửi 2 request, tốn 30–38% token.

**#26 sửa ở 3 chỗ:**

1. **Tắt công cụ ở `node` theo mặc định** ([nodeBatchGenerator.ts:638](../../../src/ai_harness/nodeBatchGenerator.ts#L638), [jobQueue.ts:1016](../../../src/api/jobQueue.ts#L1016)). Mã nguồn và Graph-Lookup đã có sẵn trong prompt, nên AI không cần tự đọc thêm. Muốn bật lại thì đặt `NODE_ENABLE_TOOLS=true`.
2. **Ghi rõ định dạng trong prompt:** `node_batch_prompt.txt` và `tierInstruction` ghi `specs` là mảng `{ "key", "value" }`, `core` 4 phần tử và `short` 2 phần tử. Prompt cũng ngắn hơn (2.397 → 2.100 ký tự).
3. **Không đưa lại bản nháp sai:** ở nhánh có công cụ, bản nháp sai chỉ được đưa lại vào hội thoại khi AI thật sự đã gọi công cụ ([L319](../../../src/ai_harness/llmClient.ts#L319)). Thay đổi này có tác dụng với `module`, vì `module` vẫn bật công cụ.

**Kết quả đo:**

- 0 lượt gọi bị gửi 2 request.
- Token của `node` giảm khoảng 63%.

**Đánh đổi:** AI không còn tự gọi `kiem_tra_cu_phap_so_do` để sửa sơ đồ trước khi trả lời. Ở lần đo trước, AI gọi công cụ này 24–35 lần mỗi lượt trên TodoAppCloud. Hệ quả: số retry trên TodoAppCloud tăng từ 9 lên 15,5, và 10/256 sơ đồ bắt buộc bị bỏ. Lỗi chủ yếu là nhãn có `()` mà không bọc nháy.

---

## 9. Prompt `node_batch_prompt.txt` sau #26

Prompt được viết lại gọn hơn và ghi rõ hơn những gì code sẽ kiểm tra:

| Nội dung | Trước #26 | Sau #26 |
| :--- | :--- | :--- |
| Công cụ | "Vẫn có thể gọi `doc_ma_nguon_ham` hoặc `xem_ham_lien_quan`" | Bỏ: prompt nói đã cung cấp đủ mã nguồn và ngữ cảnh |
| `specs` | "4 cặp (`Mục đích`, …)" | Mảng `{ "key", "value" }` với tên `key` cố định; cấm object phẳng |
| `summary` | Ngắn, nêu mục đích và giá trị trả về | Như cũ, thêm "không bịa tên hàm", và chỉ bọc backtick cho tên có thật |
| Sơ đồ | Bọc nháy nhãn có dấu cách hoặc `()` | Thêm `:`; chỉ dùng `flowchart TD/LR` hoặc `sequenceDiagram` |

**Kết quả đo:** số hàm `core` có đủ 4 mục `specs` tăng từ 105 lên 119 trên 175 hàm ở TodoAppCloud, và từ 26 lên 69 trên 83 hàm ở monorepo.

---

## 10. Thay đổi ở `module` ảnh hưởng tới phép so sánh (`25b7bc4`, PR #22)

Phần này không thuộc chế độ `node`, nhưng là lý do `module` rẻ hơn 40–44% từ `8b15cb6`.

- **Prompt ngắn hơn:**
  - [system_prompt_v3.txt](../../../src/ai_harness/prompts/system_prompt_v3.txt) được rút gọn.
  - `specs` giờ là "đúng 5 cặp ngắn gọn" thay vì "tối thiểu 5 cặp giàu thông tin".
  - AI được dặn không cần gọi công cụ kiểm tra Mermaid, vì vòng tự kiểm tra sẽ chạy `mermaid.parse()`.
- **Hàm dài được rút gọn khi đọc:** dùng `truncateLongFunctionSnippet` (mục 4.2).
- **Ít báo nhầm tên bịa hơn:** [verifier.ts](../../../src/ai_harness/verifier.ts) bỏ qua thêm các tên phổ biến như `err.message`, `res.status`, `req.body`.
- **`compactPrompt` chưa được dùng trong pipeline:**
  - Chế độ này nén `code_map` còn 1 dòng mỗi hàm. Hiện chỉ các script benchmark ở `experiments/week3/` bật nó; [jobQueue.ts](../../../src/api/jobQueue.ts#L1080) không truyền `compactPrompt`.
  - Vì vậy con số −63,7% trong tên commit **không phải** mức giảm khi chạy qua API. Đo thực tế qua API giảm 40–44%.

---

## 11. Parser: tên route có đủ tiền tố (`cdb33b9`)

Thay đổi này ảnh hưởng tới tên và đường dẫn tài liệu, và tới câu tóm tắt mà Graph-Lookup đưa vào prompt.

- **Suy ra tiền tố:** [`computeFileMountPrefixes`](../../../src/parser/callGraph.ts#L179) đọc các lệnh `app.use("/api", apiRouter)` và `router.use("/projects", projectsRouter)` để suy ra tiền tố đầy đủ của từng file router. Hàm hỗ trợ:
  - Mount nhiều tầng.
  - Router tạo bằng hàm factory.
  - `require(...)` viết trực tiếp.
  - File re-export.
- **Ghép tiền tố:** [`applyMountPrefixToRouteName`](../../../src/parser/callGraph.ts#L158) ghép tiền tố vào tên route. Ví dụ `POST /login` thành `POST /api/auth/login`, và đường dẫn tài liệu thành `functions/server/routes/auth.js/POST_api_auth_login.md`.
- **Số hàm không đổi:** TodoAppCloud vẫn có 188 hàm trong `code_map`.

---

## 12. Kiểm thử được thêm

| File | Kiểm tra gì |
| :--- | :--- |
| `tests/vitest/chaos/node-batch-generator.test.ts` (`cdb33b9`, `2cce860`) | `require_mermaid`, dừng khi lỗi 401/403, gộp lô nhỏ, chọn model dự phòng |
| `tests/vitest/chaos/node-batch-generator.test.ts` (**#26**, +292 dòng) | Retry chỉ gửi hàm còn lỗi; dừng job khi 429 vượt ngưỡng; giữ `<` `>` trong code span; kiểm tra schema theo từng item; chặn tên bịa trong `summary`; mẫu số Mermaid |
| `tests/vitest/unit/parser/routeMountPrefix.test.ts` | Ghép tiền tố Express sub-router: nhiều tầng, factory, `require` trực tiếp |
| `tests/ai-harness.test.ts` (`baa4ebf`, `25b7bc4`, #26) | SEC-01/SEC-02: chặn tiêm lệnh ở cả nguồn và tóm tắt Graph-Lookup; rút gọn hàm dài |
| `tests/vitest/unit/parser-and-graph.test.ts` | `sortNodesBottomUp`: hàm lá trước, phát hiện đệ quy và gọi vòng |
| `tests/postman_collection.json` (#26) | Bộ Postman theo hợp đồng HTTP API và cấu hình mới |

Khi chạy với LLM mock trên `921b63b`, cả bộ đều đạt: typecheck không lỗi, Vitest 66/66, AI Harness 23/23.

---

## 13. Những gì còn cần làm cho phần RAG

Chi tiết và bằng chứng ở [mục 7 của báo cáo đầy đủ](BAO_CAO_DAY_DU.md#7-trạng-thái-các-lỗi).

| Ưu tiên | Việc | Nơi sửa |
| :--- | :--- | :--- |
| P1 | Tự bọc nháy nhãn Mermaid có `()` `{}` `:` trước khi chạy `mermaid.parse()`. Như vậy bớt được retry và sơ đồ bị bỏ mà không cần bật lại công cụ | `tools/checkMermaid.ts` hoặc ngay trước bước kiểm tra trong `generateNodeDocsInBatches` |
| P1 | Hạ ngưỡng `maxQuotaFallbackRatio` (ví dụ 10%), hoặc đưa `fallback_docs_count` vào `GET /jobs/:id` | `nodeBatchGenerator.ts` L1088, `jobQueue.ts` |
| P1 | Hết retry mà `markdown` vẫn có tên bịa: xoá tên bịa, hoặc dùng khung mẫu như đã làm với `summary` | `generateNodeDocsInBatches`, phần xử lý `lastTry` |
| P2 | `hallucinatedAfterRetry` không nên đếm tên bịa trong `summary` đã bị thay bằng bản tĩnh | L1046 |
| P2 | Hai hàm trùng tên trong cùng file bị trùng `path` | [`buildNodeDocPath`](../../../src/ai_harness/nodeBatchGenerator.ts#L152) |
| P2 | Cảnh báo khi số lô vượt `MAX_AI_NODE_BATCHES` | L360 |
