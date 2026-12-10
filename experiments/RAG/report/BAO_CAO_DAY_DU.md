# Báo cáo so sánh DOC_GRANULARITY=module và DOC_GRANULARITY=node (đo lại trên PR #26)

> **Dự án:** Code Documentation Generator — Nhóm 2.1<br>
> **Phạm vi:** Đo hai chế độ sinh tài liệu trên `921b63b` (PR #26, branch KAN-25), so với hai lần đo trước trên `8b15cb6` và `93e1cdd`<br>
> **Kiểm thử, đo đạc và trình bày:** Phat Hiep Le<br>
> **Thời gian đo:** 10/12/2026<br>
> **Bản đo trên `93e1cdd`:** [history/BAO_CAO_DAY_DU.md](history/BAO_CAO_DAY_DU.md). **Giải thích code từ 06/12 tới `8b15cb6`:** [GIAI_THICH_CODE.md](GIAI_THICH_CODE.md)

## 1. Kết luận chính

**PR #26 sửa được lỗi tốn kém nhất của `node`. Token của `node` giảm khoảng 63%, nên `node` giờ không còn đắt hơn `module`, trong khi vẫn có tài liệu cho 100% số hàm. Nên merge PR #26, rồi sửa tiếp phần sơ đồ Mermaid và ngưỡng báo lỗi 429.**

| Câu hỏi | Kết quả đo được |
| :--- | :--- |
| PR #26 thay đổi `node` thế nào? | Tổng token giảm 63,8% trên TodoAppCloud và 62,4% trên monorepo. Thời gian của các request thành công giảm 70–76%. Độ phủ vẫn 100%. |
| Giờ `node` tốn hơn `module` bao nhiêu? | Không tốn hơn. Trên TodoAppCloud `node` ít hơn 3%, trên monorepo ít hơn 47%. Ở `8b15cb6`, `node` tốn hơn 173% và 72%. |
| `module` có thay đổi không? | PR không nhắm vào `module`. Trên TodoAppCloud token gần như giữ nguyên (+2%). Trên monorepo tăng 23% do phải sửa sơ đồ nhiều hơn, nhiều khả năng là dao động của model. |
| Có bịa tên hàm không? | Bản cuối của cả 8 lượt không có tên bịa. |
| Sơ đồ Mermaid thì sao? | Mọi sơ đồ còn lại trong bản cuối của `node` đều hợp lệ. Nhưng lần đầu tiên có sơ đồ bắt buộc bị bỏ: **10/256** (3,9%), vì PR tắt công cụ để AI tự kiểm tra sơ đồ (mục 7). |
| Có phá hợp đồng với Nhóm 2.2 không? | Không. Cả 8 lượt đều đúng schema, và kết quả qua API giống hệt `result.json`. |
| Các lỗi P0–P2 lần trước đã sửa chưa? | Đã sửa 7 lỗi, trong đó có lỗi gọi Gemini hai lần, Partial Retry và tỷ lệ Mermaid. Còn dở: lỗi 429 mới sửa một phần, tài liệu có tên bịa sau khi hết retry vẫn được nhận, và trùng `path` (mục 7). |

---

## 2. Code đã thay đổi gì

Có 3 lần đo. Phần giải thích chi tiết các thay đổi tới `8b15cb6` nằm trong [GIAI_THICH_CODE.md](GIAI_THICH_CODE.md).

| Code | Thời điểm | Nội dung chính |
| :--- | :--- | :--- |
| `93e1cdd` | 06/12 | PR #19 tạo chế độ `node`: chia lô theo thứ tự Tô-pô, Graph-Lookup và Partial Retry |
| `8b15cb6` | 09/12 | Sau các merge #21–#24: tối ưu prompt v3 cho `module`, `promptGuard`, cờ `require_mermaid`, gom lô từ dưới lên, ghép tiền tố route |
| **`921b63b`** | 10/12 | **PR #26 (branch KAN-25, chưa merge, dựa trên `e22acd8` = `8b15cb6` + báo cáo #25):** sửa các lỗi trong báo cáo đo trên `8b15cb6` |

**PR #26 thay đổi những gì**

| Thay đổi | Code |
| :--- | :--- |
| Mặc định **tắt Tool Calling** ở `node` (bật lại bằng `NODE_ENABLE_TOOLS=true`), để request đầu đã gửi kèm JSON Schema. Prompt ghi rõ `specs` là mảng `{ key, value }`. Lượt gọi lại không đưa lại bản nháp sai vào hội thoại nữa | [nodeBatchGenerator.ts:638](../../../src/ai_harness/nodeBatchGenerator.ts#L638), [jobQueue.ts:1016](../../../src/api/jobQueue.ts#L1016), [llmClient.ts:319](../../../src/ai_harness/llmClient.ts#L319), [node_batch_prompt.txt](../../../src/ai_harness/prompts/node_batch_prompt.txt) |
| Partial Retry: từ lượt thử lại thứ hai, chỉ đọc mã nguồn và dựng ngữ cảnh Graph-Lookup cho những hàm còn lỗi | [nodeBatchGenerator.ts:708](../../../src/ai_harness/nodeBatchGenerator.ts#L708) |
| Kiểm tra schema theo từng item, nên một item lỗi không làm hỏng cả lô | [nodeBatchGenerator.ts:852](../../../src/ai_harness/nodeBatchGenerator.ts#L852) |
| Kiểm tra tên bịa và rò rỉ prompt trong `summary` trước khi lưu vào cache Graph-Lookup. Hết lượt retry mà vẫn lỗi thì dùng tóm tắt tĩnh | [verifier.ts:207](../../../src/ai_harness/verifier.ts#L207), [nodeBatchGenerator.ts:950](../../../src/ai_harness/nodeBatchGenerator.ts#L950), [L1046](../../../src/ai_harness/nodeBatchGenerator.ts#L1046) |
| Tỷ lệ Mermaid chỉ tính các hàm có `require_mermaid = true`. Sơ đồ bị bỏ được ghi là không đạt và đếm vào `dropped_mermaid_count` | [metrics.ts:55](../../../src/ai_harness/metrics.ts#L55), [nodeBatchGenerator.ts:1040](../../../src/ai_harness/nodeBatchGenerator.ts#L1040) |
| Lỗi 429: ném `LLM_QUOTA_EXCEEDED` khi hơn 50% số hàm phải dùng khung mẫu vì 429. Ghi thêm `fallback_docs_count` | [nodeBatchGenerator.ts:514](../../../src/ai_harness/nodeBatchGenerator.ts#L514), [L1099](../../../src/ai_harness/nodeBatchGenerator.ts#L1099), [jobQueue.ts:1203](../../../src/api/jobQueue.ts#L1203) |
| Giữ nguyên `<` `>` trong code span và khối code; chỉ escape phần văn bản thường | [promptGuard.ts:240](../../../src/ai_harness/promptGuard.ts#L240) |

PR không đổi hợp đồng API, không đổi cách chia lô, và không đổi luồng `module`. Riêng với `module`, chỉ có bộ lọc đầu ra và câu lệnh ở bước gọi lại là thay đổi.

---

## 3. Cách đo

| Yếu tố cố định | Giá trị |
| :--- | :--- |
| Phiên bản code | `921b63b` cho cả hai chế độ |
| Model | `gemini-3.5-flash-lite`, đã kiểm tra trên từng phản hồi |
| Temperature | `0` |
| Nghỉ giữa các lượt gọi | `AI_INTER_DOC_DELAY_MS=8000` |
| Repo fullstack | `LeMinhSang2k5/TodoAppCloud` @ `58629bb3d8713716511c1c59263c3f8c86816474` (46 file, 188 hàm) |
| Repo monorepo | `cording12/next-fast-turbo` @ `0b135d79b59a1b347ad3659924f09564cb7b24b7` (99 hàm) |

Cách chạy giống hai lần trước:

- Mỗi lượt đi qua HTTP API thật: `POST /analyze` rồi `GET /jobs/:job_id`.
- Không ghi gì vào Supabase.
- Công cụ đo chặn việc tự chuyển sang model dự phòng, nên mọi lượt dùng cùng một model.

Lần này dùng 3 key `GEMINI_API_KEY1/2/3` trong `.env` của repo, chạy 3 lane song song, mỗi lane một key.

**Các lượt đã chạy:** 2 repo × 2 chế độ × 2 lượt, từ 17:13 đến 18:01. **Cả 8 lượt hợp lệ ngay từ lần chạy đầu:** 0 tài liệu khung mẫu, 0 lỗi 429, đúng model.

**Gemini vẫn quá tải** (4–78 lỗi 503 mỗi lượt):

- Công cụ đo tự chờ rồi gửi lại, với khoảng chờ tăng dần 4, 8, 16, 32, 60 giây, tối đa 6 lần. Mỗi lần gửi có hạn 45 giây riêng.
- Request bị 503 không tốn token, nên số token không bị ảnh hưởng. Thời gian chạy thì bị kéo dài, nên khi so tốc độ nên dùng **thời gian của các request thành công**.

---

## 4. Bảng so sánh định lượng

Số trong bảng là trung bình 2 lượt. Số liệu từng lượt nằm trong [so_lieu.json](so_lieu.json).

### 4.1. Độ phủ và cấu trúc (`921b63b`)

| Chỉ số | Todo: module | Todo: node | Mono: module | Mono: node |
| :--- | ---: | ---: | ---: | ---: |
| Số tài liệu (gồm overview) | 13 | 189 | 14 | 100 |
| Hàm có trong `source_node_ids` | 51,6% | **100%** | 50,5% | **100%** |
| Số hàm trung bình mỗi tài liệu | 8,1 | 1 | 3,8 | 1 |
| Ký tự trung bình mỗi tài liệu | 2.191 | 606 | 1.559 | 583 |
| Số ký tự tính trên mỗi hàm của repo | 140 | 606 | 205 | 583 |
| ID tham chiếu lỗi | 0 | 0 | 0 | 0 |

Độ phủ không tính trang overview. Độ phủ của `module` ở từng lượt: Todo 52,7% và 50,5%; monorepo 50,5% ở cả hai lượt.

**Qua 3 phiên bản code**

| Chỉ số | Todo: module | Todo: node | Mono: module | Mono: node |
| :--- | :--- | :--- | :--- | :--- |
| Độ phủ (`93e1cdd` → `8b15cb6` → `921b63b`) | 58,8% → 52,9% → 51,6% | 100% → 100% → 100% | 56,1% → 51,0% → 50,5% | 100% → 100% → 100% |
| Ký tự trung bình mỗi tài liệu | 3.861 → 2.172 → 2.191 | 686 → 690 → **606** | 3.001 → 1.540 → 1.559 | 645 → 559 → 583 |

**`specs` của `node` theo đúng prompt hơn.** Prompt mới yêu cầu hàm `core` có đủ 4 mục `specs`:

| Lượt | Hàm `core` có 4 mục ở `8b15cb6` | Ở `921b63b` |
| :--- | ---: | ---: |
| todo-node-1 | 105/175 | **119/175** |
| mono-node-1 | 26/83 | **69/83** |

Hàm `short` vẫn có 2 mục như trước.

### 4.2. Chống ảo giác và sơ đồ Mermaid

| Chỉ số (đo lại cùng một cách, tổng 2 lượt) | Todo: module | Todo: node | Mono: module | Mono: node |
| :--- | ---: | ---: | ---: | ---: |
| Tên nghi bịa, bản nháp đầu | 0/208 | 0/1.085 | 0/110 | 1/479 |
| Tên nghi bịa, bản cuối | **0/174** | **0/1.096** | **0/105** | **0/471** |
| Sơ đồ hợp lệ, bản nháp đầu | 22/26 (84,6%) | 172/210 (81,9%) | 20/26 (76,9%) | 43/46 (93,5%) |
| Sơ đồ hợp lệ, bản cuối | 24/24 | 202/202 | 25/26 | 44/44 |
| Sơ đồ bắt buộc bị bỏ | – | **8/210** | – | **2/46** |

**So với `8b15cb6`**

| Chỉ số | Todo: module | Todo: node | Mono: module | Mono: node |
| :--- | :--- | :--- | :--- | :--- |
| Sơ đồ hợp lệ, bản nháp đầu | 84,6% → 84,6% | 85,9% → **81,9%** | 88,5% → 76,9% | 84,8% → **93,5%** |
| Sơ đồ bắt buộc bị bỏ | – | 0 → **8** | – | 0 → **2** |
| Tên nghi bịa, bản nháp đầu | 1/202 → 0/208 | 3/1.024 → 0/1.085 | 1/122 → 0/110 | 0/407 → 1/479 |

- **Sơ đồ bị bỏ ở `node`:** gần như toàn bộ là lỗi cú pháp vì nhãn chứa dấu ngoặc tròn mà không bọc nháy, ví dụ `G[Bắt lỗi catch (err)]`, `E[Try JSON.parse(raw)]`. Ở `8b15cb6`, AI tự gọi `kiem_tra_cu_phap_so_do` 24–35 lần mỗi lượt trên Todo để sửa trước khi trả lời. PR #26 đã tắt công cụ này, nên lỗi chỉ được bắt ở vòng retry. Sau 2 lần retry mà vẫn sai thì sơ đồ bị bỏ.
- **Ở `module` trên monorepo, bản cuối có 1 sơ đồ bị bộ kiểm tra đánh dấu sai** (`mono-module-2`, tài liệu `demo_goal`). Nhãn đã được bọc nháy nhưng có chứa `[200, 400]`. Nhiều khả năng đây là luật kiểm tra tự viết trong `checkMermaid` báo nhầm. Việc này không liên quan tới PR #26.

**Số do pipeline tự báo cáo** (để đối chiếu với `metrics.json`)

| Chỉ số | Todo: module | Todo: node | Mono: module | Mono: node |
| :--- | ---: | ---: | ---: | ---: |
| `hallucinationRatePercent` | 0% / 0% | 0% / 0% | 0% / 0% | 0% / 0% |
| `diagramsChecked` | 13 / 13 | **105 / 105** (trước: 188) | 13 / 13 | **23 / 23** (trước: 99) |
| `mermaidSuccessBeforePercent` | 84,62% / 84,62% | 77,14% / 86,67% | 61,54% / 92,31% | 91,30% / 95,65% |
| Tỷ lệ đúng khi đo lại, bản nháp | 84,6% / 84,6% | 77,1% / 86,7% | 61,5% / 92,3% | 91,3% / 95,7% |
| `mermaidSuccessAfterPercent` | 100% / 100% | **94,29% / 98,10%** | 100% / 92,31% | **91,30%** / 100% |
| `dropped_mermaid_count` (mới) | 0 / 0 | 6 / 2 | 0 / 0 | 2 / 0 |

**Số pipeline báo cho `node` giờ đã khớp với số đo lại.** Ở `8b15cb6`, pipeline báo 92% trong khi đo lại chỉ được 86%, vì hàm không có sơ đồ cũng được tính là hợp lệ. Bây giờ mẫu số chỉ gồm các hàm bắt buộc có sơ đồ, và sơ đồ bị bỏ được tính là không đạt. Vì vậy `mermaidSuccessAfterPercent` không còn luôn là 100%.

**Dấu `<` `>` trong code span.** Đếm số tài liệu có `&lt;` hoặc `&gt;` nằm bên trong `` `...` ``. Code span được tách bằng cùng regex với `promptGuard`.

| Cấu hình | `8b15cb6` (lượt 1 / lượt 2) | `921b63b` |
| :--- | :--- | :--- |
| Todo: node | 11/188 / 16/188 | **0 / 0** |
| Mono: node | 19/99 / 23/99 | **0 / 0** |
| Todo: module và Mono: module | 0–2 tài liệu mỗi lượt | **0** |

> **Đính chính:** bản trước của báo cáo này ghi "12–23% tài liệu `node`". Con số đó đếm nhầm, vì regex đã vượt qua ranh giới giữa 2 code span. Số đúng là 6–9% trên Todo và 19–23% trên monorepo. `&lt;` vẫn còn ở phần văn bản thường ngoài code; ở đó escape là đúng thiết kế, vì Markdown hiển thị lại thành `<`.

### 4.3. Chi phí và hiệu năng (`921b63b`)

| Chỉ số | Todo: module | Todo: node | Chênh lệch | Mono: module | Mono: node | Chênh lệch |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| Lượt gọi LLM (`totalCalls`) | 16 | 50 | +213% | 19 | 21,5 | +13% |
| Request thành công tới Gemini | 36 | 49,5 | +38% | 37,5 | 21,5 | −43% |
| Token đầu vào | 247.806 | 170.564 | −31% | 188.655 | 70.748 | −62% |
| Token đầu ra | 20.637 | 89.444 | +333% | 19.299 | 38.821 | +101% |
| **Tổng token** | **268.443** | **260.008** | **−3,1%** | **207.954** | **109.569** | **−47,3%** |
| Thời gian các request thành công (giây) | 121 | 327 | ×2,7 | 102 | 138 | ×1,4 |
| Thời gian chạy (giây, có thời gian chờ để gửi lại) | 453 | 1.800 | ×4,0 | 310 | 878 | ×2,8 |
| Request HTTP tới Gemini (gồm 503) | 47,5 | 122 | | 44,5 | 52,5 | |
| Trong đó lỗi 503 | 11,5 | 72,5 | | 7 | 31 | |
| Lỗi 429 | 0 | 0 | | 0 | 0 | |

**Tổng token qua 3 phiên bản code**

| | `93e1cdd` | `8b15cb6` | `921b63b` | `921b63b` so với `8b15cb6` |
| :--- | ---: | ---: | ---: | ---: |
| Todo: module | 466.411 | 263.676 | 268.443 | +1,8% |
| Todo: node | 680.216 | 718.857 | **260.008** | **−63,8%** |
| Mono: module | 281.422 | 169.312 | 207.954 | +22,8% |
| Mono: node | 316.348 | 291.458 | **109.569** | **−62,4%** |
| `node` so với `module`, Todo | +46% | +173% | **−3,1%** | |
| `node` so với `module`, Mono | +12% | +72% | **−47,3%** | |

**Token của `node` giảm vì hai lý do:**

| Chỉ số mỗi lượt | Todo `8b15cb6` | Todo `921b63b` | Mono `8b15cb6` | Mono `921b63b` |
| :--- | ---: | ---: | ---: | ---: |
| Request thành công | 102 | **49,5** | 49,5 | **21,5** |
| Lượt gọi bị gửi 2 request | 32 | **0** | 19,5 | **0** |
| Token bỏ phí vì gọi hai lần | 30,1% | **0** | 37,8% | **0** |
| Token đầu vào trung bình mỗi request | 5.276 | **3.446** | 4.455 | **3.291** |

1. **Số request giảm hơn một nửa.** Không còn request thứ hai cho mỗi lần gọi, cũng không còn các vòng gọi công cụ. Mỗi vòng gọi công cụ đều gửi lại cả hội thoại.
2. **Mỗi request ngắn hơn khoảng 30%**, vì:
   - Request không còn khai báo công cụ.
   - Prompt hệ thống ngắn hơn (2.397 → 2.100 ký tự).
   - Lượt retry chỉ gửi những hàm còn lỗi (mục 5.3).

**Các điểm khác:**

- **`module` trên monorepo tăng 22,8%.** Số lần gọi tăng từ 16 lên 19 vì bản nháp chỉ có 20/26 sơ đồ hợp lệ (trước là 23/26). Token mỗi lần gọi gần như giữ nguyên. Ở `module`, PR chỉ đổi bộ lọc đầu ra và câu lệnh ở bước gọi lại, nên nhiều khả năng đây là dao động của model. Cần thêm lượt đo để kết luận.
- **`node` vẫn chậm hơn `module`.** Lý do là `node` gọi AI nhiều lần hơn, và mỗi lô phải chờ 8 giây. So với `8b15cb6`, `node` đã nhanh hơn nhiều: thời gian các request thành công giảm từ 1.089 xuống 327 giây trên Todo, và từ 584 xuống 138 giây trên monorepo.
- **Quota:** một lượt `node` trên Todo giờ dùng khoảng 50 request thành công, bằng **1/10 quota miễn phí mỗi ngày** (500 request). Trước đây là 1/5.

---

## 5. Hiệu quả của 4 cơ chế

Bằng chứng "mô phỏng" lấy từ `experiments/RAG/tools/mechanismProbe.ts`, chạy với LLM giả (không gọi mạng) trên TodoAppCloud. Công cụ này chỉ kiểm tra cơ chế, không đo chất lượng model.

### 5.1. Topological Batching: vẫn đạt 100%

| Thứ tự xử lý | `93e1cdd` (220 lời gọi) | `8b15cb6` và `921b63b` (239 lời gọi) |
| :--- | ---: | ---: |
| Không sắp xếp | 163/220 (74,1%) | 205/239 (85,8%) |
| **Có Topological Batching** | 202/220 (91,8%) | **239/239 (100%)** |

PR #26 không đổi cách chia lô. Số lô vẫn là 32 trên Todo và 18 trên monorepo (ở `93e1cdd` là 39 và 26).

### 5.2. Graph-Lookup: mọi hàm liên quan đều có sẵn tóm tắt

| Chỉ số | Todo: module | Todo: node | Mono: module | Mono: node |
| :--- | ---: | ---: | ---: | ---: |
| Lượt AI gọi công cụ đọc mã nguồn (trung bình) | 12,5 | **0** | 13,5 | **0** |
| Hàm liên quan ngoài lô có sẵn tóm tắt | – | **156/156** | – | **40/40** |
| Ngữ cảnh ngắn hơn so với gửi nguyên mã nguồn | – | 82,3–82,6% | – | 68,8–69,4% |
| Tỷ lệ ngữ cảnh Graph-Lookup trong prompt | – | 9,3–9,4% | – | 6,4–6,5% |

Trích prompt thật của lô "Feature: Auth" (gồm `POST /api/auth/login` và `POST /api/auth/register`). Prompt đã có sẵn tóm tắt của hai hàm con:

```text
=== NGỮ CẢNH HÀM LIÊN QUAN NGOÀI LÔ (GRAPH-LOOKUP) ===
<untrusted_source_code file="cross_batch_context">
- fn_server_models_user_user_schema_compare_password | userSchema.comparePassword
  (server/models/User.js): So sánh mật khẩu dạng văn bản thuần túy với mật khẩu đã mã hóa của người dùng.
- fn_server_routes_auth_sign_token | signToken (server/routes/auth.js): Ký và tạo
  JSON Web Token (JWT) cho mã định danh người dùng.
</untrusted_source_code>
```

**Mới ở PR #26: tóm tắt được kiểm tra trước khi đưa vào cache.** Mô phỏng cài một tên bịa vào `summary` của một hàm lá có 2 hàm gọi nó:

- Ở `8b15cb6`, tên bịa lan vào prompt của cả 2 hàm cha.
- Ở `921b63b`, `summary` bị bắt lỗi và được hỏi lại. Hết lượt retry thì nó được thay bằng tóm tắt tĩnh. **0 prompt Graph-Lookup nào của lô cha chứa tên bịa.**

Chỉ số `laterPromptsContainingFakeSymbol` của công cụ mô phỏng vẫn báo 2. Đã kiểm tra: 2 prompt đó là phản hồi retry của chính lô chứa hàm lá, vì phản hồi trích lại tên bịa để AI sửa. Nên đổi tên chỉ số này.

### 5.3. Partial Retry: giờ chỉ gửi lại các hàm còn lỗi

| Chỉ số | Todo: node | Mono: node |
| :--- | ---: | ---: |
| Số lần retry trung bình mỗi lượt (`93e1cdd` → `8b15cb6` → `921b63b`) | 15,5 → 9 → **15,5** | 6,5 → 3,5 → **2,5** |
| Retry gửi lại mã nguồn của toàn bộ lô | 18/18 → **1/31** | 7/7 → **1/5** |
| Lượt đầu: ký tự prompt / số hàm (trung bình) | 10.632 / 5,9 | 7.754 / 5,5 |
| Lượt retry: ký tự prompt / số hàm (trung bình) | 3.357–3.862 / 1,8–2,3 | 3.094–6.408 / 1–2,8 |

- **2 lần retry vẫn gửi lại cả lô, và đó là hành vi đúng:** ở cả hai lần, mọi hàm trong lô đều lỗi.
- **Mỗi lần retry rẻ hơn nhiều,** chỉ còn khoảng 1/3 lượt đầu. Nhưng **số lần retry trên Todo tăng lại thành 15,5**: 50/53 lý do retry là sơ đồ Mermaid sai cú pháp (mục 4.2).

**Mô phỏng (1 hàm bị thiếu tài liệu):**

| Chỉ số | `8b15cb6` | `921b63b` |
| :--- | ---: | ---: |
| Retry gửi lại toàn bộ mã nguồn và ngữ cảnh của lô | 188/188 | **0/188** |
| Prompt tiết kiệm được khi retry | 11,2% | **23,0%** |
| Tiết kiệm tính cả đầu ra | – | **51,8%** |
| 1 item sai schema trong lô 6 hàm: số hàm phải hỏi lại | [6, 6] | **[6, 1]** |

Lần trước ước tính có thể tiết kiệm tới 55–61% prompt. Mô phỏng lần này cho kết quả thấp hơn (23%), vì prompt mới ngắn hơn và phần chung của prompt (hướng dẫn, danh sách hàm, phản hồi) giờ chiếm tỷ lệ lớn hơn.

### 5.4. Monorepo Detection: kết quả không đổi

Danh sách framework phát hiện được ở cả 8 lượt giống hai lần trước:

- next-fast-turbo: FastAPI, Next.js, React, Tailwind CSS.
- TodoAppCloud: Express, Mongoose, React, Vite.

Các hạn chế đã biết (nhận nhầm framework từ thư mục `examples/`, bỏ sót framework nằm sâu từ 3 cấp) **chưa được đo lại**.

---

## 6. Hợp đồng API

| Kiểm tra | module | node |
| :--- | :--- | :--- |
| `GET /jobs/:job_id` đúng schema, không có trường lạ | **PASS** (4/4) | **PASS** (4/4) |
| Kết quả API giống hệt `result.json` | **PASS** | **PASS** |
| `source_node_ids` ⊆ `code_map[].node_id` | **PASS** | **PASS** |
| `doc_id` và `path` không trùng | **PASS** | **PASS** |

Bộ kiểm thử có sẵn của dự án đều đạt khi chạy với LLM mock trên `921b63b`: typecheck không lỗi, Vitest 66/66, AI Harness 23/23.

**Lưu ý cho Nhóm 2.2:**

- Ở `node`, trang overview đứng **đầu** mảng `documents[]`; ở `module`, nó đứng **cuối**. Nên tìm theo `doc_id = "doc_overview"`.
- Path của route có đủ tiền tố, ví dụ `functions/server/routes/auth.js/POST_api_auth_login.md`.
- `fallback_docs_count` và `dropped_mermaid_count` mới **không** có trong `GET /jobs/:id`. Hai trường này chỉ nằm trong `metrics.json` và cột `metadata` trên Supabase.

Trang preview HTML của từng lượt có thể tạo lại bằng `npm run preview -- generate data/benchmarks/RAG/kan25-921b63b/<lượt>/result.json` (ra `<lượt>/preview/index.html`). Lần này chưa đối chiếu lại thủ công 9 hàm như ở [bản đo trên `93e1cdd`](history/BAO_CAO_DAY_DU.md#6-đối-chiếu-9-hàm-với-mã-nguồn).

---

## 7. Trạng thái các lỗi

| Ưu tiên | Vấn đề | Trạng thái trên `921b63b` | Đề xuất |
| :--- | :--- | :--- | :--- |
| P0 | `node` gọi Gemini hai lần cho một câu trả lời | **Đã sửa.** 0 lượt gọi bị gửi 2 request (trước: 32 và 19,5 mỗi lượt) | – |
| P0 | Hết quota nhưng job `node` vẫn báo thành công | **Mới sửa một phần.** Lỗi 401/403 dừng job ngay. Lỗi 429 chỉ làm job thất bại khi **hơn 50%** số hàm phải dùng khung mẫu. Ví dụ: hết quota từ lô 20/32 của Todo thì khoảng 75/188 hàm (40%) là khung mẫu mà job vẫn `done`. Số tài liệu khung mẫu không có trong API. Lần đo này không gặp 429 | Hạ ngưỡng (ví dụ 10%) hoặc đưa `fallback_docs_count` vào `GET /jobs/:id` |
| P1 | Partial Retry gửi lại mã nguồn của cả lô | **Đã sửa.** Chỉ còn gửi cả lô khi cả lô đều lỗi (2/36) | – |
| P1 | Tỷ lệ Mermaid của `node` cao hơn thực tế | **Đã sửa.** Mẫu số chỉ gồm các hàm `require_mermaid = true`; số pipeline báo khớp với số đo lại | – |
| P1 | Sơ đồ hỏng bị bỏ nhưng vẫn ghi là hợp lệ | **Đã sửa.** Có `dropped_mermaid_count`. Mô phỏng sơ đồ luôn hỏng: báo 49,5% thay vì 100% | – |
| P1 (mới) | Tắt công cụ thì AI không còn tự kiểm tra Mermaid | Todo retry 9 → 15,5 lần mỗi lượt; **10/256 sơ đồ bắt buộc bị bỏ**; bản nháp trên Todo 85,9% → 81,9% | Tự bọc nháy nhãn chứa `()` `{}` `:` bằng code trước khi chạy `mermaid.parse()` (không tốn thêm request), hoặc thêm ví dụ đúng/sai vào `node_batch_prompt.txt` |
| P1 | Hết số lần retry mà vẫn còn tên bịa thì tài liệu vẫn được nhận | **Vẫn còn.** Mô phỏng: sau 3 lần thử, tài liệu chứa tên bịa vẫn nằm trong kết quả | Xoá tên bịa khỏi `markdown`, hoặc dùng khung mẫu như đã làm với `summary` |
| P2 | Giới hạn 40 lô | Không đổi: Todo cần 32/40 lô. Mô phỏng với giới hạn 30 lô: 19 hàm không có tài liệu | Cảnh báo khi vượt giới hạn |
| P2 | Hàm trùng tên trong cùng file bị trùng `path` | **Vẫn còn** (thử với 2 hàm Java nạp chồng; 2 repo test không gặp) | Thêm hậu tố để phân biệt |
| P2 | Một item sai schema làm hỏng cả lô | **Đã sửa.** Mô phỏng: [6, 6] → [6, 1] | – |
| P2 | Dấu `<` `>` trong code span bị đổi thành `&lt;` `&gt;` | **Đã sửa.** 0 tài liệu ở cả 8 lượt | – |
| P2 | Câu tóm tắt dùng cho Graph-Lookup không được kiểm tra tên bịa | **Đã sửa.** 0 prompt của lô cha bị nhiễm | – |
| P2 (mới) | `hallucinatedAfterRetry` vẫn đếm tên bịa trong `summary` dù `summary` đó đã bị thay bằng bản tĩnh | Mô phỏng báo 1, trong khi tài liệu cuối sạch | Chỉ đếm những gì thật sự được lưu |
| P2 | Nhận nhầm framework từ thư mục ví dụ | Chưa đo lại | Bỏ qua `examples`, `fixtures`, `test` |
| Theo dõi | `module` trên monorepo tốn thêm 23% token | Mục 4.3 | Đo thêm lượt |
| Theo dõi | `checkMermaid` báo nhầm nhãn đã bọc nháy nhưng có `[...]` bên trong | `mono-module-2`, tài liệu `demo_goal` | Xem lại luật kiểm tra nhãn |

**Ghi chú về độ bền khi Gemini quá tải.**

- Lần này không lượt nào thất bại, dù có lượt gặp tới 78 lỗi 503. Khi dùng thật, hệ thống còn có thể chuyển sang model Gemini dự phòng; công cụ đo đã tắt cơ chế này.
- `module` vẫn coi lỗi 503 kéo dài là lỗi của cả job. Ở `8b15cb6`, một lượt đã thất bại vì 7 lần 503 liên tiếp.

---

## 8. Khuyến nghị sử dụng

| Nhu cầu | Nên dùng |
| :--- | :--- |
| Đọc hiểu tổng quan, làm quen dự án mới | `module` |
| Xem luồng của một tính năng qua nhiều file | `module` |
| Cần kết quả nhanh | `module` (nhanh hơn 1,4–2,7 lần) |
| Hỏi đáp chi tiết từng hàm (RAG) | `node` |
| Phát hiện tài liệu lỗi thời theo từng hàm | `node` |
| Cần mọi hàm đều có tài liệu | `node`, và kiểm tra `MAX_AI_NODE_BATCHES` đủ lớn |

Từ `921b63b`, chi phí token không còn là lý do để tránh `node`.

Nên làm theo thứ tự:

1. **Merge PR #26.**
2. **Sửa nhãn Mermaid bằng code trước khi kiểm tra.** Việc này giảm retry và tránh bị bỏ sơ đồ mà không cần bật lại công cụ.
3. **Hạ ngưỡng báo lỗi 429 hoặc đưa `fallback_docs_count` ra API**, để Nhóm 2.2 biết khi nào tài liệu là khung mẫu.
4. **Xử lý tài liệu còn tên bịa sau khi hết retry.**

---

## 9. Giới hạn

- Chỉ có 2 repo, 1 model và 2 lượt cho mỗi cấu hình. Các thay đổi lớn (token của `node` giảm khoảng 63%, gọi hai lần còn 0) ổn định ở cả 4 lượt `node`. Các chênh lệch nhỏ (`module` ±20%, Mermaid ±5 điểm phần trăm) có thể chỉ là dao động.
- Gemini quá tải trong cả ba lần đo. Thời gian chỉ nên so bằng thời gian của các request thành công.
- Temperature là 0,2 ở `93e1cdd` và 0 ở hai lần sau.
- Không gặp 429 nên ngưỡng báo lỗi quota mới chỉ được kiểm tra bằng unit test.
- Chưa đo chất lượng hỏi đáp thực tế và chưa đối chiếu lại thủ công từng hàm.

---

## Phụ lục: Bằng chứng và cách chạy lại

| Nội dung | Vị trí |
| :--- | :--- |
| Số liệu từng lượt và trung bình của cả 3 lần đo, kết quả mô phỏng | [so_lieu.json](so_lieu.json) (`code_921b63b`, `code_8b15cb6`, `code_93e1cdd`) |
| Báo cáo đo trên `93e1cdd` | [history/](history/) |
| Công cụ chạy, so sánh và đo cơ chế | [experiments/RAG/tools/](../tools/) |
| `run.json`, `metrics.json`, `result.json`, `http.jsonl` của từng lượt | `data/benchmarks/RAG/kan25-921b63b/` (`921b63b`), `data/benchmarks/RAG/` (`8b15cb6`), `data/benchmarks/RAG/history/` (`93e1cdd`); chỉ có trên máy đo, không đưa lên Git |

Đã kiểm tra: API key không xuất hiện trong các file bằng chứng.

```bash
# Chạy một lượt (đổi --mode thành module hoặc node)
LLM_TEMPERATURE=0 npx tsx experiments/RAG/tools/runBenchmark.ts --mode node \
  --repo-url https://github.com/LeMinhSang2k5/TodoAppCloud --branch master \
  --commit 58629bb3d8713716511c1c59263c3f8c86816474 \
  --model gemini-3.5-flash-lite --llm-env .env --api-key-var GEMINI_API_KEY1 \
  --delay 8000 --out <thư-mục-mới>

# So sánh các lượt
npx tsx experiments/RAG/tools/compareRuns.ts --out summary.json <lượt-1> <lượt-2>

# Chỉ số RAG: độ dài tài liệu, token bỏ phí, Graph-Lookup
# Cần calls.jsonl và bản clone repo, nên phải chạy trước khi thu gọn thư mục lượt chạy
node experiments/RAG/tools/ragMetrics.mjs --json rag.json <lượt-1> <lượt-2>

# Mô phỏng cơ chế (LLM giả, không gọi mạng)
npx tsx experiments/RAG/tools/mechanismProbe.ts --repo-dir <bản-clone-TodoAppCloud> --out mechanism.json

# Trang preview HTML của một lượt
npm run preview -- generate <lượt>/result.json
```
