# Báo cáo so sánh DOC_GRANULARITY=module và DOC_GRANULARITY=node (đo lại sau merge #21–#24)

> **Dự án:** Code Documentation Generator — Nhóm 2.1<br>
> **Phạm vi:** Đo lại hai chế độ sinh tài liệu trên code mới nhất `8b15cb6` và so với lần đo trước trên `93e1cdd`<br>
> **Kiểm thử, đo đạc và trình bày:** Phat Hiep Le<br>
> **Thời gian đo:** Đêm 09/12 rạng sáng 10/12/2026<br>
> **Bản trước:** [history/BAO_CAO_DAY_DU.md](history/BAO_CAO_DAY_DU.md)

## 1. Kết luận chính

**Vẫn giữ `module` làm mặc định, chỉ bật `node` khi cần tra cứu từng hàm. Merge mới làm `module` rẻ hơn khoảng 40%, còn `node` gần như không rẻ hơn, nên `node` bây giờ đắt gấp 1,7–2,7 lần `module`.**

| Câu hỏi | Kết quả đo được |
| :--- | :--- |
| Sau merge, `module` thay đổi gì? | Tổng token giảm 40–44%. Tài liệu ngắn còn khoảng một nửa. Độ phủ giảm nhẹ, từ 56–59% còn 51–53% số hàm. |
| Sau merge, `node` thay đổi gì? | Token gần như giữ nguyên (−8% đến +6%). Số lô và số lần retry giảm. Mọi hàm vẫn có tài liệu (100%). |
| `node` tốn thêm bao nhiêu so với `module`? | Tốn thêm 172% token trên TodoAppCloud và 72% trên monorepo. Lần đo trước chỉ là 46% và 12%. |
| Có bịa tên hàm không? | Bản cuối của cả 8 lượt không có tên bịa. Sơ đồ Mermaid trong bản cuối đều hợp lệ. |
| Có phá hợp đồng với Nhóm 2.2 không? | Không. Cả 8 lượt đều đúng schema, và kết quả qua API giống hệt `result.json`. |
| Các lỗi P0 lần trước đã sửa chưa? | Chưa sửa xong (mục 7). Lỗi gọi Gemini hai lần vẫn còn, chiếm 30–38% token của `node`. |

---

## 2. Code đã thay đổi gì từ lần đo trước

Lần đo trước dùng `93e1cdd`. Lần này dùng `8b15cb6`, tức là sau các merge #21, #22, #23 và #24 ngày 09/12/2026.

| PR | Nội dung chính | Ảnh hưởng tới phép đo |
| :--- | :--- | :--- |
| #22 (`25b7bc4`) | Tối ưu token của prompt v3; xử lý các ca biên của Tuần 5 | Prompt và kết quả trả về của công cụ đọc mã nguồn ngắn hơn. Hàm dài hơn 200 dòng hoặc 12.000 ký tự bị cắt bớt. |
| `baa4ebf` (vào cùng đợt) | SEC-01/SEC-02: bọc mã nguồn trong `<untrusted_source_code>`, lọc XSS | Prompt có thêm thẻ bọc, nhưng nội dung không đổi. |
| #21 (`6c69546`) | Escape HTML thô trong markdown | Không ảnh hưởng tới số liệu. |
| #24 (`2cce860`) | Chính sách Mermaid theo cờ `require_mermaid`; dừng ngay khi gặp lỗi 401/403; gom lô từ dưới lên; tự chuyển sang model Gemini dự phòng | Ở `node`: số lô giảm từ 39 xuống 32 trên Todo; hàm không được yêu cầu sơ đồ thì có `mermaid_diagram = null`. |
| #24 (`cdb33b9`) | Ghép tiền tố khi mount Express sub-router | Tên route đầy đủ hơn: `POST /login` thành `POST /api/auth/login`. Số hàm vẫn là 188. |

Ngoài ra `LLM_TEMPERATURE` giờ mặc định là `0`, còn code cũ ghi cứng `0.2`.

---

## 3. Cách đo

