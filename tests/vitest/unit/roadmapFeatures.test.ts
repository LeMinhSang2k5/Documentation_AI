import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  generateNodeDocsInBatches,
  groupBatchesIntoTopologicalWaves,
  LLMClient,
  type PlannedNodeBatch,
} from "../../../src/ai_harness/index.js";
import { planIncrementalNodeReuse } from "../../../src/api/jobQueue.js";
import { PreviewRenderer } from "../../../src/modules/cli/render/renderer.js";
import { renderRelations, renderSidebarTree, renderTitle } from "../../../src/modules/cli/render/sections.js";
import { sanitizeHtml } from "../../../src/modules/cli/utils.js";
import { SupabaseJobStore } from "../../../src/storage/jobStore.js";
import type { CodeMapNode, DocItem, JobRecord, LocalJobResult, ParsedFile } from "../../../src/types/index.js";
import { diffChangedFilesBetweenCommits } from "../../../src/utils/gitClient.js";

describe("Roadmap 1-2-3: CLI Preview Tree/XSS, Wave Concurrency & Auto-Incremental Doc Reuse", () => {
  let tmpRepo: string;

  beforeEach(async () => {
    tmpRepo = await fs.mkdtemp(path.join(os.tmpdir(), "docgen-roadmap123-"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpRepo, { recursive: true, force: true });
  });

  it("1. CLI Preview: cây thư mục gập/mở, tìm kiếm nhanh, nhảy chéo Calls/Called by & lọc XSS (SEC-02/SEC-12)", async () => {
    // SEC-02: sanitizeHtml chặn script, event handler, javascript: URL nhưng giữ Markdown hợp lệ
    const dirtyHtml =
      '<p>Chào <code>analyzeRepo</code></p><script>alert(1)</script><img src="x" onerror="alert(2)"><a href="javascript:alert(3)">click</a>';
    const cleanHtml = sanitizeHtml(dirtyHtml);
    expect(cleanHtml).toContain("<code>analyzeRepo</code>");
    expect(cleanHtml).not.toContain("<script>");
    expect(cleanHtml).not.toContain("onerror=");
    expect(cleanHtml).not.toContain("javascript:");

    // SEC-12: renderTitle từ chối URL không bắt đầu bằng https://github.com/
    const mockJob: LocalJobResult = {
      job_id: "doc_job_preview_test",
      status: "done",
      commit_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      code_map: [
        { node_id: "fn_leaf", name: "hashPwd", file_path: "src/utils/hash.ts", start_line: 1, end_line: 4, calls: [] },
        { node_id: "fn_parent", name: "login", file_path: "src/api/auth.ts", start_line: 1, end_line: 10, calls: ["fn_leaf"] },
      ],
      documents: [
        {
          doc_id: "doc_overview",
          title: "Tổng quan",
          path: "overview.md",
          markdown: "## Tổng quan\n\nKiến trúc demo.",
          mermaid_diagram: null,
          source_node_ids: ["fn_parent"],
        },
        {
          doc_id: "doc_fn_leaf",
          title: "hashPwd",
          path: "functions/src/utils/hash.ts/hashPwd.md",
          specs: [{ key: "Mục đích", value: 'Băm mật khẩu <script>alert("xss")</script>' }],
          markdown: "## `hashPwd`\n\nBăm chuỗi.",
          mermaid_diagram: null,
          source_node_ids: ["fn_leaf"],
        },
        {
          doc_id: "doc_fn_parent",
          title: "login",
          path: "functions/src/api/auth.ts/login.md",
          markdown: "## `login`\n\nGọi `hashPwd` <img src=x onerror=alert(1)>.",
          mermaid_diagram: null,
          source_node_ids: ["fn_parent"],
        },
      ],
    };

    expect(renderTitle(mockJob, { repo_url: "javascript://github.com/evil/repo" })).toBe("doc_job_preview_test");
    expect(renderTitle(mockJob, { repo_url: "https://github.com/team21/demo.git" })).toContain("team21/");

    // Cây thư mục rút gọn tiền tố `functions/` và gom nhánh thư mục
    const treeHtml = renderSidebarTree(mockJob.documents);
    expect(treeHtml).toContain("overview.md");
    expect(treeHtml).toContain("tree-dir");
    expect(treeHtml).toContain("src/utils/hash.ts");
    expect(treeHtml).toContain("src/api/auth.ts");

    // Khối nhảy chéo Calls -> / <- Called by
    const nodes = new Map(mockJob.code_map.map((n) => [n.node_id, n]));
    const calledBy = new Map<string, string[]>([["fn_leaf", ["fn_parent"]]]);
    const nodeToDoc = new Map<string, string>([
      ["fn_leaf", "doc_fn_leaf"],
      ["fn_parent", "doc_fn_parent"],
    ]);
    const parentRel = renderRelations(mockJob.documents[2]!, nodes, calledBy, nodeToDoc);
    const leafRel = renderRelations(mockJob.documents[1]!, nodes, calledBy, nodeToDoc);
    expect(parentRel).toContain("Gọi tới (1) →");
    expect(parentRel).toContain('href="#doc_fn_leaf"');
    expect(leafRel).toContain("← Được gọi bởi (1)");
    expect(leafRel).toContain('href="#doc_fn_parent"');

    // Render full HTML page
    const renderer = new PreviewRenderer();
    const html = await renderer.render(mockJob, {
      repo_url: "https://github.com/team21/demo.git",
      llm_provider: "gemini",
      llm_model: "gemini-3.1-flash-lite-preview",
    });
    expect(html).toContain('id="doc-search"');
    expect(html).toContain('data-tree-action="expand"');
    expect(html).toContain('securityLevel: "strict"');
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("onerror=alert");
  });

  it("2. Wave-level Concurrency: chia làn sóng Tô-pô chuẩn, chạy song song wave lá và vẫn bơm đủ summaryCache cho wave cha", async () => {
    const b1: PlannedNodeBatch = {
      batchId: "b1",
      featureKey: "A",
      tier: "short",
      avgPageRank: 1,
      nodes: [{ node_id: "fn_a", name: "fnA", file_path: "src/a.ts", start_line: 1, end_line: 1, calls: [] }],
    };
    const b2: PlannedNodeBatch = {
      batchId: "b2",
      featureKey: "B",
      tier: "short",
      avgPageRank: 1,
      nodes: [{ node_id: "fn_b", name: "fnB", file_path: "src/b.ts", start_line: 1, end_line: 1, calls: [] }],
    };
    const b3: PlannedNodeBatch = {
      batchId: "b3",
      featureKey: "C",
      tier: "core",
      avgPageRank: 2,
      nodes: [{ node_id: "fn_c", name: "fnC", file_path: "src/c.ts", start_line: 1, end_line: 4, calls: ["fn_a", "fn_b"] }],
    };

    const waves = groupBatchesIntoTopologicalWaves([b1, b2, b3]);
    expect(waves).toHaveLength(2);
    expect(waves[0]!.map((b) => b.batchId)).toEqual(["b1", "b2"]);
    expect(waves[1]!.map((b) => b.batchId)).toEqual(["b3"]);

    // Chạy thật với batchConcurrency = 2 để kiểm chứng đồng thời (inFlight peak === 2) và Graph-Lookup ở wave 2
    await fs.mkdir(path.join(tmpRepo, "src"), { recursive: true });
    await fs.writeFile(path.join(tmpRepo, "src", "a.ts"), "export function fnA() { return 1; }\n");
    await fs.writeFile(path.join(tmpRepo, "src", "b.ts"), "export function fnB() { return 2; }\n");
    await fs.writeFile(
      path.join(tmpRepo, "src", "c.ts"),
      "export function fnC(x: number) {\n  if (x > 0) return fnA() + fnB();\n  return 0;\n}\n"
    );

    const parsedFiles: ParsedFile[] = [
      { file_path: "src/a.ts", language: "typescript", has_syntax_error: false, imports: [], functions: [{ name: "fnA", kind: "function", start_line: 1, end_line: 1, params: [], is_exported: true, raw_calls: [], cyclomatic_complexity: 2 }] },
      { file_path: "src/b.ts", language: "typescript", has_syntax_error: false, imports: [], functions: [{ name: "fnB", kind: "function", start_line: 1, end_line: 1, params: [], is_exported: true, raw_calls: [], cyclomatic_complexity: 2 }] },
      { file_path: "src/c.ts", language: "typescript", has_syntax_error: false, imports: [], functions: [{ name: "fnC", kind: "function", start_line: 1, end_line: 4, params: ["x"], is_exported: true, raw_calls: ["fnA", "fnB"], cyclomatic_complexity: 2 }] },
    ];
    const codeMap: CodeMapNode[] = [b1.nodes[0]!, b2.nodes[0]!, b3.nodes[0]!];

    let inFlight = 0;
    let peakInFlight = 0;
    let wave2Prompt = "";
    const llm = new LLMClient({ provider: "mock" });
    vi.spyOn(llm, "generate").mockImplementation(async (req) => {
      inFlight += 1;
      if (inFlight > peakInFlight) peakInFlight = inFlight;
      await new Promise((r) => setTimeout(r, 30));
      inFlight -= 1;

      if (req.userPrompt.includes("fn_c")) {
        wave2Prompt = req.userPrompt;
        return {
          rawText: JSON.stringify({
            items: [{ node_id: "fn_c", title: "fnC", summary: "Gọi `fnA` và `fnB`.", specs: [{ key: "Mục đích", value: "Tổng hợp `fnA` và `fnB`." }], markdown: "## `fnC`\n\nGọi `fnA` và `fnB`.", mermaid_diagram: "flowchart TD\n  A[Start] --> B[Gọi fnA()]\n  B --> C[Gọi fnB()]" }],
          }),
          usage: { promptTokens: 40, completionTokens: 40, totalTokens: 80 },
          latencyMs: 30,
          provider: "mock",
          model: "mock",
          toolCallsCount: 0,
          toolCallsLog: [],
        };
      }
      const isA = req.userPrompt.includes("fn_a");
      const id = isA ? "fn_a" : "fn_b";
      const name = isA ? "fnA" : "fnB";
      return {
        rawText: JSON.stringify({
          items: [{ node_id: id, title: name, summary: `Tóm tắt độc lập từ ${name}.`, specs: [{ key: "Mục đích", value: `Hàm ${name}.` }], markdown: `## \`${name}\``, mermaid_diagram: null }],
        }),
        usage: { promptTokens: 30, completionTokens: 30, totalTokens: 60 },
        latencyMs: 30,
        provider: "mock",
        model: "mock",
        toolCallsCount: 0,
        toolCallsLog: [],
      };
    });

    const res = await generateNodeDocsInBatches({
      llm,
      codeMap,
      fullRepoCodeMap: codeMap,
      parsedFiles,
      repoDir: tmpRepo,
      coreBatchSize: 1,
      batchConcurrency: 2,
      maxRetries: 1,
    });

    expect(peakInFlight).toBe(2);
    expect(res.documents).toHaveLength(3);
    expect(wave2Prompt).toContain("Tóm tắt độc lập từ fnA.");
    expect(wave2Prompt).toContain("Tóm tắt độc lập từ fnB.");
  });

  it("3. Auto-Incremental Doc Reuse: chỉ sinh lại hàm đổi + hàm cha 1-hop, tái sử dụng phần không đổi và nuôi initialSummaryCache", async () => {
    const prevCodeMap: CodeMapNode[] = [
      { node_id: "fn_unchanged_leaf", name: "fmt", file_path: "src/fmt.ts", start_line: 1, end_line: 3, calls: [] },
      { node_id: "fn_changed_leaf", name: "calcTax", file_path: "src/tax.ts", start_line: 1, end_line: 5, calls: [] },
      { node_id: "fn_parent_caller", name: "createInvoice", file_path: "src/invoice.ts", start_line: 1, end_line: 12, calls: ["fn_changed_leaf", "fn_unchanged_leaf"] },
      { node_id: "fn_unrelated", name: "ping", file_path: "src/health.ts", start_line: 1, end_line: 3, calls: [] },
    ];
    const prevDocs: DocItem[] = prevCodeMap.map((n) => ({
      doc_id: `doc_${n.node_id}`,
      title: n.name,
      path: `functions/${n.file_path}/${n.name}.md`,
      specs: [{ key: "Mục đích", value: `Mô tả cũ cho ${n.name}.` }],
      markdown: `## \`${n.name}\``,
      mermaid_diagram: null,
      source_node_ids: [n.node_id],
    }));

    // Chỉ sửa đúng 1 file `src/tax.ts` -> dirty = fn_changed_leaf + hàm cha 1-hop fn_parent_caller
    // Còn fn_unchanged_leaf và fn_unrelated phải được tái sử dụng (reusedDocs = 2)
    const plan = planIncrementalNodeReuse(prevCodeMap, prevCodeMap, prevDocs, ["src/tax.ts"]);

    expect(plan.nodesToRegenerate.map((n) => n.node_id).sort()).toEqual([
      "fn_changed_leaf",
      "fn_parent_caller",
    ]);
    expect(plan.reusedDocs.map((d) => d.source_node_ids[0]).sort()).toEqual([
      "fn_unchanged_leaf",
      "fn_unrelated",
    ]);
    expect(plan.reusedSummaryCache.get("fn_unchanged_leaf")).toContain("Mô tả cũ cho fmt.");

    // Commit tiếp theo đổi tên tax.ts và xóa health.ts. Hàm cha đổi đích gọi.
    const renamed = { ...prevCodeMap[1]!, node_id: "fn_vat", file_path: "src/vat.ts" };
    const caller = { ...prevCodeMap[2]!, calls: ["fn_vat", "fn_unchanged_leaf"] };
    const afterRename = planIncrementalNodeReuse(
      [prevCodeMap[0]!, renamed, caller], prevCodeMap, prevDocs,
      ["src/tax.ts", "src/vat.ts", "src/health.ts"]
    );
    expect(afterRename.nodesToRegenerate.map(n => n.node_id).sort()).toEqual(["fn_parent_caller", "fn_vat"]);
    expect(afterRename.reusedDocs).toEqual([prevDocs[0]]);
    expect([...afterRename.reusedSummaryCache.keys()]).toEqual(["fn_unchanged_leaf"]);

    // Kiểm tra diffChangedFilesBetweenCommits với SHA không hợp lệ và trùng SHA
    expect(await diffChangedFilesBetweenCommits(tmpRepo, "short-sha", "abc1234")).toBeNull();
    const sameSha = "a".repeat(40);
    expect(await diffChangedFilesBetweenCommits(tmpRepo, sameSha, sameSha)).toEqual([]);

    // Kiểm tra SupabaseJobStore.findLatestDoneJob chọn đúng job done toàn phần gần nhất cùng granularity
    const rows: JobRecord[] = [
      {
        job_id: "doc_job_old_done",
        repo_url: "https://github.com/team21/demo.git",
        branch: "main",
        commit_sha: "1".repeat(40),
        changed_files: [],
        status: "done",
        result_path: null,
        code_map: prevCodeMap,
        documents: prevDocs,
        metadata: { doc_granularity: "node" },
        error: null,
        created_at: "2026-12-10T00:00:00Z",
        updated_at: "2026-12-10T00:00:00Z",
      },
      {
        job_id: "doc_job_module_done",
        repo_url: "https://github.com/team21/demo",
        branch: "main",
        commit_sha: "2".repeat(40),
        changed_files: [],
        status: "done",
        result_path: null,
        code_map: prevCodeMap,
        documents: prevDocs,
        metadata: { doc_granularity: "module" },
        error: null,
        created_at: "2026-12-12T00:00:00Z",
        updated_at: "2026-12-12T00:00:00Z",
      },
    ];
    const mockSupabase = {
      from() {
        return {
          select() {
            return {
              eq(col: string, val: string) {
                return {
                  async maybeSingle() {
                    const hit = rows.find((r) => (r as unknown as Record<string, unknown>)[col] === val) ?? null;
                    return { data: hit, error: null };
                  },
                  order() {
                    return {
                      async limit() {
                        return {
                          data: rows.filter((r) => (r as unknown as Record<string, unknown>)[col] === val),
                          error: null,
                        };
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

    const store = new SupabaseJobStore(mockSupabase);
    const latestNode = await store.findLatestDoneJob("https://github.com/team21/demo", "node");
    expect(latestNode?.job_id).toBe("doc_job_old_done");
  });
});
