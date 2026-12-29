import crypto from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { JobQueue } from "../../../src/api/jobQueue.js";
import type { PortalJwtVerifier } from "../../../src/api/portalRoutes.js";
import { createApp } from "../../../src/index.js";
import {
  generateRawApiKey,
  hashApiKey,
  SupabaseApiKeyStore,
} from "../../../src/storage/apiKeyStore.js";
import type { JobStore } from "../../../src/storage/jobStore.js";
import type {
  ApiKeyRecord,
  JobPatch,
  JobRecord,
  NewJobRecord,
  PortalAuditLog,
  PortalProfile,
} from "../../../src/types/index.js";

function createInMemoryPortalSupabase() {
  const profiles = new Map<string, PortalProfile>();
  const apiKeys = new Map<string, ApiKeyRecord>();
  const auditLogs: PortalAuditLog[] = [];
  const jobs = new Map<string, JobRecord>();
  let auditSeq = 1;

  const client = {
    from(table: string) {
      const selectFromRows = (rowsArr: Array<Record<string, unknown>>) => {
        const filters: Array<(r: Record<string, unknown>) => boolean> = [];
        let limitCount = 500;
        let orderDesc = false;
        let orderCol: string | null = null;

        const execute = () => {
          let out = rowsArr.filter((r) => filters.every((fn) => fn(r)));
          if (orderCol) {
            const col = orderCol;
            out = [...out].sort((a, b) => {
              const av = String(a[col] ?? "");
              const bv = String(b[col] ?? "");
              return orderDesc ? bv.localeCompare(av) : av.localeCompare(bv);
            });
          }
          return out.slice(0, limitCount).map((r) => structuredClone(r));
        };

        const builder: Record<string, unknown> = {
          eq(col: string, val: unknown) {
            filters.push((r) => r[col] === val);
            return builder;
          },
          gte(col: string, val: string) {
            filters.push((r) => String(r[col] ?? "") >= val);
            return builder;
          },
          order(col: string, opts?: { ascending?: boolean }) {
            orderCol = col;
            orderDesc = opts?.ascending === false;
            return builder;
          },
          limit(n: number) {
            limitCount = n;
            return builder;
          },
          async maybeSingle() {
            const found = execute()[0] ?? null;
            return { data: found, error: null };
          },
          async single() {
            const found = execute()[0] ?? null;
            return found
              ? { data: found, error: null }
              : { data: null, error: { message: "Not found" } };
          },
          then(resolve: (val: { data: unknown[]; error: null }) => void) {
            resolve({ data: execute(), error: null });
          },
        };
        return builder;
      };

      const getTableRows = (): Array<Record<string, unknown>> => {
        if (table === "portal_profiles") return [...profiles.values()] as unknown as Array<Record<string, unknown>>;
        if (table === "api_keys") return [...apiKeys.values()] as unknown as Array<Record<string, unknown>>;
        if (table === "portal_audit_logs") return [...auditLogs] as unknown as Array<Record<string, unknown>>;
        if (table === "doc_jobs") return [...jobs.values()] as unknown as Array<Record<string, unknown>>;
        return [];
      };

      return {
        select(_cols: string) {
          return selectFromRows(getTableRows());
        },
        insert(payload: Record<string, unknown>) {
          const now = new Date().toISOString();
          let inserted: Record<string, unknown>;
          if (table === "portal_profiles") {
            inserted = { created_at: now, updated_at: now, ...payload };
            profiles.set(String(inserted.user_id), structuredClone(inserted) as unknown as PortalProfile);
          } else if (table === "api_keys") {
            const id = crypto.randomUUID();
            inserted = {
              id,
              revoked_at: null,
              last_used_at: null,
              created_at: now,
              updated_at: now,
              ...payload,
            };
            apiKeys.set(id, structuredClone(inserted) as unknown as ApiKeyRecord);
          } else if (table === "portal_audit_logs") {
            inserted = { id: auditSeq++, created_at: now, ...payload };
            auditLogs.push(structuredClone(inserted) as unknown as PortalAuditLog);
          } else {
            inserted = { created_at: now, updated_at: now, ...payload };
            jobs.set(String(inserted.job_id), structuredClone(inserted) as unknown as JobRecord);
          }

          return {
            select(_cols: string) {
              return {
                async single() {
                  return { data: structuredClone(inserted), error: null };
                },
              };
            },
            then(resolve: (val: { data: unknown; error: null }) => void) {
              resolve({ data: structuredClone(inserted), error: null });
            },
          };
        },
        update(patch: Record<string, unknown>) {
          return {
            eq(col: string, val: unknown) {
              let updated: Record<string, unknown> | null = null;
              if (table === "api_keys") {
                const existing = apiKeys.get(String(val));
                if (existing) {
                  updated = { ...(existing as unknown as Record<string, unknown>), ...patch };
                  apiKeys.set(String(val), structuredClone(updated) as unknown as ApiKeyRecord);
                }
              } else if (table === "portal_profiles") {
                const existing = profiles.get(String(val));
                if (existing) {
                  updated = { ...(existing as unknown as Record<string, unknown>), ...patch };
                  profiles.set(String(val), structuredClone(updated) as unknown as PortalProfile);
                }
              }
              return {
                select(_cols: string) {
                  return {
                    async maybeSingle() {
                      return { data: updated ? structuredClone(updated) : null, error: null };
                    },
                  };
                },
                then(resolve: (val: { data: unknown; error: null }) => void) {
                  resolve({ data: updated ? structuredClone(updated) : null, error: null });
                },
              };
            },
          };
        },
      };
    },
  } as unknown as SupabaseClient;

  return { client, profiles, apiKeys, auditLogs, jobs };
}

