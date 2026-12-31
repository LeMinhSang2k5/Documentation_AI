import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildFeatureRollupDocs,
  buildUniqueNodeDocPaths,
  computeIncrementalOverviewDiffSummary,
  DEFAULT_STRUCTURED_JSON_PROMPT,
  generateDocumentWithSelfCheck,
  generateNodeDocsInBatches,
  generateOverviewDocumentWithSelfCheck,
  LLMClient,
  MetricsTracker,
  patchOverviewDocumentWithSelfCheck,
  resolveLlmMinStartGapMs,
  resolveLlmTargetRpm,
  RpmTokenBucket,
  validateFinalJobOutput,
  type LLMProviderName,
} from "../ai_harness/index.js";
import {
  analyzeRepositoryToCodeMap,
  computeCallGraphPageRank,
  computeRepoNodeHashes,
  extractNodeHashesFromMetadata,
  groupFilesByBusinessFeature,
} from "../parser/index.js";
import type { LocalFileStorage } from "../storage/fileStorage.js";
import type { JobStore } from "../storage/jobStore.js";
import type {
  AnalyzeRequest,
  CodeMapNode,
  DetectedProjectInfo,
  DocGranularity,
  DocItem,
  JobProgress,
  JobProgressStage,
  LocalJobResult,
  ParsedFile,
  SampleOutputData,
} from "../types/index.js";
import { fileExists, readJsonFile } from "../utils/fileIO.js";
import {
  cloneGithubRepository,
  diffChangedFilesBetweenCommits,
  isCommitAncestor,
} from "../utils/gitClient.js";
import { publishJobProgress } from "../utils/jobEventBus.js";
import { finishJobLogs, runWithJobLogContext } from "../utils/jobLogBus.js";
import { logger } from "../utils/logger.js";

/**
 * Rút tóm tắt ngắn (1 câu) từ một `DocItem` tái sử dụng để nạp vào `initialSummaryCache`
 * phục vụ Graph-Lookup cho các hàm cha cần viết lại.
 */
function extractReusableSummary(doc: DocItem): string {
  const purposeSpec = doc.specs?.find((s) => /mục đích|purpose/i.test(s.key)) ?? doc.specs?.[0];
  if (purposeSpec?.value?.trim()) {
    return purposeSpec.value.trim().slice(0, 260);
  }
  const firstLine = doc.markdown
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !l.startsWith("#"));
  return (firstLine ?? doc.title).slice(0, 260);
}

export interface IncrementalNodeReuseOptions {
  /** Bảng `node_id -> 12-hex AST hash` (`file_header_hash + body_hash`) từ `metadata.node_hashes` của job `done` trước */
  prevNodeHashes?: Record<string, string> | null;
  /** Bảng `node_id -> 12-hex AST hash` vừa tính cho commit hiện tại */
  currNodeHashes?: Record<string, string> | null;
}

export interface IncrementalNodeReusePlan {
  nodesToRegenerate: CodeMapNode[];
  reusedDocs: DocItem[];
  reusedSummaryCache: Map<string, string>;
  /** Số hàm nằm trong `changedFiles` nhưng được bỏ qua tái sinh nhờ khớp AST hash cấp hàm */
  hashSkippedNodesCount: number;
  /** Số hàm bị đánh dấu bẩn trực tiếp ở Bước 1 (trước khi mở rộng 1-hop) */
  directlyDirtyCount: number;
  /** Số hàm cha gọi trực tiếp bị kéo vào tái sinh do 1-hop Blast Radius (Bước 2) */
  blastRadiusCount: number;
}

/**
 * Lập kế hoạch **Auto-Incremental Doc Reuse** ở chế độ `node` (1 node_id = 1 DocItem):
 * - **Bước 1 (`directlyDirty`):**
 *   - Đánh dấu bẩn mọi node mới chưa có doc hoặc có danh sách `calls` thay đổi so với `prevCodeMap`.
 *   - Với node nằm trong `changedFiles`: nếu có cả `prevNodeHashes` và `currNodeHashes` (Bước 5 — AST Hash
 *     `file_header_hash + body_hash`), CHỈ đánh dấu bẩn khi `node_hash` thực sự thay đổi; nếu job cũ chưa có
 *     `node_hashes` hoặc không đọc được file thì fallback an toàn sang đánh dấu bẩn ở mức file.
 * - **Bước 2 (1-hop Blast Radius):** Mọi hàm cha gọi trực tiếp tới hàm bẩn ở Bước 1 cũng được đưa vào
 *   `nodesToRegenerate` để cập nhật ngữ cảnh mới.
 * - Các hàm không đổi được tái sử dụng nguyên vẹn `DocItem` (đồng bộ `path` nếu hàm overloaded dịch dòng)
 *   và nạp tóm tắt vào `reusedSummaryCache`.
 */
export function planIncrementalNodeReuse(
  fullCodeMap: CodeMapNode[],
  prevCodeMap: CodeMapNode[],
  prevDocuments: DocItem[],
  changedFiles: string[],
  options: IncrementalNodeReuseOptions = {}
): IncrementalNodeReusePlan {
  const changedFileSet = new Set(
    changedFiles.map((f) => f.trim().replace(/\\/g, "/").replace(/^\/+/, ""))
  );
  const prevNodeHashes = options.prevNodeHashes ?? null;
  const currNodeHashes = options.currNodeHashes ?? null;

  const prevDocByNodeId = new Map<string, DocItem>();
  for (const doc of prevDocuments) {
    if (doc.path === "overview.md") continue;
    if (doc.source_node_ids.length === 1) {
      prevDocByNodeId.set(doc.source_node_ids[0]!, doc);
    }
  }

  const prevCallsSigByNodeId = new Map<string, string>();
  for (const n of prevCodeMap) {
    prevCallsSigByNodeId.set(n.node_id, [...n.calls].sort().join("|"));
  }

  const directlyDirty = new Set<string>();
  let hashSkippedNodesCount = 0;

  for (const node of fullCodeMap) {
    const normalizedPath = node.file_path.replace(/\\/g, "/").replace(/^\/+/, "");
    const currCallsSig = [...node.calls].sort().join("|");
    const prevCallsSig = prevCallsSigByNodeId.get(node.node_id);

    if (!prevDocByNodeId.has(node.node_id) || prevCallsSig !== currCallsSig) {
      directlyDirty.add(node.node_id);
      continue;
    }

    if (changedFileSet.has(normalizedPath)) {
      const prevHash = prevNodeHashes?.[node.node_id];
      const currHash = currNodeHashes?.[node.node_id];
      if (prevHash && currHash && prevHash === currHash) {
        // Bước 5: Thân hàm & header file không hề thay đổi dù file có hàm khác bị sửa -> cứu tái sử dụng!
        hashSkippedNodesCount += 1;
      } else {
        directlyDirty.add(node.node_id);
      }
    }
  }

  // Mở rộng 1-hop callers (hàm cha gọi trực tiếp tới hàm thay đổi)
  const dirtyNodeIds = new Set<string>(directlyDirty);
  let blastRadiusCount = 0;
  for (const node of fullCodeMap) {
    if (dirtyNodeIds.has(node.node_id)) continue;
    if (node.calls.some((calleeId) => directlyDirty.has(calleeId))) {
      dirtyNodeIds.add(node.node_id);
      blastRadiusCount += 1;
    }
  }

  const uniquePathsByNodeId = buildUniqueNodeDocPaths(fullCodeMap);
  const nodesToRegenerate: CodeMapNode[] = [];
  const reusedDocs: DocItem[] = [];
  const reusedSummaryCache = new Map<string, string>();

  for (const node of fullCodeMap) {
    if (dirtyNodeIds.has(node.node_id)) {
      nodesToRegenerate.push(node);
    } else {
      const prevDoc = prevDocByNodeId.get(node.node_id);
      if (prevDoc) {
        const expectedPath = uniquePathsByNodeId.get(node.node_id);
        const syncedDoc =
          expectedPath && prevDoc.path !== expectedPath
            ? { ...prevDoc, path: expectedPath }
            : prevDoc;
        reusedDocs.push(syncedDoc);
        reusedSummaryCache.set(node.node_id, extractReusableSummary(syncedDoc));
      } else {
        nodesToRegenerate.push(node);
      }
    }
  }

  return {
    nodesToRegenerate,
    reusedDocs,
    reusedSummaryCache,
    hashSkippedNodesCount,
    directlyDirtyCount: directlyDirty.size,
    blastRadiusCount,
  };
}

function isEnvTruthyFlag(val: string | undefined, defaultValue: boolean): boolean {
  if (val === undefined || val.trim() === "") return defaultValue;
  const n = val.trim().toLowerCase();
  if (n === "true" || n === "1" || n === "yes") return true;
  if (n === "false" || n === "0" || n === "no") return false;
  return defaultValue;
}

/** Số lượng job chờ mặc định tối đa trong pendingQueue trước khi từ chối 503 (SEC-03). */
export const DEFAULT_MAX_PENDING_JOBS = 50;
/** Thời gian tối đa mặc định (ms) cho một job phân tích trước khi tự hủy và nhả slot (15 phút; 0 = tắt). */
export const DEFAULT_JOB_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * Lỗi ném ra khi hàng đợi chờ `pendingQueue` đã đạt trần tối đa (chống DoS RAM).
 */
export class QueueOverloadedError extends Error {
  constructor(public readonly maxQueueSize: number) {
    super(`Analysis job queue is full (max pending jobs: ${maxQueueSize})`);
    this.name = "QueueOverloadedError";
  }
}

/**
 * Lỗi ném ra khi nhận yêu cầu enqueue mới trong lúc server đang thực hiện Graceful Shutdown.
 */
export class QueueShuttingDownError extends Error {
  constructor() {
    super("Analysis job queue is shutting down and no longer accepts new jobs");
    this.name = "QueueShuttingDownError";
  }
}

export interface JobQueueShutdownResult {
  abortedQueuedJobIds: string[];
  completedActiveJobIds: string[];
  timedOutActiveJobIds: string[];
}

interface InternalJobProgress {
  percent: number;
  stage: JobProgressStage;
  message: string;
  completed_steps: number;
  total_steps: number;
  startedAtMs: number;
}

function toJobProgress(entry: InternalJobProgress): JobProgress {
  return {
    percent: entry.percent,
    stage: entry.stage,
    message: entry.message,
    completed_steps: entry.completed_steps,
    total_steps: entry.total_steps,
    elapsed_seconds: Math.max(0, Math.floor((Date.now() - entry.startedAtMs) / 1000)),
  };
}

function computeDocGenPercent(completed: number, total: number): number {
  if (total <= 0) return 85;
  return Math.min(85, Math.max(25, 25 + Math.round((completed / total) * 60)));
}

/**
 * Giao diện chuẩn (Interface) cho hàng đợi xử lý tác vụ chạy ngầm.
 * Controller chỉ phụ thuộc vào interface này (Dependency Inversion) để dễ dàng
 * chuyển đổi giữa MockJobQueue (khi chạy test) và TreeSitterJobQueue (khi chạy thật).
 */
export interface JobQueue {
  /** Đẩy 1 job vào tiến trình chạy nền bất đồng bộ (tuyệt đối không block HTTP response 202). */
  enqueue(jobId: string, payload: AnalyzeRequest): void;
  /** Kiểm tra hàng đợi chờ đã đạt trần tối đa hay chưa (controller gọi trước jobStore.create). */
  isFull?(): boolean;
  /** Trả số lượng job đang chờ trong hàng đợi (phục vụ giám sát & kiểm thử). */
  getPendingCount?(): number;
  /** Kiểm tra job_id hiện có thực sự đang chạy hoặc đang chờ trong hàng đợi RAM của tiến trình này không. */
  hasJob?(jobId: string): boolean;
  /** Đọc tiến độ trực tiếp từ RAM (0 query DB) khi job đang chạy; trả `null` nếu job đã xong hoặc không có trong RAM. */
  getProgress?(jobId: string): JobProgress | null;
  /** Trả về độ mịn mặc định của worker (`module` | `node`) để controller đồng bộ cache & policy. */
  getDefaultGranularity?(): DocGranularity;
  /** Cho biết hàng đợi đang trong trạng thái Graceful Shutdown (từ chối nhận job mới). */
  isShuttingDown?(): boolean;
  /** Dừng nhận job mới, hủy job đang chờ và chờ job đang chạy kết thúc trong giới hạn `timeoutMs`. */
  shutdown?(options?: { timeoutMs?: number }): Promise<JobQueueShutdownResult>;
}

/** Cấu hình tùy chọn cho hàng đợi giả lập MockJobQueue. */
export interface MockJobQueueOptions {
  /** Độ trễ giả lập (ms) trước khi job chuyển từ 'processing' sang 'done'. Mặc định: 2000ms. */
  delayMs?: number;
  /** Đường dẫn tới file JSON kết quả mẫu dùng để trả về khi giả lập. */
  sampleFilePath?: string;
}

const PRESERVED_OWNER_METADATA_KEYS = ["api_key_id", "owner_user_id", "api_key_name"] as const;

/**
 * Giữ lại thông tin chủ sở hữu API Key (`owner_user_id`, `api_key_id`, `api_key_name`)
 * đã gắn lúc `POST /analyze` để không bị ghi đè mất khi worker cập nhật `metadata` lúc job `done`.
 */
