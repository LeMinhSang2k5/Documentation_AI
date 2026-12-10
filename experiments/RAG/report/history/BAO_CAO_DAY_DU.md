# Báo cáo so sánh DOC_GRANULARITY=module và DOC_GRANULARITY=node

> **Bản lưu trữ.** Đo trên code `93e1cdd` (trước merge #21, #22, #23). Số dòng trong link mã nguồn theo commit này. Bản hiện hành: [../BAO_CAO_NGAN.md](../BAO_CAO_NGAN.md), [../BAO_CAO_DAY_DU.md](../BAO_CAO_DAY_DU.md).

> **Dự án:** Code Documentation Generator — Nhóm 2.1 (KAN-20)<br>
> **Phạm vi:** Đánh giá chế độ sinh tài liệu theo từng hàm, merge ngày 06/12/2026 (PR #19)<br>
> **Phân công:** Lập trình: BinhLN1105. Kiểm thử, đo đạc và trình bày: Phat Hiep Le<br>
> **Thời gian đo:** Đêm 06/12 rạng sáng 07/12/2026

## 1. Kết luận chính

**Giữ `module` làm mặc định. Chỉ bật `node` khi cần tra cứu từng hàm, và nên sửa hai lỗi P0 ở mục 8 trước khi dùng thật.**

| Câu hỏi | Kết quả đo được |
| :--- | :--- |
| `node` được gì? | Mọi hàm đều có tài liệu riêng (100%). Với `module`, tài liệu chỉ bao phủ 52–64% số hàm. |
| `node` tốn thêm bao nhiêu? | Token tăng 12–49%, thời gian chạy gấp 2,2–3,8 lần. |
| Có bịa tên hàm không? | Không phát hiện tên bịa trong tài liệu cuối của cả hai chế độ. |
| Có phá hợp đồng với Nhóm 2.2 không? | Không. Cả 6 lượt hợp lệ đều đúng schema, 0 ID lỗi. |
| Bốn cơ chế mới có chạy không? | Có. Riêng Partial Retry tiết kiệm ít hơn kỳ vọng. |

Hai lỗi quan trọng nhất tìm được khi kiểm thử:

1. **Hết quota nhưng job vẫn báo thành công.** Trong một lượt `node`, 109/188 tài liệu chỉ là khung mẫu rỗng, mà hệ thống vẫn ghi `done`, 0% ảo giác và 100% sơ đồ hợp lệ.
2. **Chế độ `node` trả tiền hai lần cho gần như mọi câu trả lời.** Câu trả lời đầu bị bỏ đi rồi hỏi lại, chiếm 35–37% tổng token.

---

## 2. Nhóm đã làm gì ngày 06/12/2026

Trước đây hệ thống gom nhiều hàm vào một tài liệu theo tính năng (`module`). Phần mới cho phép sinh **một tài liệu riêng cho mỗi hàm** (`node`), phục vụ hỏi đáp mã nguồn và phát hiện tài liệu lỗi thời.

| Commit | Nội dung | Thay đổi |
| :--- | :--- | :--- |
| `ad64071` | Bộ sinh tài liệu theo hàm: Topological Batching, Graph-Lookup, Partial Retry | 6 file, +941 / −13 |
| `5d2f754` | Nối `DOC_GRANULARITY=node` vào pipeline; nhận diện framework sâu 2 cấp thư mục | 3 file, +171 / −81 |
| `fdcc14b` | Kiểm thử tình huống lỗi và kiểm thử tích hợp pipeline | 2 file, +479 |

Bốn cơ chế mới:

| Cơ chế | Ý tưởng |
| :--- | :--- |
| Topological Batching | Viết tài liệu cho hàm được gọi trước, hàm gọi nó sau, để hàm cha có sẵn tóm tắt của hàm con. |
| Graph-Lookup | Đưa sẵn tóm tắt các hàm liên quan vào prompt để AI không phải tự đọc lại mã nguồn. |
| Partial Retry | Khi một vài hàm trong lô bị lỗi, chỉ yêu cầu AI viết lại các hàm đó. |
| Monorepo Detection | Tìm framework ở cả thư mục con cấp 2, ví dụ `apps/web`, `apps/api`. |

**Phần kiểm thử** gồm: viết công cụ chạy và đo tự động, chạy 8 lượt với Gemini thật, kiểm tra riêng từng cơ chế, đối chiếu 9 hàm với mã nguồn và kiểm tra giao diện preview.

---

## 3. Cách đo

| Yếu tố cố định | Giá trị |
| :--- | :--- |
| Phiên bản code | `93e1cdd` cho cả hai chế độ |
| Model | `gemini-3.5-flash-lite`, đã xác nhận trên từng phản hồi |
| Nghỉ giữa các lượt gọi | `AI_INTER_DOC_DELAY_MS=8000` |
| Repo fullstack | `LeMinhSang2k5/TodoAppCloud` @ `58629bb3d8713716511c1c59263c3f8c86816474` (46 file, 188 hàm) |
| Repo monorepo | `cording12/next-fast-turbo` @ `0b135d79b59a1b347ad3659924f09564cb7b24b7` (83 file, 99 hàm) |

Mỗi lượt đi qua HTTP API thật: `POST /analyze` rồi `GET /jobs/:job_id`. Trạng thái job lưu trong RAM, không ghi vào Supabase.

**Các lượt đã chạy**

| Repo | Chế độ | Lượt 1 | Lượt 2 |
| :--- | :--- | :--- | :--- |
| TodoAppCloud | module | Hợp lệ | Thất bại: hết quota ngay từ đầu |
| TodoAppCloud | node | Hợp lệ | **Loại bỏ:** hết quota giữa chừng |
| next-fast-turbo | module | Hợp lệ | Hợp lệ |
| next-fast-turbo | node | Hợp lệ | Hợp lệ |

Key miễn phí chỉ cho 500 request mỗi ngày. Vì vậy số liệu TodoAppCloud dựa trên **1 lượt mỗi chế độ**, còn monorepo là **trung bình 2 lượt**.

**Ba điểm khác cấu hình thường dùng**

- `.env` của nhóm đặt `gemini-flash-latest`, nhưng model này không phản hồi lúc đo nên phải đổi model.
- Công cụ đo chặn việc tự chuyển sang model dự phòng, để hai chế độ luôn dùng cùng một model.
- Hallucination và Mermaid được **đo lại bằng cùng một bộ kiểm tra**, vì pipeline đang tính khác nhau giữa hai chế độ (mục 8).

---

## 4. Bảng so sánh định lượng

### 4.1. Độ phủ và cấu trúc

| Chỉ số | Todo: module | Todo: node | Chênh lệch | Mono: module | Mono: node | Chênh lệch |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| Số tài liệu (gồm overview) | 13 | 189 | +176 | 14 | 100 | +86 |
| Hàm có trong `source_node_ids` | 63,8% | 100% | +36,2 điểm | 56,1% | 100% | +43,9 điểm |
| Số ký tự trung bình cho mỗi hàm | 247 | 695 | +181% | 394 | 645 | +64% |
| ID tham chiếu lỗi | 0 | 0 | 0 | 0 | 0 | 0 |

Độ phủ không tính trang overview. Trên monorepo, `module` đạt 51,5% ở lượt 1 và 60,6% ở lượt 2, tức là độ phủ thay đổi theo từng lần chạy. `node` luôn đạt 100%.

### 4.2. Chống ảo giác và sơ đồ Mermaid

| Chỉ số (đo lại cùng một cách) | Todo: module | Todo: node | Mono: module | Mono: node |
| :--- | ---: | ---: | ---: | ---: |
| Tên nghi bịa, bản nháp đầu | 1/189 | 0/577 | 1/217 | 0/500 |
| Tên nghi bịa, bản cuối | 0/167 | 0/586 | 0/195 | 0/494 |
| Sơ đồ hợp lệ, bản nháp đầu | 13/13 (100%) | 72/89 (80,9%) | 26/26 (100%) | 58/68 (85,3%) |
| Sơ đồ hợp lệ, bản cuối | 12/12 (100%) | 86/86 (100%) | 26/26 (100%) | 68/68 (100%) |

- Cột monorepo là tổng của 2 lượt.
- Hai tên nghi bịa ở bản nháp là `IntersectionObserver.disconnect` và `pydantic.BaseModel`. Cả hai đều có thật trong trình duyệt/thư viện, nên đây là **báo nhầm**, không phải ảo giác.
- `module` vẽ đúng ngay từ đầu vì AI tự gọi công cụ kiểm tra sơ đồ trước khi trả lời. Ở `node`, AI hiếm khi gọi công cụ này nên phải sửa lại nhiều hơn.

**Số do pipeline tự báo cáo** (để đối chiếu với `metrics.json`)

| Chỉ số | Todo: module | Todo: node | Mono: module (2 lượt) | Mono: node (2 lượt) |
| :--- | ---: | ---: | ---: | ---: |
| `hallucinationRatePercent` | 0% | 0,17% | 0% / 0% | 0% / 0% |
| `totalHallucinatedSymbols` | 0 | 1 | 0 / 0 | 0 / 0 |
| `mermaidSuccessBeforePercent` | 100% | 90,96% | 100% / 100% | 93,94% / 95,96% |
| `mermaidSuccessAfterPercent` | 100% | 100% | 100% / 100% | 100% / 100% |

Lỗi 0,17% cũng là báo nhầm: tài liệu ghi `project.sharedWith`, còn mã nguồn viết `project?.sharedWith`.

### 4.3. Chi phí và hiệu năng

| Chỉ số | Todo: module | Todo: node | Chênh lệch | Mono: module | Mono: node | Chênh lệch |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| Lượt gọi LLM (`totalCalls`) | 15 | 56 | +273% | 14,5 | 33,5 | +131% |
| Request HTTP tới Gemini | 48 | 125 | +160% | 40 | 73 | +83% |
| Token đầu vào | 435.781 | 507.642 | +16% | 257.300 | 231.055 | −10% |
| Token đầu ra | 28.742 | 184.094 | +541% | 24.122 | 85.293 | +254% |
| **Tổng token** | **464.523** | **691.736** | **+49%** | **281.422** | **316.348** | **+12%** |
| **Thời gian chạy (giây)** | **252** | **959** | **+281%** | **215** | **483** | **+124%** |
| Lỗi 429 | 0 | 0 | 0 | 0 | 0 | 0 |

- Token lấy trực tiếp từ phản hồi của Gemini. Ở 2 trong 3 lượt `node` hợp lệ, số này cao hơn `metrics.json` 2–4%, vì pipeline bỏ sót token của các lượt hội thoại bị lỗi 503 rồi chạy lại.
- Token đầu ra thường đắt hơn đầu vào, nên **chi phí bằng tiền có thể tăng nhiều hơn** mức tăng tổng token.
- Một lượt `node` trên TodoAppCloud dùng 125 request, bằng **1/4 quota miễn phí mỗi ngày**.

---

## 5. Hiệu quả của 4 cơ chế mới

### 5.1. Topological Batching: hoạt động tốt

Kiểm tra trên 220 lời gọi giữa các lô khác nhau của TodoAppCloud:

| Thứ tự xử lý | Hàm con được viết trước hàm cha |
| :--- | ---: |
| Không sắp xếp | 163/220 (74,1%) |
| **Có Topological Batching** | **202/220 (91,8%)** |

18 trường hợp còn lại là do việc gom hàm thành lô tạo ra các lô phụ thuộc vòng vào nhau.

Trích prompt thật khi AI viết tài liệu cho `POST /login`, đã có sẵn tóm tắt của hai hàm con:

```text
=== NGỮ CẢNH HÀM LIÊN QUAN NGOÀI LÔ (GRAPH-LOOKUP) ===
- fn_server_routes_auth_sign_token | signToken (server/routes/auth.js): Ký và tạo
  JSON Web Token (JWT) cho người dùng dựa trên `userId` với thời hạn 7 ngày.
- fn_server_models_user_user_schema_compare_password | userSchema.comparePassword
  (server/models/User.js): So sánh chuỗi mật khẩu ứng viên với mật khẩu đã băm ...
```

### 5.2. Graph-Lookup: AI không cần tự đọc thêm mã nguồn

| Chỉ số | Todo: module | Todo: node | Mono: module (2 lượt) | Mono: node (2 lượt) |
| :--- | ---: | ---: | ---: | ---: |
| Lượt AI gọi công cụ đọc mã nguồn | 14 | **0** | 10 / 10 | **0 / 0** |
| Hàm liên quan có sẵn tóm tắt | – | 133/143 | – | 40/41 ở mỗi lượt |

Số 0 này là kết quả chung của Graph-Lookup và việc `node` đưa sẵn mã nguồn của lô vào prompt. Chưa tách được phần đóng góp riêng của từng yếu tố.

### 5.3. Partial Retry: đúng ý tưởng, tiết kiệm chưa nhiều

Trong 3 lượt `node` hợp lệ có 29 lần retry. Ví dụ từ log thật: lô "Feature: Setting" có 6 hàm, lần retry 1 chỉ hỏi lại 3 hàm, lần 2 chỉ còn 1 hàm.

| So với lần gọi đầu của cùng lô | Todo: node | Mono: node (2 lượt) |
| :--- | ---: | ---: |
| Token đầu ra khi retry | −60% | −57% |
| Token đầu vào khi retry | −11% | −6% |

**Nguyên nhân:** cả 29 lần retry đều gửi lại mã nguồn của toàn bộ lô, không chỉ các hàm lỗi. Trong thử nghiệm giả lập với 1 hàm bị thiếu, chỉ gửi phần cần thiết sẽ nâng mức tiết kiệm prompt từ 11% lên 57–64%.

### 5.4. Monorepo Detection: hoạt động tốt

Cơ chế này **không phụ thuộc** `DOC_GRANULARITY`: hai chế độ cho cùng danh sách framework. Vì vậy phải so code trước và sau commit `5d2f754`.

| Repo | Trước (`01df248`) | Sau (`93e1cdd`) |
| :--- | :--- | :--- |
| next-fast-turbo | `[]` | FastAPI, Next.js, React, Tailwind CSS |
| monorepo-fastapi-postgresql | `[]` | FastAPI, SQLAlchemy |
| fullstack-monorepo-template | `[]` | NestJS, Prisma, React, Tailwind CSS, Vite |
| TodoAppCloud | Express, Mongoose, React, Vite | Không đổi |

**Hạn chế:**

- **Nhận nhầm** framework từ thư mục ví dụ. Với `pmndrs/zustand`, Vite chỉ xuất hiện trong `examples/`.
- **Bỏ sót** khi framework nằm sâu từ 3 cấp. Với `alperenkucukali/dotnet-microservices`, kết quả vẫn là `[]`.

---

## 6. Đối chiếu 9 hàm với mã nguồn

Phần này được thực hiện với sự hỗ trợ của AI, trên tài liệu của lượt 1. Nhóm nên đọc lại trước khi dùng làm kết luận chính thức.

| Hàm | `module` | `node` | Tốt hơn |
| :--- | :--- | :--- | :--- |
| `POST /login` | Các bước đúng, nhưng sơ đồ gộp đăng ký với đăng nhập nên **vẽ sai** bước so mật khẩu khi đăng ký | Đủ các bước và mã lỗi 400, 401, 500, 503 | node |
| `requireAuth` | Đúng và đủ ý | Đúng, có thêm sơ đồ | Ngang nhau |
| `normalizeSharedWith` | Đúng, thiếu xử lý ngày không hợp lệ | Đúng, đủ các trường hợp biên | node |
| `mergeSettings` | **Không có tài liệu nào bao phủ** | Đúng, nêu rõ cách gộp từng phần | node |
| `formatDate` | Đúng, một câu | Đúng, có đủ các nhánh | node |
| `saveSettings` | Chỉ nhắc tên | Đúng luồng chính, thiếu bước tắt cờ `saving` | node |
| `request` (monorepo) | **Không có tài liệu nào bao phủ** | Đúng thứ tự các lời gọi hàm con | node |
| `CancelablePromise.cancel` | Đúng, sơ lược | Chi tiết hơn, nhưng **thiếu nhánh** thoát sớm khi hàm hủy bị lỗi | Mỗi bên một điểm |
| `SearchUsers.onSubmit` | **Nêu được cả luồng** từ form React tới endpoint FastAPI | Chi tiết trong hàm, dừng ở API client | Tùy mục đích |

**Nhận xét:** `node` tốt hơn khi hỏi "hàm này làm gì". `module` tốt hơn khi hỏi "tính năng này chạy thế nào". Cả hai vẫn có lỗi ngữ nghĩa mà bộ kiểm tra tự động không bắt được, nên **0% ảo giác không có nghĩa là tài liệu đúng 100%**.

---

## 7. Hợp đồng API và CLI Preview

| Kiểm tra | module | node |
| :--- | :--- | :--- |
| `GET /jobs/:job_id` đúng schema, không có trường lạ | **PASS** | **PASS** |
| `source_node_ids` ⊆ `code_map[].node_id` | **PASS** | **PASS** |
| `markdown` không chứa khối Mermaid | **PASS** | **PASS** |
| `doc_id` và `path` không trùng | **PASS** | **PASS** |
| Preview lượt 1: vẽ được mọi sơ đồ, không lỗi trang | **PASS** (13/13 và 14/14) | **PASS** (87/87 và 38/38) |

Bộ kiểm thử có sẵn của dự án cũng đạt: typecheck không lỗi, Vitest 46/46, AI Harness 17/17.

**Lưu ý cho Nhóm 2.2:** ở `node`, trang overview đứng **đầu** mảng `documents[]`, còn ở `module` nó đứng **cuối**. Nên tìm theo `doc_id = "doc_overview"`, không dựa vào vị trí.

**TodoAppCloud, chế độ `module`: một trang cho cả tính năng Auth**

![Preview module TodoAppCloud](images/todo-module-login.png)

**TodoAppCloud, chế độ `node`: trang riêng cho POST /login**

![Preview node TodoAppCloud](images/todo-node-login.png)

Thanh bên của `node` có nhiều mục trùng tên `GET.md`, `POST.md` của các route khác nhau nên khó phân biệt.

**Monorepo, chế độ `module`**

![Preview module next-fast-turbo](images/mono-module-user.png)

**Monorepo, chế độ `node`**

![Preview node next-fast-turbo](images/mono-node-onsubmit.png)

---

## 8. Lỗi phát hiện và đề xuất

| Ưu tiên | Vấn đề | Bằng chứng | Đề xuất |
| :--- | :--- | :--- | :--- |
| P0 | Hết quota nhưng job `node` vẫn báo thành công | 109/188 tài liệu là khung mẫu, 121 lỗi 429, vẫn `done` | Ghi số tài liệu dự phòng vào metrics; báo lỗi hoặc cảnh báo khi vượt ngưỡng |
| P0 | `node` gọi Gemini hai lần cho một câu trả lời | Cả 110 lượt gọi không dùng công cụ đều có từ 2 request; tốn 35–37% tổng token | Sửa để nhận được câu trả lời đầu, rồi đo lại |
| P1 | Partial Retry gửi lại mã nguồn của cả lô | 29/29 lần retry | Chỉ gửi mã nguồn của các hàm còn lỗi |
| P1 | Tỷ lệ Mermaid của `node` bị tính cao hơn thực tế | Hàm không có sơ đồ vẫn tính là hợp lệ: pipeline báo 90,96%, thực tế 80,9% | Chỉ tính các tài liệu có sơ đồ |
| P1 | Sơ đồ hỏng bị xóa nhưng vẫn ghi là đã sửa | Thử nghiệm giả lập: 53 sơ đồ đều hỏng, vẫn báo 100% sau retry | Đếm riêng số sơ đồ bị xóa |
| P2 | Repo lớn có thể thiếu tài liệu do giới hạn 40 lô | TodoAppCloud đã cần 39 lô cho 188 hàm | Cảnh báo khi vượt giới hạn; sửa ước tính 250–350 hàm trong `.env.example` |
| P2 | Nhận nhầm framework từ thư mục ví dụ | Xem mục 5.4 | Bỏ qua `examples`, `fixtures`, `test` |
| P2 | Hàm trùng tên trong cùng file bị trùng `path` | Thử với 2 hàm Java nạp chồng | Thêm hậu tố để phân biệt |

**Chi tiết lỗi P0 thứ nhất.** Cùng hết quota, `module` báo `failed` rõ ràng, còn `node` trả về kết quả trông như hoàn hảo. Khi chạy bình thường, hệ thống sẽ thử model dự phòng trước; lỗi này xuất hiện khi các model đó cũng không dùng được.

![Tài liệu khung mẫu khi hết quota](images/todo-node-het-quota.png)

**Chi tiết lỗi P0 thứ hai.** Nguyên nhân **chưa xác nhận được** vì đã hết quota. Giả thuyết: request đầu không kèm JSON Schema, và `node_batch_prompt.txt` không mô tả `specs` gồm `key` và `value` như prompt của `module`, nên câu trả lời đầu bị loại vì sai định dạng.

---

## 9. Khuyến nghị sử dụng

| Nhu cầu | Nên dùng |
| :--- | :--- |
| Đọc hiểu tổng quan, làm quen dự án mới | `module` |
| Xem luồng của một tính năng qua nhiều file | `module` |
| Dùng key miễn phí hoặc cần kết quả nhanh | `module` |
| Hỏi đáp chi tiết từng hàm (RAG) | `node` |
| Phát hiện tài liệu lỗi thời theo từng hàm | `node` |
| Cần mọi hàm đều có tài liệu | `node`, và kiểm tra `MAX_AI_NODE_BATCHES` đủ lớn |

Khuyến nghị về RAG và tài liệu lỗi thời dựa trên cấu trúc một hàm – một tài liệu. Báo cáo này chưa đo chất lượng hỏi đáp thực tế của Nhóm 2.2.

---

## 10. Đối chiếu tiêu chí hoàn thành

| Tiêu chí | Trạng thái | Ghi chú |
| :--- | :--- | :--- |
| Bảng so sánh đủ 5 nhóm chỉ số | Đạt | TodoAppCloud mới có 1 lượt hợp lệ mỗi chế độ |
| Chứng minh 4 cơ chế bằng số liệu/log | Đạt | Mục 5 |
| Không phá hợp đồng JSON, preview sạch | Đạt | Mục 7 |
| Đủ bằng chứng và khuyến nghị | Đạt | Còn bước đính kèm lên Jira |

**Giới hạn của kết quả:** chỉ 2 repo, 1 model và ít lượt lặp lại. Nên xem các con số là xu hướng, không phải giá trị chính xác cho mọi dự án.

**Việc tiếp theo:** chạy lại lượt 2 của TodoAppCloud khi có quota, xác nhận nguyên nhân gọi hai lần, sửa hai lỗi P0 rồi đo lại chi phí của `node`.

---

## Phụ lục: Bằng chứng và cách chạy lại

| Nội dung | Vị trí |
| :--- | :--- |
| Số liệu tổng hợp của cả 8 lượt | `so_lieu_1luot_todo.json` (cùng thư mục) |
| Công cụ chạy, so sánh và thử nghiệm cơ chế | `experiments/RAG/tools/` |
| `result.json`, `metrics.json`, log, preview từng lượt | `data/benchmarks/RAG/history/` (chỉ có trên máy đo, không đưa lên Git) |

Đã kiểm tra: API key không xuất hiện trong các file bằng chứng.

```bash
# Chạy một lượt (đổi --mode thành module hoặc node)
npx tsx experiments/RAG/tools/runBenchmark.ts --mode node \
  --repo-url https://github.com/LeMinhSang2k5/TodoAppCloud --branch master \
  --commit 58629bb3d8713716511c1c59263c3f8c86816474 \
  --model gemini-3.5-flash-lite --llm-env .env --delay 8000 --out <thư-mục-mới>

# So sánh các lượt
npx tsx experiments/RAG/tools/compareRuns.ts --out summary.json <lượt-1> <lượt-2>
```

Trích log lượt `node` bị hết quota:

```text
[WARN] Per-node batch LLM call failed {"batch_id":"batch_39","attempt":1,"max_attempts":3,
  "reason":"... 429 ... Quota exceeded ... generate_content_free_tier_requests, limit: 500 ..."}
DONE node status=done
```
