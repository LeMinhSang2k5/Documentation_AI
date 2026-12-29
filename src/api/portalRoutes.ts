import crypto from "node:crypto";
import { Router, type RequestHandler, type Response } from "express";
import { z } from "zod";
import { hashApiKey, KEY_TYPE_DEFAULTS, type ApiKeyStore } from "../storage/apiKeyStore.js";
import type { JobStore } from "../storage/jobStore.js";
import type {
  ApiKeyScope,
  ApiKeyType,
  PortalProfile,
  PortalUserRole,
  PublicApiKeyRecord,
} from "../types/index.js";
import { subscribeJobEvents } from "../utils/jobEventBus.js";
import { getJobLogHistory, subscribeJobLogs } from "../utils/jobLogBus.js";
import { requireApiScope, resolveApiKey, type AuthenticatedRequest } from "./auth.js";
import { createDocsController, type DocsControllerOptions } from "./controller.js";
import type { JobQueue } from "./jobQueue.js";
import { createApiKeyRateLimiter } from "./rateLimit.js";

export interface VerifiedJwtUser {
  id: string;
  email: string;
  fullName?: string;
}

export type PortalJwtVerifier = (token: string) => Promise<VerifiedJwtUser | null>;

export interface PortalRouterOptions {
  apiKeyStore: ApiKeyStore;
  jobStore: JobStore;
  jobQueue: JobQueue;
  verifyJwt: PortalJwtVerifier;
  docsOptions?: DocsControllerOptions;
}

/** Kết nối sự kiện tự đóng sau thời gian này để client mở lại, nhờ đó JWT và quyền luôn được kiểm tra lại. */
const EVENT_STREAM_MAX_AGE_MS = 10 * 60_000;

const createKeySchema = z.object({
  name: z.string().trim().min(2, "Key name must be at least 2 characters").max(80),
  key_type: z.enum(["service", "sandbox", "readonly"]).optional().default("sandbox"),
  scopes: z.array(z.enum(["docs:analyze", "docs:read"])).min(1).optional(),
  rate_limit_per_min: z.number().int().min(0).max(1000).optional(),
  daily_job_quota: z.number().int().min(0).max(10000).optional(),
  expires_at: z.string().datetime().nullable().optional(),
});

const updateKeySchema = z.object({
  name: z.string().trim().min(2).max(80).optional(),
  is_active: z.boolean().optional(),
  rate_limit_per_min: z.number().int().min(0).max(1000).optional(),
  daily_job_quota: z.number().int().min(0).max(10000).optional(),
  expires_at: z.string().datetime().nullable().optional(),
});

const updateUserSchema = z.object({
  role: z.enum(["admin", "developer", "viewer"]).optional(),
  is_active: z.boolean().optional(),
});

function parseAllowedCorsOrigins(): Set<string> {
  const configured = process.env.PORTAL_CORS_ORIGINS?.trim();
  if (configured) {
    return new Set(
      configured
        .split(",")
        .map((s) => s.trim().replace(/\/+$/, ""))
        .filter(Boolean)
    );
  }
  const isProd = (process.env.NODE_ENV ?? "").trim().toLowerCase() === "production";
  return isProd
    ? new Set()
    : new Set(["http://localhost:5173", "http://127.0.0.1:5173", "http://localhost:3001"]);
}

/**
 * Middleware CORS theo Whitelist (`PORTAL_CORS_ORIGINS`) cho phép Web Portal trên Vercel/localhost
 * gọi API từ trình duyệt một cách an toàn mà không mở wildcard `*`.
 */
export function createPortalCorsMiddleware(): RequestHandler {
  return (req, res, next) => {
    const origin = req.header("origin")?.trim().replace(/\/+$/, "");
    const allowed = parseAllowedCorsOrigins();

    if (origin && (allowed.has(origin) || allowed.has("*"))) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Authorization, Content-Type, X-API-Key, If-None-Match"
      );
      res.setHeader("Access-Control-Expose-Headers", "ETag, Retry-After");
      res.setHeader("Access-Control-Max-Age", "600");
    }

    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }

    next();
  };
}

