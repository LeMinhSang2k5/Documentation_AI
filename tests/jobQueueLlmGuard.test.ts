import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalFileStorage } from "../src/storage/fileStorage.js";
import type { JobStore } from "../src/storage/jobStore.js";
import type { JobPatch, JobRecord, NewJobRecord } from "../src/types/index.js";

const mockCloneGithubRepository = vi.fn();

vi.mock("../src/utils/gitClient.js", async () => {
  const actual = await vi.importActual<typeof import("../src/utils/gitClient.js")>(
    "../src/utils/gitClient.js"
  );
  return {
    ...actual,
    cloneGithubRepository: (...args: unknown[]) => mockCloneGithubRepository(...args),
    diffChangedFilesBetweenCommits: vi.fn(async () => null),
  };
});

import {
  DEFAULT_MAX_AI_MODULES,
  DEFAULT_MAX_AI_NODE_BATCHES,
  isAllowMockFallbackEnabled,
  MockJobQueue,
  TreeSitterJobQueue,
} from "../src/api/jobQueue.js";

class InMemoryJobStore implements JobStore {
  private readonly records = new Map<string, JobRecord>();

  async create(record: NewJobRecord): Promise<JobRecord> {
    const now = new Date().toISOString();
    const created: JobRecord = {
      ...record,
      created_at: now,
      updated_at: now,
    };
    this.records.set(created.job_id, created);
    return created;
  }

  async get(jobId: string): Promise<JobRecord | null> {
    return this.records.get(jobId) ?? null;
  }

  async update(jobId: string, patch: JobPatch): Promise<JobRecord> {
    const existing = this.records.get(jobId);
    if (!existing) throw new Error(`Job not found: ${jobId}`);
    const updated: JobRecord = {
      ...existing,
      ...patch,
      updated_at: new Date().toISOString(),
    };
    this.records.set(jobId, updated);
    return updated;
  }
}

