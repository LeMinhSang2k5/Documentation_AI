import crypto from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  ApiKeyRecord,
  ApiKeyScope,
  ApiKeyType,
  JobRecord,
  PortalAuditLog,
  PortalProfile,
  PortalUsageOverview,
  PortalUserRole,
  PublicApiKeyRecord,
} from "../types/index.js";

const PROFILES_TABLE = "portal_profiles";
const API_KEYS_TABLE = "api_keys";
const AUDIT_LOGS_TABLE = "portal_audit_logs";
const JOBS_TABLE = "doc_jobs";

const KEY_CACHE_TTL_MS = 30_000;
const TOUCH_THROTTLE_MS = 60_000;

export const KEY_TYPE_DEFAULTS: Record<
  ApiKeyType,
  { prefix: string; scopes: ApiKeyScope[]; rateLimitPerMin: number; dailyJobQuota: number }
> = {
  service: {
    prefix: "docai_live_",
    scopes: ["docs:analyze", "docs:read"],
    rateLimitPerMin: 20,
    dailyJobQuota: 100,
  },
  sandbox: {
    prefix: "docai_test_",
    scopes: ["docs:analyze", "docs:read"],
    rateLimitPerMin: 6,
    dailyJobQuota: 10,
  },
  readonly: {
    prefix: "docai_ro_",
    scopes: ["docs:read"],
    rateLimitPerMin: 60,
    dailyJobQuota: 0,
  },
};

export function hashApiKey(rawKey: string): string {
  return crypto.createHash("sha256").update(rawKey, "utf8").digest("hex");
}

export function generateRawApiKey(keyType: ApiKeyType): {
  rawKey: string;
  keyPrefix: string;
  keyHash: string;
} {
  const cfg = KEY_TYPE_DEFAULTS[keyType];
  const rawKey = `${cfg.prefix}${crypto.randomBytes(24).toString("hex")}`;
  return {
    rawKey,
    keyPrefix: rawKey.slice(0, cfg.prefix.length + 8),
    keyHash: hashApiKey(rawKey),
  };
}

export function toPublicApiKey(record: ApiKeyRecord): PublicApiKeyRecord {
  const { key_hash: _hash, ...rest } = record;
  return rest;
}

export interface CreateApiKeyInput {
  ownerUserId: string;
  name: string;
  keyType: ApiKeyType;
  scopes?: ApiKeyScope[];
  rateLimitPerMin?: number;
  dailyJobQuota?: number;
  expiresAt?: string | null;
}

export interface UpdateApiKeyInput {
  name?: string;
  is_active?: boolean;
  rate_limit_per_min?: number;
  daily_job_quota?: number;
  expires_at?: string | null;
}

export interface PortalJobsFilter {
  ownerUserId?: string;
  status?: string;
  search?: string;
  page?: number;
  limit?: number;
}

