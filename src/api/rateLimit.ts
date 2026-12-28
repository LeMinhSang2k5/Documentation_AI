import type { RequestHandler } from "express";
import type { AuthenticatedRequest } from "./auth.js";

export interface RateLimitOptions {
  /** Độ dài cửa sổ trượt tính bằng mili-giây (mặc định: env API_RATE_LIMIT_WINDOW_MS hoặc 60_000ms) */
  windowMs?: number;
  /** Số request tối đa cho mỗi API key trong cửa sổ (mặc định: env API_RATE_LIMIT_MAX hoặc 120; 0 để tắt) */
  maxRequests?: number;
  /** Tên biến môi trường đọc trần riêng cho endpoint (VD: "ANALYZE_RATE_LIMIT_MAX") */
  maxRequestsEnvVar?: string;
  /** Giá trị mặc định khi chưa cấu hình biến môi trường riêng */
  defaultMaxRequests?: number;
  /** Phạm vi tách bucket đếm giữa các nhóm endpoint (VD: "analyze" vs "jobs") */
  scope?: string;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw.trim());
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

function resolveMaxRequests(options: RateLimitOptions): number {
  if (options.maxRequests !== undefined) {
    return options.maxRequests;
  }
  if (options.maxRequestsEnvVar) {
    const specificRaw = process.env[options.maxRequestsEnvVar];
    if (specificRaw !== undefined && specificRaw.trim() !== "") {
      return parseNonNegativeInt(specificRaw, options.defaultMaxRequests ?? 120);
    }
    const globalRaw = process.env.API_RATE_LIMIT_MAX;
    if (globalRaw !== undefined && globalRaw.trim() !== "") {
      const globalMax = parseNonNegativeInt(globalRaw, 120);
      if (globalMax === 0) return 0;
      return options.defaultMaxRequests !== undefined
        ? Math.min(options.defaultMaxRequests, globalMax)
        : globalMax;
    }
    return options.defaultMaxRequests ?? 120;
  }
  return parseNonNegativeInt(process.env.API_RATE_LIMIT_MAX, options.defaultMaxRequests ?? 120);
}

/**
 * Bộ giới hạn tần suất (sliding-window rate limiter) lưu trong bộ nhớ (in-memory) theo từng `X-API-Key`.
 * Bảo vệ endpoint phân tích LLM/Git khỏi spam request dồn dập cho triển khai đơn tiến trình (single-instance).
 *
 * Lưu ý mở rộng Production (SEC-06):
 * Trạng thái đếm hiện lưu trong RAM nên sẽ đặt lại khi khởi động lại server và không đồng bộ giữa
 * nhiều instance. Khi mở rộng chạy đa server (horizontal scaling), cần thay kho lưu `buckets` bằng
 * Redis (ví dụ thuật toán sliding window với `ZREMRANGEBYSCORE` / `ZADD` hoặc `rate-limit-redis`).
 */
export function createApiKeyRateLimiter(options: RateLimitOptions = {}): RequestHandler {
  const buckets = new Map<string, number[]>();
  const scope = options.scope ?? "global";

  return (req, res, next) => {
    const apiAuth = (req as AuthenticatedRequest).apiAuth;
    const perKeyOverride =
      scope === "analyze" &&
      apiAuth?.source === "db" &&
      apiAuth.rateLimitPerMin !== null &&
      apiAuth.rateLimitPerMin >= 0
        ? apiAuth.rateLimitPerMin
        : undefined;
    const maxRequests = perKeyOverride !== undefined ? perKeyOverride : resolveMaxRequests(options);
    const windowMs =
      options.windowMs !== undefined
        ? options.windowMs
        : parseNonNegativeInt(process.env.API_RATE_LIMIT_WINDOW_MS, 60_000);

    if (maxRequests <= 0 || windowMs <= 0) {
      next();
      return;
    }

    const identity = apiAuth?.keyId ?? req.header("x-api-key") ?? req.ip ?? "anonymous";
    const key = `${scope}:${identity}`;
    const now = Date.now();
    const cutoff = now - windowMs;

    const existing = buckets.get(key) ?? [];
    const recent = existing.filter((ts) => ts > cutoff);

    if (recent.length >= maxRequests) {
      const oldestTs = recent[0] ?? now;
      const retryAfterSec = Math.max(1, Math.ceil((oldestTs + windowMs - now) / 1000));
      buckets.set(key, recent);
      res.setHeader("Retry-After", String(retryAfterSec));
      res.status(429).json({
        error: {
          code: "RATE_LIMITED",
          message: `Too many requests for this API key. Retry after ${retryAfterSec}s.`,
        },
      });
      return;
    }

    recent.push(now);
    buckets.set(key, recent);

    // Dọn dẹp định kỳ các bucket cũ nếu có quá nhiều key khác nhau tích lũy
    if (buckets.size > 500) {
      for (const [bucketKey, timestamps] of buckets.entries()) {
        if (timestamps.length === 0 || (timestamps[timestamps.length - 1] ?? 0) <= cutoff) {
          buckets.delete(bucketKey);
        }
      }
    }

    next();
  };
}
