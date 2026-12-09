import type { RequestHandler } from "express";

export interface RateLimitOptions {
  /** Độ dài cửa sổ trượt tính bằng mili-giây (mặc định: env API_RATE_LIMIT_WINDOW_MS hoặc 60_000ms) */
  windowMs?: number;
  /** Số request tối đa cho mỗi API key trong cửa sổ (mặc định: env API_RATE_LIMIT_MAX hoặc 120; 0 để tắt) */
  maxRequests?: number;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw.trim());
  return Number.isInteger(n) && n >= 0 ? n : fallback;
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

  return (req, res, next) => {
    const maxRequests =
      options.maxRequests !== undefined
        ? options.maxRequests
        : parseNonNegativeInt(process.env.API_RATE_LIMIT_MAX, 120);
    const windowMs =
      options.windowMs !== undefined
        ? options.windowMs
        : parseNonNegativeInt(process.env.API_RATE_LIMIT_WINDOW_MS, 60_000);

    if (maxRequests <= 0 || windowMs <= 0) {
      next();
      return;
    }

    const key = req.header("x-api-key") || req.ip || "anonymous";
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
