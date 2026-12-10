# So sánh `module` và `node` trên PR #26: phần RAG ngày 10/12/2026

**Kết luận:** PR #26 (branch KAN-25) sửa được lỗi `node` gọi Gemini hai lần, nên token của `node` giảm khoảng 63%. `node` giờ tốn **ngang hoặc ít hơn** `module` (Todo −3%, monorepo −47%) mà vẫn có tài liệu cho 100% số hàm, còn `module` chỉ phủ khoảng 51%. Nên merge PR #26. Hai việc nên làm tiếp:

1. Sửa nhãn Mermaid bằng code, vì PR tắt công cụ kiểm tra nên 10/256 sơ đồ bắt buộc bị bỏ.
2. Hạ ngưỡng báo lỗi 429.

Báo cáo chi tiết: [BAO_CAO_DAY_DU.md](BAO_CAO_DAY_DU.md). Bản đo trên `93e1cdd`: [history/BAO_CAO_NGAN.md](history/BAO_CAO_NGAN.md).

## 1. Khác nhau là gì?

| | `module` | `node` |
| :--- | :--- | :--- |
| Một tài liệu chứa | Nhiều hàm cùng tính năng | Đúng 1 hàm |
| AI lấy ngữ cảnh | Tự gọi công cụ để đọc mã nguồn | Hệ thống đưa sẵn vào prompt |
| Hợp với câu hỏi | "Tính năng này chạy thế nào?" | "Hàm này làm gì?" |

**RAG ở đây là Graph-Lookup, không phải RAG vector.** Hệ thống tra đồ thị gọi hàm và viết tài liệu cho hàm con trước. Khi viết tài liệu cho hàm cha, câu tóm tắt của hàm con được đưa vào prompt.

## 2. Test như thế nào?

- Đo trên `921b63b` (PR #26, chưa merge), cùng model `gemini-3.5-flash-lite`, temperature 0.
- Dùng cùng commit của hai repo như các lần trước: TodoAppCloud (188 hàm) và monorepo next-fast-turbo (99 hàm).
- Mỗi chế độ chạy 2 lượt trên mỗi repo; số trong bảng là trung bình.
- Cả 8 lượt đều hợp lệ ngay từ lần chạy đầu: không có tài liệu khung mẫu và không hết quota.
- Gemini vẫn quá tải (4–78 lỗi 503 mỗi lượt). Công cụ đo tự chờ rồi gửi lại. Lỗi 503 không làm thay đổi số token, chỉ kéo dài thời gian chạy.

## 3. Tốn bao nhiêu token?

| | Todo: `module` | Todo: `node` | Mono: `module` | Mono: `node` |
| :--- | ---: | ---: | ---: | ---: |
| Token đầu vào | 247.806 | 170.564 | 188.655 | 70.748 |
| Token đầu ra | 20.637 | 89.444 | 19.299 | 38.821 |
| **Tổng token** | **268.443** | **260.008 (−3%)** | **207.954** | **109.569 (−47%)** |
| Thời gian các request thành công | 121 giây | 327 giây | 102 giây | 138 giây |

**Tổng token qua 3 phiên bản code:**

| | `93e1cdd` | `8b15cb6` | `921b63b` |
| :--- | ---: | ---: | ---: |
| Todo: `module` | 466.411 | 263.676 | 268.443 |
| Todo: `node` | 680.216 | 718.857 | **260.008** |
| Mono: `module` | 281.422 | 169.312 | 207.954 |
| Mono: `node` | 316.348 | 291.458 | **109.569** |
| `node` so với `module` (Todo / Mono) | +46% / +12% | +173% / +72% | **−3% / −47%** |

- **Vì sao `node` rẻ đi:**
  - Không còn gọi Gemini hai lần. Ở lần đo trước, việc này tốn 30–38% token.
  - Không còn các vòng gọi công cụ.
  - Lượt retry chỉ gửi những hàm còn lỗi.
  - Kết quả: số request thành công giảm khoảng một nửa (Todo 102 → 49,5), và mỗi request ngắn hơn khoảng 30%.
- **`module` trên monorepo tăng 23%** vì phải sửa sơ đồ nhiều hơn. PR không nhắm vào `module`, nên nhiều khả năng đây là dao động của model.
- **`node` vẫn chậm hơn `module`** (×2,7 trên Todo, ×1,4 trên monorepo), nhưng đã nhanh hơn trước 3–4 lần.

## 4. Kết quả có tốt hơn không?

| | Todo: `module` | Todo: `node` | Mono: `module` | Mono: `node` |
| :--- | ---: | ---: | ---: | ---: |
| Hàm có tài liệu | 51,6% | **100%** | 50,5% | **100%** |
| Độ dài trung bình một tài liệu (ký tự) | 2.191 | 606 | 1.559 | 583 |
| Tên hàm bịa trong bản cuối | 0 | 0 | 0 | 0 |
| Sơ đồ bắt buộc bị bỏ | – | 8/210 | – | 2/46 |

- **Sơ đồ bị bỏ** là sơ đồ vẫn sai cú pháp sau 2 lần retry. Lỗi chủ yếu là nhãn có dấu ngoặc tròn mà không bọc nháy. Ở lần đo trước, không sơ đồ nào bị bỏ.
- **`<` `>` trong code span không còn bị đổi thành `&lt;` `&gt;`.** Lần đo trước gặp ở 6–23% tài liệu `node`.
- **Hàm `core` có đủ 4 mục `specs` nhiều hơn:** Todo tăng từ 105 lên 119 trên 175 hàm, monorepo từ 26 lên 69 trên 83 hàm.

**Riêng phần Graph-Lookup của `node`:**

| | Todo | Mono |
| :--- | ---: | ---: |
| Hàm con được viết trước hàm cha (mô phỏng) | **100%** | – |
| Hàm liên quan ngoài lô đã có sẵn tóm tắt | **156/156** | **40/40** |
| Ngữ cảnh ngắn hơn so với gửi nguyên mã nguồn (theo ký tự) | 82% | 69% |
| Tóm tắt có tên bịa lan sang lô cha (mô phỏng) | **0** (trước: 2 prompt) | – |
| Retry gửi lại cả lô | **1/31** (trước: 100%) | **1/5** (trước: 100%) |

## 5. Lỗi cần sửa

| Ưu tiên | Lỗi | Trạng thái |
| :--- | :--- | :--- |
| P0 | `node` gọi Gemini hai lần | **Đã sửa** |
| P0 | Hết quota nhưng job `node` vẫn báo thành công | Mới sửa một phần: chỉ báo lỗi khi hơn 50% số hàm phải dùng khung mẫu; số tài liệu khung mẫu chưa có trong API |
| P1 | Partial Retry gửi lại cả lô / tỷ lệ Mermaid báo sai | **Đã sửa** |
| P1 (mới) | PR tắt công cụ nên AI không tự kiểm tra Mermaid | Todo retry 9 → 15,5 lần mỗi lượt; 10/256 sơ đồ bị bỏ. Nên tự bọc nháy nhãn bằng code |
| P1 | Hết retry mà còn tên bịa thì tài liệu vẫn được nhận | Vẫn còn |

## 6. Giới hạn

- Chưa đo chất lượng **hỏi đáp** thực tế.
- Mới có 2 repo, 1 model và 2 lượt mỗi cấu hình, nên các con số thể hiện xu hướng.
- Không gặp 429, nên ngưỡng báo lỗi quota mới chỉ được kiểm tra bằng unit test.

Số liệu từng lượt của cả 3 lần đo: [so_lieu.json](so_lieu.json).
