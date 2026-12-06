# Báo cáo So sánh Thực nghiệm AI Harness: `v1` vs `v2` vs `v3`

- **Thời điểm chạy:** 2026-12-06T19:08:15.189Z
- **Repository mẫu:** https://github.com/LeMinhSang2k5/TodoAppCloud (commit `58629bb`)
- **Provider / Model:** `gemini` / `gemini-flash-lite-latest`
- **Số file thử nghiệm:** 5 (`src/hooks/useSettings.js`, `src/api/client.js`, `src/hooks/useTasks.js`, `src/hooks/useProjects.js`, `src/hooks/useFolders.js`)

## 1. Bảng Tổng hợp 3 Chỉ số Đề bài

| Phiên bản | Số file | Bịa trước sửa | Bịa sau sửa | Mermaid trước sửa | Mermaid sau sửa | Tổng Token | Tool Calls |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **v1 (Raw file, no harness)** | 5 | 0% | 0% | 60% | 60% | 7874 | 0 |
| **v2 (AI Harness Tuần 4: 3 Tools + Self-check)** | 5 | 0% | 0% | 100% | 100% | 89794 | 15 |
| **v3 (AI Harness Tuần 5: Batch 3 Tools + Cô đọng)** | 5 | 1.79% | 0% | 100% | 100% | 73789 | 12 |

## 2. Ước lượng Tiết kiệm Token khi Cập nhật Cục bộ (`changed_files`)

- **Kịch bản mô phỏng:** Chỉ sửa 1 file `src/hooks/useSettings.js` thay vì chạy lại cả 5 file bằng `v3`.
- **Chạy toàn bộ lô (5 file):** 73789 tokens
- **Cập nhật cục bộ (`changed_files` = 1 file):** 13167 tokens
- **Mức tiết kiệm:** **60622 tokens (82.16%)**

## 3. Chi tiết từng File

| File | Phương án A (`v1`) | Tuần 4 (`v2` — 3 Tools) | Tuần 5 (`v3` — Tối ưu) |
| :--- | :--- | :--- | :--- |
| `src/hooks/useSettings.js` (98L / 5 nodes) | 1979 tk, bịa 0, Mermaid OK | 13324 tk (1 lần, 2 tools), bịa 0→0, Mermaid OK | 13167 tk (1 lần, 2 tools), bịa 0→0, Mermaid OK |
| `src/api/client.js` (63L / 9 nodes) | 1811 tk, bịa 0, Mermaid Lỗi | 18837 tk (1 lần, 4 tools), bịa 0→0, Mermaid OK | 10530 tk (1 lần, 2 tools), bịa 0→0, Mermaid OK |
| `src/hooks/useTasks.js` (52L / 6 nodes) | 1365 tk, bịa 0, Mermaid OK | 22260 tk (1 lần, 3 tools), bịa 0→0, Mermaid OK | 11853 tk (1 lần, 2 tools), bịa 0→0, Mermaid OK |
| `src/hooks/useProjects.js` (46L / 5 nodes) | 1328 tk, bịa 0, Mermaid Lỗi | 20674 tk (1 lần, 3 tools), bịa 0→0, Mermaid OK | 27096 tk (2 lần, 4 tools), bịa 1→0 (`error.message`), Mermaid OK |
| `src/hooks/useFolders.js` (44L / 5 nodes) | 1391 tk, bịa 0, Mermaid OK | 14699 tk (1 lần, 3 tools), bịa 0→0, Mermaid OK | 11143 tk (1 lần, 2 tools), bịa 0→0, Mermaid OK |

## 4. Cơ chế Kiểm chứng Tự động (Chống Bịa / Hallucination & Sơ đồ)

- **Phát hiện bịa đặt (`verifyDocument()` trong `src/ai_harness/verifier.ts`):** Đối chiếu toàn bộ `source_node_ids` và mọi định danh trong dấu backtick `` `...` `` (ở cả `markdown` lẫn `specs`) với `code_map` từ Tree-sitter và mã nguồn thật của module; bất kỳ hàm/lớp giả nào không tồn tại đều bị gắn cờ `hallucinatedSymbols`.
- **Kiểm tra sơ đồ (`kiem_tra_cu_phap_so_do_chuan()`):** Chạy trình `mermaid.parse()` thật ngay trong Node.js để phát hiện sớm mọi lỗi cú pháp trước khi lưu kết quả.
- **Vòng Self-Check (`generateDocumentWithSelfCheck()`):** Ghi nhận số liệu ngay từ bản nháp đầu tiên (*trước sửa*), phản hồi chính xác danh sách lỗi về cho LLM tự sửa tối đa 3 lần, rồi chốt lại kết quả (*sau sửa*). Các ca kiểm thử bắt bịa có chủ đích nằm trong `tests/ai-harness.test.ts` và `tests/vitest/chaos/ai-harness-chaos.test.ts`.
