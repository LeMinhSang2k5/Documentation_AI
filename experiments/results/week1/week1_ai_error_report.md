# Báo cáo Khảo sát Lỗi Sinh Tài liệu & Sơ đồ của AI — Tuần 1 (Nhóm 2.1)

## 1. Thông tin thực nghiệm khảo sát (Bản thô `v1` — Phương án A)
- **Nguồn dữ liệu khảo sát:** `https://github.com/LeMinhSang2k5/TodoAppCloud` *(đối chiếu với `code_map` quét bằng Tree-sitter và mã nguồn gốc của dự án)*
- **Provider / Model:** `gemini` / `gemini-flash-lite-latest`
- **Số file gửi rời rạc:** 4 file (không cung cấp `code_map` cho AI, không bật vòng tự kiểm tra)
- **Tổng lượng token tiêu thụ:** 5982 tokens (Prompt: 2619, Completion: 3363)
- **Tỷ lệ sơ đồ Mermaid hợp lệ ngay lần đầu:** **50%** (2/4 sơ đồ)
- **Tỷ lệ tên hàm nghi vấn AI tự bịa (Hallucination Rate):** **0%** (0/27 định danh hàm được nhắc tới)

## 2. Bảng thống kê chi tiết từng file

| STT | File khảo sát | Các hàm Tree-sitter quét được | Tên hàm ngoài `code_map` / bịa | Cú pháp Mermaid | Chi tiết lỗi ghi nhận | Kiểm tra trực quan |
| :---: | :--- | :--- | :--- | :---: | :--- | :---: |
| 1 | `src/hooks/useSettings.js` (98 dòng) | `useSettings`, `useSettings.reload`, `useSettings.saveSettings`, `useSettings.saveAccount`, `useSettings.exportBackup` | Không (0) | **Hợp lệ (Pass)** | Không lỗi | [Mở trên mermaid.live](https://mermaid.live/edit#pako:eNqVVLuO00AU_ZWrKVAi5SGgi7QrZUNgEQ-tSFaicDNrXydD7Bljz4RdRSmotqLYElEAQpQIqJDiEsR_zJ9wx877gcCNNdfnnjn3nPFMmK8CZC2W4UuD0sd7gg9SHnsS6OFGK2niC0zLdcJTLXyRcKnh_CHwDJ4h9zV0VJwoiVLvwk6VGjmgybCHWgs5yIraLrJ9VjC6VycSRAZN6GE6dpuX6KdKIygq0Oa1gqUFtxvwaGjz9wK0nX1UcAv6dvZJQGDzrxAJm1-bspn01o-P511raioiaxs9pP2EzzUG1fnovhZjWq-JLUbZ4OiGIdL4A5u_EZBipHhQWfRHGraY4egIdGqwBGww0tAteNDtQzOby1qBlkoItKo6m-orMf2UpoaxzV_DBBYcNacxhemqK8D9bFujxZgOsAxhaVOVrOVJEl31hxjjEzo1i1E3CM5pkI6dfUlADuml18Rw31dG6ho4n6h0FPIom7uBMvhbynca8Pj3NwP-zw8Cft3Y2Q8NlR4fIyz0VfeknBFgqV_ipd4Cb9p_1u53TlcBrPnYgvXmhZ-7Th7OZEka2_ydKNH7stjKYdNI7aCHQig7FwmsbV1kGcDqXB12-W4Dnhs7-6whFBGSfQoi53qle5moVMMJ90cm2ec0FoDye2WvuyFqf1jxWJMnYulxs-zzWPX_Lb3vJJ5E6uIf3Cwssfl3d3Tyt3Lg7gq6Iy6NzW9o5THNs1EYqVd1mrkeGdN4kSnpsR1qx8hqjDyNuQjo2pxQr4vCYy2PBRhyE9E4U8K4u7N3JX3Wcv98jZkkIIb59bpZ7AZCq7SsTf8ACVbp_Q) |
| 2 | `src/api/client.js` (63 dòng) | `getToken`, `request`, `api.get`, `api.post`, `api.patch`, `api.delete`, `saveAuth`, `clearAuth`, `loadSavedAuth` | Không (0) | **Hợp lệ (Pass)** | Không lỗi | [Mở trên mermaid.live](https://mermaid.live/edit#pako:eNpVUs1q20AQfpVhr7XVEnoypME_SpwEEqh1aJF0WKSxtHi1q65GKa7xofTQUw99g6Sl0FJKyTU6Ki-iN8l6rYK7p-Xj-5vZ3bBEp8hGbCn1-yTnhiCYRQrsGYdTKVARZF3zRQAvhZchwXN3K3VF4HleDMPhK5iE8_a2AIPvarR4ySkfgC5JaFXFe7eJI07DM2dmjQK9QgWPX7vmE8ju4ccayCHUNb9B6oTLBWnDM-wNps5gFr5pv60h7Zp7lcEceYqmGsFUK7JVh8G6xAGMa8q1ER_4rkAvnzm5Hwa5lSZAuYAlUpLDZLzw4Znr3FN9Rz3dBKZ7uLMplLd3wg5XeRVxqis4PoajFy9Ptnv6qaXDW6yc6izcqb7DTdd8BFVLGR-QrrTjzF2JPzbSVAgXi-urnXlpd_Vv1rnjnW9e9zBcX564AnrVh54fhl4chtrV_AUpuuZzDSknHh8I-gKXYWAn03DT3oJqfxXgG6MNrNqfBexHjNmAFWgKLlL7NzYRoxwLjNgoYikueS0pYlvL4TXpxVolbESmxgGrSxuJM8Ezw4v_QT8V9j332PYJMmHfMw) |
| 3 | `src/hooks/useTasks.js` (52 dòng) | `useTasks`, `useTasks.reload`, `useTasks.addTask`, `useTasks.toggleTask`, `useTasks.updateTask`, `useTasks.deleteTask` | Không (0) | **Lỗi cú pháp (Fail)** | Dòng 5: Nhãn [useEffect gọi reload()] chứa ký tự đặc biệt ()/{} nhưng không bọc trong dấu ngoặc kép. Hãy sửa thành ["useEffect gọi reload()"]. | [Mở trên mermaid.live](https://mermaid.live/edit#pako:eNqdk8-P0kAUx_-Vlx5cTViJeyRRA20XWCBupJ6mHGY7QzuhnSHtNEaBsyez_gdKjAc1GzXxRI-Y_T_6n_jaglTckz1M25nve5_3axaGpxg3WsY0VC-9gMYaHMuVgE-SXvkxnQfQl0ILGorXVAslgQyCPHsvQOebtYJ74OSbjwJYnn2DUOTZm3RS2RdPm5gqmivJpQY_z94KSBPu0GSWTOD09Al0FiJppzrAc-FRzdnT1cG4U0iWYyqWYBIrz75KvwGzYPtT-jtn7cv-5Fj_6912I_0lWARR9nTKvT065qGi7P6DmolVRmGTMddQHAp0_Rh0nPIG8DhWMf6dnNQM7NLgnCAZurYDTV0mcxCcl0E4wfaDDMArYl1Ct_RfKtEfo5reYZBvPmm4wppiur3SYB8Avh9GPEmoz2t2XSx9r4ymfxT-lIbJXsklc-VRP9te0ccEiLlde6ADqkAXX-bzF1YNcEEoY0WvqlZdPCqTvnw2_pN1tX9GzHxzMweJKdxoSDT2cZcsDsUPiuXcfpFQOFMdpbWKapAB0cr3Q37gDHactmP2dqBmS7BmpdtpjpiFCvTt99s1FiDPPuOqY4VrGUwNNyTpHOtfww3vxu0O_5czIoyHvM4ZVRzLHtqO_Q9odEaGOKMeDkB2XWFmeMuuRb2ch5YaDSPicUQFw5u7cA28QBF3jZZrMD6laahdY4Uammo1fiU9o1VOtFHlbgmKcxD9vWkzoVVc7a1-A3b4ag4) |
| 4 | `src/hooks/useProjects.js` (46 dòng) | `useProjects`, `useProjects.reload`, `useProjects.addProject`, `useProjects.updateProject`, `useProjects.deleteProject` | Không (0) | **Lỗi cú pháp (Fail)** | Dòng 5: Nhãn [useEffect gọi reload()] chứa ký tự đặc biệt ()/{} nhưng không bọc trong dấu ngoặc kép. Hãy sửa thành ["useEffect gọi reload()"]. | [Mở trên mermaid.live](https://mermaid.live/edit#pako:eNqFU8uO0zAU_ZWrbKaVOuq-EqCqLQMCjUZ9LFDShcd2k9DEDo4DGnVmwQfwASyQpkKzYIE0CzYkCxaR-h_5E67tTh8wgizi1znn3nt8vfKoZNzreYtEfqARURqmw0AAfhONq5Y_kGkmBRcawqb6FEOR8wsl33Kq83kbTk-fwiDidNkvdLSKczMgNqZEc_bsxim5_w6GJDiXljoSrOW_aspfGnRUl7QDy6j-IcJtrP7Fy3n7EfYbnrvIJEkQ42NOo8UCU9ryFE8kYa32PBCOnReXoSJZtD0B_0V9m24XcwexQZye1Z5w_RpPYxH6OIXEzeEJaFXwDnClpMLVyckBf8-xEs-5ppFvBM9GU-hmD7btCRZhsNfTqL4VEVBT_bURGhJN_EFTfs9ARDhoyDWaCv9Raco7DZdNuY6tysik-ZiMzf84dRPR5R0LNOLqj7oXJMn5McOqH1LcKRfsL-P7VMdS5OAP6jXFyyYStJkNxrPhgegs58pB_fNwc99UX2Jg9c9dRxDGoAtFxkwNXWA84ZrPbQros7k__-yhdUBv7jdrpDbVNxH2IJO5Rk5GjFs77j72VsCKzWyEibHqX5cAtKnuKPpdfT4sYk-2YmOuCyXGPC8S7U9VU36F9031EZa28d8VuDHfOed1vJSrlMQMX-Uq8PA9pTzweoHH-IKgQuDdIIYUWk6uBPV6th89Z8kwJmh3erw5YrGWyu3d_AYMOWg4) |

## 3. Mã sơ đồ Mermaid gốc của từng file (Copy dán vào mermaid.live hoặc bấm Ctrl+Shift+V xem trực tiếp)

### Sơ đồ 1 — `src/hooks/useSettings.js` (Hợp lệ)

```mermaid
sequenceDiagram
    autonumber
    participant UI as React Component
    participant Hook as useSettings Hook
    participant API as API Client / Server

    Note over UI, Hook: 1. Khởi tạo & Tải dữ liệu
    UI ->> Hook: useSettings(isAuthenticated)
    activate Hook
    Hook ->> Hook: useEffect gọi reload()
    alt isAuthenticated == true
        Hook ->> API: GET /settings
        activate API
        API -->> Hook: Trả về { settings, user }
        deactivate API
        Hook ->> Hook: mergeClientSettings() & applyThemeMode()
        Hook ->> UI: Cập nhật settings, account, loading=false
    end

    Note over UI, Hook: 2. Lưu cài đặt (Save Settings)
    UI ->> Hook: saveSettings(nextSettings)
    Hook ->> API: PATCH /settings { settings: nextSettings }
    activate API
    API -->> Hook: Trả về settings mới
    deactivate API
    Hook ->> Hook: Cập nhật state & applyThemeMode()
    Hook -->> UI: Trả về merged settings

    Note over UI, Hook: 3. Xuất file sao lưu (Export Backup)
    UI ->> Hook: exportBackup()
    Hook ->> API: fetch("/api/settings/export")
    activate API
    API -->> Hook: Trả về File Blob
    deactivate API
    Hook ->> UI: Tự động tải xuống "taskflow-sao-luu.json"
    deactivate Hook
```

### Sơ đồ 2 — `src/api/client.js` (Hợp lệ)

```mermaid
flowchart TD
    A[Client gọi api.get / api.post ...] --> B[Hàm request path, options]
    B --> C[Gọi getToken để lấy token từ localStorage]
    C --> D[Xây dựng Headers: Content-Type, Authorization]
    D --> E[Thực thi fetch BASE + path]
    E --> F{Trạng thái res.status == 204?}
    F -- Yes --> G[Trả về null]
    F -- No --> H[Thử parse JSON response]
    H --> I{Response OK? res.ok}
    I -- Yes --> J[Trả về dữ liệu data]
    I -- No --> K[Tạo và ném Error kèm status]
```

### Sơ đồ 3 — `src/hooks/useTasks.js` (Lỗi cú pháp)

```mermaid
flowchart TD
    subgraph Initialization [Khởi tạo & Tải dữ liệu]
        A[Component gọi useTasks] --> B{isAuthenticated?}
        B -->|Sai| C[Dừng, không gọi API]
        B -->|Đúng| D[useEffect gọi reload()]
        D --> E[Set loading = true, error = '']
        E --> F[API GET /tasks]
        F -->|Thành công| G[Set tasks = data]
        F -->|Thất bại| H[Set error = err.message]
        G & H --> I[Set loading = false]
    end

    subgraph Actions [Các thao tác CRUD]
        J[addTask] --> J1[API POST /tasks] --> J2[Cập nhật state tasks dựa trên addToBottom]
        K[toggleTask] --> K1[API PATCH /tasks/:id/toggle] --> K2[Cập nhật task tương ứng trong state]
        L[updateTask] --> L1[API PATCH /tasks/:id] --> L2[Cập nhật task tương ứng trong state]
        M[deleteTask] --> M1[API DELETE /tasks/:id] --> M2[Lọc bỏ task khỏi state tasks]
    end
```

### Sơ đồ 4 — `src/hooks/useProjects.js` (Lỗi cú pháp)

```mermaid
flowchart TD
    Start([Component gọi useProjects]) --> CheckAuth{isAuthenticated?}
    
    CheckAuth -- No --> End([Kết thúc, không gọi API])
    CheckAuth -- Yes --> CallAPI[useEffect gọi reload()]

    subgraph reload [Hàm reload]
        CallAPI --> SetLoading[Set loading = true, error = '']
        SetLoading --> Fetch[API GET /projects]
        Fetch -->|Thành công| SetData[Cập nhật state projects]
        Fetch -->|Thất bại| SetError[Cập nhật state error]
        SetData --> Finally[Set loading = false]
        SetError --> Finally
    end

    subgraph Actions [Các thao tác CRUD]
        UserAction[Người dùng gọi add / update / delete] --> APICall[Gọi API tương ứng: post / patch / delete]
        APICall --> UpdateState[Cập nhật state projects cục bộ]
        UpdateState --> ReturnResult[Trả về kết quả]
    end
```

## 4. Nhận xét, Giới hạn thực tế & Định hướng AI Harness (Tuần 2–5)
1. **Kết quả kiểm tra cú pháp Mermaid:**
   - Có **2/4 sơ đồ** mắc lỗi cú pháp ngay lần đầu:
     - `src/hooks/useTasks.js`: Dòng 5: Nhãn [useEffect gọi reload()] chứa ký tự đặc biệt ()/{} nhưng không bọc trong dấu ngoặc kép. Hãy sửa thành ["useEffect gọi reload()"].
     - `src/hooks/useProjects.js`: Dòng 5: Nhãn [useEffect gọi reload()] chứa ký tự đặc biệt ()/{} nhưng không bọc trong dấu ngoặc kép. Hãy sửa thành ["useEffect gọi reload()"].
   - *Giới hạn hiện tại:* Hàm `kiem_tra_cu_phap_so_do` trong `src/ai_harness/tools/checkMermaid.ts` đang kiểm tra cú pháp bằng **Regex + Stack thủ công** chứ chưa dùng parser Mermaid chính thức (`mermaid.parse()`), nên vẫn có khả năng bỏ sót một số lỗi cú pháp hiếm.
2. **Phát hiện thực nghiệm về đối chiếu tên hàm & False Positive (PR #6):**
   - Khi bật đối chiếu đầy đủ với `code_map` nâng cấp và mã nguồn gốc `file.content` (sau PR #6), tỷ lệ nghi vấn bịa đặt giảm còn **0% (0/27)** — loại bỏ hoàn toàn tình trạng báo động giả (false positive 68.42% ở bản sơ khai với hàm con `useCallback` và method của `export const api`).
   - *Bài học từ Tuần 1:* Ở bản khảo sát sơ khai (trước PR #6), bộ đếm từng báo 68.42% định danh ngoài `code_map` do Tree-sitter đời đầu chưa tách hàm `useCallback` và method của object `api`. Từ phát hiện đó, nhóm đã nâng cấp parser (`src/parser/languages/typescript.ts`) và truyền mã nguồn gốc vào `verifyDocument` (`appearsInSourceCode` + `normalizeVerifiedExternalBackticks`) để loại bỏ báo nhầm.
3. **Kiến trúc AI Harness (`v2 -> v3`) & Hướng cải tiến Tuần 2:**
   - Đã khóa cấu trúc JSON đầu ra qua `AIDocumentOutputSchema` (`specs: [{ key, value }]`, `markdown`, `mermaid_diagram`, `source_node_ids`), kết hợp 3 công cụ (`doc_ma_nguon_ham`, `xem_ham_lien_quan`, `kiem_tra_cu_phap_so_do`) và vòng tự sửa tối đa 3 lần (`maxRetries = 3`).
   - *Các giới hạn cần xử lý tiếp ở Tuần 2:*
     - `verifyDocument` mới kiểm tra tĩnh các định danh bọc backtick; chưa tự kiểm tra được sai sót về logic nghiệp vụ (ví dụ mô tả ngược điều kiện boolean) hoặc hàm bịa không bọc backtick.
     - Đồng bộ ID nút trong `mermaid_diagram` trùng khớp với `node_id` trong `code_map` để hỗ trợ Nhóm 2.2 bấm vào sơ đồ nhảy tới đúng dòng code.
     - Bổ sung kiểm tra chặn Path Traversal trong `src/ai_harness/tools/readSource.ts` và cơ chế retry `429` cho nhánh `generateOpenAI` (OpenRouter).
