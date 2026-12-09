import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  generateDocumentWithSelfCheck,
  kiem_tra_cu_phap_so_do_chuan,
  LLMClient,
  MetricsTracker,
  verifyDocument,
} from "../../src/ai_harness/index.js";
import type { CodeMapNode } from "../../src/types/index.js";
import { writeJsonFile } from "../../src/utils/fileIO.js";
import { logger } from "../../src/utils/logger.js";
import {
  type LoadedSampleFile,
  loadSampleRepoWithTreeSitter,
  parseWeek1CliArgs,
} from "../week1/repoLoader.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(CURRENT_DIR, "..", "..");

export interface BenchmarkVersionSummary {
  version: "v1" | "v2" | "v3";
  label: string;
  filesProcessed: number;
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  totalCalls: number;
  toolCallsCount: number;
  hallucinationRateBeforePercent?: number;
  hallucinationRateAfterPercent?: number;
  hallucinationRatePercent: number;
  mermaidSuccessBeforePercent: number;
  mermaidSuccessAfterPercent: number;
}

export interface ChangedFilesSavingsSummary {
  simulatedChangedFile: string;
  fullRunTokens: number;
  changedOnlyTokens: number;
  savedTokens: number;
  savedPercent: number;
}

export interface BenchmarkPerFileDetail {
  filePath: string;
  lineCount: number;
  nodeCount: number;
  v1: {
    tokens: number;
    hallucinatedSymbols: string[];
    mermaidValid: boolean;
  };
  v2: {
    tokens: number;
    attemptsUsed: number;
    toolCallsCount?: number;
    hallucinatedSymbolsBefore?: string[];
    hallucinatedSymbolsAfter?: string[];
    hallucinatedSymbols: string[];
    mermaidValidBefore: boolean;
    mermaidValidAfter: boolean;
  };
  v3: {
    tokens: number;
    attemptsUsed: number;
    toolCallsCount: number;
    hallucinatedSymbolsBefore?: string[];
    hallucinatedSymbolsAfter?: string[];
    hallucinatedSymbols: string[];
    mermaidValidBefore: boolean;
    mermaidValidAfter: boolean;
  };
}

export interface BenchmarkComparisonReport {
  generatedAt: string;
  repoLabel: string;
  commitSha: string;
  provider: string;
  model: string;
  filesAnalyzed: string[];
  versions: BenchmarkVersionSummary[];
  changedFilesSavings: ChangedFilesSavingsSummary;
  perFileDetails: BenchmarkPerFileDetail[];
}

export interface RunBenchmarkParams {
  repoLabel: string;
  repoDir: string;
  commitSha: string;
  files: LoadedSampleFile[];
  codeMap: CodeMapNode[];
  useMock?: boolean;
  delayMs?: number;
}

export function evaluateChangedFilesTokenSavings(
  fullTokens: number,
  changedTokens: number
): { savedTokens: number; savedPercent: number } {
  if (fullTokens <= 0) {
    return { savedTokens: 0, savedPercent: 0 };
  }
  const savedTokens = Math.max(0, fullTokens - changedTokens);
  const savedPercent = Number(((savedTokens / fullTokens) * 100).toFixed(2));
  return { savedTokens, savedPercent };
}

function extractMermaidFromRawMarkdown(rawMarkdown: string): string {
  const fenceMatch = /```mermaid\s*([\s\S]*?)```/i.exec(rawMarkdown);
  return (fenceMatch?.[1] ?? "").trim();
}

