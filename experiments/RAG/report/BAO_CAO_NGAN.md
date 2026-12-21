# So sánh `module` và `node` trên `main` sau PR #26–#30: phần RAG ngày 21/12/2026

**Kết luận:** Sau khi merge PR #26–#30, `node` tiếp tục rẻ hơn một chút: Todo −8%, monorepo −2% so với PR #26. Có hai nguyên nhân. Thứ nhất, Mermaid giờ được sửa bằng code nên số retry trên Todo giảm từ 15,5 xuống 8,5. Thứ hai, số sơ đồ bắt buộc bị bỏ giảm từ 10/256 xuống 6/256. `node` vẫn có tài liệu cho 100% số hàm, còn `module` chỉ phủ khoảng 53%. Bốn lỗi còn treo từ PR #26 đã được sửa: tài liệu còn tên bịa sau retry, trùng `path`, đếm sai `hallucinatedAfterRetry`, và ngưỡng 429 (hạ từ 50% xuống 20%). Lỗi còn lại chủ yếu là Mermaid sai cấu trúc, loại mà bước tự sửa cố ý không động vào.

Báo cáo chi tiết: [BAO_CAO_DAY_DU.md](BAO_CAO_DAY_DU.md). Giải thích code: [GIAI_THICH_CODE.md](GIAI_THICH_CODE.md). Bản đo trên `93e1cdd`: [history/BAO_CAO_NGAN.md](history/BAO_CAO_NGAN.md).

## 1. Khác nhau là gì?

| | `module` | `node` |
| :--- | :--- | :--- |
| Một tài liệu chứa | Nhiều hàm cùng tính năng | Đúng 1 hàm |
| AI lấy ngữ cảnh | Tự gọi công cụ để đọc mã nguồn | Hệ thống đưa sẵn vào prompt |
| Hợp với câu hỏi | "Tính năng này chạy thế nào?" | "Hàm này làm gì?" |

**RAG ở đây là Graph-Lookup, không phải RAG vector.** Hệ thống tra đồ thị gọi hàm và viết tài liệu cho hàm con trước. Khi viết tài liệu cho hàm cha, câu tóm tắt của hàm con được đưa vào prompt.

## 2. Test như thế nào?

