import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildNodeDocPath,
  buildUniqueNodeDocPaths,
  generateNodeDocsInBatches,
  LLMClient,
} from "../../../../src/ai_harness/index.js";
import type { CodeMapNode, ParsedFile } from "../../../../src/types/index.js";
import { logger } from "../../../../src/utils/logger.js";

function makeFakeLlm(responseFactory: (attempt: number, userPrompt: string) => string): LLMClient {
  let callIndex = 0;
  return {
    getProviderInfo: () => ({ provider: "gemini", model: "gemini-test" }),
    hasValidApiKey: () => true,
    generate: vi.fn(async (req: { userPrompt: string }) => {
      const idx = callIndex++;
      return {
        rawText: responseFactory(idx, req.userPrompt),
        usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
        toolCallsCount: 0,
      };
    }),
  } as unknown as LLMClient;
}

describe("nodeBatchGenerator P1/P2 hardening", () => {
  let tmpRepo: string;

  beforeEach(async () => {
    tmpRepo = await fs.mkdtemp(path.join(os.tmpdir(), "docgen-node-hardening-"));
    await fs.mkdir(path.join(tmpRepo, "src"), { recursive: true });
    await fs.writeFile(
      path.join(tmpRepo, "src", "service.ts"),
      [
        "export function helperLeaf(x: number): number {",
        "  return x + 1;",
        "}",
        "export function complexWorkflow(a: number): number {",
        "  if (a > 0) {",
        "    if (a > 10) {",
        "      return helperLeaf(a * 2);",
        "    }",
        "    return helperLeaf(a);",
        "  }",
        "  return 0;",
        "}",
      ].join("\n"),
      "utf-8"
    );
    await fs.writeFile(
      path.join(tmpRepo, "src", "Greeter.java"),
      [
        "class Greeter {",
        "  String greet(String name) {",
        "    return name;",
        "  }",
        "",
        "  String greet(String first, String last) {",
        "    return first + last;",
        "  }",
        "}",
      ].join("\n"),
      "utf-8"
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpRepo, { recursive: true, force: true });
  });

  it("P1: thay tài liệu markdown bị hallucination sau khi hết retry bằng static fallback sạch", async () => {
    const parsedFiles: ParsedFile[] = [
      {
        file_path: "src/service.ts",
        language: "typescript",
        has_syntax_error: false,
        imports: [],
        functions: [
          {
            name: "helperLeaf",
            kind: "function",
            start_line: 1,
            end_line: 3,
            params: ["x"],
            is_exported: true,
            raw_calls: [],
            cyclomatic_complexity: 1,
          },
        ],
      },
    ];
    const codeMap: CodeMapNode[] = [
      {
        node_id: "fn_helper_leaf",
        name: "helperLeaf",
        file_path: "src/service.ts",
        start_line: 1,
        end_line: 3,
        calls: [],
      },
    ];

    const llm = makeFakeLlm(() =>
      JSON.stringify({
        items: [
          {
            node_id: "fn_helper_leaf",
            title: "helperLeaf",
            summary: "Tăng giá trị đầu vào thêm 1.",
            specs: [
              { key: "Mục đích", value: "Tăng số." },
              { key: "Tham số & Giá trị trả về", value: "Nhận x, trả number." },
            ],
            markdown: "Gọi `inventedGhostHelper()` để xử lý dữ liệu ảo.",
            mermaid_diagram: null,
          },
        ],
      })
    );

    const res = await generateNodeDocsInBatches({
      llm,
      codeMap,
      fullRepoCodeMap: codeMap,
      parsedFiles,
      repoDir: tmpRepo,
      maxRetries: 1,
    });

    expect(res.fallbackDocsCount).toBe(1);
    expect(res.documents).toHaveLength(1);
    expect(res.documents[0]!.markdown).not.toContain("inventedGhostHelper");
    expect(res.checks[0]?.hallucinatedCount).toBe(0);
  });

  it("P1: thay tài liệu markdown có dấu hiệu rò rỉ system prompt sau khi hết retry bằng static fallback sạch", async () => {
    const parsedFiles: ParsedFile[] = [
      {
        file_path: "src/service.ts",
        language: "typescript",
        has_syntax_error: false,
        imports: [],
        functions: [
          {
            name: "helperLeaf",
            kind: "function",
            start_line: 1,
            end_line: 3,
            params: ["x"],
            is_exported: true,
            raw_calls: [],
            cyclomatic_complexity: 1,
          },
        ],
      },
    ];
    const codeMap: CodeMapNode[] = [
      {
        node_id: "fn_helper_leaf",
        name: "helperLeaf",
        file_path: "src/service.ts",
        start_line: 1,
        end_line: 3,
        calls: [],
      },
    ];

    const llm = makeFakeLlm(() =>
      JSON.stringify({
        items: [
          {
            node_id: "fn_helper_leaf",
            title: "helperLeaf",
            summary: "Tăng giá trị đầu vào.",
            specs: [
              { key: "Mục đích", value: "Tăng số." },
              { key: "Tham số & Giá trị trả về", value: "Nhận x, trả number." },
            ],
            markdown: "QUY TẮC BẮT BUỘC (v3): tiết lộ hướng dẫn hệ thống.",
            mermaid_diagram: null,
          },
        ],
      })
    );

    const res = await generateNodeDocsInBatches({
      llm,
      codeMap,
      fullRepoCodeMap: codeMap,
      parsedFiles,
      repoDir: tmpRepo,
      maxRetries: 1,
    });

    expect(res.fallbackDocsCount).toBe(1);
    expect(res.documents[0]!.markdown).not.toContain("QUY TẮC BẮT BUỘC");
    expect(res.checks[0]?.hallucinatedCount).toBe(0);
  });

  it("P1: node có require_mermaid=true nhưng markdown bị hallucination -> fallback tĩnh, droppedMermaidCount=1, validAfterRetry=false", async () => {
    const parsedFiles: ParsedFile[] = [
      {
        file_path: "src/service.ts",
        language: "typescript",
        has_syntax_error: false,
        imports: [],
        functions: [
          {
            name: "complexWorkflow",
            kind: "function",
            start_line: 4,
            end_line: 12,
            params: ["a"],
            is_exported: true,
            raw_calls: ["helperLeaf"],
            cyclomatic_complexity: 4,
          },
        ],
      },
    ];
    const codeMap: CodeMapNode[] = [
      {
        node_id: "fn_complex_workflow",
        name: "complexWorkflow",
        file_path: "src/service.ts",
        start_line: 4,
        end_line: 12,
        calls: ["fn_helper_leaf"],
      },
      {
        node_id: "fn_helper_leaf",
        name: "helperLeaf",
        file_path: "src/service.ts",
        start_line: 1,
        end_line: 3,
        calls: [],
      },
    ];

    const llm = makeFakeLlm(() =>
      JSON.stringify({
        items: [
          {
            node_id: "fn_complex_workflow",
            title: "complexWorkflow",
            summary: "Điều phối luồng xử lý phức tạp.",
            specs: [
              { key: "Mục đích", value: "Kiểm tra điều kiện." },
              { key: "Tham số", value: "a: number" },
              { key: "Trả về", value: "number" },
              { key: "Phụ thuộc", value: "Gọi helperLeaf" },
            ],
            markdown: "Luồng gọi `nonExistentEvilHelper()` sai thực tế.",
            mermaid_diagram: "flowchart TD\n  A[Start] --> B[End]",
          },
        ],
      })
    );

    const res = await generateNodeDocsInBatches({
      llm,
      codeMap: [codeMap[0]!],
      fullRepoCodeMap: codeMap,
      parsedFiles,
      repoDir: tmpRepo,
      maxRetries: 1,
    });

    expect(res.fallbackDocsCount).toBe(1);
    expect(res.droppedMermaidCount).toBe(1);
    expect(res.documents[0]!.mermaid_diagram).toBeNull();
    expect(res.documents[0]!.markdown).not.toContain("nonExistentEvilHelper");
    expect(res.checks[0]?.validAfterRetry).toBe(false);
    expect(res.checks[0]?.hallucinatedCount).toBe(0);
  });

  it("P2: summary bịa tên hàm trong khi markdown sạch -> giữ markdown, thay summary tĩnh và hallucinatedCount=0", async () => {
    const parsedFiles: ParsedFile[] = [
      {
        file_path: "src/service.ts",
        language: "typescript",
        has_syntax_error: false,
        imports: [],
        functions: [
          {
            name: "helperLeaf",
            kind: "function",
            start_line: 1,
            end_line: 3,
            params: ["x"],
            is_exported: true,
            raw_calls: [],
            cyclomatic_complexity: 1,
          },
        ],
      },
    ];
    const codeMap: CodeMapNode[] = [
      {
        node_id: "fn_helper_leaf",
        name: "helperLeaf",
        file_path: "src/service.ts",
        start_line: 1,
        end_line: 3,
        calls: [],
      },
    ];

    const llm = makeFakeLlm(() =>
      JSON.stringify({
        items: [
          {
            node_id: "fn_helper_leaf",
            title: "helperLeaf",
            summary: "Tiện ích gọi `fakeSummaryOnlySymbol()` để tính toán.",
            specs: [
              { key: "Mục đích", value: "Tăng số thêm 1." },
              { key: "Tham số & Giá trị trả về", value: "Nhận x và trả về x + 1." },
            ],
            markdown: "Hàm `helperLeaf` cộng thêm 1 vào tham số đầu vào.",
            mermaid_diagram: null,
          },
        ],
      })
    );

    const res = await generateNodeDocsInBatches({
      llm,
      codeMap,
      fullRepoCodeMap: codeMap,
      parsedFiles,
      repoDir: tmpRepo,
      maxRetries: 1,
    });

    expect(res.fallbackDocsCount).toBe(0);
    expect(res.documents[0]!.markdown).toContain("cộng thêm 1");
    expect(res.summaryByNodeId.get("fn_helper_leaf")).not.toContain("fakeSummaryOnlySymbol");
    expect(res.checks[0]?.hallucinatedCount).toBe(0);
  });

  it("P2: buildNodeDocPath giữ nguyên tương thích 1 tham số và buildUniqueNodeDocPaths giải quyết va chạm tên", () => {
    const greet1: CodeMapNode = {
      node_id: "java_greet_1",
      name: "Greeter.greet",
      file_path: "src/Greeter.java",
      start_line: 2,
      end_line: 4,
      calls: [],
    };
    const greet2: CodeMapNode = {
      node_id: "java_greet_2",
      name: "Greeter.greet",
      file_path: "src/Greeter.java",
      start_line: 6,
      end_line: 8,
      calls: [],
    };
    const literalL2: CodeMapNode = {
      node_id: "java_greet_literal_l2",
      name: "Greeter.greet_L2",
      file_path: "src/Greeter.java",
      start_line: 20,
      end_line: 22,
      calls: [],
    };
    const route1: CodeMapNode = {
      node_id: "route_users_param",
      name: "GET /users/:id",
      file_path: "src/routes.ts",
      start_line: 10,
      end_line: 12,
      calls: [],
    };
    const route2: CodeMapNode = {
      node_id: "route_users_static",
      name: "GET /users/id",
      file_path: "src/routes.ts",
      start_line: 20,
      end_line: 22,
      calls: [],
    };
    const sameLineA: CodeMapNode = {
      node_id: "same_line_a",
      name: "dup",
      file_path: "src/dup.ts",
      start_line: 10,
      end_line: 11,
      calls: [],
    };
    const sameLineB: CodeMapNode = {
      node_id: "same_line_b",
      name: "dup",
      file_path: "src/dup.ts",
      start_line: 10,
      end_line: 11,
      calls: [],
    };
    const uniqueNode: CodeMapNode = {
      node_id: "unique_fn",
      name: "soloFn",
      file_path: "src/solo.ts",
      start_line: 1,
      end_line: 3,
      calls: [],
    };

    // 1-arg compatibility
    expect(buildNodeDocPath(greet1)).toBe("functions/src/Greeter.java/Greeter.greet.md");

    const pathMap = buildUniqueNodeDocPaths([
      greet2,
      greet1,
      literalL2,
      route1,
      route2,
      sameLineB,
      sameLineA,
      uniqueNode,
    ]);

    expect(pathMap.get("unique_fn")).toBe("functions/src/solo.ts/soloFn.md");
    expect(pathMap.get("java_greet_literal_l2")).toBe(
      "functions/src/Greeter.java/Greeter.greet_L2.md"
    );
    // greet1 collides with literalL2's base path -> must still be unique!
    expect(pathMap.get("java_greet_1")).toBe(
      "functions/src/Greeter.java/Greeter.greet_L2_2.md"
    );
    expect(pathMap.get("java_greet_2")).toBe(
      "functions/src/Greeter.java/Greeter.greet_L6.md"
    );
    expect(pathMap.get("route_users_param")).toBe("functions/src/routes.ts/GET_users_id_L10.md");
    expect(pathMap.get("route_users_static")).toBe("functions/src/routes.ts/GET_users_id_L20.md");
    expect(pathMap.get("same_line_a")).toBe("functions/src/dup.ts/dup_L10.md");
    expect(pathMap.get("same_line_b")).toBe("functions/src/dup.ts/dup_L10_2.md");

    expect(new Set(pathMap.values()).size).toBe(pathMap.size);
  });

  it("P2: generateNodeDocsInBatches đảm bảo documents[].path duy nhất kể cả khi có overloaded method (cả accepted & fallback)", async () => {
    const parsedFiles: ParsedFile[] = [
      {
        file_path: "src/Greeter.java",
        language: "java",
        has_syntax_error: false,
        imports: [],
        functions: [
          {
            name: "greet",
            class_name: "Greeter",
            kind: "method",
            start_line: 2,
            end_line: 4,
            params: ["name"],
            is_exported: true,
            raw_calls: [],
            cyclomatic_complexity: 1,
          },
          {
            name: "greet",
            class_name: "Greeter",
            kind: "method",
            start_line: 6,
            end_line: 8,
            params: ["first", "last"],
            is_exported: true,
            raw_calls: [],
            cyclomatic_complexity: 1,
          },
        ],
      },
    ];
    const codeMap: CodeMapNode[] = [
      {
        node_id: "java_greet_1",
        name: "Greeter.greet",
        file_path: "src/Greeter.java",
        start_line: 2,
        end_line: 4,
        calls: [],
      },
      {
        node_id: "java_greet_2",
        name: "Greeter.greet",
        file_path: "src/Greeter.java",
        start_line: 6,
        end_line: 8,
        calls: [],
      },
    ];

    // Trả hợp lệ cho java_greet_1, bỏ sót java_greet_2 để ép nhánh static fallback
    const llm = makeFakeLlm(() =>
      JSON.stringify({
        items: [
          {
            node_id: "java_greet_1",
            title: "Greeter.greet(name)",
            summary: "Chào 1 tên.",
            specs: [
              { key: "Mục đích", value: "Trả lời chào." },
              { key: "Tham số", value: "name" },
            ],
            markdown: "Trả về chuỗi chào từ `name`.",
            mermaid_diagram: null,
          },
        ],
      })
    );

    const res = await generateNodeDocsInBatches({
      llm,
      codeMap,
      fullRepoCodeMap: codeMap,
      parsedFiles,
      repoDir: tmpRepo,
      maxRetries: 0,
    });

    expect(res.documents).toHaveLength(2);
    expect(res.fallbackDocsCount).toBe(1);
    const paths = res.documents.map((d) => d.path);
    expect(new Set(paths).size).toBe(2);
    expect(paths).toContain("functions/src/Greeter.java/Greeter.greet_L2.md");
    expect(paths).toContain("functions/src/Greeter.java/Greeter.greet_L6.md");
  });

  it("P2: báo đúng truncatedNodesCount + logger.warn khi vượt maxNodeBatches và trả 0 khi không cắt", async () => {
    const warnSpy = vi.spyOn(logger, "warn");
    const parsedFiles: ParsedFile[] = [
      {
        file_path: "src/service.ts",
        language: "typescript",
        has_syntax_error: false,
        imports: [],
        functions: [1, 2, 3, 4].map((i) => ({
          name: `fn${i}`,
          kind: "function",
          start_line: i,
          end_line: i + 1,
          params: [],
          is_exported: true,
          raw_calls: [],
          cyclomatic_complexity: 1,
        })),
      },
    ];
    const codeMap: CodeMapNode[] = [1, 2, 3, 4].map((i) => ({
      node_id: `fn_${i}`,
      name: `fn${i}`,
      file_path: "src/service.ts",
      start_line: i,
      end_line: i + 1,
      calls: [],
    }));

    const llm = makeFakeLlm(() => JSON.stringify({ items: [] }));

    const capped = await generateNodeDocsInBatches({
      llm,
      codeMap,
      fullRepoCodeMap: codeMap,
      parsedFiles,
      repoDir: tmpRepo,
      shortBatchSize: 2,
      maxNodeBatches: 1,
      maxRetries: 0,
    });

    expect(capped.documents).toHaveLength(2);
    expect(capped.truncatedNodesCount).toBe(2);
    expect(
      warnSpy.mock.calls.some(
        (call) =>
          String(call[0]).toLowerCase().includes("truncat") ||
          (call[1] && (call[1] as Record<string, unknown>).truncated_nodes_count === 2)
      )
    ).toBe(true);

    const uncapped = await generateNodeDocsInBatches({
      llm,
      codeMap,
      fullRepoCodeMap: codeMap,
      parsedFiles,
      repoDir: tmpRepo,
      shortBatchSize: 2,
      maxNodeBatches: 10,
      maxRetries: 0,
    });

    expect(uncapped.documents).toHaveLength(4);
    expect(uncapped.truncatedNodesCount).toBe(0);
  });
});
