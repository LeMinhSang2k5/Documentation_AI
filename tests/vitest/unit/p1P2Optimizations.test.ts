import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createGzipCompressionMiddleware } from "../../../src/api/compression.js";
import {
  DEFAULT_JOB_TIMEOUT_MS,
  TreeSitterJobQueue,
} from "../../../src/api/jobQueue.js";
import { createApp } from "../../../src/index.js";
import {
  clearParserPool,
  DEFAULT_MAX_REPO_FILES,
  parseRepository,
  resolveMaxRepoFiles,
  scanRepositoryFiles,
} from "../../../src/parser/index.js";
import { LocalFileStorage } from "../../../src/storage/fileStorage.js";
import type { JobStore } from "../../../src/storage/jobStore.js";
import type { AnalyzeRequest, JobRecord } from "../../../src/types/index.js";
import * as gitClient from "../../../src/utils/gitClient.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.MAX_REPO_FILES;
  delete process.env.LOCAL_JOB_RETENTION_DAYS;
  delete process.env.MAX_LOCAL_JOB_DIRS;
  clearParserPool();

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("P1 & P2 Optimizations — Gzip, Local Retention, MAX_REPO_FILES, Batch AST & Job Timeout", () => {
  it("P1-1: Gzip middleware nén JSON > 1 KB khi client gửi Accept-Encoding: gzip và bỏ qua payload nhỏ / 304", async () => {
    const app = express();
    app.use(createGzipCompressionMiddleware({ thresholdBytes: 512 }));
    app.get("/large", (_req, res) => {
      res.setHeader("ETag", 'W/"large-v1"');
      res.json({
        items: Array.from({ length: 80 }, (_, idx) => ({
          node_id: `fn_src_module_service_handler_${idx}`,
          markdown: "Tài liệu mô tả chi tiết luồng xử lý của hàm nghiệp vụ số " + idx,
        })),
      });
    });
    app.get("/small", (_req, res) => {
      res.json({ ok: true });
    });
    app.get("/not-modified", (_req, res) => {
      res.status(304).end();
    });

    const compressedRes = await request(app)
      .get("/large")
      .set("Accept-Encoding", "gzip");
    expect(compressedRes.status).toBe(200);
    expect(compressedRes.headers["content-encoding"]).toBe("gzip");
    expect(String(compressedRes.headers["vary"] ?? "").toLowerCase()).toContain("accept-encoding");
    expect(compressedRes.headers["etag"]).toBe('W/"large-v1"');
    expect(compressedRes.body.items).toHaveLength(80);

    // Payload nhỏ hơn threshold không bị nén
    const smallRes = await request(app)
      .get("/small")
      .set("Accept-Encoding", "gzip");
    expect(smallRes.status).toBe(200);
    expect(smallRes.headers["content-encoding"]).toBeUndefined();
    expect(smallRes.body).toEqual({ ok: true });

    // Header X-No-Compression hoặc không hỗ trợ gzip thì trả nguyên văn
    const bypassRes = await request(app)
      .get("/large")
      .set("Accept-Encoding", "identity");
    expect(bypassRes.status).toBe(200);
    expect(bypassRes.headers["content-encoding"]).toBeUndefined();

    // 304 Not Modified không bị nén
    const notModRes = await request(app)
      .get("/not-modified")
      .set("Accept-Encoding", "gzip");
    expect(notModRes.status).toBe(304);
    expect(notModRes.headers["content-encoding"]).toBeUndefined();
  });

  it("P1-1b: createApp() nén Gzip cho GET /api/v1/docs/jobs/:job_id khi payload done lớn và vẫn giữ ETag 304", async () => {
    process.env.API_KEY = "test-gzip-secret";
    const bigDocs = Array.from({ length: 40 }, (_, i) => ({
      doc_id: `doc_fn_${i}`,
      title: `Hàm xử lý nghiệp vụ ${i}`,
      path: `functions/src/service/fn_${i}.md`,
      markdown: "Nội dung chi tiết lặp lại giúp kiểm chứng tỷ lệ nén gzip cao cho tài liệu kỹ thuật ".repeat(4),
      mermaid_diagram: null,
      source_node_ids: [`fn_${i}`],
    }));

    const store: JobStore = {
      async create(job) {
        const now = new Date().toISOString();
        return { ...job, created_at: now, updated_at: now };
      },
      async get(jobId) {
        if (jobId !== "doc_job_gzip_01") return null;
        return {
          job_id: jobId,
          repo_url: "https://github.com/example/repo",
          branch: "main",
          commit_sha: "abcdef1234567890abcdef1234567890abcdef12",
          changed_files: [],
          status: "done",
          result_path: null,
          code_map: [],
          documents: bigDocs,
          metadata: {},
          error: null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
      },
      async update() {
        throw new Error("not used");
      },
      async markStaleProcessingJobsFailed() {
        return 0;
      },
    };

    const app = createApp(store, { enqueue() {} });

    const res1 = await request(app)
      .get("/api/v1/docs/jobs/doc_job_gzip_01")
      .set("X-API-Key", "test-gzip-secret")
      .set("Accept-Encoding", "gzip");
    expect(res1.status).toBe(200);
    expect(res1.headers["content-encoding"]).toBe("gzip");
    expect(res1.headers["etag"]).toBe('W/"doc_job_gzip_01-abcdef1234567890abcdef1234567890abcdef12"');
    expect(res1.body.documents).toHaveLength(40);

    const res2 = await request(app)
      .get("/api/v1/docs/jobs/doc_job_gzip_01")
      .set("X-API-Key", "test-gzip-secret")
      .set("Accept-Encoding", "gzip")
      .set("If-None-Match", res1.headers["etag"]!);
    expect(res2.status).toBe(304);
    expect(res2.headers["content-encoding"]).toBeUndefined();
  });

  it("P1-2: LocalFileStorage.pruneOldJobDirs() xóa thư mục quá hạn ngày và vượt trần maxDirs, giữ lại job mới nhất", async () => {
    const tmpRoot = await makeTempDir("doc-ai-prune-");
    const storage = new LocalFileStorage(tmpRoot);

    const jobIds = ["doc_job_1", "doc_job_2", "doc_job_3", "doc_job_4"];
    for (const id of jobIds) {
      await storage.saveJobResult(id, {
        job_id: id,
        status: "done",
        commit_sha: "1111111111111111111111111111111111111111",
        code_map: [],
        documents: [],
      });
    }

    const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0);
    const dayMs = 24 * 60 * 60 * 1000;
    // doc_job_1: 10 ngày trước (hết hạn theo tuổi)
    // doc_job_2: 3 ngày trước (vượt maxDirs=2)
    // doc_job_3: 2 ngày trước (giữ)
    // doc_job_4: 1 ngày trước (giữ)
    const ages = [10, 3, 2, 1];
    for (let i = 0; i < jobIds.length; i++) {
      const dirPath = path.join(tmpRoot, "data", "jobs", jobIds[i]!);
      const t = new Date(nowMs - ages[i]! * dayMs);
      await fs.utimes(dirPath, t, t);
    }

    const result = await storage.pruneOldJobDirs({
      maxAgeDays: 7,
      maxDirs: 2,
      nowMs,
    });

    expect(result.scanned).toBe(4);
    expect(result.kept).toBe(2);
    expect(result.deletedJobIds.sort()).toEqual(["doc_job_1", "doc_job_2"]);

    expect(await storage.readJobResult("data/jobs/doc_job_1/result.json")).toBeNull();
    expect(await storage.readJobResult("data/jobs/doc_job_2/result.json")).toBeNull();
    expect(await storage.readJobResult("data/jobs/doc_job_3/result.json")).not.toBeNull();
    expect(await storage.readJobResult("data/jobs/doc_job_4/result.json")).not.toBeNull();

    // Tắt cả 2 ngưỡng (0/0) -> không quét hay xóa gì
    expect(await storage.pruneOldJobDirs({ maxAgeDays: 0, maxDirs: 0 })).toEqual({
      scanned: 0,
      deletedJobIds: [],
      kept: 0,
    });

    // Thư mục chưa có data/jobs/ -> trả về rỗng an toàn; đọc cấu hình từ env
    const emptyRoot = await makeTempDir("doc-ai-prune-empty-");
    process.env.LOCAL_JOB_RETENTION_DAYS = "14";
    process.env.MAX_LOCAL_JOB_DIRS = "50";
    expect(await new LocalFileStorage(emptyRoot).pruneOldJobDirs()).toEqual({
      scanned: 0,
      deletedJobIds: [],
      kept: 0,
    });
  });

  it("P2-1: scanRepositoryFiles() giới hạn tổng số file theo MAX_REPO_FILES và resolveMaxRepoFiles() đọc env chuẩn", async () => {
    expect(resolveMaxRepoFiles()).toBe(DEFAULT_MAX_REPO_FILES);
    process.env.MAX_REPO_FILES = "15";
    expect(resolveMaxRepoFiles()).toBe(15);
    expect(resolveMaxRepoFiles(0)).toBe(0);

    const repoDir = await makeTempDir("doc-ai-maxfiles-");
    await fs.mkdir(path.join(repoDir, "src"), { recursive: true });
    for (let i = 1; i <= 10; i++) {
      const name = `file_${String(i).padStart(2, "0")}.ts`;
      await fs.writeFile(
        path.join(repoDir, "src", name),
        `export function fn${i}(): number { return ${i}; }\n`,
        "utf-8"
      );
    }

    const capped = await scanRepositoryFiles(repoDir, { maxFiles: 4 });
    expect(capped).toHaveLength(4);
    expect(capped).toEqual([
      "src/file_01.ts",
      "src/file_02.ts",
      "src/file_03.ts",
      "src/file_04.ts",
    ]);

    const uncapped = await scanRepositoryFiles(repoDir, { maxFiles: 0 });
    expect(uncapped).toHaveLength(10);
  });

  it("P2-3: parseRepository() đọc batch I/O song song và tái sử dụng WASM parser giữa nhiều file cùng ngôn ngữ", async () => {
    const repoDir = await makeTempDir("doc-ai-batch-ast-");
    await fs.mkdir(path.join(repoDir, "src"), { recursive: true });

    for (let i = 1; i <= 12; i++) {
      const name = `mod_${String(i).padStart(2, "0")}.ts`;
      await fs.writeFile(
        path.join(repoDir, "src", name),
        `export function compute${i}(x: number): number { return x > 0 ? x + ${i} : ${i}; }\n`,
        "utf-8"
      );
    }

    const parsed = await parseRepository(repoDir);
    expect(parsed).toHaveLength(12);
    expect(parsed[0]!.file_path).toBe("src/mod_01.ts");
    expect(parsed[11]!.file_path).toBe("src/mod_12.ts");
    expect(parsed.every((p) => p.functions.length === 1 && !p.has_syntax_error)).toBe(true);
  });

  it(
    "P2-2: TreeSitterJobQueue tự hủy job vượt JOB_TIMEOUT_MS (JOB_EXECUTION_TIMEOUT) và nhả slot cho job kế tiếp",
    async () => {
    expect(DEFAULT_JOB_TIMEOUT_MS).toBe(15 * 60 * 1000);

    const tmpRoot = await makeTempDir("doc-ai-timeout-");
    const fileStorage = new LocalFileStorage(tmpRoot);
    const records = new Map<string, JobRecord>();

    const jobStore: JobStore = {
      async create(job) {
        const now = new Date().toISOString();
        const created: JobRecord = { ...job, created_at: now, updated_at: now };
        records.set(job.job_id, created);
        return created;
      },
      async get(jobId) {
        return records.get(jobId) ?? null;
      },
      async update(jobId, patch) {
        const cur = records.get(jobId);
        if (!cur) throw new Error(`Missing job ${jobId}`);
        const next: JobRecord = {
          ...cur,
          ...patch,
          updated_at: new Date().toISOString(),
        };
        records.set(jobId, next);
        return next;
      },
      async markStaleProcessingJobsFailed() {
        return 0;
      },
    };

    const releaseHungClone = { fn: () => {} };
    const fastRepoDir = path.join(tmpRoot, "fast-repo");
    await fs.mkdir(path.join(fastRepoDir, "src"), { recursive: true });
    await fs.writeFile(
      path.join(fastRepoDir, "src", "ok.ts"),
      `export function greet(name: string) { return "hi " + name; }\n`,
      "utf-8"
    );

    vi.spyOn(gitClient, "cloneGithubRepository").mockImplementation(async (repoUrl) => {
      if (repoUrl.includes("hung-repo")) {
        await new Promise<void>((resolve) => {
          releaseHungClone.fn = resolve;
        });
        return {
          repoDir: fastRepoDir,
          branch: "main",
          commitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        };
      }
      return {
        repoDir: fastRepoDir,
        branch: "main",
        commitSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      };
    });

    const queue = new TreeSitterJobQueue(jobStore, fileStorage, {
      reposBaseDir: path.join(tmpRoot, "repos"),
      keepClonedRepo: true,
      llmProvider: "mock",
      maxConcurrency: 1,
      jobTimeoutMs: 2500,
      interDocDelayMs: 0,
    });

    const hungPayload: AnalyzeRequest = {
      repo_url: "https://github.com/example/hung-repo",
      branch: "main",
      commit_sha: null,
      changed_files: [],
    };
    const fastPayload: AnalyzeRequest = {
      repo_url: "https://github.com/example/fast-repo",
      branch: "main",
      commit_sha: null,
      changed_files: [],
    };

    await jobStore.create({
      job_id: "doc_job_hung",
      ...hungPayload,
      status: "processing",
      result_path: null,
      code_map: null,
      documents: null,
      metadata: {},
      error: null,
    });
    await jobStore.create({
      job_id: "doc_job_fast",
      ...fastPayload,
      status: "processing",
      result_path: null,
      code_map: null,
      documents: null,
      metadata: {},
      error: null,
    });

    queue.enqueue("doc_job_hung", hungPayload);
    queue.enqueue("doc_job_fast", fastPayload);

    // Chờ job treo bị timeout (2.5s) và job kế tiếp chạy xong
    await vi.waitFor(
      () => {
        expect(records.get("doc_job_hung")?.status).toBe("failed");
        expect(records.get("doc_job_hung")?.error?.code).toBe("JOB_EXECUTION_TIMEOUT");
        expect(records.get("doc_job_fast")?.status).toBe("done");
      },
      { timeout: 8000 }
    );

    // Ngay cả khi clone cũ giải phóng trễ, nó KHÔNG được ghi đè lại status "failed" của doc_job_hung
    releaseHungClone.fn();
    await new Promise((r) => setTimeout(r, 40));
    expect(records.get("doc_job_hung")?.status).toBe("failed");
    expect(records.get("doc_job_hung")?.error?.code).toBe("JOB_EXECUTION_TIMEOUT");
    },
    12000
  );
});
