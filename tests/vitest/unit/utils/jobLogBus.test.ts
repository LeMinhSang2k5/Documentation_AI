import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearJobLogBusForTest,
  emitJobLog,
  finishJobLogs,
  getActiveLogJobId,
  getJobLogHistory,
  runWithJobLogContext,
  subscribeJobLogs,
  type JobLogEntry,
} from "../../../../src/utils/jobLogBus.js";
import { logger } from "../../../../src/utils/logger.js";

describe("jobLogBus (AsyncLocalStorage + Ring Buffer + Redaction)", () => {
  afterEach(() => {
    clearJobLogBusForTest();
  });

  it("isolates logs across concurrent async jobs via AsyncLocalStorage", async () => {
    const runJob = async (jobId: string, label: string) =>
      runWithJobLogContext(jobId, async () => {
        logger.info(`start ${label}`);
        await new Promise((r) => setTimeout(r, 15));
        logger.warn(`warn ${label}`, { step: "2/4" });
      });

    await Promise.all([runJob("job_a", "alpha"), runJob("job_b", "beta")]);

    const logsA = await getJobLogHistory("job_a");
    const logsB = await getJobLogHistory("job_b");

    expect(logsA.map((e) => e.message)).toEqual(["start alpha", "warn alpha"]);
    expect(logsB.map((e) => e.message)).toEqual(["start beta", "warn beta"]);
    expect(logsA[1]?.level).toBe("WARN");
    expect(logsA[1]?.meta).toEqual({ step: "2/4" });
  });

  it("redacts sensitive keys and Bearer tokens from messages and metadata", async () => {
    runWithJobLogContext("job_sec", () => {
      logger.error(
        "Failed with key docai_live_abc1234567890 and sk-secretkey999999999 and Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
        {
          authorization: "Bearer raw-token-value",
          nested: { token: "should-be-hidden", note: "AIzaSyD-1234567890abcdefghijklmno" },
        }
      );
    });

    const logs = await getJobLogHistory("job_sec");
    expect(logs).toHaveLength(1);
    const entry = logs[0]!;
    expect(entry.message).not.toContain("docai_live_abc1234567890");
    expect(entry.message).not.toContain("sk-secretkey999999999");
    expect(entry.message).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(entry.meta?.authorization).toBe("[REDACTED]");
    expect((entry.meta?.nested as Record<string, unknown>)?.token).toBe("[REDACTED]");
    expect((entry.meta?.nested as Record<string, unknown>)?.note).toBe("[REDACTED]");
  });

  it("streams live entries to subscribers and emits end event on finishJobLogs", () => {
    const received: JobLogEntry[] = [];
    let endedStatus: string | null = null;

    const unsub = subscribeJobLogs("job_live", {
      onLog: (entry) => received.push(entry),
      onEnd: (evt) => {
        endedStatus = evt.status;
      },
    });

    runWithJobLogContext("job_live", () => {
      logger.info("Cloning repository");
      logger.info("Parsing Tree-sitter AST");
    });
    finishJobLogs("job_live", "done");
    unsub();

    expect(received.map((e) => e.message)).toEqual([
      "Cloning repository",
      "Parsing Tree-sitter AST",
    ]);
    expect(endedStatus).toBe("done");
  });

  it("replays persisted logs from disk when RAM buffer is cleared", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "job-log-bus-"));
    try {
      runWithJobLogContext("job_disk_1", () => {
        emitJobLog("INFO", "Persisted line 1", { batch: 1 }, { persistBaseDir: tmpDir });
        emitJobLog("ERROR", "Persisted line 2", { code: 429 }, { persistBaseDir: tmpDir });
      });

      // Wait briefly for fire-and-forget async disk append
      await new Promise((r) => setTimeout(r, 120));
      clearJobLogBusForTest();

      const replayed = await getJobLogHistory("job_disk_1", { baseDir: tmpDir });
      expect(replayed.map((e) => e.message)).toEqual(["Persisted line 1", "Persisted line 2"]);
      expect(replayed[1]?.level).toBe("ERROR");
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it("reports active job id, supports explicit meta.job_id, and rejects unsafe job ids", async () => {
    expect(getActiveLogJobId()).toBeUndefined();
    runWithJobLogContext("job_ctx_check", () => {
      expect(getActiveLogJobId()).toBe("job_ctx_check");
    });

    // Outside ALS context: explicit meta.job_id still routes logs cleanly
    const emitted = emitJobLog("INFO", "Explicit route", {
      job_id: "job_explicit",
      list: ["a", { secret: "hidden" }],
      deep: { a: { b: { c: { d: { e: "too-deep" } } } } },
    });
    expect(emitted?.seq).toBe(1);
    expect(await getJobLogHistory("../escape")).toEqual([]);
    expect(await getJobLogHistory("non_existent_job_id")).toEqual([]);
  });
});
