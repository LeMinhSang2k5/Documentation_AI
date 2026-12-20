import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildOpenApiSpec,
  createSwaggerRouter,
  isSwaggerEnabled,
  renderSwaggerUiHtml,
} from "../../../../src/api/swagger.js";

function invokeRoute(
  router: ReturnType<typeof createSwaggerRouter>,
  routePath: string
): {
  statusCode: number;
  headers: Record<string, string>;
  body: unknown;
  redirectTarget: string | null;
} {
  const layer = (router as unknown as {
    stack: Array<{
      route?: {
        path: string;
        stack: Array<{ handle: (req: unknown, res: unknown, next: () => void) => void }>;
      };
    }>;
  }).stack.find((l) => l.route?.path === routePath);

  if (!layer?.route?.stack[0]) {
    throw new Error(`Route not found in swagger router: ${routePath}`);
  }

  let statusCode = 200;
  const headers: Record<string, string> = {};
  let body: unknown = null;
  let redirectTarget: string | null = null;

  const res = {
    setHeader(name: string, val: string) {
      headers[name.toLowerCase()] = val;
    },
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(payload: unknown) {
      body = payload;
      return this;
    },
    send(payload: unknown) {
      body = payload;
      return this;
    },
    redirect(code: number, target: string) {
      statusCode = code;
      redirectTarget = target;
      return this;
    },
  };

  layer.route.stack[0].handle({}, res, () => {});
  return { statusCode, headers, body, redirectTarget };
}

describe("Swagger UI & OpenAPI 3.0 Spec (Dev-only)", () => {
  it("isSwaggerEnabled: tự bật ở dev, tự tắt ở production và tôn trọng ENABLE_SWAGGER_DOCS", () => {
    expect(isSwaggerEnabled({ NODE_ENV: "development" })).toBe(true);
    expect(isSwaggerEnabled({})).toBe(true);
    expect(isSwaggerEnabled({ NODE_ENV: "production" })).toBe(false);
    expect(isSwaggerEnabled({ NODE_ENV: "production", ENABLE_SWAGGER_DOCS: "true" })).toBe(true);
    expect(isSwaggerEnabled({ NODE_ENV: "development", ENABLE_SWAGGER_DOCS: "false" })).toBe(false);
  });

  it("buildOpenApiSpec: trả về OpenAPI 3.0.3 đầy đủ endpoint, X-API-Key và field granularity", () => {
    const spec = buildOpenApiSpec("/") as {
      openapi: string;
      paths: Record<string, unknown>;
      components: {
        securitySchemes: Record<string, { name: string; in: string }>;
        schemas: {
          AnalyzeRequest: { properties: Record<string, { enum?: string[] }> };
        };
      };
    };

    expect(spec.openapi).toBe("3.0.3");
    expect(Object.keys(spec.paths)).toEqual(
      expect.arrayContaining(["/health", "/api/v1/docs/analyze", "/api/v1/docs/jobs/{job_id}"])
    );
    expect(spec.components.securitySchemes.ApiKeyAuth).toMatchObject({
      in: "header",
      name: "X-API-Key",
    });
    expect(spec.components.schemas.AnalyzeRequest.properties.granularity?.enum).toEqual([
      "module",
      "node",
    ]);
  });

  it("renderSwaggerUiHtml & createSwaggerRouter: phục vụ /openapi.json, /docs và redirect /swagger-ui", () => {
    const html = renderSwaggerUiHtml("/openapi.json");
    expect(html).toContain("SwaggerUIBundle");
    expect(html).toContain('"/openapi.json"');
    expect(html).toContain("persistAuthorization: true");

    const router = createSwaggerRouter();

    const specRes = invokeRoute(router, "/openapi.json");
    expect(specRes.statusCode).toBe(200);
    expect((specRes.body as { openapi: string }).openapi).toBe("3.0.3");

    const uiRes = invokeRoute(router, "/docs");
    expect(uiRes.statusCode).toBe(200);
    expect(uiRes.headers["content-type"]).toContain("text/html");
    expect(String(uiRes.body)).toContain("swagger-ui");

    const redir1 = invokeRoute(router, "/swagger-ui");
    expect(redir1.statusCode).toBe(302);
    expect(redir1.redirectTarget).toBe("/docs");

    const redir2 = invokeRoute(router, "/swagger-ui/index.html");
    expect(redir2.statusCode).toBe(302);
    expect(redir2.redirectTarget).toBe("/docs");
  });
});

describe("Production Multi-Stage Dockerfile & Build Configuration", () => {
  const rootDir = process.cwd();

  it("tsconfig.build.json tồn tại, cấu hình rootDir=src, outDir=dist và loại trừ tests", () => {
    const raw = fs.readFileSync(path.join(rootDir, "tsconfig.build.json"), "utf-8");
    const cfg = JSON.parse(raw) as {
      compilerOptions?: { rootDir?: string; outDir?: string };
      include?: string[];
      exclude?: string[];
    };
    expect(cfg.compilerOptions?.rootDir).toBe("src");
    expect(cfg.compilerOptions?.outDir).toBe("dist");
    expect(cfg.include).toContain("src/**/*.ts");
    expect(cfg.exclude).toContain("tests");
  });

  it("package.json định nghĩa scripts build và start:prod nhưng vẫn giữ nguyên start cho dev", () => {
    const raw = fs.readFileSync(path.join(rootDir, "package.json"), "utf-8");
    const pkg = JSON.parse(raw) as { scripts?: Record<string, string> };
    expect(pkg.scripts?.build).toContain("tsconfig.build.json");
    expect(pkg.scripts?.["start:prod"]).toBe("node dist/index.js");
    expect(pkg.scripts?.start).toBe("tsx src/index.ts");
  });

  it("Dockerfile sử dụng multi-stage build (builder + runner), prod-only deps, USER node, HEALTHCHECK và CMD exec form", () => {
    const dockerfile = fs.readFileSync(path.join(rootDir, "Dockerfile"), "utf-8");
    const fromMatches = dockerfile.match(/^FROM\s+node:22-slim\s+AS\s+(builder|runner)/gm) ?? [];
    expect(fromMatches).toHaveLength(2);
    expect(dockerfile).toContain("npm run build");
    expect(dockerfile).toContain("npm ci --omit=dev");
    expect(dockerfile).toContain("COPY --from=builder /app/dist ./dist");

    const runnerSection = dockerfile.split(/^FROM\s+node:22-slim\s+AS\s+runner/m)[1] ?? "";
    expect(runnerSection).not.toMatch(/^\s*COPY\s+src\s+/m);
    expect(runnerSection).toMatch(/^\s*USER\s+node\s*$/m);
    expect(runnerSection).toMatch(/^\s*HEALTHCHECK\s+/m);
    expect(runnerSection).toContain('CMD ["node", "dist/index.js"]');
  });
});
