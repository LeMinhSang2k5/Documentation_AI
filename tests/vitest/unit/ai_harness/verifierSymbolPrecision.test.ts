import { afterEach, describe, expect, it, vi } from "vitest";
import { LLMClient } from "../../../../src/ai_harness/llmClient.js";
import { generateOverviewDocumentWithSelfCheck, patchOverviewDocumentWithSelfCheck } from "../../../../src/ai_harness/overviewGenerator.js";
import { findHallucinatedSymbolsInText, generateDocumentWithSelfCheck, verifyDocument } from "../../../../src/ai_harness/verifier.js";

const codeMap = [
  { node_id: "fn_load", name: "DocService.load", file_path: "src/docs.service.ts", start_line: 1, end_line: 4, calls: [] },
  { node_id: "fn_save", name: "Store.save", file_path: "src/store.ts", start_line: 1, end_line: 2, calls: [] },
];
const draft = (markdown: string) => ({
  title: "Dịch vụ", markdown, mermaid_diagram: "flowchart TD\nA --> B",
  source_node_ids: ["fn_load"], specs: [{ key: "Output", value: "Danh sách" }],
});
const inline = (s: string) => "`" + s + "`";
const reply = (data: ReturnType<typeof draft>) => ({
  rawText: JSON.stringify(data), provider: "mock" as const, model: "mock", latencyMs: 0,
  usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 }, toolCallsCount: 0, toolCallsLog: [],
});

