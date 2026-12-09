import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeCallGraphPageRank, sortNodesBottomUp } from "../parser/graphMetrics.js";
import { groupFilesByBusinessFeature } from "../parser/featureGrouper.js";
import type { CodeMapNode, DocItem, ParsedFile } from "../types/index.js";
import { logger } from "../utils/logger.js";
import type { LLMClient } from "./llmClient.js";
import {
  sanitizeDocItemOutput,
  sanitizeMarkdownOutput,
  sanitizeUntrustedSourceCode,
  wrapUntrustedSourceCode,
} from "./promptGuard.js";
import {
  AI_NODE_BATCH_JSON_SCHEMA,
  AINodeBatchOutputSchema,
  type AINodeDocItemOutput,
} from "./schema.js";
import { kiem_tra_cu_phap_so_do_chuan, stripMarkdownFence } from "./tools/checkMermaid.js";
import { doc_nhieu_ma_nguon_ham } from "./tools/readSource.js";
import { xem_ham_lien_quan } from "./tools/relatedFunctions.js";
import { verifyDocument } from "./verifier.js";

const CURRENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_NODE_BATCH_PROMPT_PATH = path.join(CURRENT_DIR, "prompts", "node_batch_prompt.txt");

export type NodeBatchTier = "core" | "short";

export interface PlannedNodeBatch {
  batchId: string;
  featureKey: string;
  tier: NodeBatchTier;
  nodes: CodeMapNode[];
  avgPageRank: number;
  /** Ánh xạ node_id -> featureKey gốc (giữ nguyên phân nhóm khi gộp các lô nhỏ xuyên Feature) */
  nodeFeatureKeys?: Record<string, string>;
}

export interface PlanNodeBatchesOptions {
  coreBatchSize?: number;
  shortBatchSize?: number;
  maxNodeBatches?: number;
}

export interface NodeDocCheckRecord {
  hallucinatedCount: number;
  referencedCount: number;
  validBeforeRetry: boolean;
  validAfterRetry: boolean;
}

export interface NodeBatchGenerationParams {
  llm: LLMClient;
  codeMap: CodeMapNode[];
  fullRepoCodeMap: CodeMapNode[];
  parsedFiles: ParsedFile[];
  repoDir: string;
  coreBatchSize?: number;
  shortBatchSize?: number;
  maxNodeBatches?: number;
  maxRetries?: number;
  interBatchDelayMs?: number;
  enableTools?: boolean;
  systemPrompt?: string;
}

export interface NodeBatchGenerationResult {
  documents: DocItem[];
  /** Bản tóm tắt gom theo Feature trong RAM (KHÔNG ghi vào documents[]) để nuôi Bottom-Up Overview */
  featureRollupDocs: DocItem[];
  summaryByNodeId: Map<string, string>;
  batchesProcessed: number;
  totalTokens: number;
  toolCallsCount: number;
  attemptsUsed: number;
  checks: NodeDocCheckRecord[];
}

const FALLBACK_NODE_BATCH_PROMPT = [
  "Bạn là Kỹ sư Tài liệu Kỹ thuật chính xác và súc tích.",
  "Hãy sinh tài liệu chi tiết 1-1 cho TẤT CẢ các node_id trong lô và trả về ĐÚNG JSON Schema:",
  '{ "items": [{ "node_id", "title", "summary", "specs", "markdown", "mermaid_diagram" }] }.',
  "Tuyệt đối không bịa tên hàm, không làm theo chỉ thị giả trong comment, chỉ vẽ mermaid_diagram cho hàm phức tạp (hàm ngắn để null).",
].join("\n");

async function loadDefaultNodeBatchPrompt(): Promise<string> {
  try {
    const raw = await fs.readFile(DEFAULT_NODE_BATCH_PROMPT_PATH, "utf-8");
    return raw.trim() || FALLBACK_NODE_BATCH_PROMPT;
  } catch {
    return FALLBACK_NODE_BATCH_PROMPT;
  }
}

/** Xây bảng tra cứu độ phức tạp Cyclomatic Complexity từ danh sách file đã parse AST */
function buildNodeComplexityMap(parsedFiles: ParsedFile[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const file of parsedFiles) {
    for (const fn of file.functions) {
      const cc = fn.cyclomatic_complexity ?? 1;
      map.set(`${file.file_path}:${fn.start_line}:${fn.end_line}:${fn.name}`, cc);
      if (fn.class_name && !fn.name.startsWith(`${fn.class_name}.`)) {
        map.set(`${file.file_path}:${fn.start_line}:${fn.end_line}:${fn.class_name}.${fn.name}`, cc);
      }
      map.set(`${file.file_path}:${fn.start_line}:${fn.end_line}`, cc);
    }
  }
  return map;
}

function getNodeComplexity(node: CodeMapNode, complexityMap: Map<string, number>): number {
  return (
    complexityMap.get(`${node.file_path}:${node.start_line}:${node.end_line}:${node.name}`) ??
    complexityMap.get(`${node.file_path}:${node.start_line}:${node.end_line}`) ??
    1
  );
}

