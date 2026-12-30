import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalFileStorage } from "../../../src/storage/fileStorage.js";
import { LLMClient } from "../../../src/ai_harness/index.js";
import type { JobStore } from "../../../src/storage/jobStore.js";
import type { JobPatch, JobRecord, NewJobRecord } from "../../../src/types/index.js";

const mockCloneGithubRepository = vi.fn();
const mockDiffChangedFilesBetweenCommits = vi.fn();

vi.mock("../../../src/utils/gitClient.js", async () => {
  const actual = await vi.importActual<typeof import("../../../src/utils/gitClient.js")>(
    "../../../src/utils/gitClient.js"
  );
  return {
    ...actual,
    cloneGithubRepository: (...args: unknown[]) => mockCloneGithubRepository(...args),
    diffChangedFilesBetweenCommits: (...args: unknown[]) =>
      mockDiffChangedFilesBetweenCommits(...args),
  };
});

import {
  groupFilesForDocumentation,
  MockJobQueue,
  QueueOverloadedError,
  TreeSitterJobQueue,
} from "../../../src/api/jobQueue.js";
import { createApiKeyRateLimiter } from "../../../src/api/rateLimit.js";

class InMemoryJobStore implements JobStore {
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

  async findLatestDoneJob(repoUrl: string, docGranularity: "module" | "node"): Promise<JobRecord | null> {
    const clean = repoUrl.replace(/\.git$/i, "");
    const done = [...this.records.values()]
      .filter(
        (r) =>
          r.status === "done" &&
          r.repo_url.replace(/\.git$/i, "") === clean &&
          (r.metadata?.doc_granularity ?? "module") === docGranularity &&
          r.changed_files.length === 0
      )
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
    return done[0] ?? null;
  }

  async update(jobId: string, patch: JobPatch): Promise<JobRecord> {
    const prev = this.records.get(jobId);
    if (!prev) throw new Error(`Missing job ${jobId}`);
    const next: JobRecord = { ...prev, ...patch, updated_at: new Date().toISOString() };
    this.records.set(jobId, next);
    return next;
  }
}

