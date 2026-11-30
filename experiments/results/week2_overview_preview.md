# Tài liệu Kiến trúc Tổng quan Hệ thống TodoAppCloud

## Thông tin tổng hợp (Bottom-Up — Tuần 2)
- **Repository:** `https://github.com/LeMinhSang2k5/TodoAppCloud`
- **Branch / Commit:** `master` / `58629bb`
- **Provider / Model:** `gemini` / `gemini-flash-lite-latest`
- **Chế độ sinh:** AI Bottom-Up (thành công)
- **Tổng token:** 3727
- **Số liên kết liên Module (từ `code_map`):** 1

## Bảng đặc tả kiến trúc (`specs`)

| Mục đặc tả | Nội dung chi tiết |
| :--- | :--- |
| Tổng quan hệ thống | TodoAppCloud là ứng dụng quản lý công việc trên nền tảng đám mây, cung cấp giao diện tương tác người dùng hiện đại giúp quản lý danh sách công việc (tasks) và cài đặt cá nhân (settings) đồng bộ qua API. |
| Ngôn ngữ & Công nghệ | Dự án được xây dựng bằng JavaScript trên nền tảng React và Vite, kết hợp với các custom hook và fetch API chuẩn để giao tiếp hạ tầng backend. |
| Các phân hệ / Module chính | Hệ thống bao gồm ba module cốt lõi: `src/api/client.js` chịu trách nhiệm truyền thông HTTP và quản lý token xác thực; `useSettings` quản lý cài đặt ứng dụng và thông tin tài khoản; `useTasks` thực hiện các thao tác CRUD danh sách công việc. |
| Luồng tương tác liên Module | Module giao diện (như hook `useSettings`) tương tác trực tiếp với tầng API client (`src/api/client.js`) để thực hiện các yêu cầu mạng được bảo vệ bởi mã thông báo xác thực. |
| Điểm vào & Luồng dữ liệu chính | Ứng dụng khởi chạy qua React frontend, kích hoạt các custom hook khi người dùng đã được xác thực, thực hiện gọi hàm `request` trong `src/api/client.js` kèm theo token từ `localStorage` để đồng bộ dữ liệu. |

## Tổng quan
TodoAppCloud là một ứng dụng quản lý công việc chạy trên trình duyệt web, được phát triển nhằm cung cấp trải nghiệm quản lý công việc và cài đặt cá nhân trực tuyến một cách mượt mà và bảo mật. Dự án áp dụng mô hình phát triển hiện đại dựa trên React và Vite, tách biệt rõ ràng giữa tầng giao diện, quản lý trạng thái (custom hooks) và tầng kết nối mạng (API client).

## Kiến trúc phân hệ
Hệ thống được tổ chức thành các phân hệ chính sau:
- **Tầng API Client (`src/api/client.js`)**: Cung cấp các tiện ích giao tiếp HTTP bằng `fetch`, quản lý mã thông báo xác thực qua `localStorage` với các hàm `getToken`, `saveAuth`, `clearAuth`, và `loadSavedAuth`.
- **Phân hệ Quản lý Cài đặt (`useSettings`)**: Cung cấp custom hook quản lý toàn bộ trạng thái cài đặt và thông tin tài khoản người dùng, phụ thuộc vào tầng API client để đồng bộ dữ liệu.
- **Phân hệ Quản lý Công việc (`useTasks`)**: Cung cấp custom hook thực hiện các thao tác CRUD cho danh sách công việc, bao gồm thêm mới, cập nhật trạng thái, sửa và xóa task.

## Luồng tương tác chính
Luồng dữ liệu trong hệ thống bắt đầu từ các React component gọi đến các custom hook (`useSettings`, `useTasks`). Khi cần trao đổi dữ liệu với máy chủ, các hook này sẽ sử dụng module `src/api/client.js`. Module client tự động đính kèm thông tin xác thực được lưu trữ trong trình duyệt vào các yêu cầu HTTP, đảm bảo tính bảo mật và nhất quán cho toàn bộ ứng dụng.

## Sơ đồ kiến trúc liên Module

- **Kiểm tra trực quan:** [Mở trên mermaid.live](https://mermaid.live/edit#pako:eNqNzDFrAkEQhuG_Mnz1qdheIQhaBBRCtHNEht1RV_fudHeWENT_LqIS0qWbeeF7LnCdV9TYxu7b7SUZzb64JSKab7KahXaXV4ySdfH6GGvq9UZXxpCcxJgZV5pvXAza2oqRkxvIKQyeoX94DN6iST6-uOXj_LXGnx-U9Fw0239AVGg0NRI8alwYttdGGTXD61ZKNMYNFaRYt_hpHWpLRSuUkxfTSZBdkuZvnPpgXXq22x0R5WBf)

```mermaid
flowchart LR
    M_settings["useSettings"] -->|"1 calls"| M_client["src/api/client.js"]
    M_tasks["useTasks"] -->|"API requests"| M_client["src/api/client.js"]
```

## Danh sách `source_node_ids` đại diện
- `fn_src_hooks_use_settings_use_settings`
- `fn_src_api_client_get_token`
- `fn_src_api_client_request`
- `fn_src_api_client_save_auth`
- `fn_src_api_client_clear_auth`
- `fn_src_api_client_load_saved_auth`
- `fn_src_hooks_use_tasks_use_tasks`