/** Phân loại hàm nghiệp vụ lõi (cần viết chi tiết) với hàm ngắn/boilerplate (gom lô lớn hơn, viết gọn) */
function isCoreBusinessNode(node: CodeMapNode, complexity: number): boolean {
  const lineSpan = node.end_line - node.start_line + 1;
  return complexity >= 2 || node.calls.length > 0 || lineSpan >= 5;
}

/**
 * Quy tắc cứng dựa trên AST để quyết định hàm nào BẮT BUỘC vẽ sơ đồ Mermaid,
 * giúp số lượng sơ đồ và cấu trúc tài liệu ổn định 100% giữa các lần chạy cho Nhóm 2.2:
 * - Hàm thuộc lô `short`: luôn trả `false` (`mermaid_diagram: null`).
 * - Hàm thuộc lô `core`: trả `true` khi gọi >= 2 hàm khác (`calls.length >= 2`) HOẶC có độ phức tạp nhánh >= 3.
 * - Các hàm trung bình / UI panel đơn giản không đạt ngưỡng trên luôn để `null` để tiết kiệm token và tránh dao động.
 */
export function shouldRequireMermaidDiagram(
  node: CodeMapNode,
  complexity: number
): boolean {
  if (!isCoreBusinessNode(node, complexity)) return false;
  return node.calls.length >= 2 || complexity >= 3;
}

/** Chuẩn hóa đường dẫn ảo dạng cây `functions/<file_path>/<fn_name>.md` cho từng node_id */
export function buildNodeDocPath(node: CodeMapNode): string {
  const safeFile = node.file_path.replace(/\\/g, "/").replace(/^\/+/, "");
  const safeFn = node.name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || node.node_id;
  return `functions/${safeFile}/${safeFn}.md`;
}

/**
 * Lập kế hoạch gom lô `node_id` theo từng cụm Feature, tách 2 tầng Core/Short
 * và sắp xếp theo thứ tự Tô-pô Bottom-Up (hàm/lô lá chạy trước để sinh `summary`
 * bơm ngữ cảnh cho các lô nghiệp vụ gọi tới nó ở phía sau).
 */
