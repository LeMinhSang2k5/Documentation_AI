import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueueOverloadedError, type JobQueue } from "../../../src/api/jobQueue.js";
import { createApp } from "../../../src/index.js";
import { LocalFileStorage } from "../../../src/storage/fileStorage.js";
import { SupabaseJobStore, type JobStore } from "../../../src/storage/jobStore.js";
import type { AnalyzeRequest, JobRecord, LocalJobResult } from "../../../src/types/index.js";

function createInMemorySupabaseMock(): {
  client: SupabaseClient;
  rows: Map<string, JobRecord>;
} {
  const rows = new Map<string, JobRecord>();

  const client = {
    from(table: string) {
      if (table !== "doc_jobs") throw new Error(`Unexpected table: ${table}`);
      return {
        insert(payload: Omit<JobRecord, "created_at" | "updated_at">) {
          return {
            select(_cols: string) {
              return {
                async single() {
                  if (rows.has(payload.job_id)) {
                    return { data: null, error: { message: "duplicate key value" } };
                  }
                  const now = new Date().toISOString();
                  const record: JobRecord = {
                    ...payload,
                    created_at: now,
                    updated_at: now,
                  };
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
                      if (!existing) {
                        return { data: null, error: { message: "Row not found" } };
                      }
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
                lt(ltCol: string, cutoffIso: string) {
                  return {
                    async select(_cols: string) {
                      const updatedRows: Array<{ job_id: string }> = [];
                      for (const [id, rec] of rows.entries()) {
                        const matchEq = (rec as unknown as Record<string, unknown>)[col] === val;
                        const fieldVal = String((rec as unknown as Record<string, unknown>)[ltCol] ?? "");
                        if (matchEq && fieldVal < cutoffIso) {
                          rows.set(id, structuredClone({ ...rec, ...patch }));
                          updatedRows.push({ job_id: id });
                        }
                      }
                      return { data: updatedRows, error: null };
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

class ControlledFifoQueue implements JobQueue {
  public readonly enqueued: Array<{ jobId: string; payload: AnalyzeRequest }> = [];
  public maxObservedConcurrency = 0;
  public completionOrder: string[] = [];
  private active = 0;
  private pending: Array<{ jobId: string; payload: AnalyzeRequest }> = [];

  constructor(
    private readonly jobStore: SupabaseJobStore,
    private readonly fileStorage: LocalFileStorage,
    private readonly maxConcurrency: number = 2,
    private readonly stepDelayMs: number = 25,
    private readonly shouldFailPredicate?: (payload: AnalyzeRequest) => boolean
  ) {}

  enqueue(jobId: string, payload: AnalyzeRequest): void {
    this.enqueued.push({ jobId, payload });
    this.pending.push({ jobId, payload });
    setImmediate(() => this.drain());
  }

  private drain(): void {
    while (this.active < this.maxConcurrency && this.pending.length > 0) {
      const next = this.pending.shift()!;
      this.active += 1;
      if (this.active > this.maxObservedConcurrency) {
        this.maxObservedConcurrency = this.active;
      }

      void this.runItem(next.jobId, next.payload).finally(() => {
        this.active -= 1;
        this.drain();
      });
    }
  }

  private async runItem(jobId: string, payload: AnalyzeRequest): Promise<void> {
    await new Promise((r) => setTimeout(r, this.stepDelayMs));

    if (this.shouldFailPredicate?.(payload)) {
      await this.jobStore.update(jobId, {
        status: "failed",
        error: { code: "JOB_PROCESSING_FAILED", message: "Simulated pipeline failure" },
      });
      this.completionOrder.push(jobId);
      return;
    }

    const result: LocalJobResult = {
      job_id: jobId,
      status: "done",
      commit_sha: payload.commit_sha ?? "abcdef1234567890",
      code_map: [
        {
          node_id: "fn_src_app_main",
          name: "main",
          file_path: "src/app.ts",
          start_line: 1,
          end_line: 10,
          calls: [],
        },
      ],
      documents: [
        {
          doc_id: "doc_overview",
          title: "System Overview",
          path: "overview.md",
          specs: [{ key: "Tổng quan", value: "Tài liệu mẫu kiểm thử API" }],
          markdown: "## Overview",
          mermaid_diagram: 'flowchart TD\n  A["Start"] --> B["End"]',
          source_node_ids: ["fn_src_app_main"],
        },
      ],
    };

    const resultPath = await this.fileStorage.saveJobResult(jobId, result);
    await this.fileStorage.saveJobMetrics(jobId, {
      repo_url: payload.repo_url,
      total_tokens: 100,
    });

    await this.jobStore.update(jobId, {
      status: "done",
      commit_sha: result.commit_sha,
      result_path: resultPath,
      code_map: result.code_map,
      documents: result.documents,
    });
    this.completionOrder.push(jobId);
  }
}

describe("HTTP API Blackbox, Security & Dual Storage (TC-API-01..08, TC-SEC-01..05, TC-UAT-01..02)", () => {
  const VALID_API_KEY = "test-secret-api-key-team21";
  let tmpRoot: string;
  let fileStorage: LocalFileStorage;
  let jobStore: SupabaseJobStore;
  let queue: ControlledFifoQueue;
  let app: ReturnType<typeof createApp>;
  let rows: Map<string, JobRecord>;
  const prevApiKey = process.env.API_KEY;
  const prevDisableJobCache = process.env.DISABLE_JOB_CACHE;
  const prevAllowClientGranularity = process.env.ALLOW_CLIENT_GRANULARITY;

  beforeEach(async () => {
    process.env.API_KEY = VALID_API_KEY;
    delete process.env.DISABLE_JOB_CACHE;
    delete process.env.ALLOW_CLIENT_GRANULARITY;
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "docgen-api-blackbox-"));
    fileStorage = new LocalFileStorage(tmpRoot);
    const mockDb = createInMemorySupabaseMock();
    rows = mockDb.rows;
    jobStore = new SupabaseJobStore(mockDb.client, fileStorage);
    queue = new ControlledFifoQueue(jobStore, fileStorage, 2, 25, (p) =>
      p.repo_url.endsWith("/fail-repo")
    );
    app = createApp(jobStore, queue);
  });

  afterEach(async () => {
    process.env.API_KEY = prevApiKey;
    if (prevDisableJobCache === undefined) delete process.env.DISABLE_JOB_CACHE;
    else process.env.DISABLE_JOB_CACHE = prevDisableJobCache;
    if (prevAllowClientGranularity === undefined) delete process.env.ALLOW_CLIENT_GRANULARITY;
    else process.env.ALLOW_CLIENT_GRANULARITY = prevAllowClientGranularity;
    vi.restoreAllMocks();
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("TC-API-01 & TC-API-02: từ chối 401 khi thiếu hoặc sai X-API-Key (kể cả khác độ dài)", async () => {
    const missingRes = await request(app).get("/api/v1/docs/jobs/doc_job_1");
    expect(missingRes.status).toBe(401);
    expect(missingRes.body.error.code).toBe("UNAUTHORIZED");

    const wrongLenRes = await request(app)
      .get("/api/v1/docs/jobs/doc_job_1")
      .set("X-API-Key", "short");
    expect(wrongLenRes.status).toBe(401);
    expect(wrongLenRes.body.error.code).toBe("UNAUTHORIZED");

    const sameLenWrongRes = await request(app)
      .get("/api/v1/docs/jobs/doc_job_1")
      .set("X-API-Key", "x".repeat(VALID_API_KEY.length));
    expect(sameLenWrongRes.status).toBe(401);
    expect(sameLenWrongRes.body.error.code).toBe("UNAUTHORIZED");
  });

  it("TC-SEC-01 & TC-SEC-02 & TC-SEC-03 & TC-API-03: chặn SSRF, cờ Git injection, commit_sha sai, Path Traversal", async () => {
    const invalidPayloads = [
      { repo_url: "http://localhost:8080/secret", changed_files: [] },
      { repo_url: "file:///etc/passwd", changed_files: [] },
      { repo_url: "https://gitlab.com/org/repo", changed_files: [] },
      { repo_url: "https://github.com/org/repo;rm -rf /", changed_files: [] },
      { repo_url: "https://github.com/org/repo", branch: "--upload-pack=evil" },
      { repo_url: "https://github.com/org/repo", branch: "../main" },
      { repo_url: "https://github.com/org/repo", commit_sha: "not-a-hex-sha!" },
      { repo_url: "https://github.com/org/repo", changed_files: ["../../.env"] },
      { repo_url: "https://github.com/org/repo", changed_files: ["/etc/passwd"] },
      { repo_url: "https://github.com/org/repo", changed_files: ["src\\windows\\path.ts"] },
    ];

    for (const payload of invalidPayloads) {
      const res = await request(app)
        .post("/api/v1/docs/analyze")
        .set("X-API-Key", VALID_API_KEY)
        .send(payload);
      expect(res.status, `Payload should fail 400: ${JSON.stringify(payload)}`).toBe(400);
      expect(res.body.error.code).toBe("INVALID_INPUT");
    }

    // Chuỗi rỗng ở commit_sha tự chuẩn hóa về null và trả 202
    const normalizedRes = await request(app)
      .post("/api/v1/docs/analyze")
      .set("X-API-Key", VALID_API_KEY)
      .send({ repo_url: "https://github.com/example/valid-repo", commit_sha: "" });
    expect(normalizedRes.status).toBe(202);
    expect(rows.get(normalizedRes.body.job_id)?.commit_sha).toBeNull();
  });

  it("TC-API-04 & TC-SEC-05: trả 400 cho JSON hỏng cú pháp, không lộ X-Powered-By và gắn đủ OWASP Security Headers", async () => {
    const res = await request(app)
      .post("/api/v1/docs/analyze")
      .set("X-API-Key", VALID_API_KEY)
      .set("Content-Type", "application/json")
      .send("{ broken json");

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("INVALID_INPUT");
    expect(res.headers["x-powered-by"]).toBeUndefined();
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.headers["cache-control"]).toBe("no-store");

    // Xác minh 4 OWASP headers cũng có mặt trên phản hồi 401 & 404
    const unauthRes = await request(app).get("/api/v1/docs/jobs/doc_job_1");
    expect(unauthRes.status).toBe(401);
    expect(unauthRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(unauthRes.headers["x-frame-options"]).toBe("DENY");
    expect(unauthRes.headers["referrer-policy"]).toBe("no-referrer");
    expect(unauthRes.headers["cache-control"]).toBe("no-store");
  });

  it("TC-API-05: trả 404 cho endpoint không tồn tại và job_id không tồn tại", async () => {
    const unknownRoute = await request(app)
      .get("/api/v1/does-not-exist")
      .set("X-API-Key", VALID_API_KEY);
    expect(unknownRoute.status).toBe(404);
    expect(unknownRoute.body.error.code).toBe("NOT_FOUND");

    const missingJob = await request(app)
      .get("/api/v1/docs/jobs/doc_job_nonexistent_999")
      .set("X-API-Key", VALID_API_KEY);
    expect(missingJob.status).toBe(404);
    expect(missingJob.body.error.code).toBe("JOB_NOT_FOUND");
  });

  it("TC-API-06 & TC-API-07 & TC-UAT-01: POST /analyze trả 202 ngay lập tức, GET polling processing -> done và failed", async () => {
    const start = Date.now();
    const createRes = await request(app)
      .post("/api/v1/docs/analyze")
      .set("X-API-Key", VALID_API_KEY)
      .send({
        repo_url: "https://github.com/example/sample-app",
        branch: "main",
        changed_files: [],
      });
    const elapsed = Date.now() - start;

    expect(createRes.status).toBe(202);
    expect(elapsed).toBeLessThan(500);
    expect(createRes.body.status).toBe("processing");
    const jobId = createRes.body.job_id as string;
    expect(jobId).toMatch(/^doc_job_/);

    // Poll ngay lập tức thấy trạng thái đang xử lý (processing)
    const procRes = await request(app)
      .get(`/api/v1/docs/jobs/${jobId}`)
      .set("X-API-Key", VALID_API_KEY);
    expect(procRes.status).toBe(200);
    expect(procRes.body.status).toBe("processing");

    // Chờ tác vụ hoàn tất
    await new Promise((r) => setTimeout(r, 120));
    const doneRes = await request(app)
      .get(`/api/v1/docs/jobs/${jobId}`)
      .set("X-API-Key", VALID_API_KEY);
    expect(doneRes.status).toBe(200);
    expect(doneRes.body.status).toBe("done");
    expect(doneRes.body.commit_sha).toBe("abcdef1234567890");
    expect(Array.isArray(doneRes.body.code_map)).toBe(true);
    expect(doneRes.body.code_map.length).toBe(1);
    expect(doneRes.body.documents[0].path).toBe("overview.md");

    // Kiểm tra vòng đời tác vụ thất bại (failed)
    const failCreate = await request(app)
      .post("/api/v1/docs/analyze")
      .set("X-API-Key", VALID_API_KEY)
      .send({ repo_url: "https://github.com/example/fail-repo" });
    expect(failCreate.status).toBe(202);
    await new Promise((r) => setTimeout(r, 120));
    const failRes = await request(app)
      .get(`/api/v1/docs/jobs/${failCreate.body.job_id}`)
      .set("X-API-Key", VALID_API_KEY);
    expect(failRes.status).toBe(200);
    expect(failRes.body.status).toBe("failed");
    expect(failRes.body.error.code).toBe("JOB_PROCESSING_FAILED");
  });

  it("TC-UAT-02: Dual Storage Fallback tự phục hồi từ Cloud khi xóa file local result.json", async () => {
    const createRes = await request(app)
      .post("/api/v1/docs/analyze")
      .set("X-API-Key", VALID_API_KEY)
      .send({ repo_url: "https://github.com/example/fallback-app" });
    const jobId = createRes.body.job_id as string;

    await new Promise((r) => setTimeout(r, 120));

    // Xóa file result.json cục bộ để mô phỏng mất ổ đĩa tạm / khởi động lại container
    const localFile = path.join(tmpRoot, "data", "jobs", jobId, "result.json");
    await fs.rm(localFile, { force: true });

    const fallbackRes = await request(app)
      .get(`/api/v1/docs/jobs/${jobId}`)
      .set("X-API-Key", VALID_API_KEY);

    expect(fallbackRes.status).toBe(200);
    expect(fallbackRes.body.status).toBe("done");
    expect(fallbackRes.body.code_map).toHaveLength(1);
    expect(fallbackRes.body.documents).toHaveLength(1);
  });

  it("TC-API-08: Hàng đợi FIFO giới hạn maxConcurrency=2 xử lý 4 yêu cầu đồng thời tuần tự an toàn", async () => {
    const responses = await Promise.all(
      [1, 2, 3, 4].map((idx) =>
        request(app)
          .post("/api/v1/docs/analyze")
          .set("X-API-Key", VALID_API_KEY)
          .send({ repo_url: `https://github.com/example/repo-${idx}` })
      )
    );

    const jobIds = responses.map((r) => {
      expect(r.status).toBe(202);
      return r.body.job_id as string;
    });

    await new Promise((r) => setTimeout(r, 250));

    expect(queue.maxObservedConcurrency).toBeLessThanOrEqual(2);
    expect(queue.completionOrder).toHaveLength(4);
    for (const id of jobIds) {
      const res = await request(app)
        .get(`/api/v1/docs/jobs/${id}`)
        .set("X-API-Key", VALID_API_KEY);
      expect(res.status).toBe(200);
      expect(res.body.status).toBe("done");
    }
  });

  it("Idempotency & Stale Job Recovery: chống spam job trùng (deduplicated: true) và tự dọn job treo processing", async () => {
    // 1. Gửi 2 request trùng hệt nhau khi job đầu đang processing -> tái sử dụng cùng job_id
    const first = await request(app)
      .post("/api/v1/docs/analyze")
      .set("X-API-Key", VALID_API_KEY)
      .send({
        repo_url: "https://github.com/example/idempotent-repo",
        branch: "main",
        commit_sha: "abc1234",
        changed_files: ["src/a.ts", "src/b.ts"],
      });
    expect(first.status).toBe(202);

    const dupWhileProcessing = await request(app)
      .post("/api/v1/docs/analyze")
      .set("X-API-Key", VALID_API_KEY)
      .send({
        repo_url: "https://github.com/example/idempotent-repo",
        branch: "main",
        commit_sha: "abc1234",
        changed_files: ["src/b.ts", "src/a.ts"], // khác thứ tự nhưng cùng tập file
      });
    expect(dupWhileProcessing.status).toBe(202);
    expect(dupWhileProcessing.body.job_id).toBe(first.body.job_id);
    expect(dupWhileProcessing.body.deduplicated).toBe(true);
    expect(queue.enqueued).toHaveLength(1);

    // Chờ xong -> gửi lại cùng pinned commit_sha vẫn tái sử dụng cache done
    await new Promise((r) => setTimeout(r, 120));
    const dupAfterDone = await request(app)
      .post("/api/v1/docs/analyze")
      .set("X-API-Key", VALID_API_KEY)
      .send({
        repo_url: "https://github.com/example/idempotent-repo",
        branch: "main",
        commit_sha: "abc1234",
        changed_files: ["src/a.ts", "src/b.ts"],
      });
    expect(dupAfterDone.status).toBe(202);
    expect(dupAfterDone.body.job_id).toBe(first.body.job_id);
    expect(dupAfterDone.body.status).toBe("done");
    expect(dupAfterDone.body.deduplicated).toBe(true);

    // 2. Tự động thu hồi job bị treo ở trạng thái processing quá lâu
    const staleDate = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    rows.set("doc_job_stale_01", {
      job_id: "doc_job_stale_01",
      repo_url: "https://github.com/example/stale",
      branch: "main",
      commit_sha: null,
      changed_files: [],
      status: "processing",
      result_path: null,
      code_map: null,
      documents: null,
      metadata: {},
      error: null,
      created_at: staleDate,
      updated_at: staleDate,
    });

    const recovered = await jobStore.markStaleProcessingJobsFailed(10 * 60 * 1000);
    expect(recovered).toBe(1);
    expect(rows.get("doc_job_stale_01")?.status).toBe("failed");
    expect(rows.get("doc_job_stale_01")?.error?.code).toBe("JOB_STALE_TIMEOUT");
  });

  it("Rate Limiter theo X-API-Key: vượt ngưỡng trả 429 RATE_LIMITED kèm header Retry-After", async () => {
    const prevMax = process.env.API_RATE_LIMIT_MAX;
    const prevWin = process.env.API_RATE_LIMIT_WINDOW_MS;
    process.env.API_RATE_LIMIT_MAX = "2";
    process.env.API_RATE_LIMIT_WINDOW_MS = "60000";

    try {
      const limitedApp = createApp(jobStore, queue);
      const r1 = await request(limitedApp)
        .get("/api/v1/docs/jobs/missing_1")
        .set("X-API-Key", VALID_API_KEY);
      const r2 = await request(limitedApp)
        .get("/api/v1/docs/jobs/missing_2")
        .set("X-API-Key", VALID_API_KEY);
      const r3 = await request(limitedApp)
        .get("/api/v1/docs/jobs/missing_3")
        .set("X-API-Key", VALID_API_KEY);

      expect(r1.status).toBe(404);
      expect(r2.status).toBe(404);
      expect(r3.status).toBe(429);
      expect(r3.body.error.code).toBe("RATE_LIMITED");
      expect(Number(r3.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    } finally {
      if (prevMax === undefined) delete process.env.API_RATE_LIMIT_MAX;
      else process.env.API_RATE_LIMIT_MAX = prevMax;
      if (prevWin === undefined) delete process.env.API_RATE_LIMIT_WINDOW_MS;
      else process.env.API_RATE_LIMIT_WINDOW_MS = prevWin;
    }
  });

  it("SEC-03: Hàng đợi đạt trần trả 503 QUEUE_OVERLOADED kèm Retry-After, không tạo job rác và vẫn cho deduplicated hit", async () => {
    let full = false;
    let throwOnEnqueue = false;
    const boundedQueue: JobQueue = {
      isFull: () => full,
      getPendingCount: () => (full ? 50 : 0),
      enqueue(jobId, payload) {
        if (throwOnEnqueue) {
          throw new QueueOverloadedError(50);
        }
        queue.enqueue(jobId, payload);
      },
    };
    const boundedApp = createApp(jobStore, boundedQueue);

    // 1. Tạo 1 job hợp lệ trước để test idempotency khi queue đầy
    const okRes = await request(boundedApp)
      .post("/api/v1/docs/analyze")
      .set("X-API-Key", VALID_API_KEY)
      .send({
        repo_url: "https://github.com/example/existing-repo",
        branch: "main",
        commit_sha: "abcdef12",
      });
    expect(okRes.status).toBe(202);
    const countBeforeFull = rows.size;

    // 2. Bật đầy hàng đợi -> request mới bị từ chối 503 trước khi ghi vào JobStore
    full = true;
    const rejectedRes = await request(boundedApp)
      .post("/api/v1/docs/analyze")
      .set("X-API-Key", VALID_API_KEY)
      .send({ repo_url: "https://github.com/example/new-repo-when-full" });
    expect(rejectedRes.status).toBe(503);
    expect(rejectedRes.body.error.code).toBe("QUEUE_OVERLOADED");
    expect(rejectedRes.headers["retry-after"]).toBe("30");
    expect(rows.size).toBe(countBeforeFull);

    // 3. Request trùng job đang chạy/đã hoàn tất vẫn tái sử dụng (deduplicated: true) dù hàng đợi đầy
    const dedupRes = await request(boundedApp)
      .post("/api/v1/docs/analyze")
      .set("X-API-Key", VALID_API_KEY)
      .send({
        repo_url: "https://github.com/example/existing-repo",
        branch: "main",
        commit_sha: "abcdef12",
      });
    expect(dedupRes.status).toBe(202);
    expect(dedupRes.body.deduplicated).toBe(true);
    expect(dedupRes.body.job_id).toBe(okRes.body.job_id);

    // 4. Mô phỏng race condition: isFull() false nhưng enqueue() ném QueueOverloadedError -> 503 + mark job failed
    full = false;
    throwOnEnqueue = true;
    const raceRes = await request(boundedApp)
      .post("/api/v1/docs/analyze")
      .set("X-API-Key", VALID_API_KEY)
      .send({ repo_url: "https://github.com/example/race-repo" });
    expect(raceRes.status).toBe(503);
    expect(raceRes.body.error.code).toBe("QUEUE_OVERLOADED");
    const raceRecord = [...rows.values()].find(
      (r) => r.repo_url === "https://github.com/example/race-repo"
    );
    expect(raceRecord?.status).toBe("failed");
    expect(raceRecord?.error?.code).toBe("QUEUE_OVERLOADED");
  });

  it("GET /health trả 200 công khai và Swagger UI (/docs, /openapi.json) chỉ bật ở môi trường dev", async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevSwagger = process.env.ENABLE_SWAGGER_DOCS;

    try {
      // 1. Môi trường dev -> /health công khai + /docs & /openapi.json hoạt động
      process.env.NODE_ENV = "development";
      delete process.env.ENABLE_SWAGGER_DOCS;
      const devApp = createApp(jobStore, queue);

      const healthRes = await request(devApp).get("/health");
      expect(healthRes.status).toBe(200);
      expect(healthRes.body.status).toBe("ok");

      const specRes = await request(devApp).get("/openapi.json");
      expect(specRes.status).toBe(200);
      expect(specRes.body.openapi).toBe("3.0.3");
      expect(specRes.body.components?.schemas?.JobProgress).toBeDefined();

      const docsRes = await request(devApp).get("/docs");
      expect(docsRes.status).toBe(200);
      expect(docsRes.text).toContain("SwaggerUIBundle");

      const swaggerRedirect = await request(devApp).get("/swagger-ui");
      expect(swaggerRedirect.status).toBe(302);
      expect(swaggerRedirect.headers.location).toBe("/docs");

      // 2. Môi trường production -> /health vẫn 200 nhưng /docs & /openapi.json bị ẩn (404)
      process.env.NODE_ENV = "production";
      delete process.env.ENABLE_SWAGGER_DOCS;
      const prodApp = createApp(jobStore, queue);

      const prodHealth = await request(prodApp).get("/health");
      expect(prodHealth.status).toBe(200);

      const prodDocs = await request(prodApp).get("/docs");
      expect(prodDocs.status).toBe(404);
      const prodSpec = await request(prodApp).get("/openapi.json");
      expect(prodSpec.status).toBe(404);
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevSwagger === undefined) delete process.env.ENABLE_SWAGGER_DOCS;
      else process.env.ENABLE_SWAGGER_DOCS = prevSwagger;
    }
  });

  it("GET /jobs/:job_id đọc progress trực tiếp từ RAM fast-path (0 query jobStore.get khi đang chạy)", async () => {
    let storeGetCalls = 0;
    const trackedStore: JobStore = {
      async create(job) {
        return jobStore.create(job);
      },
      async get(jobId) {
        storeGetCalls += 1;
        return jobStore.get(jobId);
      },
      async update(jobId, patch) {
        return jobStore.update(jobId, patch);
      },
    };

    let activeProgress: {
      percent: number;
      stage: "generating_docs";
      message: string;
      completed_steps: number;
      total_steps: number;
      elapsed_seconds: number;
    } | null = {
      percent: 61,
      stage: "generating_docs",
      message: "Đang sinh tài liệu AI (12/20 lô)",
      completed_steps: 12,
      total_steps: 20,
      elapsed_seconds: 42,
    };

    const fastQueue: JobQueue = {
      enqueue: () => undefined,
      getProgress: (id) => (id === "doc_job_live_ram_01" ? activeProgress : null),
    };

    const fastApp = createApp(trackedStore, fastQueue);

    // 1. Khi job đang chạy trong RAM -> trả thẳng 200 kèm progress mà KHÔNG gọi jobStore.get() lần nào
    const poll1 = await request(fastApp)
      .get("/api/v1/docs/jobs/doc_job_live_ram_01")
      .set("X-API-Key", VALID_API_KEY);
    const poll2 = await request(fastApp)
      .get("/api/v1/docs/jobs/doc_job_live_ram_01")
      .set("X-API-Key", VALID_API_KEY);

    expect(poll1.status).toBe(200);
    expect(poll1.body).toEqual({
      job_id: "doc_job_live_ram_01",
      status: "processing",
      progress: activeProgress,
    });
    expect(poll2.status).toBe(200);
    expect(storeGetCalls).toBe(0);

    // 2. Khi job kết thúc (RAM xóa progress -> trả null) -> rơi về đọc jobStore.get() bình thường
    activeProgress = null;
    const afterDone = await request(fastApp)
      .get("/api/v1/docs/jobs/doc_job_live_ram_01")
      .set("X-API-Key", VALID_API_KEY);
    expect(afterDone.status).toBe(404);
    expect(storeGetCalls).toBe(1);
  });

  it("Tối ưu băng thông & bảo vệ spam: ETag 304 cho job done, tách rate limit POST/GET và tránh select(*) kéo JSONB từ Supabase", async () => {
    const prevAnalyzeMax = process.env.ANALYZE_RATE_LIMIT_MAX;
    const prevApiMax = process.env.API_RATE_LIMIT_MAX;
    const prevWin = process.env.API_RATE_LIMIT_WINDOW_MS;

    try {
      // 1. ETag & 304 Not Modified cho job done (0 byte body khi If-None-Match khớp)
      const doneJobId = "doc_job_etag_304_01";
      const resultPath = await fileStorage.saveJobResult(doneJobId, {
        job_id: doneJobId,
        status: "done",
        commit_sha: "abc1234567890",
        code_map: [
          {
            node_id: "fn_demo",
            name: "demo",
            file_path: "src/demo.ts",
            start_line: 1,
            end_line: 3,
            calls: [],
          },
        ],
        documents: [
          {
            doc_id: "doc_overview",
            title: "Overview",
            path: "overview.md",
            markdown: "# Demo",
            mermaid_diagram: null,
            source_node_ids: ["fn_demo"],
          },
        ],
      });

      const selectColsHistory: string[] = [];
      const rawRow: JobRecord = {
        job_id: doneJobId,
        repo_url: "https://github.com/example/etag-repo",
        branch: "main",
        commit_sha: "abc1234567890",
        changed_files: [],
        status: "done",
        result_path: resultPath,
        code_map: [
          {
            node_id: "fn_demo",
            name: "demo",
            file_path: "src/demo.ts",
            start_line: 1,
            end_line: 3,
            calls: [],
          },
        ],
        documents: [
          {
            doc_id: "doc_overview",
            title: "Overview",
            path: "overview.md",
            markdown: "# Demo",
            mermaid_diagram: null,
            source_node_ids: ["fn_demo"],
          },
        ],
        metadata: { doc_granularity: "module" },
        error: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };

      const spyClient = {
        from() {
          return {
            select(cols: string) {
              selectColsHistory.push(cols);
              return {
                eq() {
                  return {
                    async maybeSingle() {
                      if (cols === "code_map, documents") {
                        return {
                          data: { code_map: rawRow.code_map, documents: rawRow.documents },
                          error: null,
                        };
                      }
                      const { code_map: _c, documents: _d, ...lightweight } = rawRow;
                      return { data: lightweight, error: null };
                    },
                  };
                },
              };
            },
          };
        },
      } as unknown as SupabaseClient;

      const spyStore = new SupabaseJobStore(spyClient, fileStorage);
      const etagApp = createApp(spyStore, queue);

      // Lần đọc 1: file local tồn tại -> CHỈ query cột nhẹ từ Supabase (không kéo code_map/documents)
      const firstGet = await request(etagApp)
        .get(`/api/v1/docs/jobs/${doneJobId}`)
        .set("X-API-Key", VALID_API_KEY);
      expect(firstGet.status).toBe(200);
      expect(firstGet.body.status).toBe("done");
      expect(firstGet.body.documents.length).toBe(1);
      expect(firstGet.headers.etag).toBe(`W/"${doneJobId}-abc1234567890"`);
      expect(selectColsHistory).toHaveLength(1);
      expect(selectColsHistory[0]).not.toContain("code_map");
      expect(selectColsHistory[0]).not.toContain("documents");

      // Lần đọc 2 gửi If-None-Match khớp ETag -> trả 304 Not Modified (body rỗng 0 byte)
      const cachedGet = await request(etagApp)
        .get(`/api/v1/docs/jobs/${doneJobId}`)
        .set("X-API-Key", VALID_API_KEY)
        .set("If-None-Match", firstGet.headers.etag as string);
      expect(cachedGet.status).toBe(304);
      expect(cachedGet.text).toBe("");

      // Xóa file local -> lúc này jobStore.get() mới truy vấn fallback `code_map, documents` từ Supabase
      await fs.rm(path.resolve(tmpRoot, resultPath), { force: true });
      const recovered = await spyStore.get(doneJobId);
      expect(recovered?.documents?.length).toBe(1);
      expect(selectColsHistory[selectColsHistory.length - 1]).toBe("code_map, documents");

      // 2. Tách Rate Limit riêng: POST /analyze giới hạn chặt (1/min), không chặn GET /jobs/:job_id (10/min)
      process.env.ANALYZE_RATE_LIMIT_MAX = "1";
      process.env.API_RATE_LIMIT_MAX = "10";
      process.env.API_RATE_LIMIT_WINDOW_MS = "60000";

      const splitApp = createApp(jobStore, queue);
      const p1 = await request(splitApp)
        .post("/api/v1/docs/analyze")
        .set("X-API-Key", VALID_API_KEY)
        .send({ repo_url: "https://github.com/example/split-1" });
      const p2 = await request(splitApp)
        .post("/api/v1/docs/analyze")
        .set("X-API-Key", VALID_API_KEY)
        .send({ repo_url: "https://github.com/example/split-2" });
      expect(p1.status).toBe(202);
      expect(p2.status).toBe(429);
      expect(p2.body.error.code).toBe("RATE_LIMITED");

      // Trong khi đó GET /jobs/:job_id vẫn hoạt động bình thường nhờ bucket riêng
      const g1 = await request(splitApp)
        .get(`/api/v1/docs/jobs/${p1.body.job_id}`)
        .set("X-API-Key", VALID_API_KEY);
      expect(g1.status).toBe(200);
    } finally {
      if (prevAnalyzeMax === undefined) delete process.env.ANALYZE_RATE_LIMIT_MAX;
      else process.env.ANALYZE_RATE_LIMIT_MAX = prevAnalyzeMax;
      if (prevApiMax === undefined) delete process.env.API_RATE_LIMIT_MAX;
      else process.env.API_RATE_LIMIT_MAX = prevApiMax;
      if (prevWin === undefined) delete process.env.API_RATE_LIMIT_WINDOW_MS;
      else process.env.API_RATE_LIMIT_WINDOW_MS = prevWin;
    }
  });
});
