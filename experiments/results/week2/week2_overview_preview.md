# Kiến trúc tổng quan toàn hệ thống TodoAppCloud

## Thông tin tổng hợp (Bottom-Up — Tuần 2)
- **Repository:** `https://github.com/LeMinhSang2k5/TodoAppCloud`
- **Branch / Commit:** `master` / `58629bb`
- **Provider / Model:** `gemini` / `gemini-4-hydrogen`
- **Chế độ sinh:** AI Bottom-Up (thành công)
- **Tổng token:** 4285
- **Số liên kết liên Module (từ `code_map`):** 2

## Bảng đặc tả kiến trúc (`specs`)

| Mục đặc tả | Nội dung chi tiết |
| :--- | :--- |
| Tổng quan hệ thống | TodoAppCloud là ứng dụng quản lý công việc và tài khoản cá nhân trên nền tảng web, cung cấp các tính năng quản lý danh sách công việc, cấu hình giao diện, tài khoản và hỗ trợ sao lưu dữ liệu. |
| Ngôn ngữ & Công nghệ | Hệ thống được phát triển bằng ngôn ngữ JavaScript, sử dụng các công nghệ frontend hiện đại bao gồm React, Vite và giao tiếp HTTP thông qua chuẩn `fetch`. |
| Các phân hệ / Module chính | Bao gồm module API client (`src/api/client.js`) phụ trách giao tiếp HTTP và xác thực, cùng hai Custom React Hook là `useTasks` và `useSettings` quản lý nghiệp vụ công việc và cấu hình. |
| Luồng tương tác liên Module | Các hook nghiệp vụ (`useTasks` và `useSettings`) đóng vai trò là tầng trung gian gọi trực tiếp đến các phương thức HTTP tiện ích từ module `src/api/client.js` để đồng bộ dữ liệu với server. |
| Điểm vào & Luồng dữ liệu chính | Dữ liệu được khởi tạo và tải tự động khi người dùng xác thực thông qua vòng đời component React, đi qua các hook quản lý trạng thái, gọi `request` tới API server và lưu trữ token trong `localStorage`. |

## Tổng quan

Dự án TodoAppCloud được xây dựng trên nền tảng React và Vite, cung cấp một kiến trúc ứng dụng phía client gọn gàng, tách biệt rõ ràng giữa tầng giao tiếp hạ tầng mạng (`src/api/client.js`) và tầng quản lý trạng thái nghiệp vụ (các custom hook `useTasks` và `useSettings`).

## Kiến trúc phân hệ

- **Tầng API Client (`src/api/client.js`)**: Đảm nhận việc thiết lập kết nối HTTP, tự động chèn token xác thực từ `localStorage` thông qua `getToken`, cung cấp các phương thức `api.get`, `api.post`, `api.patch`, `api.delete` và quản lý phiên đăng nhập với `saveAuth`, `clearAuth`.
- **Phân hệ Quản lý Công việc (`useTasks`)**: Quản lý toàn bộ vòng đời của task, giao tiếp với các API tương ứng để thực hiện việc tải, thêm, sửa, xóa và thay đổi trạng thái công việc.
- **Phân hệ Quản lý Cấu hình & Tài khoản (`useSettings`)**: Xử lý việc tải và lưu cấu hình cá nhân, chế độ hiển thị giao diện, thông tin tài khoản và hỗ trợ xuất file sao lưu dữ liệu.

## Luồng tương tác chính

Các phân hệ nghiệp vụ (`useTasks`, `useSettings`) phụ thuộc trực tiếp vào module client để thực hiện các truy vấn bất đồng bộ đến backend. Khi người dùng thực hiện các thao tác trên giao diện, các hàm tương ứng trong hook sẽ kích hoạt yêu cầu HTTP thông qua tầng client, đồng thời xử lý trạng thái loading, bắt lỗi và cập nhật state cục bộ của ứng dụng.

## Sơ đồ kiến trúc liên Module

- **Kiểm tra trực quan:** [Mở trên mermaid.live](https://mermaid.live/edit#pako:eNqNjj0PgjAQQP9KczPIoguDk266iJs15tIeUC0fKdcYA_x3axCNm9vdy7uX60E1miCF3DZ3VaJjsTvIWoj9xXd0xO7WnSTMo4SziOP1IGElFFobwBBMZQ3VHLzOqQRbk0xgcX0dfGIZMZu6ePfm7Ztc_p2ECCpyFRodHu8lcEkVSUglaMrRW5YwBgc9N9mjVpCy8xSBbzUybQwWDqtfuNWGGzex8QmVhWAq)

```mermaid
flowchart LR
  M_useTasks["useTasks"] -->|"5 calls"| M_client["src/api/client.js"]
  M_useSettings["useSettings"] -->|"4 calls"| M_client["src/api/client.js"]
```

## Danh sách `source_node_ids` đại diện
- `fn_src_hooks_use_settings_use_settings`
- `fn_src_hooks_use_settings_use_settings_reload`
- `fn_src_hooks_use_settings_use_settings_save_settings`
- `fn_src_hooks_use_settings_use_settings_save_account`
- `fn_src_hooks_use_settings_use_settings_export_backup`
- `fn_src_api_client_get_token`
- `fn_src_api_client_request`
- `fn_src_api_client_api_get`
- `fn_src_api_client_api_post`
- `fn_src_api_client_api_patch`
- `fn_src_api_client_api_delete`
- `fn_src_api_client_save_auth`
- `fn_src_api_client_clear_auth`
- `fn_src_api_client_load_saved_auth`
- `fn_src_hooks_use_tasks_use_tasks`
- `fn_src_hooks_use_tasks_use_tasks_reload`
- `fn_src_hooks_use_tasks_use_tasks_add_task`
- `fn_src_hooks_use_tasks_use_tasks_toggle_task`
- `fn_src_hooks_use_tasks_use_tasks_update_task`
- `fn_src_hooks_use_tasks_use_tasks_delete_task`
