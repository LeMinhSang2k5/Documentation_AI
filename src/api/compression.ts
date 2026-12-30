import zlib from "node:zlib";
import type { RequestHandler } from "express";

export type SupportedCompressionEncoding = "br" | "gzip";

/** Ngưỡng tối thiểu (byte) để kích hoạt nén HTTP response (mặc định 1 KB — payload nhỏ hơn không cần nén). */
export const DEFAULT_GZIP_THRESHOLD_BYTES = 1024;

export interface ResponseCompressionOptions {
  /** Ngưỡng kích thước tối thiểu (byte) mới nén để tránh tốn CPU với JSON nhỏ như /health hoặc 202. Mặc định: 1024 byte. */
  thresholdBytes?: number;
}

export interface GzipCompressionOptions {
  /** Ngưỡng tối thiểu (byte) để nén response (mặc định: 1024 byte). */
  thresholdBytes?: number;
  /** Mức nén zlib từ 1 (nhanh nhất) đến 9 (nhỏ nhất); mặc định Z_DEFAULT_COMPRESSION (cân bằng tốc độ/tỷ lệ nén). */
  level?: number;
}

const COMPRESSIBLE_CONTENT_TYPE_RE =
  /^(?:application\/(?:json|javascript|xml|x-javascript|vnd\.api\+json)|text\/|image\/svg\+xml)/i;

function isCompressibleContentType(rawHeader: unknown): boolean {
  if (rawHeader === undefined || rawHeader === null) return true;
  const headerStr = Array.isArray(rawHeader) ? rawHeader.join(",") : String(rawHeader);
  if (!headerStr.trim()) return true;
  return COMPRESSIBLE_CONTENT_TYPE_RE.test(headerStr.trim());
}

/**
 * Chọn thuật toán nén tối ưu từ header `Accept-Encoding` (`br` ưu tiên hơn `gzip`),
 * tôn trọng trọng số `q=0` (client chủ động từ chối thuật toán đó).
 */
export function selectPreferredEncoding(
  acceptEncodingHeader: string | string[] | undefined
): SupportedCompressionEncoding | null {
  if (!acceptEncodingHeader) return null;
  const raw = Array.isArray(acceptEncodingHeader)
    ? acceptEncodingHeader.join(",")
    : acceptEncodingHeader;

  const weights = new Map<string, number>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim().toLowerCase();
    if (!trimmed) continue;
    const [tokenRaw, ...params] = trimmed.split(";").map((s) => s.trim());
    if (!tokenRaw) continue;
    let q = 1;
    for (const p of params) {
      if (p.startsWith("q=")) {
        const parsed = Number(p.slice(2));
        if (Number.isFinite(parsed)) {
          q = Math.max(0, Math.min(1, parsed));
        }
      }
    }
    weights.set(tokenRaw, q);
  }

  const brWeight = weights.get("br") ?? 0;
  if (brWeight > 0) return "br";

  const gzipWeight = weights.get("gzip") ?? 0;
  if (gzipWeight > 0) return "gzip";

  return null;
}

/**
 * Middleware nén HTTP Response bằng `node:zlib` tích hợp sẵn (`br` / `gzip`, 0 dependency ngoài).
 * Đặc biệt hữu ích cho `GET /api/v1/docs/jobs/:job_id` khi `code_map` + `documents` lớn (giảm 70–85% băng thông).
 * Tự bỏ qua HEAD, 204/304, header `X-No-Compression`, và giữ nguyên Weak `ETag` để `304` hoạt động bình thường.
 */
