# Giải thích code ngày 06/12/2026

> **Bản lưu trữ.** Đo trên code `93e1cdd` (trước merge #21, #22, #23). Số dòng trong link mã nguồn theo commit này. Bản hiện hành: [../BAO_CAO_NGAN.md](../BAO_CAO_NGAN.md), [../BAO_CAO_DAY_DU.md](../BAO_CAO_DAY_DU.md).

> **Phạm vi:** 3 commit của BinhLN1105 ngày 06/12/2026 (KAN-20), đã merge vào `main` qua PR #19

**Mục tiêu:** trước đây một tài liệu gom nhiều hàm (`module`). Code mới cho phép viết **một tài liệu riêng cho mỗi hàm** (`node`), và tự đưa tóm tắt của các hàm liên quan vào prompt cho AI.

Số liệu so sánh hai chế độ: [báo cáo ngắn](BAO_CAO_NGAN.md).

## 1. Tóm tắt

| Commit | Làm gì | Xem mục |
| :--- | :--- | :--- |
| `ad64071` | Viết bộ sinh tài liệu riêng cho từng hàm | 3, 4 |
| `5d2f754` | Nối bộ sinh đó vào pipeline; tìm framework sâu 2 cấp thư mục | 5 |
| `fdcc14b` | Viết kiểm thử cho hai phần trên | 6 |

**Vài từ dùng trong bài**

- **node**: một hàm hoặc phương thức trong mã nguồn. Mỗi node có mã riêng là `node_id`.
- **`code_map`**: danh sách mọi node, gồm tên, file, dòng bắt đầu, dòng kết thúc và `calls` (các hàm mà nó gọi).
- **Lô (batch)**: nhóm hàm được gửi cho AI trong một lần hỏi.
- **Hàm lá**: hàm không gọi hàm nội bộ nào khác.
- **`DocItem`**: một tài liệu trong kết quả trả về cho Nhóm 2.2.

## 2. Luồng chạy khi `DOC_GRANULARITY=node`

```mermaid
flowchart TD
  A["processRealJob: có code_map"] --> B["planTopologicalNodeBatches: chia lô, xếp thứ tự"]
  B --> C["doc_nhieu_ma_nguon_ham: đọc mã nguồn của lô"]
  C --> D["buildCrossBatchContext: lấy tóm tắt hàm ngoài lô"]
  D --> E["LLMClient.generate: hỏi AI"]
  E --> F{"Từng hàm đạt kiểm tra?"}
  F -->|"Đạt"| G["Lưu tài liệu và tóm tắt"]
  F -->|"Lỗi hoặc thiếu, còn lượt"| E
  F -->|"Hết lượt"| H["Dùng bản nháp cuối hoặc khung mẫu"]
  G --> I["Sang lô kế tiếp"]
  H --> I
  I -->|"Còn lô"| C
  I -->|"Hết lô"| J["buildFeatureRollupDocs: gom tóm tắt để viết overview.md"]
```

**Ví dụ:** `login` gọi `hashPassword`. Hệ thống viết tài liệu cho `hashPassword` trước và giữ lại câu tóm tắt. Khi tới lô chứa `login`, câu tóm tắt đó được đưa sẵn vào prompt, nên AI biết `hashPassword` làm gì mà không phải đọc lại.

## 3. Commit `ad64071`: bộ sinh tài liệu theo từng hàm

File chính: [nodeBatchGenerator.ts](../../../../src/ai_harness/nodeBatchGenerator.ts), 757 dòng, hoàn toàn mới.

### 3.1. Nhóm hàm chia lô

**[`buildNodeComplexityMap(parsedFiles)`](../../../../src/ai_harness/nodeBatchGenerator.ts#L89)**
Tạo bảng tra độ phức tạp của từng hàm, tức số nhánh rẽ. Mỗi hàm được lưu dưới vài khóa khác nhau (có tên hàm, có tên lớp, chỉ có file và dòng) để vẫn tìm được khi tên trong `code_map` viết hơi khác.

**[`getNodeComplexity(node, complexityMap)`](../../../../src/ai_harness/nodeBatchGenerator.ts#L104)**
Tra bảng trên: thử khóa có tên hàm, rồi khóa chỉ có vị trí. Không thấy thì trả về 1.

**[`isCoreBusinessNode(node, complexity)`](../../../../src/ai_harness/nodeBatchGenerator.ts#L113)**
Quyết định hàm thuộc loại `core` (viết kỹ) hay `short` (viết gọn). Hàm là `core` nếu thỏa **một** trong ba điều kiện: độ phức tạp từ 2, có gọi hàm nội bộ khác, hoặc dài từ 5 dòng.

**[`buildNodeDocPath(node)`](../../../../src/ai_harness/nodeBatchGenerator.ts#L119)**
Tạo đường dẫn tài liệu, ví dụ `functions/src/security/hash.ts/hashPassword.md`. Ký tự lạ trong tên hàm được đổi thành `_`.
*Hạn chế:* hai hàm trùng tên trong cùng file sẽ có cùng đường dẫn.

**[`planTopologicalNodeBatches(codeMap, fullRepoCodeMap, parsedFiles, options)`](../../../../src/ai_harness/nodeBatchGenerator.ts#L130)**
Hàm lập kế hoạch, trả về danh sách lô đã xếp thứ tự. Các bước:

1. Gom hàm theo tính năng nghiệp vụ, để hàm liên quan nằm gần nhau.
2. Trong mỗi tính năng, tách `core` và `short`, rồi xếp theo file và số dòng.
3. Cắt thành lô: mặc định 6 hàm `core` hoặc 15 hàm `short` mỗi lô.
4. Nếu vượt `maxNodeBatches`, giữ lô `core` trước, rồi ưu tiên lô có PageRank cao (chứa hàm quan trọng trong đồ thị gọi). Lô bị loại sẽ **không có tài liệu**.
5. Ghi nhận phụ thuộc: lô A gọi hàm trong lô B thì B phải chạy trước A.
6. Xếp thứ tự bằng thuật toán Kahn: luôn chọn lô không còn phải chờ lô nào. Nếu các lô gọi vòng nhau, chọn lô còn chờ ít nhất để không bị treo.

Vì sắp theo lô chứ không theo từng hàm, và có gọi vòng, nên không phải lời gọi nào cũng đúng thứ tự. Kết quả đo: 202/220 lời gọi khác lô có hàm con được viết trước.

### 3.2. Nhóm hàm lấy ngữ cảnh: phần RAG (Graph-Lookup)

Đây không phải RAG vector: hệ thống không dùng embedding mà tra đồ thị gọi hàm để tìm đúng hàm liên quan.

**[`readFunctionSignatureSnippet(node, repoDir)`](../../../../src/ai_harness/nodeBatchGenerator.ts#L287)**
Đọc tối đa 3 dòng đầu của hàm, gộp thành một dòng không quá 180 ký tự. Dùng khi hàm được gọi chưa có tóm tắt. Hàm này chặn đường dẫn trỏ ra ngoài thư mục repo; nếu không đọc được file thì chỉ trả về tên và vị trí.

**[`buildCrossBatchContext(batchNodes, fullRepoCodeMap, summaryCache, repoDir)`](../../../../src/ai_harness/nodeBatchGenerator.ts#L309)**
Tìm mọi hàm **ngoài lô** mà các hàm trong lô gọi tới. Có tóm tắt thì dùng tóm tắt, chưa có thì dùng đoạn đầu hàm. Kết quả là một danh sách ngắn để đưa vào prompt.

### 3.3. Nhóm hàm phụ

**[`loadDefaultNodeBatchPrompt()`](../../../../src/ai_harness/nodeBatchGenerator.ts#L79)**
Đọc prompt từ `node_batch_prompt.txt`. Nếu file thiếu hoặc rỗng thì dùng bản prompt ngắn viết sẵn trong code.

**[`stripJsonWrapper(raw)`](../../../../src/ai_harness/nodeBatchGenerator.ts#L345)**
Bỏ dấu bọc ` ```json ` mà AI hay thêm quanh JSON, để `JSON.parse` đọc được.

**[`buildStaticFallbackNodeDoc(node, fullRepoCodeMap)`](../../../../src/ai_harness/nodeBatchGenerator.ts#L353)**
Tạo tài liệu dạng khung mẫu, không cần AI, chỉ có tên hàm, vị trí và các hàm được gọi. Nhờ vậy hàm nào trong lô cũng có tài liệu, nhưng nội dung không giải thích hàm làm gì.

**[`buildFeatureRollupDocs(entries)`](../../../../src/ai_harness/nodeBatchGenerator.ts#L398)**
Gom tài liệu từng hàm thành một bản tóm tắt cho mỗi tính năng, lấy tối đa 12 tóm tắt. Bản này chỉ dùng để viết `overview.md`, không nằm trong kết quả trả về.

### 3.4. Hàm điều phối chính

**[`generateNodeDocsInBatches(params)`](../../../../src/ai_harness/nodeBatchGenerator.ts#L443)**
Gọi tất cả các hàm trên. Với mỗi lô:

1. Nghỉ một khoảng nếu dùng AI thật, để hạn chế lỗi 429.
2. Đọc mã nguồn các hàm trong lô và lấy ngữ cảnh ngoài lô.
3. Gửi prompt, yêu cầu AI trả về mảng `items`, mỗi phần tử là một hàm.
4. Kiểm tra JSON. Nếu gọi AI lỗi hoặc JSON sai thì thử lại cả lô.
5. Kiểm tra riêng từng hàm: có bị thiếu không, có bịa tên không, sơ đồ Mermaid có đúng cú pháp không.
6. Hàm đạt thì lưu lại. Hàm lỗi được hỏi lại kèm lý do, tối đa 2 lần. Đây là **Partial Retry**.
7. Hết lượt mà vẫn lỗi: có bản nháp thì dùng bản nháp cuối (xóa sơ đồ nếu sơ đồ hỏng), không có thì dùng khung mẫu.

Hàm trả về danh sách tài liệu, bản tóm tắt theo tính năng, số token, số lần gọi công cụ, số lần thử và kết quả kiểm tra từng hàm.

## 4. Commit `ad64071`: các file được sửa kèm

**[llmClient.ts](../../../../src/ai_harness/llmClient.ts)** (nơi gọi AI)

| Hàm | Thay đổi |
| :--- | :--- |
| [`runGeminiConversation`](../../../../src/ai_harness/llmClient.ts#L159) | Nhận JSON Schema tùy chọn qua `responseJsonSchema`. Không truyền thì dùng schema cũ của `module`. Câu nhắc "hãy xuất JSON" cũng đổi theo chế độ. |
| [`generateOpenAI`](../../../../src/ai_harness/llmClient.ts#L327) | Đổi bước kiểm tra JSON và câu nhắc theo chế độ, tương tự trên. |
| [`generateMock`](../../../../src/ai_harness/llmClient.ts#L481) | Thêm chế độ giả lập `node_batch`: tự tạo tài liệu mẫu cho từng hàm để kiểm thử không cần mạng. |
| [`isValidStructuredDocumentJson`](../../../../src/ai_harness/llmClient.ts#L683) | Thêm tham số `isNodeBatch` để chọn đúng schema khi kiểm tra. |

**[schema.ts](../../../../src/ai_harness/schema.ts)** (khuôn dữ liệu AI phải trả về)

| Tên | Vai trò |
| :--- | :--- |
| `AINodeDocItemSchema` | Khuôn cho một hàm: `node_id`, `title`, `summary`, `specs`, `markdown`, `mermaid_diagram` |
| `AINodeBatchOutputSchema` | Khuôn cho cả lô: mảng `items` có ít nhất 1 phần tử |
| `AI_NODE_BATCH_JSON_SCHEMA` | Cùng khuôn đó, ở dạng gửi cho AI |

**Các file còn lại**

- [node_batch_prompt.txt](../../../../src/ai_harness/prompts/node_batch_prompt.txt): prompt mới, yêu cầu đủ mọi `node_id`, không bịa tên, và viết `summary` 1–2 câu cho lô sau dùng.
- [harnessTypes.ts](../../../../src/ai_harness/harnessTypes.ts): thêm kiểu cho `responseJsonSchema` và chế độ giả lập `node_batch`.
- [index.ts](../../../../src/ai_harness/index.ts): export các hàm và kiểu mới.

## 5. Commit `5d2f754`: nối vào pipeline và tìm framework

### 5.1. [jobQueue.ts](../../../../src/api/jobQueue.ts)

**[`constructor` của `TreeSitterJobQueue`](../../../../src/api/jobQueue.ts#L806)**
Đọc thêm hai cấu hình. Tùy chọn truyền trong code được ưu tiên hơn biến môi trường.

| Cấu hình | Mặc định | Ý nghĩa |
| :--- | :--- | :--- |
| `DOC_GRANULARITY` | `module` | Chỉ giá trị `node` mới bật chế độ mới; giá trị khác đều về `module` |
| `MAX_AI_NODE_BATCHES` | 40 | Số lô tối đa cho một job |

**[`processRealJob`](../../../../src/api/jobQueue.ts#L901)**
Hàm chạy toàn bộ một job, nay rẽ thành hai nhánh:

- **`node`**: gọi `generateNodeDocsInBatches`, rồi ghi kết quả kiểm tra từng hàm vào số liệu.
- **`module`**: giữ cách làm cũ, code chỉ được chuyển vào nhánh `else`.

Sau đó hai nhánh nhập lại để viết `overview.md`. Nhánh `node` dùng bản tóm tắt theo tính năng để prompt không quá dài. Ở chế độ `node`, `overview.md` đứng **đầu** danh sách tài liệu; ở `module` nó đứng **cuối**. Metadata của job có thêm `doc_granularity`.

### 5.2. [projectDetector.ts](../../../../src/parser/projectDetector.ts)

**[`detectProjectInfo`](../../../../src/parser/projectDetector.ts#L172)**
Trước đây chỉ tìm framework ở thư mục gốc và một cấp con. Nay tìm thêm cấp thứ hai, ví dụ `apps/web/package.json`. Danh sách thư mục bỏ qua có thêm `target`, `venv`, `__pycache__`, `coverage`, `vendor`. Thay đổi này có tác dụng ở **cả hai chế độ**.

Kết quả đo trên `next-fast-turbo`: trước không tìm thấy framework nào, sau tìm được FastAPI, Next.js, React và Tailwind CSS.

### 5.3. `.env.example`

Thêm hai biến ở trên, và giảm `AI_INTER_DOC_DELAY_MS` từ 8000 xuống 2500. Với key miễn phí và repo lớn, chú thích trong file vẫn khuyên dùng 8000.

## 6. Commit `fdcc14b`: kiểm thử

| Bài kiểm thử | Chứng minh điều gì |
| :--- | :--- |
| Chia lô và thứ tự | `hashPassword` đứng trước `login`; hàm ngắn vào lô `short`; gọi vòng không làm treo |
| Graph-Lookup và Partial Retry | Tóm tắt của `hashPassword` có trong prompt của lô sau. AI giả cố tình trả sơ đồ hỏng và bỏ sót một hàm; hệ thống sửa được sau 1 lần hỏi lại |
| Dự phòng | AI trả về nội dung không phải JSON thì vẫn có tài liệu khung mẫu |
| Pipeline `node` | Repo mẫu 2 hàm cho đúng 3 tài liệu: `overview.md` và 2 tài liệu hàm |

Ba bài đầu ở [node-batch-generator.test.ts](../../../tests/vitest/chaos/node-batch-generator.test.ts), bài cuối ở [jobQueue.pipeline.test.ts](../../../tests/vitest/integration/jobQueue.pipeline.test.ts). Tất cả dùng AI giả lập. Bộ Vitest trên `main` đạt 46/46.

Commit này không có bài kiểm thử riêng cho việc tìm framework ở cấp 2.

## 7. Những điểm cần lưu ý

| Hàm | Vấn đề |
| :--- | :--- |
| `generateNodeDocsInBatches` | Hết quota thì dùng khung mẫu nhưng job vẫn báo `done`, 0% ảo giác |
| `runGeminiConversation` | Ở chế độ `node`, câu trả lời đầu thường bị bỏ và phải hỏi lại, tốn 35–37% token. Nguyên nhân chưa xác nhận |
| `generateNodeDocsInBatches` | Partial Retry chỉ xin lại hàm lỗi, nhưng vẫn gửi mã nguồn của cả lô |
| `planTopologicalNodeBatches` | Repo cần hơn 40 lô sẽ thiếu tài liệu cho các lô bị loại. TodoAppCloud (188 hàm) đã cần 39 lô |

Bằng chứng ở mục 8 của [báo cáo chi tiết](BAO_CAO_DAY_DU.md).
