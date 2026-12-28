import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PreviewGenerator } from "../../../src/modules/cli/core/generator.js";
import { JobReader } from "../../../src/modules/cli/core/reader.js";
import { PreviewWriter } from "../../../src/modules/cli/core/writer.js";
import { JobNotFoundError, TemplateSlotError } from "../../../src/modules/cli/errors.js";
import { DocumentOrder } from "../../../src/modules/cli/render/order.js";
import { PreviewRenderer } from "../../../src/modules/cli/render/renderer.js";
import { LocalFileStorage, isValidJobId } from "../../../src/storage/fileStorage.js";
import { sanitizeForPostgresJsonb, sanitizePostgresString } from "../../../src/storage/jobStore.js";
import { createSupabaseAdminClient } from "../../../src/storage/supabaseClient.js";
import type { LocalJobResult } from "../../../src/types/index.js";
import { parseSafeGithubRepoUrl } from "../../../src/utils/gitClient.js";
import { logger } from "../../../src/utils/logger.js";

describe("Storage Security, Git URL Guard, Logger Redaction & CLI Preview (TC-SEC-01..06, TC-UAT-01, TC-UAT-03)", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "docgen-storage-unit-"));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it("TC-SEC-03 & TC-UAT-01: LocalFileStorage chặn job_id Path Traversal và lưu/đọc result.json + metrics.json khớp 100%", async () => {
    const storage = new LocalFileStorage(tmpRoot);

    expect(isValidJobId("doc_job_123_abc")).toBe(true);
    expect(isValidJobId("../../etc/passwd")).toBe(false);
    expect(isValidJobId("job/with/slash")).toBe(false);

    const sampleResult: LocalJobResult = {
      job_id: "doc_job_valid_01",
      status: "done",
      commit_sha: "abc1234",
      code_map: [],
      documents: [],
    };

    await expect(storage.saveJobResult("../../evil", sampleResult)).rejects.toThrow(/Unsafe job_id/i);
    await expect(storage.saveJobMetrics("../evil", { a: 1 })).rejects.toThrow(/Unsafe job_id/i);
    expect(await storage.readJobResult("../secret.json")).toBeNull();
    expect(await storage.readJobResult("/etc/passwd")).toBeNull();

    const relResultPath = await storage.saveJobResult("doc_job_valid_01", sampleResult);
    const relMetricsPath = await storage.saveJobMetrics("doc_job_valid_01", {
      repo_url: "https://github.com/example/app",
      total_tokens: 512,
    });

    expect(relResultPath).toBe("data/jobs/doc_job_valid_01/result.json");
    expect(relMetricsPath).toBe("data/jobs/doc_job_valid_01/metrics.json");

    const loaded = await storage.readJobResult(relResultPath);
    expect(loaded).toEqual(sampleResult);
  });

  it("TC-SEC-01: parseSafeGithubRepoUrl chuẩn hóa URL GitHub hợp lệ và chặn SSRF/port/query/credentials", () => {
    expect(parseSafeGithubRepoUrl("https://github.com/owner-1/repo.name.git")).toEqual({
      owner: "owner-1",
      repo: "repo.name",
      normalizedUrl: "https://github.com/owner-1/repo.name",
    });

    const badUrls = [
      "http://github.com/owner/repo",
      "https://github.com:8443/owner/repo",
      "https://user:pass@github.com/owner/repo",
      "https://github.com/owner/repo?token=123",
      "https://github.com/owner/repo#frag",
      "https://github.com/../etc/passwd",
      "https://evil.com/owner/repo",
      "not-a-url",
    ];

    for (const u of badUrls) {
      expect(parseSafeGithubRepoUrl(u), `Expected null for ${u}`).toBeNull();
    }
  });

  it("TC-SEC-05: logger tự động ẩn các trường nhạy cảm bằng [REDACTED]", () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    logger.info("Auth attempt", {
      "x-api-key": "super-secret",
      authorization: "Bearer xyz",
      job_id: "doc_job_1",
    });

    expect(spy).toHaveBeenCalledTimes(1);
    const output = String(spy.mock.calls[0]?.[0] ?? "");
    expect(output).not.toContain("super-secret");
    expect(output).not.toContain("Bearer xyz");
    expect(output).toContain("[REDACTED]");
    expect(output).toContain("doc_job_1");
  });

  it("TC-UAT-03: CLI PreviewGenerator render HTML độc lập chứa Markdown, metrics và sơ đồ Mermaid", async () => {
    const renderer = new PreviewRenderer();
    let writtenHtml = "";

    const generator = new PreviewGenerator(
      {
        resolve: (input) => input,
        list: async () => ["job_1/result.json"],
        load: async () => ({
          file: "job_1/result.json",
          job: {
            job_id: "doc_job_preview_01",
            status: "done",
            commit_sha: "abc1234",
            code_map: [
              {
                node_id: "fn_app_start",
                name: "start",
                file_path: "src/app.ts",
                start_line: 1,
                end_line: 5,
                calls: [],
              },
            ],
            documents: [
              {
                doc_id: "doc_overview",
                title: "Tổng quan Hệ thống",
                path: "overview.md",
                specs: [{ key: "Tổng quan", value: "Kiến trúc kiểm thử CLI" }],
                markdown: "## Kiến trúc\n\nMô tả `start`.",
                mermaid_diagram: 'flowchart LR\n  A["Input"] --> B["Output"]',
                source_node_ids: ["fn_app_start"],
              },
            ],
          },
          metrics: {
            repo_url: "https://github.com/example/demo-app",
            llm_model: "gemini-2.5-flash",
            total_tokens: 1200,
            mermaid_valid_percent: 100,
            hallucination_rate_percent: 0,
            primary_language: "typescript",
            languages: { typescript: 10, python: 3 },
            frameworks: ["React", "Express"],
          },
        }),
      },
      renderer,
      {
        outDir: () => path.join(tmpRoot, "preview_out"),
        write: async (_dir, html) => {
          writtenHtml = html;
          return path.join(tmpRoot, "preview_out", "index.html");
        },
      }
    );

    const res = await generator.generate("job_1/result.json");
    expect(res.ok).toBe(true);
    expect(writtenHtml).toMatch(/<!doctype html>/i);
    expect(writtenHtml).toContain("Tổng quan Hệ thống");
    expect(writtenHtml).toContain("flowchart LR");
    expect(writtenHtml).toContain("demo-app");
    expect(writtenHtml).toContain("Ngôn ngữ chính: typescript");
    expect(writtenHtml).toContain("React");
    expect(writtenHtml).toContain("specs-table");
    expect(writtenHtml).toContain("Kiến trúc kiểm thử CLI");
  });

  it("TC-UAT-03 (CLI I/O & Order): JobReader, PreviewWriter, DocumentOrder & các nhánh lỗi CLI", async () => {
    const jobsDir = path.join(tmpRoot, "jobs");
    const reader = new JobReader(jobsDir);

    // Thư mục chưa tồn tại -> trả danh sách rỗng
    expect(await reader.list()).toEqual([]);
    expect(() => reader.resolve("missing_job")).toThrow(JobNotFoundError);

    // Tạo 2 job (1 có metrics, 1 không có metrics) và 1 file lẻ không phải thư mục
    const job1Dir = path.join(jobsDir, "job_a");
    const job2Dir = path.join(jobsDir, "job_b");
    await fs.mkdir(job1Dir, { recursive: true });
    await fs.mkdir(job2Dir, { recursive: true });
    await fs.writeFile(path.join(jobsDir, "README.txt"), "ignore", "utf-8");

    const sampleJob: LocalJobResult = {
      job_id: "job_a",
      status: "done",
      commit_sha: "abc1234",
      code_map: [
        { node_id: "fn_1", name: "entry", file_path: "src/index.ts", start_line: 1, end_line: 5, calls: ["fn_2"] },
        { node_id: "fn_2", name: "helper", file_path: "src/util.ts", start_line: 1, end_line: 5, calls: [] },
      ],
      documents: [
        {
          doc_id: "doc_util",
          title: "Util",
          path: "modules/util.md",
          markdown: "## Util",
          mermaid_diagram: null,
          source_node_ids: ["fn_2"],
        },
        {
          doc_id: "doc_entry",
          title: "Entry",
          path: "modules/entry.md",
          markdown: "## Entry",
          mermaid_diagram: 'flowchart TD\n  A["In"] --> B["Out"]',
          source_node_ids: ["fn_1"],
        },
        {
          doc_id: "doc_overview",
          title: "Overview",
          path: "overview.md",
          markdown: "## Overview",
          mermaid_diagram: null,
          source_node_ids: ["fn_1", "fn_2"],
        },
      ],
    };

    const resultFileA = path.join(job1Dir, "result.json");
    await fs.writeFile(resultFileA, JSON.stringify(sampleJob), "utf-8");
    await fs.writeFile(
      path.join(job1Dir, "metrics.json"),
      JSON.stringify({ repo_url: "https://github.com/example/app", total_tokens: 300 }),
      "utf-8"
    );
    await fs.writeFile(path.join(job2Dir, "result.json"), JSON.stringify({ ...sampleJob, job_id: "job_b" }), "utf-8");

    // Kiểm tra list, resolve (bằng job_id và bằng đường dẫn trực tiếp), load (có/không có metrics)
    const listed = await reader.list();
    expect(listed).toHaveLength(2);
    expect(reader.resolve("job_a")).toBe(resultFileA);
    expect(reader.resolve(resultFileA)).toBe(resultFileA);

    const loadedA = await reader.load(resultFileA);
    expect(loadedA.metrics?.total_tokens).toBe(300);
    const loadedB = await reader.load(path.join(job2Dir, "result.json"));
    expect(loadedB.metrics).toBeNull();

    // Kiểm tra sắp xếp tài liệu DocumentOrder (overview đầu tiên, module ngoài -> trong)
    const ordered = new DocumentOrder(sampleJob).sorted();
    expect(ordered[0]?.path).toBe("overview.md");
    expect(ordered[1]?.doc_id).toBe("doc_entry");

    // Kiểm tra PreviewWriter ghi index.html + sao chép tài nguyên web
    const fakeCss = path.join(tmpRoot, "style.css");
    await fs.writeFile(fakeCss, "body { color: #fff; }", "utf-8");
    const writer = new PreviewWriter({ "style.css": fakeCss });
    const outDir = writer.outDir(resultFileA);
    const outHtml = await writer.write(outDir, "<!doctype html><html></html>");
    expect(outHtml).toBe(path.join(outDir, "index.html"));
    expect(await fs.readFile(path.join(outDir, "style.css"), "utf-8")).toContain("color");

    // Kiểm tra nhánh lỗi TemplateSlotError và PreviewGenerator bắt lỗi an toàn
    const badTemplate = path.join(tmpRoot, "broken.html");
    await fs.writeFile(badTemplate, "<html><body>no slots</body></html>", "utf-8");
    const badRenderer = new PreviewRenderer(badTemplate);
    await expect(badRenderer.render(sampleJob, null)).rejects.toThrow(TemplateSlotError);

    const gen = new PreviewGenerator(reader, badRenderer, writer);
    expect((await gen.files()).length).toBe(2);
    expect((await gen.files("job_a"))).toEqual([resultFileA]);
    const failGen = await gen.generate(resultFileA);
    expect(failGen.ok).toBe(false);

    // Kiểm tra nhánh báo lỗi thiếu env của Supabase client và logger.warn/error
    const prevUrl = process.env.SUPABASE_URL;
    const prevKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    try {
      expect(() => createSupabaseAdminClient()).toThrow(/Missing valid SUPABASE_URL/i);
      process.env.SUPABASE_URL = "https://demo.supabase.co";
      expect(() => createSupabaseAdminClient()).toThrow(/SUPABASE_SERVICE_ROLE_KEY/i);
      process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key-demo";
      expect(createSupabaseAdminClient()).toBeDefined();
    } finally {
      if (prevUrl === undefined) delete process.env.SUPABASE_URL;
      else process.env.SUPABASE_URL = prevUrl;
      if (prevKey === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      else process.env.SUPABASE_SERVICE_ROLE_KEY = prevKey;
    }

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    logger.warn("Cảnh báo thử nghiệm");
    logger.error("Lỗi thử nghiệm", { api_key: "secret" });
    expect(
      warnSpy.mock.calls.some((call) => String(call[0] ?? "").includes("Cảnh báo thử nghiệm"))
    ).toBe(true);
    expect(
      errSpy.mock.calls.some((call) => String(call[0] ?? "").includes("[REDACTED]"))
    ).toBe(true);
  });

  it("sanitizeForPostgresJsonb: loại bỏ ký tự NUL (\\u0000) & lone surrogates nhưng giữ nguyên tiếng Việt và surrogate pair hợp lệ", () => {
    expect(sanitizePostgresString("abc\u0000def\uD800ghi\uDC00jkl😀Tiếng Việt")).toBe(
      "abcdefghijkl😀Tiếng Việt"
    );

    const payload = {
      documents: [
        {
          markdown: "C++ null terminator: '\u0000' -> kết thúc chuỗi",
          specs: [{ key: "Lưu ý\u0000", value: "Chuỗi\uD83D sạch" }],
        },
      ],
      count: 42,
      empty: null,
    };

    const sanitized = sanitizeForPostgresJsonb(payload);
    expect(sanitized.documents[0]?.markdown).toBe("C++ null terminator: '' -> kết thúc chuỗi");
    expect(sanitized.documents[0]?.specs[0]?.key).toBe("Lưu ý");
    expect(sanitized.documents[0]?.specs[0]?.value).toBe("Chuỗi sạch");
    expect(sanitized.count).toBe(42);
    expect(sanitized.empty).toBeNull();
  });
});
