---
name: doc-pdf-exporter
description: >-
  Xuất tài liệu Markdown (.md) sang PDF dạng báo cáo, chuẩn chung của dự án Code Documentation Generator (Nhóm 2.1):
  A4, trang bìa tự sinh, mục lục có số trang, chương "Phần"/"Phụ lục" chỉ sang trang mới khi trang hiện tại còn dưới 1/3 chỗ trống, header chạy tên tài liệu,
  footer "Trang x / y", bảng lặp header, nhãn trạng thái và badge. Không cần Puppeteer, chỉ cần Chrome/Edge trên máy.
  Dùng khi thành viên cần tạo hoặc cập nhật PDF cho tài liệu đặc tả (BRD/PRD, API, DevOps, QA/UAT) hay báo cáo dự án.
---

# Doc PDF Exporter: chuẩn tài liệu dạng báo cáo (Nhóm 2.1)

Script `scripts/export-pdf.mjs` biến một file `.md` thành một PDF dạng báo cáo. Mọi tài liệu của dự án dùng cùng script này để có cùng một giao diện.

## 1. Bố cục PDF

| Thành phần | Lấy từ đâu |
| :--- | :--- |
| Trang bìa | Tiêu đề `#`, danh sách metadata ngay dưới nó, số hiệu tài liệu lấy từ tên file (`02_...md` cho ra `02`). Hình nền là sơ đồ lời gọi hàm vẽ từ các hàm thật của pipeline; đường được tô sáng khác nhau theo số hiệu. |
| Mục lục | Tự sinh từ `##` và `###`, có số trang thật (script in hai lần: lần đầu để đọc số trang, lần sau để ghi vào mục lục). |
| Chương | `## Phần N: Tên` hoặc `## Phụ lục X: Tên`, có số chương lớn; chạy liền sau phần trước, chỉ sang trang mới khi chỗ còn lại dưới 1/3 trang. `##` khác là đề mục thường. |
| Header / footer | Header: số hiệu và tên tài liệu, `Nhóm 2.1`. Footer: `Code Documentation Generator (Nhóm 2.1)` và `Trang x / y`. Trang bìa không có header/footer. |

Font: đây là báo cáo nên **toàn bộ chữ dùng Times New Roman** (bìa, mục lục, tiêu đề, bảng, header/footer, chú thích hình, chữ trong sơ đồ SVG); chỉ code giữ font monospace (SF Mono / Menlo / Consolas) để thẳng cột. Tất cả đều có đủ dấu tiếng Việt và không cần mạng. Sơ đồ SVG tự vẽ phải khai báo `font-family="Times New Roman, Times, serif"`.

Bảng không được rộng hơn vùng in 168 mm: nếu tràn, Chrome thu nhỏ cả trang và bìa không còn phủ kín. Script trong exporter tự xử lý (cho ô xuống dòng, hạ cỡ chữ bảng xuống 8,5pt, cuối cùng mới cho code ngắt giữa chừng) và exporter in cảnh báo nếu vẫn còn trang bị thu nhỏ.

## 2. Khung bắt buộc cho mọi tài liệu

Mọi tài liệu đều có đủ các phần dưới đây, theo cùng thứ tự. Tài liệu nào cần thêm thì thêm mục riêng, nhưng không bỏ phần cơ bản.

1. **Bìa:** tên dự án, nhóm, số hiệu (từ tên file), tên tài liệu, và đủ ba trường metadata: `Loại tài liệu`, `Phạm vi`, `Đối tượng đọc`. Thiếu trường nào, script sẽ cảnh báo.
2. **Mục lục:** trang thứ hai, có số trang. Mục đầu tiên luôn là **Giới thiệu**, sau đó là các `Phần N`, cuối cùng là `Phụ lục` (nếu có).
3. **Giới thiệu** (`## Giới thiệu`, không đánh số) gồm các mục bắt buộc:
   - `### Cơ sở đối chiếu và quy ước`: commit mã nguồn đã đối chiếu và ý nghĩa hai nhãn **Đã triển khai** / **Đề xuất**;
   - `### Thuật ngữ`: nếu tài liệu dùng thuật ngữ riêng;
   - `### Tài liệu liên quan`: danh sách các tài liệu khác trong bộ.

   Có thể thêm mục riêng (ví dụ `### Cách đọc tài liệu này`). Nếu file chưa có tiêu đề này, phần nội dung trước chương đầu tiên sẽ tự được đặt dưới "Giới thiệu".