async function preserveOwnerMetadata(
  jobStore: JobStore,
  jobId: string,
  nextMetadata: Record<string, unknown>
): Promise<Record<string, unknown>> {
  try {
    const existing = await jobStore.get(jobId);
    const prevMeta = existing?.metadata ?? {};
    const preserved: Record<string, unknown> = {};
    for (const key of PRESERVED_OWNER_METADATA_KEYS) {
      if (prevMeta[key] !== undefined) {
        preserved[key] = prevMeta[key];
      }
    }
    return { ...preserved, ...nextMetadata };
  } catch {
    return nextMetadata;
  }
}

/**
 * Hàng đợi giả lập (Mock) dùng cho bộ kiểm thử tự động (npm run test:api).
 * Không clone GitHub hay gọi LLM thật; chỉ chờ delayMs rồi đọc file JSON mẫu để ghi kết quả.
 */
export class MockJobQueue implements JobQueue {
  private readonly delayMs: number;
  private readonly sampleFilePath: string;
  private readonly activeJobIds = new Set<string>();
  private readonly progressByJobId = new Map<string, InternalJobProgress>();

  constructor(
    private readonly jobStore: JobStore,
    private readonly fileStorage: LocalFileStorage,
    options: MockJobQueueOptions = {}
  ) {
    this.delayMs = options.delayMs ?? 2000;
    this.sampleFilePath =
      options.sampleFilePath ?? path.resolve(process.cwd(), "src", "data", "sample-output.json");
  }

  hasJob(jobId: string): boolean {
    return this.activeJobIds.has(jobId);
  }

  getProgress(jobId: string): JobProgress | null {
    const entry = this.progressByJobId.get(jobId);
    return entry ? toJobProgress(entry) : null;
  }

  /**
   * Lên lịch chạy ngầm sau khoảng delayMs để mô phỏng trạng thái "processing" -> "done".
   * Gọi timer.unref() để bộ đếm giờ không giữ tiến trình test bị treo nếu test kết thúc sớm.
   */
  enqueue(jobId: string, payload: AnalyzeRequest): void {
    const startedAt = Date.now();
    this.activeJobIds.add(jobId);
    this.progressByJobId.set(jobId, {
      percent: 10,
      stage: "queued",
      message: "Đang xử lý tác vụ giả lập",
      completed_steps: 0,
      total_steps: 1,
      startedAtMs: startedAt,
    });

    const timer = setTimeout(() => {
      void runWithJobLogContext(jobId, () => this.processMockJob(jobId, payload, startedAt)).finally(
        () => {
          this.activeJobIds.delete(jobId);
          this.progressByJobId.delete(jobId);
        }
      );
    }, this.delayMs);

    timer.unref?.();
  }

  /**
   * Tìm đường dẫn file JSON mẫu hợp lệ:
   * Ưu tiên src/data/sample-output.json; nếu thiếu thì fallback sang
   * experiments/results/week1/sample_for_group_2_2.json (và đường dẫn cũ experiments/results/sample_for_group_2_2.json).
   */
  private async resolveMockSamplePath(): Promise<string> {
    if (await fileExists(this.sampleFilePath)) {
      return this.sampleFilePath;
    }
    const fallbacks = [
      path.resolve(process.cwd(), "experiments", "results", "week1", "sample_for_group_2_2.json"),
      path.resolve(process.cwd(), "experiments", "results", "sample_for_group_2_2.json"),
    ];
    for (const fallback of fallbacks) {
      if (await fileExists(fallback)) {
        return fallback;
      }
    }
    return this.sampleFilePath;
  }

  /**
   * Thực thi tác vụ giả lập:
   * Đọc file mẫu -> ghi ra data/jobs/<job_id>/result.json -> cập nhật JobStore sang "done".
   * Nếu có lỗi sẽ bắt gọn trong try/catch và đánh dấu job sang "failed".
   */
  private async processMockJob(
    jobId: string,
    payload: AnalyzeRequest,
    startedAt: number
  ): Promise<void> {
    try {
      const samplePath = await this.resolveMockSamplePath();
      const sample = await readJsonFile<SampleOutputData>(samplePath);
      const resolvedCommitSha = payload.commit_sha ?? sample.commit_sha;

      // Đóng gói kết quả theo đúng hợp đồng JSON của Nhóm 2.1 <-> 2.2
      const resultPayload: LocalJobResult = {
        job_id: jobId,
        status: "done",
        commit_sha: resolvedCommitSha,
        code_map: sample.code_map,
        documents: sample.documents,
      };

      // Bước 1: Ghi file JSON kết quả ra đĩa cứng local
      validateFinalJobOutput(resultPayload);
      const resultPath = await this.fileStorage.saveJobResult(jobId, resultPayload);

      // Bước 2: Cập nhật trạng thái "done" kèm bản sao lưu jsonb lên Supabase/JobStore
      const mergedMockMetadata = await preserveOwnerMetadata(this.jobStore, jobId, {
        pipeline_mode: "week1_mock",
        duration_ms: Date.now() - startedAt,
        changed_files_count: payload.changed_files.length,
      });
      await this.jobStore.update(jobId, {
        status: "done",
        commit_sha: resolvedCommitSha,
        result_path: resultPath,
        code_map: sample.code_map,
        documents: sample.documents,
        metadata: mergedMockMetadata,
        error: null,
      });
      this.progressByJobId.delete(jobId);

      logger.info("Job completed successfully", { job_id: jobId, result_path: resultPath });
      finishJobLogs(jobId, "done");
    } catch (err) {
      const message = err instanceof Error ? err.message : "Unexpected background processing error";
      logger.error("Background job failed", { job_id: jobId, reason: message });

      // Đảm bảo không để unhandled rejection làm sập server; luôn ghi trạng thái "failed"
      const explicitErrCode =
        err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
          ? (err as { code: string }).code
          : null;
      const errorCode =
        explicitErrCode === "BRANCH_NOT_FOUND" || message.startsWith("BRANCH_NOT_FOUND")
          ? "BRANCH_NOT_FOUND"
          : explicitErrCode === "COMMIT_NOT_FOUND" || message.startsWith("COMMIT_NOT_FOUND")
            ? "COMMIT_NOT_FOUND"
            : message.startsWith("LLM_API_KEY_NOT_CONFIGURED")
              ? "LLM_API_KEY_NOT_CONFIGURED"
              : "JOB_PROCESSING_FAILED";
      try {
        await this.jobStore.update(jobId, {
          status: "failed",
          error: {
            code: errorCode,
            message,
          },
        });
      } catch (updateErr) {
        logger.error("Failed to persist failed status to JobStore", {
          job_id: jobId,
          reason: updateErr instanceof Error ? updateErr.message : String(updateErr),
        });
      } finally {
        this.progressByJobId.delete(jobId);
        finishJobLogs(jobId, "failed");
      }
    }
  }
}

/** Cấu hình tùy chọn cho pipeline chạy thật TreeSitterJobQueue. */
export interface TreeSitterJobQueueOptions {
  /** Thư mục gốc chứa các bản clone tạm (mặc định: data/repos). */
  reposBaseDir?: string;
  /** Nếu true thì giữ lại thư mục clone sau khi chạy xong (dùng khi debug). Mặc định: false. */
  keepClonedRepo?: boolean;
  /** Ép buộc dùng provider LLM cụ thể ("gemini" | "openai" | "mock") thay vì đọc từ .env. */
  llmProvider?: LLMProviderName;
  /** Cho phép tụt ngầm về provider "mock" khi thiếu/sai LLM_API_KEY (mặc định: false hoặc ALLOW_MOCK_FALLBACK). */
  allowMockFallback?: boolean;
  /** Số lượng batch tài liệu tối đa gọi LLM cho mỗi job (mặc định: 40 hoặc MAX_AI_MODULES). */
  maxModuleDocs?: number;
  /** Số lượng node code_map tối đa gửi trong 1 batch LLM để tránh tràn token (mặc định: 60 hoặc MAX_NODES_PER_DOC). */
  maxNodesPerDoc?: number;
  /** Thời gian nghỉ (ms) giữa 2 lượt gọi LLM liên tiếp để tránh lỗi 429 Free Tier (mặc định: 2500ms). */
  interDocDelayMs?: number;
  /** Số lượng job được phép chạy nền đồng thời trong hàng đợi FIFO (mặc định: 2 hoặc MAX_CONCURRENT_JOBS). */
  maxConcurrency?: number;
  /** Trần số lượng job tối đa được phép xếp hàng chờ trong pendingQueue trước khi trả 503 (mặc định: 50 hoặc MAX_PENDING_JOBS). */
  maxQueueSize?: number;
  /**
   * Độ mịn tài liệu đầu ra trong `documents[]` (mặc định: "module" hoặc đọc từ biến môi trường DOC_GRANULARITY):
   * - "module": 1 Feature/Module = 1 DocItem (mặc định, giữ nguyên hành vi cũ).
   * - "node": 1 node_id = 1 DocItem riêng biệt (tối ưu RAG chi tiết & Doc-Drift cho Nhóm 2.2).
   */
  docGranularity?: "module" | "node";
  /** Số lượng lô gọi LLM tối đa khi chạy chế độ `docGranularity = "node"` (mặc định: 60 hoặc MAX_AI_NODE_BATCHES). */
  maxNodeBatches?: number;
  /** Timeout tổng (ms) cho một job phân tích (mặc định: 900000ms = 15 phút hoặc JOB_TIMEOUT_MS; 0 để tắt). */
  jobTimeoutMs?: number;
  /** Bỏ qua sinh lại `overview.md` khi request là cập nhật cục bộ (`changed_files.length > 0`). Mặc định: false (hoặc `SKIP_OVERVIEW_ON_DELTA=true`). */
  skipOverviewOnDelta?: boolean;
}

export const DEFAULT_MAX_AI_MODULES = 40;
export const DEFAULT_MAX_AI_NODE_BATCHES = 60;

/**
 * Kiểm soát cờ `ALLOW_MOCK_FALLBACK`:
 * - Mặc định là `false` để chặn server production tụt ngầm về AI giả lập `mock` khi thiếu/sai API key.
 * - Chỉ trả về `true` khi biến môi trường `ALLOW_MOCK_FALLBACK` được bật tường minh (`true`/`1`/`yes`/`on`).
 */
export function isAllowMockFallbackEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.ALLOW_MOCK_FALLBACK ?? "").trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(raw)) return true;
  if (["false", "0", "no", "off"].includes(raw)) return false;
  return false;
}

/**
 * Kiểm soát cờ `SKIP_OVERVIEW_ON_DELTA`:
 * - Mặc định là `false` để giữ tương thích ngược (vẫn sinh `overview.md` khóa chặt trong `codeMap` đã lọc).
 * - Khi bật `true` (`SKIP_OVERVIEW_ON_DELTA=true`) và request có `changed_files.length > 0`, bỏ qua sinh lại `overview.md`.
 */
export function isSkipOverviewOnDeltaEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.SKIP_OVERVIEW_ON_DELTA ?? "").trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(raw)) return true;
  if (["false", "0", "no", "off"].includes(raw)) return false;
  return false;
}

/**
 * Chuyển chuỗi biến môi trường sang số nguyên dương (> 0); trả về `fallback` nếu thiếu hoặc không hợp lệ.
 */
function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw.trim());
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

/**
 * Chuyển chuỗi biến môi trường sang số nguyên không âm (>= 0); trả về `fallback` nếu thiếu hoặc không hợp lệ.
 */
function parseNonNegativeInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw.trim());
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

export interface ModuleGroup {
  moduleKey: string;
  /** Chuỗi slug đã chuẩn hóa của `moduleKey` để đặt `doc_id` và tên file `.md`. */
  baseSlug: string;
  /** Mã định danh duy nhất của batch tài liệu (vd: "doc_module_feature_auth_part1"). */
  docId: string;
  /** Đường dẫn tương đối của tài liệu (vd: "modules/src_api.md"). */
  docPath: string;
  /** Nhãn hiển thị đường dẫn file hoặc tên module/tính năng đang phân tích. */
  targetLabel: string;
  /** Danh sách các file đã parse thuộc nhóm/batch này. */
  files: ParsedFile[];
  /** Danh sách các node hàm/route trong code_map thuộc nhóm/batch này (<= maxNodesPerDoc). */
  nodes: CodeMapNode[];
}

/** Ngưỡng giới hạn tối đa số ký tự mã nguồn đọc dự phòng để tránh tràn ngữ cảnh LLM. */
const MAX_SOURCE_CHARS_PER_DOC = 18_000;
/** Số node code_map mặc định tối đa cho mỗi lượt gọi LLM. */
const DEFAULT_MAX_NODES_PER_DOC = 60;

/**
 * Chuẩn hóa chuỗi đường dẫn thành mã slug an toàn (chữ thường, chỉ gồm a-z, 0-9 và dấu '_').
 * Ví dụ: "server/routes/tasks.js" -> "server_routes_tasks"
 */
function slugifyId(input: string): string {
  return input
    .replace(/\.[^.]+$/, "") // Bỏ phần mở rộng file (.ts, .js, .py...)
    .replace(/[^A-Za-z0-9]+/g, "_") // Thay mọi ký tự đặc biệt thành dấu gạch dưới
    .replace(/^_+|_+$/g, "") // Xóa dấu gạch dưới thừa ở đầu và cuối
    .toLowerCase();
}

