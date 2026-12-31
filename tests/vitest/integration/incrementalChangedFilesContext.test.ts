import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { estimateTextTokens, generateNodeDocsInBatches, LLMClient, NODE_PROMPT_OVERHEAD_TOKENS, validateFinalJobOutput } from "../../../src/ai_harness/index.js";
import { TreeSitterJobQueue } from "../../../src/api/jobQueue.js";
import { LocalFileStorage } from "../../../src/storage/fileStorage.js";
import type { JobStore } from "../../../src/storage/jobStore.js";
import type { JobRecord } from "../../../src/types/index.js";
import { cloneGithubRepository } from "../../../src/utils/gitClient.js";

vi.mock("../../../src/utils/gitClient.js", async (original) => ({
  ...await original<typeof import("../../../src/utils/gitClient.js")>(),
  cloneGithubRepository: vi.fn(),
  isCommitAncestor: vi.fn(async () => true),
  diffChangedFilesBetweenCommits: vi.fn(async () => ["src/service.ts"]),
}));

describe("changed_files: controller → service → repo", () => {
  const repo_url = "https://github.com/example/delta";
  const rows = new Map<string, JobRecord>();
  const store: JobStore = {
    async create(job) {
      const row = { ...job, created_at: "", updated_at: "" };
      rows.set(job.job_id, row);
      return row;
    },
    async get(id) { return rows.get(id) ?? null; },
    async update(id, patch) {
      const row = { ...rows.get(id)!, ...patch };
      rows.set(id, row);
      return row;
    },
    async findLatestDoneJob() { return rows.get("doc_job_base") ?? null; },
  };
  let root: string;
  let queue: TreeSitterJobQueue;
  let repoBody: string;

  beforeEach(async () => {
    vi.stubEnv("DISABLE_JOB_CACHE", "false");
    vi.stubEnv("ENABLE_AUTO_INCREMENTAL_REUSE", "true");
    repoBody = "return key;";
    root = await fs.mkdtemp(path.join(os.tmpdir(), "doc-delta-"));
    vi.mocked(cloneGithubRepository).mockImplementation(async (_, dir) => {
      const base = dir.endsWith("doc_job_base");
      const src = path.join(dir, "src");
      await fs.mkdir(src, { recursive: true });
      await fs.writeFile(path.join(src, "controller.ts"),
        'import { serve } from "./service";\nexport function handle(req: string) { return serve(req); }');
      await fs.writeFile(path.join(src, "service.ts"),
        'import { load } from "./repo";\nexport function serve(id: string) { return load(' +
        (base ? "id" : "id.trim()") + "); }");
      await fs.writeFile(path.join(src, "repo.ts"),
        `export function load(key: string) { ${repoBody} }\nexport function unrelated() { return 1; }`);
      return { repoDir: dir, branch: "main", commitSha: (base ? "a" : "b").repeat(40) };
    });
    queue = new TreeSitterJobQueue(store, new LocalFileStorage(root), {
      reposBaseDir: path.join(root, "repos"), llmProvider: "mock", interDocDelayMs: 0,
      skipOverviewOnDelta: false,
    });
  });

  afterEach(async () => {
    await queue.shutdown();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rows.clear();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  async function run(granularity: "node" | "module", base = false) {
    const job_id = base ? "doc_job_base" : "doc_job_delta";
    const changed_files = base ? [] : ["src/service.ts"];
    const payload = { repo_url, branch: "main", commit_sha: null, changed_files };
    await store.create({
      ...payload, job_id, status: "processing", result_path: null, code_map: null,
      documents: null, metadata: { doc_granularity: granularity }, error: null,
    });
    queue.enqueue(job_id, { ...payload, granularity });
    await vi.waitFor(() => expect(queue.hasJob(job_id)).toBe(false), { timeout: 10_000 });
    const job = rows.get(job_id)!;
    expect(job.status, JSON.stringify(job.error)).toBe("done");
    return job;
  }

  it.each([1, 8])("giữ hai chiều cho 8 callee và %i caller khi lô chiếm 3367/3500 token", async callerCount => {
    const llm = new LLMClient({ provider: "mock" });
    const generate = vi.spyOn(llm, "generate");
    const source = "export function serve() { return 1; }".padEnd(10454);
    await fs.writeFile(path.join(root, "service.ts"), source);
    const node = (name: string, calls: string[]) => ({
      name, node_id: "fn_" + name, file_path: "src/long/path/to/another/external/module/" + name + ".ts",
      start_line: 1, end_line: 1, calls,
    });
    const callees = Array.from({ length: 8 }, (_, i) => node("load" + i, []));
    const service = { ...node("serve", callees.map(n => n.node_id)), file_path: "service.ts" };
    const callers = Array.from({ length: callerCount }, (_, i) => node("handle" + i, [service.node_id]));
    const cap = 3500;
    const budget = cap - estimateTextTokens(source) - NODE_PROMPT_OVERHEAD_TOKENS;
    expect(budget).toBe(133);
    const result = await generateNodeDocsInBatches({
      llm, codeMap: [service], fullRepoCodeMap: [service, ...callees, ...callers],
      repoDir: root, parsedFiles: [], includeCallers: true, maxRetries: 0, batchBudget: { maxInputTokens: cap },
      initialSummaryCache: new Map([["fn_handle0", "saved-handle"], ["fn_load0", "x".repeat(1000)]]),
    });
    expect(result.documents.map(d => d.source_node_ids)).toEqual([[service.node_id]]);
    const prompt = generate.mock.calls[0]![0].userPrompt;
    const context = prompt.match(/<untrusted_source_code file="cross_batch_context">[\s\S]*?<\/untrusted_source_code>/)?.[0] ?? "";
    expect(context).toContain("serve calledBy handle0");
    expect(context).toContain("serve callsTo load0");
    expect(estimateTextTokens(context)).toBeLessThanOrEqual(budget);
    if (callerCount === 1) {
      expect(context).toContain("saved-handle");
      for (const callee of callees) expect(context).toContain(callee.name);
    }
  });

  it.each([
    ["node", "warm"], ["node", "stale"], ["node", "other-owner"], ["node", "cold"], ["module", "cold"],
  ] as const)("%s (%s) chỉ sinh service, vẫn thấy cả hai file kề", async (mode, cache) => {
    if (cache !== "cold") {
      const base = await run("node", true);
      if (cache === "stale") repoBody = "return key.toUpperCase();";
      if (cache === "other-owner") base.owner_user_id = "other";
      for (const doc of base.documents!) {
        if (doc.path === "overview.md") continue;
        const node = base.code_map!.find(n => n.node_id === doc.source_node_ids[0])!;
        doc.specs = [{ key: "Purpose", value: "saved-" + node.name }];
      }
    }
    const generate = vi.spyOn(LLMClient.prototype, "generate");
    const job = await run(mode);
    const requests = generate.mock.calls.map(([r]) => r).filter(r => r.mockContext?.filePath !== "overview.md");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.mockContext?.codeMap.map(n => n.name)).toEqual(["serve"]);
    if (mode === "node") {
      const prompt = requests[0]!.userPrompt;
      for (const text of ["serve calledBy handle", "serve callsTo load", "handle(req: string)", "load(key: string)"]) {
        expect(prompt).toContain(text);
      }
      expect(prompt.includes("saved-handle")).toBe(cache === "warm" || cache === "stale");
      expect(prompt.includes("saved-load")).toBe(cache === "warm");
      expect(prompt).not.toContain("saved-serve");
      expect(prompt).not.toContain("unrelated");
    } else {
      expect(requests[0]!.toolContext?.codeMap.map(n => n.name).sort()).toEqual(["handle", "load", "serve", "unrelated"]);
    }
    expect(job.code_map!.map(n => n.name)).toEqual(["serve"]);
    expect(job.documents!.some(d => d.path === "overview.md")).toBe(true);
    for (const doc of job.documents!) expect(doc.source_node_ids).toEqual([job.code_map![0]!.node_id]);
    expect(() => validateFinalJobOutput(job)).not.toThrow();

    const dir = path.join(root, "data", "jobs", job.job_id);
    const readJson = async (file: string) => JSON.parse(await fs.readFile(path.join(dir, file), "utf8"));
    const saved = await readJson("result.json");
    validateFinalJobOutput(saved);
    expect(saved.documents).toEqual(job.documents);
    expect(await readJson("metrics.json")).toMatchObject({
      doc_granularity: mode, changed_files_count: 1, documents_count: 2,
      fallback_docs_count: 0, dropped_mermaid_count: 0,
    });
    if (mode === "node") expect(Object.keys(await readJson("node_hashes.json"))).toEqual([job.code_map![0]!.node_id]);
  });
});
