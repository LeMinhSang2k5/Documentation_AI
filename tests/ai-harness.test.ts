import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildModuleDependencyEdges,
  DEFAULT_STRUCTURED_JSON_PROMPT,
  doc_ma_nguon_ham,
  executeHarnessTool,
  generateDocumentWithSelfCheck,
  generateOverviewDocumentWithSelfCheck,
  HARNESS_GEMINI_TOOL_DECLARATIONS,
  kiem_tra_cu_phap_so_do,
  LLMClient,
  verifyDocument,
  xem_ham_lien_quan,
} from "../src/ai_harness/index.js";
import type { CodeMapNode, DocItem } from "../src/types/index.js";

const SAMPLE_CODE_MAP: CodeMapNode[] = [
  {
    node_id: "fn_src_services_auth_service_login",
    name: "AuthService.login",
    file_path: "src/services/authService.ts",
    start_line: 1,
    end_line: 4,
    calls: ["fn_src_services_auth_service_find_user", "fn_src_utils_jwt_sign"],
  },
  {
    node_id: "fn_src_services_auth_service_find_user",
    name: "AuthService.findUserByEmail",
    file_path: "src/services/authService.ts",
    start_line: 5,
    end_line: 7,
    calls: [],
  },
  {
    node_id: "fn_src_utils_jwt_sign",
    name: "signJwtToken",
    file_path: "src/utils/jwtHelper.ts",
    start_line: 1,
    end_line: 3,
    calls: [],
  },
];

test("kiem_tra_cu_phap_so_do: chấp nhận flowchart và sequenceDiagram chuẩn", () => {
  const validFlow = kiem_tra_cu_phap_so_do(
    'flowchart TD\n  A["Nhận yêu cầu (Login)"] -->|"hợp lệ"| B["Ký JWT"]'
  );
  assert.equal(validFlow.valid, true);
  assert.equal(validFlow.errors.length, 0);
  assert.ok(validFlow.mermaidLiveUrl.startsWith("https://mermaid.live/edit#pako:"));

  const validSeq = kiem_tra_cu_phap_so_do(
    'sequenceDiagram\n  participant Client\n  participant Auth as "AuthService (API)"\n  Client->>Auth: Gọi login()\n  Auth-->>Client: Trả JWT'
  );
  assert.equal(validSeq.valid, true);
});

test("kiem_tra_cu_phap_so_do: bắt trúng lỗi ngoặc tròn thiếu ngoặc kép và mũi tên sai", () => {
  const broken = kiem_tra_cu_phap_so_do(
    "flowchart TD\n  A[Xác thực người dùng (AuthService.login)] --> B: Trả token"
  );
  assert.equal(broken.valid, false);
  assert.ok(broken.errors.length >= 2);
});

test("verifyDocument: phát hiện chính xác tên hàm AI tự bịa trong cả markdown lẫn specs [{ key, value }]", () => {
  const result = verifyDocument(
    {
      specs: [
        {
          key: "Luồng gọi hàm",
          value: "Sau khi đăng nhập sẽ gọi `GhostService.syncCloud()` để lưu phiên.",
        },
      ],
      markdown:
        "Hàm `AuthService.login` xác thực xong sẽ gọi `AuditService.recordLogin` và `fakeHelper()` để lưu log.",
      mermaid_diagram: 'flowchart TD\n  A["Login"] --> B["Done"]',
      source_node_ids: ["fn_src_services_auth_service_login", "fn_non_existent"],
    },
    SAMPLE_CODE_MAP
  );

  assert.equal(result.passed, false);
  assert.deepEqual(result.invalidSourceNodeIds, ["fn_non_existent"]);
  assert.ok(result.hallucinatedSymbols.includes("AuditService.recordLogin"));
  assert.ok(result.hallucinatedSymbols.includes("fakeHelper"));
  assert.ok(result.hallucinatedSymbols.includes("GhostService.syncCloud"));
});

