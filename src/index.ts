import "dotenv/config";
import path from "node:path";
import { pathToFileURL } from "node:url";
import express, { type ErrorRequestHandler, type Express } from "express";
import { LLMClient } from "./ai_harness/index.js";
import { createResponseCompressionMiddleware } from "./api/compression.js";
import type { DocsControllerOptions } from "./api/controller.js";
import {
  isAllowMockFallbackEnabled,
  TreeSitterJobQueue,
  type JobQueue,
} from "./api/jobQueue.js";
import {
  createPortalCorsMiddleware,
  createPortalRouter,
  type PortalJwtVerifier,
} from "./api/portalRoutes.js";
import { createDocsRouter } from "./api/routes.js";
import { createSwaggerRouter, isSwaggerEnabled } from "./api/swagger.js";
import { SupabaseApiKeyStore } from "./storage/apiKeyStore.js";
import { LocalFileStorage } from "./storage/fileStorage.js";
import { SupabaseJobStore, type JobStore } from "./storage/jobStore.js";
import { createSupabaseAdminClient } from "./storage/supabaseClient.js";
import { closeJobEventStreams } from "./utils/jobEventBus.js";
import { logger } from "./utils/logger.js";

export interface AppOptions extends DocsControllerOptions {
  /** Hàm xác thực Bearer JWT từ Supabase Auth cho nhánh `/api/v1/portal/*`. */
  verifyPortalJwt?: PortalJwtVerifier;
}