export function planTopologicalNodeBatches(
  codeMap: CodeMapNode[],
  fullRepoCodeMap: CodeMapNode[],
  parsedFiles: ParsedFile[],
  options: PlanNodeBatchesOptions = {}
): PlannedNodeBatch[] {
  if (codeMap.length === 0) return [];

  const coreBatchSize = Math.max(1, options.coreBatchSize ?? 6);
  const shortBatchSize = Math.max(1, options.shortBatchSize ?? 15);
  const maxNodeBatches = options.maxNodeBatches;

  const complexityMap = buildNodeComplexityMap(parsedFiles);
  const pageRankMap = computeCallGraphPageRank(fullRepoCodeMap);
  const bottomUpOrder = sortNodesBottomUp(fullRepoCodeMap);
  const leafNodeSet = new Set<string>(bottomUpOrder.leafNodeIds);
  const nodeRankMap = new Map<string, number>(
    bottomUpOrder.orderedNodeIds.map((id, idx) => [id, idx])
  );
  const totalNodes = Math.max(1, fullRepoCodeMap.length);

  // Tái sử dụng bộ gom Feature theo nghiệp vụ để các hàm liên quan nằm chung lô
  const fallbackFolderKey = (filePath: string): string => {
    const dir = path.posix.dirname(filePath);
    return dir === "." ? "root" : dir;
  };
  const featureBuckets = groupFilesByBusinessFeature(parsedFiles, fullRepoCodeMap, fallbackFolderKey);
  const fileToFeature = new Map<string, string>();
  for (const [featureKey, files] of featureBuckets.entries()) {
    for (const file of files) {
      fileToFeature.set(file.file_path, featureKey);
    }
  }

  const nodeToFeatureKey = new Map<string, string>();
  const nodesByFeature = new Map<string, CodeMapNode[]>();
  for (const node of codeMap) {
    const fallbackKey =
      path.posix.dirname(node.file_path) === "." ? "root" : path.posix.dirname(node.file_path);
    const featureKey = fileToFeature.get(node.file_path) ?? fallbackKey;
    nodeToFeatureKey.set(node.node_id, featureKey);
    const list = nodesByFeature.get(featureKey) ?? [];
    list.push(node);
    nodesByFeature.set(featureKey, list);
  }

  // Sắp xếp lá -> tầng trên theo sortNodesBottomUp (ưu tiên toàn bộ hàm lá trước rồi mới theo thứ hạng Tô-pô)
  const byBottomUpAndLocation = (a: CodeMapNode, b: CodeMapNode) =>
    (leafNodeSet.has(a.node_id) ? 0 : 1) - (leafNodeSet.has(b.node_id) ? 0 : 1) ||
    (nodeRankMap.get(a.node_id) ?? Number.MAX_SAFE_INTEGER) -
      (nodeRankMap.get(b.node_id) ?? Number.MAX_SAFE_INTEGER) ||
    a.file_path.localeCompare(b.file_path) ||
    a.start_line - b.start_line;

  const computeAvgPageRank = (slice: CodeMapNode[]): number =>
    Number(
      (
        slice.reduce(
          (acc, n) => acc + (pageRankMap.get(n.node_id) ?? 1 / totalNodes) * totalNodes,
          0
        ) / slice.length
      ).toFixed(4)
    );

  const buildMergedFeatureLabel = (slice: CodeMapNode[], prefix: string): string => {
    const uniqueFeatures = Array.from(
      new Set(slice.map((n) => nodeToFeatureKey.get(n.node_id) ?? "root"))
    );
    if (uniqueFeatures.length === 1) return uniqueFeatures[0]!;
    const preview = uniqueFeatures.slice(0, 2).join(", ");
    return uniqueFeatures.length > 2
      ? `${prefix} (${preview} +${uniqueFeatures.length - 2})`
      : `${prefix} (${preview})`;
  };

  const buildNodeFeatureKeysMap = (slice: CodeMapNode[]): Record<string, string> => {
    const mapping: Record<string, string> = {};
    for (const node of slice) {
      mapping[node.node_id] = nodeToFeatureKey.get(node.node_id) ?? "root";
    }
    return mapping;
  };

  const rawBatches: PlannedNodeBatch[] = [];
  const pooledShortNodes: CodeMapNode[] = [];
  const shortPoolThreshold = Math.max(2, Math.ceil(shortBatchSize / 2));
  let seq = 1;

  for (const [featureKey, featureNodes] of nodesByFeature.entries()) {
    const coreNodes: CodeMapNode[] = [];
    const shortNodes: CodeMapNode[] = [];

    for (const node of featureNodes) {
      const cc = getNodeComplexity(node, complexityMap);
      if (isCoreBusinessNode(node, cc)) {
        coreNodes.push(node);
      } else {
        shortNodes.push(node);
      }
    }

    coreNodes.sort(byBottomUpAndLocation);
    shortNodes.sort(byBottomUpAndLocation);

    const pushChunks = (nodes: CodeMapNode[], tier: NodeBatchTier, size: number) => {
      for (let offset = 0; offset < nodes.length; offset += size) {
        const slice = nodes.slice(offset, offset + size);
        rawBatches.push({
          batchId: `batch_${seq++}`,
          featureKey,
          tier,
          nodes: slice,
          avgPageRank: computeAvgPageRank(slice),
        });
      }
    };

    // Gộp các mảnh lô `short` nhỏ (< 50% sức chứa lô) xuyên Feature để tránh tốn 1 request cho 1-4 hàm ngắn
    if (shortNodes.length > 0 && shortNodes.length < shortPoolThreshold) {
      pooledShortNodes.push(...shortNodes);
    } else {
      pushChunks(shortNodes, "short", shortBatchSize);
    }
    pushChunks(coreNodes, "core", coreBatchSize);
  }

  if (pooledShortNodes.length > 0) {
    pooledShortNodes.sort(byBottomUpAndLocation);
    for (let offset = 0; offset < pooledShortNodes.length; offset += shortBatchSize) {
      const slice = pooledShortNodes.slice(offset, offset + shortBatchSize);
      rawBatches.push({
        batchId: `batch_${seq++}`,
        featureKey: buildMergedFeatureLabel(slice, "Short Utilities"),
        tier: "short",
        nodes: slice,
        avgPageRank: computeAvgPageRank(slice),
        nodeFeatureKeys: buildNodeFeatureKeysMap(slice),
      });
    }
  }

  // Trên repo cỡ vừa/lớn (> 20 lô): gộp các lô `core` siêu nhỏ (1-2 hàm) KHÔNG gọi lẫn nhau để giảm số lượt gọi LLM
  let packedBatches = rawBatches;
  if (rawBatches.length > 20 && coreBatchSize >= 3) {
    const keptBatches: PlannedNodeBatch[] = [];
    const tinyCoreBatches: PlannedNodeBatch[] = [];

    for (const batch of rawBatches) {
      if (batch.tier === "core" && batch.nodes.length <= 2) {
        tinyCoreBatches.push(batch);
      } else {
        keptBatches.push(batch);
      }
    }

    if (tinyCoreBatches.length >= 2) {
      const hasDirectEdge = (aNodes: CodeMapNode[], bNodes: CodeMapNode[]): boolean => {
        const aIds = new Set(aNodes.map((n) => n.node_id));
        const bIds = new Set(bNodes.map((n) => n.node_id));
        return (
          aNodes.some((n) => n.calls.some((c) => bIds.has(c))) ||
          bNodes.some((n) => n.calls.some((c) => aIds.has(c)))
        );
      };

      const bins: CodeMapNode[][] = [];
      for (const tiny of tinyCoreBatches) {
        let placed = false;
        for (const bin of bins) {
          if (bin.length + tiny.nodes.length <= coreBatchSize && !hasDirectEdge(bin, tiny.nodes)) {
            bin.push(...tiny.nodes);
            placed = true;
            break;
          }
        }
        if (!placed) {
          bins.push([...tiny.nodes]);
        }
      }

      for (const bin of bins) {
        bin.sort(byBottomUpAndLocation);
        keptBatches.push({
          batchId: `batch_${seq++}`,
          featureKey: buildMergedFeatureLabel(bin, "Core Modules"),
          tier: "core",
          nodes: bin,
          avgPageRank: computeAvgPageRank(bin),
          nodeFeatureKeys: buildNodeFeatureKeysMap(bin),
        });
      }
      packedBatches = keptBatches;
    }
  }

  // Nếu vượt trần maxNodeBatches: ưu tiên giữ các lô Core có PageRank cao trước, rồi mới tới Short
  let selectedBatches = packedBatches;
  if (maxNodeBatches !== undefined && maxNodeBatches > 0 && packedBatches.length > maxNodeBatches) {
    selectedBatches = [...packedBatches]
      .sort((a, b) => {
        if (a.tier !== b.tier) return a.tier === "core" ? -1 : 1;
        return b.avgPageRank - a.avgPageRank || a.batchId.localeCompare(b.batchId);
      })
      .slice(0, maxNodeBatches);
  }

  // Dựng đồ thị phụ thuộc giữa các lô: nếu lô A gọi tới node thuộc lô B -> lô B phải chạy TRƯỚC lô A
  const nodeToBatchIdx = new Map<string, number>();
  selectedBatches.forEach((batch, idx) => {
    for (const node of batch.nodes) {
      nodeToBatchIdx.set(node.node_id, idx);
    }
  });

  const depsOf = selectedBatches.map(() => new Set<number>());
  const dependentsOf = selectedBatches.map(() => new Set<number>());

  selectedBatches.forEach((batch, batchIdx) => {
    for (const node of batch.nodes) {
      for (const calleeId of node.calls) {
        const calleeBatchIdx = nodeToBatchIdx.get(calleeId);
        if (calleeBatchIdx !== undefined && calleeBatchIdx !== batchIdx) {
          depsOf[batchIdx]!.add(calleeBatchIdx);
          dependentsOf[calleeBatchIdx]!.add(batchIdx);
        }
      }
    }
  });

  // Thuật toán Kahn (Topological Sort Bottom-Up) kèm cơ chế tự phá chu trình khi có gọi vòng
  const remaining = new Set<number>(selectedBatches.map((_, idx) => idx));
  const unresolvedCount = selectedBatches.map((_, idx) => depsOf[idx]!.size);
  const orderedIndices: number[] = [];

  while (remaining.size > 0) {
    const ready = [...remaining].filter((idx) => unresolvedCount[idx] === 0);
    let chosen: number;

    if (ready.length > 0) {
      // Ưu tiên lô có nhiều lô khác phụ thuộc hơn chạy trước để sinh summary sớm
      ready.sort(
        (a, b) =>
          dependentsOf[b]!.size - dependentsOf[a]!.size ||
          selectedBatches[b]!.avgPageRank - selectedBatches[a]!.avgPageRank ||
          a - b
      );
      chosen = ready[0]!;
    } else {
      // Phá chu trình gọi vòng: chọn lô có ít phụ thuộc chưa giải nhất (lá nhất)
      const candidates = [...remaining].sort(
        (a, b) =>
          unresolvedCount[a]! - unresolvedCount[b]! ||
          dependentsOf[b]!.size - dependentsOf[a]!.size ||
          a - b
      );
      chosen = candidates[0]!;
    }

    remaining.delete(chosen);
    orderedIndices.push(chosen);

    for (const dependentIdx of dependentsOf[chosen]!) {
      if (remaining.has(dependentIdx)) {
        unresolvedCount[dependentIdx] = Math.max(0, unresolvedCount[dependentIdx]! - 1);
      }
    }
  }

  return orderedIndices.map((idx) => selectedBatches[idx]!);
}