describe("Đối chứng ký hiệu trong Markdown, specs và summary", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it.each([
    "LLM_API_KEY", "MAX_AI_MODULES", "GET /jobs/:id", "POST /v1/docs", "npm run preview",
    "Promise<DocItem[]>", "Map<string, DocItem>", "docs.service.ts", "docService.load()",
    "Promise.resolve(DocService.load())", "JSON.stringify({})", "fn_load", ".map()", "load().then()",
    "GET /users/:id(\\d+)", "PATCH /users/:id([0-9]+)", "@RestController()", "@Get('users')",
    "@api.get('/users/{id}')", "docs.service", "store", "res.status(200)",
  ])("chấp nhận %s", (name) => {
    expect(verifyDocument(draft(inline(name)), codeMap).passed).toBe(true);
  });

  it.each([
    "fakePaymentProcess()", "fn_ghost_node", "Class.fakeMethod", "LLM_API_KEY()", "GET()",
    "Promise.fakeMethod", "Promise.length()", "DocService.save()", "docService.save()",
    "fakeLoad<DocItem[]>(a, b)", "await fakePaymentProcess('/pay')", "load(fn_ghost_node)",
    "Promise.resolve(fakePaymentProcess())", "load().fakePaymentProcess()", "document.fakeMethod()", "map()", ".fakeMethod()",
    "docs.service()", "store()", "fn_load()", "req.body()", "process.env()", "fn_ghost_NODE",
    "load(GhostAudit.record)", "load(Math.ghost)",
    "GET(fakePaymentProcess())", "@Get(fakePaymentProcess())", "fakePaymentProcess!()",
  ])("chặn %s", (name) => {
    const text = inline(name);
    expect(verifyDocument(draft(text), codeMap).hallucinatedSymbols).not.toHaveLength(0);
    expect(verifyDocument({ ...draft("Đọc"), specs: [{ key: "API", value: text }] }, codeMap).passed).toBe(false);
    expect(findHallucinatedSymbolsInText(text, codeMap).hallucinatedSymbols).not.toHaveLength(0);
  });

  it.each([
    ["src/fakePaymentProcess.ts", "export function load() { return 1; }"],
    ["src/load.py", "def load():\n    # TODO: fakePaymentProcess()\n    return 1"],
    ["src/load.py", "def load():\n    return '#'  #fakePaymentProcess()"],
    ["src/load.py", 'def load():\n    """TODO:\n    fakePaymentProcess()\n    """\n    return 2'],
  ])("tên file và chú thích không phải bằng chứng gọi hàm (%s)", async (file, source) => {
    const nodes = [{ ...codeMap[0]!, file_path: file, name: "load" }];
    const bad = inline("fakePaymentProcess()");
    expect(findHallucinatedSymbolsInText(bad, nodes, source).hallucinatedSymbols).toEqual(["fakePaymentProcess"]);
    const llm = new LLMClient({ provider: "mock" });
    const generate = vi.spyOn(llm, "generate").mockResolvedValueOnce(reply(draft(bad)))
      .mockResolvedValue(reply(draft(inline("load()"))));
    const result = await generateDocumentWithSelfCheck({
      llm, codeMap: nodes, sourceContent: source, docId: "doc_load", docPath: "load.md",
      targetFilePath: file, enableTools: false, maxRetries: 1,
    });
    expect(result.initialVerification?.hallucinatedSymbols).toEqual(["fakePaymentProcess"]);
    expect(generate).toHaveBeenCalledTimes(2);
    expect(result.finalVerification.passed).toBe(true);
    expect(result.document.markdown).not.toContain("fakePaymentProcess");
  });

  it("nhận lời gọi có thật trùng tên file và phép chia nguyên trong Python", () => {
    const nodes = [{ ...codeMap[0]!, file_path: "src/cost.py" }];
    const source = 'return total // cost("#")  # fakePaymentProcess()';
    const check = verifyDocument(draft("`cost()` `fakePaymentProcess()`"), nodes, undefined, source);
    expect(check.hallucinatedSymbols).toEqual(["fakePaymentProcess"]);
    expect(verifyDocument(draft("`cost()`"), [{ ...nodes[0]!, name: "cost" }]).passed).toBe(true);
  });

  it("phân biệt chú thích từng file khi lô gồm cả Python và TypeScript", async () => {
    const nodes = [{ ...codeMap[0]!, file_path: "store.py" }, codeMap[1]!];
    const python = "def load():\n    # TODO: fakePay() và Class.fakeMethod\n    return n // sdk.cost()";
    const batch = "// File: store.py (dòng 1-3)\n" + python +
      "\n// File: src/store.ts (dòng 1-2)\nreturn sdk.save(); // fakeSave()";
    const text = "`fakePay()` `sdk.cost()` `fakeSave()` `sdk.save()`";
    expect(findHallucinatedSymbolsInText(text, nodes, batch).hallucinatedSymbols).toEqual(["fakePay", "fakeSave"]);
    const llm = new LLMClient({ provider: "mock" });
    vi.spyOn(llm, "generate").mockResolvedValue(reply(draft("`fakePay()` `Class.fakeMethod` `sdk.cost()`")));
    const result = await generateDocumentWithSelfCheck({
      llm, codeMap: nodes, scopedNodes: nodes.slice(0, 1), targetFilePath: "store.py", docPath: "store.md",
      docId: "doc_load", enableTools: false, sourceContent: python, maxRetries: 0,
    });
    expect(result.initialVerification?.hallucinatedSymbols).toEqual(["fakePay", "Class.fakeMethod"]);
  });

  it("không lấy comment, chuỗi hoặc thuộc tính làm bằng chứng gọi hàm", () => {
    const source = '/* fakePay() */ const s = "fakePay()"; return payload.url;';
    const check = verifyDocument(draft("`fakePay()` và `payload.url()`"), codeMap, undefined, source);
    expect(check.hallucinatedSymbols).toEqual(["fakePay", "payload.url"]);
  });

  it("giữ biểu thức thực thi trong chuỗi nội suy, bỏ phần văn bản", () => {
    const source = 'throw new Error(`fakePay() ${issue.message} ${path.sep}`);';
    const result = verifyDocument(draft("`issue.message` `path.sep` `fakePay()`"), codeMap, undefined, source);
    expect(result.hallucinatedSymbols).toEqual(["fakePay"]);
  });

  const services = [
    { ...codeMap[0]!, name: "UserService.find" },
    { ...codeMap[1]!, name: "AdminUserService.erase" },
  ];
  const serviceSource = "class UserService { static find() {} }\nclass AdminUserService { static erase() {} }";

  it.each([
    ["UserService.erase()", "UserService.erase"],
    ["userService.erase()", "userService.erase"],
    ["UserService.find(UserService.erase)", "UserService.erase"],
    ["UserService.find(GhostAudit.record)", "GhostAudit.record"],
    ["UserService.find(ns.GhostAudit.record)", "ns.GhostAudit.record"],
    ["UserService.find($Audit.record)", "$Audit.record"],
    ["Promise.resolve(UserService.find(1, ghostAudit.record))", "ghostAudit.record"],
  ])("chặn %s trong Markdown, specs và summary", (expression, missing) => {
    const text = inline(expression);
    const source = serviceSource + "\n// GhostAudit.record, ghostAudit.record";
    for (const doc of [draft(text), { ...draft("Đọc"), specs: [{ key: "API", value: text }] }]) {
      expect(verifyDocument(doc, services, undefined, source).hallucinatedSymbols).toEqual([missing]);
    }
    expect(findHallucinatedSymbolsInText(text, services, source).hallucinatedSymbols).toEqual([missing]);
  });

  it("giữ đúng phương thức, callback thật, đối số dữ liệu và chuỗi", () => {
    const text = ["AdminUserService.erase()", "adminUserService.erase()", "userService.find()",
      "UserService.find(AdminUserService.erase)", "UserService.find(req.body, Role.MEMBER, Promise.resolve)",
      "UserService.find('GhostAudit.record')", "UserService.find(audit.record)",
      "UserService.find(Math.max, Object.keys, Number.isInteger, String.fromCharCode)"].map(inline).join(" ");
    const source = serviceSource + "\nUserService.find(audit.record);";
    expect(verifyDocument(draft(text), services, undefined, source).hallucinatedSymbols).toEqual([]);
  });

  it("giữ tên biến viết tắt khi không có lớp trùng tên, bất kể thứ tự Code Map", () => {
    const extra = { ...codeMap[0]!, node_id: "fn_create", name: "CoachConsultationService.create" };
    const nodes = [extra, ...services.slice().reverse()];
    const text = inline("consultationService.create()") + " " + inline("userService.erase()");
    expect(verifyDocument(draft(text), nodes).hallucinatedSymbols).toEqual(["userService.erase"]);
  });

  it("loại bản nháp bịa cả lớp lẫn callback trước khi trả tài liệu", async () => {
    const llm = new LLMClient({ provider: "mock" });
    const bad = draft(inline("UserService.erase(GhostAudit.record)"));
    const good = draft(inline("UserService.find()"));
    const generate = vi.spyOn(llm, "generate").mockResolvedValueOnce(reply(bad)).mockResolvedValue(reply(good));
    const options = { llm, codeMap: services, docId: "doc_load", docPath: "users.md", enableTools: false,
      sourceContent: serviceSource, targetFilePath: services[0]!.file_path };
    const result = await generateDocumentWithSelfCheck({ ...options, maxRetries: 1 });
    expect(result.initialVerification?.hallucinatedSymbols).toEqual(["UserService.erase", "GhostAudit.record"]);
    expect(result.attemptsUsed).toBe(2);
    expect(result.finalVerification.passed).toBe(true);
    expect(result.document.markdown).toContain(good.markdown);
    generate.mockResolvedValue(reply(bad));
    const failed = await generateDocumentWithSelfCheck({ ...options, maxRetries: 0 });
    expect(failed.finalVerification.passed).toBe(false);
    expect(failed.document.markdown).not.toMatch(/erase|GhostAudit/);
  });

  it.each([
    'f"count: {db.count()}"',
    "rf'{{fakePay()}} {db.count()!r}'",
    'F"""fakePay()\n{db.count()}"""',
    'f"{{{db.count()}}} {value:{fmt.width()}}"',
    'f"{db.count(\'fakePay()\')}"',
  ])("chỉ tin mã thực thi trong f-string Python %s", (literal) => {
    const nodes = [{ ...codeMap[0]!, name: "load", file_path: "load.py" }];
    const source = 'def load(db):\n    return ' + literal + ' + "{fakePay()}"  # fakePay()';
    const text = inline("db.count()") + " " + inline("fakePay()") + (literal.includes("fmt.") ? " " + inline("fmt.width()") : "");
    expect(verifyDocument(draft(text), nodes, undefined, source).hallucinatedSymbols).toEqual(["fakePay"]);
    expect(findHallucinatedSymbolsInText(text, nodes, source).hallucinatedSymbols).toEqual(["fakePay"]);
  });

  it.each(["full", "delta"])("Overview %s dùng lại thuộc tính đã kiểm chứng, không nới phạm vi ID hay hàm", async (mode) => {
    const llm = new LLMClient({ provider: "mock" });
    const mod = draft("Đọc `payload.repo_url` ở `env.PORT`.");
    mod.specs[0]!.value = "`result.documents`";
    const overview = draft("`docs.service` đọc `payload.repo_url`, trả về `result.documents`.");
    const generate = vi.spyOn(llm, "generate").mockResolvedValueOnce(reply(mod)).mockResolvedValue(reply(overview));
    const { document } = await generateDocumentWithSelfCheck({
      llm, codeMap, docId: "doc_load", docPath: "modules/docs.service.md", targetFilePath: "src/docs.service.ts",
      sourceContent: "listen(env.PORT); read(payload.repo_url); return result.documents;", enableTools: false,
    });
    const base = { llm, repoUrl: "https://github.com/demo/app", branch: "main", commitSha: "bb", maxRetries: 0 };
    const run = () => mode === "full"
      ? generateOverviewDocumentWithSelfCheck({ ...base, moduleDocs: [document], fullCodeMap: codeMap })
      : patchOverviewDocumentWithSelfCheck({
          ...base, changedModuleDocs: [document], scopedCodeMap: codeMap.slice(0, 1), fullRepoCodeMap: codeMap,
          previousOverviewDoc: { ...document, doc_id: "doc_overview", path: "overview.md" },
          diffSummary: { baseCommitSha: "aa", targetCommitSha: "bb", modifiedFiles: ["src/docs.service.ts"],
            addedFiles: [], deletedFiles: [], skippedChangedFiles: [] },
        });
    expect((await run()).usedFallback).toBe(false);
    expect(generate).toHaveBeenCalledTimes(2);
    for (const bad of ["`payload.repo_url()`", "`result.fake`", "`fn_ghost_node`"]) {
      generate.mockResolvedValueOnce(reply(draft(bad)));
      expect((await run()).usedFallback).toBe(true);
    }
    generate.mockResolvedValueOnce(reply({ ...overview, source_node_ids: [mode === "delta" ? "fn_save" : "fn_ghost"] }));
    expect((await run()).usedFallback).toBe(true);
  });
});
