import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createResponseCompressionMiddleware,
  selectPreferredEncoding,
} from "../../../../src/api/compression.js";
import type { JobQueue } from "../../../../src/api/jobQueue.js";
import { createApp } from "../../../../src/index.js";
import type { JobStore } from "../../../../src/storage/jobStore.js";
import type { JobRecord } from "../../../../src/types/index.js";

describe("HTTP JSON Response Compression (gzip / br)", () => {
  const originalApiKey = process.env.API_KEY;

  beforeEach(() => {
    process.env.API_KEY = "test-compression-key";
  });

  afterEach(() => {
    if (originalApiKey === undefined) delete process.env.API_KEY;
    else process.env.API_KEY = originalApiKey;
  });

  it("selectPreferredEncoding ưu tiên br > gzip và tôn trọng q=0", () => {
    expect(selectPreferredEncoding("gzip, deflate, br")).toBe("br");
    expect(selectPreferredEncoding("gzip, deflate")).toBe("gzip");
    expect(selectPreferredEncoding("br;q=0, gzip;q=0.8")).toBe("gzip");
    expect(selectPreferredEncoding("br;q=0, gzip;q=0")).toBeNull();
    expect(selectPreferredEncoding("identity")).toBeNull();
    expect(selectPreferredEncoding(undefined)).toBeNull();
  });

  it("nén JSON lớn bằng Brotli (br) và Gzip khi client hỗ trợ, bỏ qua payload nhỏ dưới ngưỡng & HEAD", async () => {
    const app = express();
    app.use(createResponseCompressionMiddleware({ thresholdBytes: 1024 }));
    app.get("/small", (_req, res) => {
      res.status(200).json({ ok: true });
    });
    app.get("/large", (_req, res) => {
      res.status(200).json({
        items: Array.from({ length: 120 }, (_, i) => ({
          node_id: `fn_module_handler_${i}`,
          markdown: "Mô tả chi tiết luồng xử lý nghiệp vụ và các lời gọi hàm liên quan.".repeat(3),
        })),
      });
    });

    // Small payload (< 1KB) -> không nén
    const smallRes = await request(app).get("/small").set("Accept-Encoding", "br, gzip");
    expect(smallRes.status).toBe(200);
    expect(smallRes.headers["content-encoding"]).toBeUndefined();

    // HEAD request -> không nén
    const headRes = await request(app).head("/large").set("Accept-Encoding", "br, gzip");
    expect(headRes.status).toBe(200);
    expect(headRes.headers["content-encoding"]).toBeUndefined();

    // Client từ chối nén (identity) -> đo kích thước gốc
    const plainRes = await request(app).get("/large").set("Accept-Encoding", "identity");
    expect(plainRes.status).toBe(200);
    expect(plainRes.headers["content-encoding"]).toBeUndefined();
    expect(plainRes.body.items).toHaveLength(120);
    const uncompressedBytes = Number(plainRes.headers["content-length"]);
    expect(uncompressedBytes).toBeGreaterThan(10_000);

    // Large payload với br (Supertest tự giải nén xác thực wire format + Content-Length là kích thước đã nén)
    const brRes = await request(app).get("/large").set("Accept-Encoding", "gzip, br");
    expect(brRes.status).toBe(200);
    expect(brRes.headers["content-encoding"]).toBe("br");
    expect(String(brRes.headers.vary ?? "").toLowerCase()).toContain("accept-encoding");
    expect(Number(brRes.headers["content-length"])).toBeLessThan(uncompressedBytes * 0.3);
    expect(brRes.body.items).toHaveLength(120);

    // Large payload với gzip
    const gzipRes = await request(app).get("/large").set("Accept-Encoding", "gzip");
    expect(gzipRes.status).toBe(200);
    expect(gzipRes.headers["content-encoding"]).toBe("gzip");
    expect(Number(gzipRes.headers["content-length"])).toBeLessThan(uncompressedBytes * 0.3);
    expect(gzipRes.body.items).toHaveLength(120);
  });

  it("tích hợp createApp: nén JSON lớn của GET /api/v1/docs/jobs/:job_id và giữ nguyên ETag / 304 Not Modified", async () => {
    const bigJob: JobRecord = {
      job_id: "job_big_compressed",
      repo_url: "https://github.com/example/big-repo",
      branch: "main",
      commit_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      changed_files: [],
      status: "done",
      result_path: null,
      code_map: Array.from({ length: 80 }, (_, i) => ({
        node_id: `fn_src_mod_fn_${i}`,
        name: `fn_${i}`,
        file_path: `src/mod_${i % 10}.ts`,
        start_line: 1,
        end_line: 20,
        calls: [],
      })),
      documents: Array.from({ length: 40 }, (_, i) => ({
        doc_id: `doc_fn_${i}`,
        title: `Hàm xử lý nghiệp vụ #${i}`,
        path: `functions/src/mod_${i % 10}.ts/fn_${i}.md`,
        markdown: "## Mô tả\nHàm thực hiện kiểm tra hợp lệ và gọi dịch vụ lưu trữ.".repeat(4),
        mermaid_diagram: null,
        source_node_ids: [`fn_src_mod_fn_${i}`],
      })),
      metadata: {},
      error: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    const store: JobStore = {
      create: async () => bigJob,
      get: async (id) => (id === bigJob.job_id ? bigJob : null),
      update: async () => bigJob,
      markStaleProcessingJobsFailed: async () => 0,
    };
    const queue: JobQueue = { enqueue: () => undefined };
    const app = createApp(store, queue);

    const first = await request(app)
      .get(`/api/v1/docs/jobs/${bigJob.job_id}`)
      .set("X-API-Key", "test-compression-key")
      .set("Accept-Encoding", "gzip");

    expect(first.status).toBe(200);
    expect(first.headers["content-encoding"]).toBe("gzip");
    expect(first.headers.etag).toBeTruthy();
    expect(first.body.status).toBe("done");
    expect(first.body.documents).toHaveLength(40);
    expect(Number(first.headers["content-length"])).toBeLessThan(
      Buffer.byteLength(JSON.stringify(first.body), "utf-8") * 0.35
    );

    // Gửi lại kèm If-None-Match -> vẫn trả 304 Not Modified không nén body rỗng
    const notModified = await request(app)
      .get(`/api/v1/docs/jobs/${bigJob.job_id}`)
      .set("X-API-Key", "test-compression-key")
      .set("Accept-Encoding", "gzip")
      .set("If-None-Match", first.headers.etag!);

    expect(notModified.status).toBe(304);
    expect(notModified.headers["content-encoding"]).toBeUndefined();
  });
});
