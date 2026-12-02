# Báo cáo So sánh Thực nghiệm AI Harness: `v1` vs `v2` vs `v3`

- **Thời điểm chạy:** 2026-12-01T11:13:14.610Z
- **Repository mẫu:** https://github.com/LeMinhSang2k5/TodoAppCloud (commit `58629bb`)
- **Provider / Model:** `gemini` / `gemini-flash-lite-latest`
- **Số file thử nghiệm:** 3 (`src/hooks/useSettings.js`, `src/api/client.js`, `src/hooks/useTasks.js`)

## 1. Bảng Tổng hợp 3 Chỉ số Đề bài

| Phiên bản | Số file | Hallucination Rate | Mermaid trước sửa | Mermaid sau sửa | Tổng Token | Tool Calls |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **v1 (Raw file, no harness)** | 3 | 0% | 0% | 0% | 5200 | 0 |
| **v2 (Structured JSON + Self-check)** | 3 | 0% | 100% | 100% | 10008 | 0 |
| **v3 (code_map + 3 Tools + Self-check)** | 3 | 0% | 100% | 100% | 42197 | 24 |

## 2. Ước lượng Tiết kiệm Token khi Cập nhật Cục bộ (`changed_files`)

- **Kịch bản mô phỏng:** Chỉ sửa 1 file `src/hooks/useSettings.js` thay vì chạy lại cả 3 file bằng `v3`.
- **Chạy toàn bộ lô (3 file):** 42197 tokens
- **Cập nhật cục bộ (`changed_files` = 1 file):** 18126 tokens
- **Mức tiết kiệm:** **24071 tokens (57.04%)**

## 3. Chi tiết từng File

| File | Phương án A (`v1`) | Trung gian (`v2`) | AI Harness (`v3`) |
| :--- | :--- | :--- | :--- |
| `src/hooks/useSettings.js` (98L / 5 nodes) | 1992 tk, bịa 0, Mermaid Lỗi | 3353 tk (1 lần), bịa 0, Mermaid OK | 18126 tk (1 lần, 7 tools), bịa 0, Mermaid OK |
| `src/api/client.js` (63L / 9 nodes) | 1794 tk, bịa 0, Mermaid Lỗi | 3558 tk (1 lần), bịa 0, Mermaid OK | 12100 tk (1 lần, 10 tools), bịa 0, Mermaid OK |
| `src/hooks/useTasks.js` (52L / 6 nodes) | 1414 tk, bịa 0, Mermaid Lỗi | 3097 tk (1 lần), bịa 0, Mermaid OK | 11971 tk (1 lần, 7 tools), bịa 0, Mermaid OK |