- Đo trên `main` tại `634d661` (đã merge PR #26–#30). Model `gemini-3.5-flash-lite`, temperature 0.
- Dùng cùng commit của hai repo như các lần trước: TodoAppCloud (188 hàm) và monorepo next-fast-turbo (99 hàm).
- Mỗi chế độ chạy 2 lượt trên mỗi repo; số trong bảng là trung bình.
- Cả 8 lượt đều hợp lệ ngay từ lần chạy đầu: 0 tài liệu khung mẫu, 0 lỗi 429.
- **Để so sánh được với các bản cũ, công cụ đo tắt các tính năng mới sau:** cache job, tái dùng tài liệu cũ (incremental reuse), chạy song song nhiều lô (concurrency được đặt bằng 1), và chuyển sang Groq/OpenRouter. Vì vậy lần đo này **không** đo các tính năng đó.
- Gemini vẫn quá tải, nhưng nhẹ hơn lần trước (0–46 lỗi 503 mỗi lượt). Lỗi 503 không làm thay đổi số token, chỉ kéo dài thời gian chạy.

## 3. Tốn bao nhiêu token?

| | Todo: `module` | Todo: `node` | Mono: `module` | Mono: `node` |
| :--- | ---: | ---: | ---: | ---: |
| Token đầu vào | 203.265 | 152.752 | 159.206 | 67.926 |
| Token đầu ra | 18.249 | 85.930 | 16.527 | 39.253 |
| **Tổng token** | **221.514** | **238.682 (+8%)** | **175.733** | **107.178 (−39%)** |
| Thời gian các request thành công | 101 giây | 299 giây | 121 giây | 137 giây |

**Tổng token qua 4 phiên bản code:**

| | `93e1cdd` | `8b15cb6` | `921b63b` (PR #26) | **`634d661`** |
| :--- | ---: | ---: | ---: | ---: |
| Todo: `module` | 466.411 | 263.676 | 268.443 | **221.514** (−17,5%) |
| Todo: `node` | 680.216 | 718.857 | 260.008 | **238.682** (−8,2%) |
| Mono: `module` | 281.422 | 169.312 | 207.954 | **175.733** (−15,5%) |
| Mono: `node` | 316.348 | 291.458 | 109.569 | **107.178** (−2,2%) |
| `node` so với `module` (Todo / Mono) | +46% / +12% | +173% / +72% | −3% / −47% | **+8% / −39%** |

- **Vì sao `node` rẻ thêm:** số lần retry trên Todo giảm từ 15,5 xuống 8,5 mỗi lượt. Lý do là `autoFixMermaidSyntax` tự bọc nháy nhãn sơ đồ bằng code, không tốn token. Số request thành công giảm từ 49,5 xuống 42.
- **Vì sao `module` cũng rẻ đi 15–18%:** bước tự sửa Mermaid cũng chạy ở `module`. Bản nháp đầu có nhiều sơ đồ hợp lệ hơn, nên AI ít phải gọi công cụ kiểm tra sơ đồ và số request giảm (Todo 36 → 29,5). Token mỗi request gần như giữ nguyên. Một phần chênh lệch có thể là dao động của model.
- **Vì sao `node` trên Todo giờ đắt hơn `module` 8%:** `module` giảm nhiều hơn `node`. Trên monorepo, `node` vẫn rẻ hơn 39%.

## 4. Kết quả có tốt hơn không?

| | Todo: `module` | Todo: `node` | Mono: `module` | Mono: `node` |
| :--- | ---: | ---: | ---: | ---: |
| Hàm có tài liệu | 55,1% | **100%** | 50,5% | **100%** |
| Độ dài trung bình một tài liệu (ký tự) | 2.183 | 655 | 1.657 | 606 |
| Tên hàm bịa trong bản cuối | 0 | 0 | 0 | 0 |
| Sơ đồ bắt buộc bị bỏ | – | **6/210** (trước: 8) | – | **0/46** (trước: 2) |
| Sơ đồ đúng ngay lượt đầu (pipeline báo, sau bước tự sửa) | 96,2% | **89,5%** (trước: 81,9%) | 88,5% | 91,3% |

- **Sơ đồ còn bị bỏ** là sơ đồ sai cấu trúc mà bước tự sửa cố ý không động vào, ví dụ hai nút dính liền trên một dòng (`...date]LayThu[...`) hoặc dấu `{ }` nằm trong nút hình `([...])`.
- **`<` `>` trong code span:** vẫn 0 tài liệu bị escape sai.

**Riêng phần Graph-Lookup của `node`:**

| | Todo | Mono |
| :--- | ---: | ---: |
| Hàm con được viết trước hàm cha (mô phỏng) | **100%** | – |
| Hàm liên quan ngoài lô đã có sẵn tóm tắt | **156/156** | **40/40** |
| Ngữ cảnh ngắn hơn so với gửi nguyên mã nguồn (theo ký tự) | 83% | 69% |
| Retry gửi lại cả lô | **0/17** (PR #26: 1/31) | **0/6** (PR #26: 1/5) |

## 5. Lỗi cần sửa

| Ưu tiên | Lỗi | Trạng thái trên `634d661` |
| :--- | :--- | :--- |
| P0 | `node` gọi Gemini hai lần | Đã sửa (PR #26) |
| P0 | Hết quota nhưng job vẫn báo thành công | **Sửa thêm:** ngưỡng hạ từ 50% xuống **20%**. Nhưng `fallback_docs_count` vẫn chưa có trong `GET /jobs/:id` |
| P1 | Tắt công cụ nên AI không tự kiểm tra Mermaid | **Đỡ nhiều:** có `autoFixMermaidSyntax`; retry trên Todo 15,5 → 8,5; sơ đồ bị bỏ 10 → 6. Còn lỗi cấu trúc |
| P1 | Hết retry mà còn tên bịa thì tài liệu vẫn được nhận | **Đã sửa:** thay bằng tài liệu tĩnh (PR #29) |
| P2 | Hai hàm trùng tên trong một file bị trùng `path` | **Đã sửa:** thêm hậu tố `_L<dòng>` (PR #29) |
| P2 | `hallucinatedAfterRetry` đếm cả `summary` đã bị thay | **Đã sửa** (PR #29) |
| P2 | Vượt giới hạn 40 lô thì mất tài liệu mà không báo | **Đỡ một phần:** có `truncated_nodes_count`, nhưng giới hạn vẫn vậy |

## 6. Giới hạn

- Chưa đo **chạy song song nhiều lô** (`NODE_BATCH_CONCURRENCY`) và **tái dùng tài liệu cũ**. Hai tính năng này có thể làm `node` nhanh và rẻ hơn nhiều khi dùng thật, nhưng cần một kịch bản đo riêng.
- Chưa đo chất lượng **hỏi đáp** thực tế.
- Mới có 2 repo, 1 model và 2 lượt mỗi cấu hình, nên các con số thể hiện xu hướng. Chênh lệch nhỏ (±10%) có thể chỉ là dao động.
- Không gặp 429, nên ngưỡng 20% mới chỉ được kiểm tra bằng unit test.

Số liệu từng lượt của cả 4 lần đo: [so_lieu.json](so_lieu.json).