function createPortalJwtMiddleware(
  verifyJwt: PortalJwtVerifier,
  apiKeyStore: ApiKeyStore
): RequestHandler {
  return async (req, res, next) => {
    const authHeader = req.header("authorization") ?? "";
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (!match?.[1]) {
      res.status(401).json({
        error: { code: "UNAUTHORIZED", message: "Missing or invalid Bearer token" },
      });
      return;
    }

    try {
      const verified = await verifyJwt(match[1].trim());
      if (!verified || !verified.id || !verified.email) {
        res.status(401).json({
          error: { code: "UNAUTHORIZED", message: "Invalid or expired session token" },
        });
        return;
      }

      const profile = await apiKeyStore.ensureProfile(
        verified.id,
        verified.email,
        verified.fullName
      );

      if (!profile.is_active) {
        res.status(403).json({
          error: { code: "ACCOUNT_DISABLED", message: "Your portal account has been disabled" },
        });
        return;
      }

      (req as AuthenticatedRequest).portalUser = profile;
      next();
    } catch (err) {
      next(err);
    }
  };
}

function requirePortalRoles(...roles: PortalUserRole[]): RequestHandler {
  return (req, res, next) => {
    const user = (req as AuthenticatedRequest).portalUser;
    if (!user || !roles.includes(user.role)) {
      res.status(403).json({
        error: { code: "FORBIDDEN", message: "You do not have permission for this action" },
      });
      return;
    }
    next();
  };
}