export function createApp(
  jobStore: JobStore,
  jobQueue: JobQueue,
  options?: AppOptions
): Express {
  const app = express();
  // Tắt header x-powered-by, gắn bộ OWASP HTTP Security Headers (SEC-05), CORS Whitelist cho Web Portal, gzip & JSON tối đa 1mb
  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  app.use(createPortalCorsMiddleware());
  app.use(createResponseCompressionMiddleware());
  app.use(express.json({ limit: "1mb" }));

  // Endpoint kiểm tra sức khỏe dịch vụ cho Docker HEALTHCHECK / Render / Railway / VPS (không cần X-API-Key)
  app.get("/health", (_req, res) => {
    if (jobQueue.isShuttingDown?.()) {
      res.status(503).json({
        status: "shutting_down",
        service: "code-documentation-generator",
        timestamp: new Date().toISOString(),
      });
      return;
    }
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

  // Nhánh Developer Web Portal (xác thực bằng Supabase Auth JWT + RBAC)
  if (options?.apiKeyStore && options?.verifyPortalJwt) {
    app.use(
      "/api/v1/portal",
      createPortalRouter({
        apiKeyStore: options.apiKeyStore,
        jobStore,
        jobQueue,
        verifyJwt: options.verifyPortalJwt,
        docsOptions: options,
      })
    );
  }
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

export interface CloseableHttpServer {
  close(callback: (err?: Error) => void): unknown;
  closeIdleConnections?(): void;
  closeAllConnections?(): void;
}

export interface SignalTarget {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface GracefulShutdownOptions {
  server: CloseableHttpServer;
  jobQueue: JobQueue;
  timeoutMs?: number;
  signals?: NodeJS.Signals[];
  processRef?: SignalTarget;
  onExit?: (exitCode: number) => void;
}

export interface GracefulShutdownHandle {
  shutdown: (signal?: string) => Promise<void>;
  dispose: () => void;
}

/**
 * Đăng ký bộ xử lý Graceful Shutdown cho SIGTERM / SIGINT (idempotent):
 * 1. Gọi `jobQueue.shutdown()` ngay lập tức để khóa nhận job mới, hủy job chờ và chờ job đang chạy.
 * 2. Đóng HTTP server (`server.close` + `closeIdleConnections`); nếu socket treo quá `timeoutMs` gọi `closeAllConnections`.
 * 3. Gọi `onExit(0)` khi đóng sạch hoặc `onExit(1)` nếu có ngoại lệ.
 */
export function registerGracefulShutdown(
  options: GracefulShutdownOptions
): GracefulShutdownHandle {
  const {
    server,
    jobQueue,
    timeoutMs = 15_000,
    signals = ["SIGTERM", "SIGINT"],
    processRef = process,
    onExit = (code: number) => process.exit(code),
  } = options;

  let inFlight: Promise<void> | null = null;
  let exitCalled = false;

  const safeExit = (code: number) => {
    if (exitCalled) return;
    exitCalled = true;
    onExit(code);
  };

  const closeServerWithTimeout = (): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        logger.warn("HTTP server close timed out; forcing open connections closed", {
          timeout_ms: timeoutMs,
        });
        server.closeAllConnections?.();
        resolve();
      }, timeoutMs);
      timer.unref?.();

      server.closeIdleConnections?.();
      server.close((err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });

  const shutdown = (signal: string = "SIGTERM"): Promise<void> => {
    if (inFlight) {
      return inFlight;
    }

    inFlight = (async () => {
      logger.info("Graceful shutdown initiated", { signal, timeout_ms: timeoutMs });
      closeJobEventStreams();
      try {
        const queuePromise = jobQueue.shutdown
          ? jobQueue.shutdown({ timeoutMs })
          : Promise.resolve(undefined);
        const serverPromise = closeServerWithTimeout();
        const [, queueSummary] = await Promise.all([serverPromise, queuePromise]);
        logger.info("Graceful shutdown completed", {
          signal,
          ...(queueSummary
            ? {
                aborted_queued_jobs: queueSummary.abortedQueuedJobIds.length,
                completed_active_jobs: queueSummary.completedActiveJobIds.length,
                timed_out_active_jobs: queueSummary.timedOutActiveJobIds.length,
              }
            : {}),
        });
        safeExit(0);
      } catch (err) {
        logger.error("Graceful shutdown encountered an error", {
          signal,
          reason: err instanceof Error ? err.message : String(err),
        });
        safeExit(1);
      }
    })();

    return inFlight;
  };

  const listeners = new Map<NodeJS.Signals, () => void>();
  for (const sig of signals) {
    const handler = () => {
      void shutdown(sig);
    };
    listeners.set(sig, handler);
    processRef.on(sig, handler);
  }

  const dispose = () => {
    for (const [sig, handler] of listeners.entries()) {
      if (processRef.off) {
        processRef.off(sig, handler);
      } else if (processRef.removeListener) {
        processRef.removeListener(sig, handler);
      }
    }
    listeners.clear();
  };

  return { shutdown, dispose };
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

  // Cảnh báo sớm lúc khởi động nếu chưa cấu hình LLM API key hợp lệ khi ALLOW_MOCK_FALLBACK=false
  const startupLlmProbe = new LLMClient();
  const allowMockFallback = isAllowMockFallbackEnabled();
  if (
    !allowMockFallback &&
    (!startupLlmProbe.hasValidApiKey() || startupLlmProbe.getProviderInfo().provider === "mock")
  ) {
    logger.warn(
      "LLM_API_KEY_NOT_CONFIGURED on startup while ALLOW_MOCK_FALLBACK=false; real analysis jobs will fail fast until a valid LLM_API_KEY is configured.",
      {
        llm_provider: startupLlmProbe.getProviderInfo().provider,
        allow_mock_fallback: false,
      }
    );
  }

  //khởi tạo SupabaseClient, LocalFileStorage, SupabaseJobStore, SupabaseApiKeyStore, TreeSitterJobQueue
  const supabaseClient = createSupabaseAdminClient();
  const fileStorage = new LocalFileStorage();
  const jobStore = new SupabaseJobStore(supabaseClient, fileStorage);
  const apiKeyStore = new SupabaseApiKeyStore(supabaseClient);
  const jobQueue = new TreeSitterJobQueue(jobStore, fileStorage);

  const verifyPortalJwt: PortalJwtVerifier = async (token: string) => {
    const { data, error } = await supabaseClient.auth.getUser(token);
    if (error || !data?.user?.id || !data.user.email) {
      return null;
    }
    const meta = data.user.user_metadata as Record<string, unknown> | undefined;
    return {
      id: data.user.id,
      email: data.user.email,
      fullName: typeof meta?.full_name === "string" ? meta.full_name : undefined,
    };
  };

  //tạo app và gọi app.listen(port).
  const app = createApp(jobStore, jobQueue, { apiKeyStore, verifyPortalJwt });

  // Tự động dọn ngay các job còn kẹt `processing` từ lần chạy trước (vì tiến trình mới khởi động không có worker cũ nào còn sống)
  void jobStore.markStaleProcessingJobsFailed(0).catch((err) => {
    logger.warn("Stale job recovery check skipped", {
      reason: err instanceof Error ? err.message : String(err),
    });
  });

  // Tự động dọn các thư mục kết quả cũ trên ổ đĩa local theo LOCAL_JOB_RETENTION_DAYS / MAX_LOCAL_JOB_DIRS (bản backup vẫn nằm trên Supabase)
  void fileStorage.pruneOldJobDirs().catch((err) => {
    logger.warn("Startup local job retention prune skipped", {
      reason: err instanceof Error ? err.message : String(err),
    });
  });

  const server = app.listen(port, () => {
    const swaggerEnabled = isSwaggerEnabled();
    logger.info("Code Documentation Generator HTTP API started", {
      port,
      health_url: `http://localhost:${port}/health`,
      ...(swaggerEnabled ? { swagger_ui_url: `http://localhost:${port}/docs` } : {}),
    });
  });

  registerGracefulShutdown({ server, jobQueue });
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