| Yếu tố cố định | Giá trị |
| :--- | :--- |
| Phiên bản code | `8b15cb6` cho cả hai chế độ |
| Model | `gemini-3.5-flash-lite`, đã kiểm tra trên từng phản hồi |
| Temperature | `0` |
| Nghỉ giữa các lượt gọi | `AI_INTER_DOC_DELAY_MS=8000` |
| Repo fullstack | `LeMinhSang2k5/TodoAppCloud` @ `58629bb3d8713716511c1c59263c3f8c86816474` (46 file, 188 hàm) |
| Repo monorepo | `cording12/next-fast-turbo` @ `0b135d79b59a1b347ad3659924f09564cb7b24b7` (99 hàm) |

Như lần trước, mỗi lượt đi qua HTTP API thật: `POST /analyze` rồi `GET /jobs/:job_id`. Không ghi gì vào Supabase. Công cụ đo chặn việc tự chuyển sang model dự phòng, để mọi lượt dùng cùng một model.

**Các lượt đã chạy:** 2 repo × 2 chế độ × 2 lượt. Cả 8 lượt đều hợp lệ: 0 tài liệu khung mẫu, 0 lỗi 429, đúng model.

| Repo | Chế độ | Lượt 1 | Lượt 2 |
| :--- | :--- | :--- | :--- |
| TodoAppCloud | module | Hợp lệ | Hợp lệ (lần chạy đầu thất bại vì 503, xem bên dưới) |
| TodoAppCloud | node | Hợp lệ | Hợp lệ |
| next-fast-turbo | module | Hợp lệ | Hợp lệ |
| next-fast-turbo | node | Hợp lệ | Hợp lệ |

**Điều kiện lúc đo: Gemini quá tải nặng.** Mỗi lượt `node` gặp 42–83 phản hồi 503 "high demand".

- Công cụ đo tự chờ rồi gửi lại khi gặp 500, 503 hoặc 504, theo khuyến nghị của Google: chờ tăng dần 4, 8, 16, 32, 60 giây, tối đa 6 lần. Mỗi lần gửi có hạn 45 giây riêng.
- Request bị 503 không tốn token, nên **số token không bị ảnh hưởng**. Ngược lại, **thời gian chạy bị kéo dài** (mục 4.3).
- Có 3 lần chạy bị bỏ và đã chạy lại:
  - Lần đầu của `todo-node-1` và `mono-node-1`: công cụ đo bị lỗi, thời gian chờ để gửi lại bị tính vào hạn 45 giây của SDK. Lỗi này đã được sửa.
  - Lần đầu của `todo-module-2`: Gemini trả 503 bảy lần liên tiếp trong khoảng 3 phút nên job thất bại (mục 7, ghi chú cuối).

---

## 4. Bảng so sánh định lượng

Số trong bảng là trung bình 2 lượt. Số liệu từng lượt nằm trong [so_lieu.json](so_lieu.json).

### 4.1. Độ phủ và cấu trúc

| Chỉ số | Todo: module | Todo: node | Mono: module | Mono: node |
| :--- | ---: | ---: | ---: | ---: |
| Số tài liệu (gồm overview) | 13 | 189 | 14 | 100 |
| Hàm có trong `source_node_ids` | 52,9% | **100%** | 51,0% | **100%** |
| Số hàm trung bình mỗi tài liệu | 8,3 | 1 | 3,9 | 1 |
| Ký tự trung bình mỗi tài liệu | 2.172 | 690 | 1.540 | 559 |
| Số ký tự tính trên mỗi hàm của repo | 139 | 690 | 202 | 559 |
| ID tham chiếu lỗi | 0 | 0 | 0 | 0 |

Độ phủ không tính trang overview. Độ phủ của `module` ở từng lượt: Todo 50,5% và 55,3%; monorepo 51,5% và 50,5%.

**So với lần đo trước**

| Chỉ số | Todo: module | Todo: node | Mono: module | Mono: node |
| :--- | :--- | :--- | :--- | :--- |
| Độ phủ | 58,8% → 52,9% | 100% → 100% | 56,1% → 51,0% | 100% → 100% |
| Ký tự trung bình mỗi tài liệu | 3.861 → **2.172 (−44%)** | 686 → 690 | 3.001 → **1.540 (−49%)** | 645 → 559 (−13%) |