export interface PaginatedPortalJobs {
  jobs: JobRecord[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface ApiKeyStore {
  findActiveByHash(keyHash: string): Promise<ApiKeyRecord | null>;
  touchLastUsed(keyId: string): void;
  countJobsTodayForKey(keyId: string): Promise<number>;
  createKey(input: CreateApiKeyInput): Promise<{ record: PublicApiKeyRecord; rawKey: string }>;
  listKeys(options?: { ownerUserId?: string }): Promise<PublicApiKeyRecord[]>;
  getKeyById(id: string): Promise<ApiKeyRecord | null>;
  updateKey(id: string, patch: UpdateApiKeyInput): Promise<PublicApiKeyRecord | null>;
  revokeKey(id: string): Promise<PublicApiKeyRecord | null>;
  rotateKey(id: string): Promise<{ record: PublicApiKeyRecord; rawKey: string } | null>;
  ensureProfile(userId: string, email: string, fullName?: string): Promise<PortalProfile>;
  listProfiles(): Promise<PortalProfile[]>;
  updateProfile(
    userId: string,
    patch: { role?: PortalUserRole; is_active?: boolean; full_name?: string }
  ): Promise<PortalProfile | null>;
  recordAuditLog(entry: {
    actorUserId: string | null;
    actorEmail: string;
    action: string;
    targetType: string;
    targetId: string;
    details?: Record<string, unknown>;
  }): Promise<void>;
  listAuditLogs(limit?: number): Promise<PortalAuditLog[]>;
  listPortalJobs(filter?: PortalJobsFilter): Promise<JobRecord[]>;
  listPortalJobsPaginated?(filter?: PortalJobsFilter): Promise<PaginatedPortalJobs>;
  getUsageOverview(ownerUserId?: string): Promise<PortalUsageOverview>;
}

function getAdminEmailSet(): Set<string> {
  const raw = process.env.PORTAL_ADMIN_EMAILS ?? "";
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

function isKeyCurrentlyValid(record: ApiKeyRecord, nowMs: number = Date.now()): boolean {
  if (!record.is_active || record.revoked_at) return false;
  if (record.expires_at) {
    const expMs = Date.parse(record.expires_at);
    if (Number.isFinite(expMs) && expMs <= nowMs) return false;
  }
  return true;
}

function startOfUtcDayIso(now: Date = new Date()): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
}

export class SupabaseApiKeyStore implements ApiKeyStore {
  private readonly cacheByHash = new Map<string, { record: ApiKeyRecord | null; cachedAt: number }>();
  private readonly lastTouchByKeyId = new Map<string, number>();

  constructor(private readonly supabase: SupabaseClient) {}

  private invalidateCacheForId(id: string): void {
    for (const [hash, entry] of this.cacheByHash.entries()) {
      if (entry.record?.id === id) {
        this.cacheByHash.delete(hash);
      }
    }
  }

  async findActiveByHash(keyHash: string): Promise<ApiKeyRecord | null> {
    const now = Date.now();
    const cached = this.cacheByHash.get(keyHash);
    if (cached && now - cached.cachedAt < KEY_CACHE_TTL_MS) {
      return cached.record && isKeyCurrentlyValid(cached.record, now) ? cached.record : null;
    }

    const { data, error } = await this.supabase
      .from(API_KEYS_TABLE)
      .select("*")
      .eq("key_hash", keyHash)
      .maybeSingle();

    if (error) {
      return null;
    }

    const record = (data as ApiKeyRecord | null) ?? null;
    this.cacheByHash.set(keyHash, { record, cachedAt: now });
    return record && isKeyCurrentlyValid(record, now) ? record : null;
  }

  touchLastUsed(keyId: string): void {
    const now = Date.now();
    const prev = this.lastTouchByKeyId.get(keyId) ?? 0;
    if (now - prev < TOUCH_THROTTLE_MS) return;
    this.lastTouchByKeyId.set(keyId, now);
    void this.supabase
      .from(API_KEYS_TABLE)
      .update({ last_used_at: new Date(now).toISOString() })
      .eq("id", keyId);
  }

  async countJobsTodayForKey(keyId: string): Promise<number> {
    const dayStart = startOfUtcDayIso();
    const { data, error } = await this.supabase
      .from(JOBS_TABLE)
      .select("job_id, metadata, created_at")
      .gte("created_at", dayStart)
      .limit(500);

    if (error || !Array.isArray(data)) {
      return 0;
    }

    return data.filter((row) => {
      const rec = row as { api_key_id?: string | null; metadata?: Record<string, unknown> };
      return rec.api_key_id === keyId || rec.metadata?.api_key_id === keyId;
    }).length;
  }

  async createKey(
    input: CreateApiKeyInput
  ): Promise<{ record: PublicApiKeyRecord; rawKey: string }> {
    const defaults = KEY_TYPE_DEFAULTS[input.keyType];
    const { rawKey, keyPrefix, keyHash } = generateRawApiKey(input.keyType);

    const { data, error } = await this.supabase
      .from(API_KEYS_TABLE)
      .insert({
        owner_user_id: input.ownerUserId,
        name: input.name.trim(),
        key_prefix: keyPrefix,
        key_hash: keyHash,
        key_type: input.keyType,
        scopes: input.scopes ?? defaults.scopes,
        rate_limit_per_min: input.rateLimitPerMin ?? defaults.rateLimitPerMin,
        daily_job_quota: input.dailyJobQuota ?? defaults.dailyJobQuota,
        is_active: true,
        expires_at: input.expiresAt ?? null,
      })
      .select("*")
      .single();

    if (error || !data) {
      throw new Error(`Failed to create API key: ${error?.message ?? "No row returned"}`);
    }

    const record = data as ApiKeyRecord;
    this.cacheByHash.set(keyHash, { record, cachedAt: Date.now() });
    return { record: toPublicApiKey(record), rawKey };
  }

  async listKeys(options: { ownerUserId?: string } = {}): Promise<PublicApiKeyRecord[]> {
    let query = this.supabase
      .from(API_KEYS_TABLE)
      .select("*")
      .order("created_at", { ascending: false })
      .limit(200);

    if (options.ownerUserId) {
      query = query.eq("owner_user_id", options.ownerUserId);
    }

    const { data, error } = await query;
    if (error || !Array.isArray(data)) {
      throw new Error(`Failed to list API keys: ${error?.message ?? "Unknown error"}`);
    }

    return (data as ApiKeyRecord[]).map(toPublicApiKey);
  }

  async getKeyById(id: string): Promise<ApiKeyRecord | null> {
    const { data, error } = await this.supabase
      .from(API_KEYS_TABLE)
      .select("*")
      .eq("id", id)
      .maybeSingle();

    if (error || !data) return null;
    return data as ApiKeyRecord;
  }

  async updateKey(id: string, patch: UpdateApiKeyInput): Promise<PublicApiKeyRecord | null> {
    const { data, error } = await this.supabase
      .from(API_KEYS_TABLE)
      .update({
        ...patch,
        updated_at: new Date().toISOString(),
      })
      .eq("id", id)
      .select("*")
      .maybeSingle();

    if (error || !data) return null;
    this.invalidateCacheForId(id);
    return toPublicApiKey(data as ApiKeyRecord);
  }

  async revokeKey(id: string): Promise<PublicApiKeyRecord | null> {
    const nowIso = new Date().toISOString();
    const { data, error } = await this.supabase
      .from(API_KEYS_TABLE)
      .update({
        is_active: false,
        revoked_at: nowIso,
        updated_at: nowIso,
      })
      .eq("id", id)
      .select("*")
      .maybeSingle();

    if (error || !data) return null;
    this.invalidateCacheForId(id);
    return toPublicApiKey(data as ApiKeyRecord);
  }

  async rotateKey(id: string): Promise<{ record: PublicApiKeyRecord; rawKey: string } | null> {
    const existing = await this.getKeyById(id);
    if (!existing) return null;

    const created = await this.createKey({
      ownerUserId: existing.owner_user_id,
      name: existing.name,
      keyType: existing.key_type,
      scopes: existing.scopes,
      rateLimitPerMin: existing.rate_limit_per_min,
      dailyJobQuota: existing.daily_job_quota,
      expiresAt: existing.expires_at,
    });

    await this.revokeKey(id);
    return created;
  }

  async ensureProfile(
    userId: string,
    email: string,
    fullName?: string
  ): Promise<PortalProfile> {
    const { data: existing } = await this.supabase
      .from(PROFILES_TABLE)
      .select("*")
      .eq("user_id", userId)
      .maybeSingle();

    const adminEmails = getAdminEmailSet();
    const normalizedEmail = email.trim().toLowerCase();

    if (existing) {
      const profile = existing as PortalProfile;
      if (profile.role !== "admin") {
        let shouldPromoteAdmin = adminEmails.has(normalizedEmail);
        if (!shouldPromoteAdmin) {
          // Trường hợp trigger SQL tạo sẵn user đầu tiên là `viewer` khi hệ thống chưa có Admin nào
          const { data: allProfiles } = await this.supabase
            .from(PROFILES_TABLE)
            .select("user_id, role")
            .limit(2);
          if (
            Array.isArray(allProfiles) &&
            allProfiles.length === 1 &&
            (allProfiles[0] as { user_id: string }).user_id === userId
          ) {
            shouldPromoteAdmin = true;
          }
        }
        if (shouldPromoteAdmin) {
          const promoted = await this.updateProfile(userId, { role: "admin" });
          if (promoted) return promoted;
        }
      }
      return profile;
    }

    // Tự động phong `admin` nếu nằm trong PORTAL_ADMIN_EMAILS hoặc là tài khoản đầu tiên của Portal;
    // mọi tài khoản đăng ký mới khác mặc định nhận `viewer` (least privilege, chờ Admin nâng quyền)
    let defaultRole: PortalUserRole = adminEmails.has(normalizedEmail) ? "admin" : "viewer";
    if (defaultRole !== "admin") {
      const { data: anyProfiles } = await this.supabase
        .from(PROFILES_TABLE)
        .select("user_id")
        .limit(1);
      if (Array.isArray(anyProfiles) && anyProfiles.length === 0) {
        defaultRole = "admin";
      }
    }

    const { data: created, error } = await this.supabase
      .from(PROFILES_TABLE)
      .insert({
        user_id: userId,
        email: normalizedEmail,
        full_name: (fullName ?? normalizedEmail.split("@")[0] ?? "Developer").trim(),
        role: defaultRole,
        is_active: true,
      })
      .select("*")
      .single();

    if (error || !created) {
      throw new Error(`Failed to initialize portal profile: ${error?.message ?? "Unknown error"}`);
    }

    return created as PortalProfile;
  }

  async listProfiles(): Promise<PortalProfile[]> {
    const { data, error } = await this.supabase
      .from(PROFILES_TABLE)
      .select("*")
      .order("created_at", { ascending: false })
      .limit(200);

    if (error || !Array.isArray(data)) {
      throw new Error(`Failed to list portal profiles: ${error?.message ?? "Unknown error"}`);
    }
    return data as PortalProfile[];
  }

  async updateProfile(
    userId: string,
    patch: { role?: PortalUserRole; is_active?: boolean; full_name?: string }
  ): Promise<PortalProfile | null> {
    const { data, error } = await this.supabase
      .from(PROFILES_TABLE)
      .update({
        ...patch,
        updated_at: new Date().toISOString(),
      })
      .eq("user_id", userId)
      .select("*")
      .maybeSingle();

    if (error || !data) return null;
    return data as PortalProfile;
  }

  async recordAuditLog(entry: {
    actorUserId: string | null;
    actorEmail: string;
    action: string;
    targetType: string;
    targetId: string;
    details?: Record<string, unknown>;
  }): Promise<void> {
    await this.supabase.from(AUDIT_LOGS_TABLE).insert({
      actor_user_id: entry.actorUserId,
      actor_email: entry.actorEmail,
      action: entry.action,
      target_type: entry.targetType,
      target_id: entry.targetId,
      details: entry.details ?? {},
    });
  }

  async listAuditLogs(limit: number = 50): Promise<PortalAuditLog[]> {
    const safeLimit = Math.min(200, Math.max(1, limit));
    const { data, error } = await this.supabase
      .from(AUDIT_LOGS_TABLE)
      .select("*")
      .order("created_at", { ascending: false })
      .limit(safeLimit);

    if (error || !Array.isArray(data)) return [];
    return data as PortalAuditLog[];
  }

  async listPortalJobsPaginated(filter: PortalJobsFilter = {}): Promise<PaginatedPortalJobs> {
    const safeLimit = Math.min(200, Math.max(1, Math.floor(filter.limit ?? 15)));
    const requestedPage = Math.max(1, Math.floor(filter.page ?? 1));
    const searchQuery = (filter.search ?? "").trim().toLowerCase();

    let query = this.supabase
      .from(JOBS_TABLE)
      .select(
        "job_id, repo_url, branch, commit_sha, changed_files, status, result_path, metadata, error, created_at, updated_at"
      );

    if (
      filter.status &&
      (filter.status === "processing" || filter.status === "done" || filter.status === "failed")
    ) {
      query = query.eq("status", filter.status);
    }

    const { data, error } = await query
      .order("created_at", { ascending: false })
      .limit(1000);

    if (error || !Array.isArray(data)) {
      return {
        jobs: [],
        total: 0,
        page: 1,
        limit: safeLimit,
        totalPages: 1,
      };
    }

    const filtered = (data as JobRecord[]).filter((job) => {
      if (filter.status && job.status !== filter.status) return false;
      if (filter.ownerUserId) {
        const owner = job.owner_user_id ?? (job.metadata?.owner_user_id as string | undefined);
        if (owner !== filter.ownerUserId) return false;
      }
      if (searchQuery) {
        const keyName =
          typeof job.metadata?.api_key_name === "string" ? job.metadata.api_key_name : "";
        const errCode = job.error?.code ?? "";
        const haystack = [
          job.job_id,
          job.repo_url,
          job.branch,
          job.commit_sha ?? "",
          keyName,
          errCode,
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(searchQuery)) return false;
      }
      return true;
    });

    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / safeLimit));
    const page = Math.min(requestedPage, totalPages);
    const offset = (page - 1) * safeLimit;

    return {
      jobs: filtered.slice(offset, offset + safeLimit),
      total,
      page,
      limit: safeLimit,
      totalPages,
    };
  }