4. **Chương:** `## Phần N: Tên`, mục con `### N.M Tên` đánh số liên tục từ 1; phụ lục `## Phụ lục X: Tên`, mục con `### X.1 Tên`. Chương chạy liền nhau; exporter in nháp, đo vị trí và chỉ đẩy chương sang trang mới khi tiêu đề rơi vào 1/3 cuối trang. Riêng "Giới thiệu" luôn bắt đầu ngay sau mục lục.
5. **Số trang:** mọi trang trừ bìa có header (số hiệu và tên tài liệu, `Nhóm 2.1`) và footer (`Code Documentation Generator (Nhóm 2.1)`, `Trang x / y`).

## 3. Quy chuẩn Markdown

1. **Tiêu đề và metadata.** Dòng đầu là một `#` duy nhất. Ngay dưới là danh sách metadata, mỗi dòng dạng `- **Khóa:** giá trị`. Danh sách này được đưa lên bìa và bỏ khỏi thân bài:
   ```markdown
   # API Contract, mã lỗi và bảo mật

   - **Sản phẩm:** Code Documentation Generator (`code-doc-generator`, Nhóm 2.1)
   - **Loại tài liệu:** HTTP API contract và kiến trúc bảo mật
   - **Phạm vi:** (tùy chọn)
   - **Đối tượng đọc:** Nhóm 2.1, Nhóm 2.2, QA/UAT, giảng viên hướng dẫn
   ```
   `Sản phẩm` / `Dự án` không in lên bìa vì bìa đã có tên dự án. `Loại tài liệu` thành dòng mô tả dưới tiêu đề; các khóa còn lại thành khối thông tin cuối bìa. Không ghi ngày phát hành hay commit lên bìa.
