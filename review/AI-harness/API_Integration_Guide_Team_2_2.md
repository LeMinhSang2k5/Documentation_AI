# Hướng Dẫn Tích Hợp HTTP API — Code Documentation Generator (Nhóm 2.1 → Nhóm 2.2)

Tài liệu này mô tả đầy đủ cách kết nối, xác thực, gửi yêu cầu phân tích mã nguồn, theo dõi tiến độ theo thời gian thực và xử lý lỗi khi tích hợp với dịch vụ sinh tài liệu của **Nhóm 2.1**.

---

## 1. Thông tin kết nối

| Hạng mục | Giá trị |
| :--- | :--- |
| **Base URL (HTTPS)** | `https://codedoc-21.southeastasia.cloudapp.azure.com` |
| **Giao thức** | HTTPS (`443`, hỗ trợ HTTP/2, HTTP/3, nén `gzip`/`zstd`) |
| **Xác thực** | Header `X-API-Key: <API_KEY>` (bắt buộc cho mọi endpoint `/api/v1/docs/*`) |
| **Định dạng dữ liệu** | `application/json` (UTF-8) |
| **Health Check** | `GET /health` *(công khai, không cần `X-API-Key`)* |

> **Lưu ý bảo mật quan trọng:**
> - Chỉ gọi API Nhóm 2.1 từ **Backend của Nhóm 2.2** — **tuyệt đối không** nhúng `X-API-Key` vào Frontend / trình duyệt người dùng.
> - Khi job đạt trạng thái `done`, Nhóm 2.2 chỉ cần gọi `GET` **đúng 1 lần** để lấy dữ liệu rồi lưu vào DB / Vector DB phía Nhóm 2.2.

---

## 2. Luồng tích hợp tổng quan (2 bước bất đồng bộ)

```text
Backend Nhóm 2.2                                  Server Nhóm 2.1
      │                                                  │
      ├── 1. POST /api/v1/docs/analyze ─────────────────▶│ (Trả 202 Accepted + job_id ngay lập tức)
      │◀─ { job_id, status: "processing" } ──────────────┤
      │                                                  │
      ├── 2. GET /api/v1/docs/jobs/{job_id} (mỗi 3–5s) ─▶│ (Đọc progress từ RAM, < 5ms)
      │◀─ { status: "processing", progress: { ... } } ───┤
      │                                                  │
      ├── 3. GET /api/v1/docs/jobs/{job_id} ────────────▶│
      │◀─ { status: "done", commit_sha, code_map, docs } ┤
```

---

## 3. Chi tiết các Endpoint

### 3.1. Kiểm tra trạng thái sống của server
**`GET /health`** *(không cần `X-API-Key`)*

- **`200 OK`:** Server hoạt động bình thường.
  ```json
  {
    "status": "ok",
    "service": "code-documentation-generator",
    "timestamp": "2026-12-20T09:13:49.306Z"
  }
  ```
- **`503 Service Unavailable`:** Server đang khởi động lại (Graceful Shutdown, `status: "shutting_down"`).

---

### 3.2. Khởi tạo job phân tích mã nguồn
**`POST /api/v1/docs/analyze`**

#### Headers
```http
Content-Type: application/json
X-API-Key: <API_KEY>
```

#### Request Body
```json
{
  "repo_url": "https://github.com/owner/repo",
  "branch": "main",
  "commit_sha": null,
  "changed_files": [],
  "granularity": "node"
}
```