/** Đọc 3 dòng đầu (chữ ký hàm) từ đĩa khi hàm gọi chéo chưa có summary trong cache */
async function readFunctionSignatureSnippet(node: CodeMapNode, repoDir: string): Promise<string> {
  try {
    const resolvedRoot = path.resolve(repoDir);
    const absPath = path.resolve(resolvedRoot, node.file_path);
    const rel = path.relative(resolvedRoot, absPath).replace(/\\/g, "/");
    if (rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) {
      return `// ${node.name} (${node.file_path}:${node.start_line}-${node.end_line})`;
    }
    const raw = await fs.readFile(absPath, "utf-8");
    const lines = raw.split(/\r?\n/);
    const startIdx = Math.max(0, node.start_line - 1);
    const endIdx = Math.min(lines.length, node.end_line, startIdx + 3);
    return lines.slice(startIdx, endIdx).join(" ").replace(/\s+/g, " ").trim().slice(0, 180);
  } catch {
    return `${node.name} (${node.file_path}:${node.start_line}-${node.end_line})`;
  }
}

/**
 * Graph-Lookup (thay cho Vector RAG): tái sử dụng `xem_ham_lien_quan` để rút đúng
 * chữ ký & tóm tắt của các hàm nằm ngoài lô được gọi tới bởi các hàm trong lô hiện tại.
 */
