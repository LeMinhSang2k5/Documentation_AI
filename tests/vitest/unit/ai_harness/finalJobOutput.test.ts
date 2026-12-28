import { describe, expect, it, vi } from "vitest";
import { generateDocumentWithSelfCheck, LLMClient } from "../../../../src/ai_harness/index.js";
import { validateFinalJobOutput } from "../../../../src/ai_harness/schema.js";
import type { CodeMapNode } from "../../../../src/types/index.js";

describe("LocalJobResultSchema: toàn vẹn dữ liệu bàn giao", () => {
  const node: CodeMapNode = {
    node_id: "fn_price", name: "price", file_path: "price.ts",
    start_line: 1, end_line: 1, calls: ["fn_external"],
  };
  const doc = {
    doc_id: "price", path: "price.md", title: "Price", markdown: "Price",
    mermaid_diagram: null, source_node_ids: [node.node_id],
  };
  const result = {
    job_id: "job", status: "done", commit_sha: "abcdef12",
    code_map: [node], documents: [doc],
  };

  it("cho phép calls ra ngoài phạm vi changed_files", () => {
    expect(() => validateFinalJobOutput(result)).not.toThrow();
  });

  it("chặn payload gắn source_node_ids giả với mã đường dẫn cụ thể documents.0.source_node_ids.0", () => {
    expect(() =>
      validateFinalJobOutput({
        ...result,
        documents: [{ ...doc, source_node_ids: ["fn_khong_ton_tai"] }],
      })
    ).toThrow("INVALID_JOB_OUTPUT: documents.0.source_node_ids.0");
  });

  it("hạ mermaid_diagram về null an toàn khi module chỉ lỗi cú pháp Mermaid sau cả 4 lượt nhưng văn bản hợp lệ", async () => {
    const llm = new LLMClient({ provider: "mock" });
    vi.spyOn(llm, "generate").mockResolvedValue({
      rawText: JSON.stringify({
        title: "Pricing Module",
        markdown: "Hàm `price` trả về đơn giá mặc định.",
        mermaid_diagram: "not a valid mermaid syntax >>>",
        source_node_ids: [node.node_id],
      }),
      provider: "mock",
      model: "mock-v1",
      latencyMs: 1,
      usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
    });

    const genRes = await generateDocumentWithSelfCheck({
      llm,
      docId: "price",
      docPath: "price.md",
      targetFilePath: "price.ts",
      sourceContent: "export function price() { return 100; }",
      codeMap: [node],
      maxRetries: 3,
    });

    expect(genRes.attemptsUsed).toBe(4);
    expect(genRes.finalVerification.passed).toBe(false);
    expect(genRes.finalVerification.mermaidCheck.valid).toBe(false);
    expect(genRes.finalVerification.invalidSourceNodeIds).toEqual([]);
    expect(genRes.finalVerification.hallucinatedSymbols).toEqual([]);
    expect(genRes.document.mermaid_diagram).toBeNull();
    expect(genRes.document.markdown).toContain("price");
    expect(genRes.document.source_node_ids).toEqual([node.node_id]);

    expect(() =>
      validateFinalJobOutput({
        ...result,
        documents: [genRes.document],
      })
    ).not.toThrow();
  });

  it.each([
    { documents: [{ ...doc, source_node_ids: ["missing"] }] },
    { documents: [doc, { ...doc, path: "other.md" }] },
    { documents: [doc, { ...doc, doc_id: "other" }] },
    { documents: [{ ...doc, markdown: "" }] },
    { code_map: [node, node] },
  ])("từ chối kết quả không hợp lệ %#", patch => {
    expect(() => validateFinalJobOutput({ ...result, ...patch })).toThrow("INVALID_JOB_OUTPUT");
  });
});
