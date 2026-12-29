import { Router, type RequestHandler } from "express";

/**
 * Quyết định bật/tắt Swagger UI:
 * - Đặt `ENABLE_SWAGGER_DOCS=true` -> luôn bật (kể cả khi cần mở tạm trên staging).
 * - Đặt `ENABLE_SWAGGER_DOCS=false` -> luôn tắt.
 * - Mặc định (để trống): TỰ ĐỘNG BẬT ở môi trường dev (`NODE_ENV !== "production"`),
 *   và TỰ ĐỘNG TẮT ở môi trường production (`NODE_ENV=production`) để không lộ tài liệu API công khai.
 */
export function isSwaggerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const override = env.ENABLE_SWAGGER_DOCS?.trim().toLowerCase();
  if (override === "true" || override === "1" || override === "yes") {
    return true;
  }
  if (override === "false" || override === "0" || override === "no") {
    return false;
  }
  return (env.NODE_ENV ?? "").trim().toLowerCase() !== "production";
}

/**
 * Đặc tả OpenAPI 3.0.3 chuẩn cho toàn bộ HTTP API của Nhóm 2.1 (Code Documentation Generator).
 * Giao diện Swagger UI (`/docs`) đọc trực tiếp JSON này để hiển thị & cho phép bấm "Try it out" giống Spring Boot.
 */