class InMemoryJobStore implements JobStore {
  constructor(private readonly jobs: Map<string, JobRecord>) {}

  async create(job: NewJobRecord): Promise<JobRecord> {
    const now = new Date().toISOString();
    const rec: JobRecord = { ...job, created_at: now, updated_at: now };
    this.jobs.set(job.job_id, structuredClone(rec));
    return rec;
  }

  async get(jobId: string): Promise<JobRecord | null> {
    const rec = this.jobs.get(jobId);
    return rec ? structuredClone(rec) : null;
  }

  async update(jobId: string, patch: JobPatch): Promise<JobRecord> {
    const existing = this.jobs.get(jobId);
    if (!existing) throw new Error(`Missing job ${jobId}`);
    const updated: JobRecord = { ...existing, ...patch, updated_at: new Date().toISOString() };
    this.jobs.set(jobId, structuredClone(updated));
    return updated;
  }
}

describe("Developer Web Portal, Multi-Tenant API Keys (SHA-256) & RBAC", () => {
  const prevApiKey = process.env.API_KEY;
  const prevCors = process.env.PORTAL_CORS_ORIGINS;
  const prevAdmins = process.env.PORTAL_ADMIN_EMAILS;

  let db: ReturnType<typeof createInMemoryPortalSupabase>;
  let apiKeyStore: SupabaseApiKeyStore;
  let jobStore: InMemoryJobStore;
  let jobQueue: JobQueue;
  let verifyJwt: PortalJwtVerifier;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    process.env.API_KEY = "env-legacy-team22-secret";
    process.env.PORTAL_CORS_ORIGINS = "http://localhost:5173,https://portal.codedoc.dev";
    process.env.PORTAL_ADMIN_EMAILS = "admin@fpt.edu.vn";

    db = createInMemoryPortalSupabase();
    apiKeyStore = new SupabaseApiKeyStore(db.client);
    jobStore = new InMemoryJobStore(db.jobs);
    jobQueue = {
      enqueue: () => undefined,
      getProgress: () => null,
    };

    const tokenDirectory: Record<string, { id: string; email: string; fullName: string }> = {
      "jwt-admin": { id: "u-admin", email: "admin@fpt.edu.vn", fullName: "Binh Admin" },
      "jwt-dev-a": { id: "u-dev-a", email: "deva@team22.dev", fullName: "Dev A" },
      "jwt-dev-b": { id: "u-dev-b", email: "devb@other.dev", fullName: "Dev B" },
      "jwt-viewer": { id: "u-viewer", email: "mentor@fpt.edu.vn", fullName: "Mentor Viewer" },
    };

    verifyJwt = async (token: string) => tokenDirectory[token] ?? null;
    app = createApp(jobStore, jobQueue, { apiKeyStore, verifyPortalJwt: verifyJwt });
  });

  afterEach(() => {
    if (prevApiKey === undefined) delete process.env.API_KEY;
    else process.env.API_KEY = prevApiKey;
    if (prevCors === undefined) delete process.env.PORTAL_CORS_ORIGINS;
    else process.env.PORTAL_CORS_ORIGINS = prevCors;
    if (prevAdmins === undefined) delete process.env.PORTAL_ADMIN_EMAILS;
    else process.env.PORTAL_ADMIN_EMAILS = prevAdmins;
  });

  it("CORS Whitelist xử lý preflight OPTIONS cho Portal origin hợp lệ và bỏ qua origin lạ", async () => {
    const allowedRes = await request(app)
      .options("/api/v1/portal/me")
      .set("Origin", "http://localhost:5173");
    expect(allowedRes.status).toBe(204);
    expect(allowedRes.headers["access-control-allow-origin"]).toBe("http://localhost:5173");

    const blockedRes = await request(app)
      .options("/api/v1/portal/me")
      .set("Origin", "https://evil.example.com");
    expect(blockedRes.status).toBe(204);
    expect(blockedRes.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("generateRawApiKey & hashApiKey sinh prefix đúng chuẩn và băm SHA-256 64 ký tự", () => {
    const live = generateRawApiKey("service");
    const test = generateRawApiKey("sandbox");
    const ro = generateRawApiKey("readonly");

    expect(live.rawKey.startsWith("docai_live_")).toBe(true);
    expect(test.rawKey.startsWith("docai_test_")).toBe(true);
    expect(ro.rawKey.startsWith("docai_ro_")).toBe(true);
    expect(live.keyHash).toBe(hashApiKey(live.rawKey));
    expect(live.keyHash).toHaveLength(64);
  });

  it("Vòng đời API Key trên Portal (create show-once -> call /analyze -> BOLA isolation -> quota -> rotate -> revoke)", async () => {
    // 1. Khởi tạo profile Admin & Dev A & Dev B
    const adminMe = await request(app)
      .get("/api/v1/portal/me")
      .set("Authorization", "Bearer jwt-admin");
    expect(adminMe.status).toBe(200);
    expect(adminMe.body.profile.role).toBe("admin");

    const devAMe = await request(app)
      .get("/api/v1/portal/me")
      .set("Authorization", "Bearer jwt-dev-a");
    expect(devAMe.status).toBe(200);
    // Tài khoản mới đăng ký mặc định nhận `viewer` (least privilege) cho tới khi Admin nâng lên `developer`
    expect(devAMe.body.profile.role).toBe("viewer");

    const devBMe = await request(app)
      .get("/api/v1/portal/me")
      .set("Authorization", "Bearer jwt-dev-b");
    expect(devBMe.status).toBe(200);
    expect(devBMe.body.profile.role).toBe("viewer");

    // Admin duyệt nâng quyền Dev A & Dev B lên `developer`
    await request(app)
      .patch("/api/v1/portal/admin/users/u-dev-a")
      .set("Authorization", "Bearer jwt-admin")
      .send({ role: "developer" });
    await request(app)
      .patch("/api/v1/portal/admin/users/u-dev-b")
      .set("Authorization", "Bearer jwt-admin")
      .send({ role: "developer" });

    // Developer không được tạo key loại `service` (chỉ Admin được phép)
    const forbiddenService = await request(app)
      .post("/api/v1/portal/keys")
      .set("Authorization", "Bearer jwt-dev-a")
      .send({ name: "Unauthorized Service", key_type: "service" });
    expect(forbiddenService.status).toBe(403);

    // 2. Dev A tạo sandbox key và readonly key
    const createSandbox = await request(app)
      .post("/api/v1/portal/keys")
      .set("Authorization", "Bearer jwt-dev-a")
      .send({ name: "Dev A Sandbox", key_type: "sandbox" });
    expect(createSandbox.status).toBe(201);
    const devASandboxRawKey = createSandbox.body.raw_key as string;
    const devASandboxId = createSandbox.body.key.id as string;
    expect(devASandboxRawKey.startsWith("docai_test_")).toBe(true);
    expect(createSandbox.body.key.key_hash).toBeUndefined();

    // Admin hạ daily_job_quota của Dev A xuống 1 để test chặn hạn mức ngày
    const updateQuota = await request(app)
      .patch(`/api/v1/portal/keys/${devASandboxId}`)
      .set("Authorization", "Bearer jwt-admin")
      .send({ daily_job_quota: 1, name: "Dev A Sandbox Limited" });
    expect(updateQuota.status).toBe(200);
    expect(updateQuota.body.key.daily_job_quota).toBe(1);

    const createReadonly = await request(app)
      .post("/api/v1/portal/keys")
      .set("Authorization", "Bearer jwt-dev-a")
      .send({ name: "Dev A ReadOnly", key_type: "readonly" });
    expect(createReadonly.status).toBe(201);
    const devARoKey = createReadonly.body.raw_key as string;

    // 3. Key `readonly` gọi POST /analyze bị chặn 403 INSUFFICIENT_SCOPE
    const roAnalyze = await request(app)
      .post("/api/v1/docs/analyze")
      .set("X-API-Key", devARoKey)
      .send({ repo_url: "https://github.com/example/demo-ro" });
    expect(roAnalyze.status).toBe(403);
    expect(roAnalyze.body.error.code).toBe("INSUFFICIENT_SCOPE");

    // 4. Dev A dùng sandbox key tạo job 1 thành công (202), job 2 chạm DAILY_QUOTA_EXCEEDED (429)
    const jobRes1 = await request(app)
      .post("/api/v1/docs/analyze")
      .set("X-API-Key", devASandboxRawKey)
      .send({ repo_url: "https://github.com/example/demo-tenant-a" });
    expect(jobRes1.status).toBe(202);
    const tenantAJobId = jobRes1.body.job_id as string;

    const jobRes2 = await request(app)
      .post("/api/v1/docs/analyze")
      .set("X-API-Key", devASandboxRawKey)
      .send({ repo_url: "https://github.com/example/demo-tenant-a-2" });
    expect(jobRes2.status).toBe(429);
    expect(jobRes2.body.error.code).toBe("DAILY_QUOTA_EXCEEDED");

    // 5. Dev B tạo key riêng và thử đọc trộm job của Dev A -> bị chặn 404 (Anti-BOLA/IDOR)
    const createDevBKey = await request(app)
      .post("/api/v1/portal/keys")
      .set("Authorization", "Bearer jwt-dev-b")
      .send({ name: "Dev B Key", key_type: "sandbox" });
    expect(createDevBKey.status).toBe(201);
    const devBRawKey = createDevBKey.body.raw_key as string;

    const crossTenantGet = await request(app)
      .get(`/api/v1/docs/jobs/${tenantAJobId}`)
      .set("X-API-Key", devBRawKey);
    expect(crossTenantGet.status).toBe(404);

    // Nhưng chính chủ Dev A (dùng readonly key của mình) vẫn đọc được job của mình
    const ownGet = await request(app)
      .get(`/api/v1/docs/jobs/${tenantAJobId}`)
      .set("X-API-Key", devARoKey);
    expect(ownGet.status).toBe(200);
    expect(ownGet.body.job_id).toBe(tenantAJobId);

    // 6. Xoay khóa (Rotate): khóa cũ lập tức 401, khóa mới chạy được ngay
    const rotated = await request(app)
      .post(`/api/v1/portal/keys/${devASandboxId}/rotate`)
      .set("Authorization", "Bearer jwt-dev-a");
    expect(rotated.status).toBe(201);
    const rotatedRawKey = rotated.body.raw_key as string;
    const rotatedId = rotated.body.key.id as string;

    const oldKeyCheck = await request(app)
      .get(`/api/v1/docs/jobs/${tenantAJobId}`)
      .set("X-API-Key", devASandboxRawKey);
    expect(oldKeyCheck.status).toBe(401);

    const newKeyCheck = await request(app)
      .get(`/api/v1/docs/jobs/${tenantAJobId}`)
      .set("X-API-Key", rotatedRawKey);
    expect(newKeyCheck.status).toBe(200);

    // 7. Thu hồi (Revoke) khóa mới -> 401 ngay lập tức
    const revokeRes = await request(app)
      .delete(`/api/v1/portal/keys/${rotatedId}`)
      .set("Authorization", "Bearer jwt-dev-a");
    expect(revokeRes.status).toBe(200);

    const revokedCheck = await request(app)
      .get(`/api/v1/docs/jobs/${tenantAJobId}`)
      .set("X-API-Key", rotatedRawKey);
    expect(revokedCheck.status).toBe(401);

    // 8. Legacy env API_KEY của Nhóm 2.2 vẫn hoạt động 100% không bị ảnh hưởng
    const envKeyCheck = await request(app)
      .get(`/api/v1/docs/jobs/${tenantAJobId}`)
      .set("X-API-Key", "env-legacy-team22-secret");
    expect(envKeyCheck.status).toBe(200);
  });

  it("Phân quyền RBAC Admin / Viewer / Developer, Dashboard Overview, Jobs & Audit Logs", async () => {
    // Khởi tạo admin, viewer và dev-a
    await request(app).get("/api/v1/portal/me").set("Authorization", "Bearer jwt-admin");
    await request(app).get("/api/v1/portal/me").set("Authorization", "Bearer jwt-dev-a");
    await request(app).get("/api/v1/portal/me").set("Authorization", "Bearer jwt-viewer");

    // Admin nâng dev-a lên `developer`; mentor@fpt.edu.vn giữ nguyên mặc định `viewer`
    const promoteDev = await request(app)
      .patch("/api/v1/portal/admin/users/u-dev-a")
      .set("Authorization", "Bearer jwt-admin")
      .send({ role: "developer" });
    expect(promoteDev.status).toBe(200);
    expect(promoteDev.body.user.role).toBe("developer");

    // Viewer mặc định (least privilege): chỉ thấy phạm vi `mine`, KHÔNG tạo được key và KHÔNG đọc được audit logs
    const viewerOverview = await request(app)
      .get("/api/v1/portal/overview?scope=all")
      .set("Authorization", "Bearer jwt-viewer");
    expect(viewerOverview.status).toBe(200);
    expect(viewerOverview.body.scope).toBe("mine");
    expect(viewerOverview.body.overview.daily_trend).toHaveLength(7);

    const viewerCreateKey = await request(app)
      .post("/api/v1/portal/keys")
      .set("Authorization", "Bearer jwt-viewer")
      .send({ name: "Viewer Cannot Create" });
    expect(viewerCreateKey.status).toBe(403);

    const viewerLogs = await request(app)
      .get("/api/v1/portal/admin/audit-logs")
      .set("Authorization", "Bearer jwt-viewer");
    expect(viewerLogs.status).toBe(403);

    const adminLogs = await request(app)
      .get("/api/v1/portal/admin/audit-logs")
      .set("Authorization", "Bearer jwt-admin");
    expect(adminLogs.status).toBe(200);
    expect(adminLogs.body.logs.length).toBeGreaterThanOrEqual(1);

    // Developer gọi /admin/users bị chặn 403; Admin gọi được danh sách users + khóa tài khoản dev-a
    const devUsers = await request(app)
      .get("/api/v1/portal/admin/users")
      .set("Authorization", "Bearer jwt-dev-a");
    expect(devUsers.status).toBe(403);

    const adminUsers = await request(app)
      .get("/api/v1/portal/admin/users")
      .set("Authorization", "Bearer jwt-admin");
    expect(adminUsers.status).toBe(200);
    expect(adminUsers.body.users.length).toBe(3);

    const disableDev = await request(app)
      .patch("/api/v1/portal/admin/users/u-dev-a")
      .set("Authorization", "Bearer jwt-admin")
      .send({ is_active: false });
    expect(disableDev.status).toBe(200);

    const disabledMe = await request(app)
      .get("/api/v1/portal/me")
      .set("Authorization", "Bearer jwt-dev-a");
    expect(disabledMe.status).toBe(403);
    expect(disabledMe.body.error.code).toBe("ACCOUNT_DISABLED");

    // Admin xem danh sách jobs & chi tiết job
    await jobStore.create({
      job_id: "doc_job_portal_view_01",
      repo_url: "https://github.com/example/portal-demo",
      branch: "main",
      commit_sha: "abc123",
      changed_files: [],
      status: "done",
      result_path: null,
      code_map: [],
      documents: [],
      metadata: {
        owner_user_id: "u-admin",
        total_tokens: 15000,
        hallucination_rate_percent: 0,
        mermaid_valid_percent: 100,
      },
      error: null,
    });

    const jobsList = await request(app)
      .get("/api/v1/portal/jobs?scope=all")
      .set("Authorization", "Bearer jwt-admin");
    expect(jobsList.status).toBe(200);
    expect(jobsList.body.jobs.length).toBe(1);

    const jobDetail = await request(app)
      .get("/api/v1/portal/jobs/doc_job_portal_view_01")
      .set("Authorization", "Bearer jwt-admin");
    expect(jobDetail.status).toBe(200);
    expect(jobDetail.body.job.job_id).toBe("doc_job_portal_view_01");

    const adminOverview = await request(app)
      .get("/api/v1/portal/overview?scope=all")
      .set("Authorization", "Bearer jwt-admin");
    expect(adminOverview.status).toBe(200);
    expect(adminOverview.body.overview.total_tokens).toBe(15000);
    expect(adminOverview.body.overview.done_jobs).toBe(1);
  });

  it("Playground chạy job bằng phiên đăng nhập, dùng lại một key sandbox và vẫn chịu hạn mức", async () => {
    const run = (jwt: string) =>
      request(app)
        .post("/api/v1/portal/playground/analyze")
        .set("Authorization", `Bearer ${jwt}`)
        .send({ repo_url: "https://github.com/org/demo", branch: "main", changed_files: [] });

    // User đầu tiên của hệ thống tự thành admin, nên tạo admin trước
    await request(app).get("/api/v1/portal/me").set("Authorization", "Bearer jwt-admin");

    // Không có phiên đăng nhập, hoặc chỉ là viewer thì không chạy được
    expect((await request(app).post("/api/v1/portal/playground/analyze").send({})).status).toBe(401);
    expect((await run("jwt-viewer")).status).toBe(403);

    await request(app).get("/api/v1/portal/me").set("Authorization", "Bearer jwt-dev-a");
    await request(app)
      .patch("/api/v1/portal/admin/users/u-dev-a")
      .set("Authorization", "Bearer jwt-admin")
      .send({ role: "developer" });

    // Hai request đồng thời không tạo ra hai key
    const [first, second] = await Promise.all([run("jwt-dev-a"), run("jwt-dev-a")]);
    expect([first.status, second.status]).toEqual([202, 202]);
    expect(first.body.raw_key).toBeUndefined();

    const keys = await apiKeyStore.listKeys({ ownerUserId: "u-dev-a" });
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatchObject({ name: "Default", key_type: "sandbox" });
    const job = await jobStore.get(first.body.job_id);
    expect(job?.metadata).toMatchObject({ owner_user_id: "u-dev-a", api_key_id: keys[0]!.id });

    // Hết hạn mức ngày của key thì bị chặn như gọi API thường
    await apiKeyStore.updateKey(keys[0]!.id, { daily_job_quota: 2 });
    const overQuota = await run("jwt-dev-a");
    expect(overQuota.status).toBe(429);
    expect(overQuota.body.error.code).toBe("DAILY_QUOTA_EXCEEDED");

    await apiKeyStore.updateKey(keys[0]!.id, { is_active: false });
    const paused = await run("jwt-dev-a");
    expect(paused.status).toBe(403);
    expect(paused.body.error.code).toBe("DEFAULT_KEY_DISABLED");

    // Key Default bị khóa thao tác, kể cả với admin; admin chỉ chỉnh được hạn mức
    const keyUrl = `/api/v1/portal/keys/${keys[0]!.id}`;
    const asUser = (jwt: string) => ({ Authorization: `Bearer ${jwt}` });
    for (const jwt of ["jwt-dev-a", "jwt-admin"]) {
      const blocked = [
        await request(app).patch(keyUrl).set(asUser(jwt)).send({ is_active: false }),
        await request(app).patch(keyUrl).set(asUser(jwt)).send({ name: "Khác" }),
        await request(app).post(`${keyUrl}/rotate`).set(asUser(jwt)),
        await request(app).delete(keyUrl).set(asUser(jwt)),
      ];
      expect(blocked.map((r) => r.status)).toEqual([403, 403, 403, 403]);
    }
    const limits = await request(app).patch(keyUrl).set(asUser("jwt-admin")).send({ daily_job_quota: 20 });
    expect(limits.status).toBe(200);

    // Không ai tự tạo được key trùng tên
    const reserved = await request(app)
      .post("/api/v1/portal/keys")
      .set(asUser("jwt-dev-a"))
      .send({ name: "default" });
    expect(reserved.status).toBe(400);
    expect(reserved.body.error.code).toBe("KEY_NAME_RESERVED");
  });

  it("SupabaseApiKeyStore: xử lý khóa hết hạn, cache hit, tự phong admin user đầu tiên, lọc jobs & thống kê failed/processing", async () => {
    delete process.env.PORTAL_ADMIN_EMAILS;

    // 1. User đầu tiên (kể cả khi trigger SQL đã tạo sẵn dòng `viewer`) tự động nhận role `admin`, user thứ 2 nhận `viewer`
    db.profiles.set("u-first", {
      user_id: "u-first",
      email: "first@demo.dev",
      full_name: "First User",
      role: "viewer",
      is_active: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const firstProfile = await apiKeyStore.ensureProfile("u-first", "first@demo.dev");
    expect(firstProfile.role).toBe("admin");
    const secondProfile = await apiKeyStore.ensureProfile("u-second", "second@demo.dev", "Second User");
    expect(secondProfile.role).toBe("viewer");

    // 2. Tạo khóa hết hạn & khóa còn hạn -> kiểm tra cache + từ chối khóa hết hạn
    const expiredCreated = await apiKeyStore.createKey({
      ownerUserId: "u-first",
      name: "Expired Key",
      keyType: "sandbox",
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });
    expect(await apiKeyStore.findActiveByHash(hashApiKey(expiredCreated.rawKey))).toBeNull();

    const validCreated = await apiKeyStore.createKey({
      ownerUserId: "u-first",
      name: "Valid Key",
      keyType: "service",
    });
    const active1 = await apiKeyStore.findActiveByHash(hashApiKey(validCreated.rawKey));
    const active2 = await apiKeyStore.findActiveByHash(hashApiKey(validCreated.rawKey));
    expect(active1?.id).toBe(validCreated.record.id);
    expect(active2?.id).toBe(validCreated.record.id);
    apiKeyStore.touchLastUsed(validCreated.record.id);
    apiKeyStore.touchLastUsed(validCreated.record.id); // throttled

    // 3. Các nhánh not-found trả null an toàn
    expect(await apiKeyStore.getKeyById("missing-key")).toBeNull();
    expect(await apiKeyStore.updateKey("missing-key", { name: "x" })).toBeNull();
    expect(await apiKeyStore.revokeKey("missing-key")).toBeNull();
    expect(await apiKeyStore.rotateKey("missing-key")).toBeNull();
    expect(await apiKeyStore.updateProfile("missing-user", { role: "viewer" })).toBeNull();

    // 4. listPortalJobs lọc theo ownerUserId & status + getUsageOverview với đủ trạng thái done/failed/processing
    await jobStore.create({
      job_id: "doc_job_stat_fail",
      repo_url: "https://github.com/example/fail",
      branch: "main",
      commit_sha: null,
      changed_files: [],
      status: "failed",
      result_path: null,
      code_map: null,
      documents: null,
      metadata: { owner_user_id: "u-first", total_tokens: 1000 },
      error: { code: "ERR", message: "boom" },
    });
    await jobStore.create({
      job_id: "doc_job_stat_proc",
      repo_url: "https://github.com/example/proc",
      branch: "main",
      commit_sha: null,
      changed_files: [],
      status: "processing",
      result_path: null,
      code_map: null,
      documents: null,
      metadata: { owner_user_id: "u-second" },
      error: null,
    });

    const failedOnly = await apiKeyStore.listPortalJobs({
      ownerUserId: "u-first",
      status: "failed",
      limit: 10,
    });
    expect(failedOnly).toHaveLength(1);

    const overview = await apiKeyStore.getUsageOverview();
    expect(overview.failed_jobs).toBe(1);
    expect(overview.processing_jobs).toBe(1);
    expect(overview.active_api_keys).toBe(1);

    const firstOverview = await apiKeyStore.getUsageOverview("u-first");
    expect(firstOverview.total_jobs).toBe(1);
  });

  it("GET /api/v1/portal/jobs hỗ trợ phân trang chuẩn (page, limit, total, total_pages) và tìm kiếm q", async () => {
    // Khởi tạo admin profile trước
    await request(app).get("/api/v1/portal/me").set("Authorization", "Bearer jwt-admin");

    for (let i = 1; i <= 5; i++) {
      await jobStore.create({
        job_id: `doc_job_page_0${i}`,
        repo_url: i % 2 === 0 ? "https://github.com/example/alpha-repo" : "https://github.com/example/beta-repo",
        branch: i === 5 ? "develop" : "main",
        commit_sha: null,
        changed_files: [],
        status: i <= 3 ? "done" : "failed",
        result_path: null,
        code_map: null,
        documents: null,
        metadata: { owner_user_id: "u-admin" },
        error: i > 3 ? { code: "COMMIT_NOT_FOUND", message: "missing" } : null,
      });
    }

    // Trang 1 (limit=2) -> 2 bản ghi, total=5, total_pages=3
    const p1 = await request(app)
      .get("/api/v1/portal/jobs?scope=all&page=1&limit=2")
      .set("Authorization", "Bearer jwt-admin");
    expect(p1.status).toBe(200);
    expect(p1.body.jobs).toHaveLength(2);
    expect(p1.body.pagination).toEqual({
      page: 1,
      limit: 2,
      total: 5,
      total_pages: 3,
      has_prev: false,
      has_next: true,
    });

    // Trang 3 (cuối) -> 1 bản ghi, has_prev=true, has_next=false
    const p3 = await request(app)
      .get("/api/v1/portal/jobs?scope=all&page=3&limit=2")
      .set("Authorization", "Bearer jwt-admin");
    expect(p3.status).toBe(200);
    expect(p3.body.jobs).toHaveLength(1);
    expect(p3.body.pagination).toMatchObject({
      page: 3,
      total: 5,
      total_pages: 3,
      has_prev: true,
      has_next: false,
    });

    // Tìm kiếm q=alpha-repo -> chỉ còn 2 bản ghi
    const searchRes = await request(app)
      .get("/api/v1/portal/jobs?scope=all&q=alpha-repo&page=1&limit=10")
      .set("Authorization", "Bearer jwt-admin");
    expect(searchRes.status).toBe(200);
    expect(searchRes.body.jobs).toHaveLength(2);
    expect(searchRes.body.pagination.total).toBe(2);
  });

  it("GET /api/v1/portal/keys?scope=all trả email chủ key cho admin, người khác không thấy key của ai", async () => {
    const as = (jwt: string) => `Bearer ${jwt}`;
    await request(app).get("/api/v1/portal/me").set("Authorization", as("jwt-admin"));
    await request(app).get("/api/v1/portal/me").set("Authorization", as("jwt-dev-a"));
    await request(app)
      .patch("/api/v1/portal/admin/users/u-dev-a")
      .set("Authorization", as("jwt-admin"))
      .send({ role: "developer" });
    for (const [jwt, name] of [
      ["jwt-admin", "Admin key"],
      ["jwt-dev-a", "Dev key"],
    ] as const) {
      const created = await request(app)
        .post("/api/v1/portal/keys")
        .set("Authorization", as(jwt))
        .send({ name, key_type: "sandbox" });
      expect(created.status).toBe(201);
    }

    type Listed = { name: string; owner_email?: string | null };
    const list = async (jwt: string) => {
      const res = await request(app)
        .get("/api/v1/portal/keys?scope=all")
        .set("Authorization", as(jwt));
      expect(res.status).toBe(200);
      return (res.body.keys as Listed[]).map((k) => [k.name, k.owner_email]);
    };

    expect((await list("jwt-admin")).sort()).toEqual([
      ["Admin key", "admin@fpt.edu.vn"],
      ["Dev key", "deva@team22.dev"],
    ]);
    expect(await list("jwt-dev-a")).toEqual([["Dev key", undefined]]);
  });

  it("GET /api/v1/portal/jobs/:job_id/logs/stream hỗ trợ Proof-of-Key Ownership cho Playground và vẫn chặn key sai", async () => {
    // Khởi tạo Admin + Dev A + nâng Dev A lên developer
    await request(app).get("/api/v1/portal/me").set("Authorization", "Bearer jwt-admin");
    await request(app).get("/api/v1/portal/me").set("Authorization", "Bearer jwt-dev-a");
    await request(app)
      .patch("/api/v1/portal/admin/users/u-dev-a")
      .set("Authorization", "Bearer jwt-admin")
      .send({ role: "developer" });

    // Admin tạo Service Key, Dev A tạo Sandbox Key riêng
    const adminKeyRes = await request(app)
      .post("/api/v1/portal/keys")
      .set("Authorization", "Bearer jwt-admin")
      .send({ name: "Admin Service Key", key_type: "service" });
    expect(adminKeyRes.status).toBe(201);
    const adminRawKey = adminKeyRes.body.raw_key as string;
    const adminKeyId = adminKeyRes.body.key.id as string;

    const devKeyRes = await request(app)
      .post("/api/v1/portal/keys")
      .set("Authorization", "Bearer jwt-dev-a")
      .send({ name: "Dev A Sandbox", key_type: "sandbox" });
    expect(devKeyRes.status).toBe(201);
    const devRawKey = devKeyRes.body.raw_key as string;

    // Tạo 1 job thuộc Admin Key và 1 job thuộc static .env API_KEY
    await jobStore.create({
      job_id: "doc_job_admin_key_stream",
      repo_url: "https://github.com/example/admin-repo",
      branch: "main",
      commit_sha: null,
      changed_files: [],
      status: "done",
      result_path: null,
      code_map: null,
      documents: null,
      metadata: { owner_user_id: "u-admin", api_key_id: adminKeyId },
      error: null,
    });
    await jobStore.create({
      job_id: "doc_job_env_key_stream",
      repo_url: "https://github.com/example/env-repo",
      branch: "main",
      commit_sha: null,
      changed_files: [],
      status: "done",
      result_path: null,
      code_map: null,
      documents: null,
      metadata: {},
      error: null,
    });

    // 1. Dev A KHÔNG gửi X-API-Key -> vẫn bị chặn 404 (giữ chặt RBAC)
    const noKeyRes = await request(app)
      .get("/api/v1/portal/jobs/doc_job_admin_key_stream/logs/stream")
      .set("Authorization", "Bearer jwt-dev-a");
    expect(noKeyRes.status).toBe(404);

    // 2. Dev A gửi key CỦA CHÍNH MÌNH (không khớp api_key_id của job Admin) -> vẫn bị chặn 404
    const wrongKeyRes = await request(app)
      .get("/api/v1/portal/jobs/doc_job_admin_key_stream/logs/stream")
      .set("Authorization", "Bearer jwt-dev-a")
      .set("X-API-Key", devRawKey);
    expect(wrongKeyRes.status).toBe(404);

    // 3. Dev A gửi đúng Admin Key đã tạo job trên Playground -> mở khóa stream thành công (200 SSE)
    const validAdminKeyRes = await request(app)
      .get("/api/v1/portal/jobs/doc_job_admin_key_stream/logs/stream")
      .set("Authorization", "Bearer jwt-dev-a")
      .set("X-API-Key", adminRawKey);
    expect(validAdminKeyRes.status).toBe(200);
    expect(validAdminKeyRes.headers["content-type"]).toContain("text/event-stream");
    expect(validAdminKeyRes.text).toContain("event: end");

    // 4. Dev A gửi đúng static .env API_KEY cho job tạo từ .env -> mở khóa thành công; gửi key khác -> 404
    const envWrongRes = await request(app)
      .get("/api/v1/portal/jobs/doc_job_env_key_stream/logs/stream")
      .set("Authorization", "Bearer jwt-dev-a")
      .set("X-API-Key", devRawKey);
    expect(envWrongRes.status).toBe(404);

    const envValidRes = await request(app)
      .get("/api/v1/portal/jobs/doc_job_env_key_stream/logs/stream")
      .set("Authorization", "Bearer jwt-dev-a")
      .set("X-API-Key", "env-legacy-team22-secret");
    expect(envValidRes.status).toBe(200);
    expect(envValidRes.headers["content-type"]).toContain("text/event-stream");
    expect(envValidRes.text).toContain(": connected");

    // 5. Endpoint snapshot JSON GET /logs cũng áp dụng đúng RBAC + Proof-of-Key Ownership
    const snapshotBlocked = await request(app)
      .get("/api/v1/portal/jobs/doc_job_admin_key_stream/logs")
      .set("Authorization", "Bearer jwt-dev-a");
    expect(snapshotBlocked.status).toBe(404);

    const snapshotAllowed = await request(app)
      .get("/api/v1/portal/jobs/doc_job_admin_key_stream/logs?after_seq=0")
      .set("Authorization", "Bearer jwt-dev-a")
      .set("X-API-Key", adminRawKey);
    expect(snapshotAllowed.status).toBe(200);
    expect(snapshotAllowed.body).toMatchObject({
      job_id: "doc_job_admin_key_stream",
      status: "done",
      logs: [],
      last_seq: 0,
    });
  });

  it("Playground dùng API key người dùng nhập; để trống thì dùng key Default", async () => {
    const asUser = (jwt: string) => ({ Authorization: `Bearer ${jwt}` });
    const run = (repo: string, apiKey?: string) => {
      const req = request(app).post("/api/v1/portal/playground/analyze").set(asUser("jwt-dev-a"));
      if (apiKey !== undefined) req.set("X-API-Key", apiKey);
      return req.send({ repo_url: `https://github.com/org/${repo}`, branch: "main", changed_files: [] });
    };
    const createKey = async (jwt: string, name: string, key_type: string) =>
      (await request(app).post("/api/v1/portal/keys").set(asUser(jwt)).send({ name, key_type })).body as {
        raw_key: string;
        key: { id: string };
      };

    await request(app).get("/api/v1/portal/me").set(asUser("jwt-admin"));
    await request(app).get("/api/v1/portal/me").set(asUser("jwt-dev-a"));
    await request(app)
      .patch("/api/v1/portal/admin/users/u-dev-a")
      .set(asUser("jwt-admin"))
      .send({ role: "developer" });
    const own = await createKey("jwt-dev-a", "Key riêng", "sandbox");
    const readonly = await createKey("jwt-dev-a", "Chỉ đọc", "readonly");
    const shared = await createKey("jwt-admin", "Key dùng chung", "service");

    // Có nhập key: job tính cho đúng key đó và không tạo key Default
    const withOwn = await run("own", ` ${own.raw_key} `);
    expect(withOwn.status).toBe(202);
    expect((await jobStore.get(withOwn.body.job_id))?.metadata).toMatchObject({ api_key_id: own.key.id });
    const names = async () =>
      (await apiKeyStore.listKeys({ ownerUserId: "u-dev-a" })).map((key) => key.name);
    expect(await names()).not.toContain("Default");

    // Key sai hoặc thiếu quyền: báo lỗi, không âm thầm chuyển sang key Default
    const invalid = await run("invalid", "docai_live_khong-ton-tai");
    expect([invalid.status, invalid.body.error.code]).toEqual([401, "INVALID_API_KEY"]);
    const noScope = await run("readonly", readonly.raw_key);
    expect([noScope.status, noScope.body.error.code]).toEqual([403, "INSUFFICIENT_SCOPE"]);
    expect(await names()).not.toContain("Default");

    // Để trống: dùng key Default
    const blank = await run("blank", "  ");
    expect(blank.status).toBe(202);
    const defaultKey = (await apiKeyStore.listKeys({ ownerUserId: "u-dev-a" })).find(
      (key) => key.name === "Default"
    );
    expect((await jobStore.get(blank.body.job_id))?.metadata).toMatchObject({ api_key_id: defaultKey!.id });

    // Key của người khác: chỉ xem được job khi gửi kèm đúng key đã tạo ra nó
    const withShared = await run("shared", shared.raw_key);
    expect(withShared.status).toBe(202);
    const detail = (apiKey?: string) => {
      const req = request(app).get(`/api/v1/portal/jobs/${withShared.body.job_id}`).set(asUser("jwt-dev-a"));
      if (apiKey) req.set("X-API-Key", apiKey);
      return req;
    };
    expect((await detail()).status).toBe(404);
    expect((await detail(own.raw_key)).status).toBe(404);
    expect((await detail(shared.raw_key)).status).toBe(200);
  });
});
