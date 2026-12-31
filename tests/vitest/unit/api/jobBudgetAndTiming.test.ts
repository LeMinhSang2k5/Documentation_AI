import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  JobBudgetExceededError,
  LLMClient,
  MetricsTracker,
} from "../../../../src/ai_harness/index.js";
import {
  DEFAULT_MAX_TOKENS_PER_JOB,
  TreeSitterJobQueue,
} from "../../../../src/api/jobQueue.js";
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

async function waitForTerminal(
  store: InMemoryJobStore,
  jobId: string,
  timeoutMs = 10_000
): Promise<JobRecord> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rec = await store.get(jobId);
    if (rec && rec.status !== "processing") return rec;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

describe("Stage Timing Breakdown, Per-Job Timeout & Token Budget Guard", () => {
  let tmpRoot: string;
  let reposDir: string;
  let fileStorage: LocalFileStorage;
  let store: InMemoryJobStore;

  const payload = {
    repo_url: "https://github.com/example/budget-demo",
    branch: "main",
    commit_sha: null,
    changed_files: [] as string[],
  };

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "docgen-budget-timing-"));
    reposDir = path.join(tmpRoot, "repos");
    fileStorage = new LocalFileStorage(tmpRoot);
    store = new InMemoryJobStore();
    mockCloneGithubRepository.mockReset();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  async function seedJob(jobId: string, granularity: "module" | "node" = "module"): Promise<void> {
    await store.create({
      job_id: jobId,
      repo_url: payload.repo_url,
      branch: payload.branch,
      commit_sha: null,
      changed_files: [],
      status: "processing",
      result_path: null,
      code_map: null,
      documents: null,
      metadata: { doc_granularity: granularity },
      error: null,
    });
  }

  it("LLMClient chặn gọi tiếp ngay khi vượt maxTotalTokens hoặc quá jobDeadlineAt (Fail-Fast) và DEFAULT_MAX_TOKENS_PER_JOB mặc định = 0 (tắt)", async () => {
    expect(DEFAULT_MAX_TOKENS_PER_JOB).toBe(0);
    const metrics = new MetricsTracker();
    metrics.recordLLMUsage({ promptTokens: 400, completionTokens: 200, totalTokens: 600 });
    expect(metrics.getTotalTokens()).toBe(600);

    const tokenCappedLlm = new LLMClient({
      provider: "mock",
      metrics,
      maxTotalTokens: 500,
    });
    await expect(
      tokenCappedLlm.generate({
        systemPrompt: "sys",
        userPrompt: "usr",
      })
    ).rejects.toMatchObject({
      name: "JobBudgetExceededError",
      code: "JOB_TOKEN_BUDGET_EXCEEDED",
    });

    const expiredLlm = new LLMClient({
      provider: "mock",
      metrics: new MetricsTracker(),
      jobDeadlineAt: Date.now() - 10,
    });
    await expect(
      expiredLlm.generate({
        systemPrompt: "sys",
        userPrompt: "usr",
      })
    ).rejects.toBeInstanceOf(JobBudgetExceededError);
  });

  it("TreeSitterJobQueue ghi timing_ms chi tiết từng chặng vào metadata + metrics.json và kích hoạt cleanup ổ đĩa", async () => {
    mockCloneGithubRepository.mockImplementationOnce(async (_url: string, destDir: string) => {
      await fs.mkdir(path.join(destDir, "src"), { recursive: true });
      await fs.writeFile(
        path.join(destDir, "src", "calc.ts"),
        "export function sum(a: number, b: number) { return a + b; }\n",
        "utf-8"
      );
      return {
        repoDir: destDir,
        branch: "main",
        commitSha: "1234567890abcdef1234567890abcdef12345678",
      };
    });

    const cleanupSpy = vi.spyOn(fileStorage, "pruneOldJobDirs");

    const queue = new TreeSitterJobQueue(store, fileStorage, {
      reposBaseDir: reposDir,
      llmProvider: "mock",
      docGranularity: "module",
      interDocDelayMs: 0,
      diskCleanupIntervalMs: 1,
    });

    const jobId = "doc_job_timing_01";
    await seedJob(jobId, "module");
    queue.enqueue(jobId, payload);

    const done = await waitForTerminal(store, jobId);
    expect(done.status).toBe("done");

    const timing = done.metadata?.timing_ms as Record<string, number> | undefined;
    expect(timing).toBeDefined();
    for (const key of [
      "queue_wait_ms",
      "clone_ms",
      "parse_ms",
      "ai_docs_ms",
      "overview_ms",
      "save_ms",
      "total_ms",
    ]) {
      expect(typeof timing?.[key]).toBe("number");
      expect(timing![key]).toBeGreaterThanOrEqual(0);
    }

    const metricsPath = path.join(tmpRoot, "data", "jobs", jobId, "metrics.json");
    const metricsJson = JSON.parse(await fs.readFile(metricsPath, "utf-8")) as Record<
      string,
      unknown
    >;
    expect(metricsJson.timing_ms).toEqual(timing);

    await vi.waitFor(() => expect(cleanupSpy).toHaveBeenCalledTimes(1));
  });

  it("TreeSitterJobQueue Fail-Fast với mã JOB_TOKEN_BUDGET_EXCEEDED khi vượt maxTokensPerJob (chế độ node)", async () => {
    mockCloneGithubRepository.mockImplementationOnce(async (_url: string, destDir: string) => {
      await fs.mkdir(path.join(destDir, "src", "a"), { recursive: true });
      await fs.mkdir(path.join(destDir, "src", "b"), { recursive: true });
      await fs.writeFile(
        path.join(destDir, "src", "a", "one.ts"),
        "export function fnOne(x: number) { if (x > 0) return x * 2; return 0; }\n",
        "utf-8"
      );
      await fs.writeFile(
        path.join(destDir, "src", "b", "two.ts"),
        "export function fnTwo(y: number) { if (y > 0) return y + 3; return 0; }\n",
        "utf-8"
      );
      return {
        repoDir: destDir,
        branch: "main",
        commitSha: "abcdef1234567890abcdef1234567890abcdef12",
      };
    });

    const queue = new TreeSitterJobQueue(store, fileStorage, {
      reposBaseDir: reposDir,
      llmProvider: "mock",
      docGranularity: "node",
      interDocDelayMs: 0,
      maxTokensPerJob: 50,
    });

    const jobId = "doc_job_token_budget_01";
    await seedJob(jobId, "node");
    queue.enqueue(jobId, { ...payload, granularity: "node" });

    const failed = await waitForTerminal(store, jobId);
    expect(failed.status).toBe("failed");
    expect(failed.error?.code).toBe("JOB_TOKEN_BUDGET_EXCEEDED");
    await vi.waitFor(async () => {
      await expect(fs.access(path.join(reposDir, jobId))).rejects.toThrow();
    });
  });

  it("TreeSitterJobQueue Fail-Fast với mã JOB_EXECUTION_TIMEOUT khi job vượt quá jobTimeoutMs và dọn sạch cloneDir", async () => {
    let releaseClone!: () => void;
    const cloneGate = new Promise<void>((resolve) => {
      releaseClone = resolve;
    });

    mockCloneGithubRepository.mockImplementationOnce(async (_url: string, destDir: string) => {
      await fs.mkdir(destDir, { recursive: true });
      await cloneGate;
      return {
        repoDir: destDir,
        branch: "main",
        commitSha: "9999999999999999999999999999999999999999",
      };
    });

    const queue = new TreeSitterJobQueue(store, fileStorage, {
      reposBaseDir: reposDir,
      llmProvider: "mock",
      interDocDelayMs: 0,
      jobTimeoutMs: 60,
    });

    const jobId = "doc_job_timeout_01";
    await seedJob(jobId, "module");
    queue.enqueue(jobId, payload);

    const failed = await waitForTerminal(store, jobId);
    expect(failed.status).toBe("failed");
    expect(failed.error?.code).toBe("JOB_EXECUTION_TIMEOUT");

    releaseClone();
    await new Promise((r) => setTimeout(r, 40));
    await expect(fs.access(path.join(reposDir, jobId))).rejects.toThrow();
  });
});
