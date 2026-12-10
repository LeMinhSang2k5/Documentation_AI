import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildNodeDocPath,
  generateNodeDocsInBatches,
  LLMClient,
  MetricsTracker,
  planTopologicalNodeBatches,
  sanitizeMarkdownOutput,
} from "../../../src/ai_harness/index.js";
import { selectDiverseGeminiFallbackModels } from "../../../src/ai_harness/llmClient.js";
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

      // Lô 1 (lá: hashPassword & logout — chạy trước nhờ Topological Sort)
      if (!req.userPrompt.includes("fn_auth_verify")) {
        const items = [];
        if (req.userPrompt.includes("fn_sec_hash")) {
          items.push({
            node_id: "fn_sec_hash",
            title: "hashPassword — Băm mật khẩu",
            summary: "Băm chuỗi mật khẩu thô và ném lỗi nếu rỗng.",
            specs: [{ key: "Mục đích", value: "Băm mật khẩu bằng `hashPassword`." }],
            markdown: "## `hashPassword`\n\nKiểm tra chuỗi đầu vào và trả về bản băm.",
            mermaid_diagram: null,
          });
        }
        if (req.userPrompt.includes("fn_auth_logout") && req.userPrompt.includes("PARTIAL RETRY")) {
          items.push({
            node_id: "fn_auth_logout",
            title: "logout — Đăng xuất phiên",
            summary: "Kiểm tra sessionId hợp lệ và đóng phiên.",
            specs: [{ key: "Mục đích", value: "Hủy phiên bằng `logout`." }],
            markdown: "## `logout`\n\nTrả về false nếu thiếu sessionId.",
            mermaid_diagram: null,
          });
        }
        return {
          rawText: JSON.stringify({ items }),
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

  it("Fail-Fast ngay ở lần lỗi đầu tiên khi LLM trả 403 CONSUMER_SUSPENDED / 401 (không retry hay chạy tiếp lô sau)", async () => {
    const tmpRepo = await fs.mkdtemp(path.join(os.tmpdir(), "docgen-failfast-"));
    try {
      await fs.mkdir(path.join(tmpRepo, "src"), { recursive: true });
      await fs.writeFile(path.join(tmpRepo, "src", "a.ts"), "export function fnA() { return 1; }\n");
      await fs.writeFile(path.join(tmpRepo, "src", "b.ts"), "export function fnB() { return 2; }\n");

      const codeMap: CodeMapNode[] = [
        { node_id: "fn_a", name: "fnA", file_path: "src/a.ts", start_line: 1, end_line: 1, calls: [] },
        { node_id: "fn_b", name: "fnB", file_path: "src/b.ts", start_line: 1, end_line: 1, calls: [] },
      ];
      const parsedFiles: ParsedFile[] = [
        {
          file_path: "src/a.ts",
          language: "typescript",
          has_syntax_error: false,
          imports: [],
          functions: [
            {
              name: "fnA",
              kind: "function",
              start_line: 1,
              end_line: 1,
              params: [],
              is_exported: true,
              raw_calls: [],
              cyclomatic_complexity: 1,
            },
          ],
        },
        {
          file_path: "src/b.ts",
          language: "typescript",
          has_syntax_error: false,
          imports: [],
          functions: [
            {
              name: "fnB",
              kind: "function",
              start_line: 1,
              end_line: 1,
              params: [],
              is_exported: true,
              raw_calls: [],
              cyclomatic_complexity: 1,
            },
          ],
        },
      ];

      const llm = new LLMClient({ provider: "mock" });
      const generateSpy = vi
        .spyOn(llm, "generate")
        .mockRejectedValue(
          new Error(
            '{"error":{"code":403,"message":"Permission denied: Consumer \'projects/123\' has been suspended.","status":"PERMISSION_DENIED","details":[{"reason":"CONSUMER_SUSPENDED"}]}}'
          )
        );

      await expect(
        generateNodeDocsInBatches({
          llm,
          codeMap,
          fullRepoCodeMap: codeMap,
          parsedFiles,
          repoDir: tmpRepo,
          maxRetries: 2,
        })
      ).rejects.toThrow(/CONSUMER_SUSPENDED/);

      // Bắt buộc dừng ngay ở lần gọi đầu tiên (không retry 3 lần và không chạy tiếp lô 2)
      expect(generateSpy).toHaveBeenCalledTimes(1);
    } finally {
      await fs.rm(tmpRepo, { recursive: true, force: true });
    }
  });

  it("Khóa cứng require_mermaid theo AST: ép null cho hàm đơn giản và bắt buộc Partial Retry nếu hàm phức tạp thiếu sơ đồ", async () => {
    const tmpRepo = await fs.mkdtemp(path.join(os.tmpdir(), "docgen-det-mermaid-"));
    try {
      await fs.mkdir(path.join(tmpRepo, "src"), { recursive: true });
      await fs.writeFile(
        path.join(tmpRepo, "src", "panel.ts"),
        [
          "export function renderSimplePanel(title: string) {",
          "  const label = title || 'Default';",
          "  const cls = 'panel';",
          "  const ok = Boolean(label);",
          "  return `${cls}:${label}:${ok}`;",
          "}",
          "export function processOrder(a: number, b: number) {",
          "  if (a < 0) return -1;",
          "  if (b < 0) return -2;",
          "  if (a === b) return 0;",
          "  return a + b;",
          "}",
        ].join("\n"),
        "utf-8"
      );

      const codeMap: CodeMapNode[] = [
        {
          node_id: "fn_simple_panel",
          name: "renderSimplePanel",
          file_path: "src/panel.ts",
          start_line: 1,
          end_line: 6,
          calls: [],
        },
        {
          node_id: "fn_process_order",
          name: "processOrder",
          file_path: "src/panel.ts",
          start_line: 7,
          end_line: 12,
          calls: [],
        },
      ];

      const parsedFiles: ParsedFile[] = [
        {
          file_path: "src/panel.ts",
          language: "typescript",
          has_syntax_error: false,
          imports: [],
          functions: [
            {
              name: "renderSimplePanel",
              kind: "function",
              start_line: 1,
              end_line: 6,
              params: ["title"],
              is_exported: true,
              raw_calls: [],
              cyclomatic_complexity: 2, // Dưới ngưỡng require_mermaid
            },
            {
              name: "processOrder",
              kind: "function",
              start_line: 7,
              end_line: 12,
              params: ["a", "b"],
              is_exported: true,
              raw_calls: [],
              cyclomatic_complexity: 4, // Đạt ngưỡng require_mermaid = true
            },
          ],
        },
      ];

      let callCount = 0;
      const llm = new LLMClient({ provider: "mock" });
      vi.spyOn(llm, "generate").mockImplementation(async (req) => {
        callCount += 1;
        if (callCount === 1) {
          // Xác minh prompt gắn đúng cờ require_mermaid cho từng node
          expect(req.userPrompt).toContain('"require_mermaid": false');
          expect(req.userPrompt).toContain('"require_mermaid": true');

          // Lượt 1 cố tình vẽ thừa cho hàm đơn giản và bỏ trống sơ đồ cho hàm phức tạp
          return {
            rawText: JSON.stringify({
              items: [
                {
                  node_id: "fn_simple_panel",
                  title: "renderSimplePanel",
                  summary: "Tạo chuỗi panel.",
                  specs: [{ key: "Mục đích", value: "Render bằng `renderSimplePanel`." }],
                  markdown: "## `renderSimplePanel`\n\nTạo chuỗi panel đơn giản.",
                  mermaid_diagram: 'flowchart TD\n  A["Start"] --> B["End"]',
                },
                {
                  node_id: "fn_process_order",
                  title: "processOrder",
                  summary: "Xử lý đơn hàng theo nhánh điều kiện.",
                  specs: [{ key: "Mục đích", value: "Xử lý bằng `processOrder`." }],
                  markdown: "## `processOrder`\n\nKiểm tra a và b rồi cộng.",
                  mermaid_diagram: null,
                },
              ],
            }),
            usage: { promptTokens: 100, completionTokens: 80, totalTokens: 180 },
            latencyMs: 5,
            provider: "mock",
            model: "mock",
            toolCallsCount: 0,
            toolCallsLog: [],
          };
        }

        // Lượt Partial Retry: danh sách node cần sinh chỉ còn fn_process_order (không yêu cầu viết lại fn_simple_panel)
        const nodeListSection = req.userPrompt.split("=== NGỮ CẢNH")[0] ?? "";
        expect(nodeListSection).toContain("fn_process_order");
        expect(nodeListSection).not.toContain("fn_simple_panel");
        return {
          rawText: JSON.stringify({
            items: [
              {
                node_id: "fn_process_order",
                title: "processOrder — Xử lý đơn hàng",
                summary: "Kiểm tra điều kiện a, b và tính tổng.",
                specs: [{ key: "Mục đích", value: "Xử lý bằng `processOrder`." }],
                markdown: "## `processOrder`\n\nKiểm tra điều kiện biên rồi trả về tổng.",
                mermaid_diagram: 'flowchart TD\n  A["processOrder"] --> B["Kiểm tra a, b"] --> C["Trả kết quả"]',
              },
            ],
          }),
          usage: { promptTokens: 80, completionTokens: 70, totalTokens: 150 },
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
        maxRetries: 2,
      });

      const simpleDoc = result.documents.find((d) => d.source_node_ids[0] === "fn_simple_panel");
      const complexDoc = result.documents.find((d) => d.source_node_ids[0] === "fn_process_order");

      // Hàm đơn giản bị ép null dù LLM lượt 1 cố tình vẽ thừa
      expect(simpleDoc?.mermaid_diagram).toBeNull();
      // Hàm phức tạp bắt buộc được Partial Retry bổ sung sơ đồ hợp lệ
      expect(complexDoc?.mermaid_diagram).toContain("processOrder");
      expect(callCount).toBe(2);
    } finally {
      await fs.rm(tmpRepo, { recursive: true, force: true });
    }
  });

  it("selectDiverseGeminiFallbackModels trộn cả flash-lite lẫn flash chuẩn và bỏ qua model đã 404", () => {
    const available = [
      "gemini-3.5-flash-lite",
      "gemini-3.1-flash-lite-preview",
      "gemini-3.1-flash-lite",
      "gemini-2.5-flash-lite",
      "gemini-flash-latest",
      "gemini-2.5-flash",
      "gemini-2.5-pro",
      "gemini-2.5-flash-tts",
    ];
    const dead = new Set(["gemini-2.5-flash-lite"]);

    const picked = selectDiverseGeminiFallbackModels(
      available,
      "gemini-3.5-flash-lite",
      dead,
      4
    );

    expect(picked).toHaveLength(4);
    expect(picked).not.toContain("gemini-3.5-flash-lite");
    expect(picked).not.toContain("gemini-2.5-flash-lite");
    expect(picked).not.toContain("gemini-2.5-flash-tts");
    // Bắt buộc chứa cả dòng flash chuẩn (không bị nhét toàn bộ là flash-lite)
    expect(picked.some((m) => m.includes("flash") && !m.includes("flash-lite"))).toBe(true);
    expect(picked.some((m) => m.includes("flash-lite"))).toBe(true);
  });

  it("sortNodesBottomUp xếp hàm lá lên lô trước trong cùng Feature và gộp các lô short lẻ xuyên Feature", () => {
    const parsedFiles: ParsedFile[] = [
      {
        file_path: "src/auth/aController.ts",
        language: "typescript",
        has_syntax_error: false,
        imports: [],
        functions: [
          { name: "ctrl1", kind: "function", start_line: 1, end_line: 10, params: [], is_exported: true, raw_calls: ["helper1"], cyclomatic_complexity: 3 },
          { name: "ctrl2", kind: "function", start_line: 11, end_line: 20, params: [], is_exported: true, raw_calls: ["helper2"], cyclomatic_complexity: 3 },
        ],
      },
      {
        file_path: "src/auth/zHelper.ts",
        language: "typescript",
        has_syntax_error: false,
        imports: [],
        functions: [
          { name: "helper1", kind: "function", start_line: 1, end_line: 10, params: [], is_exported: true, raw_calls: [], cyclomatic_complexity: 2 },
          { name: "helper2", kind: "function", start_line: 11, end_line: 20, params: [], is_exported: true, raw_calls: [], cyclomatic_complexity: 2 },
        ],
      },
      // 3 Feature nhỏ khác nhau mỗi nơi có 3 hàm short -> phải được gộp chung vào 1 lô short (9 hàm)
      ...["alpha", "beta", "gamma"].map((name) => ({
        file_path: `src/${name}/${name}Util.ts`,
        language: "typescript",
        has_syntax_error: false,
        imports: [],
        functions: [1, 2, 3].map((i) => ({
          name: `get_${name}_${i}`,
          kind: "function" as const,
          start_line: i * 3,
          end_line: i * 3 + 1,
          params: [],
          is_exported: true,
          raw_calls: [],
          cyclomatic_complexity: 1,
        })),
      })),
    ];

    const codeMap: CodeMapNode[] = [
      { node_id: "fn_ctrl1", name: "ctrl1", file_path: "src/auth/aController.ts", start_line: 1, end_line: 10, calls: ["fn_helper1"] },
      { node_id: "fn_ctrl2", name: "ctrl2", file_path: "src/auth/aController.ts", start_line: 11, end_line: 20, calls: ["fn_helper2"] },
      { node_id: "fn_helper1", name: "helper1", file_path: "src/auth/zHelper.ts", start_line: 1, end_line: 10, calls: [] },
      { node_id: "fn_helper2", name: "helper2", file_path: "src/auth/zHelper.ts", start_line: 11, end_line: 20, calls: [] },
      ...["alpha", "beta", "gamma"].flatMap((name) =>
        [1, 2, 3].map((i) => ({
          node_id: `fn_${name}_${i}`,
          name: `get_${name}_${i}`,
          file_path: `src/${name}/${name}Util.ts`,
          start_line: i * 3,
          end_line: i * 3 + 1,
          calls: [],
        }))
      ),
    ];

    const batches = planTopologicalNodeBatches(codeMap, codeMap, parsedFiles, {
      coreBatchSize: 2,
      shortBatchSize: 15,
    });

    // 1. Trong cùng Feature Auth: zHelper (lá) phải nằm ở lô TRƯỚC aController (cha) dù tên file đứng sau
    const coreBatches = batches.filter((b) => b.tier === "core");
    expect(coreBatches).toHaveLength(2);
    expect(coreBatches[0]?.nodes.map((n) => n.node_id).sort()).toEqual(["fn_helper1", "fn_helper2"]);
    expect(coreBatches[1]?.nodes.map((n) => n.node_id).sort()).toEqual(["fn_ctrl1", "fn_ctrl2"]);

    // 2. 9 hàm short từ 3 Feature lẻ (alpha, beta, gamma) phải gộp gọn vào ĐÚNG 1 lô short
    const shortBatches = batches.filter((b) => b.tier === "short");
    expect(shortBatches).toHaveLength(1);
    expect(shortBatches[0]?.nodes).toHaveLength(9);
    expect(shortBatches[0]?.nodeFeatureKeys?.["fn_alpha_1"]).toBeDefined();
    expect(shortBatches[0]?.nodeFeatureKeys?.["fn_gamma_3"]).toBeDefined();
  });

  it("Nhóm 1 & 2: Mặc định đi thẳng 1-shot JSON Schema (enableTools=false), Partial Retry chỉ gửi pendingNodes, cô lập lỗi schema từng item, kiểm tên bịa trên summary và tính đúng mẫu số Mermaid", async () => {
    await fs.mkdir(path.join(tmpRepo, "src", "orders"), { recursive: true });
    await fs.writeFile(
      path.join(tmpRepo, "src", "orders", "service.ts"),
      [
        "export function helperLeafA(x: number): number {",
        "  if (x < 0) return 0;",
        "  return x + 1;",
        "}",
        "export function helperLeafB(x: number): number {",
        "  if (x < 0) return 0;",
        "  return x * 2;",
        "}",
        "export function calcSimple(a: number): number {",
        "  const v = helperLeafA(a);",
        "  const r = v + 10;",
        "  const s = r * 2;",
        "  return s;",
        "}",
        "export function processComplex(a: number, b: number): number {",
        "  if (a < 0) return helperLeafA(b);",
        "  if (b < 0) return helperLeafB(a);",
        "  if (a === b) return 0;",
        "  return helperLeafA(a) + helperLeafB(b);",
        "}",
      ].join("\n"),
      "utf-8"
    );

    const codeMap: CodeMapNode[] = [
      { node_id: "fn_leaf_a", name: "helperLeafA", file_path: "src/orders/service.ts", start_line: 1, end_line: 4, calls: [] },
      { node_id: "fn_leaf_b", name: "helperLeafB", file_path: "src/orders/service.ts", start_line: 5, end_line: 8, calls: [] },
      { node_id: "fn_calc_simple", name: "calcSimple", file_path: "src/orders/service.ts", start_line: 9, end_line: 14, calls: ["fn_leaf_a"] },
      {
        node_id: "fn_process_complex",
        name: "processComplex",
        file_path: "src/orders/service.ts",
        start_line: 15,
        end_line: 20,
        calls: ["fn_leaf_a", "fn_leaf_b"],
      },
    ];
    const parsedFiles: ParsedFile[] = [
      {
        file_path: "src/orders/service.ts",
        language: "typescript",
        has_syntax_error: false,
        imports: [],
        functions: [
          { name: "helperLeafA", kind: "function", start_line: 1, end_line: 4, params: ["x"], is_exported: true, raw_calls: [], cyclomatic_complexity: 2 },
          { name: "helperLeafB", kind: "function", start_line: 5, end_line: 8, params: ["x"], is_exported: true, raw_calls: [], cyclomatic_complexity: 2 },
          { name: "calcSimple", kind: "function", start_line: 9, end_line: 14, params: ["a"], is_exported: true, raw_calls: ["helperLeafA"], cyclomatic_complexity: 1 },
          { name: "processComplex", kind: "function", start_line: 15, end_line: 20, params: ["a", "b"], is_exported: true, raw_calls: ["helperLeafA", "helperLeafB"], cyclomatic_complexity: 4 },
        ],
      },
    ];

    const llm = new LLMClient({ provider: "mock" });
    let batch2Calls = 0;
    const retryPrompts: string[] = [];

    vi.spyOn(llm, "generate").mockImplementation(async (req) => {
      // Nhóm 1 (P0): Mặc định enableTools=false -> không gửi toolContext để đi thẳng 1 request kèm JSON Schema
      expect(req.toolContext).toBeUndefined();
      expect(req.expectJsonSchema).toBe(true);

      // Lô 1 (lá: helperLeafA & helperLeafB): trả 1 item hợp lệ + 1 item bịa tên hàm trong summary
      if (!req.userPrompt.includes("fn_calc_simple") && !req.userPrompt.includes("fn_process_complex")) {
        if (req.userPrompt.includes("PARTIAL RETRY")) {
          // Partial Retry chỉ gửi mã nguồn của fn_leaf_b, KHÔNG gửi lại fn_leaf_a
          expect(req.userPrompt).toContain("fn_leaf_b");
          expect(req.userPrompt).not.toContain("Symbol: helperLeafA");
          return {
            rawText: JSON.stringify({
              items: [
                {
                  node_id: "fn_leaf_b",
                  title: "helperLeafB",
                  summary: "Nhân đôi số đầu vào bằng `helperLeafB`.",
                  specs: [{ key: "Mục đích", value: "Tính `helperLeafB`." }],
                  markdown: "## `helperLeafB`\n\nTrả về `x * 2`.",
                  mermaid_diagram: null,
                },
              ],
            }),
            usage: { promptTokens: 50, completionTokens: 50, totalTokens: 100 },
            latencyMs: 2,
            provider: "mock",
            model: "mock",
            toolCallsCount: 0,
            toolCallsLog: [],
          };
        }

        return {
          rawText: JSON.stringify({
            items: [
              {
                node_id: "fn_leaf_a",
                title: "helperLeafA",
                summary: "Tăng x thêm 1 qua `helperLeafA`.",
                specs: [{ key: "Mục đích", value: "Trả về `Promise<number>` từ `helperLeafA`." }],
                markdown: "## `helperLeafA`\n\nTính toán với `Array<number>`.",
                mermaid_diagram: null,
              },
              {
                node_id: "fn_leaf_b",
                title: "helperLeafB",
                // Cố tình bịa tên hàm trong summary -> phải bị bắt và đẩy vào Partial Retry
                summary: "Gọi hàm bịa `fakeGhostHelper()` để nhân đôi.",
                specs: [{ key: "Mục đích", value: "Tính `helperLeafB`." }],
                markdown: "## `helperLeafB`\n\nNhân đôi đầu vào.",
                mermaid_diagram: null,
              },
            ],
          }),
          usage: { promptTokens: 80, completionTokens: 70, totalTokens: 150 },
          latencyMs: 2,
          provider: "mock",
          model: "mock",
          toolCallsCount: 0,
          toolCallsLog: [],
        };
      }

      // Lô 2 (cha: calcSimple + processComplex):
      // Lượt 1: calcSimple HỢP LỆ, còn processComplex SAI SCHEMA (specs là object thay vì array)
      // -> Cô lập schema từng item: giữ nguyên calcSimple, chỉ Partial Retry đúng processComplex!
      batch2Calls += 1;
      if (batch2Calls === 1) {
        return {
          rawText: JSON.stringify({
            items: [
              {
                node_id: "fn_calc_simple",
                title: "calcSimple",
                summary: "Cộng 10 và nhân đôi kết quả `helperLeafA`.",
                specs: [{ key: "Mục đích", value: "Tính đơn giản bằng `calcSimple` và `helperLeafA`." }],
                markdown: "## `calcSimple`\n\nTrả về `Promise<void>` giả lập khi gọi `helperLeafA`.",
                mermaid_diagram: null,
              },
              {
                node_id: "fn_process_complex",
                title: "processComplex",
                summary: "Xử lý phức tạp.",
                // Sai kiểu schema: specs phải là array [{ key, value }]
                specs: { "Mục đích": "Sai định dạng" },
                markdown: "## `processComplex`",
                mermaid_diagram: null,
              },
            ],
          }),
          usage: { promptTokens: 90, completionTokens: 80, totalTokens: 170 },
          latencyMs: 2,
          provider: "mock",
          model: "mock",
          toolCallsCount: 0,
          toolCallsLog: [],
        };
      }

      // Lượt 2 (Partial Retry): chỉ còn fn_process_complex, mã nguồn chỉ chứa processComplex (không chứa calcSimple)
      retryPrompts.push(req.userPrompt);
      return {
        rawText: JSON.stringify({
          items: [
            {
              node_id: "fn_process_complex",
              title: "processComplex",
              summary: "Điều phối `helperLeafA` và `helperLeafB`.",
              specs: [{ key: "Mục đích", value: "Gọi `helperLeafA` và `helperLeafB`." }],
              markdown: "## `processComplex`\n\nĐiều phối 2 hàm lá.",
              // Cố tình để sơ đồ hỏng ở lượt cuối để kiểm chứng droppedMermaidCount & validAfterRetry=false
              mermaid_diagram: "flowchart TD\n  A[Broken (unquoted)] -> B",
            },
          ],
        }),
        usage: { promptTokens: 60, completionTokens: 60, totalTokens: 120 },
        latencyMs: 2,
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
      maxRetries: 1,
    });

    // 1. Cô lập lỗi schema từng phần tử & Partial Retry thu hẹp mã nguồn đúng pendingNodes
    expect(batch2Calls).toBe(2);
    expect(retryPrompts[0]).toContain("Symbol: processComplex");
    expect(retryPrompts[0]).not.toContain("Symbol: calcSimple");

    // 2. summaryCache không chứa tên bịa `fakeGhostHelper`
    expect(result.summaryByNodeId.get("fn_leaf_b")).not.toContain("fakeGhostHelper");

    // 3. sanitizeMarkdownOutput bảo toàn `Promise<void>` và `Array<number>` trong code span
    const calcDoc = result.documents.find((d) => d.source_node_ids[0] === "fn_calc_simple");
    expect(calcDoc?.markdown).toContain("`Promise<void>`");
    expect(calcDoc?.markdown).not.toContain("&lt;void&gt;");

    // 4. Tính đúng mẫu số Mermaid: chỉ duy nhất fn_process_complex có require_mermaid=true
    // và bị hạ null sau khi hết retry -> droppedMermaidCount=1, diagramsChecked=1, validAfterRetry=0%
    expect(result.droppedMermaidCount).toBe(1);
    expect(result.fallbackDocsCount).toBe(0);
    const tracker = new MetricsTracker();
    for (const c of result.checks) {
      tracker.recordDocumentCheck(c);
    }
    const summary = tracker.summarize();
    expect(summary.diagramsChecked).toBe(1);
    expect(summary.mermaidSuccessAfterPercent).toBe(0);

    // 5. sanitizeMarkdownOutput vẫn chặn XSS ngoài backtick
    const cleaned = sanitizeMarkdownOutput('Trả về `Promise<User>` và <script>alert(1)</script>');
    expect(cleaned).toContain("`Promise<User>`");
    expect(cleaned).not.toContain("<script>");
  });

  it("Nhóm 1 (P0): Hết quota 429 vượt ngưỡng maxQuotaFallbackRatio sẽ ném lỗi LLM_QUOTA_EXCEEDED thay vì báo done giả", async () => {
    await fs.mkdir(path.join(tmpRepo, "src"), { recursive: true });
    await fs.writeFile(path.join(tmpRepo, "src", "q.ts"), "export function q1() { return 1; }\nexport function q2() { return 2; }\n");

    const codeMap: CodeMapNode[] = [
      { node_id: "fn_q1", name: "q1", file_path: "src/q.ts", start_line: 1, end_line: 1, calls: [] },
      { node_id: "fn_q2", name: "q2", file_path: "src/q.ts", start_line: 2, end_line: 2, calls: [] },
    ];
    const parsedFiles: ParsedFile[] = [
      {
        file_path: "src/q.ts",
        language: "typescript",
        has_syntax_error: false,
        imports: [],
        functions: [
          { name: "q1", kind: "function", start_line: 1, end_line: 1, params: [], is_exported: true, raw_calls: [], cyclomatic_complexity: 1 },
          { name: "q2", kind: "function", start_line: 2, end_line: 2, params: [], is_exported: true, raw_calls: [], cyclomatic_complexity: 1 },
        ],
      },
    ];

    const llm = new LLMClient({ provider: "mock" });
    vi.spyOn(llm, "generate").mockRejectedValue(
      new Error('{"error":{"code":429,"message":"Quota exceeded for quota metric","status":"RESOURCE_EXHAUSTED"}}')
    );

    await expect(
      generateNodeDocsInBatches({
        llm,
        codeMap,
        fullRepoCodeMap: codeMap,
        parsedFiles,
        repoDir: tmpRepo,
        maxRetries: 1,
        maxQuotaFallbackRatio: 0.5,
      })
    ).rejects.toThrow(/LLM_QUOTA_EXCEEDED/);
  });
});