function buildDocId(prefix: string, filePath: string): string {
  return `doc_${prefix}_${filePath.replace(/[^a-zA-Z0-9]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase()}`;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function loadPromptFile(fileName: string): Promise<string> {
  const promptPath = path.join(PROJECT_ROOT, "src", "ai_harness", "prompts", fileName);
  return fs.readFile(promptPath, "utf-8");
}

function buildVersionSummary(
  version: "v1" | "v2" | "v3",
  label: string,
  filesProcessed: number,
  tracker: MetricsTracker,
  toolCallsCount: number
): BenchmarkVersionSummary {
  const summary = tracker.summarize();
  return {
    version,
    label,
    filesProcessed,
    totalTokens: summary.totalTokens,
    promptTokens: summary.promptTokens,
    completionTokens: summary.completionTokens,
    totalCalls: summary.totalCalls,
    toolCallsCount,
    hallucinationRateBeforePercent: summary.hallucinationRateBeforePercent,
    hallucinationRateAfterPercent: summary.hallucinationRatePercent,
    hallucinationRatePercent: summary.hallucinationRatePercent,
    mermaidSuccessBeforePercent: summary.mermaidSuccessBeforePercent,
    mermaidSuccessAfterPercent: summary.mermaidSuccessAfterPercent,
  };
}

export async function runVersionBenchmark(
  params: RunBenchmarkParams
): Promise<BenchmarkComparisonReport> {
  const [promptV1, promptV2, promptV3] = await Promise.all([
    loadPromptFile("system_prompt_v1.txt"),
    loadPromptFile("system_prompt_v2.txt"),
    loadPromptFile("system_prompt_v3.txt"),
  ]);

  const useMock = Boolean(params.useMock);
  const delayMs = params.delayMs ?? (useMock ? 0 : 1500);

  const metricsV1 = new MetricsTracker();
  const metricsV2 = new MetricsTracker();
  const metricsV3 = new MetricsTracker();

  const llmV1 = new LLMClient({ ...(useMock ? { provider: "mock" } : {}), metrics: metricsV1 });
  const llmV2 = new LLMClient({ ...(useMock ? { provider: "mock" } : {}), metrics: metricsV2 });
  const llmV3 = new LLMClient({ ...(useMock ? { provider: "mock" } : {}), metrics: metricsV3 });

  let v2ToolCalls = 0;
  let v3ToolCalls = 0;
  const perFileDetails: BenchmarkPerFileDetail[] = [];

  for (let i = 0; i < params.files.length; i++) {
    const file = params.files[i];
    if (!file) continue;

    const fileNodes = params.codeMap.filter((node) => node.file_path === file.relativePath);
    const scopedNodes = fileNodes.length > 0 ? fileNodes : params.codeMap;

    // 1) Phương án A — v1: gửi file rời rạc, không Tool Calling, không Self-check
    const resV1 = await llmV1.generate({
      systemPrompt: promptV1,
      userPrompt: `Đường dẫn file: ${file.relativePath}\n\nMã nguồn:\n${file.content}`,
      expectJsonSchema: false,
      mockContext: {
        mode: "v1_raw",
        filePath: file.relativePath,
        codeMap: params.codeMap,
      },
    });
    const mermaidV1 = extractMermaidFromRawMarkdown(resV1.rawText);
    const mermaidCheckV1 = await kiem_tra_cu_phap_so_do_chuan(mermaidV1);
    const checkV1 = verifyDocument(
      {
        markdown: resV1.rawText,
        mermaid_diagram: mermaidV1,
        source_node_ids: fileNodes.map((n) => n.node_id),
      },
      params.codeMap,
      params.codeMap,
      file.content,
      mermaidCheckV1
    );
    metricsV1.recordDocumentCheck({
      hallucinatedBeforeRetryCount: checkV1.hallucinatedSymbols.length,
      referencedBeforeRetryCount: checkV1.referencedSymbolCount,
      hallucinatedCount: checkV1.hallucinatedSymbols.length,
      referencedCount: checkV1.referencedSymbolCount,
      validBeforeRetry: checkV1.mermaidCheck.valid,
      validAfterRetry: checkV1.mermaidCheck.valid,
    });

    await sleep(delayMs);

    // 2) Phương án B (Tuần 4) — v2: Đủ 3 Tools + JSON Schema + Anti-Hallucination + Self-check tối đa 3 lần
    const resV2 = await generateDocumentWithSelfCheck({
      llm: llmV2,
      docId: buildDocId("v2", file.relativePath),
      docPath: `v2/${file.relativePath}.md`,
      targetFilePath: file.relativePath,
      codeMapOnly: true,
      codeMap: scopedNodes,
      fullRepoCodeMap: params.codeMap,
      repoDir: params.repoDir,
      enableTools: true,
      maxRetries: 3,
      systemPrompt: promptV2,
    });
    v2ToolCalls += resV2.toolCallsCount;
    const initV2 = resV2.initialVerification ?? resV2.finalVerification;
    metricsV2.recordDocumentCheck({
      hallucinatedBeforeRetryCount: initV2.hallucinatedSymbols.length,
      referencedBeforeRetryCount: initV2.referencedSymbolCount,
      hallucinatedCount: resV2.finalVerification.hallucinatedSymbols.length,
      referencedCount: resV2.finalVerification.referencedSymbolCount,
      validBeforeRetry: resV2.initialMermaidValid,
      validAfterRetry: resV2.finalVerification.mermaidCheck.valid,
    });

    await sleep(delayMs);

    // 3) Phương án B (Tuần 5) — v3: Nén code_map + đọc gộp 1 lượt + bỏ lượt tool thừa + văn phong cô đọng
    const resV3 = await generateDocumentWithSelfCheck({
      llm: llmV3,
      docId: buildDocId("v3", file.relativePath),
      docPath: `v3/${file.relativePath}.md`,
      targetFilePath: file.relativePath,
      codeMapOnly: true,
      compactPrompt: true,
      codeMap: scopedNodes,
      fullRepoCodeMap: params.codeMap,
      repoDir: params.repoDir,
      enableTools: true,
      maxRetries: 3,
      systemPrompt: promptV3,
    });
    v3ToolCalls += resV3.toolCallsCount;
    const initV3 = resV3.initialVerification ?? resV3.finalVerification;
    metricsV3.recordDocumentCheck({
      hallucinatedBeforeRetryCount: initV3.hallucinatedSymbols.length,
      referencedBeforeRetryCount: initV3.referencedSymbolCount,
      hallucinatedCount: resV3.finalVerification.hallucinatedSymbols.length,
      referencedCount: resV3.finalVerification.referencedSymbolCount,
      validBeforeRetry: resV3.initialMermaidValid,
      validAfterRetry: resV3.finalVerification.mermaidCheck.valid,
    });

    perFileDetails.push({
      filePath: file.relativePath,
      lineCount: file.lineCount,
      nodeCount: fileNodes.length,
      v1: {
        tokens: resV1.usage.totalTokens,
        hallucinatedSymbols: checkV1.hallucinatedSymbols,
        mermaidValid: checkV1.mermaidCheck.valid,
      },
      v2: {
        tokens: resV2.totalTokens,
        attemptsUsed: resV2.attemptsUsed,
        toolCallsCount: resV2.toolCallsCount,
        hallucinatedSymbolsBefore: initV2.hallucinatedSymbols,
        hallucinatedSymbolsAfter: resV2.finalVerification.hallucinatedSymbols,
        hallucinatedSymbols: resV2.finalVerification.hallucinatedSymbols,
        mermaidValidBefore: resV2.initialMermaidValid,
        mermaidValidAfter: resV2.finalVerification.mermaidCheck.valid,
      },
      v3: {
        tokens: resV3.totalTokens,
        attemptsUsed: resV3.attemptsUsed,
        toolCallsCount: resV3.toolCallsCount,
        hallucinatedSymbolsBefore: initV3.hallucinatedSymbols,
        hallucinatedSymbolsAfter: resV3.finalVerification.hallucinatedSymbols,
        hallucinatedSymbols: resV3.finalVerification.hallucinatedSymbols,
        mermaidValidBefore: resV3.initialMermaidValid,
        mermaidValidAfter: resV3.finalVerification.mermaidCheck.valid,
      },
    });

    if (i < params.files.length - 1) {
      await sleep(delayMs);
    }
  }

  const versions: BenchmarkVersionSummary[] = [
    buildVersionSummary("v1", "v1 (Raw file, no harness)", params.files.length, metricsV1, 0),
    buildVersionSummary(
      "v2",
      "v2 (AI Harness Tuần 4: 3 Tools + Self-check)",
      params.files.length,
      metricsV2,
      v2ToolCalls
    ),
    buildVersionSummary(
      "v3",
      "v3 (AI Harness Tuần 5: Batch 3 Tools + Cô đọng)",
      params.files.length,
      metricsV3,
      v3ToolCalls
    ),
  ];

  const v3Summary = versions[2];
  const fullRunTokens = v3Summary?.totalTokens ?? 0;
  const firstDetail = perFileDetails[0];
  const changedOnlyTokens = firstDetail?.v3.tokens ?? 0;
  const { savedTokens, savedPercent } = evaluateChangedFilesTokenSavings(
    fullRunTokens,
    changedOnlyTokens
  );

  const providerInfo = llmV3.getProviderInfo();

  return {
    generatedAt: new Date().toISOString(),
    repoLabel: params.repoLabel,
    commitSha: params.commitSha,
    provider: providerInfo.provider,
    model: providerInfo.model,
    filesAnalyzed: params.files.map((f) => f.relativePath),
    versions,
    changedFilesSavings: {
      simulatedChangedFile: firstDetail?.filePath ?? "(none)",
      fullRunTokens,
      changedOnlyTokens,
      savedTokens,
      savedPercent,
    },
    perFileDetails,
  };
}

function formatHallucinationSymbols(symbols: string[], limit = 3): string {
  if (symbols.length === 0) return "";
  const shown = symbols.slice(0, limit).map((s) => `\`${s}\``);
  const suffix = symbols.length > limit ? `, +${symbols.length - limit}` : "";
  return ` (${shown.join(", ")}${suffix})`;
}

function formatSinglePassHallucination(symbols: string[]): string {
  return `bịa ${symbols.length}${formatHallucinationSymbols(symbols)}`;
}

function formatBeforeAfterHallucination(before: string[], after: string[]): string {
  const caught = before.length > 0 ? before : after;
  return `bịa ${before.length}→${after.length}${formatHallucinationSymbols(caught)}`;
}

export function buildBenchmarkMarkdownReport(report: BenchmarkComparisonReport): string {
  const versionRows = report.versions
    .map((v) => {
      const rateBefore = v.hallucinationRateBeforePercent ?? v.hallucinationRatePercent;
      const rateAfter = v.hallucinationRateAfterPercent ?? v.hallucinationRatePercent;
      return `| **${v.label}** | ${v.filesProcessed} | ${rateBefore}% | ${rateAfter}% | ${v.mermaidSuccessBeforePercent}% | ${v.mermaidSuccessAfterPercent}% | ${v.totalTokens} | ${v.toolCallsCount} |`;
    })
    .join("\n");

  const detailRows = report.perFileDetails
    .map((d) => {
      const v2Before = d.v2.hallucinatedSymbolsBefore ?? d.v2.hallucinatedSymbols;
      const v2After = d.v2.hallucinatedSymbolsAfter ?? d.v2.hallucinatedSymbols;
      const v3Before = d.v3.hallucinatedSymbolsBefore ?? d.v3.hallucinatedSymbols;
      const v3After = d.v3.hallucinatedSymbolsAfter ?? d.v3.hallucinatedSymbols;
      const v2ToolsSuffix =
        typeof d.v2.toolCallsCount === "number" ? `, ${d.v2.toolCallsCount} tools` : "";
      return `| \`${d.filePath}\` (${d.lineCount}L / ${d.nodeCount} nodes) | ${d.v1.tokens} tk, ${formatSinglePassHallucination(d.v1.hallucinatedSymbols)}, Mermaid ${d.v1.mermaidValid ? "OK" : "Lỗi"} | ${d.v2.tokens} tk (${d.v2.attemptsUsed} lần${v2ToolsSuffix}), ${formatBeforeAfterHallucination(v2Before, v2After)}, Mermaid ${d.v2.mermaidValidAfter ? "OK" : "Lỗi"} | ${d.v3.tokens} tk (${d.v3.attemptsUsed} lần, ${d.v3.toolCallsCount} tools), ${formatBeforeAfterHallucination(v3Before, v3After)}, Mermaid ${d.v3.mermaidValidAfter ? "OK" : "Lỗi"} |`;
    })
    .join("\n");

  const savings = report.changedFilesSavings;

  return [
    "# Báo cáo So sánh Thực nghiệm AI Harness: `v1` vs `v2` vs `v3`",
    "",
    `- **Thời điểm chạy:** ${report.generatedAt}`,
    `- **Repository mẫu:** ${report.repoLabel} (commit \`${report.commitSha}\`)`,
    `- **Provider / Model:** \`${report.provider}\` / \`${report.model}\``,
    `- **Số file thử nghiệm:** ${report.filesAnalyzed.length} (${report.filesAnalyzed.map((f) => `\`${f}\``).join(", ")})`,
    "",
    "## 1. Bảng Tổng hợp 3 Chỉ số Đề bài",
    "",
    "| Phiên bản | Số file | Bịa trước sửa | Bịa sau sửa | Mermaid trước sửa | Mermaid sau sửa | Tổng Token | Tool Calls |",
    "| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |",
    versionRows,
    "",
    "## 2. Ước lượng Tiết kiệm Token khi Cập nhật Cục bộ (`changed_files`)",
    "",
    `- **Kịch bản mô phỏng:** Chỉ sửa 1 file \`${savings.simulatedChangedFile}\` thay vì chạy lại cả ${report.filesAnalyzed.length} file bằng \`v3\`.`,
    `- **Chạy toàn bộ lô (${report.filesAnalyzed.length} file):** ${savings.fullRunTokens} tokens`,
    `- **Cập nhật cục bộ (\`changed_files\` = 1 file):** ${savings.changedOnlyTokens} tokens`,
    `- **Mức tiết kiệm:** **${savings.savedTokens} tokens (${savings.savedPercent}%)**`,
    "",
    "## 3. Chi tiết từng File",
    "",
    "| File | Phương án A (`v1`) | Tuần 4 (`v2` — 3 Tools) | Tuần 5 (`v3` — Tối ưu) |",
    "| :--- | :--- | :--- | :--- |",
    detailRows || "| *(Chưa có dữ liệu chi tiết từng file)* | - | - | - |",
    "",
    "## 4. Cơ chế Kiểm chứng Tự động (Chống Bịa / Hallucination & Sơ đồ)",
    "",
    "- **Phát hiện bịa đặt (`verifyDocument()` trong `src/ai_harness/verifier.ts`):** Đối chiếu toàn bộ `source_node_ids` và mọi định danh trong dấu backtick `` `...` `` (ở cả `markdown` lẫn `specs`) với `code_map` từ Tree-sitter và mã nguồn thật của module; bất kỳ hàm/lớp giả nào không tồn tại đều bị gắn cờ `hallucinatedSymbols`.",
    "- **Kiểm tra sơ đồ (`kiem_tra_cu_phap_so_do_chuan()`):** Chạy trình `mermaid.parse()` thật ngay trong Node.js để phát hiện sớm mọi lỗi cú pháp trước khi lưu kết quả.",
    "- **Vòng Self-Check (`generateDocumentWithSelfCheck()`):** Ghi nhận số liệu ngay từ bản nháp đầu tiên (*trước sửa*), phản hồi chính xác danh sách lỗi về cho LLM tự sửa tối đa 3 lần, rồi chốt lại kết quả (*sau sửa*). Các ca kiểm thử bắt bịa có chủ đích nằm trong `tests/ai-harness.test.ts` và `tests/vitest/chaos/ai-harness-chaos.test.ts`.",
    "",
  ].join("\n");
}

