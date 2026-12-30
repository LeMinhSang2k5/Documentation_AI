import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { NextFunction, Request, Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LLMClient } from "../../../../src/ai_harness/index.js";
import { createDocsController } from "../../../../src/api/controller.js";
import { analyzeRequestSchema } from "../../../../src/api/schemas.js";
import {
  computeFileNodeHashes,
  computeRepoNodeHashes,
  DEFAULT_NODE_HASH_HEX_LENGTH,
  extractNodeHashesFromMetadata,
  normalizeCodeLinesForHash,
} from "../../../../src/parser/index.js";
import { LocalFileStorage } from "../../../../src/storage/fileStorage.js";
import type { JobStore } from "../../../../src/storage/jobStore.js";
import type { CodeMapNode, DocItem, JobPatch, JobRecord, NewJobRecord } from "../../../../src/types/index.js";

const mockCloneGithubRepository = vi.fn();
const mockDiffChangedFilesBetweenCommits = vi.fn();

vi.mock("../../../../src/utils/gitClient.js", async () => {
  const actual = await vi.importActual<typeof import("../../../../src/utils/gitClient.js")>(
    "../../../../src/utils/gitClient.js"
  );
  return {
    ...actual,
    cloneGithubRepository: (...args: unknown[]) => mockCloneGithubRepository(...args),
    diffChangedFilesBetweenCommits: (...args: unknown[]) =>
      mockDiffChangedFilesBetweenCommits(...args),
  };
});

import { planIncrementalNodeReuse, TreeSitterJobQueue } from "../../../../src/api/jobQueue.js";

class InMemoryJobStore implements JobStore {
  public readonly records = new Map<string, JobRecord>();
  public findReusableJobCalls: Array<Record<string, unknown>> = [];

  async create(job: NewJobRecord): Promise<JobRecord> {
    const now = new Date().toISOString();
    const rec: JobRecord = { ...job, created_at: now, updated_at: now };
    this.records.set(job.job_id, rec);
    return rec;
  }

  async get(jobId: string): Promise<JobRecord | null> {
    return this.records.get(jobId) ?? null;
  }

  async findReusableJob(query: {
    repo_url: string;
    branch: string;
    commit_sha: string | null;
    changed_files: string[];
    doc_granularity?: "module" | "node";
    skip_done_cache?: boolean;
  }): Promise<JobRecord | null> {
    this.findReusableJobCalls.push({ ...query });
    if (query.skip_done_cache) return null;
    const clean = query.repo_url.replace(/\.git$/i, "");
    const match = [...this.records.values()].find(
      (r) =>
        r.status === "done" &&
        r.repo_url.replace(/\.git$/i, "") === clean &&
        r.branch === query.branch &&
        (r.metadata?.doc_granularity ?? "module") === (query.doc_granularity ?? "module")
    );
    return match ?? null;
  }

