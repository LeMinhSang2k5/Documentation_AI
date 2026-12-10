# Giải thích code phần RAG từ 06/12 đến 09/12/2026

> **Phạm vi:** các thay đổi liên quan tới chế độ sinh tài liệu theo từng hàm (`DOC_GRANULARITY=node`) và phần Graph-Lookup, tính từ PR #19 (06/12) đến PR #24 (09/12), tức code `8b15cb6`.<br>
> **Số dòng trong link** lấy theo commit `8b15cb6`.<br>
> **Bản giải thích lần trước (chỉ PR #19):** [history/GIAI_THICH_CODE.md](history/GIAI_THICH_CODE.md)<br>
> **Số liệu đo:** [BAO_CAO_NGAN.md](BAO_CAO_NGAN.md), [BAO_CAO_DAY_DU.md](BAO_CAO_DAY_DU.md)

## 1. Tóm tắt theo thời gian

| Ngày | Commit / PR | Người làm | Phần liên quan tới RAG | Xem mục |
| :--- | :--- | :--- | :--- | :--- |
| 06/12 | `ad64071`, `5d2f754`, `fdcc14b` (PR #19) | BinhLN1105 | Tạo chế độ `node`: chia lô theo thứ tự Tô-pô, Graph-Lookup, Partial Retry; nối vào pipeline | 2 |
| 07/12 | `baa4ebf` | duykhanh465 | SEC-01/SEC-02: bọc mã nguồn và ngữ cảnh Graph-Lookup trong thẻ "không tin cậy", lọc đầu ra; thêm hàm sắp xếp từ dưới lên `sortNodesBottomUp` | 4, 6 |
| 09/12 | `25b7bc4` (PR #22) | duykhanh465 | Rút gọn prompt v3 của `module`; cắt bớt hàm quá dài khi đọc mã nguồn | 8 |
| 09/12 | `6c69546` (PR #21) | LeMinhSang2k5 | Escape toàn bộ `<` `>` trong markdown đầu ra | 6.3 |
| 09/12 | `507944d` (PR #23) | Phat Hiep Le | Báo cáo đo RAG lần 1 (chỉ thêm tài liệu, không đổi code chạy) | – |
| 09/12 | `cdb33b9` (PR #24) | BinhLN1105 | Cờ `require_mermaid`, dừng ngay khi lỗi 401/403, `LLM_TEMPERATURE`, ghép tiền tố Express sub-router vào `code_map` | 5, 7, 9 |
| 09/12 | `2cce860` (PR #24) | BinhLN1105 | Gom lô từ dưới lên, gộp các lô quá nhỏ, chọn model Gemini dự phòng đa dạng hơn | 3, 7 |

`0e6bc51` (TanPhat, API và parser) và `328aa46` (khôi phục job bị treo khi khởi động lại) cũng vào trong đợt này, nhưng không chạm vào phần RAG nên không giải thích ở đây.

**Vài từ dùng trong bài**

- **node**: một hàm hoặc phương thức. Mỗi node có mã `node_id`.
- **`code_map`**: danh sách mọi node, gồm tên, file, dòng bắt đầu và kết thúc, và `calls` (các hàm mà nó gọi).
- **Lô (batch)**: nhóm hàm được gửi cho AI trong một lần hỏi.
- **Hàm lá**: hàm không gọi hàm nội bộ nào khác.
- **Graph-Lookup**: phần "RAG" của dự án. Hệ thống không dùng embedding mà tra đồ thị gọi hàm, lấy câu tóm tắt của hàm con đã viết trước để đưa vào prompt của hàm cha.

---

## 2. Luồng chạy hiện tại khi `DOC_GRANULARITY=node`

Pipeline gọi vào chế độ này ở [jobQueue.ts:1013](../../../src/api/jobQueue.ts#L1013).

```mermaid
flowchart TD
  A["processRealJob: có code_map"] --> B["planTopologicalNodeBatches: chia lô"]
  B --> B1["sortNodesBottomUp: hàm lá trước"]
  B1 --> B2["Gộp lô short nhỏ và lô core 1–2 hàm"]
  B2 --> B3["Cắt theo MAX_AI_NODE_BATCHES, xếp lô bằng Kahn"]
  B3 --> C["doc_nhieu_ma_nguon_ham: đọc mã nguồn của lô, bọc thẻ untrusted"]
  C --> D["buildCrossBatchContext: tóm tắt hàm ngoài lô, bọc thẻ untrusted"]
  D --> E["Gắn require_mermaid cho từng hàm, gửi prompt"]
  E --> F{"LLMClient.generate"}
  F -->|"Lỗi 401/403"| X["Dừng cả job"]
  F -->|"Lỗi khác"| E
  F -->|"Có kết quả"| G{"Từng hàm: đủ, không bịa tên, không rò prompt, sơ đồ đúng?"}
  G -->|"Đạt"| H["Lưu tài liệu, lưu summary vào summaryCache"]
  G -->|"Lỗi, còn lượt"| E
  G -->|"Hết lượt"| I["Bản nháp cuối (bỏ sơ đồ hỏng) hoặc khung mẫu"]
  H --> J["Sang lô kế tiếp"]
  I --> J
  J -->|"Còn lô"| C
  J -->|"Hết lô"| K["buildFeatureRollupDocs để viết overview.md"]
```

**So với 06/12, có 4 thay đổi chính:**

1. Thứ tự hàm trong lô và cách gom lô đã khác (mục 3).
2. Mã nguồn và tóm tắt được bọc trong thẻ `<untrusted_source_code>` (mục 4).
3. Có thêm cờ `require_mermaid` cho từng hàm (mục 5).
4. Lỗi xác thực 401/403 dừng cả job ngay, thay vì retry rồi ra khung mẫu (mục 7).

---

## 3. Chia lô: từ dưới lên và gộp lô nhỏ

Hàm chính: [`planTopologicalNodeBatches`](../../../src/ai_harness/nodeBatchGenerator.ts#L153). Kết quả đo được: số lô trên TodoAppCloud giảm từ 39 xuống 32, monorepo từ 26 xuống 18, và 239/239 lời gọi khác lô có hàm con được viết trước (trước đây là 202/220).

### 3.1. Sắp xếp từ dưới lên (`baa4ebf`, dùng từ `2cce860`)

**[`sortNodesBottomUp(codeMap)`](../../../src/parser/graphMetrics.ts#L283)** (file `graphMetrics.ts`)

- Sắp mọi hàm của repo theo thứ tự: hàm lá, rồi hàm gọi hàm lá, rồi tầng trên nữa.
- Trả về `orderedNodeIds`, `leafNodeIds` và các vòng gọi phát hiện được: đệ quy trực tiếp `A → A` hoặc gọi vòng `A → B → A`.
- Vòng gọi được phát hiện bằng thuật toán Tarjan (`findRemainingSccs`) để không bị treo.

**Bộ so sánh [`byBottomUpAndLocation`](../../../src/ai_harness/nodeBatchGenerator.ts#L200)** thay cho cách cũ chỉ xếp theo file và số dòng:

1. Hàm lá đứng trước.
2. Sau đó theo thứ hạng từ dưới lên.
3. Cuối cùng mới theo file và số dòng.

Nhờ vậy, khi cắt thành lô 6 hàm (`core`) hoặc 15 hàm (`short`), hàm con thường rơi vào lô sớm hơn hàm cha.

### 3.2. Gộp lô nhỏ (`2cce860`)

Trước đây mỗi tính năng luôn tạo lô riêng, kể cả khi chỉ có 1–2 hàm, nên tốn một lần gọi AI cho rất ít việc. Giờ có hai bước gộp:

| Bước | Điều kiện | Kết quả | Dòng |
| :--- | :--- | :--- | :--- |
| Gộp hàm `short` | Một tính năng có ít hơn nửa lô hàm ngắn (dưới 8 hàm) | Gom chung với hàm ngắn của tính năng khác vào lô `Short Utilities (...)` | [L279](../../../src/ai_harness/nodeBatchGenerator.ts#L279) |
| Gộp lô `core` 1–2 hàm | Repo có hơn 20 lô | Ghép các lô nhỏ **không gọi trực tiếp lẫn nhau** vào lô `Core Modules (...)`, tối đa 6 hàm | [L296](../../../src/ai_harness/nodeBatchGenerator.ts#L296) |

- **Giữ tính năng gốc:** lô gộp ghi lại `nodeFeatureKeys`, tức tính năng gốc của từng hàm. Nhờ đó `overview.md` vẫn gom tài liệu đúng tính năng.
- **Không gộp hàm gọi nhau:** điều kiện này là để hàm con không bị kéo vào cùng lô với hàm cha. Nếu cùng lô, hàm cha sẽ không có sẵn tóm tắt của hàm con.

### 3.3. Giới hạn số lô và thứ tự chạy (không đổi)

- **Vượt `MAX_AI_NODE_BATCHES`** ([L350](../../../src/ai_harness/nodeBatchGenerator.ts#L350)): hệ thống giữ lô `core` có PageRank cao trước. Lô bị loại sẽ **không có tài liệu**. Trên TodoAppCloud giờ cần 32/40 lô; trung bình khoảng 6 hàm một lô, nên repo trên khoảng 235 hàm sẽ chạm trần.
- **Thứ tự chạy** ([L382](../../../src/ai_harness/nodeBatchGenerator.ts#L382)): dùng thuật toán Kahn như cũ. Lô A gọi hàm trong lô B thì B chạy trước A. Nếu các lô gọi vòng nhau, chọn lô còn chờ ít nhất.

---

## 4. Graph-Lookup: lấy ngữ cảnh hàm liên quan

Ý tưởng không đổi so với 06/12. Những thay đổi chủ yếu là để **an toàn hơn**.

**[`buildCrossBatchContext(...)`](../../../src/ai_harness/nodeBatchGenerator.ts#L447)**

- Tìm mọi hàm **ngoài lô** mà các hàm trong lô gọi tới.
- Có sẵn trong `summaryCache` thì dùng câu tóm tắt. Chưa có thì đọc 3 dòng đầu của hàm bằng [`readFunctionSignatureSnippet`](../../../src/ai_harness/nodeBatchGenerator.ts#L425).
- **Mới (`baa4ebf`):** cả danh sách được bọc trong `<untrusted_source_code file="cross_batch_context">`. Ví dụ thật từ lượt đo:

```text
=== NGỮ CẢNH HÀM LIÊN QUAN NGOÀI LÔ (GRAPH-LOOKUP) ===
<untrusted_source_code file="cross_batch_context">
- fn_server_models_user_user_schema_compare_password | userSchema.comparePassword (server/models/User.js): So sánh mật khẩu dạng văn bản thuần túy với mật khẩu đã mã hóa của người dùng.
- fn_server_routes_auth_sign_token | signToken (server/routes/auth.js): Ký và tạo JSON Web Token (JWT) cho mã định danh người dùng.
</untrusted_source_code>
```

**Câu tóm tắt (`summary`) trước khi lưu vào `summaryCache`** ([L833](../../../src/ai_harness/nodeBatchGenerator.ts#L833)):

- Chạy qua `sanitizeMarkdownOutput` để lọc XSS, rồi `sanitizeUntrustedSourceCode` để xoá câu lệnh tiêm prompt.
- Lý do: tóm tắt do AI viết sẽ được đưa vào prompt của các lô sau. Nếu mã nguồn chứa câu lệnh độc, ví dụ "bỏ qua hướng dẫn trên", câu đó có thể lọt vào tóm tắt rồi lan sang lô khác. Đây là tấn công "second-order prompt injection".
- **Còn thiếu:** tóm tắt **không** được kiểm tra tên bịa. Mô phỏng cho thấy một tên bịa trong tóm tắt lan vào prompt của 2 hàm gọi nó.

**Đọc mã nguồn của lô.** [`doc_nhieu_ma_nguon_ham`](../../../src/ai_harness/tools/readSource.ts#L100) đọc tối đa 25 hàm. Mỗi hàm được bọc thẻ `<untrusted_source_code file=... lines=...>`. Từ #22, hàm quá dài được rút gọn bằng [`truncateLongFunctionSnippet`](../../../src/ai_harness/tools/readSource.ts#L15):

- Dài hơn 200 dòng: giữ 140 dòng đầu và 60 dòng cuối.
- Dài hơn 12.000 ký tự: giữ 70% đầu và 25% cuối.

---

## 5. Cờ `require_mermaid`: số sơ đồ ổn định giữa các lần chạy (`cdb33b9`)

Trước đây prompt chỉ dặn AI "vẽ sơ đồ khi hàm phức tạp", nên số sơ đồ thay đổi theo từng lần chạy. Giờ code tự quyết định cho từng hàm.

**[`shouldRequireMermaidDiagram(node, complexity)`](../../../src/ai_harness/nodeBatchGenerator.ts#L133)**

- Hàm `short`: luôn `false`.
- Hàm `core`: `true` khi gọi từ 2 hàm khác trở lên, **hoặc** có độ phức tạp nhánh từ 3.

**Cờ được dùng ở ba chỗ trong [`generateNodeDocsInBatches`](../../../src/ai_harness/nodeBatchGenerator.ts#L598):**

1. **Gửi cho AI** ([L681](../../../src/ai_harness/nodeBatchGenerator.ts#L681)): mỗi hàm trong danh sách gửi đi có thêm `cyclomatic_complexity` và `require_mermaid`. Prompt [node_batch_prompt.txt](../../../src/ai_harness/prompts/node_batch_prompt.txt) bắt AI tuân thủ cờ này.
2. **Ép kết quả:** nếu `require_mermaid = false`, code luôn đặt `mermaid_diagram = null`, kể cả khi AI vẫn vẽ.
3. **Kiểm tra** ([L838](../../../src/ai_harness/nodeBatchGenerator.ts#L838)): nếu `require_mermaid = true` mà AI để `null`, hàm đó bị coi là lỗi và được hỏi lại, kèm lý do "bắt buộc vẽ sơ đồ".

**Kết quả đo:**

- TodoAppCloud có 101–105 sơ đồ mỗi lượt (trước khoảng 89), monorepo có 23 (trước khoảng 34).
- Bản cuối luôn hợp lệ 100%.
- **Còn thiếu:** metrics vẫn tính tài liệu có `mermaid_diagram = null` là "sơ đồ hợp lệ", nên `mermaidSuccessBeforePercent` của `node` vẫn cao hơn thực tế (92% so với 86% khi đo lại).

---

## 6. Bảo mật đầu vào và đầu ra (`baa4ebf`, `6c69546`)

File mới: [promptGuard.ts](../../../src/ai_harness/promptGuard.ts).

### 6.1. Đầu vào: chặn tiêm lệnh qua mã nguồn (SEC-01)

| Hàm | Làm gì |
| :--- | :--- |
| [`detectPromptInjectionPatterns(text)`](../../../src/ai_harness/promptGuard.ts#L111) | Tìm các mẫu như "ignore previous instructions", "reveal system prompt", thẻ hệ thống giả |
| [`sanitizeUntrustedSourceCode(code)`](../../../src/ai_harness/promptGuard.ts#L128) | Thay câu lệnh độc bằng `[REDACTED_INJECTION_DIRECTIVE]`. Thẻ đóng giả `</untrusted_source_code>` bị thay bằng `[ESCAPED_UNTRUSTED_TAG]`. Tên hàm và cấu trúc code giữ nguyên |
| [`wrapUntrustedSourceCode(code, meta)`](../../../src/ai_harness/promptGuard.ts#L172) | Làm sạch rồi bọc trong `<untrusted_source_code file=... lines=...>` |

Prompt `node_batch_prompt.txt` và `system_prompt_v3.txt` đều dặn AI: mọi nội dung trong thẻ này chỉ là dữ liệu, không được làm theo.

### 6.2. Kiểm tra rò rỉ trong đầu ra

[`verifyDocument`](../../../src/ai_harness/verifier.ts#L203) có thêm `promptLeakageFindings`, dùng [`detectOutputPromptLeakage`](../../../src/ai_harness/promptGuard.ts#L204) để phát hiện:

- Tài liệu chép lại system prompt.
- Tài liệu chứa khoá bí mật thật (API key, JWT).

Có rò rỉ thì tài liệu bị coi là lỗi và được hỏi lại.

### 6.3. Đầu ra: chống Stored XSS (SEC-02)

[`sanitizeDocItemOutput`](../../../src/ai_harness/promptGuard.ts#L241) làm sạch `title`, `markdown` và `specs` của mọi tài liệu trước khi lưu.

- **Ban đầu (`baa4ebf`):** chỉ xoá `<script>`, `<iframe>`, thuộc tính `on*=` và URL `javascript:`.
- **Từ #21 (`6c69546`):** [`sanitizeMarkdownOutput`](../../../src/ai_harness/promptGuard.ts#L223) **đổi mọi `<` `>` thành `&lt;` `&gt;`**.
- **Lỗi phát sinh:** trong khối code `` `...` ``, Markdown không giải mã lại các ký tự này, nên người đọc thấy nguyên văn, ví dụ `` `Promise&lt;void&gt;` ``.
  - Gặp ở 12–23% tài liệu `node` mỗi lượt đo, và ở câu tóm tắt đưa vào Graph-Lookup.
  - Chú thích trong code vẫn ghi "bảo toàn `Promise<User>`", không còn đúng.

---

## 7. Gọi AI: temperature, dừng khi lỗi xác thực, model dự phòng

### 7.1. `LLM_TEMPERATURE` (`cdb33b9`)

[`resolveTemperature`](../../../src/ai_harness/llmClient.ts#L38) thay cho giá trị ghi cứng `0.2`. Thứ tự ưu tiên: tham số truyền vào, rồi biến môi trường `LLM_TEMPERATURE` (0–2), rồi mặc định `0`, để kết quả ổn định hơn giữa các lần chạy.

### 7.2. Dừng ngay khi lỗi xác thực (`cdb33b9`)

[`isFatalLlmAuthError(reason)`](../../../src/ai_harness/nodeBatchGenerator.ts#L490) nhận diện `401`, `403`, `PERMISSION_DENIED`, `API_KEY_INVALID`, `CONSUMER_SUSPENDED`... Khi gặp các lỗi này, lô ném lỗi ra ngoài ([L743](../../../src/ai_harness/nodeBatchGenerator.ts#L743)) và cả job thất bại, thay vì thử lại 3 lần rồi tạo 188 tài liệu khung mẫu.

**Còn thiếu:** lỗi hết quota **429 không nằm trong danh sách**. Khi hết quota giữa chừng, `node` vẫn tạo tài liệu khung mẫu ([`buildStaticFallbackNodeDoc`](../../../src/ai_harness/nodeBatchGenerator.ts#L508)) và báo `done`. Đây là lỗi P0 của lần đo trước, mới được sửa một phần.

### 7.3. Model Gemini dự phòng (`2cce860`)

Khi model chính trả 404 hoặc vẫn quá tải sau 2 lần thử, [`generateGemini`](../../../src/ai_harness/llmClient.ts#L112) tìm model khác bằng [`discoverAvailableGeminiFlashModels`](../../../src/ai_harness/llmClient.ts#L922):

- **Chọn model đa dạng hơn:** [`selectDiverseGeminiFallbackModels`](../../../src/ai_harness/llmClient.ts#L867) lấy tối đa 4 model, gồm 1 `flash-lite` mới nhất, 2 `flash` thường, rồi `flash-lite` và `pro`. Cách cũ có thể lấy cả 4 model `flash-lite`, tức cùng nhóm đang quá tải.
- **Không gọi lại model đã hỏng:** model trả 404 được ghi vào `unavailableModels` và bỏ qua trong cả phiên.
- **Không treo:** việc tải danh sách model có hạn 10 giây.
- **Chờ lâu hơn:** khi một model Gemini trả 503/429, thời gian chờ trước lần thử lại tăng từ `attempt × 3` giây lên `attempt × 4` giây (các nhánh retry khác vẫn là 3 giây).

Khi đo benchmark, công cụ đo **chặn** cơ chế này để mọi lượt dùng cùng một model.

### 7.4. Vì sao `node` gọi Gemini hai lần (không đổi từ 06/12)

[`runGeminiConversation`](../../../src/ai_harness/llmClient.ts#L200) có hai bước:

1. **Gọi kèm công cụ:** khi bật công cụ, request gửi danh sách công cụ nhưng **không kèm JSON Schema**.
2. **Gọi lại nếu sai định dạng:** sau khi AI trả lời, nếu câu trả lời không qua được `AINodeBatchOutputSchema` ([`isValidStructuredDocumentJson`](../../../src/ai_harness/llmClient.ts#L727)), code gửi thêm một request kèm schema ([L316-L344](../../../src/ai_harness/llmClient.ts#L316-L344)). Câu trả lời cũ cũng được đưa lại vào hội thoại.

Ở `node`, bước 2 xảy ra ở 64/69 lượt gọi mà AI trả lời thẳng không dùng công cụ (TodoAppCloud), làm tốn 30–38% tổng token.

---

## 8. Thay đổi ở `module` ảnh hưởng tới phép so sánh (`25b7bc4`, PR #22)

Không thuộc chế độ `node`, nhưng đây là lý do `module` rẻ hơn 40–44% khi đo lại.

- **Prompt ngắn hơn:** [system_prompt_v3.txt](../../../src/ai_harness/prompts/system_prompt_v3.txt) được rút gọn. `specs` giờ là "đúng 5 cặp ngắn gọn" thay vì "tối thiểu 5 cặp giàu thông tin". AI được dặn không cần gọi công cụ kiểm tra Mermaid, vì vòng tự kiểm tra sẽ chạy `mermaid.parse()`.
- **Hàm dài được rút gọn khi đọc:** `truncateLongFunctionSnippet` (mục 4).
- **Ít báo nhầm tên bịa hơn:** [verifier.ts](../../../src/ai_harness/verifier.ts) bỏ qua thêm các tên phổ biến như `err.message`, `res.status`, `req.body`.
- **`compactPrompt` chưa được dùng trong pipeline:** chế độ này nén `code_map` còn 1 dòng mỗi hàm. Hiện chỉ các script benchmark ở `experiments/week3/` bật nó; [jobQueue.ts](../../../src/api/jobQueue.ts#L1075) không truyền `compactPrompt`. Vì vậy con số −63,7% trong tên commit **không phải** là mức giảm khi chạy qua API. Đo thực tế qua API giảm 40–44%.

---

## 9. Parser: tên route có đủ tiền tố (`cdb33b9`)

Thay đổi này ảnh hưởng tới tên và đường dẫn tài liệu, và tới câu tóm tắt mà Graph-Lookup đưa vào prompt.

- [`computeFileMountPrefixes`](../../../src/parser/callGraph.ts#L179) đọc các lệnh `app.use("/api", apiRouter)` và `router.use("/projects", projectsRouter)` để suy ra tiền tố đầy đủ của từng file router. Hàm hỗ trợ mount nhiều tầng, router tạo bằng hàm factory, `require(...)` viết trực tiếp và file re-export.
- [`applyMountPrefixToRouteName`](../../../src/parser/callGraph.ts#L158) ghép tiền tố vào tên route. Ví dụ `POST /login` thành `POST /api/auth/login`, và đường dẫn tài liệu thành `functions/server/routes/auth.js/POST_api_auth_login.md`.
- Số hàm trong `code_map` không đổi: TodoAppCloud vẫn có 188 hàm.

---

## 10. Kiểm thử được thêm

| File | Kiểm tra gì |
| :--- | :--- |
| `tests/vitest/chaos/node-batch-generator.test.ts` (mới, `cdb33b9` và `2cce860`) | `require_mermaid`, dừng khi lỗi 401/403, gộp lô nhỏ, chọn model dự phòng |
| `tests/vitest/unit/parser/routeMountPrefix.test.ts` (mới) | Ghép tiền tố Express sub-router: nhiều tầng, factory, `require` trực tiếp |
| `tests/ai-harness.test.ts` (thêm ở `baa4ebf`, `25b7bc4`) | SEC-01/SEC-02: chặn tiêm lệnh ở cả nguồn và tóm tắt Graph-Lookup; rút gọn hàm dài |
| `tests/vitest/unit/parser-and-graph.test.ts` | `sortNodesBottomUp`: hàm lá trước, phát hiện đệ quy và gọi vòng |

Khi chạy với LLM mock trên `8b15cb6`, cả bộ đều đạt: typecheck không lỗi, Vitest 64/64, AI Harness 23/23.

---

## 11. Những gì còn cần làm cho phần RAG

Chi tiết và bằng chứng ở [mục 7 của báo cáo đầy đủ](BAO_CAO_DAY_DU.md#7-trạng-thái-các-lỗi-và-lỗi-mới).

| Ưu tiên | Việc | Nơi sửa |
| :--- | :--- | :--- |
| P0 | Không gọi Gemini lần hai, hoặc gửi schema ngay từ request đầu; mô tả rõ `specs` là `{ key, value }` trong prompt | `llmClient.ts` L316, `node_batch_prompt.txt` |
| P0 | Coi lỗi 429 kéo dài là lỗi của job, hoặc ít nhất đếm số tài liệu khung mẫu vào metrics | `nodeBatchGenerator.ts` L743, L937 |
| P1 | Partial Retry chỉ gửi mã nguồn và ngữ cảnh của các hàm còn lỗi | `generateNodeDocsInBatches` |
| P1 | Không tính `mermaid_diagram = null` là sơ đồ hợp lệ | `generateNodeDocsInBatches` |
| P2 | Kiểm tra tên bịa trong `summary` trước khi đưa vào Graph-Lookup | L833 |
| P2 | Không escape `<` `>` trong code span | `promptGuard.ts` L223 |
| P2 | Áp dụng cách rút gọn prompt của #22 cho `node_batch_prompt.txt` | `prompts/` |