/**
 * Xác định khóa module thông minh cho cả repo đơn lẫn monorepo (Java/Spring, React, Python, C#).
 * VD:
 * - `QuitSmoking_BE/quitsmoking/src/main/java/com/quitsmoking/controllers/AuthController.java` -> `QuitSmoking_BE/controllers`
 * - `Frontend/src/components/NewsCard.jsx` -> `Frontend/src/components`
 * - `src/api/controller.ts` -> `src/api`
 */
function resolveModuleKey(filePath: string): string {
  const parts = filePath.split("/");
  if (parts.length <= 1) return "root";

  // Java / Kotlin / Maven / Gradle layout: <prefix>/src/main/(java|kotlin)/<group>/<artifact>/<layer>/...
  const javaIdx = parts.findIndex(
    (p, idx) =>
      (p === "java" || p === "kotlin") &&
      idx >= 2 &&
      parts[idx - 1] === "main" &&
      parts[idx - 2] === "src"
  );
  if (javaIdx !== -1) {
    const prefix = javaIdx >= 3 ? parts[0]! : "java";
    // Bỏ qua 2 segment package gốc (vd com/quitsmoking) nếu phía sau còn thư mục layer (controllers, services, ...)
    const afterJava = parts.slice(javaIdx + 1, -1);
    const layer =
      afterJava.length >= 3
        ? afterJava[2]!
        : afterJava[afterJava.length - 1] ?? "core";
    return `${prefix}/${layer}`;
  }

  // Monorepo hoặc repo chuẩn có thư mục `src/` hoặc `server/` hoặc `app/`
  const srcIdx = parts.findIndex((p) => p === "src" || p === "server" || p === "app");
  if (srcIdx !== -1 && srcIdx + 2 < parts.length) {
    const prefix = srcIdx > 0 ? `${parts[0]}/${parts[srcIdx]}` : parts[srcIdx]!;
    return `${prefix}/${parts[srcIdx + 1]}`;
  }

  if (parts.length >= 3) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0]!;
}

/**
 * Chia nhỏ một module bucket thành các batch tối đa `maxNodesPerDoc` node
 * để không bao giờ nhồi hàng trăm/nghìn node code_map vào 1 prompt LLM duy nhất.
 * Nếu một module bị tách thành nhiều phần thì tự gắn hậu tố `_part1`, `_part2`... để gộp lại ở bước Map-Reduce.
 */
export function splitBucketByMaxNodes(
  moduleKey: string,
  groupFiles: ParsedFile[],
  codeMap: CodeMapNode[],
  maxNodesPerDoc: number
): ModuleGroup[] {
  // Gom danh sách node theo từng file_path để tra cứu O(1)
  const nodesByFile = new Map<string, CodeMapNode[]>();
  for (const node of codeMap) {
    const list = nodesByFile.get(node.file_path) ?? [];
    list.push(node);
    nodesByFile.set(node.file_path, list);
  }

  const rawChunks: Array<{ files: ParsedFile[]; nodes: CodeMapNode[] }> = [];
  let currentFiles: ParsedFile[] = [];
  let currentNodes: CodeMapNode[] = [];

  for (const file of groupFiles) {
    const fileNodes = nodesByFile.get(file.file_path) ?? [];

    // Trường hợp hiếm: bản thân 1 file đơn lẻ đã có > maxNodesPerDoc node -> cắt lát theo maxNodesPerDoc
    if (fileNodes.length > maxNodesPerDoc) {
      if (currentFiles.length > 0) {
        rawChunks.push({ files: currentFiles, nodes: currentNodes });
        currentFiles = [];
        currentNodes = [];
      }
      for (let offset = 0; offset < fileNodes.length; offset += maxNodesPerDoc) {
        rawChunks.push({
          files: [file],
          nodes: fileNodes.slice(offset, offset + maxNodesPerDoc),
        });
      }
      continue;
    }

    // Nếu thêm file hiện tại làm vượt ngưỡng maxNodesPerDoc -> đóng batch hiện tại và mở batch mới
    if (currentFiles.length > 0 && currentNodes.length + fileNodes.length > maxNodesPerDoc) {
      rawChunks.push({ files: currentFiles, nodes: currentNodes });
      currentFiles = [];
      currentNodes = [];
    }

    currentFiles.push(file);
    currentNodes.push(...fileNodes);
  }

  if (currentFiles.length > 0) {
    rawChunks.push({ files: currentFiles, nodes: currentNodes });
  }

  const baseSlug = slugifyId(moduleKey) || "core";
  return rawChunks.map((chunk, idx) => {
    const isMultiPart = rawChunks.length > 1;
    const partSuffix = isMultiPart ? `_part${idx + 1}` : "";
    const labelSuffix = isMultiPart ? ` (phần ${idx + 1}/${rawChunks.length})` : "";
    return {
      moduleKey,
      baseSlug,
      docId: `doc_module_${baseSlug}${partSuffix}`,
      docPath: `modules/${baseSlug}${partSuffix}.md`,
      targetLabel: `${moduleKey}${labelSuffix}`,
      files: chunk.files,
      nodes: chunk.nodes,
    };
  });
}

function buildComplexityLookup(parsedFiles: ParsedFile[]): Map<string, number> {
  const lookup = new Map<string, number>();
  for (const file of parsedFiles) {
    for (const fn of file.functions) {
      const cc = fn.cyclomatic_complexity ?? 1;
      lookup.set(`${file.file_path}:${fn.start_line}:${fn.end_line}:${fn.name}`, cc);
      if (fn.class_name && !fn.name.startsWith(`${fn.class_name}.`)) {
        lookup.set(`${file.file_path}:${fn.start_line}:${fn.end_line}:${fn.class_name}.${fn.name}`, cc);
      }
      lookup.set(`${file.file_path}:${fn.start_line}:${fn.end_line}`, cc);
    }
  }
  return lookup;
}

/**
 * Chấm điểm mức độ quan trọng của từng module dựa hoàn toàn trên đồ thị Call Graph (`code_map`)
 * và độ phức tạp rẽ nhánh AST (**Cyclomatic Complexity**), KHÔNG hard-code tên thư mục hay ngưỡng LOC:
 * - **PageRank:** Xếp hạng độ uy tín/trung tâm của các hàm trong đồ thị gọi hàm toàn repo.
 * - **Cross-Module Calls:** Ưu tiên lời gọi đi vào / đi ra giữa các module khác nhau (không bị thổi phồng bởi lời gọi nội bộ).
 * - **Cyclomatic Complexity:** Đo độ phức tạp nghiệp vụ thật qua số nhánh rẽ (`if/for/while/switch/&&/||/catch`),
 *   giúp phân biệt hàm logic ngắn nhiều nhánh với hàm dài tuyến tính hoặc DTO/Getter-Setter (`CC = 1`).
 */
export function computeModuleImportanceScore(
  moduleNodes: CodeMapNode[],
  allCodeMap: CodeMapNode[],
  pageRankMap: Map<string, number>,
  complexityLookup: Map<string, number> = new Map()
): number {
  if (moduleNodes.length === 0) return 0;

  const moduleNodeIds = new Set(moduleNodes.map((n) => n.node_id));
  const totalNodes = Math.max(1, pageRankMap.size || allCodeMap.length);

  // Đếm lời gọi chéo module đi vào từ các module khác
  let externalInCalls = 0;
  for (const node of allCodeMap) {
    if (moduleNodeIds.has(node.node_id)) continue;
    for (const targetId of node.calls) {
      if (moduleNodeIds.has(targetId)) {
        externalInCalls += 1;
      }
    }
  }

  let externalOutCalls = 0;
  let normalizedPageRankSum = 0;
  let extraBranchesSum = 0;
  let branchingFunctions = 0;

  for (const node of moduleNodes) {
    for (const targetId of node.calls) {
      if (!moduleNodeIds.has(targetId)) {
        externalOutCalls += 1;
      }
    }

    normalizedPageRankSum += (pageRankMap.get(node.node_id) ?? 1 / totalNodes) * totalNodes;

    const cc =
      complexityLookup.get(`${node.file_path}:${node.start_line}:${node.end_line}:${node.name}`) ??
      complexityLookup.get(`${node.file_path}:${node.start_line}:${node.end_line}`) ??
      1;
    if (cc >= 2) {
      branchingFunctions += 1;
      extraBranchesSum += cc - 1;
    }
  }

  return Number(
    (
      normalizedPageRankSum * 4 +
      externalInCalls * 3 +
      externalOutCalls * 1.5 +
      extraBranchesSum * 2 +
      branchingFunctions
    ).toFixed(4)
  );
}

export function groupFilesForDocumentation(
  parsedFiles: ParsedFile[],
  codeMap: CodeMapNode[],
  maxModuleDocs: number,
  maxNodesPerDoc: number = DEFAULT_MAX_NODES_PER_DOC
): ModuleGroup[] {
  if (parsedFiles.length === 0) return [];

  // Trường hợp 1: Ít file (<= 6) -> mỗi file sinh 1 tài liệu riêng biệt
  if (parsedFiles.length <= 6) {
    const fileGroups: ModuleGroup[] = [];
    for (const file of parsedFiles) {
      const fileNodes = codeMap.filter((n) => n.file_path === file.file_path);
      if (fileNodes.length > maxNodesPerDoc) {
        fileGroups.push(...splitBucketByMaxNodes(file.file_path, [file], fileNodes, maxNodesPerDoc));
        continue;
      }
      const baseSlug = slugifyId(file.file_path) || "module";
      const fileName = path.posix.basename(file.file_path, path.posix.extname(file.file_path));
      const dirPart = path.posix.dirname(file.file_path);
      const docRelPath =
        dirPart && dirPart !== "." ? `modules/${dirPart}/${fileName}.md` : `modules/${fileName}.md`;

      fileGroups.push({
        moduleKey: file.file_path,
        baseSlug,
        docId: `doc_${baseSlug}`,
        docPath: docRelPath,
        targetLabel: file.file_path,
        files: [file],
        nodes: fileNodes,
      });
    }
    return fileGroups.slice(0, maxModuleDocs);
  }

  // Tính PageRank trên toàn bộ đồ thị code_map & ánh xạ Cyclomatic Complexity từ AST
  const pageRankMap = computeCallGraphPageRank(codeMap);
  const complexityLookup = buildComplexityLookup(parsedFiles);

  // Gom file theo Chức năng nghiệp vụ (Domain Stem + Call Graph + Connected Components, mặc định)
  // hoặc theo thư mục nếu đặt DOC_GROUPING_MODE=folder trong .env
  const groupingMode = (process.env.DOC_GROUPING_MODE ?? "feature").toLowerCase();
  const buckets =
    groupingMode === "folder"
      ? (() => {
          const folderBuckets = new Map<string, ParsedFile[]>();
          for (const file of parsedFiles) {
            const moduleKey = resolveModuleKey(file.file_path);
            const existing = folderBuckets.get(moduleKey) ?? [];
            existing.push(file);
            folderBuckets.set(moduleKey, existing);
          }
          return folderBuckets;
        })()
      : groupFilesByBusinessFeature(parsedFiles, codeMap, resolveModuleKey);

  // Sắp xếp module theo điểm PageRank + Cyclomatic Complexity (ưu tiên logic nghiệp vụ lõi lên trước DTO/tiện ích)
  const scoredBuckets = [...buckets.entries()]
    .map(([moduleKey, groupFiles]) => {
      const fileSet = new Set(groupFiles.map((f) => f.file_path));
      const moduleNodes = codeMap.filter((n) => fileSet.has(n.file_path));
      const score = computeModuleImportanceScore(
        moduleNodes,
        codeMap,
        pageRankMap,
        complexityLookup
      );
      const chunks = splitBucketByMaxNodes(moduleKey, groupFiles, codeMap, maxNodesPerDoc);
      return { moduleKey, fileCount: groupFiles.length, score, chunks };
    })
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.fileCount - a.fileCount ||
        a.moduleKey.localeCompare(b.moduleKey)
    );

  // Chọn theo kiểu Round-Robin (phủ đều part 1 của tất cả module quan trọng nhất trước khi lấy part 2, 3...)
  const selected: ModuleGroup[] = [];
  let round = 0;
  while (selected.length < maxModuleDocs) {
    let addedInRound = false;
    for (const bucket of scoredBuckets) {
      const chunk = bucket.chunks[round];
      if (chunk) {
        selected.push(chunk);
        addedInRound = true;
        if (selected.length >= maxModuleDocs) break;
      }
    }
    if (!addedInRound) break;
    round += 1;
  }

  return selected;
}

/**
 * Gộp (Map-Reduce) các tài liệu nhiều phần (`part1`, `part2`...) thuộc cùng 1 module
 * thành 1 `DocItem` duy nhất để kết quả trả về cho Nhóm 2.2 (RAG) và CLI preview rành mạch:
 * - Nối Markdown từng phần theo thứ tự (`## Phần 1`, `## Phần 2`...).
 * - Khử trùng lặp và gộp `specs` cùng `key`, khử trùng lặp `source_node_ids`.
 * - Chọn sơ đồ `mermaid_diagram` đầy đủ/dài nhất trong các phần.
 */