  async findLatestDoneJob(
    repoUrl: string,
    docGranularity: "module" | "node"
  ): Promise<JobRecord | null> {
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
  for (let i = 0; i < 120; i++) {
    const rec = await store.get(jobId);
    if (rec && rec.status !== "processing") return rec;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

describe("Phần 4.C Bước 5: AST Function-Body Hash (lưu cục bộ node_hashes.json), 1-hop Blast Radius & DISABLE_JOB_CACHE", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "docgen-step5-hash-"));
    mockCloneGithubRepository.mockReset();
    mockDiffChangedFilesBetweenCommits.mockReset();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("normalizeCodeLinesForHash & computeFileNodeHashes: bất biến với CRLF/thụt lề/dòng trống, nhạy với comment, header đầu file và cô lập chính xác từng hàm", () => {
    // 1. Bất biến với CRLF, thụt lề, dòng trống
    const unix = "  const a = 1;\n\n  // thuế VAT 8%\n  return a;\n";
    const win = "\tconst a = 1;\r\n// thuế VAT 8%\r\n    return a;\r\n\r\n";
    expect(normalizeCodeLinesForHash(unix)).toBe(normalizeCodeLinesForHash(win));
    expect(normalizeCodeLinesForHash("")).toBe("");

    // 2. File nhiều hàm: sửa đúng 1 hàm (thậm chí chèn thêm dòng đẩy số dòng hàm bên dưới) -> CHỈ đổi hash của đúng hàm đó!
    const fileV1 = [
      'import { round } from "./round";',
      "const VAT_RATE = 0.08;",
      "",
      "export function calcSubtotal(price: number, qty: number): number {",
      "  return price * qty;",
      "}",
      "",
      "export function calcTax(amount: number): number {",
      "  // Áp dụng thuế cơ bản",
      "  return round(amount * VAT_RATE);",
      "}",
      "",
      "export function formatVnd(amount: number): string {",
      "  return `${amount} VND`;",
      "}",
    ].join("\n");

    const nodesV1: CodeMapNode[] = [
      { node_id: "fn_sub", name: "calcSubtotal", file_path: "src/tax.ts", start_line: 4, end_line: 6, calls: [] },
      { node_id: "fn_tax", name: "calcTax", file_path: "src/tax.ts", start_line: 8, end_line: 11, calls: [] },
      { node_id: "fn_fmt", name: "formatVnd", file_path: "src/tax.ts", start_line: 13, end_line: 15, calls: [] },
    ];

    const h1 = computeFileNodeHashes(fileV1, nodesV1);
    expect(h1.fileHeaderHash).toMatch(new RegExp(`^[0-9a-f]{${DEFAULT_NODE_HASH_HEX_LENGTH}}$`));
    expect(h1.nodeHashes["fn_tax"]).toMatch(/^[0-9a-f]{12}$/);

    // V2: Chỉ sửa hàm calcTax (thêm 2 dòng + đổi comment -> đẩy formatVnd từ dòng 13..15 xuống 15..17)
    const fileV2 = [
      'import { round } from "./round";',
      "const VAT_RATE = 0.08;",
      "",
      "export function calcSubtotal(price: number, qty: number): number {",
      "  return price * qty;",
      "}",
      "",
      "export function calcTax(amount: number): number {",
      "  // Áp dụng thuế mới có sàn 0",
      "  if (amount <= 0) return 0;",
      "  const raw = amount * VAT_RATE;",
      "  return round(raw);",
      "}",
      "",
      "export function formatVnd(amount: number): string {",
      "  return `${amount} VND`;",
      "}",
    ].join("\n");

    const nodesV2: CodeMapNode[] = [
      { node_id: "fn_sub", name: "calcSubtotal", file_path: "src/tax.ts", start_line: 4, end_line: 6, calls: [] },
      { node_id: "fn_tax", name: "calcTax", file_path: "src/tax.ts", start_line: 8, end_line: 13, calls: [] },
      { node_id: "fn_fmt", name: "formatVnd", file_path: "src/tax.ts", start_line: 15, end_line: 17, calls: [] },
    ];

    const h2 = computeFileNodeHashes(fileV2, nodesV2);
    expect(h2.fileHeaderHash).toBe(h1.fileHeaderHash);
    expect(h2.nodeHashes["fn_sub"]).toBe(h1.nodeHashes["fn_sub"]); // Bất biến!
    expect(h2.nodeHashes["fn_fmt"]).toBe(h1.nodeHashes["fn_fmt"]); // Dù dịch dòng vẫn bất biến!
    expect(h2.nodeHashes["fn_tax"]).not.toBe(h1.nodeHashes["fn_tax"]); // Chỉ duy nhất calcTax đổi hash!

    // V3: Sửa hằng số VAT_RATE ngoài thân hàm -> file_header_hash đổi -> MỌI hàm trong file đều đổi hash!
    const fileV3 = fileV1.replace("const VAT_RATE = 0.08;", "const VAT_RATE = 0.10;");
    const h3 = computeFileNodeHashes(fileV3, nodesV1);
    expect(h3.fileHeaderHash).not.toBe(h1.fileHeaderHash);
    expect(h3.nodeHashes["fn_sub"]).not.toBe(h1.nodeHashes["fn_sub"]);
    expect(h3.nodeHashes["fn_tax"]).not.toBe(h1.nodeHashes["fn_tax"]);
    expect(h3.nodeHashes["fn_fmt"]).not.toBe(h1.nodeHashes["fn_fmt"]);

    // V4: Chỉ sửa comment trong calcTax -> giữ nguyên comment nên hash PHẢI đổi!
    const fileV4 = fileV1.replace("// Áp dụng thuế cơ bản", "// Áp dụng thuế ưu đãi 5%");
    const h4 = computeFileNodeHashes(fileV4, nodesV1);
    expect(h4.nodeHashes["fn_tax"]).not.toBe(h1.nodeHashes["fn_tax"]);
    expect(h4.nodeHashes["fn_sub"]).toBe(h1.nodeHashes["fn_sub"]);

    // V5: Khoảng dòng không hợp lệ (out-of-range) bị bỏ qua an toàn thay vì băm chuỗi rỗng
    const hInvalid = computeFileNodeHashes(fileV1, [
      { node_id: "fn_oob", name: "ghost", file_path: "src/tax.ts", start_line: 999, end_line: 1005, calls: [] },
      { node_id: "fn_zero", name: "zero", file_path: "src/tax.ts", start_line: 0, end_line: 2, calls: [] },
    ]);
    expect(hInvalid.nodeHashes["fn_oob"]).toBeUndefined();
    expect(hInvalid.nodeHashes["fn_zero"]).toBeUndefined();
  });

  it("computeRepoNodeHashes & extractNodeHashesFromMetadata: chặn Path Traversal, bỏ qua file mất và lọc metadata cũ an toàn", async () => {
    await fs.mkdir(path.join(tmpRoot, "src"), { recursive: true });
    await fs.writeFile(
      path.join(tmpRoot, "src", "ok.ts"),
      "export function ping() { return 'pong'; }\n",
      "utf-8"
    );

    const hashes = await computeRepoNodeHashes(tmpRoot, [
      { node_id: "fn_ok", name: "ping", file_path: "src/ok.ts", start_line: 1, end_line: 1, calls: [] },
      { node_id: "fn_escape", name: "evil", file_path: "../outside.ts", start_line: 1, end_line: 1, calls: [] },
      { node_id: "fn_missing", name: "gone", file_path: "src/missing.ts", start_line: 1, end_line: 1, calls: [] },
    ]);

    expect(hashes["fn_ok"]).toMatch(/^[0-9a-f]{12}$/);
    expect(hashes["fn_escape"]).toBeUndefined();
    expect(hashes["fn_missing"]).toBeUndefined();
    expect(await computeRepoNodeHashes(tmpRoot, [])).toEqual({});

    expect(extractNodeHashesFromMetadata(null)).toBeNull();
    expect(extractNodeHashesFromMetadata({})).toBeNull();
    expect(extractNodeHashesFromMetadata({ node_hashes: ["not-object"] })).toBeNull();
    expect(
      extractNodeHashesFromMetadata({
        node_hashes: { fn_ok: "AABBCCDDEEFF", fn_bad: "not-hex!", fn_short: "abc" },
      })
    ).toEqual({ fn_ok: "aabbccddeeff" });
  });

  it("planIncrementalNodeReuse với AST Hash: file 4 hàm sửa 1 hàm chỉ đánh dấu dirty đúng 1 hàm + 1 hàm cha 1-hop, cứu 3 hàm cùng file & fallback an toàn khi thiếu hash cũ", () => {
    const codeMap: CodeMapNode[] = [
      // 4 hàm nằm chung file src/service.ts
      { node_id: "fn_svc_1", name: "svcOne", file_path: "src/service.ts", start_line: 1, end_line: 3, calls: [] },
      { node_id: "fn_svc_2", name: "svcTwo", file_path: "src/service.ts", start_line: 4, end_line: 6, calls: [] },
      { node_id: "fn_svc_3", name: "svcThree", file_path: "src/service.ts", start_line: 7, end_line: 9, calls: [] },
      { node_id: "fn_svc_4", name: "svcFour", file_path: "src/service.ts", start_line: 10, end_line: 12, calls: [] },
      // 2 hàm cha ở file khác: ctrlA gọi fn_svc_2 (đổi), ctrlB gọi fn_svc_3 (không đổi)
      { node_id: "fn_ctrl_a", name: "ctrlA", file_path: "src/ctrl.ts", start_line: 1, end_line: 5, calls: ["fn_svc_2"] },
      { node_id: "fn_ctrl_b", name: "ctrlB", file_path: "src/ctrl.ts", start_line: 6, end_line: 10, calls: ["fn_svc_3"] },
    ];

    const prevDocs: DocItem[] = codeMap.map((n) => ({
      doc_id: `doc_${n.node_id}`,
      title: n.name,
      path: `functions/${n.file_path}/${n.name}.md`,
      specs: [{ key: "Mục đích", value: `Mô tả cũ của ${n.name}` }],
      markdown: `## \`${n.name}\``,
      mermaid_diagram: null,
      source_node_ids: [n.node_id],
    }));

    const prevHashes = {
      fn_svc_1: "111111111111",
      fn_svc_2: "222222222222",
      fn_svc_3: "333333333333",
      fn_svc_4: "444444444444",
      fn_ctrl_a: "aaaaaaaaaaaa",
      fn_ctrl_b: "bbbbbbbbbbbb",
    };
    const currHashes = {
      ...prevHashes,
      fn_svc_2: "222222229999", // Chỉ duy nhất fn_svc_2 đổi hash!
    };

    // A. Có AST hash -> chỉ regenerate fn_svc_2 + 1-hop caller fn_ctrl_a (2/6 hàm), cứu trọn 3 hàm cùng file + ctrlB!
    const withHash = planIncrementalNodeReuse(codeMap, codeMap, prevDocs, ["src/service.ts"], {
      prevNodeHashes: prevHashes,
      currNodeHashes: currHashes,
    });
    expect(withHash.hashSkippedNodesCount).toBe(3);
    expect(withHash.directlyDirtyCount).toBe(1);
    expect(withHash.blastRadiusCount).toBe(1);
    expect(withHash.nodesToRegenerate.map((n) => n.node_id).sort()).toEqual([
      "fn_ctrl_a",
      "fn_svc_2",
    ]);
    expect(withHash.reusedDocs.map((d) => d.source_node_ids[0]).sort()).toEqual([
      "fn_ctrl_b",
      "fn_svc_1",
      "fn_svc_3",
      "fn_svc_4",
    ]);

    // B. Không có AST hash (job cũ trước Bước 5) -> fallback an toàn về mức file (dirty cả 4 hàm + cả 2 ctrl = 6/6)
    const withoutHash = planIncrementalNodeReuse(codeMap, codeMap, prevDocs, ["src/service.ts"]);
    expect(withoutHash.hashSkippedNodesCount).toBe(0);
    expect(withoutHash.nodesToRegenerate).toHaveLength(6);

    // C. Commit chỉ format khoảng trắng (hash khớp 100%) -> tái sử dụng 100% (0 hàm phải gọi AI!)
    const formatOnly = planIncrementalNodeReuse(codeMap, codeMap, prevDocs, ["src/service.ts"], {
      prevNodeHashes: prevHashes,
      currNodeHashes: prevHashes,
    });
    expect(formatOnly.hashSkippedNodesCount).toBe(4);
    expect(formatOnly.nodesToRegenerate).toHaveLength(0);
    expect(formatOnly.reusedDocs).toHaveLength(6);
  });

  it("End-to-End TreeSitterJobQueue + LocalFileStorage node_hashes.json: lưu tách khỏi Supabase metadata (0 Egress bloat), tái sinh đúng hàm đổi + 1-hop, 0-token khi chỉ format, và quét sạch qua DISABLE_JOB_CACHE=true", async () => {
    const prevDisable = process.env.DISABLE_JOB_CACHE;
    const prevReuse = process.env.ENABLE_AUTO_INCREMENTAL_REUSE;
    delete process.env.DISABLE_JOB_CACHE;
    delete process.env.ENABLE_AUTO_INCREMENTAL_REUSE;

    try {
      const reposDir = path.join(tmpRoot, "repos");
      const fileStorage = new LocalFileStorage(tmpRoot);
      const store = new InMemoryJobStore();

      const mathV1 = [
        "export function add(a: number, b: number) { return a + b; }",
        "export function sub(a: number, b: number) { return a - b; }",
        "export function mul(a: number, b: number) { return a * b; }",
      ].join("\n");
      const mathV2 = [
        "export function add(a: number, b: number) { return a + b; }",
        "export function sub(a: number, b: number) { return a - b + 0; }", // Chỉ sửa sub!
        "export function mul(a: number, b: number) { return a * b; }",
      ].join("\n");
      const appCode = [
        'import { sub } from "./math";',
        "export function runDiff(x: number, y: number) { return sub(x, y); }",
      ].join("\n");

      const sha1 = "1".repeat(40);
      const sha2 = "2".repeat(40);
      const sha3 = "3".repeat(40);

      // Job 1 (baseline commit 1)
      mockCloneGithubRepository.mockImplementationOnce(async (_url: string, destDir: string) => {
        await fs.mkdir(path.join(destDir, "src"), { recursive: true });
        await fs.writeFile(path.join(destDir, "src", "math.ts"), mathV1, "utf-8");
        await fs.writeFile(path.join(destDir, "src", "app.ts"), appCode, "utf-8");
        return { repoDir: destDir, branch: "main", commitSha: sha1 };
      });
      mockDiffChangedFilesBetweenCommits.mockResolvedValue(["src/math.ts"]);

      const queue = new TreeSitterJobQueue(store, fileStorage, {
        reposBaseDir: reposDir,
        llmProvider: "mock",
        docGranularity: "node",
        maxNodeBatches: 10,
        interDocDelayMs: 0,
      });

      const job1 = "doc_job_step5_v1";
      await store.create({
        job_id: job1,
        repo_url: "https://github.com/example/step5-repo",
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
        repo_url: "https://github.com/example/step5-repo",
        branch: "main",
        commit_sha: null,
        changed_files: [],
        granularity: "node",
      });
      const done1 = await waitForJobTerminal(store, job1);
      expect(done1.status).toBe("done");

      // Đã lưu bảng hash ra file cục bộ `data/jobs/<job1>/node_hashes.json` (KHÔNG nhồi vào cột `metadata` trên Supabase để chống phình Egress!)
      expect(done1.metadata.node_hashes).toBeUndefined();
      expect(done1.metadata.node_hashes_count).toBe(4);
      const savedLocalHashes = await fileStorage.readJobNodeHashes(job1);
      expect(savedLocalHashes).not.toBeNull();
      expect(Object.keys(savedLocalHashes!)).toHaveLength(4);
      // Kiểm tra phòng thủ Path Traversal và job không tồn tại trên LocalFileStorage.readJobNodeHashes
      expect(await fileStorage.readJobNodeHashes("../escape")).toBeNull();
      expect(await fileStorage.readJobNodeHashes("doc_job_not_exists")).toBeNull();

      const metricsRaw = await fs.readFile(
        path.join(tmpRoot, "data", "jobs", job1, "metrics.json"),
        "utf-8"
      );
      const metricsJson = JSON.parse(metricsRaw) as Record<string, unknown>;
      expect(metricsJson.node_hashes).toBeUndefined();
      expect(metricsJson.node_hashes_count).toBe(4);

      // Job 2 (commit 2: chỉ sửa hàm `sub` trong src/math.ts) -> chỉ regenerate `sub` + 1-hop caller `runDiff` (2/4), cứu `add` & `mul` (hash_skipped = 2)!
      mockCloneGithubRepository.mockImplementationOnce(async (_url: string, destDir: string) => {
        await fs.mkdir(path.join(destDir, "src"), { recursive: true });
        await fs.writeFile(path.join(destDir, "src", "math.ts"), mathV2, "utf-8");
        await fs.writeFile(path.join(destDir, "src", "app.ts"), appCode, "utf-8");
        return { repoDir: destDir, branch: "main", commitSha: sha2 };
      });

      const job2 = "doc_job_step5_v2";
      await store.create({
        job_id: job2,
        repo_url: "https://github.com/example/step5-repo",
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
        repo_url: "https://github.com/example/step5-repo",
        branch: "main",
        commit_sha: null,
        changed_files: [],
        granularity: "node",
      });
      const done2 = await waitForJobTerminal(store, job2);
      expect(done2.status).toBe("done");
      expect(done2.metadata.incremental_reuse_base_commit).toBe(sha1);
      expect(done2.metadata.hash_skipped_nodes_count).toBe(2);
      expect(done2.metadata.reused_docs_count).toBe(2);
      expect(done2.metadata.regenerated_nodes_count).toBe(2);
      expect(done2.documents).toHaveLength(5); // 1 overview + 4 hàm

      // Job 2b (commit 2b chỉ format khoảng trắng + CRLF trên src/math.ts) -> tái sử dụng 100% cả 4 hàm LẪN overview.md với 0 lượt gọi LLM / 0 token!
      const sha2b = "2b".repeat(20);
      const mathV2Formatted = `\r\n  export function add(a: number, b: number) { return a + b; }\r\n\r\n  export function sub(a: number, b: number) { return a - b + 0; }\r\n  export function mul(a: number, b: number) { return a * b; }\r\n`;
      mockCloneGithubRepository.mockImplementationOnce(async (_url: string, destDir: string) => {
        await fs.mkdir(path.join(destDir, "src"), { recursive: true });
        await fs.writeFile(path.join(destDir, "src", "math.ts"), mathV2Formatted, "utf-8");
        await fs.writeFile(path.join(destDir, "src", "app.ts"), appCode, "utf-8");
        return { repoDir: destDir, branch: "main", commitSha: sha2b };
      });
      const llmSpy = vi.spyOn(LLMClient.prototype, "generate");

      const job2b = "doc_job_step5_v2b_format_only";
      await store.create({
        job_id: job2b,
        repo_url: "https://github.com/example/step5-repo",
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
      queue.enqueue(job2b, {
        repo_url: "https://github.com/example/step5-repo",
        branch: "main",
        commit_sha: null,
        changed_files: [],
        granularity: "node",
      });
      const done2b = await waitForJobTerminal(store, job2b);
      expect(done2b.status).toBe("done");
      expect(llmSpy).not.toHaveBeenCalled();
      expect(done2b.metadata.total_tokens).toBe(0);
      expect(done2b.metadata.hash_skipped_nodes_count).toBe(3);
      expect(done2b.metadata.reused_docs_count).toBe(4);
      expect(done2b.metadata.regenerated_nodes_count).toBe(0);
      expect(done2b.metadata.overview_mode).toBe("reused_previous_overview");
      expect(done2b.documents).toHaveLength(5);
      llmSpy.mockRestore();

      // Job 3 (DISABLE_JOB_CACHE=true phía server) -> bỏ qua Auto-Incremental AST Hash, quét sạch 100%
      process.env.DISABLE_JOB_CACHE = "true";
      mockCloneGithubRepository.mockImplementationOnce(async (_url: string, destDir: string) => {
        await fs.mkdir(path.join(destDir, "src"), { recursive: true });
        await fs.writeFile(path.join(destDir, "src", "math.ts"), mathV2, "utf-8");
        await fs.writeFile(path.join(destDir, "src", "app.ts"), appCode, "utf-8");
        return { repoDir: destDir, branch: "main", commitSha: sha3 };
      });

      const job3 = "doc_job_step5_v3_disable_cache";
      await store.create({
        job_id: job3,
        repo_url: "https://github.com/example/step5-repo",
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
      queue.enqueue(job3, {
        repo_url: "https://github.com/example/step5-repo",
        branch: "main",
        commit_sha: null,
        changed_files: [],
        granularity: "node",
      });
      const done3 = await waitForJobTerminal(store, job3);
      expect(done3.status).toBe("done");
      expect(done3.metadata.node_hashes).toBeUndefined();
      expect(done3.metadata.node_hashes_count).toBe(4);
      expect(done3.metadata.incremental_reuse_base_commit).toBeUndefined();
      expect(done3.metadata.reused_docs_count).toBeUndefined();

      // Kiểm chứng Zero-Trust Public API: Zod tự loại bỏ `force_refresh` lạ từ client,
      // và chỉ `DISABLE_JOB_CACHE=true` phía server mới cho phép bỏ qua cache `done`!
      const parsedWithForeignForce = analyzeRequestSchema.safeParse({
        repo_url: "https://github.com/example/step5-repo",
        force_refresh: true,
      });
      expect(parsedWithForeignForce.success).toBe(true);
      expect("force_refresh" in (parsedWithForeignForce.data as Record<string, unknown>)).toBe(false);

      const enqueuedPayloads: Array<{ jobId: string }> = [];
      const controller = createDocsController(
        store,
        {
          enqueue: (id) => enqueuedPayloads.push({ jobId: id }),
          getDefaultGranularity: () => "node",
        },
        { resolveRemoteHeadCommit: vi.fn().mockResolvedValue(sha3) }
      );

      const makeMockRes = () => {
        let code = 200;
        let payload: Record<string, unknown> = {};
        const res = {
          status(c: number) {
            code = c;
            return res;
          },
          json(p: Record<string, unknown>) {
            payload = p;
            return res;
          },
          setHeader() {
            return res;
          },
        } as unknown as Response;
        return { res, getStatus: () => code, getBody: () => payload };
      };

      // 1. Khi DISABLE_JOB_CACHE=false: dù client cố truyền force_refresh: true vẫn bị bỏ qua -> hit cache done!
      delete process.env.DISABLE_JOB_CACHE;
      const rCached = makeMockRes();
      await controller.analyzeRepo(
        {
          body: {
            repo_url: "https://github.com/example/step5-repo",
            branch: "main",
            granularity: "node",
            force_refresh: true,
          },
        } as Request,
        rCached.res,
        vi.fn() as unknown as NextFunction
      );
      expect(rCached.getStatus()).toBe(202);
      expect(rCached.getBody().deduplicated).toBe(true);
      expect(enqueuedPayloads).toHaveLength(0);

      // 2. Khi bật DISABLE_JOB_CACHE=true phía server: bỏ qua cache done & tạo job mới!
      process.env.DISABLE_JOB_CACHE = "true";
      const rBypass = makeMockRes();
      await controller.analyzeRepo(
        {
          body: {
            repo_url: "https://github.com/example/step5-repo",
            branch: "main",
            granularity: "node",
          },
        } as Request,
        rBypass.res,
        vi.fn() as unknown as NextFunction
      );
      expect(rBypass.getStatus()).toBe(202);
      expect(rBypass.getBody().deduplicated).toBeUndefined();
      expect(store.findReusableJobCalls[1]?.skip_done_cache).toBe(true);
      expect(enqueuedPayloads).toHaveLength(1);
    } finally {
      if (prevDisable === undefined) delete process.env.DISABLE_JOB_CACHE;
      else process.env.DISABLE_JOB_CACHE = prevDisable;
      if (prevReuse === undefined) delete process.env.ENABLE_AUTO_INCREMENTAL_REUSE;
      else process.env.ENABLE_AUTO_INCREMENTAL_REUSE = prevReuse;
    }
  });
});
