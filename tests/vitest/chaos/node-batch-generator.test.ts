import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildNodeDocPath,
  generateNodeDocsInBatches,
  LLMClient,
  planTopologicalNodeBatches,
} from "../../../src/ai_harness/index.js";
import type { CodeMapNode, ParsedFile } from "../../../src/types/index.js";

describe("Per-Node Batched Documentation Generator (DOC_GRANULARITY=node)", () => {
  let tmpRepo: string;

  beforeEach(async () => {
    tmpRepo = await fs.mkdtemp(path.join(os.tmpdir(), "docgen-node-batch-"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpRepo, { recursive: true, force: true });
  });

  it("planTopologicalNodeBatches phân loại Core/Short, xếp thứ tự Tô-pô Bottom-Up (lá trước -> lõi sau) và phá chu trình an toàn", () => {
    const parsedFiles: ParsedFile[] = [
      {
        file_path: "src/security/hash.ts",
        language: "typescript",
        has_syntax_error: false,
        imports: [],
        functions: [
          {
            name: "hashPassword",
            kind: "function",
            start_line: 1,
            end_line: 8,
            params: ["raw"],
            is_exported: true,
            raw_calls: [],
            cyclomatic_complexity: 2,
          },
          {
            name: "getSaltLen",
            kind: "function",
            start_line: 10,
            end_line: 12,
            params: [],
            is_exported: true,
            raw_calls: [],
            cyclomatic_complexity: 1,
          },
        ],
      },
      {
        file_path: "src/auth/login.ts",
        language: "typescript",
        has_syntax_error: false,
        imports: [],
        functions: [
          {
            name: "login",
            kind: "function",
            start_line: 1,
            end_line: 14,
            params: ["user", "pass"],
            is_exported: true,
            raw_calls: ["hashPassword"],
            cyclomatic_complexity: 3,
          },
        ],
      },
    ];

    const codeMap: CodeMapNode[] = [
      {
        node_id: "fn_sec_hash",
        name: "hashPassword",
        file_path: "src/security/hash.ts",
        start_line: 1,
        end_line: 8,
        calls: [],
      },
      {
        node_id: "fn_sec_salt",
        name: "getSaltLen",
        file_path: "src/security/hash.ts",
        start_line: 10,
        end_line: 12,
        calls: [],
      },
      {
        node_id: "fn_auth_login",
        name: "login",
        file_path: "src/auth/login.ts",
        start_line: 1,
        end_line: 14,
        calls: ["fn_sec_hash"],
      },
    ];

    const batches = planTopologicalNodeBatches(codeMap, codeMap, parsedFiles, {
      coreBatchSize: 1,
      shortBatchSize: 5,
    });

    const hashIdx = batches.findIndex((b) => b.nodes.some((n) => n.node_id === "fn_sec_hash"));
    const loginIdx = batches.findIndex((b) => b.nodes.some((n) => n.node_id === "fn_auth_login"));
    const saltBatch = batches.find((b) => b.nodes.some((n) => n.node_id === "fn_sec_salt"));

    expect(hashIdx).toBeGreaterThanOrEqual(0);
    expect(loginIdx).toBeGreaterThan(hashIdx);
    expect(saltBatch?.tier).toBe("short");
    expect(buildNodeDocPath(codeMap[0]!)).toBe("functions/src/security/hash.ts/hashPassword.md");

    // Kiểm tra chu trình gọi vòng (A <-> B) và giới hạn maxNodeBatches không treo vòng lặp
    const cyclicMap: CodeMapNode[] = [
      { ...codeMap[0]!, calls: ["fn_auth_login"] },
      { ...codeMap[2]!, calls: ["fn_sec_hash"] },
    ];
    const cyclicBatches = planTopologicalNodeBatches(cyclicMap, cyclicMap, parsedFiles, {
      coreBatchSize: 1,
      maxNodeBatches: 1,
    });
    expect(cyclicBatches).toHaveLength(1);
  });

  it("Graph-Lookup bơm summary từ lô lá sang lô lõi, kiểm định từng hàm và Partial Retry đúng node_id bị thiếu/lỗi Mermaid", async () => {
    await fs.mkdir(path.join(tmpRepo, "src", "security"), { recursive: true });
    await fs.mkdir(path.join(tmpRepo, "src", "auth"), { recursive: true });

    await fs.writeFile(
      path.join(tmpRepo, "src", "security", "hash.ts"),
      [
        "export function hashPassword(raw: string): string {",
        "  if (!raw) throw new Error('empty');",
        "  return `hashed_${raw}`;",
        "}",
      ].join("\n"),
      "utf-8"
    );

    await fs.writeFile(
      path.join(tmpRepo, "src", "auth", "service.ts"),
      [
        "import { hashPassword } from '../security/hash.js';",
        "export function verifyLogin(user: string, pass: string): boolean {",
        "  if (!user || !pass) return false;",
        "  return hashPassword(pass).startsWith('hashed_');",
        "}",
        "export function logout(sessionId: string): boolean {",
        "  if (!sessionId) return false;",
        "  return true;",
        "}",
      ].join("\n"),
      "utf-8"
    );

    const parsedFiles: ParsedFile[] = [
      {
        file_path: "src/security/hash.ts",
        language: "typescript",
        has_syntax_error: false,
        imports: [],
        functions: [
          {
            name: "hashPassword",
            kind: "function",
            start_line: 1,
            end_line: 4,
            params: ["raw"],
            is_exported: true,
            raw_calls: [],
            cyclomatic_complexity: 2,
          },
        ],
      },
      {
        file_path: "src/auth/service.ts",
        language: "typescript",
        has_syntax_error: false,
        imports: [],
        functions: [
          {
            name: "verifyLogin",
            kind: "function",
            start_line: 2,
            end_line: 5,
            params: ["user", "pass"],
            is_exported: true,
            raw_calls: ["hashPassword"],
            cyclomatic_complexity: 3,
          },
          {
            name: "logout",
            kind: "function",
            start_line: 6,
            end_line: 9,
            params: ["sessionId"],
            is_exported: true,
            raw_calls: [],
            cyclomatic_complexity: 2,
          },
        ],
      },
    ];

    const codeMap: CodeMapNode[] = [
      {
        node_id: "fn_sec_hash",
        name: "hashPassword",
        file_path: "src/security/hash.ts",
        start_line: 1,
        end_line: 4,
        calls: [],
      },
      {
        node_id: "fn_auth_verify",
        name: "verifyLogin",
        file_path: "src/auth/service.ts",
        start_line: 2,
        end_line: 5,
        calls: ["fn_sec_hash"],
      },
      {
        node_id: "fn_auth_logout",
        name: "logout",
        file_path: "src/auth/service.ts",
        start_line: 6,
        end_line: 9,
        calls: [],
      },
    ];

    const capturedPrompts: string[] = [];
    let authCalls = 0;
    const llm = new LLMClient({ provider: "mock" });
    vi.spyOn(llm, "generate").mockImplementation(async (req) => {
      capturedPrompts.push(req.userPrompt);

      // Lô 1: hashPassword (chạy trước nhờ Topological Sort)
      if (req.userPrompt.includes("fn_sec_hash") && !req.userPrompt.includes("fn_auth_verify")) {
        return {
          rawText: JSON.stringify({
            items: [
              {
                node_id: "fn_sec_hash",
                title: "hashPassword — Băm mật khẩu",
                summary: "Băm chuỗi mật khẩu thô và ném lỗi nếu rỗng.",
                specs: [{ key: "Mục đích", value: "Băm mật khẩu bằng `hashPassword`." }],
                markdown: "## `hashPassword`\n\nKiểm tra chuỗi đầu vào và trả về bản băm.",
                mermaid_diagram: null,
              },
            ],
          }),
          usage: { promptTokens: 80, completionTokens: 60, totalTokens: 140 },
          latencyMs: 5,
          provider: "mock",
          model: "mock",
          toolCallsCount: 0,
          toolCallsLog: [],
        };
      }

      // Lô 2 (auth): lượt 1 cố tình trả verifyLogin bị lỗi Mermaid VÀ bỏ sót logout -> ép Partial Retry
      authCalls += 1;
      if (authCalls === 1) {
        return {
          rawText: JSON.stringify({
            items: [
              {
                node_id: "fn_auth_verify",
                title: "verifyLogin",
                summary: "Kiểm tra đăng nhập người dùng.",
                specs: [{ key: "Mục đích", value: "Xác thực bằng `verifyLogin` và `hashPassword`." }],
                markdown: "## `verifyLogin`\n\nGọi `hashPassword` để kiểm tra mật khẩu.",
                mermaid_diagram: "flowchart TD\n  A[Broken (unquoted)] -> B",
              },
            ],
          }),
          usage: { promptTokens: 120, completionTokens: 90, totalTokens: 210 },
          latencyMs: 5,
          provider: "mock",
          model: "mock",
          toolCallsCount: 0,
          toolCallsLog: [],
        };
      }

      // Lượt Partial Retry: sửa sạch Mermaid cho verifyLogin và bổ sung đủ logout
      return {
        rawText: JSON.stringify({
          items: [
            {
              node_id: "fn_auth_verify",
              title: "verifyLogin — Xác thực đăng nhập",
              summary: "Kiểm tra user/pass và đối chiếu kết quả từ hashPassword.",
              specs: [{ key: "Mục đích", value: "Xác thực bằng `verifyLogin` và `hashPassword`." }],
              markdown: "## `verifyLogin`\n\nGọi `hashPassword` để xác thực.",
              mermaid_diagram: 'flowchart TD\n  A["verifyLogin"] --> B["hashPassword"]',
            },
            {
              node_id: "fn_auth_logout",
              title: "logout — Đăng xuất phiên",
              summary: "Kiểm tra sessionId hợp lệ và đóng phiên.",
              specs: [{ key: "Mục đích", value: "Hủy phiên bằng `logout`." }],
              markdown: "## `logout`\n\nTrả về false nếu thiếu sessionId.",
              mermaid_diagram: null,
            },
          ],
        }),
        usage: { promptTokens: 100, completionTokens: 110, totalTokens: 210 },
        latencyMs: 5,
        provider: "mock",
        model: "mock",
        toolCallsCount: 0,
        toolCallsLog: [],
      };
    });

    const result = await generateNodeDocsInBatches({
      llm,
      codeMap,
      fullRepoCodeMap: codeMap,
      parsedFiles,
      repoDir: tmpRepo,
      coreBatchSize: 2,
      maxRetries: 2,
    });

    // 1. Phải xuất đủ 3 DocItem ánh xạ 1-1 theo từng node_id
    expect(result.documents).toHaveLength(3);
    for (const doc of result.documents) {
      expect(doc.source_node_ids).toHaveLength(1);
      expect(doc.path.startsWith("functions/")).toBe(true);
    }

    // 2. Xác minh Graph-Lookup đã bơm summary của hashPassword vào prompt của lô auth
    const authPrompt = capturedPrompts.find((p) => p.includes("fn_auth_verify")) ?? "";
    expect(authPrompt).toContain("Băm chuỗi mật khẩu thô và ném lỗi nếu rỗng.");

    // 3. Partial Retry đã phục hồi cả verifyLogin (sửa Mermaid) lẫn logout (bổ sung thiếu)
    expect(authCalls).toBe(2);
    const verifyDoc = result.documents.find((d) => d.source_node_ids[0] === "fn_auth_verify");
    expect(verifyDoc?.mermaid_diagram).toContain("hashPassword");
    expect(result.featureRollupDocs.length).toBeGreaterThanOrEqual(1);
  });

  it("Fallback an toàn tạo đủ 100% node_id ngay cả khi LLM trả JSON rác hoặc bỏ sót hoàn toàn", async () => {
    const codeMap: CodeMapNode[] = [
      {
        node_id: "fn_only",
        name: "runTask",
        file_path: "src/task.ts",
        start_line: 1,
        end_line: 3,
        calls: [],
      },
    ];
    const parsedFiles: ParsedFile[] = [
      {
        file_path: "src/task.ts",
        language: "typescript",
        has_syntax_error: false,
        imports: [],
        functions: [
          {
            name: "runTask",
            kind: "function",
            start_line: 1,
            end_line: 3,
            params: [],
            is_exported: true,
            raw_calls: [],
            cyclomatic_complexity: 1,
          },
        ],
      },
    ];

    const llm = new LLMClient({ provider: "mock" });
    vi.spyOn(llm, "generate").mockResolvedValue({
      rawText: "NOT_VALID_JSON",
      usage: { promptTokens: 20, completionTokens: 5, totalTokens: 25 },
      latencyMs: 2,
      provider: "mock",
      model: "mock",
      toolCallsCount: 0,
      toolCallsLog: [],
    });

    const res = await generateNodeDocsInBatches({
      llm,
      codeMap,
      fullRepoCodeMap: codeMap,
      parsedFiles,
      repoDir: tmpRepo,
      maxRetries: 1,
    });

    expect(res.documents).toHaveLength(1);
    expect(res.documents[0]?.source_node_ids).toEqual(["fn_only"]);
    expect(res.documents[0]?.mermaid_diagram).toBeNull();
  });
});
