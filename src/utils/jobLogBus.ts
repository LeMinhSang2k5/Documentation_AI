import { AsyncLocalStorage } from "node:async_hooks";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";

export type JobLogLevel = "INFO" | "WARN" | "ERROR";

export interface JobLogEntry {
  seq: number;
  ts: string;
  level: JobLogLevel;
  message: string;
  meta?: Record<string, unknown>;
}

export interface JobLogEndEvent {
  status: "done" | "failed";
}

const MAX_BUFFER_ENTRIES = 800;
const BUFFER_TTL_MS = 30 * 60 * 1000;
const SAFE_JOB_ID_RE = /^[a-zA-Z0-9_-]+$/;

const SECRET_PATTERNS: RegExp[] = [
  /\bdocai_(?:live|test|ro)_[A-Za-z0-9_-]{8,}\b/g,
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bghp_[A-Za-z0-9]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi,
];

const REDACTED_META_KEYS = new Set([
  "x-api-key",
  "api_key",
  "apikey",
  "authorization",
  "supabase_service_role_key",
  "headers",
  "password",
  "token",
  "secret",
]);

function redactString(input: string): string {
  let out = input;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  return out;
}

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[TRUNCATED]";
  if (typeof value === "string") {
    const cleaned = redactString(value);
    return cleaned.length > 500 ? `${cleaned.slice(0, 500)}…` : cleaned;
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (REDACTED_META_KEYS.has(k.toLowerCase())) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

interface JobLogBucket {
  entries: JobLogEntry[];
  nextSeq: number;
  finishedStatus?: "done" | "failed";
  cleanupTimer?: ReturnType<typeof setTimeout>;
  diskDir?: string;
}

const jobContextStorage = new AsyncLocalStorage<string>();
const emitter = new EventEmitter();
emitter.setMaxListeners(200);

const buckets = new Map<string, JobLogBucket>();

function isDiskPersistenceAllowed(): boolean {
  return !process.env.VITEST;
}

function getOrCreateBucket(jobId: string): JobLogBucket {
  let bucket = buckets.get(jobId);
  if (!bucket) {
    bucket = { entries: [], nextSeq: 1 };
    buckets.set(jobId, bucket);
  }
  return bucket;
}

function getDefaultLogPath(jobId: string, baseDir?: string): string | null {
  if (!SAFE_JOB_ID_RE.test(jobId)) return null;
  const root = baseDir ? path.resolve(baseDir) : path.resolve(process.cwd(), "data", "jobs");
  const targetDir = path.resolve(root, jobId);
  if (!targetDir.startsWith(root)) return null;
  return path.join(targetDir, "job.log");
}

function persistLogLineAsync(jobId: string, entry: JobLogEntry, baseDir?: string): void {
  if (!baseDir && !isDiskPersistenceAllowed()) return;
  const logPath = getDefaultLogPath(jobId, baseDir);
  if (!logPath) return;
  const line = `${JSON.stringify(entry)}\n`;
  void fs
    .mkdir(path.dirname(logPath), { recursive: true })
    .then(() => fs.appendFile(logPath, line, "utf8"))
    .catch(() => undefined);
}

/**
 * Chạy toàn bộ pipeline bất đồng bộ của một job bên trong AsyncLocalStorage context
 * để mọi lời gọi `logger.info/warn/error` tự động gắn với `jobId`.
 */
export function runWithJobLogContext<T>(jobId: string, fn: () => T): T {
  const bucket = getOrCreateBucket(jobId);
  if (bucket.cleanupTimer) {
    clearTimeout(bucket.cleanupTimer);
    bucket.cleanupTimer = undefined;
  }
  return jobContextStorage.run(jobId, fn);
}

export function getActiveLogJobId(): string | undefined {
  return jobContextStorage.getStore();
}

/**
 * Ghi nhận một dòng log vào ring buffer của job hiện tại (từ AsyncLocalStorage hoặc `meta.job_id`),
 * đồng thời phát realtime tới các client SSE đang lắng nghe job đó.
 */
export function emitJobLog(
  level: JobLogLevel,
  message: string,
  meta?: Record<string, unknown>,
  options?: { persistBaseDir?: string }
): JobLogEntry | null {
  const explicitJobId =
    typeof meta?.job_id === "string" && meta.job_id.trim() ? meta.job_id.trim() : undefined;
  const jobId = jobContextStorage.getStore() ?? explicitJobId;
  if (!jobId) return null;

  const bucket = getOrCreateBucket(jobId);
  const cleanMeta = meta
    ? (sanitizeValue(meta) as Record<string, unknown>)
    : undefined;
  const entry: JobLogEntry = {
    seq: bucket.nextSeq++,
    ts: new Date().toISOString(),
    level,
    message: redactString(message),
    ...(cleanMeta && Object.keys(cleanMeta).length > 0 ? { meta: cleanMeta } : {}),
  };

  bucket.entries.push(entry);
  if (bucket.entries.length > MAX_BUFFER_ENTRIES) {
    bucket.entries.splice(0, bucket.entries.length - MAX_BUFFER_ENTRIES);
  }

  persistLogLineAsync(jobId, entry, options?.persistBaseDir ?? bucket.diskDir);
  emitter.emit(`log:${jobId}`, entry);
  return entry;
}

/**
 * Đánh dấu job đã kết thúc để các kết nối SSE đóng gọn và lên lịch dọn RAM sau TTL.
 */
export function finishJobLogs(jobId: string, status: "done" | "failed"): void {
  const bucket = buckets.get(jobId);
  if (bucket) {
    bucket.finishedStatus = status;
    if (bucket.cleanupTimer) clearTimeout(bucket.cleanupTimer);
    bucket.cleanupTimer = setTimeout(() => {
      buckets.delete(jobId);
    }, BUFFER_TTL_MS);
    bucket.cleanupTimer.unref?.();
  }
  emitter.emit(`end:${jobId}`, { status } satisfies JobLogEndEvent);
}

/**
 * Đọc lịch sử log của job: ưu tiên ring buffer trong RAM, nếu không còn thì đọc từ `data/jobs/<job_id>/job.log`.
 */
export async function getJobLogHistory(
  jobId: string,
  options?: { baseDir?: string }
): Promise<JobLogEntry[]> {
  const bucket = buckets.get(jobId);
  if (bucket && bucket.entries.length > 0) {
    return [...bucket.entries];
  }

  const logPath = getDefaultLogPath(jobId, options?.baseDir);
  if (!logPath) return [];
  try {
    const raw = await fs.readFile(logPath, "utf8");
    const entries: JobLogEntry[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as JobLogEntry;
        if (parsed && typeof parsed.message === "string") {
          entries.push(parsed);
        }
      } catch {
        // ignore malformed partial line
      }
    }
    return entries.slice(-MAX_BUFFER_ENTRIES);
  } catch {
    return [];
  }
}

/**
 * Đăng ký lắng nghe log thời gian thực cho một `job_id`. Trả về hàm `unsubscribe()`.
 */
export function subscribeJobLogs(
  jobId: string,
  handlers: {
    onLog: (entry: JobLogEntry) => void;
    onEnd: (event: JobLogEndEvent) => void;
  }
): () => void {
  const logEvent = `log:${jobId}`;
  const endEvent = `end:${jobId}`;
  emitter.on(logEvent, handlers.onLog);
  emitter.on(endEvent, handlers.onEnd);
  return () => {
    emitter.off(logEvent, handlers.onLog);
    emitter.off(endEvent, handlers.onEnd);
  };
}

/** Chỉ dùng cho unit test để dọn sạch trạng thái RAM giữa các test case. */
export function clearJobLogBusForTest(): void {
  for (const bucket of buckets.values()) {
    if (bucket.cleanupTimer) clearTimeout(bucket.cleanupTimer);
  }
  buckets.clear();
}