export function buildOpenApiSpec(serverUrl: string = "/"): Record<string, unknown> {
  return {
    openapi: "3.0.3",
    info: {
      title: "Code Documentation Generator API — Nhóm 2.1",
      version: "1.0.0",
      description: [
        "HTTP API bất đồng bộ phân tích mã nguồn đa ngôn ngữ (Tree-sitter WASM + Call Graph + Deterministic Graph-RAG + AI Harness).",
        "",
        "**Hướng dẫn dùng nhanh (giống Swagger UI của Spring Boot):**",
        "1. Bấm nút **Authorize** ở góc trên bên phải và nhập `API_KEY` trong file `.env`.",
        "2. Chọn `POST /api/v1/docs/analyze` → **Try it out** → gửi yêu cầu và copy `job_id` trả về (`202 Accepted`).",
        "3. Chọn `GET /api/v1/docs/jobs/{job_id}` → dán `job_id` để theo dõi trạng thái (`processing` → `done` / `failed`).",
      ].join("\n"),
    },
    servers: [
      {
        url: serverUrl,
        description: "Current Server",
      },
    ],
    tags: [
      { name: "System", description: "Kiểm tra sức khỏe dịch vụ (Health Check cho Docker / Hosting)" },
      { name: "Documentation Analysis", description: "Hợp đồng HTTP API Nhóm 2.1 ↔ Nhóm 2.2" },
    ],
    components: {
      securitySchemes: {
        ApiKeyAuth: {
          type: "apiKey",
          in: "header",
          name: "X-API-Key",
          description: "Khóa bí mật khớp với biến môi trường `API_KEY` trên server.",
        },
      },
      schemas: {
        AnalyzeRequest: {
          type: "object",
          required: ["repo_url"],
          properties: {
            repo_url: {
              type: "string",
              format: "uri",
              description: "URL HTTPS công khai của repository trên GitHub.",
              example: "https://github.com/LeMinhSang2k5/TodoAppCloud",
            },
            branch: {
              type: "string",
              default: "main",
              description:
                "Tên nhánh Git cần phân tích (mặc định `main`). Chính sách Strict: nhánh không tồn tại trên GitHub sẽ đánh dấu job `failed` với mã `BRANCH_NOT_FOUND`.",
              example: "master",
            },
            commit_sha: {
              type: "string",
              nullable: true,
              pattern: "^[0-9a-fA-F]{6,64}$",
              description:
                "Mã commit SHA (6–64 ký tự hex; khuyên dùng SHA đầy đủ cho commit lịch sử: 40 ký tự với repo SHA-1, 64 với repo SHA-256). Bỏ trống hoặc `null` để tự lấy commit HEAD mới nhất của nhánh. Chính sách Strict: commit không tồn tại/không fetch được sẽ đánh dấu job `failed` với mã `COMMIT_NOT_FOUND`.",
              example: null,
            },
            changed_files: {
              type: "array",
              items: { type: "string" },
              default: [],
              description:
                "Danh sách đường dẫn tương đối (POSIX `/`) để cập nhật cục bộ. Để `[]` để phân tích toàn bộ repo. Các file đã xóa/phi-code được lọc an toàn và ghi nhận vào `metadata.skipped_changed_files`.",
              example: [],
            },
            granularity: {
              type: "string",
              enum: ["module", "node"],
              description:
                "Độ mịn tài liệu cho từng request: `module` (ưu tiên tốc độ, gom theo Feature) hoặc `node` (1 hàm = 1 DocItem, tối ưu RAG). Bỏ trống sẽ lấy theo `DOC_GRANULARITY` trên server.",
              example: "module",
            },
            force_refresh: {
              type: "boolean",
              default: false,
              description:
                "Khi đặt `true` (và server bật `ALLOW_CLIENT_FORCE_REFRESH=true`), bỏ qua cache commit `done` và Auto-Incremental AST Hash để sinh lại toàn bộ tài liệu từ đầu (mặc định server bỏ qua cờ này từ client lạ để bảo vệ quota LLM).",
              example: false,
            },
          },
        },
        AnalyzeAcceptedResponse: {
          type: "object",
          properties: {
            job_id: { type: "string", example: "doc_job_1797162626345_55189a" },
            status: { type: "string", enum: ["processing", "done"], example: "processing" },
            deduplicated: {
              type: "boolean",
              description: "Xuất hiện với giá trị `true` khi tái sử dụng job đang chạy hoặc cache của commit đã `done`.",
              example: false,
            },
          },
        },
        CodeMapNode: {
          type: "object",
          properties: {
            node_id: { type: "string", example: "fn_src_api_controller_analyze_repo" },
            name: { type: "string", example: "analyzeRepo" },
            type: { type: "string", enum: ["function", "method", "route"] },
            file_path: { type: "string", example: "src/api/controller.ts" },
            start_line: { type: "integer", example: 52 },
            end_line: { type: "integer", example: 165 },
            calls: { type: "array", items: { type: "string" } },
          },
        },
        DocSpecItem: {
          type: "object",
          properties: {
            key: { type: "string", example: "Mục đích & Vai trò" },
            value: { type: "string", example: "Tiếp nhận yêu cầu phân tích repository và kiểm tra cache commit." },
          },
        },
        DocItem: {
          type: "object",
          properties: {
            doc_id: { type: "string", example: "doc_overview" },
            title: { type: "string", example: "Kiến trúc tổng quan hệ thống" },
            path: { type: "string", example: "overview.md" },
            specs: { type: "array", items: { $ref: "#/components/schemas/DocSpecItem" } },
            markdown: { type: "string" },
            mermaid_diagram: { type: "string", nullable: true },
            source_node_ids: { type: "array", items: { type: "string" } },
          },
        },
        JobProgress: {
          type: "object",
          description:
            "Tiến độ thực tế đọc trực tiếp từ RAM (0 query DB) khi job đang ở trạng thái `processing`.",
          properties: {
            percent: { type: "integer", minimum: 0, maximum: 99, example: 62 },
            stage: {
              type: "string",
              enum: [
                "queued",
                "cloning",
                "parsing",
                "generating_docs",
                "generating_overview",
                "saving",
              ],
              example: "generating_docs",
            },
            message: {
              type: "string",
              example: "Đang sinh tài liệu AI (12/20 lô)",
            },
            completed_steps: { type: "integer", minimum: 0, example: 12 },
            total_steps: { type: "integer", minimum: 0, example: 20 },
            elapsed_seconds: { type: "integer", minimum: 0, example: 84 },
          },
        },
        JobStatusResponse: {
          type: "object",
          properties: {
            job_id: { type: "string", example: "doc_job_1797162626345_55189a" },
            status: { type: "string", enum: ["processing", "done", "failed"] },
            progress: {
              $ref: "#/components/schemas/JobProgress",
              description: "Chỉ xuất hiện khi `status === 'processing'` và job đang chạy trên server.",
            },
            commit_sha: { type: "string", nullable: true },
            code_map: { type: "array", items: { $ref: "#/components/schemas/CodeMapNode" } },
            documents: { type: "array", items: { $ref: "#/components/schemas/DocItem" } },
            error: {
              type: "object",
              nullable: true,
              description:
                "Chi tiết lỗi khi `status === 'failed'` (các mã chuẩn: `BRANCH_NOT_FOUND`, `COMMIT_NOT_FOUND`, `LLM_API_KEY_NOT_CONFIGURED`, `JOB_EXECUTION_TIMEOUT`, `JOB_PROCESSING_FAILED`).",
              properties: {
                code: { type: "string" },
                message: { type: "string" },
              },
            },
          },
        },
        ErrorResponse: {
          type: "object",
          properties: {
            error: {
              type: "object",
              properties: {
                code: { type: "string", example: "INVALID_INPUT" },
                message: { type: "string", example: "repo_url is required" },
              },
            },
          },
        },
        HealthResponse: {
          type: "object",
          properties: {
            status: { type: "string", example: "ok" },
            service: { type: "string", example: "code-documentation-generator" },
            timestamp: { type: "string", format: "date-time" },
          },
        },
      },
    },
    paths: {
      "/health": {
        get: {
          tags: ["System"],
          summary: "Health Check (không cần X-API-Key)",
          description: "Endpoint kiểm tra tình trạng sống của container/server cho Docker HEALTHCHECK, Render, Railway, VPS.",
          responses: {
            "200": {
              description: "Server đang hoạt động bình thường",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/HealthResponse" },
                },
              },
            },
          },
        },
      },
      "/api/v1/docs/analyze": {
        post: {
          tags: ["Documentation Analysis"],
          summary: "Khởi tạo job phân tích mã nguồn bất đồng bộ",
          description:
            "Trả về `202 Accepted` ngay lập tức cùng `job_id`. Hỗ trợ Idempotency & Smart Commit Cache (`git ls-remote`) và chọn độ mịn `module` | `node` theo từng request.",
          security: [{ ApiKeyAuth: [] }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/AnalyzeRequest" },
                examples: {
                  fullModule: {
                    summary: "Phân tích toàn repo (chế độ module — nhanh)",
                    value: {
                      repo_url: "https://github.com/LeMinhSang2k5/TodoAppCloud",
                      branch: "master",
                      commit_sha: null,
                      changed_files: [],
                      granularity: "module",
                    },
                  },
                  fullNode: {
                    summary: "Phân tích chi tiết từng hàm (chế độ node — tối ưu RAG)",
                    value: {
                      repo_url: "https://github.com/LeMinhSang2k5/TodoAppCloud",
                      branch: "master",
                      commit_sha: null,
                      changed_files: [],
                      granularity: "node",
                    },
                  },
                  incremental: {
                    summary: "Cập nhật cục bộ theo changed_files",
                    value: {
                      repo_url: "https://github.com/LeMinhSang2k5/TodoAppCloud",
                      branch: "master",
                      commit_sha: null,
                      changed_files: ["server/routes/auth.js"],
                      granularity: "node",
                    },
                  },
                },
              },
            },
          },
          responses: {
            "202": {
              description: "Đã tiếp nhận job chạy nền hoặc tái sử dụng kết quả cache (`deduplicated: true`)",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/AnalyzeAcceptedResponse" },
                },
              },
            },
            "400": {
              description: "Dữ liệu đầu vào không hợp lệ (SSRF, Git flag injection, Path Traversal, sai granularity...)",
              content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
            },
            "401": {
              description: "Thiếu hoặc sai header `X-API-Key`",
              content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
            },
            "403": {
              description: "Bị chặn ghi đè `granularity` khi server đặt `ALLOW_CLIENT_GRANULARITY=false`",
              content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
            },
            "429": {
              description: "Vượt giới hạn tốc độ (Rate Limit) kèm header `Retry-After`",
              content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
            },
            "503": {
              description: "Hàng đợi chờ đạt trần `MAX_PENDING_JOBS` kèm header `Retry-After`",
              content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
            },
          },
        },
      },
      "/api/v1/docs/jobs/{job_id}": {
        get: {
          tags: ["Documentation Analysis"],
          summary: "Tra cứu trạng thái & nhận kết quả phân tích theo job_id",
          description:
            "Polling endpoint: trả `processing` kèm `progress` (đọc trực tiếp từ RAM, 0 query DB) khi đang chạy, trả đủ `code_map` + `documents` khi `done` (có Dual Storage fallback từ Supabase nếu mất file local), hoặc `error` khi `failed`.",
          security: [{ ApiKeyAuth: [] }],
          parameters: [
            {
              name: "job_id",
              in: "path",
              required: true,
              schema: { type: "string" },
              description: "Mã job trả về từ `POST /api/v1/docs/analyze`.",
              example: "doc_job_1797162626345_55189a",
            },
          ],
          responses: {
            "200": {
              description: "Trạng thái và/hoặc kết quả JSON của job",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/JobStatusResponse" },
                },
              },
            },
            "401": {
              description: "Thiếu hoặc sai header `X-API-Key`",
              content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
            },
            "404": {
              description: "Không tìm thấy `job_id`",
              content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
            },
            "429": {
              description: "Vượt giới hạn tốc độ (Rate Limit)",
              content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
            },
          },
        },
      },
    },
  };
}

