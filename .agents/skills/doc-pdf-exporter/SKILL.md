---
name: doc-pdf-exporter
description: >-
  Xuất tài liệu Markdown (.md) sang PDF chuẩn form đồng nhất toàn dự án Code Documentation Generator (Nhóm 2.1),
  giống 100% thiết kế của docs/QA_UAT_Specification.pdf (khổ A4, hệ màu xanh dương Navy/Blue, bảng GFM lặp header,
  badge ưu tiên/trạng thái, không cần cài Puppeteer). Dùng khi bất kỳ thành viên nào cần tạo hoặc cập nhật file PDF
  tài liệu SRS, HLD, LLD, QA/UAT, API Spec hay báo cáo dự án để thống nhất một giao diện duy nhất.
---

# Doc PDF Exporter Skill — Chuẩn Form Tài Liệu Dự Án (Nhóm 2.1)

Skill này cung cấp **quy chuẩn định dạng Markdown** và **script xuất PDF dùng chung** tại `scripts/export-pdf.mjs` để mọi thành viên trong dự án (`SRS`, `HLD`, `LLD`, `QA/UAT Specification`, `API Specification`, báo cáo tuần/sprint) đều xuất ra file PDF **đồng nhất 100% cùng một thiết kế** như `docs/QA_UAT_Specification.pdf`.

---

## 1. Quy chuẩn cấu trúc Markdown bắt buộc (trước khi xuất PDF)

Mọi file `.md` trong `docs/` cần tuân thủ 6 nguyên tắc sau để PDF xuất ra sắc nét, không vỡ bảng và đồng bộ giữa các thành viên:

1. **Tiêu đề chính (`#` duy nhất ở dòng đầu tiên):**
   - Dùng 1 thẻ `#` duy nhất làm tiêu đề tài liệu (CSS tự kẻ đường gạch chân xanh dương `#2563eb`).
   - Ngay bên dưới `#`, dùng khối `>` (blockquote) làm **Hộp thông tin tài liệu** (Metadata box):
     ```markdown
     # Tên Tài Liệu Kỹ Thuật (Ví dụ: High-Level Design)

     > **Dự án:** Code Documentation Generator — Nhóm 2.1
     > **Phạm vi:** Mô tả ngắn gọn phạm vi của tài liệu
     > **Đối tượng áp dụng:** Nhóm phát triển, QA/UAT, Giảng viên hướng dẫn
     ```
2. **Không chèn version / ngày phát hành thừa vào footer hoặc tiêu đề tài liệu chuẩn gốc (SRS / Spec):**
   - Footer của PDF mặc định chỉ ghi `Code Documentation Generator (Nhóm 2.1) — <Tên tài liệu>`, **không ghi số phiên bản (v1.0...)** trừ khi có yêu cầu riêng.
3. **Phân cấp đề mục rõ ràng (`##`, `###`, `####`):**
   - `##` cho chương lớn (tự động đổi màu `#1d4ed8`, có gạch chân nhạt và `break-after: avoid` để không bị mồ côi tiêu đề cuối trang).
   - `###` cho mục con; `---` để ngăn cách các phần lớn khi cần.
4. **Quy tắc bảng GFM (rất quan trọng để không vỡ cột):**
   - Mọi ký tự pipe `|` hoặc toán tử `||` nằm **bên trong nội dung ô bảng** bắt buộc phải escape thành `\|` hoặc `\|\|` (kể cả khi nằm trong backtick `` `a \|\| b` ``).
   - Bảng dài nhiều trang sẽ tự động lặp lại hàng tiêu đề (`thead`) ở đầu trang mới và không cắt đôi dòng (`tr { break-inside: avoid }`).
5. **Hệ thống Badge chuẩn (tự động tô màu viên thuốc khi xuất PDF):**
   - Mức ưu tiên (trong ô bảng `<td>`): `P0` (đỏ), `P1` (xanh dương), `P2` (xám).
   - Trạng thái: `**PASS**`, `**100% PASS**`, `**PASS (Baseline)**`, `**Closed (Fixed)**` (xanh lá); `**FAIL**`, `**High (Security)**` (đỏ); `Pending` hoặc `*Pending*` (vàng cam).