### 4.2. Chống ảo giác và sơ đồ Mermaid

| Chỉ số (đo lại cùng một cách, tổng 2 lượt) | Todo: module | Todo: node | Mono: module | Mono: node |
| :--- | ---: | ---: | ---: | ---: |
| Tên nghi bịa, bản nháp đầu | 1/202 | 3/1.024 | 1/122 | 0/407 |
| Tên nghi bịa, bản cuối | **0/165** | **0/1.066** | **0/102** | **0/404** |
| Sơ đồ hợp lệ, bản nháp đầu | 22/26 (84,6%) | 177/206 (85,9%) | 23/26 (88,5%) | 39/46 (84,8%) |
| Sơ đồ hợp lệ, bản cuối | **24/24** | **210/210** | **26/26** | **46/46** |

- **Tên nghi bịa ở bản nháp:** cả 5 tên đều đã được sửa trước khi ra bản cuối.
  - `IntersectionObserver.disconnect` và `JSX.Element` có thật trong trình duyệt và React, nên là **báo nhầm**.
  - `p.view` là một thuộc tính.
  - Một lượt `module` trên monorepo ghi sai một node ID: viết `..._core_cancel_error_constructor` thay vì `..._core_cancelable_promise_cancel_error_constructor`. Lỗi này đã được sửa ở bản cuối.
- **Bản nháp của `module` không còn đúng 100% sơ đồ như lần trước** (code cũ: 13/13 trên Todo và 26/26 trên monorepo). Bản cuối vẫn hợp lệ hết. Mỗi lượt `module` trên Todo bỏ 1 trong 13 sơ đồ ở bản cuối.
- **Ở `node`, chính sách `require_mermaid` đổi số sơ đồ được vẽ:** Todo có 101–105 sơ đồ mỗi lượt (lần trước 89), monorepo có 23 sơ đồ mỗi lượt (lần trước khoảng 34).

**Số do pipeline tự báo cáo** (để đối chiếu với `metrics.json`)

| Chỉ số | Todo: module | Todo: node | Mono: module | Mono: node |
| :--- | ---: | ---: | ---: | ---: |
| `hallucinationRatePercent` | 0% / 0% | 0% / 0% | 0% / 0% | 0% / 0% |
| `mermaidSuccessBeforePercent` | 76,92% / 92,31% | 92,55% / 91,49% | 84,62% / 92,31% | 94,95% / 97,98% |
| Tỷ lệ đúng khi đo lại, bản nháp | 76,9% / 92,3% | 86,7% / 85,1% | 84,6% / 92,3% | 78,3% / 91,3% |
| `mermaidSuccessAfterPercent` | 100% | 100% | 100% | 100% |

Với `module`, số pipeline báo khớp với số đo lại. Với `node`, pipeline vẫn **báo cao hơn thực tế**, vì hàm không có sơ đồ (`null`) cũng được tính là hợp lệ (mục 7, P1).

### 4.3. Chi phí và hiệu năng

| Chỉ số | Todo: module | Todo: node | Chênh lệch | Mono: module | Mono: node | Chênh lệch |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| Lượt gọi LLM (`totalCalls`) | 18 | 42,5 | +136% | 16 | 23 | +44% |
| Token đầu vào | 239.757 | 538.119 | +124% | 152.917 | 220.529 | +44% |
| Token đầu ra | 23.920 | 180.739 | +656% | 16.395 | 70.929 | +333% |
| **Tổng token** | **263.676** | **718.857** | **+173%** | **169.312** | **291.458** | **+72%** |
| Thời gian các request thành công (giây) | 265 | 1.089 | ×4,1 | 199 | 584 | ×2,9 |
| Thời gian chạy (giây, có thời gian chờ để gửi lại) | 541 | 2.551 | ×4,7 | 427 | 1.661 | ×3,9 |
| Request HTTP tới Gemini (gồm 503) | 46,5 | 166 | | 40 | 97,5 | |
| Trong đó lỗi 503 | 9,5 | 62,5 | | 9 | 48 | |
| Lỗi 429 | 0 | 0 | | 0 | 0 | |

