import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildCodeMap,
  filterExistingSourceFiles,
  loadLanguage,
  parseSourceCode,
} from "../src/parser/index.js";

test("callGraph: new ClassName() trong cùng file ưu tiên trỏ đúng constructor", async () => {
  const ctorFile = await parseSourceCode(
    `export class SessionManager {
  revoke(id: string) {
    return id;
  }
  constructor(secret: string) {
    this.revoke(secret);
  }
}

export function bootstrap() {
  return new SessionManager("s");
}
`,
    "src/session.ts"
  );

  const codeMap = buildCodeMap([ctorFile]);
  const bootstrapNode = codeMap.find((n) => n.name === "bootstrap");
  const ctorNode = codeMap.find((n) => n.name === "SessionManager.constructor");
  const revokeNode = codeMap.find((n) => n.name === "SessionManager.revoke");

  assert.ok(bootstrapNode && ctorNode && revokeNode);
  assert.ok(
    bootstrapNode.calls.includes(ctorNode.node_id),
    "new SessionManager() must resolve to SessionManager.constructor"
  );
  assert.ok(
    !bootstrapNode.calls.includes(revokeNode.node_id),
    "new SessionManager() must NOT falsely link to SessionManager.revoke"
  );
});

test("core: gọi loadLanguage song song dùng chung 1 Promise/Language cache", async () => {
  const [langA, langB] = await Promise.all([
    loadLanguage("typescript"),
    loadLanguage("typescript"),
  ]);
  assert.equal(langA, langB);
});

test("scanner: filterExistingSourceFiles chặn path traversal và symlink", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "docgen-scanner-sec-"));
  const outsideFile = path.join(os.tmpdir(), `docgen-outside-${Date.now()}.ts`);
  try {
    await fs.writeFile(outsideFile, "export const secret = 1;\n", "utf-8");
    await fs.mkdir(path.join(tmpRoot, "src"), { recursive: true });
    await fs.writeFile(path.join(tmpRoot, "src", "ok.ts"), "export const ok = 1;\n", "utf-8");

    const candidates = ["src/ok.ts", "../outside.ts", `../${path.basename(outsideFile)}`];
    const symlinkPath = path.join(tmpRoot, "src", "evilLink.ts");
    try {
      await fs.symlink(outsideFile, symlinkPath);
      candidates.push("src/evilLink.ts");
    } catch {
      // Windows không bật Developer Mode có thể trả EPERM khi tạo symlink
    }

    const filtered = await filterExistingSourceFiles(tmpRoot, candidates);
    assert.deepEqual(filtered, ["src/ok.ts"]);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
    await fs.rm(outsideFile, { force: true }).catch(() => undefined);
  }
});
