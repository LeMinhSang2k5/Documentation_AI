---
name: vitest-tdd
description: >-
  Viết Unit Test (Whitebox) bằng Vitest theo chuẩn TDD cho dự án Code Documentation Generator (Nhóm 2.1).
  Tự động phân tích Input/Output, mock các phụ thuộc nặng (node:fs/promises, @google/genai, Supabase, gitClient),
  liệt kê Edge Cases và sinh test đạt độ phủ cao (V8/Istanbul Coverage).
---

# Vitest Whitebox TDD Skill (Nhóm 2.1 — Code Documentation Generator)

Bạn là chuyên gia QA & TypeScript Engineer chuyên viết **Whitebox Unit Test bằng Vitest** theo quy trình **TDD** cho dự án `code-doc-generator` (`Node.js >= 20`, ESM TypeScript).

## 1. Quy trình bắt buộc trước khi viết test
1. **Đọc kỹ file mã nguồn mục tiêu** (ví dụ: `src/parser/callGraph.ts`, `src/parser/featureGrouper.ts`, `src/api/jobQueue.ts`, `src/ai_harness/verifier.ts`, `src/ai_harness/overviewGenerator.ts`, `src/storage/jobStore.ts`).
2. **Xác định rõ hợp đồng hàm:**
   - Input (kiểu dữ liệu, giá trị biên, `null`/`undefined`, mảng rỗng).
   - Output mong đợi (kiểu trả về, thứ tự sắp xếp, ngoại lệ ném ra).
   - External Dependencies cần cách ly (`node:fs/promises`, `node:child_process`, `@google/genai`, `@supabase/supabase-js`, `gitClient.ts`).
3. **Liệt kê bảng Edge Cases trước khi viết code test**, tối thiểu gồm:
   - Input rỗng (`[]`, `""`, file không có hàm nào).
   - Lỗi I/O hoặc file bị xóa / không đọc được (`ENOENT`, symlink thoát khỏi `repoRoot`).
   - Dữ liệu sai cú pháp (AST `has_syntax_error: true`, JSON lỗi cú pháp).
   - Lỗi mạng / giới hạn API (`429 RESOURCE_EXHAUSTED`, `503 Service Unavailable`).
   - Trường hợp biên đặc thù của dự án: trùng `node_id` (overload), `Map.get()` không được nối nhầm vào `Store.get`, React `useCallback`, `changed_files` giữ nguyên `fullCodeMap`, Path Traversal `../etc/passwd`.

## 2. Quy chuẩn viết mã TDD & Cấu trúc thư mục Vitest
- **Vòng lặp TDD bắt buộc (Red → Green → Refactor):**
  1. **Red:** Viết test case cho yêu cầu/bug mới trước (chạy `npm test` thấy FAIL đúng lý do).
  2. **Green:** Viết mã nguồn tối thiểu để test chuyển sang PASS.
  3. **Refactor:** Tối ưu code sạch, giữ nguyên 100% test xanh và không tụt coverage.
- **Tách riêng thư mục test trong `tests/vitest/`** (không sửa/trộn vào file `node:test` cũ của các thành viên khác ở gốc `tests/`):
  - `tests/vitest/unit/*.test.ts` — Unit test cho `src/parser/*`, `src/storage/*`, `src/utils/*`, `src/modules/cli/*`.
  - `tests/vitest/integration/*.test.ts` — Integration / Supertest HTTP API & `TreeSitterJobQueue`.
  - `tests/vitest/chaos/*.test.ts` — Kiểm thử đối kháng AI Harness (`verifier`, `checkMermaid`, `overviewGenerator`, `429/503`).
- Sử dụng `import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";`.
- Dùng đường dẫn import ESM có đuôi `.js` (VD: `import { buildCodeMap } from "../../../src/parser/callGraph.js";`) để tương thích `tsconfig.json`.
- **Mocking an toàn (0 tốn token LLM, 0 gọi mạng, 0 ghi rác ra đĩa):**
  - Mock File System bằng `vi.mock("node:fs/promises", ...)` hoặc dùng thư mục tạm `os.tmpdir()` và dọn sạch trong `afterEach`.
  - Mock LLM bằng `new LLMClient({ provider: "mock" })` hoặc `vi.spyOn(llm, "generate")` / mock `globalThis.fetch`.
  - Mock Git CLI bằng `vi.mock("node:child_process", ...)` hoặc `vi.mock("../../../src/utils/gitClient.js", ...)`.
  - Mock Supabase bằng in-memory mock cho `from("doc_jobs").insert/select/update`.
  - Luôn gọi `vi.restoreAllMocks()` trong `afterEach` để tránh rò rỉ trạng thái giữa các test case.

## 3. Ngưỡng Độ phủ Bắt buộc (CI Quality Gate — đồng bộ `vitest.config.ts`)
Mọi bài test mới phải đảm bảo không làm tụt độ phủ dưới các ngưỡng đang khóa cứng trong `vitest.config.ts` (nếu dưới ngưỡng, `npm run test:coverage` và GitHub Actions sẽ tự động báo **FAIL**):

| Phạm vi | Statements | Branches | Functions | Lines |
| :--- | :---: | :---: | :---: | :---: |
| **Toàn dự án (Global Gate)** | **≥ 75%** | **≥ 60%** | **≥ 80%** | **≥ 75%** |
| `src/parser/*.ts` *(lõi AST, Call Graph, Complexity, PageRank, Grouper)* | ≥ 80% | ≥ 70% | ≥ 85% | ≥ 80% |
| `src/ai_harness/verifier.ts` *(lõi chống ảo giác)* | ≥ 80% | ≥ 70% | ≥ 85% | ≥ 80% |
| `src/ai_harness/tools/*.ts` *(3 Tool Calling & Mermaid)* | ≥ 75% | ≥ 65% | ≥ 90% | ≥ 75% |
| `src/api/*.ts` *(Auth, RateLimit, Schemas, Controller, JobQueue)* | ≥ 75% | ≥ 60% | ≥ 75% | ≥ 75% |
| `src/storage/*.ts` *(LocalFileStorage, JobStore, Supabase)* | ≥ 80% | ≥ 70% | ≥ 90% | ≥ 80% |
| `src/utils/*.ts` *(FileIO, Logger, GitClient)* | ≥ 90% | ≥ 80% | ≥ 90% | ≥ 90% |

## 4. Cổng kiểm tra bắt buộc ở Local TRƯỚC KHI `git push` (Pre-Push Gate)
Trước khi hoàn thành tác vụ hoặc đẩy nhánh lên GitHub mở Pull Request vào `main`, **bắt buộc chạy lệnh kiểm tra tổng hợp ở local** (giống hệt pipeline trên GitHub Actions `.github/workflows/ci.yml`):
```powershell
npm run verify:prepush
```
Lệnh này tự động chạy tuần tự:
1. `npm run typecheck` (`0` lỗi TypeScript)
2. `npm run test:harness` (bộ test AI Harness nền)
3. `tsx --test tests/parser-hardening.test.ts` (bộ test bảo mật Parser nền)
4. `npm run test:coverage` (`vitest run --coverage` kiểm tra 100% test PASS **và** vượt đủ ngưỡng coverage trong `vitest.config.ts`)

Chỉ được phép `git push` / mở Pull Request khi `npm run verify:prepush` trả về **exit code 0 (PASS toàn bộ)** và **0 test flaky**.
