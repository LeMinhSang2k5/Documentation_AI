import { existsSync, statSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { LocalJobResult } from "../../../types/index.js";
import { DATA_DIR, METRICS_FILE, RESULT_FILE } from "../constants.js";
import { JobNotFoundError } from "../errors.js";
import type { JobMetrics, JobSource, LoadedJob } from "../types.js";

/** Đọc job từ thư mục data/jobs trên đĩa. */
export class JobReader implements JobSource {
  constructor(private readonly dataDir: string = DATA_DIR) {}

  /** Mọi <dataDir>/<job_id>/result.json */
  async list(): Promise<string[]> {
    if (!existsSync(this.dataDir)) return [];

    const entries = await readdir(this.dataDir, { withFileTypes: true });
    const files: string[] = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;

      const file = path.join(this.dataDir, entry.name, RESULT_FILE);
      if (existsSync(file)) files.push(file);
    }

    return files;
  }

  /** <input> là file json, thư mục job, hoặc job_id trong dataDir -> đường dẫn file json */
  resolve(input: string): string {
    for (const p of [input, path.join(this.dataDir, input)]) {
      if (!existsSync(p)) continue;
      const file = statSync(p).isDirectory() ? path.join(p, RESULT_FILE) : p;
      if (existsSync(file)) return file;
    }
    throw new JobNotFoundError(input);
  }

  /** Đọc result.json + metrics.json cạnh nó (nếu có). */
  async load(file: string): Promise<LoadedJob> {
    const job = JSON.parse(await readFile(file, "utf8")) as LocalJobResult;
    return { file, job, metrics: await this.loadMetrics(file) };
  }

  /** metrics.json cạnh result.json (pipeline ghi ra), không có thì null. */
  private async loadMetrics(file: string): Promise<JobMetrics | null> {
    const metricsFile = path.join(path.dirname(file), METRICS_FILE);
    if (!existsSync(metricsFile)) return null;
    return JSON.parse(await readFile(metricsFile, "utf8")) as JobMetrics;
  }
}
