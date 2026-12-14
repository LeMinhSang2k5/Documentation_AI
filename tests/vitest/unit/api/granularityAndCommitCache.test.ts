import type { SupabaseClient } from "@supabase/supabase-js";
import type { NextFunction, Request, Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDocsController } from "../../../../src/api/controller.js";
import type { JobQueue } from "../../../../src/api/jobQueue.js";
import { LocalFileStorage } from "../../../../src/storage/fileStorage.js";
import { SupabaseJobStore } from "../../../../src/storage/jobStore.js";
import type { AnalyzeRequest, DocGranularity, JobRecord } from "../../../../src/types/index.js";

function createInMemorySupabaseMock() {
  const rows = new Map<string, JobRecord>();
  const client = {
    from(_table: string) {
      return {
        insert(payload: Omit<JobRecord, "created_at" | "updated_at">) {
          return {
            select(_cols: string) {
              return {
                async single() {
                  const now = new Date().toISOString();
                  const record: JobRecord = { ...payload, created_at: now, updated_at: now };
                  rows.set(payload.job_id, structuredClone(record));
                  return { data: structuredClone(record), error: null };
                },
              };
            },
          };
        },
        select(_cols: string) {
          return {
            eq(col: string, val: string) {
              return {
                async maybeSingle() {
                  const found = col === "job_id" ? (rows.get(val) ?? null) : null;
                  return { data: found ? structuredClone(found) : null, error: null };
                },
                order(_orderCol: string, _opts?: { ascending?: boolean }) {
                  return {
                    async limit(n: number) {
                      const matched = [...rows.values()]
                        .filter((r) => (r as unknown as Record<string, unknown>)[col] === val)
                        .sort((a, b) => b.created_at.localeCompare(a.created_at))
                        .slice(0, n)
                        .map((r) => structuredClone(r));
                      return { data: matched, error: null };
                    },
                  };
                },
              };
            },
          };
        },
        update(patch: Partial<JobRecord>) {
          return {
            eq(col: string, val: string) {
              return {
                select(_cols: string) {
                  return {
                    async single() {
                      const existing = col === "job_id" ? rows.get(val) : undefined;
                      if (!existing) return { data: null, error: { message: "Not found" } };
                      const updated: JobRecord = {
                        ...existing,
                        ...patch,
                        updated_at: new Date().toISOString(),
                      };
                      rows.set(val, structuredClone(updated));
                      return { data: structuredClone(updated), error: null };
                    },
                  };
                },
              };
            },
          };
        },
      };
    },
  } as unknown as SupabaseClient;

  return { client, rows };
}

function createMockResponse() {
  let statusCode = 200;
  let body: unknown = undefined;
  const res = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(payload: unknown) {
      body = payload;
      return res;
    },
    setHeader() {
      return res;
    },
  } as unknown as Response;

  return {
    res,
    getStatus: () => statusCode,
    getBody: () => body as Record<string, unknown>,
  };
}