2. **Đề mục.** `## Phần N: Tên` cho chương, `### N.M Tên` cho mục con (số được tô màu riêng), `####` cho ý nhỏ. Không cần `---` trước chương mới.
3. **Nhãn trạng thái.** Dùng `**Đề xuất**` (chưa có trong code; không viết thêm "chưa triển khai" vì trùng ý) và `**Đã triển khai**`, in đậm hoặc trong ngoặc ở cuối tiêu đề. Cả hai được đổi thành nhãn màu.
4. **Badge trong bảng.** `P0`, `P1`, `P2`, `Pending` trong ô bảng; `**PASS**`, `**FAIL**`, `**100% PASS**`, `**Closed (Fixed)**`, `**High (Security)**` ở bất kỳ đâu.
5. **Bảng GFM.** Ký tự `|` trong ô phải escape thành `\|`. Bảng ngắn (dưới nửa trang) không bị tách: nếu không đủ chỗ ở cuối trang, cả bảng (cùng đoạn văn dẫn ngay trước nó) chuyển sang trang sau. Bảng dài hơn nửa trang được tách giữa các hàng để không để lại khoảng trống lớn; hàng tiêu đề lặp lại ở trang mới và một hàng không bao giờ bị cắt đôi. Muốn bảng gọn trong một trang thì tách bảng dài thành nhiều bảng nhỏ. Khối code được tách giữa các dòng khi hết trang, mỗi phần còn ít nhất 4 dòng (khối dưới 8 dòng không bao giờ bị tách).
6. **Hình.** `![mô tả](images/x.svg)` và ngay sau đó một dòng `*Hình N: ...*` sẽ thành hình có chú thích. Đường dẫn ảnh tính từ thư mục của file `.md`.
7. **Link sang tài liệu khác.** Link tới file `.md` khác được in thành tên tài liệu kèm số hiệu, ví dụ *API Contract, mã lỗi và bảo mật* (tài liệu 02), vì PDF không mở được file `.md`.
8. **Mermaid** chưa được vẽ; dùng ảnh SVG thay thế.
9. **Giữ dòng ngắn trên một dòng.** Ô bảng có từ 24 ký tự trở xuống không bị xuống dòng (ở bảng từ 6 cột hoặc bảng bị tràn, chỉ giữ cho mã định danh ngắn như `TC-API-02`, `P0`); tiêu đề cột tối đa 12 ký tự (như "Mức ưu tiên") nằm trên một dòng, tiêu đề dài hơn tối đa hai dòng: exporter đo chữ thật và đặt độ rộng tối thiểu cho cột, phần còn lại nhường cho cột nội dung; tên biến, mã lỗi và định danh trong code không bị cắt giữa chừng; đường dẫn dài trong bảng chỉ xuống dòng sau dấu `/`. Khối code in chữ cỡ 7.6pt (khoảng 99 ký tự mỗi dòng): giữ dòng lệnh và comment trong giới hạn này để không bị gãy dòng.
10. **Viết hoa.** Tiêu đề viết hoa kiểu câu (chỉ chữ đầu và tên riêng). Tên riêng giữ đúng cách viết: GitHub, Supabase, Docker, TypeScript, Node.js, Vitest, Mermaid, AI Harness, CLI Preview. Viết `ID`, không viết `id`/`Id` trong văn bản. Ô bảng là câu thì viết hoa chữ đầu; danh sách nối tiếp một câu dẫn (kết thúc bằng `:`) thì viết thường.

## 4. Lệnh xuất PDF

```bash
npm run docs:pdf -- --input <file.md> [--output <file.pdf>] [--title "<Tiêu đề>"] [--footer "<Chân trang>"] [--no-cover] [--no-toc] [--keep-html]
```

Ví dụ:

```bash
npm run docs:pdf -- --input docs-new/vi/02_API_Contract_Errors_and_Security.md --output docs/02_API_Contract_Errors_and_Security.pdf
```

| Tham số | Bắt buộc | Mô tả |
| :--- | :---: | :--- |
| `--input`, `-i` | Có | File Markdown nguồn. |
| `--output`, `-o` | Không | File PDF đích (mặc định cùng tên, cùng thư mục với file `.md`). |
| `--title`, `-t` | Không | Tiêu đề trong header và metadata PDF (mặc định lấy từ `#`). |
| `--footer`, `-f` | Không | Chữ bên trái footer (mặc định `Code Documentation Generator (Nhóm 2.1)`). |
| `--no-cover` | Không | Bỏ trang bìa; tiêu đề `#` in ở đầu thân bài. |
| `--no-toc` | Không | Bỏ mục lục (dùng cho ghi chú ngắn). |
| `--keep-html` | Không | Giữ file `.html` trung gian cạnh file PDF để debug CSS. |

Nếu trình duyệt không ở đường dẫn mặc định, đặt `PDF_BROWSER_PATH` trỏ tới `chrome.exe` / `msedge.exe` / file thực thi Chrome. Cần Chrome hoặc Edge bản 131 trở lên (để có số trang ở lề).

## 5. Quy trình cho agent

1. Kiểm tra file `.md` theo Mục 2 và Mục 3: một `#`, danh sách metadata, `|` đã escape, nhãn và badge đúng quy ước.
2. Chạy lệnh ở Mục 4.
3. Kiểm tra trực quan bìa, mục lục và vài trang có bảng/hình: mục lục có số trang, không có bảng tràn lề, không có tiêu đề mồ côi cuối trang, ảnh hiển thị đủ.
4. Trả link tới file `.md` nguồn và file `.pdf` vừa xuất.