async function waitForJobTerminal(store: InMemoryJobStore, jobId: string): Promise<JobRecord> {
  for (let i = 0; i < 100; i++) {
    const rec = await store.get(jobId);
    if (rec && rec.status !== "processing") return rec;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

describe("TreeSitterJobQueue & MockJobQueue End-to-End Pipeline (TC-AI-08, TC-SEC-06, TC-UAT-01, TC-UAT-06)", () => {
  let tmpRoot: string;
  let reposDir: string;
  let fileStorage: LocalFileStorage;
  let store: InMemoryJobStore;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "docgen-pipeline-"));
    reposDir = path.join(tmpRoot, "repos");
    fileStorage = new LocalFileStorage(tmpRoot);
    store = new InMemoryJobStore();
    mockCloneGithubRepository.mockReset();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  describe("Kiểm tra đầu ra trước khi lưu job", () => {
    const jobId = "doc_job_guard";
    const files = {
      "invoice.ts": "import {price} from './price'; export function invoice() {return price();}",
      "price.ts": "export function price() {return 100;}",
      "tax.ts": "export function tax() {return 10;}",
      "fee.ts": "export function fee() {return 5;}",
    };

    async function runJob(granularity: "node" | "module", changed_files: string[] = []) {
      mockCloneGithubRepository.mockImplementation(async (_url: string, dir: string) => {
        await fs.mkdir(dir, { recursive: true });
        for (const [name, source] of Object.entries(files)) {
          await fs.writeFile(path.join(dir, name), source);
        }
        return { repoDir: dir, branch: "main", commitSha: "abcdef123456" };
      });
      const payload = {
        repo_url: "https://github.com/example/guard", branch: "main",
        commit_sha: null, changed_files, granularity,
      };
      await store.create({
        job_id: jobId, repo_url: payload.repo_url, branch: payload.branch, commit_sha: null,
        changed_files, status: "processing", result_path: null, code_map: null,
        documents: null, metadata: {}, error: null,
      });
      const queue = new TreeSitterJobQueue(store, fileStorage, {
        reposBaseDir: reposDir, llmProvider: "mock", interDocDelayMs: 0,
      });
      queue.enqueue(jobId, payload);
      return waitForJobTerminal(store, jobId);
    }

    function injectDraft(overview: boolean, fields: Record<string, unknown>) {
      const original = LLMClient.prototype.generate;
      return vi.spyOn(LLMClient.prototype, "generate").mockImplementation(async function (
        this: LLMClient, request
      ) {
        const res = await original.call(this, request);
        if ((request.mockContext?.filePath === "overview.md") !== overview) return res;
        return { ...res, rawText: JSON.stringify({
          title: "Demo", markdown: "Pricing", source_node_ids: [],
          mermaid_diagram: "flowchart TD\n A --> B", ...fields,
        }) };
      });
    }

    it.each([
      { markdown: "Gọi `fakeGhostHelper()`" },
      { source_node_ids: ["ghost_id"] },
      { title: "QUY TẮC BẮT BUỘC (v3)" },
    ])("module lỗi nội dung/ID/rò rỉ sau cả 4 lượt không ghi result.json (%j)", async (fields) => {
      const save = vi.spyOn(fileStorage, "saveJobResult");
      const generate = injectDraft(false, fields);
      const job = await runJob("module", ["price.ts"]);
      expect(job.status).toBe("failed");
      expect(generate).toHaveBeenCalledTimes(4);
      expect(save).not.toHaveBeenCalled();
    });

    it("module chỉ lỗi cú pháp Mermaid sau cả 4 lượt vẫn hoàn tất done với mermaid_diagram = null", async () => {
      const save = vi.spyOn(fileStorage, "saveJobResult");
      const generate = injectDraft(false, {
        source_node_ids: ["fn_price_price"],
        mermaid_diagram: "invalid diagram",
      });
      const job = await runJob("module", ["price.ts"]);
      expect(job.status).toBe("done");
      const moduleCalls = generate.mock.calls.filter(([r]) => r.mockContext?.filePath !== "overview.md");
      expect(moduleCalls).toHaveLength(4);
      expect(save).toHaveBeenCalledTimes(1);
      const moduleDoc = job.documents!.find((d) => d.path !== "overview.md")!;
      expect(moduleDoc.markdown).toContain("Pricing");
      expect(moduleDoc.mermaid_diagram).toBeNull();
      expect(moduleDoc.source_node_ids).toEqual(["fn_price_price"]);
      expect(job.metadata.dropped_mermaid_count).toBe(1);
    });

    it.each([
      { markdown: "Gọi `fakeGhostHelper()`" },
      { specs: [{ key: "Call", value: "`fakeGhostHelper()`" }] },
      { source_node_ids: ["fn_invoice_invoice"] },
    ])("overview chỉ dùng dữ liệu hợp lệ trong phạm vi cập nhật (%j)", async (fields) => {
      const generate = injectDraft(true, fields);
      const job = await runJob("module", ["price.ts"]);
      expect(job.status).toBe("done");
      expect(job.metadata.overview_mode).toBe("static_fallback");
      const overview = job.documents!.find(d => d.path === "overview.md")!;
      expect(overview.source_node_ids).toEqual(["fn_price_price"]);
      expect(JSON.stringify(overview)).not.toContain("fakeGhostHelper");
      expect(generate.mock.calls.filter(([r]) => r.mockContext?.filePath === "overview.md")).toHaveLength(4);
    });

    it("file đã xóa không tạo tham chiếu ngoài code_map rỗng", async () => {
      const job = await runJob("node", ["removed.ts"]);
      expect(job.status).toBe("done");
      expect(job.code_map).toEqual([]);
      expect(job.documents!.flatMap(d => d.source_node_ids)).toEqual([]);
    });

    it("đổi tên và sửa 3 file chỉ xuất ID còn tồn tại", async () => {
      const job = await runJob("node", ["old_price.ts", "price.ts", "tax.ts", "fee.ts"]);
      expect(job.status).toBe("done");
      const ids = job.code_map!.map(n => n.node_id).sort();
      expect(ids).toEqual(["fn_fee_fee", "fn_price_price", "fn_tax_tax"]);
      expect(job.documents!.flatMap(d => d.source_node_ids).every(id => ids.includes(id))).toBe(true);
    });

    it.each(["HTTP 429", "HTTP 503", "HTTP 502", "HTTP 500", "ETIMEDOUT"])(
      "toàn bộ provider lỗi %s không ghi kết quả tĩnh thay cho thành công", async reason => {
        const save = vi.spyOn(fileStorage, "saveJobResult");
        vi.spyOn(LLMClient.prototype, "generate").mockRejectedValue(new Error(reason));
        const job = await runJob("node");
        expect(job.status).toBe("failed");
        expect(job.error?.message).toContain(reason === "HTTP 429" ? "LLM_QUOTA_EXCEEDED" : "LLM_UNAVAILABLE");
        expect(save).not.toHaveBeenCalled();
      }
    );

    it("không ghi kết quả khi toàn bộ lô trả JSON rỗng", async () => {
      const save = vi.spyOn(fileStorage, "saveJobResult");
      vi.spyOn(LLMClient.prototype, "generate").mockResolvedValue({
        rawText: "{}", provider: "mock", model: "empty", latencyMs: 1,
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      });
      const job = await runJob("node");
      expect(job.status).toBe("failed");
      expect(job.error?.message).toContain("INVALID_NODE_OUTPUT");
      expect(save).not.toHaveBeenCalled();
    });

    it("vẫn giữ tài liệu tốt khi chỉ một lô cần dự phòng", async () => {
      const original = LLMClient.prototype.generate;
      vi.spyOn(LLMClient.prototype, "generate").mockImplementation(function (this: LLMClient, request) {
        const ctx = request.mockContext;
        if (ctx?.mode === "node_batch" && ctx.codeMap.some(n => n.name === "invoice")) {
          return Promise.reject(new Error("HTTP 503"));
        }
        return original.call(this, request);
      });
      const job = await runJob("node");
      expect(job.status).toBe("done");
      expect(job.metadata.fallback_docs_count).toBeGreaterThan(0);
      expect(job.metadata.fallback_docs_count).toBeLessThan(job.code_map!.length);
    });
  });

  it("TreeSitterJobQueue chạy đủ pipeline: Parse -> CodeMap -> AI Harness v3 -> Bottom-Up LLM Overview -> Save & Cleanup", async () => {
    mockCloneGithubRepository.mockImplementation(async (_url: string, targetDir: string) => {
      await fs.mkdir(path.join(targetDir, "src", "services"), { recursive: true });
      await fs.mkdir(path.join(targetDir, "src", "utils"), { recursive: true });
      await fs.writeFile(
        path.join(targetDir, "src", "utils", "crypto.ts"),
        "export function hashPass(raw: string) { return raw ? `h_${raw}` : ''; }\n",
        "utf-8"
      );
      await fs.writeFile(
        path.join(targetDir, "src", "services", "auth.ts"),
        `import { hashPass } from "../utils/crypto";
export function loginUser(email: string, pass: string) {
  if (!email || !pass) return null;
  return hashPass(pass);
}\n`,
        "utf-8"
      );
      return {
        repoDir: targetDir,
        branch: "main",
        commitSha: "1122334455667788",
      };
    });

    const jobId = "doc_job_real_pipeline_01";
    await store.create({
      job_id: jobId,
      repo_url: "https://github.com/example/demo-ts",
      branch: "main",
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
      llmProvider: "mock",
      docGranularity: "module",
      maxModuleDocs: 4,
      maxNodesPerDoc: 60,
      interDocDelayMs: 0,
      maxConcurrency: 2,
    });

    queue.enqueue(jobId, {
      repo_url: "https://github.com/example/demo-ts",
      branch: "main",
      commit_sha: null,
      changed_files: [],
    });

    const finished = await waitForJobTerminal(store, jobId);
    expect(finished.status).toBe("done");
    expect(finished.commit_sha).toBe("1122334455667788");
    expect(finished.code_map?.length).toBeGreaterThanOrEqual(2);
    expect(finished.documents?.some((d) => d.path === "overview.md")).toBe(true);
    expect(finished.metadata.overview_mode).toBe("llm_bottom_up");

    // Kiểm tra result.json & metrics.json đã lưu xuống đĩa
    const saved = await fileStorage.readJobResult(finished.result_path!);
    expect(saved?.documents.length).toBe(finished.documents?.length);

    // Kiểm tra thư mục clone tạm đã được xóa sạch trong khối `finally` ngay sau khi cập nhật JobStore (TC-SEC-06)
    let cleanedUp = false;
    for (let i = 0; i < 20; i++) {
      try {
        await fs.access(path.join(reposDir, jobId));
        await new Promise((r) => setTimeout(r, 25));
      } catch {
        cleanedUp = true;
        break;
      }
    }
    expect(cleanedUp).toBe(true);
  });

  it("TreeSitterJobQueue xử lý lỗi clone an toàn -> status: failed và vẫn dọn dẹp thư mục tạm", async () => {
    mockCloneGithubRepository.mockRejectedValue(new Error("Repository not found"));

    const jobId = "doc_job_real_fail_01";
    await store.create({
      job_id: jobId,
      repo_url: "https://github.com/example/missing-repo",
      branch: "main",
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
      llmProvider: "mock",
      interDocDelayMs: 0,
    });

    queue.enqueue(jobId, {
      repo_url: "https://github.com/example/missing-repo",
      branch: "main",
      commit_sha: null,
      changed_files: [],
    });

    const finished = await waitForJobTerminal(store, jobId);
    expect(finished.status).toBe("failed");
    expect(finished.error?.code).toBe("JOB_PROCESSING_FAILED");
    expect(finished.error?.message).toContain("Repository not found");
  });

  it("MockJobQueue xử lý thành công với sample output cục bộ", async () => {
    const samplePath = path.join(tmpRoot, "sample.json");
    await fs.writeFile(
      samplePath,
      JSON.stringify({
        commit_sha: "deadbeef1234",
        code_map: [],
        documents: [
          {
            doc_id: "doc_overview",
            title: "Mock Overview",
            path: "overview.md",
            markdown: "## Mock",
            mermaid_diagram: null,
            source_node_ids: [],
          },
        ],
      }),
      "utf-8"
    );

    const jobId = "doc_job_mock_01";
    await store.create({
      job_id: jobId,
      repo_url: "https://github.com/example/mock-repo",
      branch: "main",
      commit_sha: null,
      changed_files: [],
      status: "processing",
      result_path: null,
      code_map: null,
      documents: null,
      metadata: {},
      error: null,
    });

    const mockQueue = new MockJobQueue(store, fileStorage, {
      delayMs: 10,
      sampleFilePath: samplePath,
    });
    mockQueue.enqueue(jobId, {
      repo_url: "https://github.com/example/mock-repo",
      branch: "main",
      commit_sha: null,
      changed_files: [],
    });

    const finished = await waitForJobTerminal(store, jobId);
    expect(finished.status).toBe("done");
    expect(finished.commit_sha).toBe("deadbeef1234");
  });

  it("Phủ nhánh DOC_GROUPING_MODE=folder (Java/Monorepo layout), changed_files & RateLimiter tắt (maxRequests=0)", async () => {
    const prevMode = process.env.DOC_GROUPING_MODE;
    process.env.DOC_GROUPING_MODE = "folder";
    try {
      const files = [
        "backend/src/main/java/com/app/controllers/AuthController.java",
        "backend/src/main/java/com/app/services/AuthService.java",
        "frontend/src/components/Card.tsx",
        "frontend/src/pages/Home.tsx",
        "src/api/routes.ts",
        "src/utils/logger.ts",
        "scripts/seed.ts",
        "index.ts",
      ].map((fp) => ({
        file_path: fp,
        language: fp.endsWith(".java") ? "java" : "typescript",
        has_syntax_error: false,
        imports: [],
        functions: [
          {
            name: "run",
            kind: "function" as const,
            start_line: 1,
            end_line: 5,
            params: [],
            is_exported: true,
            raw_calls: [],
            cyclomatic_complexity: 2,
          },
        ],
      }));

      const codeMap = files.map((f, idx) => ({
        node_id: `fn_folder_${idx}`,
        name: "run",
        file_path: f.file_path,
        start_line: 1,
        end_line: 5,
        calls: [],
      }));

      const groups = groupFilesForDocumentation(files, codeMap, 6, 60);
      expect(groups.length).toBeGreaterThanOrEqual(4);
      expect(groups.some((g) => g.moduleKey === "backend/controllers")).toBe(true);
    } finally {
      if (prevMode === undefined) delete process.env.DOC_GROUPING_MODE;
      else process.env.DOC_GROUPING_MODE = prevMode;
    }

    // Kiểm tra nhánh tắt Rate Limiter (maxRequests = 0 -> đi thẳng next())
    const disabledLimiter = createApiKeyRateLimiter({ maxRequests: 0, windowMs: 60_000 });
    const nextSpy = vi.fn();
    disabledLimiter(
      { header: () => "any-key", ip: "127.0.0.1" } as unknown as Parameters<typeof disabledLimiter>[0],
      {} as Parameters<typeof disabledLimiter>[1],
      nextSpy
    );
    expect(nextSpy).toHaveBeenCalledTimes(1);
  });

  it("TreeSitterJobQueue chế độ DOC_GRANULARITY=node sinh đúng 1 overview.md + mỗi node_id 1 DocItem độc lập", async () => {
    mockCloneGithubRepository.mockImplementation(async (_url: string, destDir: string) => {
      await fs.mkdir(path.join(destDir, "src", "utils"), { recursive: true });
      await fs.mkdir(path.join(destDir, "src", "services"), { recursive: true });
      await fs.writeFile(
        path.join(destDir, "src", "utils", "crypto.ts"),
        "export function hashToken(v: string) { if (!v) return ''; return 'h_' + v; }\n",
        "utf-8"
      );
      await fs.writeFile(
        path.join(destDir, "src", "services", "auth.ts"),
        [
          'import { hashToken } from "../utils/crypto.js";',
          "export function authenticate(user: string) {",
          "  if (!user) return null;",
          "  return hashToken(user);",
          "}",
        ].join("\n"),
        "utf-8"
      );
      return {
        repoDir: destDir,
        branch: "main",
        commitSha: "99887766554433221100aabbccddeeff11223344",
      };
    });

    const jobId = "doc_job_node_mode_01";
    await store.create({
      job_id: jobId,
      repo_url: "https://github.com/example/demo-node-mode",
      branch: "main",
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
      llmProvider: "mock",
      docGranularity: "node",
      maxNodeBatches: 10,
      interDocDelayMs: 0,
    });

    queue.enqueue(jobId, {
      repo_url: "https://github.com/example/demo-node-mode",
      branch: "main",
      commit_sha: null,
      changed_files: [],
    });

    const finished = await waitForJobTerminal(store, jobId);
    expect(finished.status).toBe("done");
    expect(finished.metadata?.doc_granularity).toBe("node");

    const docs = finished.documents ?? [];
    const codeMap = finished.code_map ?? [];
    expect(codeMap.length).toBe(2);
    // 1 overview.md + 2 function docs (mỗi node_id 1 DocItem)
    expect(docs.length).toBe(3);
    expect(docs[0]?.path).toBe("overview.md");

    const fnDocs = docs.slice(1);
    expect(fnDocs.every((d) => d.path.startsWith("functions/"))).toBe(true);
    expect(fnDocs.every((d) => d.source_node_ids.length === 1)).toBe(true);
  });

  it("TreeSitterJobQueue tôn trọng payload.granularity='node' theo từng request kể cả khi mặc định server là 'module'", async () => {
    mockCloneGithubRepository.mockImplementation(async (_url: string, destDir: string) => {
      await fs.mkdir(path.join(destDir, "src"), { recursive: true });
      await fs.writeFile(
        path.join(destDir, "src", "calc.ts"),
        "export function add(a: number, b: number) { return a + b; }\n",
        "utf-8"
      );
      return {
        repoDir: destDir,
        branch: "main",
        commitSha: "1234567890abcdef1234567890abcdef12345678",
      };
    });

    const jobId = "doc_job_per_req_granularity_01";
    await store.create({
      job_id: jobId,
      repo_url: "https://github.com/example/demo-per-req",
      branch: "main",
      commit_sha: null,
      changed_files: [],
      status: "processing",
      result_path: null,
      code_map: null,
      documents: null,
      metadata: { doc_granularity: "node" },
      error: null,
    });

    // Server mặc định ở chế độ "module"
    const queue = new TreeSitterJobQueue(store, fileStorage, {
      reposBaseDir: reposDir,
      llmProvider: "mock",
      docGranularity: "module",
      maxNodeBatches: 10,
      interDocDelayMs: 0,
    });

    expect(queue.getDefaultGranularity()).toBe("module");
    queue.enqueue(jobId, {
      repo_url: "https://github.com/example/demo-per-req",
      branch: "main",
      commit_sha: null,
      changed_files: [],
      granularity: "node",
    });

    const finished = await waitForJobTerminal(store, jobId);
    expect(finished.status).toBe("done");
    expect(finished.metadata?.doc_granularity).toBe("node");
    expect((finished.documents ?? []).some((d) => d.path.startsWith("functions/"))).toBe(true);
  });

  it("SEC-03: TreeSitterJobQueue giới hạn trần pendingQueue (maxQueueSize) và ném QueueOverloadedError khi quá tải", async () => {
    // Giữ job đầu tiên chạy chậm để kiểm chứng trạng thái đầy hàng đợi chờ
    let releaseClone!: () => void;
    const cloneGate = new Promise<void>((resolve) => {
      releaseClone = resolve;
    });
    mockCloneGithubRepository.mockImplementation(async () => {
      await cloneGate;
      throw new Error("Stopped after capacity check");
    });

    const queue = new TreeSitterJobQueue(store, fileStorage, {
      reposBaseDir: reposDir,
      llmProvider: "mock",
      maxConcurrency: 1,
      maxQueueSize: 2,
      interDocDelayMs: 0,
    });

    const payload = {
      repo_url: "https://github.com/example/overload-test",
      branch: "main",
      commit_sha: null,
      changed_files: [],
    };

    expect(queue.isFull()).toBe(false);
    queue.enqueue("doc_job_cap_1", payload);
    queue.enqueue("doc_job_cap_2", payload);

    expect(queue.getPendingCount()).toBe(2);
    expect(queue.isFull()).toBe(true);

    // Job thứ 3 đẩy đồng bộ khi pendingQueue đã đạt trần 2 -> bị chặn ngay lập tức
    expect(() => queue.enqueue("doc_job_cap_3", payload)).toThrow(QueueOverloadedError);

    releaseClone();
    await new Promise((r) => setTimeout(r, 40));
  });

  it("Auto-Incremental Doc Reuse: tự diff với job done trước ở chế độ node, tái sử dụng hàm không đổi và ghi metadata rõ ràng", async () => {
    const prevDisableCache = process.env.DISABLE_JOB_CACHE;
    const prevEnableReuse = process.env.ENABLE_AUTO_INCREMENTAL_REUSE;
    delete process.env.DISABLE_JOB_CACHE;
    delete process.env.ENABLE_AUTO_INCREMENTAL_REUSE;

    try {
      const baseSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
      const newSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

      const writeDemoRepo = async (destDir: string) => {
        await fs.mkdir(path.join(destDir, "src"), { recursive: true });
        await fs.writeFile(
          path.join(destDir, "src", "keep.ts"),
          "export function keepStable(x: number) { return x * 2; }\n",
          "utf-8"
        );
        await fs.writeFile(
          path.join(destDir, "src", "edit.ts"),
          "export function editedFn(y: number) { return y + 1; }\n",
          "utf-8"
        );
      };

      // Chạy lần 1 (commit A) để tạo baseline job done trong store
      mockCloneGithubRepository.mockImplementationOnce(async (_url: string, destDir: string) => {
        await writeDemoRepo(destDir);
        return { repoDir: destDir, branch: "main", commitSha: baseSha };
      });
      mockDiffChangedFilesBetweenCommits.mockResolvedValue(["src/edit.ts"]);

      const queue = new TreeSitterJobQueue(store, fileStorage, {
        reposBaseDir: reposDir,
        llmProvider: "mock",
        docGranularity: "node",
        maxNodeBatches: 10,
        interDocDelayMs: 0,
      });

      const job1 = "doc_job_inc_base_01";
      await store.create({
        job_id: job1,
        repo_url: "https://github.com/example/demo-inc",
        branch: "main",
        commit_sha: null,
        changed_files: [],
        status: "processing",
        result_path: null,
        code_map: null,
        documents: null,
        metadata: { doc_granularity: "node" },
        error: null,
      });
      queue.enqueue(job1, {
        repo_url: "https://github.com/example/demo-inc",
        branch: "main",
        commit_sha: null,
        changed_files: [],
        granularity: "node",
      });
      // Ngay sau khi enqueue, tiến độ phải sẵn sàng trong RAM ở giai đoạn queued
      const queuedProgress = queue.getProgress(job1);
      expect(queuedProgress).toEqual(
        expect.objectContaining({
          stage: "queued",
          percent: 2,
          completed_steps: 0,
          total_steps: 0,
        })
      );

      const done1 = await waitForJobTerminal(store, job1);
      expect(done1.status).toBe("done");
      // Sau khi job hoàn tất, progress trong RAM phải được dọn sạch để GET trả về kết quả `done`
      expect(queue.getProgress(job1)).toBeNull();

      // Chạy lần 2 (commit B mới hơn, diff chỉ sửa src/edit.ts với nội dung hàm editedFn thay đổi thật) -> tái sử dụng keepStable, chỉ sinh lại editedFn!
      mockCloneGithubRepository.mockImplementationOnce(async (_url: string, destDir: string) => {
        await writeDemoRepo(destDir);
        await fs.writeFile(
          path.join(destDir, "src", "edit.ts"),
          "export function editedFn(y: number) { return y + 2; }\n",
          "utf-8"
        );
        return { repoDir: destDir, branch: "main", commitSha: newSha };
      });

      const job2 = "doc_job_inc_next_02";
      await store.create({
        job_id: job2,
        repo_url: "https://github.com/example/demo-inc",
        branch: "main",
        commit_sha: null,
        changed_files: [],
        status: "processing",
        result_path: null,
        code_map: null,
        documents: null,
        metadata: { doc_granularity: "node" },
        error: null,
      });
      queue.enqueue(job2, {
        repo_url: "https://github.com/example/demo-inc",
        branch: "main",
        commit_sha: null,
        changed_files: [],
        granularity: "node",
      });
      const done2 = await waitForJobTerminal(store, job2);

      expect(done2.status).toBe("done");
      expect(done2.metadata?.incremental_reuse_base_commit).toBe(baseSha);
      expect(done2.metadata?.reused_docs_count).toBe(1);
      expect(done2.metadata?.regenerated_nodes_count).toBe(1);
      // Output cuối vẫn giữ đủ 100% tài liệu toàn repo (1 overview + 2 hàm)
      expect((done2.documents ?? []).length).toBe(3);
    } finally {
      if (prevDisableCache === undefined) delete process.env.DISABLE_JOB_CACHE;
      else process.env.DISABLE_JOB_CACHE = prevDisableCache;
      if (prevEnableReuse === undefined) delete process.env.ENABLE_AUTO_INCREMENTAL_REUSE;
      else process.env.ENABLE_AUTO_INCREMENTAL_REUSE = prevEnableReuse;
    }
  });

  it("P2: TreeSitterJobQueue ghi truncated_nodes_count vào metadata và metrics.json khi maxNodeBatches cắt bớt node", async () => {
    // Tạo 18 hàm ngắn (9 ở src/alpha + 9 ở src/beta) tách thành 2 lô riêng; đặt maxNodeBatches: 1 để ép cắt 9 node
    mockCloneGithubRepository.mockImplementationOnce(async (_url: string, destDir: string) => {
      await fs.mkdir(path.join(destDir, "src", "alpha"), { recursive: true });
      await fs.mkdir(path.join(destDir, "src", "beta"), { recursive: true });
      const makeShortFns = (prefix: string, count: number) =>
        Array.from(
          { length: count },
          (_, i) => `export function ${prefix}${i + 1}(x: number) { return x + ${i + 1}; }\n`
        ).join("\n");
      await fs.writeFile(
        path.join(destDir, "src", "alpha", "a.ts"),
        makeShortFns("alphaFn", 9),
        "utf-8"
      );
      await fs.writeFile(
        path.join(destDir, "src", "beta", "b.ts"),
        makeShortFns("betaFn", 9),
        "utf-8"
      );
      return {
        repoDir: destDir,
        branch: "main",
        commitSha: "cccccccccccccccccccccccccccccccccccccccc",
      };
    });

    const queue = new TreeSitterJobQueue(store, fileStorage, {
      reposBaseDir: reposDir,
      llmProvider: "mock",
      docGranularity: "node",
      maxNodeBatches: 1,
      interDocDelayMs: 0,
    });

    const jobId = "doc_job_trunc_01";
    await store.create({
      job_id: jobId,
      repo_url: "https://github.com/example/demo-trunc",
      branch: "main",
      commit_sha: null,
      changed_files: [],
      status: "processing",
      result_path: null,
      code_map: null,
      documents: null,
      metadata: { doc_granularity: "node" },
      error: null,
    });
    queue.enqueue(jobId, {
      repo_url: "https://github.com/example/demo-trunc",
      branch: "main",
      commit_sha: null,
      changed_files: [],
      granularity: "node",
    });

    const done = await waitForJobTerminal(store, jobId);
    expect(done.status).toBe("done");
    expect(done.metadata?.truncated_nodes_count).toBe(9);

    const metricsPath = path.join(tmpRoot, "data", "jobs", jobId, "metrics.json");
    const metricsRaw = await fs.readFile(metricsPath, "utf-8");
    const metricsJson = JSON.parse(metricsRaw) as Record<string, unknown>;
    expect(metricsJson.truncated_nodes_count).toBe(9);
  });
});
