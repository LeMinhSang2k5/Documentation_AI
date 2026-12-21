import { describe, expect, it } from "vitest";
import { validateFinalJobOutput } from "../../../../src/ai_harness/schema.js";

describe("LocalJobResultSchema: toàn vẹn dữ liệu bàn giao", () => {
  const node = {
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
