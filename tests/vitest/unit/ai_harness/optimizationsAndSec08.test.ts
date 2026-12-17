import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  autoFixMermaidSyntax,
  buildFeatureRollupDocs,
  buildModuleDependencyEdges,
  generateNodeDocsInBatches,
  kiem_tra_cu_phap_so_do_chuan,
  LLMClient,
  SHORT_TIER_NODE_BATCH_PROMPT,
} from "../../../../src/ai_harness/index.js";
import type { CodeMapNode, DocItem, ParsedFile } from "../../../../src/types/index.js";
import { buildSafeGitEnv } from "../../../../src/utils/gitClient.js";

describe("Optimizations & SEC-08 (Mermaid Auto-Repair, Mega-Cluster Rollup, Short Prompt, Safe Git Env)", () => {
  let tmpRepo: string;

  beforeEach(async () => {
    tmpRepo = await fs.mkdtemp(path.join(os.tmpdir(), "docgen-opt-sec08-"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpRepo, { recursive: true, force: true });
  });

  it("autoFixMermaidSyntax: tự bọc nháy kép nhãn chứa () / : và đổi node_id `end` -> `endNode`, pass mermaid.parse()", async () => {
    const broken = [
      "```mermaid",
      "flowchart TD",
      "  A[Gọi analyzeRepo(req, res)] --> B{Kiểm tra commit: valid?}",
      "  B -->|Có (hit cache)| end[Trả 202: deduplicated]",
      "  B -->|Không| C(Gọi cloneGithubRepository())",
      "  C --> end",
      "```",
    ].join("\n");

    const repaired = autoFixMermaidSyntax(broken);
    expect(repaired).not.toContain("```");
    expect(repaired).toContain('A["Gọi analyzeRepo(req, res)"]');
    expect(repaired).toContain('B{"Kiểm tra commit: valid?"}');
    expect(repaired).toContain('endNode["Trả 202: deduplicated"]');
    expect(repaired).toContain("C --> endNode");

    const parsed = await kiem_tra_cu_phap_so_do_chuan(repaired);
    expect(parsed.valid).toBe(true);

    // Giữ nguyên từ khóa `end` đóng subgraph và không sửa mũi tên hỏng `->`
    const subgraphDiagram = [
      "flowchart TD",
      "  subgraph API",
      "    X[Gọi fn(a)] --> Y[Xong]",
      "  end",
    ].join("\n");
    const fixedSubgraph = autoFixMermaidSyntax(subgraphDiagram);
    expect(fixedSubgraph).toContain("\n  end");
    const subCheck = await kiem_tra_cu_phap_so_do_chuan(fixedSubgraph);
    expect(subCheck.valid).toBe(true);

    const invalidArrow = autoFixMermaidSyntax("flowchart TD\n  A[Test (1)] -> B");
    expect(invalidArrow).toContain(" -> B");
  });

  it("buildFeatureRollupDocs: tách mega-cluster >40% theo phân hệ thư mục cấp 2 để buildModuleDependencyEdges() không bị 0 cạnh", () => {
    const codeMap: CodeMapNode[] = [];
    const entries: Array<{ featureKey: string; doc: DocItem; summary: string }> = [];

    const specs: Array<[string, string, string[]]> = [
      ["fn_api_1", "src/api/controller.ts", ["fn_parser_1", "fn_storage_1"]],
      ["fn_api_2", "src/api/routes.ts", ["fn_api_1"]],
      ["fn_api_3", "src/api/jobQueue.ts", ["fn_parser_1", "fn_storage_2"]],
      ["fn_api_4", "src/api/schemas.ts", []],
      ["fn_parser_1", "src/parser/astReader.ts", ["fn_parser_2"]],
      ["fn_parser_2", "src/parser/callGraph.ts", []],
      ["fn_parser_3", "src/parser/languages/typescript.ts", []],
      ["fn_parser_4", "src/parser/languages/java.ts", []],
      ["fn_storage_1", "src/storage/jobStore.ts", []],
      ["fn_storage_2", "src/storage/fileStorage.ts", []],
      ["fn_storage_3", "src/storage/supabaseClient.ts", []],
      ["fn_util_1", "src/utils/gitClient.ts", []],
      ["fn_util_2", "src/utils/logger.ts", []],
    ];

    for (const [id, filePath, calls] of specs) {
      codeMap.push({
        node_id: id,
        name: id,
        file_path: filePath,
        start_line: 1,
        end_line: 10,
        calls,
      });
      entries.push({
        // Mô phỏng lỗi cũ: toàn bộ 13 hàm bị gom chung vào 1 mega-cluster duy nhất
        featureKey: "Feature: MegaPipeline",
        summary: `Hàm ${id}`,
        doc: {
          doc_id: `doc_${id}`,
          title: id,
          path: `functions/${filePath}/${id}.md`,
          markdown: `## ${id}`,
          mermaid_diagram: null,
          source_node_ids: [id],
        },
      });
    }

    const rollups = buildFeatureRollupDocs(entries, codeMap);
    expect(rollups.length).toBeGreaterThanOrEqual(4);
    expect(rollups.map((r) => r.title)).toEqual(
      expect.arrayContaining(["Module src/api", "Module src/parser", "Module src/storage", "Module src/utils"])
    );

    const edges = buildModuleDependencyEdges(rollups, codeMap);
    expect(edges.length).toBeGreaterThanOrEqual(2);
    expect(edges.some((e) => e.fromTitle === "Module src/api" && e.toTitle === "Module src/parser")).toBe(true);
    expect(edges.some((e) => e.fromTitle === "Module src/api" && e.toTitle === "Module src/storage")).toBe(true);
  });

  it("generateNodeDocsInBatches: dùng SHORT_TIER_NODE_BATCH_PROMPT cho lô short và hạ mặc định maxQuotaFallbackRatio=0.2", async () => {
    await fs.mkdir(path.join(tmpRepo, "src"), { recursive: true });
    await fs.writeFile(
      path.join(tmpRepo, "src", "mix.ts"),
      [
        "export function getOne() { return 1; }",
        "export function complexFn(x: number) {",
        "  if (x > 10) {",
        "    return getOne() + x;",
        "  }",
        "  return x === 0 ? 0 : x - 1;",
        "}",
      ].join("\n"),
      "utf-8"
    );

    const parsedFiles: ParsedFile[] = [
      {
        file_path: "src/mix.ts",
        language: "typescript",
        has_syntax_error: false,
        imports: [],
        functions: [
          { name: "getOne", kind: "function", start_line: 1, end_line: 1, params: [], is_exported: true, raw_calls: [], cyclomatic_complexity: 1 },
          { name: "complexFn", kind: "function", start_line: 2, end_line: 7, params: ["x"], is_exported: true, raw_calls: ["getOne"], cyclomatic_complexity: 3 },
        ],
      },
    ];
    const codeMap: CodeMapNode[] = [
      { node_id: "fn_get_one", name: "getOne", file_path: "src/mix.ts", start_line: 1, end_line: 1, calls: [] },
      { node_id: "fn_complex", name: "complexFn", file_path: "src/mix.ts", start_line: 2, end_line: 7, calls: ["fn_get_one"] },
    ];

    const seenSystemPrompts: Array<{ isShort: boolean; prompt: string }> = [];
    const llm = new LLMClient({ provider: "mock" });
    vi.spyOn(llm, "generate").mockImplementation(async (req) => {
      const isShort = req.userPrompt.includes("fn_get_one") && !req.userPrompt.includes("fn_complex");
      seenSystemPrompts.push({ isShort, prompt: req.systemPrompt });
      return {
        rawText: JSON.stringify({
          items: isShort
            ? [
                {
                  node_id: "fn_get_one",
                  title: "getOne",
                  summary: "Trả về hằng số 1.",
                  specs: [{ key: "Mục đích", value: "Trả về 1." }],
                  markdown: "## `getOne`\n\nTrả về 1.",
                  mermaid_diagram: null,
                },
              ]
            : [
                {
                  node_id: "fn_complex",
                  title: "complexFn",
                  summary: "Tính toán giá trị từ `getOne`.",
                  specs: [{ key: "Mục đích", value: "Xử lý nhánh với `getOne`." }],
                  markdown: "## `complexFn`\n\nGọi `getOne` khi x > 10.",
                  // Cố tình để nhãn thiếu nháy kép để xác minh autoFixMermaidSyntax cứu ngay lượt 1!
                  mermaid_diagram: "flowchart TD\n  A[Nhận x] --> B{x > 10?}\n  B -->|Có| C[Gọi getOne()]\n  B -->|Không| end[Trả về x]",
                },
              ],
        }),
        usage: { promptTokens: 50, completionTokens: 50, totalTokens: 100 },
        latencyMs: 1,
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
      maxRetries: 1,
    });

    const shortCall = seenSystemPrompts.find((s) => s.isShort);
    const coreCall = seenSystemPrompts.find((s) => !s.isShort);
    expect(shortCall?.prompt).toBe(SHORT_TIER_NODE_BATCH_PROMPT);
    expect(coreCall?.prompt.length).toBeGreaterThan(SHORT_TIER_NODE_BATCH_PROMPT.length);
    // Nhờ autoFixMermaidSyntax, complexFn pass ngay lượt 1 (0 retry, 0 dropped diagram!)
    expect(res.attemptsUsed).toBe(2);
    expect(res.droppedMermaidCount).toBe(0);

    // Kiểm chứng hạ mặc định maxQuotaFallbackRatio=0.2: 1/3 (~33% > 20%) bị 429 đã phải Fail-Fast ngay!
    const llmQuota = new LLMClient({ provider: "mock" });
    const quotaMap: CodeMapNode[] = [
      { node_id: "fn_1", name: "getOne", file_path: "src/mix.ts", start_line: 1, end_line: 1, calls: [] },
      { node_id: "fn_2", name: "complexFn", file_path: "src/mix.ts", start_line: 2, end_line: 7, calls: [] },
      { node_id: "fn_3", name: "complexFn", file_path: "src/mix.ts", start_line: 2, end_line: 7, calls: [] },
    ];
    let qCall = 0;
    vi.spyOn(llmQuota, "generate").mockImplementation(async (req) => {
      qCall += 1;
      if (qCall === 1) {
        return {
          rawText: JSON.stringify({
            items: [
              {
                node_id: req.userPrompt.includes("fn_1") ? "fn_1" : "fn_2",
                title: "ok",
                summary: "OK",
                specs: [{ key: "Mục đích", value: "OK" }],
                markdown: "OK",
                mermaid_diagram: null,
              },
            ],
          }),
          usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
          latencyMs: 1,
          provider: "mock",
          model: "mock",
          toolCallsCount: 0,
          toolCallsLog: [],
        };
      }
      throw new Error('{"error":{"code":429,"message":"RESOURCE_EXHAUSTED"}}');
    });

    await expect(
      generateNodeDocsInBatches({
        llm: llmQuota,
        codeMap: quotaMap,
        fullRepoCodeMap: quotaMap,
        parsedFiles,
        repoDir: tmpRepo,
        coreBatchSize: 1,
        shortBatchSize: 1,
        maxRetries: 0,
      })
    ).rejects.toThrow(/LLM_QUOTA_EXCEEDED/);
  });

  it("SEC-08 buildSafeGitEnv: loại bỏ toàn bộ secret production khỏi môi trường tiến trình con git", () => {
    const safeEnv = buildSafeGitEnv({
      PATH: "/usr/bin:/bin",
      TEMP: "/tmp",
      API_KEY: "super-secret-api-key",
      SUPABASE_SERVICE_ROLE_KEY: "super-secret-supabase-role-key",
      LLM_API_KEY: "AIzaSy-secret-gemini-key",
      GROQ_API_KEY: "gsk_secret_groq_key",
      OPENROUTER_API_KEY: "sk-or-secret-key",
    });

    expect(safeEnv.PATH).toBe("/usr/bin:/bin");
    expect(safeEnv.TEMP).toBe("/tmp");
    expect(safeEnv.GIT_TERMINAL_PROMPT).toBe("0");
    expect(safeEnv.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(safeEnv.GIT_CONFIG_GLOBAL).toBe("/dev/null");

    expect(safeEnv.API_KEY).toBeUndefined();
    expect(safeEnv.SUPABASE_SERVICE_ROLE_KEY).toBeUndefined();
    expect(safeEnv.LLM_API_KEY).toBeUndefined();
    expect(safeEnv.GROQ_API_KEY).toBeUndefined();
    expect(safeEnv.OPENROUTER_API_KEY).toBeUndefined();
  });
});