**So với lần đo trước (tổng token)**

| | Code cũ | Code mới | Thay đổi |
| :--- | ---: | ---: | ---: |
| Todo: module | 466.411 | 263.676 | **−43,5%** |
| Todo: node | 680.216 | 718.857 | +5,7% |
| Mono: module | 281.422 | 169.312 | **−39,8%** |
| Mono: node | 316.348 | 291.458 | −7,9% |
| `node` tốn thêm so với `module`, Todo | +46% | **+173%** | |
| `node` tốn thêm so với `module`, Mono | +12% | **+72%** | |

- Token đầu vào của `module` giảm mạnh (Todo 437.626 → 239.757). Thời điểm giảm trùng với PR #22 tối ưu prompt v3 và cắt bớt mã nguồn trả về. `node` dùng prompt riêng `node_batch_prompt.txt` nên gần như không được lợi.
- Hai lượt `node` trên Todo chênh nhau khá nhiều: 677.234 và 760.480 token. Lượt 2 phải retry 12 lần, lượt 1 chỉ 6 lần.
- **Thời gian không so được với lần đo trước.** Lúc quá tải, ngay cả request thành công cũng chậm khoảng 2 lần: `module` trên Todo cần 265 giây cho các request thành công, lần trước chỉ 133 giây. Chỉ nên so `node` với `module` trong cùng đợt đo: chậm hơn 4,1 lần trên Todo (lần trước 4,5) và 2,9 lần trên monorepo (lần trước 2,5).
- **Quota:** một lượt `node` trên Todo dùng khoảng 100 request thành công, bằng **1/5 quota miễn phí mỗi ngày** (500 request). Nếu tính cả request bị 503, con số là 154–178.

---

## 5. Hiệu quả của 4 cơ chế mới

### 5.1. Topological Batching: đạt 100%

Kiểm tra bằng công cụ mô phỏng (LLM giả, không gọi mạng) trên 239 lời gọi giữa các lô khác nhau của TodoAppCloud:

| Thứ tự xử lý | Code cũ (220 lời gọi) | Code mới (239 lời gọi) |
| :--- | ---: | ---: |
| Không sắp xếp | 163/220 (74,1%) | 205/239 (85,8%) |
| **Có Topological Batching** | 202/220 (91,8%) | **239/239 (100%)** |

Cách gom lô từ dưới lên ở #24 đã loại bỏ các lô phụ thuộc vòng vào nhau, nguyên nhân của 18 trường hợp sai ở lần trước. Số lô giảm từ 39 xuống 32 trên Todo và từ 26 xuống 18 trên monorepo.

### 5.2. Graph-Lookup: mọi hàm liên quan đều có sẵn tóm tắt

| Chỉ số | Todo: module | Todo: node | Mono: module | Mono: node |
| :--- | ---: | ---: | ---: | ---: |
| Lượt AI gọi công cụ đọc mã nguồn (trung bình) | 12,5 | **0** | 11 | **0** |
| Hàm liên quan ngoài lô có sẵn tóm tắt | – | **156/156** (trước: 133/143) | – | **40/40** (trước: 40/41) |
| Ngữ cảnh ngắn hơn so với gửi nguyên mã nguồn | – | 82,7% (trước: 85%) | – | 68,5% (trước: 67%) |
| Tỷ lệ ngữ cảnh Graph-Lookup trong prompt | – | 9,2–9,3% | – | 6,6% |

Trích prompt thật của lô "Feature: Auth" (gồm `POST /api/auth/login` và `POST /api/auth/register`), đã có sẵn tóm tắt của hai hàm con:

```text
=== NGỮ CẢNH HÀM LIÊN QUAN NGOÀI LÔ (GRAPH-LOOKUP) ===
<untrusted_source_code file="cross_batch_context">
- fn_server_models_user_user_schema_compare_password | userSchema.comparePassword
  (server/models/User.js): So sánh mật khẩu dạng văn bản thuần túy với mật khẩu đã mã hóa của người dùng.
- fn_server_routes_auth_sign_token | signToken (server/routes/auth.js): Ký và tạo
  JSON Web Token (JWT) cho mã định danh người dùng.
</untrusted_source_code>
```

