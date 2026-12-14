import type { NextFunction, Request, Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDocsController } from "../../../../src/api/controller.js";
import type { JobQueue } from "../../../../src/api/jobQueue.js";
import type { JobStore } from "../../../../src/storage/jobStore.js";
import type { AnalyzeRequest, JobPatch, JobRecord, NewJobRecord } from "../../../../src/types/index.js";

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
  } as unknown as Response;
  return {
    res,
    getStatus: () => statusCode,
    getBody: () => body as Record<string, unknown>,
  };
}

describe("Controller Idempotency & Orphan Processing Job Recovery", () => {
  const prevDisableJobCache = process.env.DISABLE_JOB_CACHE;
  const prevAllowClientGranularity = process.env.ALLOW_CLIENT_GRANULARITY;

  beforeEach(() => {
    delete process.env.DISABLE_JOB_CACHE;
    delete process.env.ALLOW_CLIENT_GRANULARITY;
  });

  afterEach(() => {
    if (prevDisableJobCache === undefined) delete process.env.DISABLE_JOB_CACHE;
    else process.env.DISABLE_JOB_CACHE = prevDisableJobCache;
    if (prevAllowClientGranularity === undefined) delete process.env.ALLOW_CLIENT_GRANULARITY;
    else process.env.ALLOW_CLIENT_GRANULARITY = prevAllowClientGranularity;
  });

  it("tự đánh dấu failed job processing mồ côi (không có trong jobQueue RAM) và chạy job mới ngay", async () => {
    const now = new Date().toISOString();
    const rows = new Map<string, JobRecord>([
      [
        "doc_job_orphan_01",
        {
          job_id: "doc_job_orphan_01",
          repo_url: "https://github.com/example/todo",
          branch: "main",
          commit_sha: null,
          changed_files: [],
          status: "processing",
          result_path: null,
          code_map: null,
          documents: null,
          metadata: {},
          error: null,
          created_at: now,
          updated_at: now,
        },
      ],
    ]);

    const jobStore: JobStore = {
      async create(job: NewJobRecord): Promise<JobRecord> {
        const rec: JobRecord = { ...job, created_at: now, updated_at: now };
        rows.set(job.job_id, rec);
        return rec;
      },
      async get(jobId: string): Promise<JobRecord | null> {
        return rows.get(jobId) ?? null;
      },
      async update(jobId: string, patch: JobPatch): Promise<JobRecord> {
        const current = rows.get(jobId)!;
        const updated: JobRecord = { ...current, ...patch, updated_at: new Date().toISOString() };
        rows.set(jobId, updated);
        return updated;
      },
      async findReusableJob() {
        return rows.get("doc_job_orphan_01") ?? null;
      },
    };

    const enqueued: Array<{ jobId: string; payload: AnalyzeRequest }> = [];
    const activeIds = new Set<string>();
    const jobQueue: JobQueue = {
      enqueue(jobId, payload) {
        activeIds.add(jobId);
        enqueued.push({ jobId, payload });
      },
      hasJob(jobId) {
        return activeIds.has(jobId);
      },
    };

    const controller = createDocsController(jobStore, jobQueue);
    const req = {
      body: {
        repo_url: "https://github.com/example/todo",
        branch: "main",
      },
    } as Request;
    const { res, getStatus, getBody } = createMockResponse();
    const next = vi.fn() as unknown as NextFunction;

    await controller.analyzeRepo(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(getStatus()).toBe(202);
    expect(getBody().deduplicated).toBeUndefined();
    expect(getBody().job_id).not.toBe("doc_job_orphan_01");
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.jobId).toBe(getBody().job_id);

    // Bản ghi mồ côi cũ đã được đánh dấu failed với mã JOB_INTERRUPTED
    expect(rows.get("doc_job_orphan_01")?.status).toBe("failed");
    expect(rows.get("doc_job_orphan_01")?.error?.code).toBe("JOB_INTERRUPTED");
  });

  it("vẫn tái sử dụng (deduplicated: true) nếu job processing thực sự đang chạy trong jobQueue RAM", async () => {
    const now = new Date().toISOString();
    const liveJob: JobRecord = {
      job_id: "doc_job_live_01",
      repo_url: "https://github.com/example/todo",
      branch: "main",
      commit_sha: null,
      changed_files: [],
      status: "processing",
      result_path: null,
      code_map: null,
      documents: null,
      metadata: {},
      error: null,
      created_at: now,
      updated_at: now,
    };

    const jobStore: JobStore = {
      async create() {
        throw new Error("should not create new job");
      },
      async get() {
        return liveJob;
      },
      async update() {
        throw new Error("should not update live job");
      },
      async findReusableJob() {
        return liveJob;
      },
    };

    const enqueueSpy = vi.fn();
    const jobQueue: JobQueue = {
      enqueue: enqueueSpy,
      hasJob: (jobId) => jobId === "doc_job_live_01",
    };

    const controller = createDocsController(jobStore, jobQueue);
    const req = {
      body: {
        repo_url: "https://github.com/example/todo",
        branch: "main",
      },
    } as Request;
    const { res, getStatus, getBody } = createMockResponse();
    const next = vi.fn() as unknown as NextFunction;

    await controller.analyzeRepo(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(getStatus()).toBe(202);
    expect(getBody()).toEqual({
      job_id: "doc_job_live_01",
      status: "processing",
      deduplicated: true,
    });
    expect(enqueueSpy).not.toHaveBeenCalled();
  });
});
