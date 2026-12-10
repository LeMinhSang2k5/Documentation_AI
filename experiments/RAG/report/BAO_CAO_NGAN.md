# So sánh `module` và `node` sau merge #21–#24: phần RAG ngày 10/12/2026

**Kết luận:** Sau merge, `module` rẻ hơn khoảng 40%, còn `node` gần như không đổi. Vì vậy `node` giờ tốn gấp 1,7–2,7 lần token so với `module`. Nên giữ `module` làm mặc định và chỉ dùng `node` khi cần hỏi đáp chi tiết từng hàm. Ưu tiên sửa lỗi `node` gọi Gemini hai lần (chiếm 30–38% token của `node`).

Bản đo trước (code `93e1cdd`): [history/BAO_CAO_NGAN.md](history/BAO_CAO_NGAN.md). Báo cáo chi tiết: [BAO_CAO_DAY_DU.md](BAO_CAO_DAY_DU.md).

## 1. Khác nhau là gì?

| | `module` | `node` |
| :--- | :--- | :--- |
| Một tài liệu chứa | Nhiều hàm cùng tính năng | Đúng 1 hàm |
| AI lấy ngữ cảnh | Tự gọi công cụ để đọc mã nguồn | Hệ thống đưa sẵn vào prompt |
| Hợp với câu hỏi | "Tính năng này chạy thế nào?" | "Hàm này làm gì?" |

**RAG ở đây là Graph-Lookup, không phải RAG vector.** Hệ thống tra đồ thị gọi hàm, viết tài liệu cho hàm con trước, rồi đưa câu tóm tắt của hàm con vào prompt khi viết hàm cha.

## 2. Test như thế nào?

- Đo trên code mới nhất `8b15cb6`, cùng model `gemini-3.5-flash-lite`, cùng commit của hai repo như lần trước: TodoAppCloud (188 hàm) và monorepo next-fast-turbo (99 hàm).
- Mỗi chế độ chạy 2 lượt trên mỗi repo; số trong bảng là trung bình. Cả 8 lượt đều hợp lệ: không có tài liệu khung mẫu, không hết quota.
- Lúc đo Gemini quá tải nặng (42–83 lỗi 503 mỗi lượt `node`). Công cụ đo tự chờ và gửi lại. Lỗi 503 không làm thay đổi số token nhưng kéo dài thời gian chạy.

## 3. Tốn bao nhiêu token?

| | Todo: `module` | Todo: `node` | Mono: `module` | Mono: `node` |
| :--- | ---: | ---: | ---: | ---: |
| Token đầu vào | 239.757 | 538.119 | 152.917 | 220.529 |
| Token đầu ra | 23.920 | 180.739 | 16.395 | 70.929 |
| **Tổng token** | **263.676** | **718.857 (+173%)** | **169.312** | **291.458 (+72%)** |
| So với lần đo trước | −43% | +6% | −40% | −8% |
| Thời gian các request thành công | 265 giây | 1.089 giây | 199 giây | 584 giây |

- `module` rẻ hơn nhiều nhờ đợt tối ưu prompt v3 (#22). `node` dùng prompt riêng nên gần như không được lợi.
- `node` tốn hơn chủ yếu vì phải **viết nhiều hơn**: token đầu ra gấp 4,3–7,6 lần `module`.
- **30–38% token của `node` bị bỏ phí**: câu trả lời đầu bị loại vì sai định dạng, rồi hệ thống hỏi lại. Đây là lỗi đã có từ lần đo trước và vẫn chưa được sửa.
- Thời gian chỉ so được trong cùng đợt đo: `node` chậm hơn `module` 4,1 lần trên Todo và 2,9 lần trên monorepo.

## 4. Kết quả có tốt hơn không?

| | Todo: `module` | Todo: `node` | Mono: `module` | Mono: `node` |
| :--- | ---: | ---: | ---: | ---: |
| Hàm có tài liệu | 52,9% | **100%** | 51,0% | **100%** |
| Độ dài trung bình một tài liệu (ký tự) | 2.172 | 690 | 1.540 | 559 |
| Tên hàm bịa trong bản cuối | 0 | 0 | 0 | 0 |
| Sơ đồ Mermaid hợp lệ trong bản cuối | 100% | 100% | 100% | 100% |

So với lần đo trước, tài liệu `module` ngắn còn khoảng một nửa và độ phủ giảm khoảng 5–6 điểm phần trăm.

**Riêng phần Graph-Lookup của `node`:**

| | Todo | Mono |
| :--- | ---: | ---: |
| Hàm con được viết trước hàm cha (mô phỏng) | **100%** (trước: 91,8%) | – |
| Hàm liên quan ngoài lô đã có sẵn tóm tắt | **156/156** (trước: 133/143) | **40/40** (trước: 40/41) |
| Ngữ cảnh ngắn hơn so với gửi nguyên mã nguồn (theo ký tự) | 83% | 69% |
| Số lô | 32 (trước: 39) | 18 (trước: 26) |
| Số lần AI phải tự đọc thêm mã nguồn | 0 | 0 |

Với `module`, AI vẫn gọi công cụ đọc mã nguồn 11–12 lần mỗi lượt.

## 5. Lỗi cần sửa

| Ưu tiên | Lỗi | Trạng thái |
| :--- | :--- | :--- |
| P0 | `node` gọi Gemini hai lần cho một câu trả lời | Vẫn còn. Nguyên nhân nằm ở [llmClient.ts:316](../../../src/ai_harness/llmClient.ts#L316): request đầu không kèm JSON Schema, nên câu trả lời sai định dạng phải hỏi lại |
| P0 | Hết quota nhưng job `node` vẫn báo thành công | Mới sửa một phần: lỗi 401/403 giờ dừng job ngay, nhưng 429 vẫn tạo tài liệu khung mẫu |
| P1 | Partial Retry gửi lại mã nguồn của cả lô | Vẫn còn; chỉ tiết kiệm 11% prompt, trong khi có thể tiết kiệm 55–61% |
| P1 | Tỷ lệ Mermaid pipeline báo cho `node` cao hơn thực tế | Vẫn còn (pipeline báo 92%, đo lại 86%) |

## 6. Giới hạn

- Chưa đo chất lượng **hỏi đáp** thực tế.
- Mới có 2 repo, 1 model và 2 lượt mỗi cấu hình, nên các con số thể hiện xu hướng.
- Temperature đổi từ 0,2 xuống 0 so với lần trước. Gemini quá tải nên thời gian không so được giữa hai lần đo.

Số liệu từng lượt: [so_lieu.json](so_lieu.json).
