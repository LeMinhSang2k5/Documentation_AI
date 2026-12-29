import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  QueueShuttingDownError,
  TreeSitterJobQueue,
  type JobQueue,
} from "../../../../src/api/jobQueue.js";
import { createApp, registerGracefulShutdown } from "../../../../src/index.js";
import { LocalFileStorage } from "../../../../src/storage/fileStorage.js";
import type { JobStore } from "../../../../src/storage/jobStore.js";
import type { JobPatch, JobRecord, NewJobRecord } from "../../../../src/types/index.js";

const mockCloneGithubRepository = vi.fn();

vi.mock("../../../../src/utils/gitClient.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../src/utils/gitClient.js")>();
  return {
    ...actual,
    cloneGithubRepository: (...args: unknown[]) => mockCloneGithubRepository(...args),
    resolveGithubBranchHeadCommit: vi.fn(async () => null),
    diffChangedFilesBetweenCommits: vi.fn(async () => null),
  };
});

class InMemoryJobStore implements JobStore {
  private readonly jobs = new Map<string, JobRecord>();

  async create(job: NewJobRecord): Promise<JobRecord> {
    const now = new Date().toISOString();
    const record: JobRecord = { ...job, created_at: now, updated_at: now };
    this.jobs.set(job.job_id, record);
    return record;
  }

  async get(jobId: string): Promise<JobRecord | null> {
    return this.jobs.get(jobId) ?? null;
  }

  async update(jobId: string, patch: JobPatch): Promise<JobRecord> {
    const existing = this.jobs.get(jobId);
    if (!existing) throw new Error(`Job not found: ${jobId}`);
    const updated: JobRecord = {
      ...existing,
      ...patch,
      updated_at: new Date().toISOString(),
    };
    this.jobs.set(jobId, updated);
    return updated;
  }

  async markStaleProcessingJobsFailed(): Promise<number> {
    return 0;
  }
}

async function seedProcessingJob(store: InMemoryJobStore, jobId: string): Promise<void> {
  await store.create({
    job_id: jobId,
    repo_url: "https://github.com/example/graceful-demo",
    branch: "main",
    commit_sha: null,
    changed_files: [],
    status: "processing",
    result_path: null,
    code_map: null,
    documents: null,
    metadata: { doc_granularity: "module" },
    error: null,
  });
}