test("xem_ham_lien_quan & executeHarnessTool: đăng ký đủ 3 tool cho Gemini và đọc chéo file thật", async () => {
  assert.equal(HARNESS_GEMINI_TOOL_DECLARATIONS.length, 3);
  assert.deepEqual(
    HARNESS_GEMINI_TOOL_DECLARATIONS.map((t) => t.name),
    ["doc_ma_nguon_ham", "xem_ham_lien_quan", "kiem_tra_cu_phap_so_do"]
  );

  const rel = xem_ham_lien_quan("fn_src_utils_jwt_sign", SAMPLE_CODE_MAP);
  assert.equal(rel.found, true);
  assert.equal(rel.callsTo.length, 0);
  assert.equal(rel.calledBy.length, 1);
  assert.equal(rel.calledBy[0]?.node_id, "fn_src_services_auth_service_login");

  const tmpRepo = await fs.mkdtemp(path.join(os.tmpdir(), "docgen-tool-test-"));
  try {
    await fs.mkdir(path.join(tmpRepo, "src", "utils"), { recursive: true });
    await fs.writeFile(
      path.join(tmpRepo, "src", "utils", "jwtHelper.ts"),
      "export function signJwtToken(id: string) {\n  return `jwt_${id}`;\n}\n",
      "utf-8"
    );

    const readOut = await executeHarnessTool(
      "doc_ma_nguon_ham",
      { node_id: "fn_src_utils_jwt_sign" },
      { codeMap: SAMPLE_CODE_MAP, repoDir: tmpRepo }
    );
    assert.equal(readOut.found, true);
    assert.match(String(readOut.content), /signJwtToken/);

    const mermaidOut = await executeHarnessTool(
      "kiem_tra_cu_phap_so_do",
      { mermaid_code: 'flowchart LR\n  A["Start"] --> B["End"]' },
      { codeMap: SAMPLE_CODE_MAP, repoDir: tmpRepo }
    );
    assert.equal(mermaidOut.valid, true);
  } finally {
    await fs.rm(tmpRepo, { recursive: true, force: true });
  }
});

test("DEFAULT_STRUCTURED_JSON_PROMPT & generateDocumentWithSelfCheck: chế độ codeMapOnly (không truyền sourceContent) vẫn tự gọi tool và sinh đủ specs [{ key, value }]", async () => {
  assert.match(DEFAULT_STRUCTURED_JSON_PROMPT, /LIST \[<key, value>\]/i);

  const llm = new LLMClient({ provider: "mock" });
  const res = await generateDocumentWithSelfCheck({
    llm,
    docId: "doc_auth",
    docPath: "modules/authService.md",
    targetFilePath: "src/services/authService.ts",
    codeMapOnly: true,
    codeMap: SAMPLE_CODE_MAP,
    fullRepoCodeMap: SAMPLE_CODE_MAP,
    enableTools: true,
    maxRetries: 3,
  });

  assert.equal(res.initialMermaidValid, false);
  assert.equal(res.attemptsUsed, 2);
  assert.equal(res.finalVerification.passed, true);
  assert.equal(res.finalVerification.mermaidCheck.valid, true);
  assert.ok((res.document.specs?.length ?? 0) >= 5, "Expected >= 5 detailed key-value specs");
  assert.ok(res.toolCallsCount >= 3, "Expected Tool Calling to execute during generation");
});

test("verifyDocument: chấp nhận property/enum có thật trong mã nguồn (user.id, Role.MEMBER) nhưng vẫn bắt tên bịa thật", () => {
  const realSource = `
    if (user.id && user.role === Role.MEMBER) {
      return AuthService.login(user.id);
    }
  `;

  const passResult = verifyDocument(
    {
      markdown: "Kiểm tra `user.id` và quyền `Role.MEMBER` trước khi gọi `AuthService.login`.",
      mermaid_diagram: 'flowchart TD\n  A["Check"] --> B["Login"]',
      source_node_ids: ["fn_src_services_auth_service_login"],
    },
    SAMPLE_CODE_MAP,
    SAMPLE_CODE_MAP,
    realSource
  );
  assert.equal(passResult.passed, true);
  assert.deepEqual(passResult.hallucinatedSymbols, []);

  const failResult = verifyDocument(
    {
      markdown: "Kiểm tra `user.id` rồi gọi `AuthService.fakeMethod()` và `fakeHelperFn()`.",
      mermaid_diagram: 'flowchart TD\n  A["Check"] --> B["Login"]',
      source_node_ids: ["fn_src_services_auth_service_login"],
    },
    SAMPLE_CODE_MAP,
    SAMPLE_CODE_MAP,
    realSource
  );
  assert.equal(failResult.passed, false);
  assert.ok(failResult.hallucinatedSymbols.includes("AuthService.fakeMethod"));
  assert.ok(failResult.hallucinatedSymbols.includes("fakeHelperFn"));
});

test("doc_ma_nguon_ham: chặn đường dẫn leo thư mục ngoài repoDir (Path Traversal)", async () => {
  const traversalMap: CodeMapNode[] = [
    {
      node_id: "fn_traversal_test",
      name: "evilRead",
      file_path: "../../etc/passwd",
      start_line: 1,
      end_line: 5,
      calls: [],
    },
  ];
  const tmpRepo = await fs.mkdtemp(path.join(os.tmpdir(), "docgen-traversal-test-"));
  try {
    const out = await doc_ma_nguon_ham("fn_traversal_test", traversalMap, tmpRepo);
    assert.equal(out.found, false);
    assert.match(out.content, /Path Traversal/i);
  } finally {
    await fs.rm(tmpRepo, { recursive: true, force: true });
  }
});

