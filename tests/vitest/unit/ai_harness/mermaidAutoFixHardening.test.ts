import { afterEach, describe, expect, it, vi } from "vitest";
import { LLMClient } from "../../../../src/ai_harness/llmClient.js";
import { generateNodeDocsInBatches } from "../../../../src/ai_harness/nodeBatchGenerator.js";
import { generateDocumentWithSelfCheck } from "../../../../src/ai_harness/verifier.js";
import { renderExperiment } from "../../../../src/modules/cli/render/sections.js";
import { autoFixMermaidSyntax as fix, kiem_tra_cu_phap_so_do_chuan as parse } from "../../../../src/ai_harness/tools/checkMermaid.js";

const flow = (body: string) => "flowchart TD\n" + body;

describe("Auto-Fix Mermaid", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it.each([
    ["A([load(x)])", 'A(["load(x)"])'],
    ["DB[(save(a,b))]", 'DB[("save(a,b)")]'],
    ["F[[fetch<T[]>(v)]]", 'F[["fetch<T[]>(v)"]]'],
    ["S{{test(x) & y}}", 'S{{"test(x) & y"}}'],
    ["1([load(x)]) --> 2[[store(y)]]", '1(["load(x)"]) --> 2[["store(y)"]]'],
    ["1[load(x)] --> 2{check(y)}", '1["load(x)"] --> 2{"check(y)"}'],
    ["A[fetch<T[]>(v)]", 'A["fetch<T[]>(v)"]'],
    ['B["Tính thứ"]C["Trả kết quả"]', 'B["Tính thứ"]\n  C["Trả kết quả"]'],
    ['A --> B["ready"]C -- yes --> D', 'A --> B["ready"]\n  C -- yes --> D'],
    ["A --> B[ready]C --- D", "A --> B[ready]\n  C --- D"],
    ["A --> B[ready]C == yes ==> D", "A --> B[ready]\n  C == yes ==> D"],
    ["A --> B[ready]C -. yes .-> D", "A --> B[ready]\n  C -. yes .-> D"],
    ['A[First] --> B[Save]2[Done] --> C', 'A[First] --> B[Save]\n  2[Done] --> C'],
    ["subgraph API (v1)\nA --> B\nend", 'subgraph sub_1 ["API (v1)"]\nA --> B\nend'],
    ["subgraph API:v1\nA --> B\nend\nAPI:v1 --> C", 'subgraph API:v1 ["API:v1"]\nA --> B\nend\nAPI:v1 --> C'],
    ["subgraph api [API: v1]\nA --> B\nend\napi --> C", 'subgraph api ["API: v1"]\nA --> B\nend\napi --> C'],
    ["end([finish(x)]) --> B", 'endNode(["finish(x)"]) --> B'],
    ["end-->B", "endNode-->B"],
    ["endNode --> X\nX --> end", "endNode --> X\nX --> endNode_1"],
    ["A -- end of file --- end --- B", "A -- end of file --- endNode --- B"],
  ])("sửa tại máy và qua parser thật: %s", async (body, expected) => {
    const fixed = fix(flow(body));
    expect(fixed).toBe(flow(expected));
    expect(fix(fixed)).toBe(fixed);
    expect((await parse(fixed)).valid).toBe(true);
  });

  it.each([
    'A[["Read T[] and ]B[ here"]] --> B',
    'A["inside ]C -- yes --> D"] --> B',
    "subgraph API\nA --> B\nend;",
    "A -- end of file --> B",
    "A -- end of file --- B",
    "A -- end --o B -- end --x C",
    "A == end of file === B",
    "A -. end of file .- B",
    "A --end of file--- B",
    "A ==read end of file==> B",
    "A -.end of file.- B",
    "A[ok]o--oB",
    "A -->|end| B",
  ])("giữ nguyên cú pháp hợp lệ: %s", async body => {
    const fixed = fix(flow(body));
    expect(fixed).toBe(flow(body));
    expect((await parse(fixed)).valid).toBe(true);
  });

  it("không đoán hướng cạnh và không can thiệp sơ đồ khác", async () => {
    expect((await parse(fix(flow("A([run(x)]) -> B")))).valid).toBe(false);
    expect(fix(flow("A[ok]C -> D"))).toBe(flow("A[ok]C -> D"));
    expect(fix("sequenceDiagram\nA->>B: end")).toBe("sequenceDiagram\nA->>B: end");
    expect(fix("")).toBe("");
  });

  it.each(["node", "module"])("%s đo sơ đồ gốc, tự sửa ngay mà không gọi lại LLM", async (mode) => {
    const llm = new LLMClient({ provider: "mock" });
    const file = "src/ai_harness/verifier.ts";
    const codeMap = [{ node_id: "fn_load", name: "load", file_path: file, start_line: 1, end_line: 5, calls: ["fn_a", "fn_b"] }];
    const doc = { title: "Load", markdown: "Đọc dữ liệu", specs: [{ key: "Mục đích", value: "Đọc" }],
      mermaid_diagram: flow("A[load(x)] -- end of file --- B") };
    const generate = vi.spyOn(llm, "generate").mockResolvedValue({
      rawText: JSON.stringify(mode === "node"
        ? { items: [{ ...doc, node_id: "fn_load", summary: "Đọc dữ liệu." }] }
        : { ...doc, source_node_ids: ["fn_load"] }),
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, latencyMs: 0,
      provider: "mock", model: "mock", toolCallsCount: 0, toolCallsLog: [],
    });
    const params = { llm, codeMap, enableTools: false, maxRetries: 1 };
    if (mode === "node") {
      const result = await generateNodeDocsInBatches({ ...params, fullRepoCodeMap: codeMap, parsedFiles: [], repoDir: process.cwd() });
      expect(result.checks[0]).toMatchObject({ validBeforeRetry: false, validAfterRetry: true });
      expect(result.fallbackDocsCount).toBe(0);
      expect(result.documents[0]?.mermaid_diagram).toBe(flow('A["load(x)"] -- end of file --- B'));
    } else {
      const result = await generateDocumentWithSelfCheck({ ...params, docId: "doc_load", docPath: "load.md", targetFilePath: file });
      expect(result.initialMermaidValid).toBe(false);
      expect(result.finalVerification.passed).toBe(true);
      expect(result.document.mermaid_diagram).toBe(flow('A["load(x)"] -- end of file --- B'));
    }
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("preview hiển thị KPI và phân biệt số 0 với số liệu chưa ghi", () => {
    const html = renderExperiment({ doc_granularity: "node", mermaid_valid_before_percent: 81,
      mermaid_valid_percent: 99, hallucination_rate_percent: 2, fallback_docs_count: 3,
      dropped_mermaid_count: 4, reused_docs_count: 0 });
    for (const value of ["Node", "81%", "99%", "2%", "Tài liệu dự phòng", "Sơ đồ bị loại", "Tài liệu tái sử dụng", ">0<"]) {
      expect(html).toContain(value);
    }
    expect(renderExperiment({})).not.toContain("Tài liệu tái sử dụng");
  });
});
