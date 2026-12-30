import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalFileStorage } from "../../../../src/storage/fileStorage.js";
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

describe("LocalFileStorage.pruneOldJobDirs() with excludeJobIds protection", () => {
  const prevRetentionDays = process.env.LOCAL_JOB_RETENTION_DAYS;
  const prevMaxDirs = process.env.MAX_LOCAL_JOB_DIRS;
  let tmpRoot: string;
  let storage: LocalFileStorage;

  beforeEach(async () => {
    delete process.env.LOCAL_JOB_RETENTION_DAYS;
    delete process.env.MAX_LOCAL_JOB_DIRS;
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "docgen-disk-cleanup-"));
    storage = new LocalFileStorage(tmpRoot);
  });

  afterEach(async () => {
    if (prevRetentionDays === undefined) delete process.env.LOCAL_JOB_RETENTION_DAYS;
    else process.env.LOCAL_JOB_RETENTION_DAYS = prevRetentionDays;
    if (prevMaxDirs === undefined) delete process.env.MAX_LOCAL_JOB_DIRS;
    else process.env.MAX_LOCAL_JOB_DIRS = prevMaxDirs;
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
    const res = await storage.pruneOldJobDirs({ maxAgeDays: 7, maxDirs: 10 });
    expect(res).toEqual({
      scanned: 0,
      deletedJobIds: [],
      kept: 0,
    });
  });

  it("xóa job quá hạn ngày (maxAgeDays) và bảo vệ tuyệt đối job nằm trong excludeJobIds", async () => {
    const now = 1_750_000_000_000;
    const dayMs = 86_400_000;

    await seedJobWithAge("job_expired_1", now, 10 * dayMs);
    await seedJobWithAge("job_expired_protected", now, 12 * dayMs);
    await seedJobWithAge("job_fresh_1", now, 2 * dayMs);

    const res = await storage.pruneOldJobDirs({
      maxAgeDays: 7,
      maxDirs: 0,
      excludeJobIds: ["job_expired_protected"],
      nowMs: now,
    });

    expect(res.scanned).toBe(3);
    expect(res.deletedJobIds).toEqual(["job_expired_1"]);
    expect(res.kept).toBe(2);

    await expect(fs.access(path.join(tmpRoot, "data", "jobs", "job_expired_1"))).rejects.toThrow();
    await expect(
      fs.access(path.join(tmpRoot, "data", "jobs", "job_expired_protected"))
    ).resolves.toBeUndefined();
    await expect(
      fs.access(path.join(tmpRoot, "data", "jobs", "job_fresh_1"))
    ).resolves.toBeUndefined();
  });

  it("giới hạn tối đa maxDirs (xóa từ cũ nhất) nhưng không bao giờ xóa job trong excludeJobIds và bỏ qua thư mục không hợp lệ", async () => {
    const now = 1_750_000_000_000;
    const minMs = 60_000;

    await seedJobWithAge("job_oldest", now, 40 * minMs);
    await seedJobWithAge("job_protected_old", now, 35 * minMs);
    await seedJobWithAge("job_mid", now, 20 * minMs);
    await seedJobWithAge("job_newest", now, 5 * minMs);

    // Tạo 1 file lạ và 1 thư mục tên chứa ký tự không hợp lệ để đảm bảo không bị đụng tới
    await fs.writeFile(path.join(tmpRoot, "data", "jobs", "README.txt"), "keep", "utf-8");
    await fs.mkdir(path.join(tmpRoot, "data", "jobs", "weird.dir"), { recursive: true });

    const res = await storage.pruneOldJobDirs({
      maxAgeDays: 0,
      maxDirs: 2,
      excludeJobIds: ["job_protected_old"],
      nowMs: now,
    });

    expect(res.scanned).toBe(4);
    expect(res.deletedJobIds).toEqual(["job_oldest"]);
    expect(res.kept).toBe(3); // job_newest, job_mid + job_protected_old (protected)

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

  it("đọc đúng bộ biến env chuẩn LOCAL_JOB_RETENTION_DAYS và MAX_LOCAL_JOB_DIRS", async () => {
    const now = 1_750_000_000_000;
    const dayMs = 86_400_000;
    const emptyJobDir = path.join(tmpRoot, "data", "jobs", "job_empty_dir");
    await fs.mkdir(emptyJobDir, { recursive: true });
    const oldTime = new Date(now - 5 * dayMs);
    await fs.utimes(emptyJobDir, oldTime, oldTime);

    process.env.LOCAL_JOB_RETENTION_DAYS = "2";
    process.env.MAX_LOCAL_JOB_DIRS = "10";
    const res = await storage.pruneOldJobDirs({ nowMs: now });
    expect(res.deletedJobIds).toEqual(["job_empty_dir"]);

    // Khi đặt 0/0 -> tắt dọn hoàn toàn
    process.env.LOCAL_JOB_RETENTION_DAYS = "0";
    process.env.MAX_LOCAL_JOB_DIRS = "0";
    expect(await storage.pruneOldJobDirs({ nowMs: now })).toEqual({
      scanned: 0,
      deletedJobIds: [],
      kept: 0,
    });
  });
});