/**
 * Tạo trang HTML tải Swagger UI v5 (giao diện tương tự springdoc-openapi trên Java Spring Boot).
 */
export function renderSwaggerUiHtml(specUrl: string = "/openapi.json"): string {
  const safeSpecUrl = JSON.stringify(specUrl);
  return `<!doctype html>
<html lang="vi">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Swagger UI — Code Documentation Generator API (Nhóm 2.1)</title>
    <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui.css" />
    <style>
      html { box-sizing: border-box; overflow-y: scroll; }
      *, *:before, *:after { box-sizing: inherit; }
      body { margin: 0; background: #fafafa; }
      .swagger-ui .topbar { background-color: #1b2a4a; }
    </style>
  </head>
  <body>
    <div id="swagger-ui"></div>
    <noscript>Vui lòng bật JavaScript để hiển thị giao diện Swagger UI.</noscript>
    <script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
    <script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5/swagger-ui-standalone-preset.js"></script>
    <script>
      window.addEventListener("load", function () {
        if (!window.SwaggerUIBundle) {
          document.getElementById("swagger-ui").innerHTML =
            '<p style="padding:24px;font-family:sans-serif;">Không tải được Swagger UI từ CDN. Bạn vẫn có thể xem đặc tả JSON tại <a href="/openapi.json">/openapi.json</a>.</p>';
          return;
        }
        window.ui = window.SwaggerUIBundle({
          url: ${safeSpecUrl},
          dom_id: "#swagger-ui",
          deepLinking: true,
          persistAuthorization: true,
          presets: [
            window.SwaggerUIBundle.presets.apis,
            window.SwaggerUIStandalonePreset,
          ],
          layout: "StandaloneLayout",
        });
      });
    </script>
  </body>
</html>`;
}

/**
 * Express Router cho Swagger UI (chỉ mount ở môi trường dev hoặc khi `ENABLE_SWAGGER_DOCS=true`).
 * - `GET /openapi.json`: trả đặc tả OpenAPI 3.0.3 JSON
 * - `GET /docs`: giao diện web Swagger UI tương tác
 * - `GET /swagger-ui` / `GET /swagger-ui/index.html`: tự redirect về `/docs` (quen thuộc với dev Spring Boot)
 */
export function createSwaggerRouter(): Router {
  const router = Router();
  const spec = buildOpenApiSpec("/");
  const html = renderSwaggerUiHtml("/openapi.json");

  const serveSpec: RequestHandler = (_req, res) => {
    res.status(200).json(spec);
  };

  const serveUi: RequestHandler = (_req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.status(200).send(html);
  };

  const redirectToDocs: RequestHandler = (_req, res) => {
    res.redirect(302, "/docs");
  };

  router.get("/openapi.json", serveSpec);
  router.get("/docs", serveUi);
  router.get("/swagger-ui", redirectToDocs);
  router.get("/swagger-ui/index.html", redirectToDocs);

  return router;
}
