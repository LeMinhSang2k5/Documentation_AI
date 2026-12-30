import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { NextFunction, Request, Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDocsController } from "../../../../src/api/controller.js";
import { LocalFileStorage } from "../../../../src/storage/fileStorage.js";
import { SupabaseJobStore, type JobStore } from "../../../../src/storage/jobStore.js";
import type { AnalyzeRequest, JobPatch, JobRecord, NewJobRecord } from "../../../../src/types/index.js";

const mockCloneGithubRepository = vi.fn();

vi.mock("../../../../src/utils/gitClient.js", async () => {
  const actual = await vi.importActual<typeof import("../../../../src/utils/gitClient.js")>(
    "../../../../src/utils/gitClient.js"
  );
  return {
    ...actual,
    cloneGithubRepository: (...args: unknown[]) => mockCloneGithubRepository(...args),
  };
});

import {
  isSkipOverviewOnDeltaEnabled,
  TreeSitterJobQueue,
  type JobQueue,
} from "../../../../src/api/jobQueue.js";
import {
  GitBranchNotFoundError,
  GitCommitNotFoundError,
} from "../../../../src/utils/gitClient.js";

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

class SimpleMemoryJobStore implements JobStore {
  public readonly records = new Map<string, JobRecord>();

  async create(job: NewJobRecord): Promise<JobRecord> {
    const now = new Date().toISOString();
    const rec: JobRecord = { ...job, created_at: now, updated_at: now };
    this.records.set(job.job_id, rec);
    return rec;
  }

  async get(jobId: string): Promise<JobRecord | null> {
    return this.records.get(jobId) ?? null;
  }

