import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildBookendChecklistSection,
  computeModelSafeBudget,
  CORE_MERMAID_OUTPUT_TOKENS,
  CORE_PLAIN_OUTPUT_TOKENS,
  DEFAULT_BATCH_MAX_CORE_NODES,
  DEFAULT_BATCH_MAX_INPUT_TOKENS,
  DEFAULT_BATCH_MAX_MERMAIDS,
  DEFAULT_BATCH_MAX_OUTPUT_TOKENS,
  DEFAULT_BATCH_MAX_SHORT_NODES,
  detectBatchOverflowOrTruncation,
  estimateNodeTokenCost,
  estimateTextTokens,
  generateNodeDocsInBatches,
  isReasoningOrThinkingModel,
  LLMClient,
  NODE_PROMPT_OVERHEAD_TOKENS,
  orderNodesForUCurve,
  packNodesByTripleCapBudget,
  parseOpenAISseStream,
  planTopologicalNodeBatches,
  resolveNodeBatchBudgetConfig,
  SHORT_NODE_OUTPUT_TOKENS,
} from "../../../../src/ai_harness/index.js";
import type { CodeMapNode, ParsedFile } from "../../../../src/types/index.js";

function makeValidDocItem(nodeId: string, name: string, requireMermaid = false) {
  return {
    node_id: nodeId,
    title: `Tài liệu ${name}`,
    summary: `Hàm ${name} xử lý dữ liệu chuẩn xác.`,
    specs: [
      { key: "Mục đích", value: `Thực thi nghiệp vụ ${name}.` },
      { key: "Tham số & Giá trị trả về", value: "Nhận số và trả về kết quả." },
      { key: "Luồng xử lý & Gọi hàm", value: `Xử lý tuần tự trong ${name}.` },
      { key: "Kiểm tra hợp lệ & Xử lý lỗi", value: "Kiểm tra điều kiện biên." },
    ],
    markdown: `Hàm \`${name}\` thực hiện xử lý chính.`,
    mermaid_diagram: requireMermaid ? `flowchart TD\n  A["${name}"] --> B["Trả kết quả"]` : null,
  };
}

