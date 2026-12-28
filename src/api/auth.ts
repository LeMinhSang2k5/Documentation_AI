import crypto from "node:crypto";
import type { Request, RequestHandler } from "express";
import { hashApiKey, type ApiKeyStore } from "../storage/apiKeyStore.js";
import type {
  ApiKeyScope,
  AuthenticatedApiKeyContext,
  PortalProfile,
} from "../types/index.js";

export interface AuthenticatedRequest extends Request {
  apiAuth?: AuthenticatedApiKeyContext;
  portalUser?: PortalProfile;
}

function timingSafeCompareStrings(a: string, b: string): boolean {
  const hashA = crypto.createHash("sha256").update(a, "utf8").digest();
  const hashB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Factory tạo middleware xác thực header `X-API-Key` cho toàn bộ nhánh `/api/v1/docs/*`:
 * 1. Hỗ trợ khóa gốc trong `.env` (`process.env.API_KEY`) bằng SHA-256 + `timingSafeEqual`
 *    (bảo đảm 100% tương thích ngược cho Nhóm 2.2 và chống rò rỉ độ dài khóa SEC-15).
 * 2. Hỗ trợ xác thực đa khóa động từ bảng `api_keys` (tra cứu bằng SHA-256 `key_hash`,
 *    kiểm tra `is_active`, `revoked_at`, `expires_at` và gắn `req.apiAuth`).
 */
export function createApiKeyAuthMiddleware(apiKeyStore?: ApiKeyStore): RequestHandler {
  return async (req, res, next) => {
    const clientKey = req.header("x-api-key")?.trim();
    const serverKey = process.env.API_KEY?.trim();

    if (!clientKey) {
      res.status(401).json({
        error: {
          code: "UNAUTHORIZED",
          message: "Invalid or missing X-API-Key header",
        },
      });
      return;
    }

    // Nhánh 1: Khớp khóa tĩnh trong `.env` (Service Account mặc định của Nhóm 2.2)
    if (serverKey && timingSafeCompareStrings(clientKey, serverKey)) {
      (req as AuthenticatedRequest).apiAuth = {
        source: "env",
        keyId: null,
        ownerUserId: null,
        name: "Default Environment Service Key",
        keyType: "service",
        scopes: ["docs:analyze", "docs:read"],
        rateLimitPerMin: null,
        dailyJobQuota: null,
      };
      next();
      return;
    }

    // Nhánh 2: Xác thực khóa động cấp phát qua Web Portal (lưu băm SHA-256 trên Supabase)
    if (apiKeyStore) {
      try {
        const keyHash = hashApiKey(clientKey);
        const record = await apiKeyStore.findActiveByHash(keyHash);
        if (record) {
          (req as AuthenticatedRequest).apiAuth = {
            source: "db",
            keyId: record.id,
            ownerUserId: record.owner_user_id,
            name: record.name,
            keyType: record.key_type,
            scopes: Array.isArray(record.scopes) ? record.scopes : ["docs:read"],
            rateLimitPerMin: record.rate_limit_per_min,
            dailyJobQuota: record.daily_job_quota,
          };
          apiKeyStore.touchLastUsed(record.id);
          next();
          return;
        }
      } catch {
        // Không làm sập middleware xác thực nếu DB tạm lỗi; rơi về 401 an toàn
      }
    }

    res.status(401).json({
      error: {
        code: "UNAUTHORIZED",
        message: "Invalid or missing X-API-Key header",
      },
    });
  };
}

/**
 * Middleware kiểm tra quyền (Scope) gắn trên từng API Key (`docs:analyze` hoặc `docs:read`).
 * Ví dụ: khóa loại `readonly` sẽ bị từ chối `403 INSUFFICIENT_SCOPE` khi gọi `POST /analyze`.
 */
export function requireApiScope(requiredScope: ApiKeyScope): RequestHandler {
  return (req, res, next) => {
    const auth = (req as AuthenticatedRequest).apiAuth;
    if (!auth || !auth.scopes.includes(requiredScope)) {
      res.status(403).json({
        error: {
          code: "INSUFFICIENT_SCOPE",
          message: `API key does not have required scope '${requiredScope}'`,
        },
      });
      return;
    }
    next();
  };
}

/** Middleware mặc định tương thích ngược (dùng `process.env.API_KEY`). */
export const requireApiKey: RequestHandler = createApiKeyAuthMiddleware();
