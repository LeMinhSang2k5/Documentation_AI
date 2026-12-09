/**
 * Chạy 1 lượt benchmark qua HTTP API thật (POST /analyze -> GET /jobs/:id) với DOC_GRANULARITY=module|node.
 * - Không đụng Supabase: dùng JobStore trong RAM, kết quả ghi vào --out.
 * - Khóa model: chặn bước tự dò model dự phòng của LLMClient để 2 chế độ luôn dùng đúng 1 model.
 * - Ghi lại từng request Gemini (status, modelVersion, token) nhưng KHÔNG ghi header/API key.
 *
 * npx tsx experiments/granularity/runBenchmark.ts --mode node --repo-url <url> --branch <b> --commit <sha> \
 *   --model gemini-3.5-flash-lite --llm-env <.env> --delay 8000 --out <thư mục trống>
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { parseArgs } from "node:util";
import { LLMClient } from "../../src/ai_harness/llmClient.js";
import { MetricsTracker } from "../../src/ai_harness/metrics.js";
import { TreeSitterJobQueue } from "../../src/api/jobQueue.js";
import { createApp } from "../../src/index.js";
import { LocalFileStorage } from "../../src/storage/fileStorage.js";
import type { JobStore } from "../../src/storage/jobStore.js";
import type { JobPatch, JobRecord, NewJobRecord } from "../../src/types/index.js";

const { values: args } = parseArgs({
  options: {
    mode: { type: "string" },
    "repo-url": { type: "string" },
    branch: { type: "string", default: "main" },
    commit: { type: "string" },
    model: { type: "string" },
    "llm-env": { type: "string" },
    delay: { type: "string", default: "8000" },
    out: { type: "string" },
  },
});
const need = (key: keyof typeof args): string => {
  const v = args[key];
  if (!v) throw new Error(`Thiếu --${key}`);
  return v;
};

const mode = need("mode");
if (mode !== "module" && mode !== "node") throw new Error("--mode phải là module | node");
const outDir = path.resolve(need("out"));
if (fs.existsSync(outDir)) throw new Error(`--out đã tồn tại: ${outDir}`);
const model = need("model");

// Chỉ nạp LLM_* từ file env (không nạp khóa Supabase hay biến khác)
for (const line of fs.readFileSync(need("llm-env"), "utf8").split(/\r?\n/)) {
  const m = /^(LLM_(?:PROVIDER|API_KEY|BASE_URL))=(.*)$/.exec(line);
  if (m) process.env[m[1]!] = m[2]!.trim().replace(/^["']|["']$/g, "");
}
const secret = process.env.LLM_API_KEY ?? "";
if (!secret) throw new Error("LLM_API_KEY trống: từ chối chạy để không rơi về mock.");
process.env.LLM_MODEL = model;
process.env.API_KEY = crypto.randomBytes(16).toString("hex");
process.env.MAX_AI_MODULES = "50";
process.env.MAX_NODES_PER_DOC = "60";
process.env.MAX_AI_NODE_BATCHES = "40";
process.env.DOC_GROUPING_MODE = "feature";
process.env.DOC_GRANULARITY = mode;

fs.mkdirSync(outDir, { recursive: true });
const redact = (s: string): string => s.split(secret).join("[REDACTED]");
const append = (file: string, row: unknown): void =>
  fs.appendFileSync(path.join(outDir, file), `${redact(JSON.stringify(row))}\n`);

for (const level of ["log", "warn", "error"] as const) {
  const orig = console[level].bind(console);
  console[level] = (...parts: unknown[]) => {
    const line = redact(parts.map(String).join(" "));
    fs.appendFileSync(path.join(outDir, "run.log"), `${line}\n`);
    orig(line);
  };
}

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!url.includes("generativelanguage.googleapis.com")) return realFetch(input, init);
  if (!url.includes(":generateContent")) {
    append("http.jsonl", { at: Date.now(), blocked: "model_fallback_discovery" });
    return new Response("{}", { status: 503 });
  }
  const started = Date.now();
  try {
    const res = await realFetch(input, init);
    const body = (await res.clone().json().catch(() => ({}))) as {
      modelVersion?: string;
      usageMetadata?: Record<string, unknown>;
      candidates?: Array<{ finishReason?: string }>;
      error?: { status?: string; message?: string };
    };
    append("http.jsonl", {
      at: started,
      ms: Date.now() - started,
      status: res.status,
      model_version: body.modelVersion,
      usage: body.usageMetadata,
      finish: body.candidates?.[0]?.finishReason,
      error: body.error ? `${body.error.status}: ${body.error.message?.slice(0, 300)}` : undefined,
    });
    return res;
  } catch (err) {
    append("http.jsonl", { at: started, ms: Date.now() - started, status: 0, error: String(err) });
    throw err;
  }
};

const origGenerate = LLMClient.prototype.generate;
LLMClient.prototype.generate = async function (request) {
  const base = {
    at: Date.now(),
    mode: request.mockContext?.mode,
    target: request.mockContext?.filePath,
    attempt: request.mockContext?.retryAttempt,
    requested_nodes:
      request.mockContext?.mode === "node_batch"
        ? request.mockContext.codeMap.map((n) => n.node_id)
        : undefined,
    prompt: request.userPrompt,
  };
  try {
    const res = await origGenerate.call(this, request);
    append("calls.jsonl", {
      ...base,
      usage: res.usage,
      ms: res.latencyMs,
      tools: res.toolCallsLog,
      raw: res.rawText,
    });
    return res;
  } catch (err) {
    append("calls.jsonl", { ...base, error: String(err) });
    throw err;
  }
};

let summary: ReturnType<MetricsTracker["summarize"]> | undefined;
const origSummarize = MetricsTracker.prototype.summarize;
MetricsTracker.prototype.summarize = function () {
  summary = origSummarize.call(this);
  return summary;
};

class MemoryJobStore implements JobStore {
  private readonly rows = new Map<string, JobRecord>();
  async create(job: NewJobRecord): Promise<JobRecord> {
    const now = new Date().toISOString();
    const row = { ...job, created_at: now, updated_at: now };
    this.rows.set(job.job_id, row);
    return row;
  }
  async get(id: string): Promise<JobRecord | null> {
    return this.rows.get(id) ?? null;
  }
  async update(id: string, patch: JobPatch): Promise<JobRecord> {
    const prev = this.rows.get(id);
    if (!prev) throw new Error(`Missing job ${id}`);
    const row = { ...prev, ...patch, updated_at: new Date().toISOString() };
    this.rows.set(id, row);
    return row;
  }
}

const store = new MemoryJobStore();
const queue = new TreeSitterJobQueue(store, new LocalFileStorage(outDir), {
  reposBaseDir: path.join(outDir, "repos"),
  keepClonedRepo: true,
  interDocDelayMs: Number(args.delay),
});
const server = createApp(store, queue).listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/docs`;
const headers = { "Content-Type": "application/json", "X-API-Key": process.env.API_KEY };

const started = Date.now();
const post = await fetch(`${baseUrl}/analyze`, {
  method: "POST",
  headers,
  body: JSON.stringify({
    repo_url: need("repo-url"),
    branch: args.branch,
    commit_sha: need("commit"),
    changed_files: [],
  }),
});
const accepted = (await post.json()) as { job_id: string };
if (post.status !== 202) throw new Error(`POST /analyze -> ${post.status} ${JSON.stringify(accepted)}`);

let job: { status: string; commit_sha?: string; error?: unknown };
let httpStatus: number;
do {
  await new Promise((r) => setTimeout(r, 3000));
  const res = await fetch(`${baseUrl}/jobs/${accepted.job_id}`, { headers });
  httpStatus = res.status;
  job = (await res.json()) as typeof job;
} while (httpStatus === 200 && job.status === "processing");
server.close();

fs.writeFileSync(path.join(outDir, "api-response.json"), JSON.stringify(job, null, 2));
fs.writeFileSync(
  path.join(outDir, "run.json"),
  redact(
    JSON.stringify(
      {
        mode,
        model,
        job_id: accepted.job_id,
        status: job.status,
        error: job.error,
        http_status: httpStatus,
        repo_url: args["repo-url"],
        requested_commit: args.commit,
        resolved_commit: job.commit_sha,
        delay_ms: Number(args.delay),
        wall_ms: Date.now() - started,
        metrics_summary: summary,
      },
      null,
      2
    )
  )
);
const jobDir = path.join(outDir, "data", "jobs", accepted.job_id);
for (const f of ["result.json", "metrics.json"]) {
  if (fs.existsSync(path.join(jobDir, f))) fs.copyFileSync(path.join(jobDir, f), path.join(outDir, f));
}
console.log(`DONE ${mode} status=${job.status} out=${outDir}`);
process.exitCode = job.status === "done" ? 0 : 1;