async function waitForTerminalStatus(
  store: InMemoryJobStore,
  jobId: string,
  timeoutMs = 10_000
): Promise<JobRecord> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = await store.get(jobId);
    if (job && (job.status === "done" || job.status === "failed")) {
      return job;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timeout waiting for job ${jobId}`);
}

const GUARD_ENV_KEYS = [
  "LLM_PROVIDER",
  "LLM_API_KEY",
  "GEMINI_API_KEY",
  "OPENAI_API_KEY",
  "GROQ_API_KEY",
  "OPENROUTER_API_KEY",
  "ALLOW_MOCK_FALLBACK",
  "MAX_AI_MODULES",
  "MAX_AI_NODE_BATCHES",
] as const;

describe("TreeSitterJobQueue LLM Guard, Limits & Mock Path Hardening (Đầu việc #2)", () => {
  let tmpRoot: string;
  let jobsDir: string;
  let reposDir: string;
  let store: InMemoryJobStore;
  let fileStorage: LocalFileStorage;
  const envBackup: Partial<Record<(typeof GUARD_ENV_KEYS)[number], string | undefined>> = {};

  beforeEach(async () => {
    for (const key of GUARD_ENV_KEYS) {
      envBackup[key] = process.env[key];
    }
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "codedoc-llm-guard-"));
    jobsDir = path.join(tmpRoot, "jobs");
    reposDir = path.join(tmpRoot, "repos");
    store = new InMemoryJobStore();
    fileStorage = new LocalFileStorage(jobsDir);

    mockCloneGithubRepository.mockReset();
    mockCloneGithubRepository.mockImplementation(async (_url: string, targetDir: string) => {
      await fs.mkdir(path.join(targetDir, "src"), { recursive: true });
      await fs.writeFile(
        path.join(targetDir, "src", "calc.ts"),
        "export function addNumbers(a: number, b: number): number { return a + b; }\n",
        "utf-8"
      );
      return {
        repoDir: targetDir,
        branch: "main",
        commitSha: "1111222233334444555566667777888899990000",
      };
    });
  });

  afterEach(async () => {
    for (const key of GUARD_ENV_KEYS) {
      if (envBackup[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = envBackup[key];
      }
    }
    vi.restoreAllMocks();
    await fs
      .rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      .catch(() => undefined);
  });

  it("chặn tự tụt ngầm về mock khi thiếu API key và ALLOW_MOCK_FALLBACK=false (status=failed, LLM_API_KEY_NOT_CONFIGURED)", async () => {
    process.env.LLM_PROVIDER = "gemini";
    process.env.LLM_API_KEY = "";
    process.env.GEMINI_API_KEY = "";
    process.env.GROQ_API_KEY = "";
    process.env.OPENROUTER_API_KEY = "";
    process.env.ALLOW_MOCK_FALLBACK = "false";

    const saveSpy = vi.spyOn(fileStorage, "saveJobResult");
    const jobId = "doc_job_guard_fail_01";
    const payload = {
      repo_url: "https://github.com/example/llm-guard",
      branch: "main",
      commit_sha: null,
      changed_files: [],
      granularity: "module" as const,
    };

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
      metadata: {},
      error: null,
    });

    const queue = new TreeSitterJobQueue(store, fileStorage, {
      reposBaseDir: reposDir,
      interDocDelayMs: 0,
    });
    queue.enqueue(jobId, payload);

    const terminal = await waitForTerminalStatus(store, jobId);
    expect(terminal.status).toBe("failed");
    expect(terminal.error?.code).toBe("LLM_API_KEY_NOT_CONFIGURED");
    expect(terminal.error?.message).toContain("LLM_API_KEY_NOT_CONFIGURED");
    expect(terminal.documents).toBeNull();
    expect(saveSpy).not.toHaveBeenCalled();
  });

  it("chặn cả trường hợp LLM_PROVIDER để trống khi ALLOW_MOCK_FALLBACK=false", async () => {
    delete process.env.LLM_PROVIDER;
    process.env.LLM_API_KEY = "";
    process.env.GEMINI_API_KEY = "";
    process.env.GROQ_API_KEY = "";
    process.env.OPENROUTER_API_KEY = "";
    process.env.ALLOW_MOCK_FALLBACK = "false";

    expect(isAllowMockFallbackEnabled()).toBe(false);

    const jobId = "doc_job_guard_fail_02";
    const payload = {
      repo_url: "https://github.com/example/llm-guard-empty-provider",
      branch: "main",
      commit_sha: null,
      changed_files: [],
      granularity: "module" as const,
    };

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
      metadata: {},
      error: null,
    });

    const queue = new TreeSitterJobQueue(store, fileStorage, {
      reposBaseDir: reposDir,
      interDocDelayMs: 0,
    });
    queue.enqueue(jobId, payload);

    const terminal = await waitForTerminalStatus(store, jobId);
    expect(terminal.status).toBe("failed");
    expect(terminal.error?.code).toBe("LLM_API_KEY_NOT_CONFIGURED");
  });

  it("cho phép fallback sang mock khi ALLOW_MOCK_FALLBACK=true ở chế độ dev/test không có API key", async () => {
    process.env.LLM_PROVIDER = "gemini";
    process.env.LLM_API_KEY = "";
    process.env.GEMINI_API_KEY = "";
    process.env.GROQ_API_KEY = "";
    process.env.OPENROUTER_API_KEY = "";
    process.env.ALLOW_MOCK_FALLBACK = "true";

    expect(isAllowMockFallbackEnabled()).toBe(true);

    const jobId = "doc_job_guard_allow_mock";
    const payload = {
      repo_url: "https://github.com/example/llm-guard-mock-allowed",
      branch: "main",
      commit_sha: null,
      changed_files: [],
      granularity: "module" as const,
    };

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
      metadata: {},
      error: null,
    });

    const queue = new TreeSitterJobQueue(store, fileStorage, {
      reposBaseDir: reposDir,
      interDocDelayMs: 0,
    });
    queue.enqueue(jobId, payload);

    const terminal = await waitForTerminalStatus(store, jobId);
    expect(terminal.status).toBe("done");
    expect(terminal.metadata.llm_provider).toBe("mock");
    expect(Array.isArray(terminal.documents) && terminal.documents.length > 0).toBe(true);
  });

  it("khởi tạo TreeSitterJobQueue không truyền env có maxModuleDocs === 40 và maxNodeBatches === 60", () => {
    delete process.env.MAX_AI_MODULES;
    delete process.env.MAX_AI_NODE_BATCHES;

    const queue = new TreeSitterJobQueue(store, fileStorage, {
      reposBaseDir: reposDir,
    });
    const internal = queue as unknown as {
      maxModuleDocs: number;
      maxNodeBatches: number;
    };

    expect(DEFAULT_MAX_AI_MODULES).toBe(40);
    expect(DEFAULT_MAX_AI_NODE_BATCHES).toBe(60);
    expect(internal.maxModuleDocs).toBe(40);
    expect(internal.maxNodeBatches).toBe(60);
  });

  it("MockJobQueue tự fallback sang experiments/results/week1/sample_for_group_2_2.json khi file mặc định không tồn tại", async () => {
    const jobId = "doc_job_mock_week1_fallback";
    const payload = {
      repo_url: "https://github.com/example/mock-fallback",
      branch: "main",
      commit_sha: null,
      changed_files: [],
    };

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
      metadata: {},
      error: null,
    });

    const queue = new MockJobQueue(store, fileStorage, {
      delayMs: 10,
      sampleFilePath: path.join(tmpRoot, "does-not-exist.json"),
    });
    queue.enqueue(jobId, payload);

    const terminal = await waitForTerminalStatus(store, jobId);
    expect(terminal.status).toBe("done");
    expect(Array.isArray(terminal.code_map) && terminal.code_map.length > 0).toBe(true);
    expect(Array.isArray(terminal.documents) && terminal.documents.length > 0).toBe(true);
  });
});
