import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  generateDocumentWithSelfCheck,
  generateOverviewDocumentWithSelfCheck,
  kiem_tra_cu_phap_so_do_chuan,
  LLMClient,
  LocalJobResultSchema,
  MetricsTracker,
} from "../../src/ai_harness/index.js";
import {
  analyzeRepositoryToCodeMap,
  groupFilesByBusinessFeature,
  sortNodesBottomUp,
} from "../../src/parser/index.js";
import type { CodeMapNode, DocItem, LocalJobResult } from "../../src/types/index.js";
import { writeJsonFile } from "../../src/utils/fileIO.js";
import { logger } from "../../src/utils/logger.js";

const execFileAsync = promisify(execFile);
const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(CURRENT_DIR, "..", "..");

function toSlug(input: string): string {
  return input
    .replace(/^Feature:\s*/i, "feature_")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function resolveCommitSha(repoDir: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], {
      cwd: repoDir,
    });
    const sha = stdout.trim();
    if (sha) return sha;
  } catch {
    // Fallback if repoDir is not a git worktree
  }
  return "58629bb3d8713716511c1c59263c3f8c86816474";
}

function parseCliFlags(argv: string[]): {
  useMock: boolean;
  dryRun: boolean;
  repoDir: string;
  outDir: string;
  delayMs: number;
  maxGroups?: number;
} {
  let useMock = false;
  let dryRun = false;
  let repoDir = path.join(PROJECT_ROOT, "experiments", "repos", "TodoAppCloud");
  let outDir = path.join(PROJECT_ROOT, "experiments", "results", "week3", "todoapp_for_2_2");
  let delayMs = 1500;
  let maxGroups: number | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--mock") {
      useMock = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--repo-dir" && argv[i + 1]) {
      repoDir = path.resolve(PROJECT_ROOT, argv[++i]!);
    } else if (arg === "--out-dir" && argv[i + 1]) {
      outDir = path.resolve(PROJECT_ROOT, argv[++i]!);
    } else if (arg === "--delay-ms" && argv[i + 1]) {
      const parsed = Number.parseInt(argv[++i]!, 10);
      if (Number.isFinite(parsed) && parsed >= 0) delayMs = parsed;
    } else if (arg === "--max-groups" && argv[i + 1]) {
      const parsed = Number.parseInt(argv[++i]!, 10);
      if (Number.isFinite(parsed) && parsed > 0) maxGroups = parsed;
    }
  }

  return { useMock, dryRun, repoDir, outDir, delayMs, maxGroups };
}

interface PlannedModule {
  label: string;
  docId: string;
  docPath: string;
  filePaths: string[];
  nodes: CodeMapNode[];
  avgBottomUpRank: number;
}

function fallbackFolderKey(filePath: string): string {
  const dir = path.posix.dirname(filePath);
  if (!dir || dir === ".") return "root";
  const parts = dir.split("/").filter(Boolean);
  return parts.slice(0, 2).join("/");
}

