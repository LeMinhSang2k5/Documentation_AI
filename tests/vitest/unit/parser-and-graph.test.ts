import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  computeModuleImportanceScore,
  groupFilesForDocumentation,
  mergeMultiPartModuleDocs,
  splitBucketByMaxNodes,
  type ModuleGroup,
} from "../../../src/api/jobQueue.js";
import {
  analyzeRepositoryToCodeMap,
  buildCodeMap,
  computeCallGraphPageRank,
  DEFAULT_MAX_SOURCE_FILE_BYTES,
  detectProjectInfo,
  filterExistingSourceFiles,
  findFileConnectedComponents,
  groupFilesByBusinessFeature,
  loadLanguage,
  parseFiles,
  parseRepository,
  parseSourceCode,
  parseSourceFile,
  scanRepositoryFiles,
  SourceFileTooLargeError,
  sortNodesBottomUp,
} from "../../../src/parser/index.js";
import { logger } from "../../../src/utils/logger.js";
import type { CodeMapNode, DocItem, ParsedFile } from "../../../src/types/index.js";

describe("Multi-Language AST Parser & Call Graph (TC-AST-01..07, TC-SEC-03..04)", () => {
  it("TC-AST-01 & TC-AST-02 & TC-AST-03 & TC-AST-05: TypeScript nested fn, import alias, @/ path alias & chống nối giả Map.get()", async () => {
    const tokenFile = await parseSourceCode(
      `export function signToken(userId: string) {
  return "jwt_" + userId;
}`,
      "src/utils/token.ts"
    );

    const storeFile = await parseSourceCode(
      `export class AccountStore {
  get(id: string) {
    return { id };
  }
  findByEmail(email: string) {
    return this.get(email);
  }
}`,
      "src/storage/accountStore.ts"
    );

    const handlerFile = await parseSourceCode(
      `import { signToken as makeToken } from "@/utils/token";
import { AccountStore } from "../storage/accountStore";

export function createLoginHandler(store: AccountStore) {
  const cache = new Map<string, string>();

  const handleLogin = (email: string) => {
    const cached = cache.get(email);
    if (cached) return cached;
    store.findByEmail(email);
    return makeToken(email);
  };

  return { handleLogin };
}`,
      "src/api/loginHandler.ts"
    );

    const codeMap = buildCodeMap([tokenFile, storeFile, handlerFile], {
      pathAliases: { "@/*": ["src/*"] },
    });

    const handleLogin = codeMap.find((n) => n.name === "createLoginHandler.handleLogin");
    const signToken = codeMap.find((n) => n.name === "signToken");
    const storeGet = codeMap.find((n) => n.name === "AccountStore.get");
    const storeFind = codeMap.find((n) => n.name === "AccountStore.findByEmail");

    expect(handleLogin).toBeDefined();
    expect(signToken).toBeDefined();
    expect(storeGet).toBeDefined();
    expect(storeFind).toBeDefined();

    expect(handleLogin!.calls).toContain(signToken!.node_id);
    expect(handleLogin!.calls).toContain(storeFind!.node_id);
    expect(handleLogin!.calls).not.toContain(storeGet!.node_id);
    expect(storeFind!.calls).toContain(storeGet!.node_id);
  });

  it("TC-AST-02: React useCallback & exported API object methods cross-file call chain", async () => {
    const apiFile = await parseSourceCode(
      `export const billingApi = {
  fetchInvoices: async () => {
    return [];
  },
};`,
      "frontend/src/api/billingApi.js"
    );

    const componentFile = await parseSourceCode(
      `import { useCallback } from "react";
import { billingApi } from "../api/billingApi";

export function BillingPanel() {
  const loadData = useCallback(async () => {
    return billingApi.fetchInvoices();
  }, []);
  return <button onClick={loadData}>Load</button>;
}`,
      "frontend/src/components/BillingPanel.jsx"
    );

    const codeMap = buildCodeMap([apiFile, componentFile]);
    const loadData = codeMap.find((n) => n.name === "BillingPanel.loadData");
    const fetchInvoices = codeMap.find((n) => n.name === "billingApi.fetchInvoices");

    expect(loadData).toBeDefined();
    expect(fetchInvoices).toBeDefined();
    expect(loadData!.calls).toContain(fetchInvoices!.node_id);
  });

  it("TC-AST-01 & TC-AST-03: Python, C#, Java, Go đa ngôn ngữ không cần cài SDK", async () => {
    // Python
    const pyService = await parseSourceCode(
      `class PaymentService:
    def validate(self, amount: float) -> bool:
        return amount > 0

    def charge(self, amount: float) -> bool:
        if self.validate(amount):
            return True
        return False
`,
      "app/services/payment.py"
    );
    const pyRoute = await parseSourceCode(
      `from app.services.payment import PaymentService

@app.post("/charge")
def charge_endpoint(amount: float):
    return PaymentService.charge(amount)
`,
      "app/routes/payment_route.py"
    );
    const pyMap = buildCodeMap([pyService, pyRoute]);
    const pyValidate = pyMap.find((n) => n.name === "PaymentService.validate");
    const pyCharge = pyMap.find((n) => n.name === "PaymentService.charge");
    const pyEndpoint = pyMap.find((n) => n.name === "charge_endpoint");
    expect(pyCharge?.calls).toContain(pyValidate?.node_id);
    expect(pyEndpoint?.calls).toContain(pyCharge?.node_id);

    // C#
    const csFile = await parseSourceCode(
      `namespace App.Services {
  public class OrderService {
    public void CreateOrder() {
      SaveOrder();
    }
    private void SaveOrder() {}
  }
}`,
      "Services/OrderService.cs"
    );
    const csMap = buildCodeMap([csFile]);
    const csCreate = csMap.find((n) => n.name.includes("CreateOrder"));
    const csSave = csMap.find((n) => n.name.includes("SaveOrder"));
    expect(csCreate?.calls).toContain(csSave?.node_id);

    // Go (generic adapter)
    const goFile = await parseSourceCode(
      `package main
func helper() int { return 1 }
func main() { helper() }`,
      "cmd/main.go"
    );
    const goMap = buildCodeMap([goFile]);
    const goMain = goMap.find((n) => n.name === "main");
    const goHelper = goMap.find((n) => n.name === "helper");
    expect(goMain?.calls).toContain(goHelper?.node_id);
  });

  it("TC-AST-03 (Java Adapter & Local Var Typing): Java Spring Boot import resolution, field injection & local variable type tracking", async () => {
    const tokenService = await parseSourceCode(
      `package com.app.security;

public class TokenProvider {
    public String issue(String email) {
        return "tok_" + email;
    }
}`,
      "backend/src/main/java/com/app/security/TokenProvider.java"
    );

    const authService = await parseSourceCode(
      `package com.app.services;

import com.app.security.TokenProvider;

@Service
public class AuthService {
    public String authenticate(String email) {
        var provider = new TokenProvider();
        return provider.issue(email);
    }
}`,
      "backend/src/main/java/com/app/services/AuthService.java"
    );

    const authController = await parseSourceCode(
      `package com.app.controllers;

import com.app.services.AuthService;

@RestController
public class AuthController {
    private final AuthService authService;

    public AuthController(AuthService authService) {
        this.authService = authService;
    }

    public String login(String email) {
        return this.authService.authenticate(email);
    }
}`,
      "backend/src/main/java/com/app/controllers/AuthController.java"
    );

    expect(authController.language).toBe("java");
    const javaMap = buildCodeMap([tokenService, authService, authController]);
    const loginNode = javaMap.find((n) => n.name === "AuthController.login");
    const authNode = javaMap.find((n) => n.name === "AuthService.authenticate");
    const issueNode = javaMap.find((n) => n.name === "TokenProvider.issue");

    expect(loginNode && authNode && issueNode).toBeTruthy();
    expect(loginNode!.calls).toContain(authNode!.node_id);
    expect(authNode!.calls).toContain(issueNode!.node_id);

    // Kiểm tra suy luận kiểu biến cục bộ TypeScript (`const svc = new BillingEngine()`)
    const engineFile = await parseSourceCode(
      `export class BillingEngine {
  executeCharge(amount: number) { return amount; }
}`,
      "src/billingEngine.ts"
    );
    const callerFile = await parseSourceCode(
      `import { BillingEngine } from "./billingEngine";
export function runBilling(amount: number) {
  const svc = new BillingEngine();
  return svc.executeCharge(amount);
}`,
      "src/runBilling.ts"
    );
    const tsMap = buildCodeMap([engineFile, callerFile]);
    const runBilling = tsMap.find((n) => n.name === "runBilling");
    const execCharge = tsMap.find((n) => n.name === "BillingEngine.executeCharge");
    expect(runBilling?.calls).toContain(execCharge?.node_id);
  });

  it("TC-AST-04: new ClassName() ưu tiên trỏ đúng constructor, không trỏ nhầm method khác cùng class", async () => {
    const file = await parseSourceCode(
      `export class TokenVault {
  revoke(id: string) {
    return id;
  }
  constructor(secret: string) {
    this.revoke(secret);
  }
}

export function initVault() {
  return new TokenVault("s");
}`,
      "src/vault.ts"
    );

    const codeMap = buildCodeMap([file]);
    const initFn = codeMap.find((n) => n.name === "initVault");
    const ctorFn = codeMap.find((n) => n.name === "TokenVault.constructor");
    const revokeFn = codeMap.find((n) => n.name === "TokenVault.revoke");

    expect(initFn && ctorFn && revokeFn).toBeTruthy();
    expect(initFn!.calls).toContain(ctorFn!.node_id);
    expect(initFn!.calls).not.toContain(revokeFn!.node_id);
  });

  it("TC-AST-07: loadLanguage gọi song song dùng chung 1 WASM Language instance đã cache", async () => {
    const [langA, langB] = await Promise.all([
      loadLanguage("typescript"),
      loadLanguage("typescript"),
    ]);
    expect(langA).toBe(langB);
  });

  it("TC-AST-06 & TC-SEC-03 & TC-SEC-04 & TC-UAT-06: Scanner chặn Path Traversal/Symlink, detectProjectInfo & changed_files giữ fullCodeMap", async () => {
    const tmpRepo = await fs.mkdtemp(path.join(os.tmpdir(), "docgen-repo-unit-"));
    const outsideFile = path.join(os.tmpdir(), `docgen-outside-${Date.now()}.ts`);
    try {
      await fs.writeFile(outsideFile, "export const secret = 42;\n", "utf-8");
      await fs.mkdir(path.join(tmpRepo, "src"), { recursive: true });
      await fs.writeFile(
        path.join(tmpRepo, "package.json"),
        JSON.stringify({ dependencies: { express: "^4.21.0" } }),
        "utf-8"
      );
      await fs.writeFile(
        path.join(tmpRepo, "tsconfig.json"),
        JSON.stringify({ compilerOptions: { paths: { "@/*": ["src/*"] } } }),
        "utf-8"
      );
      await fs.writeFile(
        path.join(tmpRepo, "src", "helper.ts"),
        "export function calcTotal(a: number, b: number) { return a + b; }\n",
        "utf-8"
      );
      await fs.writeFile(
        path.join(tmpRepo, "src", "service.ts"),
        'import { calcTotal } from "@/helper";\nexport function runOrder() { return calcTotal(1, 2); }\n',
        "utf-8"
      );

      // Kiểm tra lớp bảo vệ Scanner (chặn Path Traversal & Symlink)
      const candidates = ["src/service.ts", "../outside.ts", `../${path.basename(outsideFile)}`];
      try {
        await fs.symlink(outsideFile, path.join(tmpRepo, "src", "evilLink.ts"));
        candidates.push("src/evilLink.ts");
      } catch {
        // Trên Windows chưa bật Developer Mode có thể ném lỗi EPERM khi tạo symlink
      }
      const safeFiles = await filterExistingSourceFiles(tmpRepo, candidates);
      expect(safeFiles).toEqual(["src/service.ts"]);

      // Kiểm tra tự động nhận diện ngôn ngữ, framework và path alias
      const projectInfo = await detectProjectInfo(tmpRepo, ["src/helper.ts", "src/service.ts"]);
      expect(projectInfo.primary_language).toBe("typescript");
      expect(projectInfo.frameworks).toContain("Express");
      expect(projectInfo.path_aliases["@/*"]).toEqual(["src/*"]);

      // Kiểm tra chế độ cập nhật cục bộ changed_files vẫn giữ đủ cạnh gọi chéo file qua fullCodeMap
      const incremental = await analyzeRepositoryToCodeMap(tmpRepo, ["src/service.ts"]);
      expect(incremental.parsedFiles.map((f) => f.file_path)).toEqual(["src/service.ts"]);
      expect(incremental.fullCodeMap.length).toBeGreaterThanOrEqual(2);
      const runOrderNode = incremental.codeMap.find((n) => n.name === "runOrder");
      const calcNode = incremental.fullCodeMap.find((n) => n.name === "calcTotal");
      expect(runOrderNode?.calls).toContain(calcNode?.node_id);

      // Kiểm tra parseFiles & parseRepository facade
      const parsedSubset = await parseFiles(tmpRepo, ["src/helper.ts"]);
      expect(parsedSubset).toHaveLength(1);
      const parsedAll = await parseRepository(tmpRepo);
      expect(parsedAll.length).toBeGreaterThanOrEqual(2);
    } finally {
      await fs.rm(tmpRepo, { recursive: true, force: true }).catch(() => undefined);
      await fs.rm(outsideFile, { force: true }).catch(() => undefined);
    }
  });

  it("SEC-03: Chặn file nguồn vượt ngưỡng kích thước (mặc định 1 MB) tại scanner & astReader kèm logger.warn", async () => {
    expect(DEFAULT_MAX_SOURCE_FILE_BYTES).toBe(1024 * 1024);

    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const tmpRepo = await fs.mkdtemp(path.join(os.tmpdir(), "docgen-oversized-"));
    try {
      await fs.mkdir(path.join(tmpRepo, "src"), { recursive: true });
      await fs.writeFile(
        path.join(tmpRepo, "src", "normal.ts"),
        "export function safeFn() { return 1; }\n",
        "utf-8"
      );
      // Tạo file > 1 MB mô phỏng file bundle/minified khổng lồ
      const oversizedPayload = `export const big = "${"a".repeat(DEFAULT_MAX_SOURCE_FILE_BYTES + 1024)}";\n`;
      await fs.writeFile(path.join(tmpRepo, "src", "hugeBundle.ts"), oversizedPayload, "utf-8");

      // 1. scanRepositoryFiles tự bỏ qua file > 1 MB và ghi cảnh báo
      const scanned = await scanRepositoryFiles(tmpRepo);
      expect(scanned).toEqual(["src/normal.ts"]);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringMatching(/oversized source file/i),
        expect.objectContaining({ file_path: "src/hugeBundle.ts" })
      );

      // 2. filterExistingSourceFiles cũng bỏ qua file > 1 MB trong changed_files
      const filtered = await filterExistingSourceFiles(tmpRepo, [
        "src/normal.ts",
        "src/hugeBundle.ts",
      ]);
      expect(filtered).toEqual(["src/normal.ts"]);

      // 3. Gọi trực tiếp parseSourceFile / parseSourceCode bị chặn bằng SourceFileTooLargeError trước khi parse WASM
      await expect(parseSourceFile(tmpRepo, "src/hugeBundle.ts")).rejects.toBeInstanceOf(
        SourceFileTooLargeError
      );
      await expect(
        parseSourceCode("export const x = '1234567890';", "src/inlineBig.ts", { maxFileBytes: 10 })
      ).rejects.toBeInstanceOf(SourceFileTooLargeError);

      // 4. analyzeRepositoryToCodeMap bỏ qua file quá lớn mà vẫn trích xuất bình thường file hợp lệ
      const analysis = await analyzeRepositoryToCodeMap(tmpRepo);
      expect(analysis.parsedFiles.map((f) => f.file_path)).toEqual(["src/normal.ts"]);
      expect(analysis.codeMap.some((n) => n.name === "safeFn")).toBe(true);
    } finally {
      warnSpy.mockRestore();
      await fs.rm(tmpRepo, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("Phủ nhánh sâu cho TypeScript (Express routes, JSX, class arrow/static, namespace/default import, switch/try/while) & Python/C#/Java", async () => {
    const widgetFile = await parseSourceCode(
      `export default function SummaryCard({ total }: { total: number }) {
  return <div>{total}</div>;
}`,
      "src/components/SummaryCard.tsx"
    );
    const nsHelperFile = await parseSourceCode(
      `export function formatMoney(v: number) { return String(v); }`,
      "src/utils/money.ts"
    );
    const routerFile = await parseSourceCode(
      `import express from "express";
import * as money from "../utils/money";
import SummaryCard from "../components/SummaryCard";

export class ReportController {
  private prefix = "RPT";
  static buildTag = (code: number) => {
    let i = 0;
    while (i < code) { i++; }
    do { i--; } while (i > 0);
    switch (code) {
      case 1: return "A";
      case 2: return "B";
      default: return "Z";
    }
  };

  render(amount?: number) {
    try {
      const safe = amount ?? 0;
      const formatted = money.formatMoney(safe);
      const inner = () => { if (safe > 1) return 2; return 1; };
      inner();
      return <SummaryCard total={Number(formatted)} />;
    } catch {
      return null;
    }
  }
}

export function registerRoutes(app: ReturnType<typeof express>) {
  const ctrl = new ReportController();
  app.get("/report", (_req, res) => {
    res.json(ctrl.render(10));
  });
}`,
      "src/api/reportRouter.tsx"
    );

    const tsMap = buildCodeMap([widgetFile, nsHelperFile, routerFile]);
    const renderNode = tsMap.find((n) => n.name === "ReportController.render");
    const moneyNode = tsMap.find((n) => n.name === "formatMoney");
    const cardNode = tsMap.find((n) => n.name === "SummaryCard");
    expect(renderNode?.calls).toContain(moneyNode?.node_id);
    expect(renderNode?.calls).toContain(cardNode?.node_id);

    // Kiểm tra độ phức tạp của static arrow với while/do/switch (không tính default)
    const buildTagFn = routerFile.functions.find((f) => f.name.includes("buildTag"));
    expect(buildTagFn?.cyclomatic_complexity).toBeGreaterThanOrEqual(5);
    // Kiểm tra render không đếm trùng nhánh `if` bên trong closure `inner`
    const renderFn = routerFile.functions.find((f) => f.name === "ReportController.render");
    expect(renderFn?.cyclomatic_complexity).toBe(3); // base(1) + ??(1) + catch(1)

    // Python: relative import, alias import, async def, list comprehension filter
    const pySub = await parseSourceCode(
      `async def fetch_item(x):
    return [i for i in range(x) if i > 0]`,
      "pkg/sub.py"
    );
    const pyMain = await parseSourceCode(
      `import pkg.sub as sub_mod
from .sub import fetch_item as get_item

async def run_job(n):
    a = await get_item(n)
    b = await sub_mod.fetch_item(n)
    return a or b`,
      "pkg/runner.py"
    );
    const pyMap = buildCodeMap([pySub, pyMain]);
    const pyRun = pyMap.find((n) => n.name === "run_job");
    const pyFetch = pyMap.find((n) => n.name === "fetch_item");
    expect(pyRun?.calls).toContain(pyFetch?.node_id);

    // C#: using directive, constructor, foreach, switch/case, new object
    const csRepo = await parseSourceCode(
      `using System.Collections.Generic;
namespace Shop.Data {
  public class ItemRepo {
    public ItemRepo() {}
    public int CountValid(int[] items) {
      int total = 0;
      foreach (var item in items) {
        switch (item) {
          case 1: total += 1; break;
          default: break;
        }
      }
      return total;
    }
  }
}`,
      "Shop/Data/ItemRepo.cs"
    );
    const csSvc = await parseSourceCode(
      `using Shop.Data;
namespace Shop.Services {
  public class ItemService {
    public int Run(int[] items) {
      var repo = new ItemRepo();
      return repo.CountValid(items);
    }
  }
}`,
      "Shop/Services/ItemService.cs"
    );
    const csMap = buildCodeMap([csRepo, csSvc]);
    const csRun = csMap.find((n) => n.name.includes("Run"));
    const csCount = csMap.find((n) => n.name.includes("CountValid"));
    const csCtor = csMap.find((n) => n.name.includes("ItemRepo.constructor"));
    expect(csCtor).toBeDefined();
    expect(csRun?.calls).toContain(csCount?.node_id);
  });
});

describe("Cyclomatic Complexity, PageRank, Connected Components & Batch Planner (TC-GRP-01..05)", () => {
  it("TC-GRP-01: Cyclomatic Complexity từ AST phân biệt hàm ngắn nhiều nhánh với hàm dài tuyến tính (TS, Python, Java)", async () => {
    const tsFile = await parseSourceCode(
      `export function shortComplex(items: number[], flag: boolean): number {
  if (!flag || items.length === 0) return 0;
  let total = 0;
  for (const x of items) {
    total += x > 0 && flag ? x : 0;
  }
  return total;
}

export function longLinear(a: number, b: number): number {
  const v1 = a + 1;
  const v2 = b + 2;
  const v3 = v1 + v2;
  const v4 = v3 * 2;
  const v5 = v4 - 1;
  const v6 = v5 + 10;
  const v7 = v6 * 3;
  const v8 = v7 - 4;
  const v9 = v8 + 5;
  const v10 = v9 + 6;
  return v10;
}`,
      "src/pricing.ts"
    );

    const complexFn = tsFile.functions.find((f) => f.name === "shortComplex");
    const linearFn = tsFile.functions.find((f) => f.name === "longLinear");
    expect(complexFn?.cyclomatic_complexity).toBeGreaterThanOrEqual(5);
    expect(linearFn?.cyclomatic_complexity).toBe(1);

    const pyFile = await parseSourceCode(
      `def evaluate(items, active):
    if not active and len(items) == 0:
        return 0
    elif active:
        for item in items:
            try:
                if item > 10:
                    return item
            except ValueError:
                return -1
    return 1`,
      "app/evaluator.py"
    );
    expect(pyFile.functions[0]?.cyclomatic_complexity).toBeGreaterThanOrEqual(6);

    const javaFile = await parseSourceCode(
      `public class OrderValidator {
    public boolean validate(int status, boolean vip) {
        if (status < 0 || status > 5) {
            return false;
        }
        switch (status) {
            case 1: return true;
            case 2: return vip;
            default: return false;
        }
    }
}`,
      "src/main/java/com/app/OrderValidator.java"
    );
    const javaFn = javaFile.functions.find(
      (f) => f.name === "OrderValidator.validate" || f.name === "validate"
    );
    expect(javaFn?.cyclomatic_complexity).toBeGreaterThanOrEqual(5);
  });

  it("TC-GRP-02: PageRank + computeModuleImportanceScore xếp Module Core cao hơn Module Util tự gọi nội bộ", () => {
    const codeMap: CodeMapNode[] = [
      { node_id: "fn_m1", name: "handleA", file_path: "src/m1.ts", start_line: 1, end_line: 5, calls: ["fn_core"] },
      { node_id: "fn_m2", name: "handleB", file_path: "src/m2.ts", start_line: 1, end_line: 5, calls: ["fn_core"] },
      { node_id: "fn_m3", name: "handleC", file_path: "src/m3.ts", start_line: 1, end_line: 5, calls: ["fn_core"] },
      { node_id: "fn_core", name: "processCore", file_path: "src/core.ts", start_line: 1, end_line: 10, calls: [] },
      { node_id: "fn_u1", name: "utilA", file_path: "src/util.ts", start_line: 1, end_line: 25, calls: ["fn_u2"] },
      { node_id: "fn_u2", name: "utilB", file_path: "src/util.ts", start_line: 26, end_line: 50, calls: ["fn_u1"] },
    ];

    const pageRanks = computeCallGraphPageRank(codeMap);
    const rankSum = [...pageRanks.values()].reduce((acc, v) => acc + v, 0);
    expect(Math.abs(rankSum - 1)).toBeLessThan(1e-3);
    expect(pageRanks.get("fn_core")!).toBeGreaterThan(pageRanks.get("fn_m1")!);

    const complexityMap = new Map<string, number>([
      ["src/core.ts:1:10:processCore", 5],
      ["src/util.ts:1:25:utilA", 1],
      ["src/util.ts:26:50:utilB", 1],
    ]);

    const coreScore = computeModuleImportanceScore(
      codeMap.filter((n) => n.file_path === "src/core.ts"),
      codeMap,
      pageRanks,
      complexityMap
    );
    const utilScore = computeModuleImportanceScore(
      codeMap.filter((n) => n.file_path === "src/util.ts"),
      codeMap,
      pageRanks,
      complexityMap
    );
    expect(coreScore).toBeGreaterThan(utilScore);
  });

  it("TC-GRP-03: Connected Components gom file khác Domain Stem nhưng liên kết chặt & loại hub dùng chung", async () => {
    const checkoutFile = await parseSourceCode(
      `import { chargeCard } from "../integrations/stripeGateway";
import { buildInvoice } from "../documents/invoiceBuilder";
export function runCheckout(amount: number) {
  chargeCard(amount);
  return buildInvoice(amount);
}`,
      "src/flows/checkout.ts"
    );
    const stripeFile = await parseSourceCode(
      `export function chargeCard(amount: number) { return amount > 0; }`,
      "src/integrations/stripeGateway.ts"
    );
    const invoiceFile = await parseSourceCode(
      `export function buildInvoice(amount: number) { return { total: amount }; }`,
      "src/documents/invoiceBuilder.ts"
    );
    const standaloneFile = await parseSourceCode(
      `export function getHealth() { return "ok"; }`,
      "src/ops/healthCheck.ts"
    );

    const files: ParsedFile[] = [checkoutFile, stripeFile, invoiceFile, standaloneFile];
    const codeMap = buildCodeMap(files);
    const grouped = groupFilesByBusinessFeature(files, codeMap, (fp) => fp.split("/")[1] ?? "root");

    const checkoutBucket = [...grouped.entries()].find(([, list]) =>
      list.some((f) => f.file_path === "src/flows/checkout.ts")
    );
    expect(checkoutBucket).toBeDefined();
    const clusterPaths = new Set(checkoutBucket![1].map((f) => f.file_path));
    expect(clusterPaths.has("src/integrations/stripeGateway.ts")).toBe(true);
    expect(clusterPaths.has("src/documents/invoiceBuilder.ts")).toBe(true);
    expect(clusterPaths.has("src/ops/healthCheck.ts")).toBe(false);

    // Kiểm tra tách file tiện ích dùng chung (hub) không làm gộp nhầm các cụm tính năng khác nhau
    const hubCodeMap: CodeMapNode[] = [
      { node_id: "fn_log", name: "log", file_path: "src/logger.ts", start_line: 1, end_line: 3, calls: [] },
      { node_id: "fn_a1", name: "a1", file_path: "src/a1.ts", start_line: 1, end_line: 3, calls: ["fn_a2", "fn_log"] },
      { node_id: "fn_a2", name: "a2", file_path: "src/a2.ts", start_line: 1, end_line: 3, calls: ["fn_log"] },
      { node_id: "fn_b1", name: "b1", file_path: "src/b1.ts", start_line: 1, end_line: 3, calls: ["fn_b2", "fn_log"] },
      { node_id: "fn_b2", name: "b2", file_path: "src/b2.ts", start_line: 1, end_line: 3, calls: ["fn_log"] },
      { node_id: "fn_c1", name: "c1", file_path: "src/c1.ts", start_line: 1, end_line: 3, calls: ["fn_log"] },
    ];
    const components = findFileConnectedComponents(
      ["src/logger.ts", "src/a1.ts", "src/a2.ts", "src/b1.ts", "src/b2.ts", "src/c1.ts"],
      hubCodeMap
    );
    const compWithA1 = components.find((c) => c.includes("src/a1.ts"));
    expect(compWithA1).toEqual(["src/a1.ts", "src/a2.ts"]);
  });

  it("TC-GRP-04 & TC-GRP-05: Batching <= 60 nodes, Round-Robin selection & Map-Reduce gộp nhiều phần thành 1 DocItem", () => {
    const bigFile: ParsedFile = {
      file_path: "src/bigModule.ts",
      language: "typescript",
      has_syntax_error: false,
      imports: [],
      functions: [],
    };
    const nodes: CodeMapNode[] = Array.from({ length: 135 }, (_, idx) => ({
      node_id: `fn_big_${idx + 1}`,
      name: `fn_${idx + 1}`,
      file_path: "src/bigModule.ts",
      start_line: idx * 3 + 1,
      end_line: idx * 3 + 3,
      calls: [],
    }));

    const batches = splitBucketByMaxNodes("Feature: Big", [bigFile], nodes, 60);
    expect(batches).toHaveLength(3);
    expect(batches.every((b) => b.nodes.length <= 60)).toBe(true);

    const mockEntries: Array<{ group: ModuleGroup; doc: DocItem }> = batches.map((group, idx) => ({
      group,
      doc: {
        doc_id: group.docId,
        title: `Big Part ${idx + 1}`,
        path: group.docPath,
        specs: [{ key: "Mục đích", value: `Phần ${idx + 1}` }],
        markdown: `Nội dung phần ${idx + 1}`,
        mermaid_diagram:
          idx === 1 ? 'flowchart TD\n  A["Start"] --> B["Middle"] --> C["End"]' : null,
        source_node_ids: group.nodes.map((n) => n.node_id),
      },
    }));

    const merged = mergeMultiPartModuleDocs(mockEntries);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.source_node_ids).toHaveLength(135);
    expect(merged[0]!.mermaid_diagram).toContain('B["Middle"]');

    // Kiểm tra groupFilesForDocumentation (> 6 file) dùng PageRank + Complexity + chọn Round-Robin
    const manyFiles: ParsedFile[] = Array.from({ length: 8 }, (_, idx) => ({
      file_path: `src/mod${idx}/service.ts`,
      language: "typescript",
      has_syntax_error: false,
      imports: [],
      functions: [
        {
          name: `run${idx}`,
          kind: "function",
          start_line: 1,
          end_line: 10,
          params: [],
          is_exported: true,
          raw_calls: [],
          cyclomatic_complexity: idx === 0 ? 7 : 1,
        },
      ],
    }));
    const manyNodes: CodeMapNode[] = manyFiles.map((f, idx) => ({
      node_id: `fn_mod_${idx}`,
      name: `run${idx}`,
      file_path: f.file_path,
      start_line: 1,
      end_line: 10,
      calls: idx > 0 ? ["fn_mod_0"] : [],
    }));

    const planned = groupFilesForDocumentation(manyFiles, manyNodes, 3, 60);
    expect(planned).toHaveLength(3);
    expect(planned[0]!.files.some((f) => f.file_path === "src/mod0/service.ts")).toBe(true);
  });

  it("TC-GRP-06: sortNodesBottomUp sắp xếp hàm lá -> hàm gọi và chặn vòng lặp khi gặp đệ quy", () => {
    // 1. Đồ thị không chu trình: controller -> service -> helper (leaf)
    const acyclicMap: CodeMapNode[] = [
      { node_id: "fn_ctrl", name: "handle", file_path: "src/ctrl.ts", start_line: 1, end_line: 10, calls: ["fn_svc"] },
      { node_id: "fn_svc", name: "run", file_path: "src/svc.ts", start_line: 1, end_line: 10, calls: ["fn_leaf"] },
      { node_id: "fn_leaf", name: "format", file_path: "src/util.ts", start_line: 1, end_line: 5, calls: [] },
    ];
    const acyclicOrder = sortNodesBottomUp(acyclicMap);
    expect(acyclicOrder.leafNodeIds).toEqual(["fn_leaf"]);
    expect(acyclicOrder.orderedNodeIds).toEqual(["fn_leaf", "fn_svc", "fn_ctrl"]);
    expect(acyclicOrder.detectedCycles).toHaveLength(0);

    // 2. Đệ quy trực tiếp (A -> A) + đệ quy tương hỗ (B -> C -> B) + hàm cha (fn_0_entry xếp trước theo ABC) gọi vào chu trình
    const cyclicMap: CodeMapNode[] = [
      { node_id: "fn_0_entry", name: "entry", file_path: "src/entry.ts", start_line: 1, end_line: 8, calls: ["fn_b"] },
      { node_id: "fn_b", name: "ping", file_path: "src/rec.ts", start_line: 1, end_line: 5, calls: ["fn_c"] },
      { node_id: "fn_c", name: "pong", file_path: "src/rec.ts", start_line: 6, end_line: 10, calls: ["fn_b", "fn_a"] },
      { node_id: "fn_a", name: "factorial", file_path: "src/math.ts", start_line: 1, end_line: 5, calls: ["fn_a"] },
    ];
    const cyclicOrder = sortNodesBottomUp(cyclicMap);

    // Không bị treo và đủ đúng 4 node không trùng lặp
    expect(cyclicOrder.orderedNodeIds).toHaveLength(4);
    expect(new Set(cyclicOrder.orderedNodeIds).size).toBe(4);
    // fn_a (chỉ tự gọi chính nó, không phụ thuộc node khác) phải được xử lý trước fn_c và fn_0_entry
    expect(cyclicOrder.orderedNodeIds.indexOf("fn_a")).toBeLessThan(
      cyclicOrder.orderedNodeIds.indexOf("fn_c")
    );
    // fn_0_entry (gọi vào chu trình) phải nằm sau cả fn_b và fn_c dù đứng đầu theo bảng chữ cái
    expect(cyclicOrder.orderedNodeIds.indexOf("fn_0_entry")).toBeGreaterThan(
      cyclicOrder.orderedNodeIds.indexOf("fn_b")
    );
    expect(cyclicOrder.orderedNodeIds.indexOf("fn_0_entry")).toBeGreaterThan(
      cyclicOrder.orderedNodeIds.indexOf("fn_c")
    );
    // Phải ghi nhận ít nhất 2 chu trình (tự đệ quy fn_a và vòng fn_b <-> fn_c)
    expect(cyclicOrder.detectedCycles.length).toBeGreaterThanOrEqual(2);
    expect(cyclicOrder.detectedCycles.some((c) => c[0] === "fn_a" && c[1] === "fn_a")).toBe(true);
    expect(
      cyclicOrder.detectedCycles.some((c) => c.includes("fn_b") && c.includes("fn_c"))
    ).toBe(true);

    // 3. Đồ thị rỗng
    expect(sortNodesBottomUp([])).toEqual({
      orderedNodeIds: [],
      leafNodeIds: [],
      detectedCycles: [],
    });
  });

  it("TC-W5-01: Xử lý ca biên Tuần 5 — hàm trùng tên ở 2 file khác nhau và file mã nguồn rỗng", async () => {
    // 1. Hai file khác nhau cùng khai báo hàm `formatAmount`
    const billingFile = await parseSourceCode(
      `export function formatAmount(val: number) { return val.toFixed(2); }`,
      "src/billing/format.ts"
    );
    const reportFile = await parseSourceCode(
      `export function formatAmount(val: number) { return String(val); }`,
      "src/report/format.ts"
    );
    const explicitCaller = await parseSourceCode(
      `import { formatAmount } from "../billing/format";
export function buildInvoice(total: number) {
  return formatAmount(total);
}`,
      "src/services/invoice.ts"
    );
    const ambiguousCaller = await parseSourceCode(
      `export function unknownCall(total: number) {
  return formatAmount(total);
}`,
      "src/services/ambiguous.ts"
    );

    const codeMap = buildCodeMap([billingFile, reportFile, explicitCaller, ambiguousCaller]);
    const billingFmt = codeMap.find((n) => n.file_path === "src/billing/format.ts" && n.name === "formatAmount");
    const reportFmt = codeMap.find((n) => n.file_path === "src/report/format.ts" && n.name === "formatAmount");
    const invoiceNode = codeMap.find((n) => n.name === "buildInvoice");
    const ambiguousNode = codeMap.find((n) => n.name === "unknownCall");

    expect(billingFmt).toBeDefined();
    expect(reportFmt).toBeDefined();
    // Hai hàm trùng tên ở 2 file khác nhau phải có node_id tách biệt hoàn toàn
    expect(billingFmt!.node_id).not.toBe(reportFmt!.node_id);
    // File có import tường minh phải nối đúng sang billing, không nối nhầm sang report
    expect(invoiceNode!.calls).toContain(billingFmt!.node_id);
    expect(invoiceNode!.calls).not.toContain(reportFmt!.node_id);
    // File gọi tên trùng nhưng không import thì không được nối bừa sang bất kỳ file nào
    expect(ambiguousNode!.calls).toEqual([]);

    // 2. File mã nguồn rỗng & chỉ có comment/khoảng trắng phải không crash
    const emptyParsed = await parseSourceCode("", "src/empty.ts");
    expect(emptyParsed.has_syntax_error).toBe(false);
    expect(emptyParsed.functions).toEqual([]);

    const commentOnlyParsed = await parseSourceCode("   \n// only a comment\n  ", "src/commentOnly.ts");
    expect(commentOnlyParsed.has_syntax_error).toBe(false);
    expect(commentOnlyParsed.functions).toEqual([]);

    const tmpRepo = await fs.mkdtemp(path.join(os.tmpdir(), "docgen-empty-file-"));
    try {
      await fs.mkdir(path.join(tmpRepo, "src"), { recursive: true });
      await fs.writeFile(path.join(tmpRepo, "src", "empty.ts"), "", "utf-8");
      await fs.writeFile(
        path.join(tmpRepo, "src", "real.ts"),
        "export function ping() { return 'pong'; }\n",
        "utf-8"
      );
      const repoRes = await analyzeRepositoryToCodeMap(tmpRepo);
      expect(repoRes.parsedFiles).toHaveLength(2);
      expect(repoRes.codeMap).toHaveLength(1);
      expect(repoRes.codeMap[0]!.name).toBe("ping");
    } finally {
      await fs.rm(tmpRepo, { recursive: true, force: true });
    }
  });
});