Như lần trước, số 0 là kết quả chung của Graph-Lookup và việc `node` đưa sẵn mã nguồn của lô vào prompt. Chưa tách riêng được phần đóng góp của từng yếu tố.

### 5.3. Partial Retry: ít retry hơn, nhưng vẫn gửi lại cả lô

| Chỉ số | Todo: node | Mono: node |
| :--- | ---: | ---: |
| Số lần retry trung bình mỗi lượt | 9 (trước: 15,5) | 3,5 (trước: 6,5) |
| Retry gửi lại mã nguồn của toàn bộ lô | 18/18 | 7/7 |

Mô phỏng với 1 hàm bị thiếu cho thấy mức tiết kiệm prompt khi retry chỉ là **11,2%** (lần trước 11,4%). Nếu chỉ gửi mã nguồn của các hàm còn lỗi thì tiết kiệm được **54,7%**; gửi thêm ngữ cảnh Graph-Lookup của riêng các hàm đó thì được **61,2%**.

### 5.4. Monorepo Detection: kết quả không đổi

Danh sách framework phát hiện được giống lần trước ở cả 8 lượt:

- next-fast-turbo: FastAPI, Next.js, React, Tailwind CSS.
- TodoAppCloud: Express, Mongoose, React, Vite.

Các hạn chế của lần trước (nhận nhầm framework từ thư mục `examples/`, bỏ sót framework nằm sâu từ 3 cấp) **chưa được đo lại**.

---

## 6. Hợp đồng API

| Kiểm tra | module | node |
| :--- | :--- | :--- |
| `GET /jobs/:job_id` đúng schema, không có trường lạ | **PASS** (4/4) | **PASS** (4/4) |
| Kết quả API giống hệt `result.json` | **PASS** | **PASS** |
| `source_node_ids` ⊆ `code_map[].node_id` | **PASS** | **PASS** |
| `doc_id` và `path` không trùng | **PASS** | **PASS** |

Bộ kiểm thử có sẵn của dự án đều đạt khi chạy với LLM mock: typecheck không lỗi, Vitest 64/64, AI Harness 23/23.

**Lưu ý cho Nhóm 2.2 (không đổi so với lần trước):** ở `node`, trang overview đứng **đầu** mảng `documents[]`; ở `module`, nó đứng **cuối**. Nên tìm theo `doc_id = "doc_overview"`. Path của route giờ có đủ tiền tố, ví dụ `functions/server/routes/auth.js/POST_api_auth_login.md`.

