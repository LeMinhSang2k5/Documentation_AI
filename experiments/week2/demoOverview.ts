import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createMermaidLiveUrl,
  generateOverviewDocumentWithSelfCheck,
  LLMClient,
  LocalJobResultSchema,
} from "../../src/ai_harness/index.js";
import type { DocItem, LocalJobResult } from "../../src/types/index.js";
import { writeJsonFile } from "../../src/utils/fileIO.js";
import { logger } from "../../src/utils/logger.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(CURRENT_DIR, "..", "..");

async function main(): Promise<void> {
  const useMock = process.argv.includes("--mock");
  const samplePath = path.join(
    PROJECT_ROOT,
    "experiments",
    "results",
    "week1",
    "sample_for_group_2_2.json"
  );
  const rawSample = JSON.parse(await fs.readFile(samplePath, "utf-8")) as unknown;
  const sampleJob = LocalJobResultSchema.parse(rawSample) as LocalJobResult;

  const moduleDocs: DocItem[] = sampleJob.documents.filter(
    (d) => d.doc_id !== "doc_overview" && d.path !== "overview.md"
  );

  const llm = new LLMClient({
    ...(useMock ? { provider: "mock" } : {}),
  });
  const providerInfo = llm.getProviderInfo();

  logger.info("Generating Bottom-Up architecture overview (Week 2)", {
    provider: providerInfo.provider,
    model: providerInfo.model,
    module_docs_count: moduleDocs.length,
    code_map_nodes: sampleJob.code_map.length,
  });

  const overviewResult = await generateOverviewDocumentWithSelfCheck({
    llm,
    repoUrl: "https://github.com/LeMinhSang2k5/TodoAppCloud",
    branch: "master",
    commitSha: sampleJob.commit_sha,
    moduleDocs,
    fullCodeMap: sampleJob.code_map,
    projectInfo: {
      languages: { JavaScript: sampleJob.code_map.length },
      primary_language: "JavaScript",
      frameworks: ["React", "Vite"],
      path_aliases: {},
    },
  });

  const mergedPayload: LocalJobResult = {
    job_id: "doc_job_week2_overview_demo",
    status: "done",
    commit_sha: sampleJob.commit_sha,
    code_map: sampleJob.code_map,
    documents: [overviewResult.document, ...moduleDocs],
  };

  const validated = LocalJobResultSchema.parse(mergedPayload);
  const outPath = path.join(
    PROJECT_ROOT,
    "experiments",
    "results",
    "week2",
    "week2_overview_demo.json"
  );
  await writeJsonFile(outPath, validated);

  const previewMdPath = path.join(
    PROJECT_ROOT,
    "experiments",
    "results",
    "week2",
    "week2_overview_preview.md"
  );
  const previewMarkdown = buildOverviewPreviewMarkdown(overviewResult.document, {
    repoUrl: "https://github.com/LeMinhSang2k5/TodoAppCloud",
    branch: "master",
    commitSha: sampleJob.commit_sha,
    provider: providerInfo.provider,
    model: providerInfo.model,
    usedFallback: overviewResult.usedFallback,
    totalTokens: overviewResult.totalTokens,
    moduleEdgesCount: overviewResult.moduleEdges.length,
  });
  await fs.writeFile(previewMdPath, previewMarkdown, "utf-8");

  logger.info("Week 2 Bottom-Up overview demo exported", {
    output_path: outPath,
    preview_md_path: previewMdPath,
    used_fallback: overviewResult.usedFallback,
    attempts_used: overviewResult.attemptsUsed,
    total_tokens: overviewResult.totalTokens,
    module_edges_count: overviewResult.moduleEdges.length,
    mermaid_valid: overviewResult.mermaidValid,
  });
}

function escapeMarkdownTableCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>").trim();
}

function buildOverviewPreviewMarkdown(
  doc: DocItem,
  meta: {
    repoUrl: string;
    branch: string;
    commitSha: string;
    provider: string;
    model: string;
    usedFallback: boolean;
    totalTokens: number;
    moduleEdgesCount: number;
  }
): string {
  const specRows = (doc.specs ?? [])
    .map(
      (s) =>
        `| ${escapeMarkdownTableCell(s.key)} | ${escapeMarkdownTableCell(s.value)} |`
    )
    .join("\n");

  const mermaidSection = doc.mermaid_diagram
    ? [
        "## Sơ đồ kiến trúc liên Module",
        "",
        `- **Kiểm tra trực quan:** [Mở trên mermaid.live](${createMermaidLiveUrl(doc.mermaid_diagram)})`,
        "",
        "```mermaid",
        doc.mermaid_diagram,
        "```",
      ].join("\n")
    : "## Sơ đồ kiến trúc liên Module\n\n*(Chưa có sơ đồ)*";

  const sourceNodesSection =
    doc.source_node_ids.length > 0
      ? doc.source_node_ids.map((id) => `- \`${id}\``).join("\n")
      : "- *(Không có)*";

  return [
    `# ${doc.title}`,
    "",
    "## Thông tin tổng hợp (Bottom-Up — Tuần 2)",
    `- **Repository:** \`${meta.repoUrl}\``,
    `- **Branch / Commit:** \`${meta.branch}\` / \`${meta.commitSha}\``,
    `- **Provider / Model:** \`${meta.provider}\` / \`${meta.model}\``,
    `- **Chế độ sinh:** ${meta.usedFallback ? "Static Fallback (dự phòng)" : "AI Bottom-Up (thành công)"}`,
    `- **Tổng token:** ${meta.totalTokens}`,
    `- **Số liên kết liên Module (từ \`code_map\`):** ${meta.moduleEdgesCount}`,
    "",
    "## Bảng đặc tả kiến trúc (`specs`)",
    "",
    "| Mục đặc tả | Nội dung chi tiết |",
    "| :--- | :--- |",
    specRows || "| *(Trống)* | *(Chưa có specs)* |",
    "",
    doc.markdown,
    "",
    mermaidSection,
    "",
    "## Danh sách `source_node_ids` đại diện",
    sourceNodesSection,
    "",
  ].join("\n");
}

main().catch((err: unknown) => {
  logger.error("Week 2 overview demo failed", {
    reason: err instanceof Error ? err.message : String(err),
  });
  process.exitCode = 1;
});
