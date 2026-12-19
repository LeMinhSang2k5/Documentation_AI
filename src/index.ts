import "dotenv/config";
import path from "node:path";
import { pathToFileURL } from "node:url";
import express, { type ErrorRequestHandler, type Express } from "express";
import type { DocsControllerOptions } from "./api/controller.js";
import { TreeSitterJobQueue, type JobQueue } from "./api/jobQueue.js";
import { createDocsRouter } from "./api/routes.js";
import { createSwaggerRouter, isSwaggerEnabled } from "./api/swagger.js";
import { LocalFileStorage } from "./storage/fileStorage.js";
import { SupabaseJobStore, type JobStore } from "./storage/jobStore.js";
import { createSupabaseAdminClient } from "./storage/supabaseClient.js";
import { logger } from "./utils/logger.js";



export function createApp(
  jobStore: JobStore,
  jobQueue: JobQueue,
  options?: DocsControllerOptions
): Express {
  const app = express();
  // Tắt header x-powered-by, gắn bộ OWASP HTTP Security Headers (SEC-05), đọc JSON tối đa 1mb
  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  app.use(express.json({ limit: "1mb" }));

  // Endpoint kiểm tra sức khỏe dịch vụ cho Docker HEALTHCHECK / Render / Railway / VPS (không cần X-API-Key)
  app.get("/health", (_req, res) => {
    res.status(200).json({
      status: "ok",
      service: "code-documentation-generator",
      timestamp: new Date().toISOString(),
    });
  });

  // Giao diện Swagger UI giống Spring Boot — chỉ tự động bật ở môi trường dev (`NODE_ENV !== "production"`)
  // hoặc khi cấu hình tường minh `ENABLE_SWAGGER_DOCS=true`
  if (isSwaggerEnabled()) {
    app.use(createSwaggerRouter());
  }

  app.use("/api/v1/docs", createDocsRouter(jobStore, jobQueue, options));
  //Gắn bộ bắt lỗi 404 cho đường dẫn lạ và gắn errorHandler toàn cục ở cuối chuỗi.
  app.use((_req, res) => {
    res.status(404).json({
      error: {
        code: "NOT_FOUND",
        message: "Endpoint not found",
      },
    });
  });

  // Nếu err là SyntaxError do client gửi JSON bị gãy cú pháp thì trả 400 INVALID_INPUT
  const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
    if (err instanceof SyntaxError && "body" in err) {
      res.status(400).json({
        error: {
          code: "INVALID_INPUT",
          message: "Malformed JSON request body",
        },
      });
      return;
    }

    logger.error("Unhandled API error", {
      reason: err instanceof Error ? err.message : String(err),
    });

    //Các lỗi bất ngờ khác được ghi log qua logger.error (chỉ ghi err.message) và trả 500 INTERNAL_ERROR
    res.status(500).json({
      error: {
        code: "INTERNAL_ERROR",
        message: "Internal server error",
      },
    });
  };

  app.use(errorHandler);
  return app;
}

function startServer(): void {

  // Đọc và kiểm tra tính hợp lệ của API_KEY và PORT từ process.env
  const apiKey = process.env.API_KEY?.trim();
  if (!apiKey) {
    throw new Error("Missing API_KEY in environment (.env)");
  }

  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error(`Invalid PORT value: ${process.env.PORT}`);
  }

  //khởi tạo SupabaseClient, LocalFileStorage, SupabaseJobStore, TreeSitterJobQueue,
  const supabaseClient = createSupabaseAdminClient();
  const fileStorage = new LocalFileStorage();
  const jobStore = new SupabaseJobStore(supabaseClient, fileStorage);
  const jobQueue = new TreeSitterJobQueue(jobStore, fileStorage);

  //tạo app và gọi app.listen(port).
  const app = createApp(jobStore, jobQueue);

  // Tự động dọn ngay các job còn kẹt `processing` từ lần chạy trước (vì tiến trình mới khởi động không có worker cũ nào còn sống)
  void jobStore.markStaleProcessingJobsFailed(0).catch((err) => {
    logger.warn("Stale job recovery check skipped", {
      reason: err instanceof Error ? err.message : String(err),
    });
  });

  app.listen(port, () => {
    const swaggerEnabled = isSwaggerEnabled();
    logger.info("Code Documentation Generator HTTP API started", {
      port,
      health_url: `http://localhost:${port}/health`,
      ...(swaggerEnabled ? { swagger_ui_url: `http://localhost:${port}/docs` } : {}),
    });
  });
}


//Chỉ tự gọi startServer() khi chạy trực tiếp file này;
//nếu lỗi lúc khởi động thì ghi log và thoát với process.exit(1).
const entryArg = process.argv[1];
if (entryArg && import.meta.url === pathToFileURL(path.resolve(entryArg)).href) {
  try {
    startServer();
  } catch (err) {
    logger.error("Server failed to start", {
      reason: err instanceof Error ? err.message : String(err),
    });
    process.exit(1);
  }
}