6. **Khối mã nguồn (` ``` `):**
   - Dùng fenced code block chuẩn kèm tên ngôn ngữ (`json`, `ts`, `powershell`, `bash`). Khối code được đóng khung nền sáng viền xanh trái `#2563eb` và chống ngắt trang giữa khối.

---

## 2. Lệnh xuất PDF dùng chung (không cần cài thêm thư viện)

Script đi kèm sử dụng gói `marked` có sẵn trong `node_modules` của dự án và gọi **Microsoft Edge / Google Chrome Headless** cài sẵn trên máy (hỗ trợ Windows, macOS, Linux).

### Cú pháp chuẩn:
```powershell
npm run docs:pdf -- --input <file.md> [--output <file.pdf>] [--title "<Tiêu đề>"] [--footer "<Chân trang>"] [--keep-html]
```
*(Hoặc gọi trực tiếp bằng Node: `node .agents/skills/doc-pdf-exporter/scripts/export-pdf.mjs --input <file.md>`)*

### Ví dụ thực tế:
- Xuất **QA/UAT Specification** (tự xuất ra `docs/QA_UAT_Specification.pdf` cùng thư mục):
  ```powershell
  npm run docs:pdf -- --input docs/QA_UAT_Specification.md
  ```
- Xuất **High-Level Design** sang PDF:
  ```powershell
  npm run docs:pdf -- --input docs/High_Level_Design.md
  ```
- Xuất **Low-Level Design** với chân trang tùy chỉnh:
  ```powershell
  npm run docs:pdf -- --input docs/Low_Level_Design.md --output docs/Low_Level_Design.pdf --footer "Code Documentation Generator (Nhóm 2.1) — Tài liệu Thiết kế Chi tiết (LLD)"
  ```

### Tham số hỗ trợ:
| Tham số | Bắt buộc | Mô tả |
| :--- | :---: | :--- |
| `--input`, `-i` | Có | Đường dẫn file Markdown nguồn (`.md`). |
| `--output`, `-o` | Không | Đường dẫn file PDF đích (mặc định cùng tên/thư mục với file `.md`). |
| `--title`, `-t` | Không | Tiêu đề HTML/PDF (mặc định lấy từ thẻ `#` đầu tiên trong file `.md`). |
| `--footer`, `-f` | Không | Nội dung dòng footer cuối tài liệu (mặc định: `Code Documentation Generator (Nhóm 2.1) — <title>`). |
| `--keep-html` | Không | Giữ lại file `.html` trung gian cạnh file PDF để debug CSS nếu cần. |

*(Nếu máy cài trình duyệt ở đường dẫn khác mặc định, có thể đặt biến môi trường `PDF_BROWSER_PATH` trỏ tới file thực thi `msedge.exe` hoặc `chrome.exe`.)*

---

## 3. Quy trình bắt buộc cho Agent khi áp dụng Skill này

Khi người dùng yêu cầu tạo hoặc xuất PDF tài liệu bất kỳ:
1. **Kiểm tra chuẩn Markdown trước khi xuất:**
   - Rà soát file `.md` xem có ký tự `||` chưa escape trong bảng GFM hay không.
   - Đảm bảo có đúng 1 `#` tiêu đề, hộp blockquote metadata, bảng và badge đúng quy ước ở Mục 1.
2. **Chạy script xuất PDF chuẩn:**
   - Gọi `node .agents/skills/doc-pdf-exporter/scripts/export-pdf.mjs --input <file.md> --output <file.pdf>` (chạy trong sandbox trước; chỉ bypass nếu môi trường chặn gọi browser).
3. **Kiểm tra trực quan (Visual QA) sau khi xuất:**
   - Đọc lại file `.pdf` vừa tạo bằng `read_file` để kiểm tra:
     - Không có bảng nào bị tách sai cột hoặc tràn lề ngang.
     - Không có tiêu đề bị mồ côi ở cuối trang.
     - Không bị thừa 1 trang trắng/trang lẻ ở cuối chỉ chứa đúng dòng footer (nếu có, cân chỉnh độ gọn đoạn văn hoặc lề trong file `.md` và xuất lại).
4. **Trả link clickable** tới cả file `.md` gốc và file `.pdf` vừa xuất cho người dùng.