  async update(jobId: string, patch: JobPatch): Promise<JobRecord> {
    const prev = this.records.get(jobId);
    if (!prev) throw new Error(`Missing job ${jobId}`);
    const next: JobRecord = { ...prev, ...patch, updated_at: new Date().toISOString() };
    this.records.set(jobId, next);
    return next;
  }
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

async function waitForTerminal(store: SimpleMemoryJobStore, jobId: string): Promise<JobRecord> {
  for (let i = 0; i < 100; i++) {
    const rec = await store.get(jobId);
    if (rec && rec.status !== "processing") return rec;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

describe("Zero-Trust Input Contract (Part 3.B): Strict Git Refs, Strict Branch Cache, skipped_changed_files & SKIP_OVERVIEW_ON_DELTA", () => {
  const prevSkipOverview = process.env.SKIP_OVERVIEW_ON_DELTA;
  const prevDisableCache = process.env.DISABLE_JOB_CACHE;
  let tmpRoot: string;
  let reposDir: string;
  let fileStorage: LocalFileStorage;

  beforeEach(async () => {
    delete process.env.SKIP_OVERVIEW_ON_DELTA;
    delete process.env.DISABLE_JOB_CACHE;
    mockCloneGithubRepository.mockReset();
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "docgen-zerotrust-"));
    reposDir = path.join(tmpRoot, "repos");
    fileStorage = new LocalFileStorage(tmpRoot);
  });

  afterEach(async () => {
    if (prevSkipOverview === undefined) delete process.env.SKIP_OVERVIEW_ON_DELTA;
    else process.env.SKIP_OVERVIEW_ON_DELTA = prevSkipOverview;
    if (prevDisableCache === undefined) delete process.env.DISABLE_JOB_CACHE;
    else process.env.DISABLE_JOB_CACHE = prevDisableCache;
    vi.restoreAllMocks();
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("tái sử dụng done cache khi đúng branch và không hit nhầm cache khi client gửi branch khác (Strict branch cache)", async () => {
    const { client } = createInMemorySupabaseMock();
    const jobStore = new SupabaseJobStore(client, fileStorage);
    const enqueued: Array<{ jobId: string; payload: AnalyzeRequest }> = [];
    const jobQueue: JobQueue = {
      enqueue(jobId, payload) {
        enqueued.push({ jobId, payload });
      },
      getDefaultGranularity: () => "module",
    };

    const sha = "a".repeat(40);
    const controller = createDocsController(jobStore, jobQueue, {
      resolveRemoteHeadCommit: vi.fn().mockResolvedValue(sha),
    });

    // 1. Tạo job 1 trên branch "main" và đánh dấu done
    const r1 = createMockResponse();
    await controller.analyzeRepo(
      {
        body: {
          repo_url: "https://github.com/example/demo",
          branch: "main",
          commit_sha: sha,
        },
      } as Request,
      r1.res,
      vi.fn() as unknown as NextFunction
    );
    const jobId1 = String(r1.getBody().job_id);
    await jobStore.update(jobId1, { status: "done", commit_sha: sha });

    // 2. Gọi lại đúng (branch, commit_sha) -> hit cache (bỏ qua nếu client cố gửi trường lạ force_refresh)
    const r2 = createMockResponse();
    await controller.analyzeRepo(
      {
        body: {
          repo_url: "https://github.com/example/demo",
          branch: "main",
          commit_sha: sha,
          force_refresh: true,
        },
      } as Request,
      r2.res,
      vi.fn() as unknown as NextFunction
    );
    expect(r2.getBody().job_id).toBe(jobId1);
    expect(r2.getBody().deduplicated).toBe(true);
    expect(enqueued).toHaveLength(1);

    // 3. Chính sách Strict branch trên cache: cùng commit_sha nhưng đổi sang branch không khớp -> KHÔNG hit cache
    const r3 = createMockResponse();
    await controller.analyzeRepo(
      {
        body: {
          repo_url: "https://github.com/example/demo",
          branch: "nonexistent-branch",
          commit_sha: sha,
        },
      } as Request,
      r3.res,
      vi.fn() as unknown as NextFunction
    );
    expect(r3.getStatus()).toBe(202);
    expect(r3.getBody().deduplicated).toBeUndefined();
    expect(r3.getBody().job_id).not.toBe(jobId1);
    expect(enqueued).toHaveLength(2);
  });

  it("đánh dấu job failed với mã BRANCH_NOT_FOUND và COMMIT_NOT_FOUND khi clone strict báo lỗi", async () => {
    const store = new SimpleMemoryJobStore();
    const queue = new TreeSitterJobQueue(store, fileStorage, {
      reposBaseDir: reposDir,
      llmProvider: "mock",
      interDocDelayMs: 0,
    });

    // Ca 1: BRANCH_NOT_FOUND
    mockCloneGithubRepository.mockRejectedValueOnce(
      new GitBranchNotFoundError("feat/missing", "https://github.com/example/repo")
    );
    const branchJobId = "doc_job_strict_branch";
    const branchPayload: AnalyzeRequest = {
      repo_url: "https://github.com/example/repo",
      branch: "feat/missing",
      commit_sha: null,
      changed_files: [],
      granularity: "module",
    };
    await store.create({
      job_id: branchJobId,
      repo_url: branchPayload.repo_url,
      branch: branchPayload.branch,
      commit_sha: null,
      changed_files: [],
      status: "processing",
      result_path: null,
      code_map: null,
      documents: null,
      metadata: {},
      error: null,
    });
    queue.enqueue(branchJobId, branchPayload);
    const branchRes = await waitForTerminal(store, branchJobId);
    expect(branchRes.status).toBe("failed");
    expect(branchRes.error?.code).toBe("BRANCH_NOT_FOUND");
    expect(branchRes.error?.message).toContain("feat/missing");

    // Ca 2: COMMIT_NOT_FOUND
    mockCloneGithubRepository.mockRejectedValueOnce(
      new GitCommitNotFoundError("deadbeefdeadbeef", "https://github.com/example/repo")
    );
    const commitJobId = "doc_job_strict_commit";
    const commitPayload: AnalyzeRequest = {
      repo_url: "https://github.com/example/repo",
      branch: "main",
      commit_sha: "deadbeefdeadbeef",
      changed_files: [],
      granularity: "module",
    };
    await store.create({
      job_id: commitJobId,
      repo_url: commitPayload.repo_url,
      branch: commitPayload.branch,
      commit_sha: commitPayload.commit_sha,
      changed_files: [],
      status: "processing",
      result_path: null,
      code_map: null,
      documents: null,
      metadata: {},
      error: null,
    });
    queue.enqueue(commitJobId, commitPayload);
    const commitRes = await waitForTerminal(store, commitJobId);
    expect(commitRes.status).toBe("failed");
    expect(commitRes.error?.code).toBe("COMMIT_NOT_FOUND");
    expect(commitRes.error?.message).toContain("deadbeefdeadbeef");
  });

  it("ghi metadata.skipped_changed_files cho file đã xóa/phi-code và hỗ trợ cờ SKIP_OVERVIEW_ON_DELTA", async () => {
    expect(isSkipOverviewOnDeltaEnabled({})).toBe(false);
    expect(isSkipOverviewOnDeltaEnabled({ SKIP_OVERVIEW_ON_DELTA: "true" })).toBe(true);
    expect(isSkipOverviewOnDeltaEnabled({ SKIP_OVERVIEW_ON_DELTA: "false" })).toBe(false);

    mockCloneGithubRepository.mockImplementation(async (_url: string, dir: string) => {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "price.ts"), "export function price() { return 100; }");
      await fs.writeFile(path.join(dir, "README.md"), "# Demo");
      return { repoDir: dir, branch: "main", commitSha: "b".repeat(40) };
    });

    const store = new SimpleMemoryJobStore();

    // 1. Mặc định (SKIP_OVERVIEW_ON_DELTA=false): giữ overview.md + ghi skipped_changed_files
    const defaultQueue = new TreeSitterJobQueue(store, fileStorage, {
      reposBaseDir: reposDir,
      llmProvider: "mock",
      interDocDelayMs: 0,
    });
    const j1 = "doc_job_delta_default";
    const deltaPayload: AnalyzeRequest = {
      repo_url: "https://github.com/example/delta",
      branch: "main",
      commit_sha: "b".repeat(40),
      changed_files: ["price.ts", "README.md", "deleted.ts"],
      granularity: "node",
    };
    await store.create({
      job_id: j1,
      repo_url: deltaPayload.repo_url,
      branch: deltaPayload.branch,
      commit_sha: deltaPayload.commit_sha,
      changed_files: deltaPayload.changed_files,
      status: "processing",
      result_path: null,
      code_map: null,
      documents: null,
      metadata: {},
      error: null,
    });
    defaultQueue.enqueue(j1, deltaPayload);
    const r1 = await waitForTerminal(store, j1);
    expect(r1.status).toBe("done");
    expect(r1.metadata.skipped_changed_files).toEqual(["deleted.ts", "README.md"]);
    expect(r1.documents?.some((d) => d.path === "overview.md")).toBe(true);

    // 2. Bật SKIP_OVERVIEW_ON_DELTA=true: bỏ qua overview.md ở delta job
    process.env.SKIP_OVERVIEW_ON_DELTA = "true";
    const j2 = "doc_job_delta_skip_overview";
    await store.create({
      job_id: j2,
      repo_url: deltaPayload.repo_url,
      branch: deltaPayload.branch,
      commit_sha: deltaPayload.commit_sha,
      changed_files: deltaPayload.changed_files,
      status: "processing",
      result_path: null,
      code_map: null,
      documents: null,
      metadata: {},
      error: null,
    });
    defaultQueue.enqueue(j2, deltaPayload);
    const r2 = await waitForTerminal(store, j2);
    expect(r2.status).toBe("done");
    expect(r2.metadata.overview_mode).toBe("skipped_on_delta");
    expect(r2.metadata.skipped_changed_files).toEqual(["deleted.ts", "README.md"]);
    expect(r2.documents?.some((d) => d.path === "overview.md")).toBe(false);
    expect(r2.documents?.length).toBe(1);

    // 3. Full repo job (changed_files=[]) vẫn sinh overview.md dù SKIP_OVERVIEW_ON_DELTA=true
    const j3 = "doc_job_full_with_skip_flag";
    const fullPayload: AnalyzeRequest = {
      repo_url: "https://github.com/example/delta",
      branch: "main",
      commit_sha: "b".repeat(40),
      changed_files: [],
      granularity: "node",
    };
    await store.create({
      job_id: j3,
      repo_url: fullPayload.repo_url,
      branch: fullPayload.branch,
      commit_sha: fullPayload.commit_sha,
      changed_files: [],
      status: "processing",
      result_path: null,
      code_map: null,
      documents: null,
      metadata: {},
      error: null,
    });
    defaultQueue.enqueue(j3, fullPayload);
    const r3 = await waitForTerminal(store, j3);
    expect(r3.status).toBe("done");
    expect(r3.metadata.overview_mode).not.toBe("skipped_on_delta");
    expect(r3.metadata.skipped_changed_files).toBeUndefined();
    expect(r3.documents?.some((d) => d.path === "overview.md")).toBe(true);
  });
});