describe("Phần 4.C Bước 4: Triple-Cap Token Budget, U-Curve, Bookend Checklist & Auto-Split", () => {
  let tmpRepo: string;

  beforeEach(async () => {
    tmpRepo = await fs.mkdtemp(path.join(os.tmpdir(), "docgen-step4-budget-"));
    await fs.mkdir(path.join(tmpRepo, "src"), { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpRepo, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  it("estimateTextTokens & estimateNodeTokenCost: tính chính xác ASCII/non-ASCII và hệ số 1.5x cho Thinking model", () => {
    expect(estimateTextTokens("")).toBe(0);
    // 32 ký tự ASCII -> ceil(32 / 3.2) = 10
    expect(estimateTextTokens("a".repeat(32))).toBe(10);
    // 6 ký tự Unicode tiếng Việt -> ceil(6 / 1.5) = 4
    expect(estimateTextTokens("TiếngV")).toBe(Math.ceil(4 / 3.2 + 2 / 1.5));

    const node: CodeMapNode = {
      node_id: "fn_calc",
      name: "calc",
      file_path: "src/calc.ts",
      start_line: 1,
      end_line: 10,
      calls: [],
    };

    const coreMermaid = estimateNodeTokenCost(node, {
      sourceText: "x".repeat(320),
      tier: "core",
      requireMermaid: true,
    });
    expect(coreMermaid.inputTokens).toBe(100 + NODE_PROMPT_OVERHEAD_TOKENS);
    expect(coreMermaid.outputTokens).toBe(CORE_MERMAID_OUTPUT_TOKENS);
    expect(coreMermaid.requireMermaid).toBe(true);

    const corePlain = estimateNodeTokenCost(node, {
      sourceText: "x".repeat(320),
      tier: "core",
      requireMermaid: false,
    });
    expect(corePlain.outputTokens).toBe(CORE_PLAIN_OUTPUT_TOKENS);

    const shortEst = estimateNodeTokenCost(node, {
      sourceText: "return 1;",
      tier: "short",
      requireMermaid: true, // short luôn ép false
    });
    expect(shortEst.outputTokens).toBe(SHORT_NODE_OUTPUT_TOKENS);
    expect(shortEst.requireMermaid).toBe(false);

    // Model có suy luận (Thinking) nhân hệ số 1.5x cho output dự kiến
    const thinkingEst = estimateNodeTokenCost(node, {
      tier: "core",
      requireMermaid: true,
      isThinkingModel: true,
    });
    expect(thinkingEst.outputTokens).toBe(Math.ceil(CORE_MERMAID_OUTPUT_TOKENS * 1.5));
    expect(thinkingEst.inputTokens).toBeGreaterThan(NODE_PROMPT_OVERHEAD_TOKENS);

    expect(isReasoningOrThinkingModel("deepseek-r1-distill")).toBe(true);
    expect(isReasoningOrThinkingModel("deepseek-reasoner")).toBe(true);
    expect(isReasoningOrThinkingModel("openai/o3-mini")).toBe(true);
    expect(isReasoningOrThinkingModel("qwq-32b")).toBe(true);
    expect(isReasoningOrThinkingModel("gemini-2.5-flash")).toBe(false);
    expect(isReasoningOrThinkingModel("gpt-4o-mini")).toBe(false);
    expect(isReasoningOrThinkingModel(undefined)).toBe(false);
  });

  it("resolveNodeBatchBudgetConfig & computeModelSafeBudget: đọc env đúng, clamp an toàn và áp dụng công thức trần model", () => {
    const defaults = resolveNodeBatchBudgetConfig({}, {});
    expect(defaults).toEqual({
      maxInputTokens: DEFAULT_BATCH_MAX_INPUT_TOKENS,
      maxOutputTokens: DEFAULT_BATCH_MAX_OUTPUT_TOKENS,
      maxMermaids: DEFAULT_BATCH_MAX_MERMAIDS,
      maxCoreNodes: DEFAULT_BATCH_MAX_CORE_NODES,
      maxShortNodes: DEFAULT_BATCH_MAX_SHORT_NODES,
    });

    const fromEnv = resolveNodeBatchBudgetConfig(
      {},
      {
        BATCH_MAX_INPUT_TOKENS: "4200",
        BATCH_MAX_OUTPUT_TOKENS: "2800",
        BATCH_MAX_MERMAIDS: "2",
        BATCH_MAX_CORE_NODES: "8",
        BATCH_MAX_SHORT_NODES: "18",
      }
    );
    expect(fromEnv).toEqual({
      maxInputTokens: 4200,
      maxOutputTokens: 2800,
      maxMermaids: 2,
      maxCoreNodes: 8,
      maxShortNodes: 18,
    });

    // Clamp biên quá thấp / quá cao & bỏ qua chuỗi lỗi
    const clamped = resolveNodeBatchBudgetConfig(
      { maxInputTokens: 100, maxMermaids: 99, isThinkingModel: true },
      { BATCH_MAX_OUTPUT_TOKENS: "not-a-number", BATCH_MAX_CORE_NODES: "0" }
    );
    expect(clamped.maxInputTokens).toBe(500);
    expect(clamped.maxMermaids).toBe(10);
    expect(clamped.maxOutputTokens).toBe(DEFAULT_BATCH_MAX_OUTPUT_TOKENS);
    expect(clamped.maxCoreNodes).toBe(1);
    expect(clamped.isThinkingModel).toBe(true);

    // Công thức ModelBudgetProfile:
    // safeInputBudget = min(0.25*32000=8000, 0.40*(12000/2)=2400, 4500) - 400 = 2000
    // safeOutputBudget = min(0.55*4096=2252, 4000) = 2252
    const profileBudget = computeModelSafeBudget({
      contextWindow: 32_000,
      modelMaxOutput: 4096,
      tpm: 12_000,
      concurrency: 2,
      systemPromptTokens: 400,
      isThinkingModel: true,
    });
    expect(profileBudget.maxInputTokens).toBe(2000);
    expect(profileBudget.maxOutputTokens).toBe(2252);
    expect(profileBudget.isThinkingModel).toBe(true);
  });

  it("packNodesByTripleCapBudget & planTopologicalNodeBatches: gom 8 hàm core ngắn thành 1 lô, tự phanh khi gặp hàm lớn hoặc vượt 3 Mermaid", () => {
    // 1. Co giãn lên: 8 hàm core ngắn (5 dòng, CC=2, không Mermaid) -> gom gọn vào ĐÚNG 1 lô (tiết kiệm 50% lượt gọi so với trần cứng 6 cũ)
    const shortCoreFiles: ParsedFile[] = [
      {
        file_path: "src/billing/calc.ts",
        language: "typescript",
        has_syntax_error: false,
        imports: [],
        functions: Array.from({ length: 8 }, (_, i) => ({
          name: `calcRule${i + 1}`,
          kind: "function" as const,
          start_line: i * 6 + 1,
          end_line: i * 6 + 5,
          params: ["x"],
          is_exported: true,
          raw_calls: [],
          cyclomatic_complexity: 2,
        })),
      },
    ];
    const shortCoreMap: CodeMapNode[] = shortCoreFiles[0]!.functions.map((f, i) => ({
      node_id: `fn_rule_${i + 1}`,
      name: f.name,
      file_path: "src/billing/calc.ts",
      start_line: f.start_line,
      end_line: f.end_line,
      calls: [],
    }));

    const packedShortCore = planTopologicalNodeBatches(shortCoreMap, shortCoreMap, shortCoreFiles);
    expect(packedShortCore).toHaveLength(1);
    expect(packedShortCore[0]!.nodes).toHaveLength(8);
    expect(packedShortCore[0]!.estimatedInputTokens).toBeLessThanOrEqual(DEFAULT_BATCH_MAX_INPUT_TOKENS);
    expect(packedShortCore[0]!.estimatedOutputTokens).toBeLessThanOrEqual(DEFAULT_BATCH_MAX_OUTPUT_TOKENS);

    // 2. Phanh theo trần Input Token: 4 hàm lớn (~1800 input token/hàm) -> tự tách thành 4 lô riêng thay vì nhồi chung
    const bigSourceMap = new Map<string, string>();
    const bigCodeMap: CodeMapNode[] = Array.from({ length: 4 }, (_, i) => {
      const id = `fn_big_${i + 1}`;
      bigSourceMap.set(id, "const line = computeValue(input);\n".repeat(170)); // ~5780 chars -> ~1807 + 100 = 1907 tokens
      return {
        node_id: id,
        name: `bigHandler${i + 1}`,
        file_path: "src/billing/big.ts",
        start_line: i * 170 + 1,
        end_line: (i + 1) * 170,
        calls: [],
      };
    });
    const bigParsedFiles: ParsedFile[] = [
      {
        file_path: "src/billing/big.ts",
        language: "typescript",
        has_syntax_error: false,
        imports: [],
        functions: bigCodeMap.map((n) => ({
          name: n.name,
          kind: "function" as const,
          start_line: n.start_line,
          end_line: n.end_line,
          params: [],
          is_exported: true,
          raw_calls: [],
          cyclomatic_complexity: 2,
        })),
      },
    ];
    const packedBig = planTopologicalNodeBatches(bigCodeMap, bigCodeMap, bigParsedFiles, {
      nodeSourceTextById: bigSourceMap,
    });
    expect(packedBig).toHaveLength(4);
    expect(packedBig.every((b) => b.nodes.length === 1)).toBe(true);

    // 3. Phanh theo trần Mermaid (maxMermaids = 3): 5 hàm có CC >= 3 (require_mermaid = true) -> chia thành 2 lô (3 + 2)
    const mermaidNodes: CodeMapNode[] = Array.from({ length: 5 }, (_, i) => ({
      node_id: `fn_m_${i + 1}`,
      name: `workflow${i + 1}`,
      file_path: "src/workflow/flow.ts",
      start_line: i * 10 + 1,
      end_line: i * 10 + 8,
      calls: [],
    }));
    const mermaidParsedFiles: ParsedFile[] = [
      {
        file_path: "src/workflow/flow.ts",
        language: "typescript",
        has_syntax_error: false,
        imports: [],
        functions: mermaidNodes.map((n) => ({
          name: n.name,
          kind: "function" as const,
          start_line: n.start_line,
          end_line: n.end_line,
          params: [],
          is_exported: true,
          raw_calls: [],
          cyclomatic_complexity: 4, // require_mermaid = true
        })),
      },
    ];
    const packedMermaids = planTopologicalNodeBatches(mermaidNodes, mermaidNodes, mermaidParsedFiles);
    expect(packedMermaids).toHaveLength(2);
    expect(packedMermaids.map((b) => b.nodes.length)).toEqual([3, 2]);
    expect(packedMermaids.every((b) => (b.requiredMermaidCount ?? 0) <= 3)).toBe(true);

    // 4. Hàm đơn lẻ tự vượt trần input vẫn được đóng thành lô 1 hàm an toàn (không bị drop)
    const soloHuge = packNodesByTripleCapBudget(
      [bigCodeMap[0]!],
      () => ({ inputTokens: 9000, outputTokens: 650, requireMermaid: true }),
      { maxInputTokens: 3500, maxOutputTokens: 3600, maxMermaids: 3, maxNodes: 9 }
    );
    expect(soloHuge).toHaveLength(1);
    expect(soloHuge[0]!.nodes).toHaveLength(1);
  });

  it("orderNodesForUCurve & buildBookendChecklistSection: đặt hàm phức tạp nhất ở 2 đầu prompt và in đủ danh sách Bookend cuối prompt", () => {
    const items = [
      { id: "light1", weight: 10 },
      { id: "heavy1", weight: 1000 },
      { id: "mid", weight: 50 },
      { id: "heavy2", weight: 900 },
      { id: "light2", weight: 5 },
    ];
    const ordered = orderNodesForUCurve(items, (x) => x.weight);
    // Nặng nhất ở index 0 và index cuối; nhẹ nhất bị đẩy vào giữa!
    expect(ordered[0]!.id).toBe("heavy1");
    expect(ordered[ordered.length - 1]!.id).toBe("heavy2");
    expect(ordered[2]!.id).toBe("light2");

    const checklist = buildBookendChecklistSection([
      { node_id: "fn_a", name: "alpha", require_mermaid: true },
      { node_id: "fn_b", name: "beta", require_mermaid: false },
    ]);
    expect(checklist).toContain("BOOKEND CHECKLIST");
    expect(checklist).toContain("2/2");
    expect(checklist).toContain("fn_a (alpha) | require_mermaid=true");
    expect(checklist).toContain("fn_b (beta) | require_mermaid=false");
  });

  it("detectBatchOverflowOrTruncation: bắt đủ các tín hiệu finish_reason=length/MAX_TOKENS, HTTP 413, context_length_exceeded và cụt JSON", () => {
    expect(detectBatchOverflowOrTruncation({ finishReason: "length" }).shouldSplit).toBe(true);
    expect(detectBatchOverflowOrTruncation({ finishReason: "MAX_TOKENS" }).shouldSplit).toBe(true);
    expect(detectBatchOverflowOrTruncation({ finishReason: "stop" }).shouldSplit).toBe(false);

    expect(
      detectBatchOverflowOrTruncation({ errorMessage: "OPENAI HTTP 413: Payload Too Large" })
        .shouldSplit
    ).toBe(true);
    expect(
      detectBatchOverflowOrTruncation({
        errorMessage: "Error: context_length_exceeded: maximum context length is 8192 tokens",
      }).shouldSplit
    ).toBe(true);
    expect(
      detectBatchOverflowOrTruncation({ errorMessage: "HTTP 503 Service Unavailable" }).shouldSplit
    ).toBe(false);

    expect(
      detectBatchOverflowOrTruncation({
        parseErrorMessage: "Unexpected end of JSON input",
        rawText: '{"items":[{"node_id":"fn_1"',
      }).shouldSplit
    ).toBe(true);
    expect(
      detectBatchOverflowOrTruncation({
        parseErrorMessage: "Unterminated string in JSON at position 420",
      }).shouldSplit
    ).toBe(true);
    // Chuỗi JSON mở `{` nhưng thiếu ngoặc đóng `}` -> cắt cụt thật -> split
    expect(
      detectBatchOverflowOrTruncation({
        parseErrorMessage: "Syntax error",
        rawText: '{"items":[{"node_id":"fn_1"}]',
      }).shouldSplit
    ).toBe(true);
    // Lỗi cú pháp JSON thông thường trên chuỗi JSON hoàn chỉnh (có đủ `{...}` và finishReason=stop) -> KHÔNG chẻ batch oan!
    expect(
      detectBatchOverflowOrTruncation({
        parseErrorMessage: "Expected double-quoted property name in JSON at position 15",
        rawText: '{"items":[{node_id:"fn_1"}]}',
        finishReason: "stop",
      }).shouldSplit
    ).toBe(false);
    expect(
      detectBatchOverflowOrTruncation({
        parseErrorMessage: "Expected ',' or '}' after property value in JSON at position 32",
        rawText: '{"items":[{"node_id":"fn_1" "title":"x"}]}',
        finishReason: "stop",
      }).shouldSplit
    ).toBe(false);
    expect(
      detectBatchOverflowOrTruncation({
        parseErrorMessage: "Expected ',' or ']' after array element in JSON at position 40",
        rawText: '{"items":[{"node_id":"fn_1"} {"node_id":"fn_2"}]}',
        finishReason: "stop",
      }).shouldSplit
    ).toBe(false);
    expect(
      detectBatchOverflowOrTruncation({
        parseErrorMessage: "Unexpected token N",
        rawText: "NOT_VALID_JSON",
      }).shouldSplit
    ).toBe(false);
  });

  it("Auto-Split trong generateNodeDocsInBatches: chẻ đôi lô 4 hàm thành 2+2 khi gặp HTTP 413 hoặc cụt JSON và giữ đúng thứ tự output + U-Curve + Bookend", async () => {
    const filePath = "src/orders.ts";
    const sourceLines = [
      "export function orderLightA(x: number) { if (x > 0) return x + 1; return 0; }",
      "export function orderHeavyA(x: number) { if (x > 0) { if (x > 5) { if (x > 10) return x; } } return 0; }",
      "export function orderLightB(x: number) { if (x > 0) return x + 2; return 0; }",
      "export function orderHeavyB(x: number) { if (x > 0) { if (x > 3) { if (x > 9) return x * 2; } } return 0; }",
    ];
    await fs.writeFile(path.join(tmpRepo, filePath), sourceLines.join("\n"), "utf-8");

    const codeMap: CodeMapNode[] = [
      { node_id: "fn_light_a", name: "orderLightA", file_path: filePath, start_line: 1, end_line: 1, calls: [] },
      { node_id: "fn_heavy_a", name: "orderHeavyA", file_path: filePath, start_line: 2, end_line: 2, calls: [] },
      { node_id: "fn_light_b", name: "orderLightB", file_path: filePath, start_line: 3, end_line: 3, calls: [] },
      { node_id: "fn_heavy_b", name: "orderHeavyB", file_path: filePath, start_line: 4, end_line: 4, calls: [] },
    ];
    const parsedFiles: ParsedFile[] = [
      {
        file_path: filePath,
        language: "typescript",
        has_syntax_error: false,
        imports: [],
        functions: [
          { name: "orderLightA", kind: "function", start_line: 1, end_line: 1, params: ["x"], is_exported: true, raw_calls: [], cyclomatic_complexity: 2 },
          { name: "orderHeavyA", kind: "function", start_line: 2, end_line: 2, params: ["x"], is_exported: true, raw_calls: [], cyclomatic_complexity: 4 },
          { name: "orderLightB", kind: "function", start_line: 3, end_line: 3, params: ["x"], is_exported: true, raw_calls: [], cyclomatic_complexity: 2 },
          { name: "orderHeavyB", kind: "function", start_line: 4, end_line: 4, params: ["x"], is_exported: true, raw_calls: [], cyclomatic_complexity: 4 },
        ],
      },
    ];

    const capturedPrompts: string[] = [];
    const seenBatchSizes: number[] = [];

    const llm = {
      getProviderInfo: () => ({ provider: "openai", model: "gpt-4o-mini" }),
      hasValidApiKey: () => true,
      generate: vi.fn(async (req: { userPrompt: string }) => {
        capturedPrompts.push(req.userPrompt);
        const ids = Array.from(req.userPrompt.matchAll(/"node_id":\s*"(fn_[^"]+)"/g)).map(
          (m) => m[1]!
        );
        seenBatchSizes.push(ids.length);

        // Giả lập lô 4 hàm bị cắt cụt JSON ở giữa chừng -> kích hoạt Auto-Split thành 2 + 2
        if (ids.length >= 4) {
          return {
            rawText: '{"items":[{"node_id":"fn_heavy_a","title":"cut off mid-stream',
            finishReason: "length",
            usage: { promptTokens: 200, completionTokens: 150, totalTokens: 350 },
            latencyMs: 5,
            provider: "openai",
            model: "gpt-4o-mini",
            toolCallsCount: 0,
          };
        }

        const items = ids.map((id) => {
          const node = codeMap.find((n) => n.node_id === id)!;
          const isHeavy = id.includes("heavy");
          return makeValidDocItem(id, node.name, isHeavy);
        });
        return {
          rawText: JSON.stringify({ items }),
          finishReason: "stop",
          usage: { promptTokens: 120, completionTokens: 100, totalTokens: 220 },
          latencyMs: 5,
          provider: "openai",
          model: "gpt-4o-mini",
          toolCallsCount: 0,
        };
      }),
    } as unknown as LLMClient;

    const res = await generateNodeDocsInBatches({
      llm,
      codeMap,
      fullRepoCodeMap: codeMap,
      parsedFiles,
      repoDir: tmpRepo,
      maxRetries: 2,
    });

    // 1. Đã Auto-Split đúng 1 lần (4 -> 2 + 2) và hoàn thành 100% không fallback
    expect(seenBatchSizes).toEqual([4, 2, 2]);
    expect(res.autoSplitCount).toBe(1);
    expect(res.fallbackDocsCount).toBe(0);
    expect(res.documents).toHaveLength(4);

    // 2. Giữ nguyên thứ tự documents tất định theo batch.nodes gốc (từ planTopologicalNodeBatches)
    // dù U-Curve đã đảo vị trí trong prompt và Auto-Split đã chẻ thành 2 lô con
    expect(res.documents.map((d) => d.source_node_ids[0])).toEqual([
      "fn_heavy_a",
      "fn_heavy_b",
      "fn_light_a",
      "fn_light_b",
    ]);

    // 3. Kiểm chứng U-Curve + Bookend Checklist trên prompt đầu tiên (4 hàm):
    // 2 hàm nặng (fn_heavy_a, fn_heavy_b) nằm ở 2 đầu prompt, 2 hàm nhẹ nằm ở giữa!
    const firstPrompt = capturedPrompts[0]!;
    const firstPromptIds = Array.from(
      firstPrompt.split("=== NGỮ CẢNH")[0]!.matchAll(/"node_id":\s*"(fn_[^"]+)"/g)
    ).map((m) => m[1]!);
    expect(firstPromptIds).toEqual([
      "fn_heavy_a",
      "fn_light_a",
      "fn_light_b",
      "fn_heavy_b",
    ]);
    expect(firstPrompt).toContain("BOOKEND CHECKLIST");
    expect(firstPrompt).toContain("4/4");
  });

  it("Auto-Split bảo toàn node đã PASS khi gặp finish_reason=length trả thiếu phần tử và chẻ đệ quy khi gặp HTTP 413", async () => {
    const filePath = "src/multi.ts";
    await fs.writeFile(
      path.join(tmpRepo, filePath),
      [
        "export function fn1(a: number) { if (a > 0) return a; return 0; }",
        "export function fn2(a: number) { if (a > 0) return a + 1; return 0; }",
        "export function fn3(a: number) { if (a > 0) return a + 2; return 0; }",
        "export function fn4(a: number) { if (a > 0) return a + 3; return 0; }",
      ].join("\n"),
      "utf-8"
    );

    const codeMap: CodeMapNode[] = [1, 2, 3, 4].map((i) => ({
      node_id: `fn_${i}`,
      name: `fn${i}`,
      file_path: filePath,
      start_line: i,
      end_line: i,
      calls: [],
    }));
    const parsedFiles: ParsedFile[] = [
      {
        file_path: filePath,
        language: "typescript",
        has_syntax_error: false,
        imports: [],
        functions: codeMap.map((n) => ({
          name: n.name,
          kind: "function" as const,
          start_line: n.start_line,
          end_line: n.end_line,
          params: ["a"],
          is_exported: true,
          raw_calls: [],
          cyclomatic_complexity: 2,
        })),
      },
    ];

    const callsByIds: string[][] = [];
    const llm = {
      getProviderInfo: () => ({ provider: "groq", model: "llama-3.3-70b-versatile" }),
      hasValidApiKey: () => true,
      generate: vi.fn(async (req: { userPrompt: string }) => {
        const ids = Array.from(
          req.userPrompt.split("=== NGỮ CẢNH")[0]!.matchAll(/"node_id":\s*"(fn_[^"]+)"/g)
        ).map((m) => m[1]!);
        callsByIds.push(ids);

        // Lượt 1 (4 hàm): trả hợp lệ đúng fn_1 nhưng dừng vì finish_reason="length" (bỏ sót 3 hàm)
        if (ids.length === 4) {
          return {
            rawText: JSON.stringify({ items: [makeValidDocItem("fn_1", "fn1")] }),
            finishReason: "length",
            usage: { promptTokens: 150, completionTokens: 80, totalTokens: 230 },
            latencyMs: 5,
            provider: "groq",
            model: "llama-3.3-70b-versatile",
            toolCallsCount: 0,
          };
        }

        // Lượt con 2 hàm gặp HTTP 413 -> tự chẻ tiếp thành 1 + 1 (đệ quy tầng 2)
        if (ids.length === 2) {
          throw new Error("GROQ HTTP 413: Request Entity Too Large (context_length_exceeded)");
        }

        const id = ids[0]!;
        const node = codeMap.find((n) => n.node_id === id)!;
        return {
          rawText: JSON.stringify({ items: [makeValidDocItem(id, node.name)] }),
          finishReason: "stop",
          usage: { promptTokens: 60, completionTokens: 50, totalTokens: 110 },
          latencyMs: 5,
          provider: "groq",
          model: "llama-3.3-70b-versatile",
          toolCallsCount: 0,
        };
      }),
    } as unknown as LLMClient;

    const res = await generateNodeDocsInBatches({
      llm,
      codeMap,
      fullRepoCodeMap: codeMap,
      parsedFiles,
      repoDir: tmpRepo,
      maxRetries: 1,
    });

    expect(res.documents).toHaveLength(4);
    expect(res.fallbackDocsCount).toBe(0);
    // Đã split 2 lần: 3 pending -> (2 + 1), sau đó nửa 2 -> (1 + 1); tuyệt đối không gửi lại fn_1 đã pass!
    expect(res.autoSplitCount).toBe(2);
    const retryCalls = callsByIds.slice(1);
    expect(retryCalls.every((ids) => !ids.includes("fn_1"))).toBe(true);
    expect(res.documents.map((d) => d.source_node_ids[0])).toEqual(["fn_1", "fn_2", "fn_3", "fn_4"]);
  });

  it("LLMClient truyền nguyên vẹn finishReason ('length') từ phản hồi OpenAI-compatible", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: "length",
              message: { content: '{"items":[{"node_id":"fn_1"' },
            },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 50 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const client = new LLMClient({
      provider: "openai",
      apiKey: "sk-test-valid-key-1234567890",
      model: "gpt-4o-mini",
      baseUrl: "https://api.openai.com/v1",
      enableStreaming: false,
    });

    const resp = await client.generate({
      systemPrompt: "sys",
      userPrompt: "usr",
      expectJsonSchema: true,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(resp.finishReason).toBe("length");
    expect(resp.rawText).toContain("fn_1");
  });

  it("Bonus (stream: true): parseOpenAISseStream & LLMClient ghép chuẩn SSE chunks (UTF-8 đa byte, keep-alive, tool_calls, usage) và tự fallback khi provider không hỗ trợ stream_options/stream", async () => {
    const encoder = new TextEncoder();
    // Tạo luồng SSE thật chia cắt giữa ký tự tiếng Việt đa byte + comment keep-alive + tool_calls + usage + [DONE]
    const ssePayload = [
      ": OPENROUTER PROCESSING\n\n",
      `data: ${JSON.stringify({ choices: [{ delta: { content: '{"title":"Tài ' } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'liệu Tiếng Việt"}' }, finish_reason: "stop" }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 210, completion_tokens: 85 } })}\n\n`,
      "data: [DONE]\n\n",
    ].join("");
    const fullBytes = encoder.encode(ssePayload);
    // Cắt đôi ngay giữa buffer để kiểm tra giải mã UTF-8 an toàn qua ranh giới chunk TCP
    const mid = Math.floor(fullBytes.length / 2);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(fullBytes.slice(0, mid));
        controller.enqueue(fullBytes.slice(mid));
        controller.close();
      },
    });

    const parsedSse = await parseOpenAISseStream(stream);
    expect(parsedSse.content).toBe('{"title":"Tài liệu Tiếng Việt"}');
    expect(parsedSse.finishReason).toBe("stop");
    expect(parsedSse.usage).toEqual({ prompt_tokens: 210, completion_tokens: 85 });

    // Kiểm tra ghép delta.tool_calls qua nhiều chunk SSE
    const toolSse = [
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "doc_ma_", arguments: '{"node_id":' } }] } }] })}\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "nguon_ham", arguments: '"fn_1"}' } }] }, finish_reason: "tool_calls" }] })}\n`,
      "data: [DONE]\n",
    ].join("");
    const toolStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(toolSse));
        controller.close();
      },
    });
    const parsedTools = await parseOpenAISseStream(toolStream);
    expect(parsedTools.toolCalls).toEqual([
      { id: "call_1", type: "function", function: { name: "doc_ma_nguon_ham", arguments: '{"node_id":"fn_1"}' } },
    ]);
    expect(parsedTools.finishReason).toBe("tool_calls");

    // Kiểm tra LLMClient gửi stream: true + tự gỡ stream_options khi provider trả HTTP 400
    const seenBodies: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      seenBodies.push(body);
      if ("stream_options" in body) {
        return new Response(
          JSON.stringify({ error: { message: "stream_options include_usage is not supported" } }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      }
      const chunkStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({ choices: [{ delta: { content: '{"items":[' } }] })}\n` +
                `data: ${JSON.stringify({ choices: [{ delta: { content: ']}' }, finish_reason: "length" }] })}\n` +
                "data: [DONE]\n"
            )
          );
          controller.close();
        },
      });
      return new Response(chunkStream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream; charset=utf-8" },
      });
    });

    const streamClient = new LLMClient({
      provider: "openai",
      apiKey: "sk-stream-test-key",
      model: "deepseek-chat",
      baseUrl: "https://api.openai.com/v1",
      enableStreaming: true,
    });
    const streamRes = await streamClient.generate({
      systemPrompt: "sys",
      userPrompt: "usr",
      expectJsonSchema: true,
    });

    expect(seenBodies).toHaveLength(2);
    expect(seenBodies[0]?.stream).toBe(true);
    expect(seenBodies[0]?.stream_options).toEqual({ include_usage: true });
    expect(seenBodies[1]?.stream).toBe(true);
    expect(seenBodies[1]?.stream_options).toBeUndefined();
    expect(streamRes.rawText).toBe('{"items":[]}');
    expect(streamRes.finishReason).toBe("length");
  });
});
