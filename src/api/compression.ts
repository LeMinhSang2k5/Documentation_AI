import zlib from "node:zlib";
import type { RequestHandler } from "express";

/** Ngưỡng tối thiểu (byte) để kích hoạt nén Gzip (mặc định 1 KB — payload nhỏ hơn không cần nén). */
export const DEFAULT_GZIP_THRESHOLD_BYTES = 1024;

const COMPRESSIBLE_CONTENT_TYPE_RE =
  /^(?:application\/(?:json|javascript|xml|x-javascript|vnd\.api\+json)|text\/|image\/svg\+xml)/i;

export interface GzipCompressionOptions {
  /** Ngưỡng tối thiểu (byte) để nén response (mặc định: 1024 byte). */
  thresholdBytes?: number;
  /** Mức nén zlib từ 1 (nhanh nhất) đến 9 (nhỏ nhất); mặc định 6 (cân bằng tốc độ/tỷ lệ nén). */
  level?: number;
}

function isCompressibleContentType(rawHeader: unknown): boolean {
  if (rawHeader === undefined || rawHeader === null) return true;
  const headerStr = Array.isArray(rawHeader) ? rawHeader.join(",") : String(rawHeader);
  return COMPRESSIBLE_CONTENT_TYPE_RE.test(headerStr.trim());
}

/**
 * Middleware nén HTTP Response bằng `node:zlib` (0 phụ thuộc ngoài) cho JSON/HTML/Text lớn.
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
