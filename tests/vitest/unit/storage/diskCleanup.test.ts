import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LocalFileStorage,
  resolveDiskRetentionOptions,
} from "../../../../src/storage/fileStorage.js";
import type { LocalJobResult } from "../../../../src/types/index.js";

function makeSampleResult(jobId: string): LocalJobResult {
  return {
    job_id: jobId,
    status: "done",
    commit_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    code_map: [],
    documents: [],
  };
}

describe("LocalFileStorage automatic disk cleanup (TTL & maxJobs cap)", () => {
  let tmpRoot: string;
  let storage: LocalFileStorage;

  beforeEach(async () => {
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "docgen-disk-cleanup-"));
    storage = new LocalFileStorage(tmpRoot);
  });

  afterEach(async () => {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  async function seedJobWithAge(jobId: string, nowMs: number, ageMs: number): Promise<void> {
    await storage.saveJobResult(jobId, makeSampleResult(jobId));
    const jobDir = path.join(tmpRoot, "data", "jobs", jobId);
    const resultFile = path.join(jobDir, "result.json");
    const mtime = new Date(nowMs - ageMs);
    await fs.utimes(resultFile, mtime, mtime);
    await fs.utimes(jobDir, mtime, mtime);
  }

  it("trả về 0 khi thư mục data/jobs chưa tồn tại", async () => {
    const res = await storage.cleanupOldJobs({ maxAgeMs: 60_000, maxJobs: 10 });
    expect(res).toEqual({
      scannedCount: 0,
      deletedJobIds: [],
      keptCount: 0,
    });
  });

  it("xóa job quá hạn TTL (maxAgeMs) và giữ lại job mới hơn hoặc nằm trong excludeJobIds", async () => {
    const now = 1_750_000_000_000;
    const dayMs = 86_400_000;

    await seedJobWithAge("job_expired_1", now, 10 * dayMs);
    await seedJobWithAge("job_expired_protected", now, 12 * dayMs);
    await seedJobWithAge("job_fresh_1", now, 2 * dayMs);

    const res = await storage.cleanupOldJobs({
      maxAgeMs: 7 * dayMs,
      maxJobs: 0,
      excludeJobIds: ["job_expired_protected"],
      nowMs: now,
    });

    expect(res.scannedCount).toBe(3);
    expect(res.deletedJobIds).toEqual(["job_expired_1"]);
    expect(res.keptCount).toBe(2);

    await expect(fs.access(path.join(tmpRoot, "data", "jobs", "job_expired_1"))).rejects.toThrow();
    await expect(
      fs.access(path.join(tmpRoot, "data", "jobs", "job_expired_protected"))
    ).resolves.toBeUndefined();
    await expect(
      fs.access(path.join(tmpRoot, "data", "jobs", "job_fresh_1"))
    ).resolves.toBeUndefined();
  });

  it("giới hạn tối đa maxJobs (xóa từ cũ nhất) nhưng không bao giờ xóa job trong excludeJobIds và bỏ qua thư mục không hợp lệ", async () => {
    const now = 1_750_000_000_000;
    const minMs = 60_000;

    await seedJobWithAge("job_oldest", now, 40 * minMs);
    await seedJobWithAge("job_protected_old", now, 35 * minMs);
    await seedJobWithAge("job_mid", now, 20 * minMs);
    await seedJobWithAge("job_newest", now, 5 * minMs);

    // Tạo 1 file lạ và 1 thư mục tên chứa ký tự không hợp lệ để đảm bảo không bị đụng tới
    await fs.writeFile(path.join(tmpRoot, "data", "jobs", "README.txt"), "keep", "utf-8");
    await fs.mkdir(path.join(tmpRoot, "data", "jobs", "weird.dir"), { recursive: true });

    const res = await storage.cleanupOldJobs({
      maxAgeMs: 0,
      maxJobs: 2,
      excludeJobIds: ["job_protected_old"],
      nowMs: now,
    });

    expect(res.scannedCount).toBe(4);
    expect(res.deletedJobIds).toEqual(["job_oldest"]);
    expect(res.keptCount).toBe(3); // job_newest, job_mid + job_protected_old (protected)

    await expect(fs.access(path.join(tmpRoot, "data", "jobs", "job_oldest"))).rejects.toThrow();
    await expect(
      fs.access(path.join(tmpRoot, "data", "jobs", "job_protected_old"))
    ).resolves.toBeUndefined();
    await expect(fs.access(path.join(tmpRoot, "data", "jobs", "job_mid"))).resolves.toBeUndefined();
    await expect(
      fs.access(path.join(tmpRoot, "data", "jobs", "job_newest"))
    ).resolves.toBeUndefined();
    await expect(
      fs.access(path.join(tmpRoot, "data", "jobs", "README.txt"))
    ).resolves.toBeUndefined();
    await expect(
      fs.access(path.join(tmpRoot, "data", "jobs", "weird.dir"))
    ).resolves.toBeUndefined();
  });

  it("fallback sang mtime của thư mục job khi chưa có result.json và đọc cấu hình env chuẩn", async () => {
    const now = 1_750_000_000_000;
    const emptyJobDir = path.join(tmpRoot, "data", "jobs", "job_empty_dir");
    await fs.mkdir(emptyJobDir, { recursive: true });
    const oldTime = new Date(now - 5 * 86_400_000);
    await fs.utimes(emptyJobDir, oldTime, oldTime);

    const res = await storage.cleanupOldJobs({
      maxAgeMs: 2 * 86_400_000,
      maxJobs: 10,
      nowMs: now,
    });
    expect(res.deletedJobIds).toEqual(["job_empty_dir"]);

    const envDefaults = resolveDiskRetentionOptions({});
    expect(envDefaults.maxAgeMs).toBe(7 * 86_400_000);
    expect(envDefaults.maxJobs).toBe(200);

    const envCustom = resolveDiskRetentionOptions({
      LOCAL_JOBS_RETENTION_DAYS: "3",
      LOCAL_JOBS_MAX_COUNT: "50",
    });
    expect(envCustom.maxAgeMs).toBe(3 * 86_400_000);
    expect(envCustom.maxJobs).toBe(50);

    const envDisabled = resolveDiskRetentionOptions({
      LOCAL_JOBS_RETENTION_DAYS: "0",
      LOCAL_JOBS_MAX_COUNT: "0",
    });
    expect(envDisabled.maxAgeMs).toBe(0);
    expect(envDisabled.maxJobs).toBe(0);
  });
});