| Trường | Kiểu | Bắt buộc | Mặc định | Mô tả |
| :--- | :--- | :---: | :---: | :--- |
| `repo_url` | `string` | Có | — | URL repository GitHub công khai dạng `https://github.com/<owner>/<repo>` (có hoặc không có `.git`). |
| `branch` | `string` | Không | `"main"` | Tên nhánh cần phân tích (nếu nhánh không tồn tại trên remote sẽ fallback về nhánh mặc định của repo). |
| `commit_sha` | `string \| null` | Không | `null` | Mã commit hex (`6–40` ký tự). Để `null` để tự lấy commit `HEAD` mới nhất của nhánh (có Smart Commit Cache). |
| `changed_files` | `string[]` | Không | `[]` | Danh sách đường dẫn tương đối bằng `/` (VD: `["src/auth.ts"]`, không chứa `..` hay `/` ở đầu).<br>• **Để `[]` (khuyến nghị):** phân tích toàn repo; nếu có commit mới so với job `done` trước, hệ thống **tự động diff & tái sử dụng tài liệu cũ**, trả về trọn bộ `documents[]` đầy đủ.<br>• **Truyền danh sách file:** chỉ sinh tài liệu cho đúng các file đó (+ `overview.md`) để Nhóm 2.2 tự upsert cục bộ. |
| `granularity` | `"node" \| "module"` | Không | Theo server (`node`) | • **`"node"` (khuyến nghị cho RAG):** 1 hàm/phương thức = 1 `DocItem` độc lập + 1 `overview.md`.<br>• **`"module"`:** gộp theo chức năng/module (tốc độ nhanh hơn, ít tài liệu hơn). |

#### Response (`202 Accepted`)
```json
{
  "job_id": "doc_job_1797756881045_bb4904",
  "status": "processing"
}
```
> Nếu trùng một job đang chạy (`processing`) hoặc trùng commit đã có kết quả (`done`), response sẽ trả về `job_id` sẵn có kèm `"deduplicated": true` để tiết kiệm thời gian & token.

---

### 3.3. Theo dõi tiến độ & nhận kết quả phân tích
**`GET /api/v1/docs/jobs/{job_id}`**

#### Headers
```http
X-API-Key: <API_KEY>
```

> Khuyến nghị poll định kỳ **3–5 giây/lần** cho tới khi `status` chuyển sang `"done"` hoặc `"failed"`.

#### Trường hợp 1 — Đang xử lý (`200 OK`, `status: "processing"`)
```json
{
  "job_id": "doc_job_1797756881045_bb4904",
  "status": "processing",
  "progress": {
    "percent": 61,
    "stage": "generating_docs",
    "message": "Đang sinh tài liệu AI (12/20 lô)",
    "completed_steps": 12,
    "total_steps": 20,
    "elapsed_seconds": 84
  }
}
```

Các giai đoạn của `progress.stage`:
- `queued` (`2%`): Đang chờ trong hàng đợi
- `cloning` (`8%`): Đang tải mã nguồn từ GitHub
- `parsing` (`18%`): Đang phân tích AST & đồ thị gọi hàm (Tree-sitter)
- `generating_docs` (`25% → 85%`): Đang sinh tài liệu theo từng lô/module
- `generating_overview` (`88%`): Đang tổng hợp tài liệu kiến trúc tổng quan (`overview.md`)
- `saving` (`96%`): Đang lưu kết quả

*(Lưu ý: trường `progress` là tùy chọn — trong trường hợp hiếm server vừa khởi động lại, response `processing` có thể không có `progress`.)*

#### Trường hợp 2 — Hoàn tất (`200 OK`, `status: "done"`)
```json
{
  "job_id": "doc_job_1797756881045_bb4904",
  "status": "done",
  "commit_sha": "a1b2c3d4e5f67890...",
  "code_map": [
    {
      "node_id": "fn_src_auth_ts_login_user",
      "name": "loginUser",
      "file_path": "src/auth.ts",
      "start_line": 10,
      "end_line": 42,
      "calls": ["fn_src_db_ts_find_user"]
    }
  ],
  "documents": [
    {
      "doc_id": "doc_overview",
      "title": "Kiến trúc tổng quan hệ thống",
      "path": "overview.md",
      "specs": [
        { "key": "Tổng quan hệ thống", "value": "..." }
      ],
      "markdown": "## Tổng quan\n...",
      "mermaid_diagram": "flowchart LR\n  A[\"Auth\"] --> B[\"DB\"]",
      "source_node_ids": ["fn_src_auth_ts_login_user"]
    }
  ]
}
```