Lần này không chụp lại giao diện preview và không đối chiếu lại thủ công 9 hàm như ở [bản trước](history/BAO_CAO_DAY_DU.md#6-đối-chiếu-9-hàm-với-mã-nguồn).

---

## 7. Trạng thái các lỗi và lỗi mới

Bằng chứng "mô phỏng" lấy từ `experiments/RAG/tools/mechanismProbe.ts`, chạy với LLM giả trên code `8b15cb6`.

| Ưu tiên | Vấn đề | Trạng thái trên `8b15cb6` | Đề xuất |
| :--- | :--- | :--- | :--- |
| P0 | Hết quota nhưng job `node` vẫn báo thành công | **Mới sửa một phần.** Lỗi 401/403 giờ dừng job ngay (`isFatalLlmAuthError`). Lỗi 429 vẫn sinh tài liệu khung mẫu; mô phỏng cho thấy metrics vẫn báo 0% ảo giác và 100% sơ đồ hợp lệ. Lần đo này không bị hết quota nên chưa kiểm tra lại trên Gemini thật. | Đếm số tài liệu dự phòng trong metrics; báo lỗi hoặc cảnh báo khi vượt ngưỡng |
| P0 | `node` gọi Gemini hai lần cho một câu trả lời | **Vẫn còn.** 64/69 lượt gọi không dùng công cụ trên Todo có 2 request; tốn 30–38% tổng token | Xem chi tiết bên dưới |
| P1 | Partial Retry gửi lại mã nguồn của cả lô | **Vẫn còn** (25/25 lần retry) | Chỉ gửi mã nguồn và ngữ cảnh của các hàm còn lỗi |
| P1 | Tỷ lệ Mermaid của `node` cao hơn thực tế | **Vẫn còn.** Hàm có `mermaid_diagram = null` được tính là hợp lệ; mô phỏng trên Todo đếm 83 tài liệu như vậy | Chỉ tính các tài liệu có sơ đồ |
| P1 | Sơ đồ hỏng không được sửa nhưng vẫn ghi là hợp lệ | **Vẫn còn.** Mô phỏng: không hỏi lại AI, sơ đồ bị gán `null`, metrics vẫn 100% | Đếm riêng số sơ đồ bị bỏ |
| P1 (mới) | Hết số lần retry mà vẫn còn tên bịa thì tài liệu vẫn được nhận | Mô phỏng: sau 3 lần thử, tài liệu chứa tên bịa vẫn nằm trong kết quả | Đánh dấu hoặc thay bằng tài liệu dự phòng; đếm vào metrics |
| P2 | Giới hạn 40 lô | **Đỡ hơn:** Todo cần 32/40 lô. Với khoảng 6 hàm mỗi lô, repo trên khoảng 235 hàm vẫn chạm trần. Mô phỏng với giới hạn 30 lô: 19 hàm không có tài liệu | Cảnh báo khi vượt giới hạn; sửa ước tính trong `.env.example` |
| P2 | Hàm trùng tên trong cùng file bị trùng `path` | **Vẫn còn** (thử với 2 hàm Java nạp chồng) | Thêm hậu tố để phân biệt |
| P2 (mới) | Một phần tử sai schema làm hỏng cả lô | Mô phỏng: lần thử lại vẫn hỏi lại cả 6 hàm, thay vì chỉ hàm bị lỗi | Kiểm tra schema theo từng phần tử |
| P2 (mới) | Dấu `<` `>` trong đoạn code bị đổi thành `&lt;` `&gt;` | Từ #21, `sanitizeMarkdownOutput` escape mọi `<` `>`. Trong khối `` `...` `` Markdown không giải mã lại, nên hiển thị nguyên văn, ví dụ `` `Promise&lt;void&gt;` ``. Gặp ở 1–3/13 tài liệu `module` và 12–23% tài liệu `node` mỗi lượt. Câu tóm tắt đưa vào Graph-Lookup cũng bị đổi | Chỉ escape thẻ HTML nguy hiểm, giữ nguyên `<` `>` trong code span; sửa chú thích "vẫn bảo toàn `Promise<User>`" cho đúng |
| P2 (mới) | Câu tóm tắt dùng cho Graph-Lookup không được kiểm tra tên bịa | Mô phỏng: một tên bịa trong tóm tắt lan vào prompt của 2 hàm gọi nó | Chạy bộ kiểm tra tên bịa trên `summary` |
| P2 | Nhận nhầm framework từ thư mục ví dụ | Chưa đo lại | Bỏ qua `examples`, `fixtures`, `test` |

**Chi tiết lỗi gọi Gemini hai lần.** Lần này đã xác định được nơi xảy ra: [src/ai_harness/llmClient.ts:316-344](../../../src/ai_harness/llmClient.ts#L316-L344).

- Khi bật công cụ, request đầu **không gửi kèm JSON Schema**.
- Nếu câu trả lời đầu không qua được `AINodeBatchOutputSchema`, code gửi thêm request thứ hai kèm schema và dùng câu trả lời của request đó.
- Câu trả lời đầu vẫn được đưa lại vào hội thoại, nên request thứ hai có prompt dài hơn khoảng 2.300 token. Ví dụ một lô monorepo: request đầu 5.319 token prompt, request sau 7.643.

Giả thuyết về nguyên nhân (chưa xác nhận): `node_batch_prompt.txt` chỉ mô tả `specs` là "4 cặp (`Mục đích`, …)", không nói mỗi phần tử có dạng `{ key, value }`. Có thể AI trả `specs` dạng object nên câu trả lời bị loại. Cách kiểm tra: ghi lại câu trả lời đầu và lý do schema từ chối.

**Ghi chú về độ bền khi Gemini quá tải.**

- `module` coi lỗi 503 kéo dài là lỗi của cả job. Ở lần chạy đầu của `todo-module-2`, job thất bại hoàn toàn sau 7 lần 503 liên tiếp.
- `node` retry theo từng lô nên vẫn chạy tiếp được.
- Khi dùng thật, hệ thống còn có thể chuyển sang model Gemini dự phòng (thêm ở #24). Công cụ đo đã tắt cơ chế này.

---

## 8. Khuyến nghị sử dụng

| Nhu cầu | Nên dùng |
| :--- | :--- |
| Đọc hiểu tổng quan, làm quen dự án mới | `module` |
| Xem luồng của một tính năng qua nhiều file | `module` |
| Dùng key miễn phí, cần nhanh hoặc rẻ | `module` (giờ rẻ hơn `node` 1,7–2,7 lần) |
| Hỏi đáp chi tiết từng hàm (RAG) | `node` |
| Phát hiện tài liệu lỗi thời theo từng hàm | `node` |
| Cần mọi hàm đều có tài liệu | `node`, và kiểm tra `MAX_AI_NODE_BATCHES` đủ lớn |

Nên ưu tiên sửa theo thứ tự:

1. **Lỗi gọi Gemini hai lần.** Sửa lỗi này có thể giảm khoảng 30–38% token của `node`.
2. **Áp dụng cách tối ưu prompt của #22 cho `node_batch_prompt.txt`.**
3. **Partial Retry chỉ gửi mã nguồn và ngữ cảnh của các hàm còn lỗi.**

---

## 9. Giới hạn

- Chỉ có 2 repo, 1 model và 2 lượt cho mỗi cấu hình. Nên xem các con số là xu hướng.
- Lúc đo Gemini đang quá tải, nên số liệu thời gian chỉ dùng để so hai chế độ trong cùng đợt.
- Temperature đổi từ 0,2 xuống 0 so với lần trước, nên một phần chênh lệch có thể do yếu tố này.
- Chưa đo chất lượng hỏi đáp thực tế, chưa đối chiếu lại thủ công từng hàm và chưa kiểm tra lại giao diện preview.

---

## Phụ lục: Bằng chứng và cách chạy lại

| Nội dung | Vị trí |
| :--- | :--- |
| Số liệu từng lượt, trung bình của lần đo này và lần trước, kết quả mô phỏng | [so_lieu.json](so_lieu.json) |
| Báo cáo và số liệu của lần đo trước | [history/](history/) |
| Công cụ chạy, so sánh và đo cơ chế | [experiments/RAG/tools/](../tools/) |
| `run.json`, `metrics.json`, `result.json`, `http.jsonl` của từng lượt | `data/benchmarks/RAG/` (chỉ có trên máy đo, không đưa lên Git) |

Đã kiểm tra: API key không xuất hiện trong các file bằng chứng.

```bash
# Chạy một lượt (đổi --mode thành module hoặc node)
npx tsx experiments/RAG/tools/runBenchmark.ts --mode node \
  --repo-url https://github.com/LeMinhSang2k5/TodoAppCloud --branch master \
  --commit 58629bb3d8713716511c1c59263c3f8c86816474 \
  --model gemini-3.5-flash-lite --llm-env .env --api-key-var LLM_API_KEY \
  --delay 8000 --out <thư-mục-mới>

# So sánh các lượt
npx tsx experiments/RAG/tools/compareRuns.ts --out summary.json <lượt-1> <lượt-2>

# Chỉ số RAG: độ dài tài liệu, token bỏ phí, Graph-Lookup
node experiments/RAG/tools/ragMetrics.mjs --json rag.json <lượt-1> <lượt-2>

# Mô phỏng cơ chế (LLM giả, không gọi mạng)
npx tsx experiments/RAG/tools/mechanismProbe.ts --repo-dir <bản-clone-TodoAppCloud> --out mechanism.json
```