function parseBenchmarkArgs(argv: string[]): {
  maxFiles: number;
  delayMs?: number;
} {
  const args = argv.slice(2);
  let maxFiles = 3;
  let delayMs: number | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const next = args[i + 1];
    if (arg === "--files" && next) {
      const parsed = Number.parseInt(next, 10);
      if (!Number.isNaN(parsed) && parsed > 0) {
        maxFiles = parsed;
      }
      i += 1;
    } else if (arg === "--delay-ms" && next) {
      const parsed = Number.parseInt(next, 10);
      if (!Number.isNaN(parsed) && parsed >= 0) {
        delayMs = parsed;
      }
      i += 1;
    }
  }

  return { maxFiles, delayMs };
}

async function main(): Promise<void> {
  const baseOptions = parseWeek1CliArgs(process.argv);
  const { maxFiles, delayMs } = parseBenchmarkArgs(process.argv);

  const loaded = await loadSampleRepoWithTreeSitter(baseOptions, maxFiles);
  logger.info("Running Week 3 v1/v2/v3 AI Harness benchmark", {
    repo: loaded.repoLabel,
    files_count: loaded.files.length,
    code_map_nodes: loaded.codeMap.length,
    mock: baseOptions.useMock,
  });

  const report = await runVersionBenchmark({
    repoLabel: loaded.repoLabel,
    repoDir: loaded.repoDir,
    commitSha: loaded.commitSha,
    files: loaded.files,
    codeMap: loaded.codeMap,
    useMock: baseOptions.useMock,
    delayMs,
  });

  const resultsDir = path.join(PROJECT_ROOT, "experiments", "results", "week3");
  const mdPath = path.join(resultsDir, "week3_v1_v2_v3_benchmark.md");
  const jsonPath = path.join(resultsDir, "week3_v1_v2_v3_benchmark.json");

  await fs.mkdir(resultsDir, { recursive: true });
  await Promise.all([
    fs.writeFile(mdPath, buildBenchmarkMarkdownReport(report), "utf-8"),
    writeJsonFile(jsonPath, report),
  ]);

  logger.info("Week 3 benchmark completed", {
    markdown_report: mdPath,
    json_report: jsonPath,
    changed_files_saved_percent: report.changedFilesSavings.savedPercent,
  });
}

const isMainModule =
  path.resolve(process.argv[1] ?? "") === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  main().catch((err) => {
    logger.error("Week 3 benchmark failed", {
      error: err instanceof Error ? err.message : String(err),
    });
    process.exit(1);
  });
}