  async listPortalJobs(filter: PortalJobsFilter = {}): Promise<JobRecord[]> {
    const result = await this.listPortalJobsPaginated({
      ...filter,
      page: filter.page ?? 1,
      limit: filter.limit ?? 50,
    });
    return result.jobs;
  }

  async getUsageOverview(ownerUserId?: string): Promise<PortalUsageOverview> {
    const [jobs, keys] = await Promise.all([
      this.listPortalJobs({ ...(ownerUserId ? { ownerUserId } : {}), limit: 200 }),
      this.listKeys(ownerUserId ? { ownerUserId } : {}),
    ]);

    const todayStr = new Date().toISOString().slice(0, 10);
    const dayBuckets = new Map<string, { total: number; done: number; failed: number; tokens: number }>();
    for (let i = 6; i >= 0; i--) {
      const d = new Date(Date.now() - i * 86_400_000).toISOString().slice(0, 10);
      dayBuckets.set(d, { total: 0, done: 0, failed: 0, tokens: 0 });
    }

    let doneJobs = 0;
    let failedJobs = 0;
    let processingJobs = 0;
    let totalTokens = 0;
    let hallucinationSum = 0;
    let hallucinationCount = 0;
    let mermaidSum = 0;
    let mermaidCount = 0;
    let dailyJobsToday = 0;

    for (const job of jobs) {
      if (job.status === "done") doneJobs += 1;
      else if (job.status === "failed") failedJobs += 1;
      else processingJobs += 1;

      const tokens = Number(job.metadata?.total_tokens ?? 0);
      if (Number.isFinite(tokens) && tokens > 0) totalTokens += tokens;

      const hal = job.metadata?.hallucination_rate_percent;
      if (typeof hal === "number" && Number.isFinite(hal)) {
        hallucinationSum += hal;
        hallucinationCount += 1;
      }

      const mer = job.metadata?.mermaid_valid_percent;
      if (typeof mer === "number" && Number.isFinite(mer)) {
        mermaidSum += mer;
        mermaidCount += 1;
      }

      const dayKey = String(job.created_at ?? "").slice(0, 10);
      if (dayKey === todayStr) dailyJobsToday += 1;
      const bucket = dayBuckets.get(dayKey);
      if (bucket) {
        bucket.total += 1;
        if (job.status === "done") bucket.done += 1;
        if (job.status === "failed") bucket.failed += 1;
        if (Number.isFinite(tokens) && tokens > 0) bucket.tokens += tokens;
      }
    }

    const activeApiKeys = keys.filter(
      (k) => k.is_active && !k.revoked_at && (!k.expires_at || Date.parse(k.expires_at) > Date.now())
    ).length;

    return {
      total_jobs: jobs.length,
      done_jobs: doneJobs,
      failed_jobs: failedJobs,
      processing_jobs: processingJobs,
      total_tokens: totalTokens,
      avg_hallucination_rate:
        hallucinationCount > 0 ? Number((hallucinationSum / hallucinationCount).toFixed(2)) : 0,
      avg_mermaid_valid_rate:
        mermaidCount > 0 ? Number((mermaidSum / mermaidCount).toFixed(2)) : 100,
      active_api_keys: activeApiKeys,
      daily_jobs_today: dailyJobsToday,
      daily_trend: [...dayBuckets.entries()].map(([date, stats]) => ({ date, ...stats })),
    };
  }
}