describe("Graceful Shutdown (SIGTERM / SIGINT)", () => {
  const originalApiKey = process.env.API_KEY;
  let tmpRoot: string;
  let reposDir: string;
  let fileStorage: LocalFileStorage;
  let store: InMemoryJobStore;

  const basePayload = {
    repo_url: "https://github.com/example/graceful-demo",
    branch: "main",
    commit_sha: null,
    changed_files: [] as string[],
  };

  beforeEach(async () => {
    process.env.API_KEY = "test-graceful-api-key";
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "docgen-shutdown-"));
    reposDir = path.join(tmpRoot, "repos");
    fileStorage = new LocalFileStorage(tmpRoot);
    store = new InMemoryJobStore();
    mockCloneGithubRepository.mockReset();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (originalApiKey === undefined) delete process.env.API_KEY;
    else process.env.API_KEY = originalApiKey;
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("TreeSitterJobQueue.shutdown(): hủy ngay job đang chờ, chờ job đang chạy hoàn tất trong timeoutMs và chặn enqueue mới", async () => {
    let releaseClone!: () => void;
    let cloneStartedResolve!: () => void;
    const cloneStarted = new Promise<void>((resolve) => {
      cloneStartedResolve = resolve;
    });
    const cloneGate = new Promise<void>((resolve) => {
      releaseClone = resolve;
    });

    mockCloneGithubRepository.mockImplementation(async (_url: string, destDir: string) => {
      cloneStartedResolve();
      await cloneGate;
      await fs.mkdir(path.join(destDir, "src"), { recursive: true });
      await fs.writeFile(
        path.join(destDir, "src", "index.ts"),
        "export function okFn(x: number) { return x; }\n",
        "utf-8"
      );
      return {
        repoDir: destDir,
        branch: "main",
        commitSha: "1111111111111111111111111111111111111111",
      };
    });

    const queue = new TreeSitterJobQueue(store, fileStorage, {
      reposBaseDir: reposDir,
      llmProvider: "mock",
      maxConcurrency: 1,
      interDocDelayMs: 0,
    });

    await seedProcessingJob(store, "job_active_ok");
    await seedProcessingJob(store, "job_queued_abort");

    queue.enqueue("job_active_ok", basePayload);
    queue.enqueue("job_queued_abort", basePayload);

    await cloneStarted;

    const shutdownPromise = queue.shutdown({ timeoutMs: 10_000 });
    expect(queue.isShuttingDown()).toBe(true);
    expect(() => queue.enqueue("job_after_shutdown", basePayload)).toThrow(QueueShuttingDownError);

    // Job đang chờ phải được đánh dấu failed ngay cả TRƯỚC khi job đang chạy kết thúc
    await new Promise((r) => setTimeout(r, 20));
    const abortedJob = await store.get("job_queued_abort");
    expect(abortedJob?.status).toBe("failed");
    expect(abortedJob?.error?.code).toBe("SERVER_SHUTDOWN");
    expect(queue.getProgress("job_queued_abort")).toBeNull();

    // Cho phép job đang chạy hoàn tất trong timeoutMs
    releaseClone();
    const result = await shutdownPromise;

    expect(result.abortedQueuedJobIds).toEqual(["job_queued_abort"]);
    expect(result.completedActiveJobIds).toEqual(["job_active_ok"]);
    expect(result.timedOutActiveJobIds).toEqual([]);

    const activeJob = await store.get("job_active_ok");
    expect(activeJob?.status).toBe("done");
  });

  it("TreeSitterJobQueue.shutdown(): cưỡng chế fail job treo quá timeoutMs, xóa cloneDir và không để worker trễ ghi đè done", async () => {
    let releaseClone!: () => void;
    let cloneStartedResolve!: () => void;
    const cloneStarted = new Promise<void>((resolve) => {
      cloneStartedResolve = resolve;
    });
    const cloneGate = new Promise<void>((resolve) => {
      releaseClone = resolve;
    });

    mockCloneGithubRepository.mockImplementation(async (_url: string, destDir: string) => {
      await fs.mkdir(path.join(destDir, "src"), { recursive: true });
      await fs.writeFile(
        path.join(destDir, "src", "slow.ts"),
        "export function slowFn() { return 1; }\n",
        "utf-8"
      );
      cloneStartedResolve();
      await cloneGate;
      return {
        repoDir: destDir,
        branch: "main",
        commitSha: "2222222222222222222222222222222222222222",
      };
    });

    const queue = new TreeSitterJobQueue(store, fileStorage, {
      reposBaseDir: reposDir,
      llmProvider: "mock",
      maxConcurrency: 1,
      interDocDelayMs: 0,
    });

    await seedProcessingJob(store, "job_hung");
    queue.enqueue("job_hung", basePayload);
    await cloneStarted;

    const p1 = queue.shutdown({ timeoutMs: 60 });
    const p2 = queue.shutdown({ timeoutMs: 60 });
    expect(p1).toBe(p2);

    const res = await p1;
    expect(res.timedOutActiveJobIds).toEqual(["job_hung"]);
    expect(res.completedActiveJobIds).toEqual([]);

    const failedRecord = await store.get("job_hung");
    expect(failedRecord?.status).toBe("failed");
    expect(failedRecord?.error?.code).toBe("SERVER_SHUTDOWN");
    expect(queue.getProgress("job_hung")).toBeNull();

    // Thư mục clone tạm phải bị dọn sạch sau timeout
    await expect(fs.access(path.join(reposDir, "job_hung"))).rejects.toThrow();

    // Nhả cloneGate trễ -> worker KHÔNG được ghi đè failed về done
    releaseClone();
    await new Promise((r) => setTimeout(r, 80));
    const afterLateFinish = await store.get("job_hung");
    expect(afterLateFinish?.status).toBe("failed");
    expect(afterLateFinish?.error?.code).toBe("SERVER_SHUTDOWN");
  });

  it("HTTP layer: trả 503 ở /health và POST /api/v1/docs/analyze khi server đang shutting down (không tạo bản ghi rác)", async () => {
    const createSpy = vi.spyOn(store, "create");
    const shuttingDownQueue: JobQueue = {
      enqueue: vi.fn(),
      isShuttingDown: () => true,
    };
    const app = createApp(store, shuttingDownQueue);

    const healthRes = await request(app).get("/health");
    expect(healthRes.status).toBe(503);
    expect(healthRes.body.status).toBe("shutting_down");

    const analyzeRes = await request(app)
      .post("/api/v1/docs/analyze")
      .set("X-API-Key", "test-graceful-api-key")
      .send(basePayload);

    expect(analyzeRes.status).toBe(503);
    expect(analyzeRes.headers["retry-after"]).toBe("30");
    expect(analyzeRes.body.error?.code).toBe("SERVER_SHUTTING_DOWN");
    expect(createSpy).not.toHaveBeenCalled();
  });

  it("HTTP layer: xử lý race condition khi enqueue ném QueueShuttingDownError -> cập nhật job failed & trả 503", async () => {
    const racingQueue: JobQueue = {
      isShuttingDown: () => false,
      enqueue: () => {
        throw new QueueShuttingDownError();
      },
    };
    const updateSpy = vi.spyOn(store, "update");
    const app = createApp(store, racingQueue);

    const res = await request(app)
      .post("/api/v1/docs/analyze")
      .set("X-API-Key", "test-graceful-api-key")
      .send(basePayload);

    expect(res.status).toBe(503);
    expect(res.headers["retry-after"]).toBe("30");
    expect(res.body.error?.code).toBe("SERVER_SHUTTING_DOWN");
    expect(updateSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        status: "failed",
        error: expect.objectContaining({ code: "SERVER_SHUTDOWN" }),
      })
    );
  });

  it("registerGracefulShutdown: xử lý SIGTERM/SIGINT idempotent, đóng server + chờ queue và gọi onExit(0)", async () => {
    const proc = new EventEmitter();
    const closeIdleConnections = vi.fn();
    const closeAllConnections = vi.fn();
    const server = {
      close: vi.fn((cb: (err?: Error) => void) => cb()),
      closeIdleConnections,
      closeAllConnections,
    };
    const jobQueue: JobQueue = {
      enqueue: vi.fn(),
      shutdown: vi.fn(async () => ({
        abortedQueuedJobIds: [],
        completedActiveJobIds: [],
        timedOutActiveJobIds: [],
      })),
    };
    const onExit = vi.fn();

    const handle = registerGracefulShutdown({
      server,
      jobQueue,
      timeoutMs: 200,
      processRef: proc,
      onExit,
    });

    proc.emit("SIGTERM");
    proc.emit("SIGINT");

    await vi.waitFor(() => expect(onExit).toHaveBeenCalledTimes(1));
    expect(onExit).toHaveBeenCalledWith(0);
    expect(server.close).toHaveBeenCalledTimes(1);
    expect(closeIdleConnections).toHaveBeenCalledTimes(1);
    expect(jobQueue.shutdown).toHaveBeenCalledTimes(1);

    handle.dispose();
    expect(proc.listenerCount("SIGTERM")).toBe(0);
    expect(proc.listenerCount("SIGINT")).toBe(0);
  });

  it("registerGracefulShutdown: gọi closeAllConnections khi server.close treo và gọi onExit(1) khi shutdown lỗi", async () => {
    const proc1 = new EventEmitter();
    const closeAllConnections = vi.fn();
    const hangingServer = {
      close: vi.fn(() => undefined),
      closeIdleConnections: vi.fn(),
      closeAllConnections,
    };
    const okQueue: JobQueue = {
      enqueue: vi.fn(),
      shutdown: vi.fn(async () => ({
        abortedQueuedJobIds: [],
        completedActiveJobIds: [],
        timedOutActiveJobIds: [],
      })),
    };
    const onExit1 = vi.fn();

    const h1 = registerGracefulShutdown({
      server: hangingServer,
      jobQueue: okQueue,
      timeoutMs: 40,
      processRef: proc1,
      onExit: onExit1,
    });
    await h1.shutdown("SIGTERM");
    expect(closeAllConnections).toHaveBeenCalledTimes(1);
    expect(onExit1).toHaveBeenCalledWith(0);
    h1.dispose();

    const proc2 = new EventEmitter();
    const failingServer = {
      close: vi.fn((cb: (err?: Error) => void) => cb(new Error("close failed"))),
    };
    const onExit2 = vi.fn();
    const h2 = registerGracefulShutdown({
      server: failingServer,
      jobQueue: okQueue,
      timeoutMs: 100,
      processRef: proc2,
      onExit: onExit2,
    });
    await h2.shutdown("SIGINT");
    expect(onExit2).toHaveBeenCalledWith(1);
    h2.dispose();
  });
});