test("buildModuleDependencyEdges: gom chính xác số lượt gọi chéo giữa 2 module và bỏ qua gọi nội bộ", () => {
  const sampleDocs: DocItem[] = [
    {
      doc_id: "doc_auth",
      title: "Auth Service",
      path: "modules/authService.md",
      markdown: "## Auth",
      mermaid_diagram: null,
      source_node_ids: [
        "fn_src_services_auth_service_login",
        "fn_src_services_auth_service_find_user",
      ],
    },
    {
      doc_id: "doc_jwt",
      title: "JWT Helper",
      path: "modules/jwtHelper.md",
      markdown: "## JWT",
      mermaid_diagram: null,
      source_node_ids: ["fn_src_utils_jwt_sign"],
    },
  ];

  const edges = buildModuleDependencyEdges(sampleDocs, SAMPLE_CODE_MAP);
  assert.equal(edges.length, 1);
  assert.deepEqual(edges[0], {
    fromDocId: "doc_auth",
    fromTitle: "Auth Service",
    toDocId: "doc_jwt",
    toTitle: "JWT Helper",
    callCount: 1,
  });
});

test("generateOverviewDocumentWithSelfCheck: tổng hợp overview.md từ moduleDocs với specs >= 5 và Mermaid hợp lệ", async () => {
  const moduleDocs: DocItem[] = [
    {
      doc_id: "doc_auth",
      title: "Auth Service",
      path: "modules/authService.md",
      specs: [{ key: "Mục đích & Vai trò", value: "Xử lý đăng nhập" }],
      markdown: "## Auth Service",
      mermaid_diagram: 'flowchart TD\n  A["Login"] --> B["JWT"]',
      source_node_ids: [
        "fn_src_services_auth_service_login",
        "fn_src_services_auth_service_find_user",
      ],
    },
    {
      doc_id: "doc_jwt",
      title: "JWT Helper",
      path: "modules/jwtHelper.md",
      specs: [{ key: "Mục đích & Vai trò", value: "Ký token JWT" }],
      markdown: "## JWT Helper",
      mermaid_diagram: 'flowchart TD\n  A["Sign"] --> B["Token"]',
      source_node_ids: ["fn_src_utils_jwt_sign"],
    },
  ];

  const llm = new LLMClient({ provider: "mock" });
  const res = await generateOverviewDocumentWithSelfCheck({
    llm,
    repoUrl: "https://github.com/example/sample-app",
    branch: "main",
    commitSha: "abc1234",
    moduleDocs,
    fullCodeMap: SAMPLE_CODE_MAP,
  });

  assert.equal(res.usedFallback, false);
  assert.equal(res.document.doc_id, "doc_overview");
  assert.equal(res.document.path, "overview.md");
  assert.equal(res.mermaidValid, true);
  assert.equal(res.moduleEdges.length, 1);
  assert.ok((res.document.specs?.length ?? 0) >= 5);
  assert.ok(res.document.source_node_ids.length > 0);
});

test("generateOverviewDocumentWithSelfCheck: fallback về bản tĩnh an toàn khi LLM lỗi 429", async () => {
  const moduleDocs: DocItem[] = [
    {
      doc_id: "doc_auth",
      title: "Auth Service",
      path: "modules/authService.md",
      markdown: "## Auth Service",
      mermaid_diagram: null,
      source_node_ids: ["fn_src_services_auth_service_login"],
    },
    {
      doc_id: "doc_jwt",
      title: "JWT Helper",
      path: "modules/jwtHelper.md",
      markdown: "## JWT Helper",
      mermaid_diagram: null,
      source_node_ids: ["fn_src_utils_jwt_sign"],
    },
  ];

  const failingLlm = new LLMClient({ provider: "mock" });
  failingLlm.generate = async () => {
    throw new Error("OpenAI HTTP 429: rate limit exceeded");
  };

  const res = await generateOverviewDocumentWithSelfCheck({
    llm: failingLlm,
    repoUrl: "https://github.com/example/sample-app",
    branch: "main",
    commitSha: "abc1234",
    moduleDocs,
    fullCodeMap: SAMPLE_CODE_MAP,
  });

  assert.equal(res.usedFallback, true);
  assert.equal(res.document.doc_id, "doc_overview");
  assert.equal(res.document.path, "overview.md");
  assert.equal(res.mermaidValid, true);
  assert.ok((res.document.specs?.length ?? 0) >= 5);
});