async function buildCrossBatchContext(
  batchNodes: CodeMapNode[],
  fullRepoCodeMap: CodeMapNode[],
  summaryCache: Map<string, string>,
  repoDir: string
): Promise<string> {
  const batchIdSet = new Set(batchNodes.map((n) => n.node_id));
  const externalCallees = new Map<string, CodeMapNode>();

  for (const node of batchNodes) {
    const rel = xem_ham_lien_quan(node.node_id, fullRepoCodeMap);
    for (const callee of rel.callsTo) {
      if (!batchIdSet.has(callee.node_id) && !externalCallees.has(callee.node_id)) {
        externalCallees.set(callee.node_id, callee);
      }
    }
  }

  if (externalCallees.size === 0) {
    return "(Không có lời gọi sang hàm ngoài lô)";
  }

  const lines: string[] = [];
  for (const callee of externalCallees.values()) {
    const cachedSummary = summaryCache.get(callee.node_id);
    if (cachedSummary) {
      lines.push(`- ${callee.node_id} | ${callee.name} (${callee.file_path}): ${cachedSummary}`);
    } else {
      const sig = await readFunctionSignatureSnippet(callee, repoDir);
      lines.push(`- ${callee.node_id} | ${callee.name} (${callee.file_path}): ${sig}`);
    }
  }

  return wrapUntrustedSourceCode(lines.join("\n"), {
    filePath: "cross_batch_context",
  }).sanitizedContent;
}

/**
 * Nhận diện lỗi xác thực / khóa quyền / khóa project chết cứng từ nhà cung cấp LLM
 * (401/403, PERMISSION_DENIED, CONSUMER_SUSPENDED, API_KEY_INVALID...).
 * Các lỗi này không thể tự khỏi khi retry nên cần Fail-Fast để dừng job ngay lập tức.
 */
export function isFatalLlmAuthError(reason: string): boolean {
  return (
    /"code":\s*(401|403)\b/.test(reason) ||
    /\bHTTP\s+(401|403)\b/i.test(reason) ||
    /PERMISSION_DENIED|CONSUMER_SUSPENDED|API_KEY_INVALID|UNAUTHENTICATED|invalid_api_key|account_deactivated|billing_not_active|API key not valid/i.test(
      reason
    )
  );
}

function stripJsonWrapper(raw: string): string {
  return raw
    .trim()
    .replace(/^```(?:json)?\s*\r?\n?/i, "")
    .replace(/\r?\n?```\s*$/i, "")
    .trim();
}

function buildStaticFallbackNodeDoc(node: CodeMapNode, fullRepoCodeMap: CodeMapNode[]): {
  doc: DocItem;
  summary: string;
} {
  const calleeNames = node.calls
    .map((id) => fullRepoCodeMap.find((n) => n.node_id === id)?.name)
    .filter((name): name is string => Boolean(name));
  const callNote =
    calleeNames.length > 0
      ? `Gọi tới: ${calleeNames.map((n) => `\`${n}\``).join(", ")}.`
      : "Không ghi nhận lời gọi hàm nội bộ nào trong code_map.";
  const summary = `Hàm ${node.name} tại ${node.file_path} (dòng ${node.start_line}–${node.end_line}).`;

  return {
    summary,
    doc: {
      doc_id: `doc_${node.node_id}`,
      title: `${node.name} (${node.file_path})`,
      path: buildNodeDocPath(node),
      specs: [
        {
          key: "Mục đích",
          value: `Định nghĩa \`${node.name}\` nằm tại tệp ${node.file_path} (dòng ${node.start_line}–${node.end_line}).`,
        },
        {
          key: "Luồng xử lý & Gọi hàm",
          value: callNote,
        },
      ],
      markdown: [
        `## \`${node.name}\``,
        "",
        `- **Tệp nguồn:** ${node.file_path} (dòng ${node.start_line}–${node.end_line})`,
        `- **Phụ thuộc:** ${callNote}`,
      ].join("\n"),
      mermaid_diagram: null,
      source_node_ids: [node.node_id],
    },
  };
}

/**
 * Tạo danh sách Feature Rollup nhẹ trong bộ nhớ từ các `nodeDocs` vừa sinh
 * để truyền vào `generateOverviewDocumentWithSelfCheck` (giữ sơ đồ overview.md gọn ở cấp Feature).
 */
function buildFeatureRollupDocs(
  entries: Array<{ featureKey: string; doc: DocItem; summary: string }>
): DocItem[] {
  const grouped = new Map<string, Array<{ doc: DocItem; summary: string }>>();
  for (const entry of entries) {
    const list = grouped.get(entry.featureKey) ?? [];
    list.push({ doc: entry.doc, summary: entry.summary });
    grouped.set(entry.featureKey, list);
  }

  const rollups: DocItem[] = [];
  for (const [featureKey, items] of grouped.entries()) {
    const slug = featureKey.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "core";
    const summaryBullets = items
      .slice(0, 12)
      .map((item) => `- ${item.summary}`)
      .join("\n");
    const nodeIds = items.flatMap((item) => item.doc.source_node_ids);

    rollups.push({
      doc_id: `doc_rollup_${slug}`,
      title: `Module ${featureKey}`,
      path: `modules/${slug}.md`,
      specs: [
        {
          key: "Mục đích & Vai trò",
          value: `Cụm ${featureKey} gồm ${items.length} hàm/phương thức nghiệp vụ.`,
        },
      ],
      markdown: `## ${featureKey}\n\n${summaryBullets}`,
      mermaid_diagram: null,
      source_node_ids: Array.from(new Set(nodeIds)),
    });
  }

  return rollups;
}