function timingSafeCompareApiKey(a: string, b: string): boolean {
  const hashA = crypto.createHash("sha256").update(a, "utf8").digest();
  const hashB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Xác thực Proof-of-Key Ownership cho job chạy từ Playground:
 * Chỉ mở khóa chi tiết và log của đúng job do chính `X-API-Key` gửi kèm tạo ra,
 * tuyệt đối không nới lỏng RBAC sang job của key khác.
 */
async function hasProofOfJobApiKey(
  rawApiKey: string | undefined,
  job: { owner_user_id?: string | null; metadata?: Record<string, unknown> | null },
  apiKeyStore: ApiKeyStore
): Promise<boolean> {
  const clientKey = rawApiKey?.trim();
  if (!clientKey) return false;

  const jobApiKeyId =
    typeof job.metadata?.api_key_id === "string" && job.metadata.api_key_id.trim().length > 0
      ? job.metadata.api_key_id.trim()
      : null;
  const jobOwner =
    job.owner_user_id ?? (job.metadata?.owner_user_id as string | undefined) ?? null;

  if (jobApiKeyId) {
    try {
      const record = await apiKeyStore.findActiveByHash(hashApiKey(clientKey));
      return Boolean(record && record.id === jobApiKeyId);
    } catch {
      return false;
    }
  }

  if (!jobOwner) {
    const serverKey = process.env.API_KEY?.trim();
    if (serverKey && timingSafeCompareApiKey(clientKey, serverKey)) {
      return true;
    }
  }

  return false;
}

export const DEFAULT_KEY_NAME = "Default";

/** Key do server tạo cho Playground: không ai đổi tên, tạm dừng, xoay hay thu hồi được. */
function isDefaultKey(key: Pick<PublicApiKeyRecord, "name" | "key_type">): boolean {
  return key.name === DEFAULT_KEY_NAME && key.key_type === "sandbox";
}

/** Giữ riêng tên "Default" để key người dùng tự tạo không bị nhầm với key của server. */
function isReservedKeyName(name: string): boolean {
  return name.trim().toLowerCase() === DEFAULT_KEY_NAME.toLowerCase();
}

function rejectLockedKey(res: Response): void {
  res.status(403).json({
    error: {
      code: "DEFAULT_KEY_LOCKED",
      message: "The Default key is managed by the system and cannot be changed",
    },
  });
}

function rejectReservedName(res: Response): void {
  res.status(400).json({
    error: {
      code: "KEY_NAME_RESERVED",
      message: "The name 'Default' is reserved. Choose another name",
    },
  });
}

/**
 * Chọn API key cho job chạy từ Playground: dùng key gửi kèm trong `X-API-Key`,
 * để trống thì dùng key Default của người đang đăng nhập.
 * Mỗi người dùng có đúng một key sandbox tên "Default" do server tự tạo (không ai thấy raw key),
 * nhờ vậy job vẫn đi qua cùng hạn mức ngày, rate limit và thống kê như key thường.
 */
function createPlaygroundKeyMiddleware(apiKeyStore: ApiKeyStore): RequestHandler {
  // Gộp các request đồng thời của cùng một người để không tạo hai key
  const pending = new Map<string, Promise<PublicApiKeyRecord>>();

  async function findOrCreateKey(user: PortalProfile): Promise<PublicApiKeyRecord> {
    const keys = await apiKeyStore.listKeys({ ownerUserId: user.user_id });
    const existing = keys.find(
      (key) =>
        isDefaultKey(key) &&
        !key.revoked_at &&
        (!key.expires_at || new Date(key.expires_at).getTime() > Date.now())
    );
    if (existing) return existing;

    const { record } = await apiKeyStore.createKey({
      ownerUserId: user.user_id,
      name: DEFAULT_KEY_NAME,
      keyType: "sandbox",
    });
    await apiKeyStore.recordAuditLog({
      actorUserId: user.user_id,
      actorEmail: user.email,
      action: "key.created",
      targetType: "api_key",
      targetId: record.id,
      details: { name: record.name, key_type: record.key_type, source: "playground" },
    });
    return record;
  }

  return async (req, res, next) => {
    try {
      const typedKey = req.header("x-api-key")?.trim();
      if (typedKey) {
        const auth = await resolveApiKey(typedKey, apiKeyStore);
        if (!auth) {
          res.status(401).json({
            error: {
              code: "INVALID_API_KEY",
              message: "This API key is invalid, disabled, expired or revoked",
            },
          });
          return;
        }
        (req as AuthenticatedRequest).apiAuth = auth;
        next();
        return;
      }

      const user = (req as AuthenticatedRequest).portalUser!;
      let lookup = pending.get(user.user_id);
      if (!lookup) {
        lookup = findOrCreateKey(user).finally(() => pending.delete(user.user_id));
        pending.set(user.user_id, lookup);
      }
      const key = await lookup;

      if (!key.is_active || !key.scopes.includes("docs:analyze")) {
        res.status(403).json({
          error: {
            code: "DEFAULT_KEY_DISABLED",
            message: "The Default key is disabled. Contact an administrator.",
          },
        });
        return;
      }

      (req as AuthenticatedRequest).apiAuth = {
        source: "db",
        keyId: key.id,
        ownerUserId: user.user_id,
        name: key.name,
        keyType: key.key_type,
        scopes: key.scopes,
        rateLimitPerMin: key.rate_limit_per_min,
        dailyJobQuota: key.daily_job_quota,
      };
      apiKeyStore.touchLastUsed(key.id);
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function createPortalRouter(options: PortalRouterOptions): Router {
  const { apiKeyStore, jobStore, jobQueue, verifyJwt } = options;
  const router = Router();

  router.use(createPortalJwtMiddleware(verifyJwt, apiKeyStore));

  // GET /api/v1/portal/me -> Thông tin hồ sơ + vai trò hiện tại
  router.get("/me", (req, res) => {
    const user = (req as AuthenticatedRequest).portalUser!;
    res.status(200).json({ profile: user });
  });

  // GET /api/v1/portal/overview -> Thống kê dashboard (chỉ admin mới được truyền ?scope=all)
  router.get("/overview", async (req, res, next) => {
    try {
      const user = (req as AuthenticatedRequest).portalUser!;
      const wantsAll = req.query.scope === "all" && user.role === "admin";
      const overview = await apiKeyStore.getUsageOverview(wantsAll ? undefined : user.user_id);
      res.status(200).json({ scope: wantsAll ? "all" : "mine", overview });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/v1/portal/keys -> Danh sách API keys (ẩn key_hash; chỉ admin mới xem ?scope=all)
  router.get("/keys", async (req, res, next) => {
    try {
      const user = (req as AuthenticatedRequest).portalUser!;
      const wantsAll = req.query.scope === "all" && user.role === "admin";
      if (!wantsAll) {
        const keys = await apiKeyStore.listKeys({ ownerUserId: user.user_id });
        res.status(200).json({ keys });
        return;
      }
      // Danh sách của mọi người kèm email chủ key để admin biết key thuộc về ai
      const [keys, users] = await Promise.all([apiKeyStore.listKeys({}), apiKeyStore.listProfiles()]);
      const emails = new Map(users.map((u) => [u.user_id, u.email]));
      res.status(200).json({
        keys: keys.map((key) => ({ ...key, owner_email: emails.get(key.owner_user_id) ?? null })),
      });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/v1/portal/keys -> Tạo API key mới (chỉ trả raw_key 1 lần duy nhất)
  router.post("/keys", requirePortalRoles("admin", "developer"), async (req, res, next) => {
    try {
      const user = (req as AuthenticatedRequest).portalUser!;
      const parsed = createKeySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: {
            code: "INVALID_INPUT",
            message: parsed.error.issues[0]?.message ?? "Invalid API key payload",
          },
        });
        return;
      }

      const data = parsed.data;
      if (isReservedKeyName(data.name)) {
        rejectReservedName(res);
        return;
      }
      const requestedType: ApiKeyType = data.key_type;
      if (user.role !== "admin" && requestedType === "service") {
        res.status(403).json({
          error: {
            code: "FORBIDDEN",
            message: "Only administrators can issue high-quota 'service' keys",
          },
        });
        return;
      }

      const defaults = KEY_TYPE_DEFAULTS[requestedType];
      const scopes: ApiKeyScope[] =
        requestedType === "readonly" ? ["docs:read"] : (data.scopes ?? defaults.scopes);
      const rateLimitPerMin =
        user.role === "admin" ? (data.rate_limit_per_min ?? defaults.rateLimitPerMin) : defaults.rateLimitPerMin;
      const dailyJobQuota =
        user.role === "admin" ? (data.daily_job_quota ?? defaults.dailyJobQuota) : defaults.dailyJobQuota;

      const created = await apiKeyStore.createKey({
        ownerUserId: user.user_id,
        name: data.name,
        keyType: requestedType,
        scopes,
        rateLimitPerMin,
        dailyJobQuota,
        expiresAt: data.expires_at ?? null,
      });

      await apiKeyStore.recordAuditLog({
        actorUserId: user.user_id,
        actorEmail: user.email,
        action: "key.created",
        targetType: "api_key",
        targetId: created.record.id,
        details: { name: created.record.name, key_type: created.record.key_type },
      });

      res.status(201).json({
        key: created.record,
        raw_key: created.rawKey,
      });
    } catch (err) {
      next(err);
    }
  });

  // PATCH /api/v1/portal/keys/:id -> Cập nhật tên, bật/tắt, hạn mức (admin)
  router.patch("/keys/:id", requirePortalRoles("admin", "developer"), async (req, res, next) => {
    try {
      const user = (req as AuthenticatedRequest).portalUser!;
      const keyId = String(req.params.id ?? "");
      const existing = await apiKeyStore.getKeyById(keyId);
      if (!existing || (user.role !== "admin" && existing.owner_user_id !== user.user_id)) {
        res.status(404).json({ error: { code: "KEY_NOT_FOUND", message: "API key not found" } });
        return;
      }

      const parsed = updateKeySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: {
            code: "INVALID_INPUT",
            message: parsed.error.issues[0]?.message ?? "Invalid update payload",
          },
        });
        return;
      }

      const patch = parsed.data;
      if (isDefaultKey(existing)) {
        // Admin vẫn chỉnh được hạn mức; mọi thay đổi khác bị khóa
        const changesOnlyLimits =
          patch.name === undefined && patch.is_active === undefined && patch.expires_at === undefined;
        if (user.role !== "admin" || !changesOnlyLimits) {
          rejectLockedKey(res);
          return;
        }
      } else if (patch.name !== undefined && isReservedKeyName(patch.name)) {
        rejectReservedName(res);
        return;
      }
      const safePatch =
        user.role === "admin"
          ? patch
          : {
              ...(patch.name !== undefined ? { name: patch.name } : {}),
              ...(patch.is_active !== undefined ? { is_active: patch.is_active } : {}),
              ...(patch.expires_at !== undefined ? { expires_at: patch.expires_at } : {}),
            };

      const updated = await apiKeyStore.updateKey(keyId, safePatch);
      await apiKeyStore.recordAuditLog({
        actorUserId: user.user_id,
        actorEmail: user.email,
        action: "key.updated",
        targetType: "api_key",
        targetId: keyId,
        details: safePatch,
      });

      res.status(200).json({ key: updated });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/v1/portal/keys/:id/rotate -> Xoay khóa an toàn (cấp khóa mới + thu hồi khóa cũ)
  router.post(
    "/keys/:id/rotate",
    requirePortalRoles("admin", "developer"),
    async (req, res, next) => {
      try {
        const user = (req as AuthenticatedRequest).portalUser!;
        const keyId = String(req.params.id ?? "");
        const existing = await apiKeyStore.getKeyById(keyId);
        if (!existing || (user.role !== "admin" && existing.owner_user_id !== user.user_id)) {
          res.status(404).json({ error: { code: "KEY_NOT_FOUND", message: "API key not found" } });
          return;
        }
        if (isDefaultKey(existing)) {
          rejectLockedKey(res);
          return;
        }

        const rotated = await apiKeyStore.rotateKey(keyId);
        if (!rotated) {
          res.status(404).json({ error: { code: "KEY_NOT_FOUND", message: "API key not found" } });
          return;
        }

        await apiKeyStore.recordAuditLog({
          actorUserId: user.user_id,
          actorEmail: user.email,
          action: "key.rotated",
          targetType: "api_key",
          targetId: rotated.record.id,
          details: { previous_key_id: keyId, name: rotated.record.name },
        });

        res.status(201).json({
          key: rotated.record,
          raw_key: rotated.rawKey,
        });
      } catch (err) {
        next(err);
      }
    }
  );

  // DELETE /api/v1/portal/keys/:id -> Thu hồi khóa ngay lập tức
  router.delete("/keys/:id", requirePortalRoles("admin", "developer"), async (req, res, next) => {
    try {
      const user = (req as AuthenticatedRequest).portalUser!;
      const keyId = String(req.params.id ?? "");
      const existing = await apiKeyStore.getKeyById(keyId);
      if (!existing || (user.role !== "admin" && existing.owner_user_id !== user.user_id)) {
        res.status(404).json({ error: { code: "KEY_NOT_FOUND", message: "API key not found" } });
        return;
      }
      if (isDefaultKey(existing)) {
        rejectLockedKey(res);
        return;
      }

      const revoked = await apiKeyStore.revokeKey(keyId);
      await apiKeyStore.recordAuditLog({
        actorUserId: user.user_id,
        actorEmail: user.email,
        action: "key.revoked",
        targetType: "api_key",
        targetId: keyId,
        details: { name: existing.name },
      });

      res.status(200).json({ key: revoked });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/v1/portal/playground/analyze -> Tạo job từ Playground bằng phiên đăng nhập (X-API-Key tùy chọn, bỏ trống thì dùng key Default)
  router.post(
    "/playground/analyze",
    requirePortalRoles("admin", "developer"),
    createPlaygroundKeyMiddleware(apiKeyStore),
    requireApiScope("docs:analyze"),
    createApiKeyRateLimiter({
      scope: "analyze",
      maxRequestsEnvVar: "ANALYZE_RATE_LIMIT_MAX",
      defaultMaxRequests: 15,
    }),
    createDocsController(jobStore, jobQueue, { ...options.docsOptions, apiKeyStore }).analyzeRepo
  );

  // GET /api/v1/portal/jobs -> Lịch sử các job phân tích có phân trang & tìm kiếm (chỉ admin xem ?scope=all)
  router.get("/jobs", async (req, res, next) => {
    try {
      const user = (req as AuthenticatedRequest).portalUser!;
      const wantsAll = req.query.scope === "all" && user.role === "admin";
      const status =
        typeof req.query.status === "string" && req.query.status && req.query.status !== "all"
          ? req.query.status
          : undefined;
      const search =
        typeof req.query.q === "string" && req.query.q.trim()
          ? req.query.q.trim().slice(0, 120)
          : undefined;
      const page = Math.max(1, Math.floor(Number(req.query.page) || 1));
      const limit = Math.min(100, Math.max(1, Math.floor(Number(req.query.limit) || 15)));

      const filter = {
        ...(wantsAll ? {} : { ownerUserId: user.user_id }),
        ...(status ? { status } : {}),
        ...(search ? { search } : {}),
        page,
        limit,
      };

      const paged =
        typeof apiKeyStore.listPortalJobsPaginated === "function"
          ? await apiKeyStore.listPortalJobsPaginated(filter)
          : (() => null)();

      const jobsList = paged ? paged.jobs : await apiKeyStore.listPortalJobs(filter);
      const total = paged ? paged.total : jobsList.length;
      const currentPage = paged ? paged.page : page;
      const totalPages = paged ? paged.totalPages : Math.max(1, Math.ceil(total / limit));

      const enriched = jobsList.map((job) => ({
        ...job,
        progress: job.status === "processing" ? (jobQueue.getProgress?.(job.job_id) ?? null) : null,
      }));
      res.status(200).json({
        jobs: enriched,
        pagination: {
          page: currentPage,
          limit,
          total,
          total_pages: totalPages,
          has_prev: currentPage > 1,
          has_next: currentPage < totalPages,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/v1/portal/events -> SSE báo ngay khi job được tạo, đổi tiến độ hoặc kết thúc.
  // Admin nhận sự kiện của mọi job, người khác chỉ nhận job của mình.
  router.get("/events", (req, res) => {
    const user = (req as AuthenticatedRequest).portalUser!;
    const seesAll = user.role === "admin";

    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    const cleanup = () => {
      clearInterval(heartbeat);
      clearTimeout(maxAge);
      unsubscribe();
      if (!res.writableEnded) res.end();
    };
    const unsubscribe = subscribeJobEvents({
      onJob: ({ event, ownerUserId }) => {
        if (!seesAll && ownerUserId !== user.user_id) return;
        res.write(`event: job\ndata: ${JSON.stringify(event)}\n\n`);
      },
      onClose: () => cleanup(),
    });
    const heartbeat = setInterval(() => res.write(": heartbeat\n\n"), 15_000);
    heartbeat.unref?.();
    const maxAge = setTimeout(cleanup, EVENT_STREAM_MAX_AGE_MS);
    maxAge.unref?.();
    res.on("close", cleanup);

    // Gửi sau khi đã đăng ký nghe: client thấy dòng này thì không bỏ lỡ sự kiện nào nữa
    res.write(": connected\n\n");
  });

  const authorizeJobAccess = async (
    req: Parameters<RequestHandler>[0],
    res: Parameters<RequestHandler>[1]
  ) => {
    const user = (req as AuthenticatedRequest).portalUser!;
    const jobId = String(req.params.job_id ?? "");
    const job = await jobStore.get(jobId);
    if (!job) {
      res.status(404).json({ error: { code: "JOB_NOT_FOUND", message: "Job not found" } });
      return null;
    }

    const owner = job.owner_user_id ?? (job.metadata?.owner_user_id as string | undefined) ?? null;
    if (user.role !== "admin" && owner !== user.user_id) {
      const keyMatched = await hasProofOfJobApiKey(req.header("x-api-key"), job, apiKeyStore);
      if (!keyMatched) {
        res.status(404).json({ error: { code: "JOB_NOT_FOUND", message: "Job not found" } });
        return null;
      }
    }

    return { jobId, job };
  };

  // GET /api/v1/portal/jobs/:job_id -> Xem chi tiết job (kèm kiểm tra quyền sở hữu / admin / viewer)
  router.get("/jobs/:job_id", async (req, res, next) => {
    try {
      const authorized = await authorizeJobAccess(req, res);
      if (!authorized) return;
      const { job } = authorized;

      res.status(200).json({
        job,
        progress: job.status === "processing" ? (jobQueue.getProgress?.(job.job_id) ?? null) : null,
      });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/v1/portal/jobs/:job_id/logs -> Lấy snapshot log JSON theo ?after_seq= (dùng cho nạp tức thì & dự phòng khi proxy/AV giữ buffer SSE)
  router.get("/jobs/:job_id/logs", async (req, res, next) => {
    try {
      const authorized = await authorizeJobAccess(req, res);
      if (!authorized) return;

      const afterSeq = Math.max(0, Math.floor(Number(req.query.after_seq) || 0));
      const history = await getJobLogHistory(authorized.jobId);
      const logs = afterSeq > 0 ? history.filter((entry) => entry.seq > afterSeq) : history;
      const lastSeq = history.length > 0 ? history[history.length - 1]!.seq : afterSeq;

      res.status(200).json({
        job_id: authorized.jobId,
        status: authorized.job.status,
        logs,
        last_seq: lastSeq,
      });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/v1/portal/jobs/:job_id/logs/stream -> SSE live stream logs + replay lịch sử log theo job
  router.get("/jobs/:job_id/logs/stream", async (req, res, next) => {
    try {
      const authorized = await authorizeJobAccess(req, res);
      if (!authorized) return;
      const { jobId, job } = authorized;

      res.status(200);
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders?.();
      // Đẩy ngay 1 frame comment để trình duyệt/proxy nhận chunk đầu tiên tức thì, không kẹt ở trạng thái "Đang kết nối..."
      res.write(": connected\n\n");

      const writeEvent = (eventName: string, data: unknown) => {
        if (res.writableEnded) return;
        res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
      };

      let closed = false;
      let replaying = true;
      let lastSentSeq = 0;
      const queuedLive: Array<{ type: "log"; entry: Awaited<ReturnType<typeof getJobLogHistory>>[number] } | { type: "end"; status: string }> = [];

      let heartbeat: ReturnType<typeof setInterval> | null = null;
      let unsubscribe: (() => void) | null = null;

      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (heartbeat) clearInterval(heartbeat);
        unsubscribe?.();
        if (!res.writableEnded) {
          res.end();
        }
      };

      // Đăng ký lắng nghe TRƯỚC khi đọc lịch sử bất đồng bộ để không rơi dòng log nào trong khe hở await
      if (job.status === "processing") {
        unsubscribe = subscribeJobLogs(jobId, {
          onLog: (entry) => {
            if (closed) return;
            if (replaying) {
              queuedLive.push({ type: "log", entry });
              return;
            }
            if (entry.seq <= lastSentSeq) return;
            lastSentSeq = entry.seq;
            writeEvent("log", entry);
          },
          onEnd: (endEvt) => {
            if (closed) return;
            if (replaying) {
              queuedLive.push({ type: "end", status: endEvt.status });
              return;
            }
            writeEvent("end", endEvt);
            cleanup();
          },
        });
      }

      const history = await getJobLogHistory(jobId);
      if (closed) return;

      for (const entry of history) {
        writeEvent("log", entry);
        if (entry.seq > lastSentSeq) lastSentSeq = entry.seq;
      }

      // Nếu job đã hoàn tất hoặc thất bại thì phát sự kiện end và đóng kết nối ngay sau khi replay xong
      if (job.status !== "processing") {
        writeEvent("end", { status: job.status });
        cleanup();
        return;
      }

      replaying = false;
      for (const item of queuedLive) {
        if (closed) return;
        if (item.type === "log") {
          if (item.entry.seq <= lastSentSeq) continue;
          lastSentSeq = item.entry.seq;
          writeEvent("log", item.entry);
        } else {
          writeEvent("end", { status: item.status });
          cleanup();
          return;
        }
      }

      heartbeat = setInterval(() => {
        if (!res.writableEnded) {
          res.write(": heartbeat\n\n");
        }
      }, 15_000);
      heartbeat.unref?.();

      req.on("close", cleanup);
      res.on("close", cleanup);
    } catch (err) {
      next(err);
    }
  });

  // GET /api/v1/portal/admin/users -> Danh sách người dùng (chỉ Admin)
  router.get("/admin/users", requirePortalRoles("admin"), async (_req, res, next) => {
    try {
      const [users, keys] = await Promise.all([apiKeyStore.listProfiles(), apiKeyStore.listKeys({})]);
      const keyCounts = new Map<string, number>();
      for (const k of keys) {
        if (k.is_active && !k.revoked_at) {
          keyCounts.set(k.owner_user_id, (keyCounts.get(k.owner_user_id) ?? 0) + 1);
        }
      }
      res.status(200).json({
        users: users.map((u) => ({
          ...u,
          active_keys_count: keyCounts.get(u.user_id) ?? 0,
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  // PATCH /api/v1/portal/admin/users/:user_id -> Đổi role hoặc khóa/mở tài khoản (chỉ Admin)
  router.patch("/admin/users/:user_id", requirePortalRoles("admin"), async (req, res, next) => {
    try {
      const actor = (req as AuthenticatedRequest).portalUser!;
      const targetUserId = String(req.params.user_id ?? "");
      const parsed = updateUserSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: {
            code: "INVALID_INPUT",
            message: parsed.error.issues[0]?.message ?? "Invalid user update payload",
          },
        });
        return;
      }

      if (targetUserId === actor.user_id && parsed.data.is_active === false) {
        res.status(400).json({
          error: { code: "INVALID_INPUT", message: "Cannot disable your own admin account" },
        });
        return;
      }

      const updated = await apiKeyStore.updateProfile(targetUserId, parsed.data);
      if (!updated) {
        res.status(404).json({ error: { code: "USER_NOT_FOUND", message: "User not found" } });
        return;
      }

      await apiKeyStore.recordAuditLog({
        actorUserId: actor.user_id,
        actorEmail: actor.email,
        action: "user.updated",
        targetType: "user",
        targetId: targetUserId,
        details: parsed.data,
      });

      res.status(200).json({ user: updated });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/v1/portal/admin/audit-logs -> Nhật ký kiểm toán (chỉ Admin)
  router.get(
    "/admin/audit-logs",
    requirePortalRoles("admin"),
    async (req, res, next) => {
      try {
        const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
        const logs = await apiKeyStore.listAuditLogs(limit);
        res.status(200).json({ logs });
      } catch (err) {
        next(err);
      }
    }
  );

  return router;
}
