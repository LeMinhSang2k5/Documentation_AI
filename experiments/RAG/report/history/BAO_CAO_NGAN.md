# So sánh `module` và `node`: phần RAG ngày 06/12/2026

> **Bản lưu trữ.** Đo trên code `93e1cdd` (trước merge #21, #22, #23). Số dòng trong link mã nguồn theo commit này. Bản hiện hành: [../BAO_CAO_NGAN.md](../BAO_CAO_NGAN.md), [../BAO_CAO_DAY_DU.md](../BAO_CAO_DAY_DU.md).

**Kết luận:** `node` có tài liệu cho 100% số hàm, nhưng tốn thêm 12–46% token và chạy lâu hơn 2,2–3,8 lần. Nên giữ `module` làm mặc định, dùng `node` khi cần hỏi đáp chi tiết từng hàm.

## 1. Khác nhau là gì?

| | `module` (cũ) | `node` (mới, 06/12) |
| :--- | :--- | :--- |
| Một tài liệu chứa | Nhiều hàm cùng tính năng | Đúng 1 hàm |
| AI lấy ngữ cảnh | Tự gọi công cụ để đọc mã nguồn | Hệ thống đưa sẵn vào prompt |
| Hợp với câu hỏi | "Tính năng này chạy thế nào?" | "Hàm này làm gì?" |

**RAG ở đây là Graph-Lookup, không phải RAG vector.** Hệ thống không dùng embedding để tìm đoạn gần nghĩa. Nó tra đồ thị gọi hàm để lấy đúng các hàm liên quan.

Ví dụ với `POST /login`, hàm này gọi `signToken`:

1. Viết tài liệu cho `signToken` trước và lưu câu tóm tắt.
2. Khi viết `POST /login`, đưa câu tóm tắt đó vào prompt.
3. AI biết `signToken` làm gì mà không cần đọc lại mã nguồn của nó.

## 2. Test như thế nào?

- Chạy cả hai chế độ trên cùng phiên bản code, cùng commit của repo và cùng model `gemini-3.5-flash-lite`.
- Dùng 2 repo: TodoAppCloud (188 hàm) và monorepo next-fast-turbo (99 hàm).
- Gửi yêu cầu qua API thật; lấy số token từ phản hồi của Gemini.
- Kiểm tra tên bịa của cả hai chế độ bằng cùng một công cụ.

Mỗi chế độ chạy 2 lượt trên mỗi repo; số trong bảng là trung bình. Lượt bị lỗi do Gemini quá tải không được tính.

## 3. Tốn bao nhiêu token?

| | Todo: `module` | Todo: `node` | Mono: `module` | Mono: `node` |
| :--- | ---: | ---: | ---: | ---: |
| Token đầu vào | 437.626 | 497.014 | 257.300 | 231.055 |
| Token đầu ra | 28.785 | 183.203 | 24.122 | 85.293 |
| **Tổng token** | **466.411** | **680.216 (+46%)** | **281.422** | **316.348 (+12%)** |
| Thời gian | 244 giây | 934 giây | 215 giây | 483 giây |

`node` tốn hơn chủ yếu vì phải **viết nhiều hơn**: token đầu ra gấp 3,5–6,4 lần. Ngoài ra, 35–39% token của `node` là câu trả lời đầu bị bỏ rồi hỏi lại. Đây là lỗi cần sửa, nên chi phí còn có thể giảm.

## 4. Kết quả có tốt hơn không?

| | Todo: `module` | Todo: `node` | Mono: `module` | Mono: `node` |
| :--- | ---: | ---: | ---: | ---: |
| Hàm có tài liệu | 58,8% | **100%** | 56,1% | **100%** |
| Độ dài trung bình một tài liệu (ký tự) | 3.861 | 686 | khoảng 3.000 | khoảng 645 |
| Tên hàm bịa trong bản cuối | 0 | 0 | 0 | 0 |

**Riêng phần Graph-Lookup của `node`:**

| | Todo | Mono |
| :--- | ---: | ---: |
| Hàm liên quan ngoài lô đã có sẵn tóm tắt | 133/143 | 40/41 |
| Ngữ cảnh ngắn hơn so với gửi nguyên mã nguồn (theo ký tự) | 85% | 67% |
| Số lần AI phải tự đọc thêm mã nguồn | 0 | 0 |

Với `module`, AI gọi công cụ đọc mã nguồn 13–14 lần mỗi lượt trên Todo và 10 lần trên monorepo. Số 0 của `node` còn nhờ mã nguồn của các hàm đang viết đã có sẵn trong prompt.

## 5. Giới hạn

- Chưa đo chất lượng **hỏi đáp** thực tế. Nhận định `node` hợp với hỏi đáp từng hàm dựa trên việc mỗi tài liệu ngắn và chỉ nói về một hàm.
- Mới có 2 repo và 1 model, nên các con số thể hiện xu hướng.
- Khi hết quota, `node` vẫn báo thành công dù nhiều tài liệu chỉ là khung mẫu. Cần sửa trước khi dùng thật.

Số liệu từng lượt: `so_lieu.json`. Báo cáo chi tiết ([link](BAO_CAO_DAY_DU.md)) dùng 1 lượt TodoAppCloud mỗi chế độ, nên số Todo hơi khác bản này.
