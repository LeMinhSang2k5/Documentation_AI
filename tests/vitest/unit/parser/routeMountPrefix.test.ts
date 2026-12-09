import { describe, expect, it } from "vitest";
import { buildCodeMap, parseSourceCode } from "../../../../src/parser/index.js";

describe("Express/Sub-Router Mount-Prefix Resolution (buildCodeMap)", () => {
  it("tự động ghép prefix từ app.use('/api/projects', projectsRouter) và giữ nguyên calls middleware", async () => {
    const authFile = await parseSourceCode(
      `export function requireAuth(req, res, next) {
  return next();
}
`,
      "server/middleware/auth.js"
    );

    const projectsFile = await parseSourceCode(
      `const express = require("express");
const { requireAuth } = require("../middleware/auth");
const router = express.Router();

router.use(requireAuth);

router.get("/", (req, res) => {
  return res.json([]);
});

router.post("/", (req, res) => {
  return res.status(201).json({});
});

router.delete("/:id", (req, res) => {
  return res.status(204).end();
});

module.exports = router;
`,
      "server/routes/projects.js"
    );

    const serverFile = await parseSourceCode(
      `const express = require("express");
const projectsRouter = require("./routes/projects");
const app = express();

app.use("/api/projects", projectsRouter);
`,
      "server/index.js"
    );

    const codeMap = buildCodeMap([authFile, projectsFile, serverFile]);

    const authNode = codeMap.find((n) => n.name === "requireAuth");
    const getNode = codeMap.find((n) => n.name === "GET /api/projects");
    const postNode = codeMap.find((n) => n.name === "POST /api/projects");
    const deleteNode = codeMap.find((n) => n.name === "DELETE /api/projects/:id");

    expect(authNode).toBeDefined();
    expect(getNode).toBeDefined();
    expect(postNode).toBeDefined();
    expect(deleteNode).toBeDefined();

    expect(getNode?.node_id).toBe("fn_server_routes_projects_get_api_projects");
    expect(deleteNode?.node_id).toBe("fn_server_routes_projects_delete_api_projects_id");
    expect(getNode?.calls).toContain(authNode!.node_id);

    // Không làm thay đổi (mutate) dữ liệu ParsedFile đầu vào
    expect(projectsFile.functions.some((f) => f.name === "GET /")).toBe(true);
  });

  it("không gắn nhầm prefix vào file middleware khi viết app.use('/api/projects', requireAuth, projectsRouter)", async () => {
    const authFile = await parseSourceCode(
      `import express from "express";
const router = express.Router();
export function requireAuth(req, res, next) {
  next();
}
router.post("/login", (req, res) => res.json({ ok: true }));
export default router;
`,
      "server/routes/auth.ts"
    );

    const projectsFile = await parseSourceCode(
      `import express from "express";
const router = express.Router();
router.get("/", (req, res) => res.json([]));
export default router;
`,
      "server/routes/projects.ts"
    );

    const appFile = await parseSourceCode(
      `import express from "express";
import authRouter, { requireAuth } from "./routes/auth.js";
import projectsRouter from "./routes/projects.js";
const app = express();

app.use("/api/auth", authRouter);
app.use("/api/projects", requireAuth, projectsRouter);
`,
      "server/app.ts"
    );

    const codeMap = buildCodeMap([authFile, projectsFile, appFile]);

    expect(codeMap.some((n) => n.name === "POST /api/auth/login")).toBe(true);
    expect(codeMap.some((n) => n.name === "GET /api/projects")).toBe(true);
    expect(codeMap.some((n) => n.name === "POST /api/projects/login")).toBe(false);
  });

  it("hỗ trợ sub-router lồng nhiều tầng kể cả file aggregator không chứa hàm nào", async () => {
    const projectsFile = await parseSourceCode(
      `const express = require("express");
const router = express.Router();
router.get("/", (req, res) => res.json([]));
router.get("/:id", (req, res) => res.json({}));
module.exports = router;
`,
      "server/routes/v1/projects.js"
    );

    const v1IndexFile = await parseSourceCode(
      `const express = require("express");
const projectsRouter = require("./projects");
const router = express.Router();
router.use("/projects", projectsRouter);
module.exports = router;
`,
      "server/routes/v1/index.js"
    );

    const apiIndexFile = await parseSourceCode(
      `const express = require("express");
const v1Router = require("./v1");
const router = express.Router();
router.use("/v1", v1Router);
module.exports = router;
`,
      "server/routes/index.js"
    );

    const serverFile = await parseSourceCode(
      `const express = require("express");
const apiRouter = require("./routes");
const app = express();
app.use("/api", apiRouter);
`,
      "server/index.js"
    );

    const codeMap = buildCodeMap([projectsFile, v1IndexFile, apiIndexFile, serverFile]);

    expect(codeMap.some((n) => n.name === "GET /api/v1/projects")).toBe(true);
    expect(codeMap.some((n) => n.name === "GET /api/v1/projects/:id")).toBe(true);
  });

  it("hỗ trợ inline require, router factory function và biến cục bộ giữ kết quả factory", async () => {
    const tasksFile = await parseSourceCode(
      `const express = require("express");
const router = express.Router();
router.post("/", (req, res) => res.json({ created: true }));
module.exports = router;
`,
      "server/routes/tasks.js"
    );

    const docsRouterFile = await parseSourceCode(
      `import { Router } from "express";
export function createDocsRouter() {
  const router = Router();
  router.get("/", (req, res) => res.json({ docs: [] }));
  router.post("/analyze", (req, res) => res.status(202).json({}));
  return router;
}
`,
      "server/routes/docs.ts"
    );

    const indexFile = await parseSourceCode(
      `import express from "express";
import { createDocsRouter } from "./routes/docs.js";

export function createApp() {
  const app = express();
  app.use("/api/tasks", require("./routes/tasks"));
  const docsRouter = createDocsRouter();
  app.use("/api/v1/docs", docsRouter);
  return app;
}
`,
      "server/index.ts"
    );

    const codeMap = buildCodeMap([tasksFile, docsRouterFile, indexFile]);

    expect(codeMap.some((n) => n.name === "POST /api/tasks")).toBe(true);
    expect(codeMap.some((n) => n.name === "createDocsRouter.GET /api/v1/docs")).toBe(true);
    expect(codeMap.some((n) => n.name === "createDocsRouter.POST /api/v1/docs/analyze")).toBe(true);
  });

  it("hỗ trợ xuyên qua barrel file re-export và giữ fallback an toàn khi không có mount hoặc mount vòng", async () => {
    const usersFile = await parseSourceCode(
      `import { Router } from "express";
export const usersRouter = Router();
usersRouter.get("/", (req, res) => res.json([]));
`,
      "server/routes/users.ts"
    );

    const barrelFile = await parseSourceCode(
      `export { usersRouter } from "./users.js";`,
      "server/routes/index.ts"
    );

    const standaloneFile = await parseSourceCode(
      `import { Router } from "express";
const router = Router();
router.get("/", (req, res) => res.send("ok"));
export default router;
`,
      "server/routes/standalone.ts"
    );

    const cycleA = await parseSourceCode(
      `import { Router } from "express";
import routerB from "./cycleB.js";
const router = Router();
router.use("/b", routerB);
router.get("/", (req, res) => res.send("a"));
export default router;
`,
      "server/routes/cycleA.ts"
    );

    const cycleB = await parseSourceCode(
      `import { Router } from "express";
import routerA from "./cycleA.js";
const router = Router();
router.use("/a", routerA);
router.get("/", (req, res) => res.send("b"));
export default router;
`,
      "server/routes/cycleB.ts"
    );

    const appFile = await parseSourceCode(
      `import express from "express";
import { usersRouter } from "./routes/index.js";
const app = express();
app.use("/api/users/", usersRouter);
`,
      "server/app.ts"
    );

    const codeMap = buildCodeMap([
      usersFile,
      barrelFile,
      standaloneFile,
      cycleA,
      cycleB,
      appFile,
    ]);

    expect(codeMap.some((n) => n.name === "GET /api/users")).toBe(true);
    expect(
      codeMap.some(
        (n) => n.file_path === "server/routes/standalone.ts" && n.name === "GET /"
      )
    ).toBe(true);
    // Không bị treo đệ quy vô hạn khi có mount vòng giữa cycleA <-> cycleB
    expect(codeMap.some((n) => n.file_path === "server/routes/cycleA.ts")).toBe(true);
    expect(codeMap.some((n) => n.file_path === "server/routes/cycleB.ts")).toBe(true);
  });
});