describe("Per-request Granularity Switch & Smart Commit Cache", () => {
  const prevEnv = {
    DOC_GRANULARITY: process.env.DOC_GRANULARITY,
    ALLOW_CLIENT_GRANULARITY: process.env.ALLOW_CLIENT_GRANULARITY,
    DISABLE_JOB_CACHE: process.env.DISABLE_JOB_CACHE,
  };

  beforeEach(() => {
    delete process.env.DOC_GRANULARITY;
    delete process.env.ALLOW_CLIENT_GRANULARITY;
    delete process.env.DISABLE_JOB_CACHE;
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    vi.restoreAllMocks();
  });

  it("chặn giá trị granularity không hợp lệ bằng 400 INVALID_INPUT", async () => {
    const { client } = createInMemorySupabaseMock();
    const jobStore = new SupabaseJobStore(client, new LocalFileStorage());
    const jobQueue: JobQueue = { enqueue: vi.fn(), getDefaultGranularity: () => "module" };
    const controller = createDocsController(jobStore, jobQueue, {
      resolveRemoteHeadCommit: vi.fn().mockResolvedValue(null),
    });

    const { res, getStatus, getBody } = createMockResponse();
    const next = vi.fn() as unknown as NextFunction;
    await controller.analyzeRepo(
      {
        body: {
          repo_url: "https://github.com/example/demo",
          granularity: "arbitrary-invalid-mode",
        },
      } as Request,
      res,
      next
    );

    expect(next).not.toHaveBeenCalled();
    expect(getStatus()).toBe(400);
    expect((getBody().error as Record<string, unknown>).code).toBe("INVALID_INPUT");
  });

  it("cho phép chọn granularity='node' hoặc 'module' theo từng job và khóa 403 khi ALLOW_CLIENT_GRANULARITY=false", async () => {
    const { client, rows } = createInMemorySupabaseMock();
    const jobStore = new SupabaseJobStore(client, new LocalFileStorage());
    const enqueued: Array<{ jobId: string; payload: AnalyzeRequest }> = [];
    const jobQueue: JobQueue = {
      enqueue(jobId, payload) {
        enqueued.push({ jobId, payload });
      },
      getDefaultGranularity: () => "module" as DocGranularity,
    };
    const controller = createDocsController(jobStore, jobQueue, {
      resolveRemoteHeadCommit: vi.fn().mockResolvedValue(null),
    });

    // 1. Mặc định cho phép chọn "node" theo từng request (không đổi default "module" trên server)
    const r1 = createMockResponse();
    await controller.analyzeRepo(
      {
        body: {
          repo_url: "https://github.com/example/repo-a",
          granularity: "node",
        },
      } as Request,
      r1.res,
      vi.fn() as unknown as NextFunction
    );
    expect(r1.getStatus()).toBe(202);
    expect(enqueued[0]?.payload.granularity).toBe("node");
    expect(rows.get(String(r1.getBody().job_id))?.metadata.doc_granularity).toBe("node");

    // 2. Request khác bỏ trống granularity vẫn lấy mặc định "module" (stateless, không bị request 1 ảnh hưởng)
    const r2 = createMockResponse();
    await controller.analyzeRepo(
      {
        body: {
          repo_url: "https://github.com/example/repo-b",
        },
      } as Request,
      r2.res,
      vi.fn() as unknown as NextFunction
    );
    expect(r2.getStatus()).toBe(202);
    expect(enqueued[1]?.payload.granularity).toBe("module");
    expect(rows.get(String(r2.getBody().job_id))?.metadata.doc_granularity).toBe("module");

    // 3. Khi khóa ALLOW_CLIENT_GRANULARITY=false -> từ chối 403 khi client cố ép đổi sang "node"
    process.env.ALLOW_CLIENT_GRANULARITY = "false";
    const r3 = createMockResponse();
    await controller.analyzeRepo(
      {
        body: {
          repo_url: "https://github.com/example/repo-c",
          granularity: "node",
        },
      } as Request,
      r3.res,
      vi.fn() as unknown as NextFunction
    );
    expect(r3.getStatus()).toBe(403);
    expect((r3.getBody().error as Record<string, unknown>).code).toBe(
      "GRANULARITY_OVERRIDE_DISABLED"
    );

    // Nhưng truyền đúng mặc định server ("module") vẫn được chấp nhận
    const r4 = createMockResponse();
    await controller.analyzeRepo(
      {
        body: {
          repo_url: "https://github.com/example/repo-c",
          granularity: "module",
        },
      } as Request,
      r4.res,
      vi.fn() as unknown as NextFunction
    );
    expect(r4.getStatus()).toBe(202);
  });

  it("tự tra commit mới nhất qua resolveRemoteHeadCommit khi commit_sha=null, chuẩn hóa .git và tách cache theo doc_granularity", async () => {
    const { client, rows } = createInMemorySupabaseMock();
    const jobStore = new SupabaseJobStore(client, new LocalFileStorage());
    const enqueued: Array<{ jobId: string; payload: AnalyzeRequest }> = [];
    const jobQueue: JobQueue = {
      enqueue(jobId, payload) {
        enqueued.push({ jobId, payload });
      },
      getDefaultGranularity: () => "module",
    };

    const headShaV1 = "a3d60b334f67639f4d257d8f82c0f0741808b241";
    const headShaV2 = "f9e8d7c6b5a432109876543210fedcba12345678";
    const resolveRemoteHeadCommit = vi.fn().mockResolvedValue(headShaV1);
    const controller = createDocsController(jobStore, jobQueue, { resolveRemoteHeadCommit });

    // Lần 1 (repo chưa từng chạy): không cần gọi git ls-remote vì DB chưa có job done nào
    const first = createMockResponse();
    await controller.analyzeRepo(
      {
        body: {
          repo_url: "https://github.com/BinhLN1105/Quit_Smoking_Assistance.git",
          branch: "main",
        },
      } as Request,
      first.res,
      vi.fn() as unknown as NextFunction
    );
    expect(first.getStatus()).toBe(202);
    expect(resolveRemoteHeadCommit).not.toHaveBeenCalled();
    const firstJobId = String(first.getBody().job_id);

    // Giả lập job 1 hoàn tất ở commit headShaV1
    await jobStore.update(firstJobId, {
      status: "done",
      commit_sha: headShaV1,
    });

    // Lần 2 (commit_sha=null, bỏ đuôi .git): gọi ls-remote -> trùng headShaV1 -> trả ngay cache cũ!
    const second = createMockResponse();
    await controller.analyzeRepo(
      {
        body: {
          repo_url: "https://github.com/BinhLN1105/Quit_Smoking_Assistance",
          branch: "main",
        },
      } as Request,
      second.res,
      vi.fn() as unknown as NextFunction
    );
    expect(second.getStatus()).toBe(202);
    expect(resolveRemoteHeadCommit).toHaveBeenCalledTimes(1);
    expect(second.getBody().job_id).toBe(firstJobId);
    expect(second.getBody().status).toBe("done");
    expect(second.getBody().deduplicated).toBe(true);
    expect(enqueued).toHaveLength(1);

    // Lần 3 (cùng commit headShaV1 nhưng đổi sang granularity='node'): KHÔNG lấy nhầm cache 'module' -> tạo job mới!
    const third = createMockResponse();
    await controller.analyzeRepo(
      {
        body: {
          repo_url: "https://github.com/BinhLN1105/Quit_Smoking_Assistance.git",
          branch: "main",
          granularity: "node",
        },
      } as Request,
      third.res,
      vi.fn() as unknown as NextFunction
    );
    expect(third.getStatus()).toBe(202);
    expect(third.getBody().deduplicated).toBeUndefined();
    expect(third.getBody().job_id).not.toBe(firstJobId);
    expect(enqueued).toHaveLength(2);
    expect(rows.get(String(third.getBody().job_id))?.metadata.doc_granularity).toBe("node");

    // Lần 4 (GitHub vừa có commit mới headShaV2, vẫn chế độ 'module'): cache miss -> tạo job mới!
    resolveRemoteHeadCommit.mockResolvedValueOnce(headShaV2);
    const fourth = createMockResponse();
    await controller.analyzeRepo(
      {
        body: {
          repo_url: "https://github.com/BinhLN1105/Quit_Smoking_Assistance.git",
          branch: "main",
        },
      } as Request,
      fourth.res,
      vi.fn() as unknown as NextFunction
    );
    expect(fourth.getStatus()).toBe(202);
    expect(fourth.getBody().deduplicated).toBeUndefined();
    expect(fourth.getBody().job_id).not.toBe(firstJobId);
    expect(enqueued).toHaveLength(3);
  });

  it("bỏ qua cache hoàn toàn và tạo job_id mới cho mỗi request khi bật DISABLE_JOB_CACHE=true", async () => {
    process.env.DISABLE_JOB_CACHE = "true";
    const { client } = createInMemorySupabaseMock();
    const jobStore = new SupabaseJobStore(client, new LocalFileStorage());
    const enqueued: Array<{ jobId: string; payload: AnalyzeRequest }> = [];
    const jobQueue: JobQueue = {
      enqueue(jobId, payload) {
        enqueued.push({ jobId, payload });
      },
      getDefaultGranularity: () => "node",
    };

    const resolveRemoteHeadCommit = vi.fn().mockResolvedValue("a3d60b334f67639f4d257d8f82c0f0741808b241");
    const controller = createDocsController(jobStore, jobQueue, { resolveRemoteHeadCommit });

    const reqBody = {
      repo_url: "https://github.com/BinhLN1105/Quit_Smoking_Assistance.git",
      branch: "main",
      commit_sha: "a3d60b334f67639f4d257d8f82c0f0741808b241",
    };

    const r1 = createMockResponse();
    await controller.analyzeRepo({ body: reqBody } as Request, r1.res, vi.fn() as unknown as NextFunction);
    const jobId1 = String(r1.getBody().job_id);
    await jobStore.update(jobId1, { status: "done" });

    const r2 = createMockResponse();
    await controller.analyzeRepo({ body: reqBody } as Request, r2.res, vi.fn() as unknown as NextFunction);

    expect(r1.getStatus()).toBe(202);
    expect(r2.getStatus()).toBe(202);
    expect(r2.getBody().deduplicated).toBeUndefined();
    expect(r2.getBody().job_id).not.toBe(jobId1);
    expect(enqueued).toHaveLength(2);
    expect(resolveRemoteHeadCommit).not.toHaveBeenCalled();
  });
});
