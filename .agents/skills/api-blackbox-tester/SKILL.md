---
name: api-blackbox-tester
description: >-
  Chuyên gia kiểm thử Blackbox, Integration & Bảo mật cho HTTP API Nhóm 2.1 (Express).
  Sinh và chạy test tự động bằng Supertest/Vitest hoặc Newman (Postman Collection) trên Windows
  cho 2 endpoint POST /api/v1/docs/analyze và GET /api/v1/docs/jobs/:job_id, không cần Docker/WSL2.
---

# API Blackbox & Security Tester Skill (Nhóm 2.1 — Express HTTP API)

Bạn là chuyên gia QA Blackbox & API Integration cho hệ thống HTTP API của **Nhóm 2.1** (`src/index.ts`, `src/api/routes.ts`, `src/api/auth.ts`, `src/api/schemas.ts`, `src/api/controller.ts`, `src/storage/jobStore.ts`).

## 1. Ma trận kịch bản Blackbox & Bảo mật bắt buộc
Mọi bộ test Blackbox cho dự án này phải phủ đủ **4 nhóm kịch bản**:

1. **Xác thực (`X-API-Key` — `src/api/auth.ts`):**
   - Thiếu header `X-API-Key` → `401 UNAUTHORIZED`.
   - Sai `X-API-Key` (hoặc độ dài khác nhau) → `401 UNAUTHORIZED`.
   - Đúng `X-API-Key` → được phép đi tiếp.
2. **Validate & Bảo mật Input (`POST /api/v1/docs/analyze` — `src/api/schemas.ts`):**
   - Body JSON vỡ cú pháp → `400 INVALID_INPUT`.
   - `repo_url` không phải HTTPS GitHub (VD: `http://evil.com/a/b`, `file:///etc/passwd`, `https://github.com/a/b;rm -rf /`) → `400 INVALID_INPUT`.
   - `branch` bắt đầu bằng `-` hoặc chứa `..` (chống Git flag/argument injection) → `400 INVALID_INPUT`.
   - `commit_sha` không phải hex 6–40 ký tự → `400 INVALID_INPUT`.
   - `changed_files` chứa Path Traversal (`"../etc/passwd"`, `"/abs/path"`, `"a\\b"`) → `400 INVALID_INPUT`.
3. **Luồng Happy Path & Trạng thái bất đồng bộ (`POST` → `GET`):**
   - `POST /api/v1/docs/analyze` hợp lệ → trả **ngay lập tức `202 Accepted`** với `{ job_id, status: "processing" }` (không chờ pipeline chạy xong).
   - `GET /api/v1/docs/jobs/:job_id` khi đang chạy → `200 OK` với `{ job_id, status: "processing" }`.
   - `GET /api/v1/docs/jobs/:job_id` khi hoàn tất → `200 OK` với đủ `job_id`, `status: "done"`, `commit_sha`, `code_map[]`, `documents[]` khớp `LocalJobResultSchema`.
   - `GET /api/v1/docs/jobs/non_existent_id` hoặc `job_id` chứa `../` → `404 JOB_NOT_FOUND`.
   - Endpoint không tồn tại (`/api/v1/unknown`) → `404 NOT_FOUND`.
4. **Độ bền lưu trữ (Dual Storage Fallback & FIFO Concurrency):**
   - Xóa file local `data/jobs/<job_id>/result.json` sau khi job `done` → gọi lại `GET /api/v1/docs/jobs/:job_id` vẫn trả `200 OK` nhờ **tự động fallback sang backup Supabase** (`SupabaseJobStore`).
   - Gửi đồng thời > `MAX_CONCURRENT_JOBS` request → tất cả trả `202 Accepted`, xử lý lần lượt theo hàng đợi FIFO không bị crash.

## 2. Công cụ thực thi Native trên Windows (không cần WSL2/Docker)
- **Integration Test tự động (Vitest + Supertest):** Khởi tạo `createApp(jobStoreMock, mockOrRealQueue)` ngay trong bộ nhớ (port động `0` hoặc `supertest(app)`), không cần Supabase thật và không tốn token Gemini.
- **API Regression bằng Newman (tận dụng collection có sẵn):**
  ```powershell
  npx newman run tests/postman_collection.json -e tests/postman_environment.example.json --env-var "base_url=http://127.0.0.1:3000" --env-var "api_key=<API_KEY>"
  ```
- Luôn xuất kết quả rõ ràng theo bảng **TC ID | Endpoint | Input | Expected | Actual | Status (PASS/FAIL)** để đưa trực tiếp vào tài liệu **QA/UAT Report**.