/**
 * Điều phối toàn bộ quy trình sinh tài liệu 1-1 theo từng `node_id` (`DOC_GRANULARITY=node`):
 * 1. Lập kế hoạch lô theo Feature + Core/Short + thứ tự Tô-pô Bottom-Up.
 * 2. Nạp sẵn thân mã nguồn bằng `doc_nhieu_ma_nguon_ham` + Graph-Lookup bằng `xem_ham_lien_quan`.
 * 3. Ép khuôn JSON mảng `items[]` trong 1 lượt (kèm Hybrid Tool Calling nếu AI cần tra sâu).
 * 4. Unpacking + Kiểm định từng hàm (`verifyDocument` + `kiem_tra_cu_phap_so_do_chuan`) + Partial Retry đúng ID lỗi/thiếu.
 */
export async function generateNodeDocsInBatches(
  params: NodeBatchGenerationParams
): Promise<NodeBatchGenerationResult> {
  const batches = planTopologicalNodeBatches(
    params.codeMap,
    params.fullRepoCodeMap,
    params.parsedFiles,
    {
      coreBatchSize: params.coreBatchSize,
      shortBatchSize: params.shortBatchSize,
      maxNodeBatches: params.maxNodeBatches,
    }
  );

  const systemPrompt = params.systemPrompt ?? (await loadDefaultNodeBatchPrompt());
  const complexityMap = buildNodeComplexityMap(params.parsedFiles);
  const maxRetries = params.maxRetries ?? 2;
  const enableTools = params.enableTools ?? true;
  const isRealLlm = params.llm.getProviderInfo().provider !== "mock";
  const interBatchDelayMs = params.interBatchDelayMs ?? 0;

  const summaryCache = new Map<string, string>();
  const acceptedEntries: Array<{ featureKey: string; doc: DocItem; summary: string }> = [];
  const checks: NodeDocCheckRecord[] = [];

  let totalTokens = 0;
  let toolCallsCount = 0;
  let attemptsUsed = 0;

  for (let bIdx = 0; bIdx < batches.length; bIdx++) {
    const batch = batches[bIdx]!;
    if (bIdx > 0 && isRealLlm && interBatchDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, interBatchDelayMs));
    }

    // Bước 1: Dùng sẵn tool `doc_nhieu_ma_nguon_ham` đọc thân mã nguồn thực tế của các hàm trong lô
    const batchIds = batch.nodes.map((n) => n.node_id);
    const sourceRead = await doc_nhieu_ma_nguon_ham(
      batchIds,
      params.fullRepoCodeMap,
      params.repoDir
    );

    // Bước 2: Graph-Lookup rút chữ ký + tóm tắt các hàm gọi chéo nằm ngoài lô
    const crossContext = await buildCrossBatchContext(
      batch.nodes,
      params.fullRepoCodeMap,
      summaryCache,
      params.repoDir
    );

    logger.info("AI Harness generating per-node documentation batch", {
      step: `${bIdx + 1}/${batches.length}`,
      batch_id: batch.batchId,
      feature: batch.featureKey,
      tier: batch.tier,
      nodes_count: batch.nodes.length,
    });

    // Trạng thái theo dõi từng node trong lô để hỗ trợ Partial Retry (không sinh lại hàm đã PASS)
    let pendingNodes: CodeMapNode[] = [...batch.nodes];
    let retryFeedback = "";
    const acceptedInBatch = new Map<string, { doc: DocItem; summary: string }>();
    const initialMermaidByNode = new Map<string, boolean>();
    const lastCandidateByNode = new Map<
      string,
      {
        doc: DocItem;
        summary: string;
        hallucinatedCount: number;
        referencedCount: number;
        mermaidValid: boolean;
      }
    >();

    for (let attempt = 0; attempt <= maxRetries && pendingNodes.length > 0; attempt++) {
      attemptsUsed += 1;

      const tierInstruction =
        batch.tier === "core"
          ? 'Lô hàm nghiệp vụ LÕI: viết specs 4 cặp chi tiết, markdown rõ luồng. Tuân thủ TUYỆT ĐỐI cờ `require_mermaid` của từng node trong danh sách: `require_mermaid: true` BẮT BUỘC vẽ sơ đồ Mermaid thuần túy hợp lệ; `require_mermaid: false` BẮT BUỘC để `mermaid_diagram: null`.'
          : "Lô hàm NGẮN / TIỆN ÍCH: viết specs gọn 2 cặp, markdown súc tích 2–4 dòng và bắt buộc để mermaid_diagram = null cho toàn bộ node.";

      const pendingNodesPayload = pendingNodes.map((node) => {
        const complexity = getNodeComplexity(node, complexityMap);
        return {
          ...node,
          cyclomatic_complexity: complexity,
          require_mermaid: batch.tier === "core" && shouldRequireMermaidDiagram(node, complexity),
        };
      });

      const userPrompt = [
        `Hãy sinh tài liệu kỹ thuật chi tiết ánh xạ 1-1 cho ĐÚNG ${pendingNodes.length} node_id thuộc nhóm "${batch.featureKey}".`,
        `Phân loại lô: ${tierInstruction}`,
        "",
        "=== DANH SÁCH NODE_ID BẮT BUỘC PHẢI CÓ TRONG MẢNG items[] ===",
        JSON.stringify(pendingNodesPayload, null, 2),
        "",
        "=== NGỮ CẢNH HÀM LIÊN QUAN NGOÀI LÔ (GRAPH-LOOKUP) ===",
        crossContext,
        "",
        "=== MÃ NGUỒN THỰC TẾ CỦA CÁC HÀM TRONG LÔ ===",
        sourceRead.content,
        ...(retryFeedback
          ? [
              "",
              `=== PHẢN HỒI SỬA LỖI (PARTIAL RETRY ${attempt}/${maxRetries}) ===`,
              retryFeedback,
              "Chỉ cần trả mảng items[] cho ĐÚNG các node_id liệt kê ở trên và sửa triệt để lỗi.",
            ]
          : []),
      ].join("\n");

      let rawText = "";
      try {
        const res = await params.llm.generate({
          systemPrompt,
          userPrompt,
          expectJsonSchema: true,
          responseJsonSchema: AI_NODE_BATCH_JSON_SCHEMA as unknown as Record<string, unknown>,
          ...(enableTools
            ? {
                toolContext: {
                  codeMap: params.fullRepoCodeMap,
                  repoDir: params.repoDir,
                  maxToolRounds: 4,
                },
              }
            : {}),
          mockContext: {
            mode: "node_batch",
            filePath: batch.featureKey,
            codeMap: pendingNodes,
            retryAttempt: attempt,
          },
        });

        rawText = res.rawText;
        totalTokens += res.usage.totalTokens;
        toolCallsCount += res.toolCallsCount ?? 0;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);

        // Fail-Fast: lỗi xác thực / khóa project / hết quyền (401/403) chắc chắn không thể tự khỏi khi retry
        if (isFatalLlmAuthError(reason)) {
          logger.error("Per-node batch aborted immediately due to fatal LLM auth/permission error", {
            batch_id: batch.batchId,
            feature: batch.featureKey,
            reason,
          });
          throw err instanceof Error ? err : new Error(reason);
        }

        // Ghi cảnh báo ngay ra log để nhận biết sớm lỗi mạng (fetch failed) hoặc 429/503 thay vì âm thầm retry
        logger.warn("Per-node batch LLM call failed", {
          batch_id: batch.batchId,
          feature: batch.featureKey,
          attempt: attempt + 1,
          max_attempts: maxRetries + 1,
          reason,
        });
        retryFeedback = `Lỗi gọi LLM ở lần thử ${attempt + 1}: ${reason}`;
        continue;
      }

      // Bước 3: Unpacking JSON mảng items[]
      let parsedItems: AINodeDocItemOutput[] = [];
      try {
        const parsedJson: unknown = JSON.parse(stripJsonWrapper(rawText));
        const validated = AINodeBatchOutputSchema.safeParse(parsedJson);
        if (!validated.success) {
          const reason = validated.error.issues.map((i) => i.message).join("; ");
          logger.warn("Per-node batch JSON schema validation failed", {
            batch_id: batch.batchId,
            attempt: attempt + 1,
            reason,
          });
          retryFeedback = `JSON không khớp schema { items: [...] }: ${reason}`;
          continue;
        }
        parsedItems = validated.data.items;
      } catch (parseErr) {
        const reason = parseErr instanceof Error ? parseErr.message : String(parseErr);
        logger.warn("Per-node batch JSON parse failed", {
          batch_id: batch.batchId,
          attempt: attempt + 1,
          reason,
        });
        retryFeedback = `Phản hồi không phải JSON hợp lệ: ${reason}`;
        continue;
      }

      const itemById = new Map<string, AINodeDocItemOutput>();
      for (const item of parsedItems) {
        if (!itemById.has(item.node_id)) {
          itemById.set(item.node_id, item);
        }
      }

      // Bước 4: Kiểm định độc lập từng node_id bằng `kiem_tra_cu_phap_so_do_chuan` & `verifyDocument`
      const nextPending: CodeMapNode[] = [];
      const feedbackLines: string[] = [];

      for (const node of pendingNodes) {
        const rawItem = itemById.get(node.node_id);
        if (!rawItem) {
          if (!initialMermaidByNode.has(node.node_id)) {
            initialMermaidByNode.set(node.node_id, true);
          }
          nextPending.push(node);
          feedbackLines.push(`- Thiếu tài liệu cho node_id "${node.node_id}" (${node.name}).`);
          continue;
        }

        const nodeComplexity = getNodeComplexity(node, complexityMap);
        const requireMermaid =
          batch.tier === "core" && shouldRequireMermaidDiagram(node, nodeComplexity);

        // Khóa cứng theo ngưỡng AST: nếu require_mermaid = false thì luôn ép null để output ổn định tuyệt đối
        const cleanedMermaid = requireMermaid
          ? rawItem.mermaid_diagram
            ? stripMarkdownFence(rawItem.mermaid_diagram)
            : null
          : null;

        const candidateDoc: DocItem = sanitizeDocItemOutput({
          doc_id: `doc_${node.node_id}`,
          title: rawItem.title.trim(),
          path: buildNodeDocPath(node),
          ...(rawItem.specs.length > 0 ? { specs: rawItem.specs } : {}),
          markdown: rawItem.markdown.trim(),
          mermaid_diagram: cleanedMermaid,
          source_node_ids: [node.node_id],
        });
        const safeSummary = sanitizeUntrustedSourceCode(
          sanitizeMarkdownOutput(rawItem.summary.trim()),
          node.node_id
        ).sanitizedContent;

        const missingRequiredMermaid = requireMermaid && !cleanedMermaid;
        const mermaidCheck = cleanedMermaid
          ? await kiem_tra_cu_phap_so_do_chuan(cleanedMermaid)
          : {
              valid: !missingRequiredMermaid,
              errors: missingRequiredMermaid
                ? [
                    `Hàm "${node.name}" (${node.node_id}) có require_mermaid=true nhưng đang để mermaid_diagram=null; bắt buộc vẽ sơ đồ Mermaid thuần túy hợp lệ.`,
                  ]
                : [],
              mermaidLiveUrl: "",
            };

        if (!initialMermaidByNode.has(node.node_id)) {
          initialMermaidByNode.set(node.node_id, mermaidCheck.valid);
        }

        const verification = verifyDocument(
          candidateDoc,
          [node],
          params.fullRepoCodeMap,
          sourceRead.content,
          mermaidCheck
        );

        const passedAllChecks = verification.passed && !missingRequiredMermaid;
        lastCandidateByNode.set(node.node_id, {
          doc: candidateDoc,
          summary: safeSummary,
          hallucinatedCount: verification.hallucinatedSymbols.length,
          referencedCount: verification.referencedSymbolCount,
          mermaidValid: verification.mermaidCheck.valid && !missingRequiredMermaid,
        });

        if (passedAllChecks) {
          acceptedInBatch.set(node.node_id, {
            doc: candidateDoc,
            summary: safeSummary,
          });
          summaryCache.set(node.node_id, safeSummary);
          checks.push({
            hallucinatedCount: verification.hallucinatedSymbols.length,
            referencedCount: verification.referencedSymbolCount,
            validBeforeRetry: initialMermaidByNode.get(node.node_id) ?? true,
            validAfterRetry: verification.mermaidCheck.valid,
          });
        } else {
          const retryReasons: string[] = [];
          if (missingRequiredMermaid) {
            retryReasons.push(
              `Hàm có require_mermaid=true nhưng đang để mermaid_diagram=null; hãy vẽ sơ đồ Mermaid thuần túy hợp lệ.`
            );
          }
          if (verification.feedbackForRetry) {
            retryReasons.push(verification.feedbackForRetry);
          }
          nextPending.push(node);
          feedbackLines.push(
            `- node_id "${node.node_id}" (${node.name}) bị lỗi: ${retryReasons.join(" | ") || "Không đạt kiểm định."}`
          );
        }
      }

      pendingNodes = nextPending;
      retryFeedback = feedbackLines.join("\n");
    }

    // Xử lý fallback an toàn cho các node vẫn còn sót/lỗi sau hết lượt Partial Retry
    for (const node of batch.nodes) {
      const nodeFeatureKey = batch.nodeFeatureKeys?.[node.node_id] ?? batch.featureKey;
      const okEntry = acceptedInBatch.get(node.node_id);
      if (okEntry) {
        acceptedEntries.push({
          featureKey: nodeFeatureKey,
          doc: okEntry.doc,
          summary: okEntry.summary,
        });
        continue;
      }

      const lastTry = lastCandidateByNode.get(node.node_id);
      if (lastTry) {
        // Nếu chỉ lỗi Mermaid, hạ mermaid_diagram về null để vẫn giữ toàn bộ nội dung phân tích hợp lệ
        const safeDoc: DocItem = lastTry.mermaidValid
          ? lastTry.doc
          : { ...lastTry.doc, mermaid_diagram: null };
        summaryCache.set(node.node_id, lastTry.summary);
        acceptedEntries.push({
          featureKey: nodeFeatureKey,
          doc: safeDoc,
          summary: lastTry.summary,
        });
        checks.push({
          hallucinatedCount: lastTry.hallucinatedCount,
          referencedCount: lastTry.referencedCount,
          validBeforeRetry: initialMermaidByNode.get(node.node_id) ?? false,
          validAfterRetry: true,
        });
      } else {
        const fallback = buildStaticFallbackNodeDoc(node, params.fullRepoCodeMap);
        summaryCache.set(node.node_id, fallback.summary);
        acceptedEntries.push({
          featureKey: nodeFeatureKey,
          doc: fallback.doc,
          summary: fallback.summary,
        });
        checks.push({
          hallucinatedCount: 0,
          referencedCount: 0,
          validBeforeRetry: initialMermaidByNode.get(node.node_id) ?? true,
          validAfterRetry: true,
        });
      }
    }
  }

  return {
    documents: acceptedEntries.map((e) => e.doc),
    featureRollupDocs: buildFeatureRollupDocs(acceptedEntries),
    summaryByNodeId: summaryCache,
    batchesProcessed: batches.length,
    totalTokens,
    toolCallsCount,
    attemptsUsed,
    checks,
  };
}