- **Ghi chú về `documents[]`:**
  - `mermaid_diagram` có thể là `string` (mã Mermaid thuần, **không** có khung ` ```mermaid `) hoặc `null` (với hàm ngắn/đơn giản).
  - Nên **sanitize HTML** khi render `markdown` và `specs[].value` trên Frontend (VD: dùng DOMPurify) và đặt `mermaid.initialize({ securityLevel: "strict" })`.
  - Response `done` hỗ trợ chuẩn HTTP `ETag` / `If-None-Match` → trả `304 Not Modified` (`0 byte`) nếu client tái kiểm tra cùng `job_id`.

#### Trường hợp 3 — Thất bại (`200 OK`, `status: "failed"`)
```json
{
  "job_id": "doc_job_1797756881045_bb4904",
  "status": "failed",
  "error": {
    "code": "JOB_PROCESSING_FAILED",
    "message": "Mô tả lỗi..."
  }
}
```

---

## 4. Bảng mã lỗi HTTP & Rate Limit

| HTTP Status | Error Code | Nguyên nhân | Cách xử lý phía Nhóm 2.2 |
| :---: | :--- | :--- | :--- |
| **`400`** | `INVALID_INPUT` | JSON sai cú pháp, `repo_url` không phải GitHub HTTPS, `changed_files` chứa `..`, hoặc `commit_sha` sai định dạng | Kiểm tra và chuẩn hóa input trước khi gửi |
| **`401`** | `UNAUTHORIZED` | Thiếu hoặc sai header `X-API-Key` | Kiểm tra biến môi trường API key |
| **`403`** | `GRANULARITY_OVERRIDE_DISABLED` | Server khóa cứng `granularity` | Bỏ trường `granularity` khỏi request |
| **`404`** | `JOB_NOT_FOUND` / `NOT_FOUND` | Không tìm thấy `job_id` hoặc sai đường dẫn | Kiểm tra lại `job_id` / URL |
| **`429`** | `RATE_LIMITED` | Vượt tần suất cho phép (`POST /analyze`: ~10–15 req/phút; `GET`: 120 req/phút) | Đọc header `Retry-After` (giây) rồi thử lại |
| **`503`** | `QUEUE_OVERLOADED` / `SERVER_SHUTTING_DOWN` | Hàng đợi đang đầy hoặc server đang restart cập nhật | Đợi theo header `Retry-After` (~30s) rồi gửi lại |
| **`500`** | `INTERNAL_ERROR` | Lỗi nội bộ phía server | Ghi log và báo Nhóm 2.1 kiểm tra |

---

## 5. Ví dụ mã nguồn tích hợp nhanh

### 5.1. cURL
```bash
# 1. Tạo job phân tích
curl -X POST "https://codedoc-21.southeastasia.cloudapp.azure.com/api/v1/docs/analyze" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <API_KEY>" \
  -d '{
    "repo_url": "https://github.com/owner/repo",
    "branch": "main",
    "commit_sha": null,
    "changed_files": [],
    "granularity": "node"
  }'

# 2. Poll tiến độ & lấy kết quả
curl -X GET "https://codedoc-21.southeastasia.cloudapp.azure.com/api/v1/docs/jobs/<JOB_ID>" \
  -H "X-API-Key: <API_KEY>"
```

### 5.2. TypeScript / Node.js (`fetch`)
```ts
const BASE_URL = "https://codedoc-21.southeastasia.cloudapp.azure.com";
const API_KEY = process.env.DOC_AI_API_KEY!;

async function analyzeAndWait(repoUrl: string, branch = "main") {
  const createRes = await fetch(`${BASE_URL}/api/v1/docs/analyze`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-API-Key": API_KEY,
    },
    body: JSON.stringify({
      repo_url: repoUrl,
      branch,
      commit_sha: null,
      changed_files: [],
      granularity: "node",
    }),
  });

  if (!createRes.ok) {
    throw new Error(`Analyze failed: HTTP ${createRes.status}`);
  }

  const { job_id } = (await createRes.json()) as { job_id: string };

  while (true) {
    const statusRes = await fetch(`${BASE_URL}/api/v1/docs/jobs/${job_id}`, {
      headers: { "X-API-Key": API_KEY },
    });
    const data = await statusRes.json();

    if (data.status === "processing") {
      console.log(
        `[${data.progress?.percent ?? 0}%] ${data.progress?.message ?? "Processing..."} (${data.progress?.elapsed_seconds ?? 0}s)`
      );
      await new Promise((r) => setTimeout(r, 4000));
      continue;
    }

    if (data.status === "failed") {
      throw new Error(data.error?.message ?? "Job failed");
    }

    return data; // { job_id, status: "done", commit_sha, code_map, documents }
  }
}
```