async function main(): Promise<void> {
  const flags = parseCliFlags(process.argv.slice(2));
  const systemPromptV3 = await fs.readFile(
    path.join(PROJECT_ROOT, "src", "ai_harness", "prompts", "system_prompt_v3.txt"),
    "utf-8"
  );

  logger.info("Week 3 Full-Project Export: analyzing repository with Tree-sitter", {
    repo_dir: flags.repoDir,
    use_mock: flags.useMock,
  });

  const analysis = await analyzeRepositoryToCodeMap(flags.repoDir);
  const commitSha = await resolveCommitSha(flags.repoDir);
  const bottomUp = sortNodesBottomUp(analysis.codeMap);
  const nodeRank = new Map<string, number>(
    bottomUp.orderedNodeIds.map((id, idx) => [id, idx])
  );

  const buckets = groupFilesByBusinessFeature(
    analysis.parsedFiles,
    analysis.codeMap,
    fallbackFolderKey
  );
  const usedDocIds = new Set<string>();
  const plannedModules: PlannedModule[] = [];

  for (const [label, files] of buckets.entries()) {
    const fileSet = new Set(files.map((f) => f.file_path));
    const scopedNodes = analysis.codeMap
      .filter((n) => fileSet.has(n.file_path))
      .sort(
        (a, b) =>
          (nodeRank.get(a.node_id) ?? Number.MAX_SAFE_INTEGER) -
          (nodeRank.get(b.node_id) ?? Number.MAX_SAFE_INTEGER)
      );

    if (scopedNodes.length === 0) continue;

    const avgRank =
      scopedNodes.reduce((sum, n) => sum + (nodeRank.get(n.node_id) ?? 0), 0) /
      scopedNodes.length;

    const slugBase = toSlug(label) || "module";
    let docId = `doc_${slugBase}`;
    let suffix = 2;
    while (usedDocIds.has(docId)) {
      docId = `doc_${slugBase}_${suffix}`;
      suffix += 1;
    }
    usedDocIds.add(docId);

    plannedModules.push({
      label,
      docId,
      docPath: `modules/${slugBase}.md`,
      filePaths: files.map((f) => f.file_path).sort((a, b) => a.localeCompare(b)),
      nodes: scopedNodes,
      avgBottomUpRank: avgRank,
    });
  }

  // Sắp xếp thứ tự sinh tài liệu các module từ dưới lên (leaf modules -> entry modules)
  plannedModules.sort(
    (a, b) => a.avgBottomUpRank - b.avgBottomUpRank || a.label.localeCompare(b.label)
  );

  const selectedModules = flags.maxGroups
    ? plannedModules.slice(0, flags.maxGroups)
    : plannedModules;

  const nodesWithCalls = analysis.codeMap.filter((n) => n.calls.length > 0).length;
  console.log(
    `\n=== Phân tích toàn dự án: ${path.basename(flags.repoDir)} ===\n` +
      `- Số file mã nguồn: ${analysis.parsedFiles.length}\n` +
      `- Tổng số node code_map: ${analysis.codeMap.length} (có calls[]: ${nodesWithCalls})\n` +
      `- Số hàm lá (bottom-up leaves): ${bottomUp.leafNodeIds.length}\n` +
      `- Chu trình đệ quy đã phát hiện & chặn: ${bottomUp.detectedCycles.length}\n` +
      `- Số module/feature phân tầng (từ dưới lên): ${selectedModules.length}\n`
  );

  for (let i = 0; i < selectedModules.length; i++) {
    const m = selectedModules[i]!;
    console.log(
      `  ${i + 1}. ${m.label} (${m.filePaths.length} files, ${m.nodes.length} nodes) -> ${m.docPath}`
    );
  }

  if (flags.dryRun) {
    console.log("\n[--dry-run] Kết thúc bước kiểm tra cấu trúc.");
    return;
  }

  const llm = new LLMClient({
    ...(flags.useMock ? { provider: "mock" } : {}),
  });
  const providerInfo = llm.getProviderInfo();
  const tracker = new MetricsTracker();
  const moduleDocs: DocItem[] = [];

  let totalToolCalls = 0;
  let totalLlmCalls = 0;
  let totalTokens = 0;

  for (let i = 0; i < selectedModules.length; i++) {
    const mod = selectedModules[i]!;
    console.log(
      `\n[${i + 1}/${selectedModules.length}] Đang sinh tài liệu: ${mod.label} (${mod.nodes.length} nodes)...`
    );

    const result = await generateDocumentWithSelfCheck({
      llm,
      docId: mod.docId,
      docPath: mod.docPath,
      targetFilePath: `${mod.label} (${mod.filePaths.join(", ")})`,
      codeMapOnly: true,
      compactPrompt: true,
      codeMap: analysis.codeMap,
      scopedNodes: mod.nodes,
      fullRepoCodeMap: analysis.codeMap,
      repoDir: flags.repoDir,
      enableTools: true,
      maxRetries: 3,
      systemPrompt: systemPromptV3,
    });

    moduleDocs.push(result.document);
    totalToolCalls += result.toolCallsCount;
    totalLlmCalls += result.attemptsUsed;
    totalTokens += result.totalTokens;

    tracker.recordDocumentCheck({
      hallucinatedBeforeRetryCount:
        result.initialVerification?.hallucinatedSymbols.length ??
        result.finalVerification.hallucinatedSymbols.length,
      referencedBeforeRetryCount:
        result.initialVerification?.referencedSymbolCount ??
        result.finalVerification.referencedSymbolCount,
      hallucinatedCount: result.finalVerification.hallucinatedSymbols.length,
      referencedCount: result.finalVerification.referencedSymbolCount,
      validBeforeRetry: result.initialMermaidValid,
      validAfterRetry: result.finalVerification.mermaidCheck.valid,
    });

    console.log(
      `   -> Xong (${result.attemptsUsed} lần gọi, ${result.toolCallsCount} tool calls, ${result.totalTokens} tokens, Mermaid=${result.finalVerification.mermaidCheck.valid ? "OK" : "FAIL"}, Bịa=${result.finalVerification.hallucinatedSymbols.length})`
    );

    if (!flags.useMock && flags.delayMs > 0 && i < selectedModules.length - 1) {
      await sleep(flags.delayMs);
    }
  }

  console.log(`\n[Overview] Đang tổng hợp kiến trúc tổng quan (overview.md) từ dưới lên...`);
  const overviewResult = await generateOverviewDocumentWithSelfCheck({
    llm,
    repoUrl: "https://github.com/LeMinhSang2k5/TodoAppCloud",
    branch: "master",
    commitSha,
    moduleDocs,
    fullCodeMap: analysis.codeMap,
    projectInfo: analysis.projectInfo,
  });

  totalLlmCalls += overviewResult.attemptsUsed;
  totalTokens += overviewResult.totalTokens;

  tracker.recordDocumentCheck({
    hallucinatedBeforeRetryCount: 0,
    referencedBeforeRetryCount: 0,
    hallucinatedCount: 0,
    referencedCount: 0,
    validBeforeRetry: overviewResult.mermaidValid,
    validAfterRetry: overviewResult.mermaidValid,
  });

  const allDocuments: DocItem[] = [overviewResult.document, ...moduleDocs];

  // Kiểm tra lại toàn bộ Mermaid bằng parser chính thức của thư viện mermaid
  let mermaidVerifiedCount = 0;
  const failedMermaidDocs: string[] = [];
  for (const doc of allDocuments) {
    if (!doc.mermaid_diagram) continue;
    const check = await kiem_tra_cu_phap_so_do_chuan(doc.mermaid_diagram);
    if (check.valid) {
      mermaidVerifiedCount += 1;
    } else {
      failedMermaidDocs.push(`${doc.path}: ${check.errors.join("; ")}`);
    }
  }

  const payload: LocalJobResult = {
    job_id: "doc_job_week3_todoapp_full",
    status: "done",
    commit_sha: commitSha,
    code_map: analysis.codeMap,
    documents: allDocuments,
  };

  const validated = LocalJobResultSchema.parse(payload);
  const resultPath = path.join(flags.outDir, "result.json");
  await writeJsonFile(resultPath, validated);

  const summary = tracker.summarize();
  const metricsPath = path.join(flags.outDir, "metrics.json");
  await writeJsonFile(metricsPath, {
    repo_url: "https://github.com/LeMinhSang2k5/TodoAppCloud",
    resolved_branch: "master",
    llm_provider: providerInfo.provider,
    llm_model: providerInfo.model,
    total_tokens: totalTokens,
    llm_calls_count: totalLlmCalls,
    tool_calls_count: totalToolCalls,
    hallucination_rate_before_percent: summary.hallucinationRateBeforePercent,
    hallucination_rate_percent: summary.hallucinationRatePercent,
    mermaid_valid_before_percent: summary.mermaidSuccessBeforePercent,
    mermaid_valid_percent: summary.mermaidSuccessAfterPercent,
    changed_files_count: 0,
    primary_language: analysis.projectInfo.primary_language,
    languages: analysis.projectInfo.languages,
    frameworks: analysis.projectInfo.frameworks,
    bottom_up_leaves_count: bottomUp.leafNodeIds.length,
    detected_cycles_count: bottomUp.detectedCycles.length,
  });

  console.log(
    `\n=== HOÀN TẤT XUẤT BỘ TÀI LIỆU TUẦN 3 ===\n` +
      `- File JSON giao Nhóm 2.2: ${resultPath}\n` +
      `- File Metrics đi kèm: ${metricsPath}\n` +
      `- Số code_map nodes: ${validated.code_map.length} (có calls[]: ${nodesWithCalls})\n` +
      `- Số documents: ${validated.documents.length} (gồm overview.md + ${moduleDocs.length} modules)\n` +
      `- Tổng tokens: ${totalTokens} | LLM calls: ${totalLlmCalls} | Tool calls: ${totalToolCalls}\n` +
      `- Tỷ lệ bịa tên hàm: ${summary.hallucinationRatePercent}%\n` +
      `- Sơ đồ Mermaid pass mermaid.parse(): ${mermaidVerifiedCount}/${allDocuments.filter((d) => Boolean(d.mermaid_diagram)).length}\n`
  );

  if (failedMermaidDocs.length > 0) {
    console.warn("Cảnh báo sơ đồ lỗi cú pháp:\n" + failedMermaidDocs.join("\n"));
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  logger.error("Week 3 full-project export failed", {
    error: err instanceof Error ? err.message : String(err),
  });
  process.exitCode = 1;
});