export function mergeMultiPartModuleDocs(
  entries: Array<{ group: ModuleGroup; doc: DocItem }>
): DocItem[] {
  const byModule = new Map<string, Array<{ group: ModuleGroup; doc: DocItem }>>();
  for (const entry of entries) {
    const list = byModule.get(entry.group.moduleKey) ?? [];
    list.push(entry);
    byModule.set(entry.group.moduleKey, list);
  }

  const merged: DocItem[] = [];
  for (const [moduleKey, parts] of byModule.entries()) {
    // Module chỉ có 1 phần -> giữ nguyên DocItem gốc
    if (parts.length === 1) {
      merged.push(parts[0]!.doc);
      continue;
    }

    const firstGroup = parts[0]!.group;
    const baseSlug = firstGroup.baseSlug;

    // Nối nội dung Markdown của các phần phân tách bởi đường kẻ ngang
    const combinedMarkdown = parts
      .map((p, idx) => `## Phần ${idx + 1}: ${p.doc.title}\n\n${p.doc.markdown}`)
      .join("\n\n---\n\n");

    // Gộp các cặp thông số kỹ thuật [key, value] cùng key và loại bỏ giá trị trùng lặp
    const mergedSpecsMap = new Map<string, string[]>();
    for (const p of parts) {
      for (const spec of p.doc.specs ?? []) {
        const vals = mergedSpecsMap.get(spec.key) ?? [];
        if (!vals.includes(spec.value)) {
          vals.push(spec.value);
        }
        mergedSpecsMap.set(spec.key, vals);
      }
    }
    const combinedSpecs = [...mergedSpecsMap.entries()].map(([key, values]) => ({
      key,
      value: values.join(" | "),
    }));

    // Hợp nhất tập source_node_ids của tất cả các phần không trùng lặp
    const combinedSourceNodeIds = Array.from(
      new Set(parts.flatMap((p) => p.doc.source_node_ids))
    );

    // Chọn sơ đồ Mermaid hợp lệ có độ chi tiết cao nhất (độ dài lớn nhất)
    const bestMermaid =
      parts
        .map((p) => p.doc.mermaid_diagram)
        .filter((m): m is string => Boolean(m && m.trim().length > 0))
        .sort((a, b) => b.length - a.length)[0] ?? null;

    merged.push({
      doc_id: `doc_module_${baseSlug}`,
      title: `Tài liệu kỹ thuật Module ${moduleKey}`,
      path: `modules/${baseSlug}.md`,
      ...(combinedSpecs.length > 0 ? { specs: combinedSpecs } : {}),
      markdown: combinedMarkdown,
      mermaid_diagram: bestMermaid,
      source_node_ids: combinedSourceNodeIds,
    });
  }

  return merged;
}

/**
 * Hàm dự phòng (Fallback): đọc và ghép nội dung thô của các file trong nhóm.
 * Chỉ được gọi trong trường hợp hiếm khi Tree-sitter không tìm thấy bất kỳ hàm/route nào trong code_map
 * (ví dụ: file chỉ chứa hằng số cấu hình). Có giới hạn cắt tối đa 18.000 ký tự để tránh tràn context.
 */
async function readBundledSourceContent(
  repoDir: string,
  files: ParsedFile[]
): Promise<string> {
  const chunks: string[] = [];
  let currentChars = 0;

  for (const file of files) {
    const absPath = path.resolve(repoDir, file.file_path);
    let raw = "";
    try {
      raw = await fs.readFile(absPath, "utf-8");
    } catch {
      // Bỏ qua nếu file không đọc được (VD: symlink hỏng hoặc đã bị xóa)
      continue;
    }

    const header = `// ====== FILE: ${file.file_path} ======\n`;
    const remaining = MAX_SOURCE_CHARS_PER_DOC - currentChars;

    // Nếu ngân sách ký tự còn lại quá ít (<= 200), dừng đọc tiếp và gợi ý AI dùng tool
    if (remaining <= 200) {
      chunks.push(
        `// ... Đã lược bớt file ${file.file_path} để tránh tràn context (dùng tool doc_ma_nguon_ham để đọc chi tiết hàm).`
      );
      break;
    }

    // Nếu file hiện tại vượt quá phần ký tự còn lại thì cắt gọn phần đầu
    const slice =
      raw.length + header.length > remaining
        ? `${raw.slice(0, Math.max(0, remaining - header.length))}\n// ... [truncated — dùng doc_ma_nguon_ham(node_id) để xem toàn bộ hàm]`
        : raw;

    chunks.push(`${header}${slice}`);
    currentChars += header.length + slice.length;
  }

  return chunks.join("\n\n");
}

/**
 * Dựng tài liệu tổng quan kiến trúc (doc_overview / overview.md) từ kết quả phân tích AST
 * và danh sách các tài liệu module con đã được AI Harness sinh ra.
 * - Tự động dựng sơ đồ Mermaid flowchart LR nối tối đa 25 cặp lời gọi hàm đầu tiên trong code_map.
 * - Đóng gói đầy đủ specs ([{ key, value }]), markdown, mermaid_diagram và source_node_ids.
 */
