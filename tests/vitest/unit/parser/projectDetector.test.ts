import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  detectProjectInfo,
  IGNORED_PROJECT_DETECTION_DIRS,
} from "../../../../src/parser/projectDetector.js";

describe("projectDetector ignored directories (P2)", () => {
  const tempDirs: string[] = [];

  async function createTempRepo(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "project-detector-"));
    tempDirs.push(dir);
    return dir;
  }

  async function writeFile(root: string, relPath: string, content: string): Promise<void> {
    const fullPath = path.join(root, relPath);
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    await fs.writeFile(fullPath, content, "utf-8");
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("xuất IGNORED_PROJECT_DETECTION_DIRS chứa đầy đủ các thư mục không phải production (chữ thường)", () => {
    expect(IGNORED_PROJECT_DETECTION_DIRS.has("examples")).toBe(true);
    expect(IGNORED_PROJECT_DETECTION_DIRS.has("example")).toBe(true);
    expect(IGNORED_PROJECT_DETECTION_DIRS.has("fixtures")).toBe(true);
    expect(IGNORED_PROJECT_DETECTION_DIRS.has("fixture")).toBe(true);
    expect(IGNORED_PROJECT_DETECTION_DIRS.has("test")).toBe(true);
    expect(IGNORED_PROJECT_DETECTION_DIRS.has("tests")).toBe(true);
    expect(IGNORED_PROJECT_DETECTION_DIRS.has("__tests__")).toBe(true);
    expect(IGNORED_PROJECT_DETECTION_DIRS.has("__mocks__")).toBe(true);
    expect(IGNORED_PROJECT_DETECTION_DIRS.has("samples")).toBe(true);
    expect(IGNORED_PROJECT_DETECTION_DIRS.has("sample")).toBe(true);
    expect(IGNORED_PROJECT_DETECTION_DIRS.has("demos")).toBe(true);
    expect(IGNORED_PROJECT_DETECTION_DIRS.has("demo")).toBe(true);
    expect(IGNORED_PROJECT_DETECTION_DIRS.has("docs")).toBe(true);
    expect(IGNORED_PROJECT_DETECTION_DIRS.has("doc")).toBe(true);
    expect(IGNORED_PROJECT_DETECTION_DIRS.has("experiments")).toBe(true);
    expect(IGNORED_PROJECT_DETECTION_DIRS.has("scripts")).toBe(true);
    expect(IGNORED_PROJECT_DETECTION_DIRS.has("node_modules")).toBe(true);
  });

  it("vẫn phát hiện framework ở root và monorepo thật (depth 1 & depth 2) nhưng bỏ qua mọi thư mục examples/fixtures/tests/docs/scripts/samples/experiments", async () => {
    const repo = await createTempRepo();

    // Production apps (MUST be detected)
    await writeFile(
      repo,
      "frontend/web/package.json",
      JSON.stringify({ dependencies: { react: "^18.0.0" } })
    );
    await writeFile(repo, "backend/api/requirements.txt", "fastapi==0.115.0\n");

    // Non-production directories at depth 1 & depth 2 (MUST be ignored, including mixed case)
    await writeFile(
      repo,
      "examples/demo-vue/package.json",
      JSON.stringify({ dependencies: { vue: "^3.4.0" } })
    );
    await writeFile(
      repo,
      "Examples/next-demo/package.json",
      JSON.stringify({ dependencies: { next: "^14.0.0" } })
    );
    await writeFile(repo, "fixtures/django-app/requirements.txt", "django==5.0\n");
    await writeFile(
      repo,
      "tests/spring-sample/pom.xml",
      "<project><dependencies><dependency><artifactId>spring-boot-starter-web</artifactId></dependency></dependencies></project>"
    );
    await writeFile(repo, "__tests__/flask/requirements.txt", "flask==3.0.0\n");
    await writeFile(
      repo,
      "docs/astro-site/package.json",
      JSON.stringify({ dependencies: { astro: "^4.0.0" } })
    );
    await writeFile(
      repo,
      "scripts/express-tool/package.json",
      JSON.stringify({ dependencies: { express: "^4.21.0" } })
    );
    await writeFile(
      repo,
      "samples/nest/package.json",
      JSON.stringify({ dependencies: { "@nestjs/core": "^10.0.0" } })
    );
    await writeFile(
      repo,
      "experiments/svelte/package.json",
      JSON.stringify({ dependencies: { svelte: "^4.0.0" } })
    );
    await writeFile(
      repo,
      "frontend/examples/vue-app/package.json",
      JSON.stringify({ dependencies: { vue: "^3.4.0" } })
    );
    await writeFile(
      repo,
      "backend/Tests/express-mock/package.json",
      JSON.stringify({ dependencies: { express: "^4.21.0" } })
    );

    const filePaths = ["frontend/web/src/App.tsx", "backend/api/main.py"];

    const info = await detectProjectInfo(repo, filePaths);

    expect(info.frameworks).toContain("React");
    expect(info.frameworks).toContain("FastAPI");

    expect(info.frameworks).not.toContain("Vue");
    expect(info.frameworks).not.toContain("Next.js");
    expect(info.frameworks).not.toContain("Django");
    expect(info.frameworks).not.toContain("Spring Boot");
    expect(info.frameworks).not.toContain("Flask");
    expect(info.frameworks).not.toContain("Astro");
    expect(info.frameworks).not.toContain("Express");
    expect(info.frameworks).not.toContain("NestJS");
    expect(info.frameworks).not.toContain("Svelte");
  });
});