export function createResponseCompressionMiddleware(
  options: ResponseCompressionOptions = {}
): RequestHandler {
  const thresholdBytes =
    options.thresholdBytes !== undefined && options.thresholdBytes >= 0
      ? options.thresholdBytes
      : DEFAULT_GZIP_THRESHOLD_BYTES;

  return (req, res, next) => {
    if (req.method === "HEAD" || req.header("x-no-compression")) {
      next();
      return;
    }

    const encoding = selectPreferredEncoding(req.headers["accept-encoding"]);
    if (!encoding) {
      next();
      return;
    }

    const originalSend = res.send.bind(res);
    let intercepted = false;

    res.send = ((body?: unknown) => {
      if (intercepted) {
        return originalSend(body);
      }

      // Express res.send(object) nội bộ sẽ gọi res.json(object) -> gọi lại res.send(jsonString),
      // nên chỉ đánh dấu intercepted khi body đã ở dạng string hoặc Buffer.
      if (typeof body !== "string" && !Buffer.isBuffer(body)) {
        return originalSend(body);
      }
      intercepted = true;

      if (
        res.statusCode < 200 ||
        res.statusCode === 204 ||
        res.statusCode === 304 ||
        res.getHeader("Content-Encoding") !== undefined
      ) {
        return originalSend(body);
      }

      if (!isCompressibleContentType(res.getHeader("Content-Type"))) {
        return originalSend(body);
      }

      const rawBuffer = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf-8");
      if (rawBuffer.length < thresholdBytes) {
        return originalSend(body);
      }

      try {
        const compressed =
          encoding === "br"
            ? zlib.brotliCompressSync(rawBuffer, {
                params: {
                  [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
                },
              })
            : zlib.gzipSync(rawBuffer, { level: 6 });

        // Chỉ gửi bản nén nếu thực sự nhỏ hơn bản gốc
        if (compressed.length >= rawBuffer.length) {
          return originalSend(body);
        }

        if (!res.getHeader("Content-Type") && typeof body === "string") {
          res.setHeader("Content-Type", "text/html; charset=utf-8");
        }
        res.vary("Accept-Encoding");
        res.setHeader("Content-Encoding", encoding);
        res.removeHeader("Content-Length");
        return originalSend(compressed);
      } catch {
        return originalSend(body);
      }
    }) as typeof res.send;

    next();
  };
}

/**
 * Middleware nén HTTP Response chỉ dùng Gzip qua `node:zlib` (0 phụ thuộc ngoài) cho JSON/HTML/Text lớn.
 * - Tự bỏ qua HEAD, 204/304, client không hỗ trợ `Accept-Encoding: gzip`, header `X-No-Compression`,
 *   hoặc payload nhỏ hơn `thresholdBytes`.
 * - Gắn `Content-Encoding: gzip` và `Vary: Accept-Encoding`; giữ nguyên Weak `ETag` để `304` hoạt động bình thường.
 */
export function createGzipCompressionMiddleware(
  options: GzipCompressionOptions = {}
): RequestHandler {
  const thresholdBytes =
    options.thresholdBytes !== undefined &&
    Number.isInteger(options.thresholdBytes) &&
    options.thresholdBytes >= 0
      ? options.thresholdBytes
      : DEFAULT_GZIP_THRESHOLD_BYTES;

  const level =
    options.level !== undefined &&
    Number.isInteger(options.level) &&
    options.level >= 1 &&
    options.level <= 9
      ? options.level
      : zlib.constants.Z_DEFAULT_COMPRESSION;

  return (req, res, next) => {
    if (req.method === "HEAD" || req.header("x-no-compression")) {
      next();
      return;
    }

    const acceptEncoding = req.header("accept-encoding") ?? "";
    if (!/\bgzip\b/i.test(acceptEncoding)) {
      next();
      return;
    }

    const originalSend = res.send.bind(res);
    let intercepted = false;

    res.send = ((body?: unknown) => {
      if (intercepted) {
        return originalSend(body);
      }

      if (typeof body !== "string" && !Buffer.isBuffer(body)) {
        return originalSend(body);
      }
      intercepted = true;

      if (
        res.statusCode < 200 ||
        res.statusCode === 204 ||
        res.statusCode === 304 ||
        res.getHeader("Content-Encoding")
      ) {
        return originalSend(body);
      }

      if (!isCompressibleContentType(res.getHeader("Content-Type"))) {
        return originalSend(body);
      }

      const rawBuffer = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf-8");
      res.vary("Accept-Encoding");

      if (rawBuffer.length < thresholdBytes) {
        return originalSend(body);
      }

      try {
        const compressed = zlib.gzipSync(rawBuffer, { level });
        if (compressed.length >= rawBuffer.length) {
          return originalSend(body);
        }

        if (!res.getHeader("Content-Type") && typeof body === "string") {
          res.setHeader("Content-Type", "text/html; charset=utf-8");
        }
        res.setHeader("Content-Encoding", "gzip");
        res.setHeader("Content-Length", String(compressed.length));
        return originalSend(compressed);
      } catch {
        return originalSend(body);
      }
    }) as typeof res.send;

    next();
  };
}