function buildOverviewDocument(params: {
  repoUrl: string;
  branch: string;
  commitSha: string;
  projectInfo: DetectedProjectInfo;
  parsedFiles: ParsedFile[];
  codeMap: CodeMapNode[];
  moduleDocs: DocItem[];
}): DocItem {
  const { repoUrl, branch, commitSha, projectInfo, parsedFiles, codeMap, moduleDocs } = params;
  const edgeLines: string[] = [];

  // Tạo bảng tra nhanh node_id -> tên hàm để ghi nhãn lên sơ đồ Mermaid
  const labelById = new Map(codeMap.map((node) => [node.node_id, node.name]));

  // Duyệt các cạnh gọi hàm trong code_map (giới hạn 25 cạnh để sơ đồ tổng quan không bị rối)
  for (const node of codeMap) {
    for (const targetId of node.calls) {
      const targetName = labelById.get(targetId);
      if (!targetName) continue;
      // Thay dấu ngoặc kép " thành ' để tránh phá vỡ cú pháp nhãn ["..."] của Mermaid
      const safeFrom = node.name.replace(/"/g, "'");
      const safeTo = targetName.replace(/"/g, "'");
      edgeLines.push(`  ${node.node_id}["${safeFrom}"] --> ${targetId}["${safeTo}"]`);
      if (edgeLines.length >= 25) break;
    }
    if (edgeLines.length >= 25) break;
  }

  const mermaidDiagram =
    edgeLines.length > 0 ? `flowchart LR\n${edgeLines.join("\n")}` : null;

  // Tổng hợp chuỗi thống kê ngôn ngữ và framework phát hiện được
  const languagesSummary =
    Object.entries(projectInfo.languages)
      .map(([lang, count]) => `${lang} (${count} file)`)
      .join(", ") || "Không xác định";
  const frameworksSummary =
    projectInfo.frameworks.length > 0 ? projectInfo.frameworks.join(", ") : "Thuần ngôn ngữ gốc";

  // Bảng thông số kỹ thuật có cấu trúc [<key, value>] cho tài liệu tổng quan
  const specs = [
    {
      key: "Repository & Phiên bản",
      value: `${repoUrl} (nhánh \`${branch}\`, commit \`${commitSha}\`).`,
    },
    {
      key: "Ngôn ngữ & Framework phát hiện",
      value: `Ngôn ngữ chính: ${projectInfo.primary_language ?? "N/A"} (${languagesSummary}); Frameworks: ${frameworksSummary}.`,
    },
    {
      key: "Quy mô phân tích AST",
      value: `Đã phân tích ${parsedFiles.length} file mã nguồn, trích xuất ${codeMap.length} hàm/phương thức và sinh ${moduleDocs.length} tài liệu thành phần qua AI Harness.`,
    },
    {
      key: "Danh sách tài liệu thành phần",
      value:
        moduleDocs.map((d) => `${d.title} (${d.path})`).join("; ") ||
        "Không có tài liệu thành phần riêng.",
    },
  ];

  // Danh sách các tài liệu module con để dẫn mục lục trong overview.md
  const moduleLinksMarkdown =
    moduleDocs.length > 0
      ? moduleDocs.map((d) => `- **${d.title}** (\`${d.path}\`)`).join("\n")
      : "- Không có module con.";

  const markdown = [
    `## Tổng quan kiến trúc dự án`,
    "",
    specs.map((s) => `- **${s.key}:** ${s.value}`).join("\n"),
    "",
    "## Các tài liệu thành phần đã sinh",
    moduleLinksMarkdown,
  ].join("\n");

  return {
    doc_id: "doc_overview",
    title: "Tổng quan kiến trúc & bản đồ mã nguồn",
    path: "overview.md",
    specs,
    markdown,
    mermaid_diagram: mermaidDiagram,
    // Gắn tối đa 50 node_id đầu tiên để Nhóm 2.2 biết tài liệu tổng quan bao phủ những hàm nào
    source_node_ids: codeMap.slice(0, 50).map((node) => node.node_id),
  };
}

const JOB_QUEUE_CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * Tải System Prompt phiên bản v3 (hướng dẫn AI sử dụng 3 Tools & xuất specs chi tiết).
 * Ưu tiên đường dẫn tương đối theo `import.meta.url` để chạy đúng cả trên bản biên dịch `dist/`.
 * Nếu file prompt chưa có trên đĩa sẽ tự fallback về hằng số DEFAULT_STRUCTURED_JSON_PROMPT.
 */
async function loadSystemPromptV3(): Promise<string> {
  const candidates = [
    path.resolve(JOB_QUEUE_CURRENT_DIR, "..", "ai_harness", "prompts", "system_prompt_v3.txt"),
    path.resolve(process.cwd(), "src", "ai_harness", "prompts", "system_prompt_v3.txt"),
  ];
  for (const promptPath of candidates) {
    if (await fileExists(promptPath)) {
      return fs.readFile(promptPath, "utf-8");
    }
  }
  return DEFAULT_STRUCTURED_JSON_PROMPT;
}

/**
 * Pipeline sản xuất hoàn chỉnh chạy ngầm sau khi API trả 202 Accepted:
 * 0) Hàng đợi FIFO giới hạn số job chạy đồng thời (`maxConcurrency`, mặc định 2) để chống tràn RAM & 429
 * 1) Clone GitHub repo (hỗ trợ branch + commit_sha + tắt `core.symlinks`) vào `data/repos/<job_id>`
 * 2) Quét & parse AST bằng Tree-sitter -> dựng `code_map` và `fullCodeMap`
 * 3) Gom nhóm theo Feature/Folder + chấm điểm Call Graph + cắt batch `maxNodesPerDoc` + chọn lịch Round-Robin
 * 4) Gọi AI Harness v3 (`codeMapOnly` + 3 Tools + Self-Check <= 3 lần + nghỉ `interDocDelayMs` chống 429)
 * 5) Gộp Map-Reduce các phần cùng module (`mergeMultiPartModuleDocs`) & dựng `overview.md`
 * 6) Lưu kép: ghi `result.json` + `metrics.json` (cho CLI preview) + backup `jsonb` lên Supabase
 * 7) Bắt mọi lỗi để chuyển job sang `'failed'` & luôn dọn sạch thư mục clone tạm trong `finally`
 */
export class TreeSitterJobQueue implements JobQueue {
  private readonly reposBaseDir: string;
  private readonly keepClonedRepo: boolean;
  private readonly llmProviderOverride?: LLMProviderName;
  private readonly allowMockFallbackOverride?: boolean;
  private readonly skipOverviewOnDeltaOverride?: boolean;
  private readonly maxModuleDocs: number;
  private readonly maxNodesPerDoc: number;
  private readonly interDocDelayMs: number;
  private readonly maxConcurrency: number;
  /** Trần số lượng job chờ tối đa trong `pendingQueue` để chống tràn RAM khi bị spam (SEC-03). */
  private readonly maxQueueSize: number;
  /** Chế độ độ mịn tài liệu: mặc định "module"; chỉ chuyển sang "node" khi cấu hình DOC_GRANULARITY=node */
  private readonly docGranularity: "module" | "node";
  /** Giới hạn số lô gọi LLM tối đa cho chế độ sinh theo từng node_id */
  private readonly maxNodeBatches: number;
  /** Timeout tổng (ms) cho mỗi job phân tích để tránh 1 job treo chiếm vĩnh viễn slot chạy song song (0 = tắt). */
  private readonly jobTimeoutMs: number;
  /** Hàng đợi FIFO chứa các job đang chờ đến lượt chạy khi `activeJobs === maxConcurrency`. */
  private readonly pendingQueue: Array<{
    jobId: string;
    payload: AnalyzeRequest;
    startedAt: number;
  }> = [];
  /** Bộ đếm số job đang thực sự chạy song song tại thời điểm hiện tại. */
  private activeJobs = 0;
  /** Tập mã job_id đang thực thi thực sự trong tiến trình hiện tại (dùng phát hiện job mồ côi sau restart). */
  private readonly activeJobIds = new Set<string>();
  /** Bản đồ Promise của các job đang thực thi để chờ hoàn tất khi Graceful Shutdown. */
  private readonly activeJobPromises = new Map<string, Promise<void>>();
  /** Tập job đã bị cưỡng chế đánh dấu failed do shutdown timeout (ngăn worker trễ ghi đè về done). */
  private readonly forceAbortedJobIds = new Set<string>();
  /** Bản đồ tiến độ trực tiếp trong RAM cho các job đang chờ/chạy (phục vụ GET fast-path 0 query DB). */
  private readonly progressByJobId = new Map<string, InternalJobProgress>();
  private shuttingDown = false;
  private shutdownPromise: Promise<JobQueueShutdownResult> | null = null;

  constructor(
    private readonly jobStore: JobStore,
    private readonly fileStorage: LocalFileStorage,
    options: TreeSitterJobQueueOptions = {}
  ) {
    this.reposBaseDir =
      options.reposBaseDir ?? path.resolve(process.cwd(), "data", "repos");
    this.keepClonedRepo = options.keepClonedRepo ?? false;
    this.llmProviderOverride = options.llmProvider;
    this.allowMockFallbackOverride = options.allowMockFallback;
    this.skipOverviewOnDeltaOverride = options.skipOverviewOnDelta;
    this.maxModuleDocs =
      options.maxModuleDocs !== undefined &&
      Number.isInteger(options.maxModuleDocs) &&
      options.maxModuleDocs > 0
        ? options.maxModuleDocs
        : parsePositiveInt(process.env.MAX_AI_MODULES, DEFAULT_MAX_AI_MODULES);
    this.maxNodesPerDoc =
      options.maxNodesPerDoc !== undefined &&
      Number.isInteger(options.maxNodesPerDoc) &&
      options.maxNodesPerDoc > 0
        ? options.maxNodesPerDoc
        : parsePositiveInt(process.env.MAX_NODES_PER_DOC, DEFAULT_MAX_NODES_PER_DOC);
    this.interDocDelayMs =
      options.interDocDelayMs !== undefined &&
      Number.isInteger(options.interDocDelayMs) &&
      options.interDocDelayMs >= 0
        ? options.interDocDelayMs
        : parseNonNegativeInt(process.env.AI_INTER_DOC_DELAY_MS, 2500);
    this.maxConcurrency =
      options.maxConcurrency !== undefined &&
      Number.isInteger(options.maxConcurrency) &&
      options.maxConcurrency > 0
        ? options.maxConcurrency
        : parsePositiveInt(process.env.MAX_CONCURRENT_JOBS, 2);
    this.maxQueueSize =
      options.maxQueueSize !== undefined &&
      Number.isInteger(options.maxQueueSize) &&
      options.maxQueueSize > 0
        ? options.maxQueueSize
        : parsePositiveInt(process.env.MAX_PENDING_JOBS, DEFAULT_MAX_PENDING_JOBS);
    const envGranularity = (process.env.DOC_GRANULARITY ?? "").trim().toLowerCase();
    this.docGranularity =
      options.docGranularity ?? (envGranularity === "node" ? "node" : "module");
    this.maxNodeBatches =
      options.maxNodeBatches !== undefined &&
      Number.isInteger(options.maxNodeBatches) &&
      options.maxNodeBatches > 0
        ? options.maxNodeBatches
        : parsePositiveInt(process.env.MAX_AI_NODE_BATCHES, DEFAULT_MAX_AI_NODE_BATCHES);
    this.jobTimeoutMs =
      options.jobTimeoutMs !== undefined &&
      Number.isInteger(options.jobTimeoutMs) &&
      options.jobTimeoutMs >= 0
        ? options.jobTimeoutMs
        : parseNonNegativeInt(process.env.JOB_TIMEOUT_MS, DEFAULT_JOB_TIMEOUT_MS);
  }

  /** Kiểm tra `pendingQueue` đã đạt trần `maxQueueSize` hay chưa. */
  isFull(): boolean {
    return this.pendingQueue.length >= this.maxQueueSize;
  }

  /** Trả số lượng job hiện đang chờ trong `pendingQueue`. */
  getPendingCount(): number {
    return this.pendingQueue.length;
  }

  /** Kiểm tra job_id có đang chạy hoặc đang chờ trong hàng đợi RAM của tiến trình hiện tại hay không. */
  hasJob(jobId: string): boolean {
    return (
      this.activeJobIds.has(jobId) ||
      this.pendingQueue.some((item) => item.jobId === jobId)
    );
  }

  /** Trả tiến độ trực tiếp từ RAM (0 query Supabase) cho job đang chờ/chạy; trả `null` khi job đã xong hoặc không có trong RAM. */
  getProgress(jobId: string): JobProgress | null {
    const entry = this.progressByJobId.get(jobId);
    return entry ? toJobProgress(entry) : null;
  }

  private setProgress(
    jobId: string,
    startedAtMs: number,
    stage: JobProgressStage,
    percent: number,
    message: string,
    completedSteps: number = 0,
    totalSteps: number = 0
  ): void {
    const entry: InternalJobProgress = {
      percent,
      stage,
      message,
      completed_steps: completedSteps,
      total_steps: totalSteps,
      startedAtMs,
    };
    this.progressByJobId.set(jobId, entry);
    publishJobProgress(jobId, toJobProgress(entry));
  }

  /** Trả về độ mịn tài liệu mặc định của hàng đợi (`module` hoặc `node`). */
  getDefaultGranularity(): DocGranularity {
    return this.docGranularity;
  }

  /** Cho biết hàng đợi đang thực hiện Graceful Shutdown hay không. */
  isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  /**
   * Thực hiện Graceful Shutdown idempotent:
   * 1. Ngừng nhận job mới (`shuttingDown = true`).
   * 2. Hủy ngay mọi job còn nằm trong `pendingQueue` và đánh dấu `failed` (`SERVER_SHUTDOWN`).
   * 3. Chờ các job đang thực thi hoàn tất tối đa `timeoutMs`.
   * 4. Cưỡng chế đánh dấu `failed` (`SERVER_SHUTDOWN`) và dọn `cloneDir` cho các job vẫn treo quá hạn.
   */
  shutdown(options: { timeoutMs?: number } = {}): Promise<JobQueueShutdownResult> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }
    this.shuttingDown = true;
    const timeoutMs =
      options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs >= 0
        ? options.timeoutMs
        : 15_000;

    this.shutdownPromise = this.performShutdown(timeoutMs);
    return this.shutdownPromise;
  }

  private async performShutdown(timeoutMs: number): Promise<JobQueueShutdownResult> {
    const queuedItems = this.pendingQueue.splice(0, this.pendingQueue.length);
    const activeSnapshotIds = Array.from(this.activeJobIds);
    const activePromises = Array.from(this.activeJobPromises.values());
    const abortedQueuedJobIds: string[] = [];

    for (const item of queuedItems) {
      abortedQueuedJobIds.push(item.jobId);
      this.progressByJobId.delete(item.jobId);
      await this.jobStore
        .update(item.jobId, {
          status: "failed",
          error: {
            code: "SERVER_SHUTDOWN",
            message: "Server shut down before queued analysis job started.",
          },
        })
        .catch((err) => {
          logger.error("Failed to mark queued job failed during shutdown", {
            job_id: item.jobId,
            reason: err instanceof Error ? err.message : String(err),
          });
        });
    }

    if (activePromises.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeoutPromise = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs);
        timer.unref?.();
      });
      await Promise.race([Promise.allSettled(activePromises).then(() => "done" as const), timeoutPromise]);
      if (timer) clearTimeout(timer);
    }

    const timedOutActiveJobIds: string[] = [];
    const completedActiveJobIds: string[] = [];

    for (const jobId of activeSnapshotIds) {
      if (this.activeJobIds.has(jobId)) {
        timedOutActiveJobIds.push(jobId);
        this.forceAbortedJobIds.add(jobId);
        this.progressByJobId.delete(jobId);
        await this.jobStore
          .update(jobId, {
            status: "failed",
            error: {
              code: "SERVER_SHUTDOWN",
              message: "Server shut down while analysis job was still running.",
            },
          })
          .catch((err) => {
            logger.error("Failed to mark timed-out active job failed during shutdown", {
              job_id: jobId,
              reason: err instanceof Error ? err.message : String(err),
            });
          });

        if (!this.keepClonedRepo) {
          const cloneDir = path.join(this.reposBaseDir, jobId);
          await fs
            .rm(cloneDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
            .catch(() => undefined);
        }
      } else {
        completedActiveJobIds.push(jobId);
      }
    }

    return {
      abortedQueuedJobIds,
      completedActiveJobIds,
      timedOutActiveJobIds,
    };
  }

  /**
   * Đưa job vào cuối hàng đợi FIFO (`pendingQueue`) và kích hoạt `drainQueue()` qua `setImmediate()`.
   * Đảm bảo Express trả ngay HTTP 202 Accepted mà không bị chặn; ném `QueueOverloadedError` nếu đầy hàng đợi
   * hoặc `QueueShuttingDownError` nếu server đang tắt.
   */
  enqueue(jobId: string, payload: AnalyzeRequest): void {
    if (this.shuttingDown) {
      logger.warn("Rejecting job enqueue because server is shutting down", {
        job_id: jobId,
      });
      throw new QueueShuttingDownError();
    }
    if (this.isFull()) {
      logger.warn("Pending job queue limit reached, rejecting job enqueue", {
        job_id: jobId,
        pending_count: this.pendingQueue.length,
        max_queue_size: this.maxQueueSize,
      });
      throw new QueueOverloadedError(this.maxQueueSize);
    }
    const startedAt = Date.now();
    this.setProgress(jobId, startedAt, "queued", 2, "Đang chờ trong hàng đợi phân tích");
    this.pendingQueue.push({ jobId, payload, startedAt });
    setImmediate(() => {
      this.drainQueue();
    });
  }

  /**
   * Rút lần lượt các job từ `pendingQueue` cho tới khi đủ giới hạn `maxConcurrency`.
   * Khi một job chạy xong hoặc vượt `jobTimeoutMs`, khối `.finally()` tự giảm `activeJobs`
   * và gọi lại `drainQueue()` để kéo job kế tiếp vào chạy.
   */
  private drainQueue(): void {
    while (!this.shuttingDown && this.activeJobs < this.maxConcurrency && this.pendingQueue.length > 0) {
      const next = this.pendingQueue.shift();
      if (!next) break;
      this.activeJobs += 1;
      this.activeJobIds.add(next.jobId);
      const jobPromise = this.runRealJobWithTimeout(next.jobId, next.payload, next.startedAt).finally(() => {
        this.activeJobPromises.delete(next.jobId);
        this.activeJobIds.delete(next.jobId);
        this.progressByJobId.delete(next.jobId);
        this.activeJobs = Math.max(0, this.activeJobs - 1);
        if (!this.shuttingDown) {
          this.drainQueue();
        }
      });
      this.activeJobPromises.set(next.jobId, jobPromise);
    }
  }

  /**
   * Chạy `processRealJob()` kèm cơ chế timeout tổng (`jobTimeoutMs`):
   * - Nếu job chạy quá hạn, lập tức đánh dấu `forceAbortedJobIds`, cập nhật `status: "failed"`
   *   (`JOB_EXECUTION_TIMEOUT`) và nhả slot worker để các job khác trong hàng đợi không bị kẹt.
   * - `forceAbortedJobIds` chỉ được xóa sau khi `workPromise` thực sự kết thúc để tránh ghi đè muộn.
   */
  private async runRealJobWithTimeout(
    jobId: string,
    payload: AnalyzeRequest,
    startedAt: number
  ): Promise<void> {
    const workPromise = runWithJobLogContext(jobId, () =>
      this.processRealJob(jobId, payload, startedAt)
    ).finally(() => {
      this.forceAbortedJobIds.delete(jobId);
    });

    if (this.jobTimeoutMs <= 0) {
      await workPromise;
      return;
    }

    // Gắn catch rỗng tránh unhandled rejection nếu workPromise lỗi sau khi đã timeout
    workPromise.catch(() => undefined);

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), this.jobTimeoutMs);
      timer.unref?.();
    });

    const outcome = await Promise.race([
      workPromise.then(() => "completed" as const),
      timeoutPromise,
    ]);
    if (timer) {
      clearTimeout(timer);
    }

    if (outcome === "timeout" && !this.forceAbortedJobIds.has(jobId)) {
      this.forceAbortedJobIds.add(jobId);
      this.progressByJobId.delete(jobId);
      const timeoutMsg = `Analysis job exceeded total execution timeout (${this.jobTimeoutMs}ms)`;
      logger.error("Background analysis job exceeded total execution timeout", {
        job_id: jobId,
        timeout_ms: this.jobTimeoutMs,
      });
      try {
        await this.jobStore.update(jobId, {
          status: "failed",
          error: {
            code: "JOB_EXECUTION_TIMEOUT",
            message: timeoutMsg,
          },
        });
      } catch (updateErr) {
        logger.error("Failed to mark timed-out job as failed", {
          job_id: jobId,
          reason: updateErr instanceof Error ? updateErr.message : String(updateErr),
        });
      } finally {
        finishJobLogs(jobId, "failed");
      }
    }
  }

  /**
   * Khởi tạo `LLMClient` cho từng job kèm bộ đo đạc `MetricsTracker` riêng.
   * Cơ chế bảo vệ production:
   * - Nếu `llmProvider: "mock"` được truyền tường minh qua constructor (test nội bộ) thì cho phép chạy mock.
   * - Nếu thiếu/sai API key (hoặc `LLM_PROVIDER` trống/mock khi không bật `ALLOW_MOCK_FALLBACK=true`),
   *   ném ngay lỗi `LLM_API_KEY_NOT_CONFIGURED` để job chuyển sang `failed` thay vì trả tài liệu giả.
   */
  private createJobLLMClient(metrics: MetricsTracker): LLMClient {
    if (this.llmProviderOverride === "mock") {
      return new LLMClient({ provider: "mock", metrics });
    }

    const candidate = new LLMClient({
      ...(this.llmProviderOverride ? { provider: this.llmProviderOverride } : {}),
      metrics,
    });
    const allowMockFallback = this.allowMockFallbackOverride ?? isAllowMockFallbackEnabled();
    const isImplicitMock = candidate.getProviderInfo().provider === "mock";

    if (!candidate.hasValidApiKey() || isImplicitMock) {
      if (!allowMockFallback) {
        throw new Error(
          "LLM_API_KEY_NOT_CONFIGURED: Missing or invalid LLM API key while ALLOW_MOCK_FALLBACK=false"
        );
      }
      logger.warn(
        "LLM_API_KEY chưa được cấu hình hợp lệ trong .env; tự động chuyển AI Harness sang chế độ 'mock' do ALLOW_MOCK_FALLBACK=true."
      );
      return new LLMClient({ provider: "mock", metrics });
    }
    return candidate;
  }

  /**
   * Hàm điều phối toàn bộ 7 chặng phân tích ngầm của một job thật.
   */
  private async processRealJob(
    jobId: string,
    payload: AnalyzeRequest,
    startedAt: number
  ): Promise<void> {
    // Đường dẫn thư mục tạm chứa mã nguồn vừa clone cho riêng job này
    const cloneDir = path.join(this.reposBaseDir, jobId);

    try {
      // Ưu tiên độ mịn truyền theo từng request (`payload.granularity`), nếu trống mới dùng mặc định của server
      const effectiveGranularity: DocGranularity =
        payload.granularity ?? this.docGranularity;

      // === CHẶNG 1: Clone nông (shallow clone) GitHub repository ===
      this.setProgress(jobId, startedAt, "cloning", 8, "Đang tải mã nguồn từ GitHub");
      logger.info("Cloning repository for Tree-sitter + AI Harness analysis", {
        job_id: jobId,
        repo_url: payload.repo_url,
        branch: payload.branch,
        commit_sha: payload.commit_sha,
        doc_granularity: effectiveGranularity,
      });

      const cloned = await cloneGithubRepository(
        payload.repo_url,
        cloneDir,
        payload.branch,
        payload.commit_sha
      );
      if (this.forceAbortedJobIds.has(jobId)) return;

      // === CHẶNG 2: Quét & phân tích AST bằng Tree-sitter ===
      // - codeMap: đã lọc theo payload.changed_files (nếu client chỉ định file cần phân tích)
      // - fullCodeMap: bản đồ toàn bộ repo giúp AI vẫn tra cứu được hàm nằm ở file khác qua Tool Calling
      this.setProgress(jobId, startedAt, "parsing", 18, "Đang phân tích AST và đồ thị gọi hàm");
      const { projectInfo, parsedFiles, codeMap, fullCodeMap, skippedChangedFiles } =
        await analyzeRepositoryToCodeMap(cloned.repoDir, payload.changed_files);
      if (skippedChangedFiles.length > 0) {
        logger.info("Filtered out non-scannable or missing changed_files entries", {
          job_id: jobId,
          skipped_changed_files: skippedChangedFiles,
        });
      }
      if (this.forceAbortedJobIds.has(jobId)) return;

      // Luôn ghi nhận đúng commit SHA thật đã checkout từ git rev-parse HEAD thay vì tin chuỗi client gửi lên
      const resolvedCommitSha = cloned.commitSha;
      const metrics = new MetricsTracker();
      const llm = this.createJobLLMClient(metrics);
      const isRealLlm = llm.getProviderInfo().provider !== "mock";
      const targetRpm = resolveLlmTargetRpm();
      const jobRpmPacer =
        isRealLlm && this.interDocDelayMs > 0 && targetRpm > 0
          ? new RpmTokenBucket({
              rpm: targetRpm,
              minStartGapMs: resolveLlmMinStartGapMs(),
            })
          : undefined;

      let totalToolCalls = 0;
      let totalAttemptsUsed = 0;
      let fallbackDocsCount = 0;
      let droppedMermaidCount = 0;
      let truncatedNodesCount = 0;
      let autoSplitCount = 0;
      let incrementalReuseBaseCommit: string | null = null;
      let reusedDocsCount = 0;
      let regeneratedNodesCount = 0;
      let hashSkippedNodesCount = 0;
      let currentNodeHashes: Record<string, string> = {};
      let incrementalFullReuseOverviewDoc: DocItem | null = null;
      let incrementalFullReuseOverviewEdgesCount = 0;
      /** Danh sách tài liệu chính đưa vào result.json (theo module hoặc theo từng node_id) */
      let contentDocs: DocItem[] = [];
      /** Danh sách tài liệu cấp module dùng để tổng hợp overview.md (tránh nhồi 200+ hàm vào overview) */
      let overviewInputDocs: DocItem[] = [];
      let hadGenerationCalls = false;

      if (effectiveGranularity === "node" && codeMap.length > 0) {
        // === CHẶNG 3-4 (CHẾ ĐỘ DOC_GRANULARITY=node): Sinh 1 node_id = 1 DocItem theo lô Tô-pô + Graph-Lookup ===
        const enableNodeTools = (process.env.NODE_ENABLE_TOOLS ?? "").trim().toLowerCase() === "true";
        const disableJobCache = isEnvTruthyFlag(process.env.DISABLE_JOB_CACHE, false);
        const enableAutoIncrementalReuse =
          !disableJobCache &&
          isEnvTruthyFlag(process.env.ENABLE_AUTO_INCREMENTAL_REUSE, true);

        // Bước 5: Tính AST Function-Body Hash (`file_header_hash + body_hash`, 12 hex/node) để so khớp cấp từng hàm và lưu ra file local (không nhồi vào metadata DB)
        currentNodeHashes = await computeRepoNodeHashes(cloned.repoDir, codeMap);

        let targetCodeMapForNodes = codeMap;
        let reusedDocs: DocItem[] = [];
        let initialSummaryCache: Map<string, string> | undefined;

        // Delta chỉ mượn tóm tắt 1-hop. Không đưa tài liệu ngoài changed_files vào kết quả.
        if (payload.changed_files.length && enableAutoIncrementalReuse && this.jobStore.findLatestDoneJob) {
          const scope = new Set(codeMap.map(n => n.node_id));
          const callees = new Set(codeMap.flatMap(n => n.calls));
          const peers = fullCodeMap.filter(n => !scope.has(n.node_id) &&
            (callees.has(n.node_id) || n.calls.some(id => scope.has(id))));
          if (peers.length) {
            const [base, current] = await Promise.all([
              this.jobStore.findLatestDoneJob(payload.repo_url, "node", cloned.branch).catch(() => null),
              this.jobStore.get(jobId).catch(() => null),
            ]);
            const sameOwner = base && current && (["owner_user_id", "api_key_id"] as const).every(
              key => (base[key] ?? base.metadata[key] ?? null) === (current[key] ?? current.metadata[key] ?? null)
            );
            if (sameOwner && base?.commit_sha && base.code_map && base.documents) {
              // Header hash loại trừ thân của mọi hàm trong file, kể cả hàm không thuộc 1-hop.
              const peerFiles = new Set(peers.map(n => n.file_path));
              const sameCommit = base.commit_sha.toLowerCase() === resolvedCommitSha.toLowerCase();
              const prevNodeHashes = sameCommit ? null :
                (await this.fileStorage.readJobNodeHashes(base.job_id)) ?? extractNodeHashesFromMetadata(base.metadata);
              const currNodeHashes = prevNodeHashes
                ? await computeRepoNodeHashes(cloned.repoDir, fullCodeMap.filter(n => peerFiles.has(n.file_path)))
                : null;
              initialSummaryCache = planIncrementalNodeReuse(
                peers, base.code_map, base.documents, sameCommit ? [] : [...peerFiles], { prevNodeHashes, currNodeHashes }
              ).reusedSummaryCache;
            }
            if (this.forceAbortedJobIds.has(jobId)) return;
          }
        }

        // Auto-Incremental Doc Reuse: chỉ kích hoạt khi DISABLE_JOB_CACHE=false, changed_files=[] và có job `done` trước đó trên cùng nhánh
        if (
          enableAutoIncrementalReuse &&
          payload.changed_files.length === 0 &&
          typeof this.jobStore.findLatestDoneJob === "function"
        ) {
          const prevJob = await this.jobStore.findLatestDoneJob(
            payload.repo_url,
            "node",
            cloned.branch
          );
          if (
            prevJob &&
            prevJob.commit_sha &&
            prevJob.commit_sha.toLowerCase() !== resolvedCommitSha.toLowerCase() &&
            Array.isArray(prevJob.documents) &&
            prevJob.documents.length > 0 &&
            Array.isArray(prevJob.code_map)
          ) {
            const diffFiles = await diffChangedFilesBetweenCommits(
              cloned.repoDir,
              prevJob.commit_sha,
              resolvedCommitSha
            );
            if (diffFiles !== null) {
              // Ưu tiên đọc bảng AST hash từ file cục bộ `data/jobs/<prev_job_id>/node_hashes.json` (0 Supabase Egress);
              // chỉ fallback đọc từ metadata legacy nếu file cục bộ không tồn tại.
              const prevNodeHashes =
                (await this.fileStorage.readJobNodeHashes(prevJob.job_id)) ??
                extractNodeHashesFromMetadata(prevJob.metadata);
              const reusePlan = planIncrementalNodeReuse(
                codeMap,
                prevJob.code_map,
                prevJob.documents,
                diffFiles,
                {
                  prevNodeHashes,
                  currNodeHashes: currentNodeHashes,
                }
              );
              if (reusePlan.reusedDocs.length > 0 && reusePlan.nodesToRegenerate.length < codeMap.length) {
                targetCodeMapForNodes = reusePlan.nodesToRegenerate;
                reusedDocs = reusePlan.reusedDocs;
                initialSummaryCache = reusePlan.reusedSummaryCache;
                incrementalReuseBaseCommit = prevJob.commit_sha;
                reusedDocsCount = reusedDocs.length;
                regeneratedNodesCount = targetCodeMapForNodes.length;
                hashSkippedNodesCount = reusePlan.hashSkippedNodesCount;
                // Nếu 100% node được tái sử dụng (VD: commit chỉ format khoảng trắng / đổi CRLF -> 0 node đổi),
                // giữ lại overview.md của prevJob để tái sử dụng 0-token ở Chặng 5 (chống lãng phí LLM vô ích).
                if (targetCodeMapForNodes.length === 0 && reusedDocs.length === codeMap.length) {
                  const prevOverview = prevJob.documents.find(
                    (d) => d.doc_id === "doc_overview" || d.path === "overview.md"
                  );
                  if (prevOverview) {
                    const currentIdSet = new Set(codeMap.map((n) => n.node_id));
                    const allIdsValid = prevOverview.source_node_ids.every((id) =>
                      currentIdSet.has(id)
                    );
                    if (allIdsValid) {
                      incrementalFullReuseOverviewDoc = prevOverview;
                      incrementalFullReuseOverviewEdgesCount =
                        typeof prevJob.metadata?.overview_module_edges_count === "number"
                          ? prevJob.metadata.overview_module_edges_count
                          : 0;
                    }
                  }
                }
                logger.info("Auto-Incremental Doc Reuse activated for node job", {
                  job_id: jobId,
                  base_commit_sha: prevJob.commit_sha.slice(0, 12),
                  target_commit_sha: resolvedCommitSha.slice(0, 12),
                  diff_files_count: diffFiles.length,
                  ast_hash_enabled: Boolean(prevNodeHashes),
                  hash_skipped_nodes_count: hashSkippedNodesCount,
                  directly_dirty_count: reusePlan.directlyDirtyCount,
                  blast_radius_count: reusePlan.blastRadiusCount,
                  reused_docs_count: reusedDocsCount,
                  regenerated_nodes_count: regeneratedNodesCount,
                });
              }
            }
          }
        }

        if (targetCodeMapForNodes.length === 0) {
          this.setProgress(
            jobId,
            startedAt,
            "generating_docs",
            85,
            "Tái sử dụng 100% tài liệu không thay đổi",
            reusedDocs.length,
            reusedDocs.length
          );
        }

        const nodeRes =
          targetCodeMapForNodes.length > 0
            ? await generateNodeDocsInBatches({
                llm,
                codeMap: targetCodeMapForNodes,
                fullRepoCodeMap: fullCodeMap,
                parsedFiles,
                repoDir: cloned.repoDir,
                maxNodeBatches: this.maxNodeBatches,
                interBatchDelayMs: this.interDocDelayMs,
                ...(jobRpmPacer ? { rpmPacer: jobRpmPacer } : {}),
                enableTools: enableNodeTools,
                maxRetries: 2,
                includeCallers: payload.changed_files.length > 0,
                ...(initialSummaryCache ? { initialSummaryCache } : {}),
                onProgress: ({ completedBatches, totalBatches }) => {
                  this.setProgress(
                    jobId,
                    startedAt,
                    "generating_docs",
                    computeDocGenPercent(completedBatches, totalBatches),
                    `Đang sinh tài liệu AI (${completedBatches}/${totalBatches} lô)`,
                    completedBatches,
                    totalBatches
                  );
                },
              })
            : {
                documents: [],
                featureRollupDocs: [],
                summaryByNodeId: initialSummaryCache ?? new Map<string, string>(),
                batchesProcessed: 0,
                totalTokens: 0,
                toolCallsCount: 0,
                attemptsUsed: 0,
                fallbackDocsCount: 0,
                droppedMermaidCount: 0,
                truncatedNodesCount: 0,
                autoSplitCount: 0,
                checks: [],
              };

        for (const check of nodeRes.checks) {
          metrics.recordDocumentCheck(check);
        }

        totalToolCalls += nodeRes.toolCallsCount;
        totalAttemptsUsed += nodeRes.attemptsUsed;
        if (nodeRes.documents.length > 0 && nodeRes.fallbackDocsCount === nodeRes.documents.length) {
          throw new Error("INVALID_NODE_OUTPUT: Không có tài liệu mới nào vượt qua kiểm tra.");
        }
        fallbackDocsCount += nodeRes.fallbackDocsCount;
        droppedMermaidCount += nodeRes.droppedMermaidCount;
        truncatedNodesCount += nodeRes.truncatedNodesCount;
        autoSplitCount += nodeRes.autoSplitCount;
        hadGenerationCalls = nodeRes.batchesProcessed > 0;

        if (reusedDocs.length > 0) {
          // Hợp nhất tài liệu tái sử dụng + tài liệu mới sinh theo đúng thứ tự codeMap
          const docByNodeId = new Map<string, DocItem>();
          for (const d of reusedDocs) {
            if (d.source_node_ids[0]) docByNodeId.set(d.source_node_ids[0], d);
          }
          for (const d of nodeRes.documents) {
            if (d.source_node_ids[0]) docByNodeId.set(d.source_node_ids[0], d);
          }
          contentDocs = codeMap
            .map((n) => docByNodeId.get(n.node_id))
            .filter((d): d is DocItem => Boolean(d));

          // Tái tạo featureRollupDocs trên TOÀN BỘ repo (cả cũ + mới) để overview.md luôn đầy đủ
          const fileToFeature = new Map<string, string>();
          const featureBuckets = groupFilesByBusinessFeature(parsedFiles, fullCodeMap, (fp) => {
            const dir = path.posix.dirname(fp);
            return dir === "." ? "root" : dir;
          });
          for (const [fk, files] of featureBuckets.entries()) {
            for (const f of files) fileToFeature.set(f.file_path, fk);
          }
          const nodeById = new Map(fullCodeMap.map((n) => [n.node_id, n]));
          const allRollupEntries = contentDocs.map((doc) => {
            const nid = doc.source_node_ids[0];
            const node = nid ? nodeById.get(nid) : undefined;
            const fp = node?.file_path ?? "";
            const featureKey = fileToFeature.get(fp) ?? (path.posix.dirname(fp) || "root");
            const summary =
              (nid ? nodeRes.summaryByNodeId.get(nid) : undefined) ??
              extractReusableSummary(doc);
            return { featureKey, doc, summary };
          });
          overviewInputDocs = buildFeatureRollupDocs(allRollupEntries, fullCodeMap);
        } else {
          contentDocs = nodeRes.documents;
          overviewInputDocs = nodeRes.featureRollupDocs;
        }
      } else {
        // === CHẶNG 3-4 (CHẾ ĐỘ MẶC ĐỊNH DOC_GRANULARITY=module): Gom Feature/Folder + AI Harness v3 ===
        const systemPrompt = await loadSystemPromptV3();
        const moduleGroups = groupFilesForDocumentation(
          parsedFiles,
          codeMap,
          this.maxModuleDocs,
          this.maxNodesPerDoc
        );

        const generatedModuleEntries: Array<{ group: ModuleGroup; doc: DocItem }> = [];
        hadGenerationCalls = moduleGroups.length > 0;
        if (moduleGroups.length > 0) {
          this.setProgress(
            jobId,
            startedAt,
            "generating_docs",
            25,
            `Đang sinh tài liệu AI (0/${moduleGroups.length} module)`,
            0,
            moduleGroups.length
          );
        }

        for (let i = 0; i < moduleGroups.length; i++) {
          const group = moduleGroups[i];
          if (!group) continue;

          // Điều tiết nhịp gọi LLM thật bằng Token-Bucket RPM (hoặc fallback ngủ cứng khi LLM_TARGET_RPM=0)
          if (jobRpmPacer) {
            await jobRpmPacer.acquire();
          } else if (i > 0 && isRealLlm && this.interDocDelayMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, this.interDocDelayMs));
          }

          // Chỉ đọc fallback nội dung file trong trường hợp hiếm khi file không có bất kỳ hàm/route nào trong code_map
          // Còn mặc định (group.nodes.length > 0): CHỈ gửi code_map vào prompt, để AI tự gọi doc_ma_nguon_ham(node_id)!
          const useCodeMapOnly = group.nodes.length > 0;
          const fallbackSourceContent = useCodeMapOnly
            ? undefined
            : await readBundledSourceContent(cloned.repoDir, group.files);

          if (!useCodeMapOnly && !fallbackSourceContent?.trim()) continue;

          logger.info("AI Harness generating module documentation from code_map", {
            job_id: jobId,
            step: `${i + 1}/${moduleGroups.length}`,
            target: group.targetLabel,
            nodes_count: group.nodes.length,
            code_map_only_prompt: useCodeMapOnly,
          });

          // Gọi vòng lặp sinh tài liệu + tự kiểm tra hallucination & cú pháp Mermaid (tối đa 3 lần thử)
          const genResult = await generateDocumentWithSelfCheck({
            llm,
            docId: group.docId,
            docPath: group.docPath,
            targetFilePath: group.targetLabel,
            codeMapOnly: useCodeMapOnly,
            ...(fallbackSourceContent ? { sourceContent: fallbackSourceContent } : {}),
            codeMap,
            scopedNodes: group.nodes,
            fullRepoCodeMap: fullCodeMap,
            repoDir: cloned.repoDir,
            enableTools: true,
            maxRetries: 3,
            systemPrompt,
          });

          // Ghi nhận số liệu thực nghiệm (tỷ lệ bịa tên hàm, tỷ lệ sơ đồ hợp lệ trước/sau sửa lỗi)
          metrics.recordDocumentCheck({
            hallucinatedCount: genResult.finalVerification.hallucinatedSymbols.length,
            referencedCount: genResult.finalVerification.referencedSymbolCount,
            validBeforeRetry: genResult.initialMermaidValid,
            validAfterRetry: genResult.finalVerification.mermaidCheck.valid,
          });

          totalToolCalls += genResult.toolCallsCount;
          totalAttemptsUsed += genResult.attemptsUsed;
          if (!genResult.finalVerification.passed) {
            const fv = genResult.finalVerification;
            const onlyMermaidInvalid =
              !fv.mermaidCheck.valid &&
              fv.invalidSourceNodeIds.length === 0 &&
              fv.hallucinatedSymbols.length === 0 &&
              (fv.promptLeakageFindings?.length ?? 0) === 0;
            if (onlyMermaidInvalid) {
              genResult.document.mermaid_diagram = null;
              droppedMermaidCount += 1;
              logger.warn(
                "Module Mermaid syntax remained invalid after retries; dropped diagram and kept verified text",
                {
                  job_id: jobId,
                  doc_id: group.docId,
                  attempts_used: genResult.attemptsUsed,
                }
              );
            } else {
              throw new Error(
                `INVALID_MODULE_OUTPUT: ${group.docId} không vượt qua kiểm tra sau ${genResult.attemptsUsed} lượt.`
              );
            }
          }
          generatedModuleEntries.push({ group, doc: genResult.document });
          this.setProgress(
            jobId,
            startedAt,
            "generating_docs",
            computeDocGenPercent(i + 1, moduleGroups.length),
            `Đang sinh tài liệu AI (${i + 1}/${moduleGroups.length} module)`,
            i + 1,
            moduleGroups.length
          );
        }

        // Gộp Map-Reduce các phần cùng module thành 1 DocItem duy nhất
        const moduleDocs = mergeMultiPartModuleDocs(generatedModuleEntries);
        contentDocs = moduleDocs;
        overviewInputDocs = moduleDocs;
      }

      // === CHẶNG 5: Tổng hợp trang kiến trúc tổng quan `overview.md` bằng Bottom-Up LLM (KAN-6) hoặc Incremental Patch (#5b) ===
      // - Khi bật `SKIP_OVERVIEW_ON_DELTA=true` và đây là delta job (`changed_files.length > 0`), bỏ qua sinh lại `overview.md`.
      // - Khi `SKIP_OVERVIEW_ON_DELTA=false` và có job `done` trước đó là tổ tiên hợp lệ (`git merge-base --is-ancestor`),
      //   cập nhật có chọn lọc `overview.md` cũ (giữ đủ kiến trúc toàn dự án, chống patch ngược chiều lịch sử `abc2 -> abc1`).
      const skipOverviewOnDelta =
        payload.changed_files.length > 0 &&
        (this.skipOverviewOnDeltaOverride ?? isSkipOverviewOnDeltaEnabled());

      let overviewMode:
        | "llm_bottom_up"
        | "llm_incremental_patch"
        | "reused_previous_overview"
        | "static_fallback"
        | "skipped_on_delta" = "skipped_on_delta";
      let overviewBaseCommit: string | null = null;
      let overviewModuleEdgesCount = 0;
      let documents: DocItem[];

      if (skipOverviewOnDelta) {
        documents = [...contentDocs];
        logger.info("Skipped overview.md generation on delta job due to SKIP_OVERVIEW_ON_DELTA=true", {
          job_id: jobId,
          changed_files_count: payload.changed_files.length,
          documents_count: documents.length,
        });
      } else {
        this.setProgress(
          jobId,
          startedAt,
          "generating_overview",
          88,
          "Đang tổng hợp tài liệu kiến trúc tổng quan"
        );
        if (jobRpmPacer && hadGenerationCalls) {
          await jobRpmPacer.acquire();
        } else if (isRealLlm && hadGenerationCalls && this.interDocDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, this.interDocDelayMs));
        }

        let overviewDoc: DocItem | null = null;
        let overviewUsedFallback = false;

        // Nếu Auto-Incremental AST Hash đã tái sử dụng 100% hàm (0 hàm thay đổi, VD commit chỉ format khoảng trắng/CRLF)
        // -> tái sử dụng thẳng overview.md cũ với 0 lượt gọi LLM / 0 token!
        if (incrementalFullReuseOverviewDoc && incrementalReuseBaseCommit) {
          overviewDoc = incrementalFullReuseOverviewDoc;
          overviewBaseCommit = incrementalReuseBaseCommit;
          overviewModuleEdgesCount = incrementalFullReuseOverviewEdgesCount;
          overviewMode = "reused_previous_overview";
          logger.info(
            "Reused previous overview.md with 0 LLM tokens because 100% of nodes matched AST hash",
            {
              job_id: jobId,
              base_commit_sha: incrementalReuseBaseCommit.slice(0, 12),
              target_commit_sha: resolvedCommitSha.slice(0, 12),
              reused_docs_count: reusedDocsCount,
            }
          );
        }

        // Thử Incremental Overview Patch khi chạy delta (`changed_files.length > 0`) và có mốc commit nền là tổ tiên thật
        if (
          !overviewDoc &&
          payload.changed_files.length > 0 &&
          typeof this.jobStore.findLatestDoneJob === "function"
        ) {
          const prevJob = await this.jobStore.findLatestDoneJob(
            payload.repo_url,
            effectiveGranularity,
            cloned.branch
          );
          const prevOverviewDoc = prevJob?.documents?.find(
            (d) => d.doc_id === "doc_overview" || d.path === "overview.md"
          );
          if (prevJob && prevJob.commit_sha && prevOverviewDoc) {
            const isSameCommit =
              prevJob.commit_sha.toLowerCase() === resolvedCommitSha.toLowerCase();

            if (isSameCommit) {
              // Delta trên cùng commit với job full-repo đã hoàn tất -> tái sử dụng thẳng overview.md toàn dự án (0 token LLM)
              // để giữ nguyên kiến trúc toàn repo, tránh bị thu hẹp thành overview cục bộ chỉ gồm vài file delta.
              try {
                const reuseRes = await patchOverviewDocumentWithSelfCheck({
                  llm,
                  repoUrl: payload.repo_url,
                  branch: cloned.branch,
                  commitSha: resolvedCommitSha,
                  previousOverviewDoc: prevOverviewDoc,
                  diffSummary: {
                    baseCommitSha: prevJob.commit_sha,
                    targetCommitSha: resolvedCommitSha,
                    addedFiles: [],
                    modifiedFiles: [],
                    deletedFiles: [],
                    skippedChangedFiles,
                  },
                  changedModuleDocs: overviewInputDocs,
                  scopedCodeMap: codeMap,
                  fullRepoCodeMap: fullCodeMap,
                  projectInfo,
                  maxRetries: 0,
                });
                overviewDoc = reuseRes.document;
                overviewBaseCommit = prevJob.commit_sha;
                overviewModuleEdgesCount =
                  typeof prevJob.metadata?.overview_module_edges_count === "number"
                    ? prevJob.metadata.overview_module_edges_count
                    : reuseRes.moduleEdges.length;
                totalAttemptsUsed += reuseRes.attemptsUsed;
                overviewMode = "reused_previous_overview";

                logger.info(
                  "Reused full-repo overview.md without LLM call because delta job matches latest done full-repo commit",
                  {
                    job_id: jobId,
                    overview_mode: overviewMode,
                    base_commit_sha: prevJob.commit_sha.slice(0, 12),
                    target_commit_sha: resolvedCommitSha.slice(0, 12),
                    changed_files_count: payload.changed_files.length,
                  }
                );
              } catch (reuseErr) {
                logger.warn(
                  "Unexpected error reusing same-commit overview.md; falling back to standalone overview generation",
                  {
                    job_id: jobId,
                    reason: reuseErr instanceof Error ? reuseErr.message : String(reuseErr),
                  }
                );
              }
            } else {
              const prevCommitTs =
                typeof prevJob.metadata?.commit_timestamp === "string"
                  ? prevJob.metadata.commit_timestamp
                  : undefined;
              const isForwardHistory = await isCommitAncestor(
                cloned.repoDir,
                prevJob.commit_sha,
                resolvedCommitSha,
                {
                  branch: cloned.branch,
                  ...(prevCommitTs ? { ancestorTimestamp: prevCommitTs } : {}),
                }
              );

              if (isForwardHistory) {
                const diffSummary = computeIncrementalOverviewDiffSummary({
                  baseCommitSha: prevJob.commit_sha,
                  targetCommitSha: resolvedCommitSha,
                  previousCodeMap: prevJob.code_map,
                  currentFullCodeMap: fullCodeMap,
                  requestedChangedFiles: payload.changed_files,
                  skippedChangedFiles,
                });
                try {
                  const patchRes = await patchOverviewDocumentWithSelfCheck({
                    llm,
                    repoUrl: payload.repo_url,
                    branch: cloned.branch,
                    commitSha: resolvedCommitSha,
                    previousOverviewDoc: prevOverviewDoc,
                    diffSummary,
                    changedModuleDocs: overviewInputDocs,
                    scopedCodeMap: codeMap,
                    fullRepoCodeMap: fullCodeMap,
                    projectInfo,
                    maxRetries: 3,
                  });
                  overviewDoc = patchRes.document;
                  overviewBaseCommit = prevJob.commit_sha;
                  overviewModuleEdgesCount = patchRes.moduleEdges.length;
                  totalAttemptsUsed += patchRes.attemptsUsed;
                  overviewMode = patchRes.reusedWithoutLlm
                    ? "reused_previous_overview"
                    : patchRes.usedFallback
                      ? "static_fallback"
                      : "llm_incremental_patch";

                  logger.info("Incremental overview patch completed", {
                    job_id: jobId,
                    overview_mode: overviewMode,
                    base_commit_sha: prevJob.commit_sha.slice(0, 12),
                    target_commit_sha: resolvedCommitSha.slice(0, 12),
                    added_files: diffSummary.addedFiles.length,
                    modified_files: diffSummary.modifiedFiles.length,
                    deleted_files: diffSummary.deletedFiles.length,
                    reused_without_llm: patchRes.reusedWithoutLlm,
                    attempts_used: patchRes.attemptsUsed,
                  });
                } catch (patchErr) {
                  logger.warn(
                    "Unexpected error during incremental overview patch; falling back to standalone overview generation",
                    {
                      job_id: jobId,
                      reason: patchErr instanceof Error ? patchErr.message : String(patchErr),
                    }
                  );
                }
              } else {
                logger.info(
                  "Skipped incremental overview patch because previous done commit is not an ancestor of target commit (out-of-order or diverged history)",
                  {
                    job_id: jobId,
                    previous_commit_sha: prevJob.commit_sha.slice(0, 12),
                    target_commit_sha: resolvedCommitSha.slice(0, 12),
                  }
                );
              }
            }
          }
        }

        if (!overviewDoc) {
          try {
            const overviewRes = await generateOverviewDocumentWithSelfCheck({
              llm,
              repoUrl: payload.repo_url,
              branch: cloned.branch,
              commitSha: resolvedCommitSha,
              moduleDocs: overviewInputDocs,
              // Overview và bản dự phòng chỉ được liên kết ID có trong JSON trả cho client.
              fullCodeMap: codeMap,
              projectInfo,
              maxRetries: 3,
            });
            overviewDoc = overviewRes.document;
            overviewUsedFallback = overviewRes.usedFallback;
            overviewModuleEdgesCount = overviewRes.moduleEdges.length;
            totalAttemptsUsed += overviewRes.attemptsUsed;

            logger.info("Bottom-Up Overview document generated", {
              job_id: jobId,
              used_fallback: overviewRes.usedFallback,
              attempts_used: overviewRes.attemptsUsed,
              module_edges_count: overviewRes.moduleEdges.length,
              mermaid_valid: overviewRes.mermaidValid,
            });
          } catch (overviewErr) {
            overviewUsedFallback = true;
            logger.warn("Unexpected error during LLM overview generation, falling back to static overview", {
              job_id: jobId,
              reason: overviewErr instanceof Error ? overviewErr.message : String(overviewErr),
            });
            overviewDoc = buildOverviewDocument({
              repoUrl: payload.repo_url,
              branch: cloned.branch,
              commitSha: resolvedCommitSha,
              projectInfo,
              parsedFiles,
              codeMap,
              moduleDocs: overviewInputDocs,
            });
          }
          overviewMode = overviewUsedFallback ? "static_fallback" : "llm_bottom_up";
        }

        documents =
          effectiveGranularity === "node"
            ? [overviewDoc, ...contentDocs]
            : [...contentDocs, overviewDoc];
      }

      // === CHẶNG 6: Lưu trữ kép (Dual-Write: đĩa cứng Local + metrics.json + Backup Supabase) ===
      this.setProgress(jobId, startedAt, "saving", 96, "Đang lưu kết quả tài liệu");
      const resultPayload: LocalJobResult = {
        job_id: jobId,
        status: "done",
        commit_sha: resolvedCommitSha,
        code_map: codeMap,
        documents,
      };

      // 6a. Lưu file kết quả vật lý ra data/jobs/<job_id>/result.json
      validateFinalJobOutput(resultPayload);
      const resultPath = await this.fileStorage.saveJobResult(jobId, resultPayload);
      const metricsSummary = metrics.summarize();
      const providerInfo = llm.getProviderInfo();

      // Thống kê thực nghiệm lưu vào cột `metadata` (jsonb) trên Supabase (giữ nhẹ tuyệt đối, KHÔNG lưu bảng `node_hashes` vào DB)
      const nodeHashesCount = Object.keys(currentNodeHashes).length;
      const metadata: Record<string, unknown> = {
        pipeline_mode: "tree_sitter_ai_harness_v3",
        llm_provider: providerInfo.provider,
        llm_model: providerInfo.model,
        resolved_branch: cloned.branch,
        ...(cloned.commitTimestamp ? { commit_timestamp: cloned.commitTimestamp } : {}),
        parsed_files_count: parsedFiles.length,
        code_map_nodes_count: codeMap.length,
        documents_count: documents.length,
        total_tokens: metricsSummary.totalTokens,
        tool_calls_count: totalToolCalls,
        self_check_attempts: totalAttemptsUsed,
        hallucination_rate_percent: metricsSummary.hallucinationRatePercent,
        mermaid_valid_percent: metricsSummary.mermaidSuccessAfterPercent,
        duration_ms: Date.now() - startedAt,
        changed_files_count: payload.changed_files.length,
        ...(payload.changed_files.length > 0 ? { skipped_changed_files: skippedChangedFiles } : {}),
        overview_mode: overviewMode,
        ...(overviewBaseCommit ? { overview_base_commit: overviewBaseCommit } : {}),
        overview_module_edges_count: overviewModuleEdgesCount,
        doc_granularity: effectiveGranularity,
        fallback_docs_count: fallbackDocsCount,
        dropped_mermaid_count: droppedMermaidCount,
        truncated_nodes_count: truncatedNodesCount,
        ...(autoSplitCount > 0 ? { auto_split_batches_count: autoSplitCount } : {}),
        ...(incrementalReuseBaseCommit
          ? {
              incremental_reuse_base_commit: incrementalReuseBaseCommit,
              reused_docs_count: reusedDocsCount,
              regenerated_nodes_count: regeneratedNodesCount,
              hash_skipped_nodes_count: hashSkippedNodesCount,
            }
          : {}),
        ...(effectiveGranularity === "node" && nodeHashesCount > 0
          ? { node_hashes_count: nodeHashesCount }
          : {}),
        primary_language: projectInfo.primary_language,
        languages: projectInfo.languages,
        frameworks: projectInfo.frameworks,
      };

      // 6b. Ghi thêm file cục bộ `metrics.json` (cho CLI preview) & `node_hashes.json` (cho Auto-Incremental AST Hash, 0 Supabase Egress)
      const jobMetrics = {
        ...metadata,
        repo_url: payload.repo_url, // CLI preview lấy tên dự án GitHub làm tiêu đề
        mermaid_valid_before_percent: metricsSummary.mermaidSuccessBeforePercent,
        llm_calls_count: metricsSummary.totalCalls,
      };

      try {
        await this.fileStorage.saveJobMetrics(jobId, jobMetrics);
      } catch (err) {
        // Không ghi được metrics.json thì chỉ cảnh báo, tuyệt đối không làm hỏng trạng thái job chính
        logger.warn("Could not write metrics.json", {
          job_id: jobId,
          reason: err instanceof Error ? err.message : String(err),
        });
      }

      if (effectiveGranularity === "node" && nodeHashesCount > 0) {
        try {
          await this.fileStorage.saveJobNodeHashes(jobId, currentNodeHashes);
        } catch (err) {
          logger.warn("Could not write node_hashes.json", {
            job_id: jobId,
            reason: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // Nếu job đã bị cưỡng chế hủy do Graceful Shutdown timeout thì tuyệt đối không ghi đè về "done"
      if (this.forceAbortedJobIds.has(jobId)) {
        return;
      }

      // 6c. Cập nhật bản ghi trên Supabase sang "done" kèm bản sao lưu jsonb & metadata (giữ nguyên owner_user_id/api_key_id)
      const mergedMetadata = await preserveOwnerMetadata(this.jobStore, jobId, metadata);
      await this.jobStore.update(jobId, {
        status: "done",
        commit_sha: resolvedCommitSha,
        result_path: resultPath,
        code_map: codeMap,
        documents,
        metadata: mergedMetadata,
        error: null,
      });
      // Xóa ngay progress trong RAM sau khi đã ghi `done` (trước khi chạy fs.rm dọn cloneDir)
      // để lần GET kế tiếp nhận kết quả `done` lập tức mà không phải chờ dọn đĩa.
      this.progressByJobId.delete(jobId);

      logger.info("Tree-sitter + AI Harness job completed successfully", {
        job_id: jobId,
        llm_provider: providerInfo.provider,
        llm_model: providerInfo.model,
        parsed_files_count: parsedFiles.length,
        code_map_nodes_count: codeMap.length,
        documents_count: documents.length,
        tool_calls_count: totalToolCalls,
        total_tokens: metricsSummary.totalTokens,
        result_path: resultPath,
      });
      finishJobLogs(jobId, "done");
    } catch (err) {
      // Nếu job đã bị cưỡng chế hủy do Graceful Shutdown timeout thì không ghi đè lỗi SERVER_SHUTDOWN
      if (this.forceAbortedJobIds.has(jobId)) {
        return;
      }

      // === CHẶNG 7a: Bắt mọi lỗi trong quá trình chạy nền để không làm sập server Express ===
      const message =
        err instanceof Error ? err.message : "Unexpected Tree-sitter / AI Harness processing error";
      logger.error("Background analysis job failed", {
        job_id: jobId,
        reason: message,
      });

      const explicitErrCode =
        err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string"
          ? (err as { code: string }).code
          : null;
      const errorCode =
        explicitErrCode === "BRANCH_NOT_FOUND" || message.startsWith("BRANCH_NOT_FOUND")
          ? "BRANCH_NOT_FOUND"
          : explicitErrCode === "COMMIT_NOT_FOUND" || message.startsWith("COMMIT_NOT_FOUND")
            ? "COMMIT_NOT_FOUND"
            : message.startsWith("LLM_API_KEY_NOT_CONFIGURED")
              ? "LLM_API_KEY_NOT_CONFIGURED"
              : "JOB_PROCESSING_FAILED";
      try {
        await this.jobStore.update(jobId, {
          status: "failed",
          error: {
            code: errorCode,
            message,
          },
        });
      } catch (updateErr) {
        logger.error("Failed to persist failed status to JobStore", {
          job_id: jobId,
          reason: updateErr instanceof Error ? updateErr.message : String(updateErr),
        });
      } finally {
        this.progressByJobId.delete(jobId);
        finishJobLogs(jobId, "failed");
      }
    } finally {
      // === CHẶNG 7b: Luôn dọn sạch thư mục repo đã clone (trừ khi bật keepClonedRepo = true) ===
      if (!this.keepClonedRepo) {
        await fs
          .rm(cloneDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
          .catch(() => undefined);
      }
    }
  }
}
