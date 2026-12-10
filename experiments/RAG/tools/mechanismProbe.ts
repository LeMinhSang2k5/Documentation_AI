/**
 * Offline MECHANISM probe for DOC_GRANULARITY=node (src/ai_harness/nodeBatchGenerator.ts).
 *
 * It runs the real production functions against a scripted fake LLM that records every prompt and
 * injects faults. It says nothing about model quality: document text, summary length and completion
 * length are synthetic inputs (swept below), and sizes are characters, not tokens.
 *
 *   npx tsx experiments/RAG/tools/mechanismProbe.ts --repo-dir <clone> --out <result.json>
 *
 * The target repository is only read and parsed, never installed or executed.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  buildNodeDocPath,
  doc_ma_nguon_ham,
  doc_nhieu_ma_nguon_ham,
  generateDocumentWithSelfCheck,
  generateNodeDocsInBatches,
  LLMClient,
  MetricsTracker,
  planTopologicalNodeBatches,
  verifyDocument,
  type LLMGenerateRequest,
  type LLMGenerateResponse,
  type NodeBatchGenerationResult,
  type PlannedNodeBatch,
} from "../../../src/ai_harness/index.js";
import { analyzeRepositoryToCodeMap, type RepositoryCodeMapResult } from "../../../src/parser/index.js";
import type { CodeMapNode, DocItem } from "../../../src/types/index.js";

// Production defaults: batch sizes are the planner's own defaults (left undefined);
// jobQueue.ts passes maxNodeBatches=40 and maxRetries=2.
const MAX_NODE_BATCHES = 40;
const MAX_RETRIES = 2;

const FAKE_SYMBOL = "FakeService.doThing";
const BROKEN_MERMAID = "flowchart TD\n  A[Broken (unquoted)] -> B";
const NO_EXTERNAL_CALLEES = "(Không có lời gọi sang hàm ngoài lô)";

// ---------------------------------------------------------------- scripted fake LLM

type Fault = "missing" | "hallucination" | "broken_mermaid" | "empty_summary" | "hallucinated_summary";
type FaultScript = (node: CodeMapNode, attempt: number) => Fault | undefined;

interface TextProfile {
  /** Exact length of every `summary`. */
  summaryChars: number;
  /** Minimum serialized length of one item (same for core and short tier). */
  itemChars: number;
}
const DEFAULT_PROFILE: TextProfile = { summaryChars: 160, itemChars: 900 };

interface NodeDocItem {
  node_id: string;
  title: string;
  summary: string;
  specs: Array<{ key: string; value: string }>;
  markdown: string;
  mermaid_diagram: string | null;
}

function fitTo(text: string, length: number): string {
  const filler = " Trả kết quả cho nơi gọi và giữ nguyên dữ liệu đầu vào.";
  let out = text;
  while (out.length < length) out += filler;
  return out.slice(0, length);
}

function scriptedSummary(node: CodeMapNode, profile: TextProfile): string {
  return fitTo(`Tóm tắt ${node.name} (${node.node_id}).`, profile.summaryChars).trim();
}

/** Từ 8b15cb6 prompt gắn cờ `require_mermaid` cho từng node; code cũ không có cờ -> dùng quy tắc calls >= 2. */
function wantsDiagram(node: CodeMapNode): boolean {
  const flag = (node as CodeMapNode & { require_mermaid?: boolean }).require_mermaid;
  return typeof flag === "boolean" ? flag : node.calls.length >= 2;
}

function scriptedItem(node: CodeMapNode, profile: TextProfile, fault?: Fault): NodeDocItem {
  const item: NodeDocItem = {
    node_id: node.node_id,
    title: node.name,
    summary: scriptedSummary(node, profile),
    specs: [
      { key: "Mục đích", value: `Mô tả vai trò của ${node.name}.` },
      { key: "Tham số & Giá trị trả về", value: "Theo chữ ký trong mã nguồn." },
    ],
    markdown: `## ${node.name}\n\nMô tả luồng xử lý.`,
    mermaid_diagram: wantsDiagram(node) ? 'flowchart TD\n  A["start"] --> B["done"]' : null,
  };
  const shortfall = profile.itemChars - JSON.stringify(item).length;
  if (shortfall > 0) item.markdown = fitTo(item.markdown, item.markdown.length + shortfall);
  if (fault === "hallucination") item.markdown += ` Gọi \`${FAKE_SYMBOL}()\`.`;
  if (fault === "broken_mermaid") item.mermaid_diagram = BROKEN_MERMAID;
  if (fault === "empty_summary") item.summary = "";
  if (fault === "hallucinated_summary") item.summary = `Ủy quyền cho \`${FAKE_SYMBOL}()\`.`;
  return item;
}

const serializeItems = (items: NodeDocItem[]): string => JSON.stringify({ items });

interface RecordedCall {
  attempt: number;
  systemPrompt: string;
  userPrompt: string;
  completion: string;
  requested: CodeMapNode[];
}

function fakeResponse(rawText: string, promptChars: number): LLMGenerateResponse {
  // `usage` carries characters, so production totals stay comparable with the recorded sizes.
  const usage = {
    promptTokens: promptChars,
    completionTokens: rawText.length,
    totalTokens: promptChars + rawText.length,
  };
  return { rawText, usage, latencyMs: 0, provider: "mock", model: "scripted", toolCallsCount: 0, toolCallsLog: [] };
}

class ScriptedNodeLLM extends LLMClient {
  readonly calls: RecordedCall[] = [];

  constructor(
    private readonly profile: TextProfile,
    private readonly faults: FaultScript,
    private readonly rawOverride?: string
  ) {
    super({ provider: "mock" });
  }

  override async generate(req: LLMGenerateRequest): Promise<LLMGenerateResponse> {
    const attempt = req.mockContext?.retryAttempt ?? 0;
    // Nodes are taken from the prompt text, i.e. from what a real model would be shown.
    const requested = parsePrompt(req.userPrompt).requested;
    const items = requested.flatMap((node) => {
      const fault = this.faults(node, attempt);
      return fault === "missing" ? [] : [scriptedItem(node, this.profile, fault)];
    });
    const completion = this.rawOverride ?? serializeItems(items);
    this.calls.push({ attempt, systemPrompt: req.systemPrompt, userPrompt: req.userPrompt, completion, requested });
    return fakeResponse(completion, req.systemPrompt.length + req.userPrompt.length);
  }
}

// ---------------------------------------------------------------- prompt parsing / rebuilding

const LIST_HEADER = "\n\n=== DANH SÁCH NODE_ID BẮT BUỘC PHẢI CÓ TRONG MẢNG items[] ===\n";
const CROSS_HEADER = "\n\n=== NGỮ CẢNH HÀM LIÊN QUAN NGOÀI LÔ (GRAPH-LOOKUP) ===\n";
const SOURCE_HEADER = "\n\n=== MÃ NGUỒN THỰC TẾ CỦA CÁC HÀM TRONG LÔ ===\n";
const RETRY_HEADER = "\n\n=== PHẢN HỒI SỬA LỖI (PARTIAL RETRY ";

interface PromptParts {
  intro: string;
  requested: CodeMapNode[];
  cross: string;
  source: string;
  /** Includes its own header; empty on the first attempt. */
  retry: string;
}

function splitOnce(text: string, separator: string): [string, string] {
  const at = text.indexOf(separator);
  if (at < 0) throw new Error(`Prompt layout changed, section not found: ${separator.trim()}`);
  return [text.slice(0, at), text.slice(at + separator.length)];
}

function parsePrompt(prompt: string): PromptParts {
  const [intro, afterIntro] = splitOnce(prompt, LIST_HEADER);
  const [list, afterList] = splitOnce(afterIntro, CROSS_HEADER);
  const [cross, tail] = splitOnce(afterList, SOURCE_HEADER);
  const retryAt = tail.indexOf(RETRY_HEADER);
  return {
    intro,
    requested: JSON.parse(list) as CodeMapNode[],
    cross,
    source: retryAt < 0 ? tail : tail.slice(0, retryAt),
    retry: retryAt < 0 ? "" : tail.slice(retryAt),
  };
}

function buildPrompt(parts: PromptParts): string {
  const intro = parts.intro.replace(/ĐÚNG \d+ node_id/, `ĐÚNG ${parts.requested.length} node_id`);
  return (
    intro + LIST_HEADER + JSON.stringify(parts.requested, null, 2) +
    CROSS_HEADER + parts.cross + SOURCE_HEADER + parts.source + parts.retry
  );
}

/** Từ code sau merge #22, ngữ cảnh liên lô được bọc trong <untrusted_source_code>…</untrusted_source_code>. */
const unwrapUntrusted = (cross: string): string =>
  cross
    .split("\n")
    .filter((l) => !/^<\/?untrusted_source_code[ >]/.test(l))
    .join("\n");
const crossLines = (cross: string): string[] => {
  const inner = unwrapUntrusted(cross);
  return inner === NO_EXTERNAL_CALLEES ? [] : inner.split("\n");
};
const crossLineId = (line: string): string => line.slice(2, line.indexOf(" | "));

// ---------------------------------------------------------------- shared run helpers

interface RunOptions {
  faults?: FaultScript;
  profile?: TextProfile;
  nodes?: CodeMapNode[];
  maxNodeBatches?: number;
  rawOverride?: string;
}

interface NodeRun {
  result: NodeBatchGenerationResult;
  calls: RecordedCall[];
}

/** The production logger writes one line per batch; mute it while many runs execute. */
async function quietly<T>(run: () => Promise<T>): Promise<T> {
  const { log, warn } = console;
  console.log = () => {};
  console.warn = () => {};
  try {
    return await run();
  } finally {
    console.log = log;
    console.warn = warn;
  }
}

async function runNodeMode(repo: RepositoryCodeMapResult, repoDir: string, opts: RunOptions = {}): Promise<NodeRun> {
  const llm = new ScriptedNodeLLM(opts.profile ?? DEFAULT_PROFILE, opts.faults ?? (() => undefined), opts.rawOverride);
  const result = await quietly(() =>
    generateNodeDocsInBatches({
      llm,
      codeMap: opts.nodes ?? repo.codeMap,
      fullRepoCodeMap: repo.fullCodeMap,
      parsedFiles: repo.parsedFiles,
      repoDir,
      maxNodeBatches: opts.maxNodeBatches ?? MAX_NODE_BATCHES,
      maxRetries: MAX_RETRIES,
      enableTools: true,
    })
  );
  return { result, calls: llm.calls };
}

/** Same wiring as jobQueue.ts: every check record goes straight into MetricsTracker. */
function metricsOf(result: NodeBatchGenerationResult) {
  const tracker = new MetricsTracker();
  for (const check of result.checks) tracker.recordDocumentCheck(check);
  const s = tracker.summarize();
  return {
    diagramsChecked: s.diagramsChecked,
    mermaidSuccessBeforePercent: s.mermaidSuccessBeforePercent,
    mermaidSuccessAfterPercent: s.mermaidSuccessAfterPercent,
    hallucinatedBeforeRetry: s.totalHallucinatedSymbolsBeforeRetry,
    hallucinatedAfterRetry: s.totalHallucinatedSymbols,
  };
}

const sum = (values: number[]): number => values.reduce((a, b) => a + b, 0);
const percent = (part: number, whole: number): number =>
  whole === 0 ? 0 : Number(((part / whole) * 100).toFixed(2));
const savedPercent = (actual: number, baseline: number): number => percent(baseline - actual, baseline);

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length === 0 ? 0 : s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Tarjan SCCs, returning only components with more than one member. */
function cyclicComponents(graph: Map<string, Set<string>>): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const found: string[][] = [];
  const visit = (v: string): void => {
    index.set(v, index.size);
    low.set(v, index.get(v)!);
    stack.push(v);
    onStack.add(v);
    for (const w of graph.get(v) ?? []) {
      if (!index.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v)!, index.get(w)!));
      }
    }
    if (low.get(v) !== index.get(v)) return;
    const component: string[] = [];
    let w: string;
    do {
      w = stack.pop()!;
      onStack.delete(w);
      component.push(w);
    } while (w !== v);
    if (component.length > 1) found.push(component);
  };
  for (const v of graph.keys()) if (!index.has(v)) visit(v);
  return found;
}

// ---------------------------------------------------------------- A. topological batching

interface Edge {
  caller: CodeMapNode;
  callee: CodeMapNode;
}

function callEdges(codeMap: CodeMapNode[]) {
  const byId = new Map(codeMap.map((n) => [n.node_id, n]));
  const edges: Edge[] = [];
  let selfEdges = 0;
  let unresolved = 0;
  for (const caller of codeMap) {
    for (const id of new Set(caller.calls)) {
      const callee = byId.get(id);
      if (!callee) unresolved++;
      else if (callee === caller) selfEdges++;
      else edges.push({ caller, callee });
    }
  }
  return { edges, selfEdges, unresolved };
}

function scoreOrder(batches: PlannedNodeBatch[], edges: Edge[]) {
  const position = new Map(batches.flatMap((b, i) => b.nodes.map((n) => [n.node_id, i] as const)));
  let intraBatch = 0;
  let satisfied = 0;
  const violated: Edge[] = [];
  const violatedLookups = new Set<string>();
  const lookups = new Set<string>();
  for (const edge of edges) {
    const callerAt = position.get(edge.caller.node_id)!;
    const calleeAt = position.get(edge.callee.node_id)!;
    if (callerAt === calleeAt) {
      intraBatch++;
      continue;
    }
    const lookup = `${callerAt}>${edge.callee.node_id}`;
    lookups.add(lookup);
    if (calleeAt < callerAt) {
      satisfied++;
    } else {
      violated.push(edge);
      violatedLookups.add(lookup);
    }
  }
  const crossBatch = satisfied + violated.length;
  return {
    edges: edges.length,
    intraBatch,
    crossBatch,
    satisfied,
    violated: violated.length,
    satisfiedPercent: percent(satisfied, crossBatch),
    // Production de-duplicates callees per batch, so prompts are scored per (batch, callee).
    batchCalleePairs: lookups.size,
    predictedSummaryPairs: lookups.size - violatedLookups.size,
    predictedSignaturePairs: violatedLookups.size,
    violatedEdges: violated.map((e) => `${e.caller.name} -> ${e.callee.name}`),
  };
}

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((item, i) => permutations(items.filter((_, j) => j !== i)).map((rest) => [item, ...rest]));
}

/** Fewest violated edges any batch order could reach: only edges inside a batch cycle can be forced to fail. */
function minimumViolations(cycles: string[][], edges: Edge[], batchOf: Map<string, string>): number | null {
  if (cycles.some((c) => c.length > 8)) return null;
  return sum(
    cycles.map((cycle) => {
      const inside = edges
        .map((e) => [batchOf.get(e.caller.node_id)!, batchOf.get(e.callee.node_id)!] as const)
        .filter(([from, to]) => from !== to && cycle.includes(from) && cycle.includes(to));
      return Math.min(
        ...permutations(cycle).map((order) => inside.filter(([from, to]) => order.indexOf(to) > order.indexOf(from)).length)
      );
    })
  );
}

function probeTopology(repo: RepositoryCodeMapResult, batches: PlannedNodeBatch[], clean: NodeRun) {
  const { edges, selfEdges, unresolved } = callEdges(repo.codeMap);
  const seq = (b: PlannedNodeBatch): number => Number(b.batchId.replace("batch_", ""));
  const topological = scoreOrder(batches, edges);
  const creationOrder = scoreOrder([...batches].sort((a, b) => seq(a) - seq(b)), edges);

  const batchOf = new Map(batches.flatMap((b) => b.nodes.map((n) => [n.node_id, b.batchId] as const)));
  const nodeGraph = new Map(repo.codeMap.map((n) => [n.node_id, new Set<string>()]));
  const batchGraph = new Map(batches.map((b) => [b.batchId, new Set<string>()]));
  for (const { caller, callee } of edges) {
    nodeGraph.get(caller.node_id)!.add(callee.node_id);
    const from = batchOf.get(caller.node_id)!;
    const to = batchOf.get(callee.node_id)!;
    if (from !== to) batchGraph.get(from)!.add(to);
  }

  const batchCycles = cyclicComponents(batchGraph);

  let summaries = 0;
  let signatures = 0;
  let excerpt: { parent: string; child: string; crossContextLine: string; section: string } | undefined;
  for (const call of clean.calls) {
    const parts = parsePrompt(call.userPrompt);
    for (const line of crossLines(parts.cross)) {
      const callee = repo.fullCodeMap.find((n) => n.node_id === crossLineId(line));
      if (!callee) throw new Error(`Unparseable graph-lookup line: ${line}`);
      if (!line.endsWith(`: ${scriptedSummary(callee, DEFAULT_PROFILE)}`)) {
        signatures++;
        continue;
      }
      summaries++;
      const parent = parts.requested.find((n) => n.calls.includes(callee.node_id));
      if (!excerpt && parent) {
        excerpt = {
          parent: `${parent.name} (${parent.node_id})`,
          child: `${callee.name} (${callee.node_id})`,
          crossContextLine: line,
          section: (CROSS_HEADER + parts.cross).trim(),
        };
      }
    }
  }

  return {
    selfEdgesExcluded: selfEdges,
    unresolvedCalleeIds: unresolved,
    topological,
    creationOrderControl: creationOrder,
    nodeLevelCycles: cyclicComponents(nodeGraph).map((c) => c.length),
    batchLevelCycles: batchCycles,
    minimumViolationsForTheseBatches: minimumViolations(batchCycles, edges, batchOf),
    recordedPrompts: { calleesAsCachedSummary: summaries, calleesAsSignatureSnippet: signatures },
    recordedMatchesPrediction:
      summaries === topological.predictedSummaryPairs && signatures === topological.predictedSignaturePairs,
    promptExcerpt: excerpt,
  };
}

// ---------------------------------------------------------------- B. graph-lookup context

async function probeGraphLookup(repo: RepositoryCodeMapResult, repoDir: string, batches: PlannedNodeBatch[]) {
  const batchOf = new Map(batches.flatMap((b) => b.nodes.map((n) => [n.node_id, b.batchId] as const)));
  const sweep = [];
  for (const summaryChars of [80, 160, 320]) {
    const { calls } = await runNodeMode(repo, repoDir, { profile: { ...DEFAULT_PROFILE, summaryChars } });
    const perBatch = [];
    let linesNotSmallerThanSource = 0;
    for (const call of calls) {
      const { cross, requested } = parsePrompt(call.userPrompt);
      const lines = crossLines(cross);
      let fullSourceChars = 0;
      for (const line of lines) {
        const source = await doc_ma_nguon_ham(crossLineId(line), repo.fullCodeMap, repoDir);
        if (!source.found) throw new Error(source.content);
        fullSourceChars += source.content.length;
        if (line.length >= source.content.length) linesNotSmallerThanSource++;
      }
      perBatch.push({
        batchId: batchOf.get(requested[0]!.node_id),
        nodes: requested.length,
        externalCallees: lines.length,
        contextChars: lines.length === 0 ? 0 : cross.length,
        fullSourceChars,
      });
    }
    const counts = perBatch.map((b) => b.externalCallees);
    const contextChars = sum(perBatch.map((b) => b.contextChars));
    const fullSourceChars = sum(perBatch.map((b) => b.fullSourceChars));
    sweep.push({
      summaryChars,
      batches: perBatch.length,
      batchesWithExternalCallees: counts.filter((c) => c > 0).length,
      externalCalleesTotal: sum(counts),
      externalCalleesPerBatch: {
        mean: Number((sum(counts) / counts.length).toFixed(2)),
        median: median(counts),
        max: Math.max(...counts),
      },
      contextChars,
      fullSourceChars,
      contextAsPercentOfSource: percent(contextChars, fullSourceChars),
      linesNotSmallerThanSource,
      batchesWhereContextIsNotSmaller: perBatch.filter((b) => b.externalCallees > 0 && b.contextChars >= b.fullSourceChars).length,
      ...(summaryChars === DEFAULT_PROFILE.summaryChars ? { perBatch } : {}),
    });
  }
  return {
    note: "Tool-call reduction is NOT measured: the fake LLM never calls tools. That needs a real model.",
    sweep,
  };
}

// ---------------------------------------------------------------- C. partial retry

interface RetrySizes {
  prompt: number;
  completion: number;
}

interface RetryMeasurement {
  batchId: string;
  tier: string;
  batchNodes: number;
  requestedPerAttempt: string[][];
  attempts: RetrySizes[];
  /** Sizes of the retry attempt only. */
  actual: RetrySizes;
  wholeBatch: RetrySizes;
  promptIfSourcePendingOnly: number;
  promptIfSourceAndCrossPendingOnly: number;
  sectionsResentUnchanged: boolean;
  retryPromptSections: Record<"system" | "nodeList" | "cross" | "source" | "feedback", number>;
  pendingCallsToBatchSiblings: number;
}

async function measureRetry(
  repo: RepositoryCodeMapResult,
  repoDir: string,
  batch: PlannedNodeBatch,
  calls: RecordedCall[],
  profile: TextProfile
): Promise<RetryMeasurement> {
  const [first, retry] = calls;
  if (!first || !retry || calls.length !== 2) {
    throw new Error(`Expected exactly 2 attempts for ${batch.batchId}, got ${calls.length}`);
  }
  const firstParts = parsePrompt(first.userPrompt);
  const parts = parsePrompt(retry.userPrompt);
  // Guards every counterfactual below: rebuilding the real prompt must be byte-identical.
  if (buildPrompt(parts) !== retry.userPrompt) throw new Error("Prompt rebuild is not exact");

  const pendingIds = parts.requested.map((n) => n.node_id);
  const batchIds = new Set(batch.nodes.map((n) => n.node_id));
  const pendingCallees = new Set(parts.requested.flatMap((n) => n.calls));
  const pendingSource = (await doc_nhieu_ma_nguon_ham(pendingIds, repo.fullCodeMap, repoDir)).content;
  const pendingCross =
    crossLines(parts.cross).filter((l) => pendingCallees.has(crossLineId(l))).join("\n") || NO_EXTERNAL_CALLEES;
  const system = retry.systemPrompt.length;
  const sizeOf = (call: RecordedCall): RetrySizes => ({
    prompt: call.systemPrompt.length + call.userPrompt.length,
    completion: call.completion.length,
  });

  return {
    batchId: batch.batchId,
    tier: batch.tier,
    batchNodes: batch.nodes.length,
    requestedPerAttempt: calls.map((c) => c.requested.map((n) => n.name)),
    attempts: calls.map(sizeOf),
    actual: sizeOf(retry),
    wholeBatch: {
      prompt: system + buildPrompt({ ...parts, requested: batch.nodes }).length,
      completion: serializeItems(batch.nodes.map((n) => scriptedItem(n, profile))).length,
    },
    promptIfSourcePendingOnly: system + buildPrompt({ ...parts, source: pendingSource }).length,
    promptIfSourceAndCrossPendingOnly:
      system + buildPrompt({ ...parts, source: pendingSource, cross: pendingCross }).length,
    sectionsResentUnchanged: parts.source === firstParts.source && parts.cross === firstParts.cross,
    retryPromptSections: {
      system,
      nodeList: JSON.stringify(parts.requested, null, 2).length,
      cross: parts.cross.length,
      source: parts.source.length,
      feedback: parts.retry.length,
    },
    pendingCallsToBatchSiblings: [...pendingCallees].filter((id) => batchIds.has(id) && !pendingIds.includes(id)).length,
  };
}

function aggregateRetries(samples: RetryMeasurement[]) {
  const total = (pick: (m: RetryMeasurement) => number): number => sum(samples.map(pick));
  const actualPrompt = total((m) => m.actual.prompt);
  const actualCompletion = total((m) => m.actual.completion);
  const wholePrompt = total((m) => m.wholeBatch.prompt);
  const wholeCompletion = total((m) => m.wholeBatch.completion);
  const sourceOnly = total((m) => m.promptIfSourcePendingOnly);
  const sourceAndCross = total((m) => m.promptIfSourceAndCrossPendingOnly);
  const firstAttempt = total((m) => m.attempts[0]!.prompt + m.attempts[0]!.completion);
  const wholeTotal = wholePrompt + wholeCompletion;
  return {
    samples: samples.length,
    samplesResendingWholeSourceAndCross: samples.filter((m) => m.sectionsResentUnchanged).length,
    samplesWhereRetryPromptIsLargerThanFirst: samples.filter((m) => m.actual.prompt > m.attempts[0]!.prompt).length,
    retryOnlyChars: {
      actual: { prompt: actualPrompt, completion: actualCompletion, total: actualPrompt + actualCompletion },
      wholeBatch: { prompt: wholePrompt, completion: wholeCompletion, total: wholeTotal },
      promptIfSourcePendingOnly: sourceOnly,
      promptIfSourceAndCrossPendingOnly: sourceAndCross,
    },
    savedPercentVsWholeBatchRetry: {
      prompt: savedPercent(actualPrompt, wholePrompt),
      completion: savedPercent(actualCompletion, wholeCompletion),
      total: savedPercent(actualPrompt + actualCompletion, wholeTotal),
      includingFirstAttempt: savedPercent(firstAttempt + actualPrompt + actualCompletion, firstAttempt + wholeTotal),
    },
    achievableSavedPercent: {
      promptSourcePendingOnly: savedPercent(sourceOnly, wholePrompt),
      promptSourceAndCrossPendingOnly: savedPercent(sourceAndCross, wholePrompt),
      totalSourceAndCrossPendingOnly: savedPercent(sourceAndCross + actualCompletion, wholeTotal),
    },
    meanRetryPromptSections: Object.fromEntries(
      (["system", "nodeList", "cross", "source", "feedback"] as const).map((key) => [
        key,
        Math.round(total((m) => m.retryPromptSections[key]) / samples.length),
      ])
    ),
    samplesWhosePendingNodesCallBatchSiblings: samples.filter((m) => m.pendingCallsToBatchSiblings > 0).length,
  };
}

const COMBINED_FAULTS = ["missing", "hallucination", "broken_mermaid"] as const;

async function probePartialRetry(repo: RepositoryCodeMapResult, repoDir: string, batches: PlannedNodeBatch[]) {
  /** Each run faults `faults.length` nodes per eligible batch; rotating the start covers every node. */
  let ignoredFaults = 0;
  const collect = async (faults: readonly Fault[], profile: TextProfile): Promise<RetryMeasurement[]> => {
    const eligible = batches.filter((b) => b.nodes.length > faults.length);
    const samples: RetryMeasurement[] = [];
    for (let start = 0; start < Math.max(...eligible.map((b) => b.nodes.length)); start++) {
      const active = eligible.filter((b) => start < b.nodes.length);
      const plan = new Map<string, Fault>();
      for (const b of active) {
        faults.forEach((fault, k) => plan.set(b.nodes[(start + k) % b.nodes.length]!.node_id, fault));
      }
      const { calls } = await runNodeMode(repo, repoDir, {
        profile,
        faults: (node, attempt) => (attempt === 0 ? plan.get(node.node_id) : undefined),
      });
      for (const b of active) {
        const ids = new Set(b.nodes.map((n) => n.node_id));
        const batchCalls = calls.filter((c) => ids.has(c.requested[0]!.node_id));
        // Từ 8b15cb6: sơ đồ của node `require_mermaid=false` bị ép null nên lỗi Mermaid không gây retry.
        if (batchCalls.length === 1 && faults.every((f) => f === "broken_mermaid")) {
          ignoredFaults++;
          continue;
        }
        samples.push(await measureRetry(repo, repoDir, b, batchCalls, profile));
      }
    }
    return samples;
  };

  const scenarios: Record<string, readonly Fault[]> = {
    missing: ["missing"],
    hallucination: ["hallucination"],
    broken_mermaid: ["broken_mermaid"],
    three_faults_in_one_batch: COMBINED_FAULTS,
  };
  const byScenario: Record<string, ReturnType<typeof aggregateRetries>> = {};
  let workedExample: RetryMeasurement | undefined;
  const brokenMermaidIgnored: Record<string, number> = {};
  for (const [name, faults] of Object.entries(scenarios)) {
    ignoredFaults = 0;
    const samples = await collect(faults, DEFAULT_PROFILE);
    byScenario[name] = aggregateRetries(samples);
    brokenMermaidIgnored[name] = ignoredFaults;
    // Not hand-picked: the first full core batch in execution order, faults on its first three nodes.
    if (faults === COMBINED_FAULTS) workedExample = samples.find((m) => m.tier === "core" && m.batchNodes === 6);
  }

  const completionSizeSweep = [];
  for (const itemChars of [500, 900, 2000, 4000]) {
    const samples = await collect(["missing"], { ...DEFAULT_PROFILE, itemChars });
    const { savedPercentVsWholeBatchRetry, achievableSavedPercent } = aggregateRetries(samples);
    completionSizeSweep.push({ itemChars, savedPercentVsWholeBatchRetry, achievableSavedPercent });
  }
  return {
    sizeUnit: "characters; prompt = system + user prompt, without JSON schema and tool declarations",
    byScenario,
    brokenMermaidIgnored,
    workedExample,
    completionSizeSweep,
  };
}

// ---------------------------------------------------------------- D. suspected issues

class ScriptedModuleLLM extends LLMClient {
  calls = 0;
  constructor(private readonly doc: Record<string, unknown>) {
    super({ provider: "mock" });
  }
  override async generate(req: LLMGenerateRequest): Promise<LLMGenerateResponse> {
    this.calls++;
    return fakeResponse(JSON.stringify(this.doc), req.userPrompt.length);
  }
}

async function runModuleMode(repo: RepositoryCodeMapResult, repoDir: string, node: CodeMapNode, mermaid: string | null) {
  const llm = new ScriptedModuleLLM({
    title: node.name,
    specs: [{ key: "Mục đích", value: "Mô tả." }],
    markdown: `Mô tả ${node.name}.`,
    mermaid_diagram: mermaid,
    source_node_ids: [node.node_id],
  });
  const res = await quietly(() =>
    generateDocumentWithSelfCheck({
      llm,
      docId: "doc_probe",
      docPath: "modules/probe.md",
      targetFilePath: node.file_path,
      codeMapOnly: true,
      codeMap: repo.codeMap,
      scopedNodes: [node],
      fullRepoCodeMap: repo.fullCodeMap,
      repoDir,
      maxRetries: 3,
    })
  );
  // Same arguments as the module branch of jobQueue.ts.
  const tracker = new MetricsTracker();
  tracker.recordDocumentCheck({
    hallucinatedCount: res.finalVerification.hallucinatedSymbols.length,
    referencedCount: res.finalVerification.referencedSymbolCount,
    validBeforeRetry: res.initialMermaidValid,
    validAfterRetry: res.finalVerification.mermaidCheck.valid,
  });
  const s = tracker.summarize();
  return {
    llmCalls: llm.calls,
    finalDiagram: res.document.mermaid_diagram,
    diagramsChecked: s.diagramsChecked,
    mermaidSuccessBeforePercent: s.mermaidSuccessBeforePercent,
    mermaidSuccessAfterPercent: s.mermaidSuccessAfterPercent,
    errors: res.finalVerification.mermaidCheck.errors,
  };
}

const duplicatePaths = (nodes: CodeMapNode[]): Record<string, string[]> => {
  const byPath = new Map<string, string[]>();
  for (const n of nodes) {
    const p = buildNodeDocPath(n);
    byPath.set(p, [...(byPath.get(p) ?? []), `${n.name}@${n.start_line} (${n.node_id})`]);
  }
  return Object.fromEntries([...byPath].filter(([, owners]) => owners.length > 1));
};

async function probeDuplicatePaths(repo: RepositoryCodeMapResult, workDir: string) {
  const fixture = await fs.mkdtemp(path.join(workDir, "fixture-"));
  try {
    await fs.writeFile(
      path.join(fixture, "Greeter.java"),
      [
        "public class Greeter {",
        "  public String greet(String name) {",
        '    return "hi " + name;',
        "  }",
        "  public String greet(String name, int times) {",
        "    return greet(name).repeat(times);",
        "  }",
        "}",
      ].join("\n")
    );
    await fs.writeFile(
      path.join(fixture, "routes.js"),
      ["router.get('/users/:id', (req, res) => {", "  res.json(1);", "});", "router.get('/users/id', (req, res) => {", "  res.json(2);", "});"].join("\n")
    );
    const parsed = await analyzeRepositoryToCodeMap(fixture);
    const { result } = await runNodeMode(parsed, fixture);
    return {
      fixtureNodes: parsed.codeMap.map((n) => `${n.file_path}: ${n.name}@${n.start_line}`),
      fixtureDocuments: result.documents.length,
      fixtureDistinctPaths: new Set(result.documents.map((d) => d.path)).size,
      fixtureDistinctDocIds: new Set(result.documents.map((d) => d.doc_id)).size,
      fixtureCollisions: duplicatePaths(parsed.codeMap),
      targetRepoCollisions: duplicatePaths(repo.codeMap),
    };
  } finally {
    await fs.rm(fixture, { recursive: true, force: true });
  }
}

async function probeIssues(repo: RepositoryCodeMapResult, repoDir: string, workDir: string, clean: NodeRun) {
  const { edges } = callEdges(repo.codeMap);
  // A leaf that another batch calls, so propagation into a parent prompt is observable.
  const leafId = clean.calls.flatMap((c) => crossLines(parsePrompt(c.userPrompt).cross).map(crossLineId))[0];
  const leaf = repo.codeMap.find((n) => n.node_id === leafId);
  if (!leaf) throw new Error("No cross-batch callee in this repository");
  const single = { nodes: [leaf] };
  const docOf = (run: NodeRun, id = leaf.node_id): DocItem | undefined =>
    run.result.documents.find((d) => d.source_node_ids[0] === id);
  const requestCounts = (run: NodeRun): number[] => run.calls.map((c) => c.requested.length);

  const nullDiagram = await runNodeMode(repo, repoDir, single);
  const brokenAlways = await runNodeMode(repo, repoDir, { ...single, faults: () => "broken_mermaid" });
  const everyDiagramBroken = await runNodeMode(repo, repoDir, {
    faults: (n) => (n.calls.length >= 2 ? "broken_mermaid" : undefined),
  });
  const hallucinatedAlways = await runNodeMode(repo, repoDir, { ...single, faults: () => "hallucination" });
  const hallucinatedOnce = await runNodeMode(repo, repoDir, {
    ...single,
    faults: (_n, attempt) => (attempt === 0 ? "hallucination" : undefined),
  });
  const uncapped = planTopologicalNodeBatches(repo.codeMap, repo.fullCodeMap, repo.parsedFiles);
  const caps = [];
  for (const cap of [MAX_NODE_BATCHES, 30, 20, 10]) {
    const { result } = await runNodeMode(repo, repoDir, { maxNodeBatches: cap });
    const documented = new Set(result.documents.flatMap((d) => d.source_node_ids));
    caps.push({
      maxNodeBatches: cap,
      batchesProcessed: result.batchesProcessed,
      documents: result.documents.length,
      nodesWithoutDocument: repo.codeMap.filter((n) => !documented.has(n.node_id)).length,
      checks: result.checks.length,
    });
  }

  // Extra observations.
  const siblings = uncapped.find((b) => b.tier === "core" && b.nodes.length === 6)!.nodes;
  const oneInvalidItem = await runNodeMode(repo, repoDir, {
    nodes: siblings,
    faults: (n, attempt) => (attempt === 0 && n.node_id === siblings[0]!.node_id ? "empty_summary" : undefined),
  });
  const garbage = await runNodeMode(repo, repoDir, { ...single, rawOverride: "NOT_JSON" });
  // Needs siblings: an empty items[] would be rejected by the schema instead of counted as missing.
  const missingThenBroken = await runNodeMode(repo, repoDir, {
    nodes: siblings,
    faults: (n, attempt) =>
      n.node_id === siblings[0]!.node_id ? (["missing", "broken_mermaid"] as const)[attempt] : undefined,
  });
  const badSummary = await runNodeMode(repo, repoDir, {
    faults: (n) => (n.node_id === leaf.node_id ? "hallucinated_summary" : undefined),
  });
  const bareIdentifier = verifyDocument(
    { markdown: "Gọi `totallyFakeHelper` và `FakeService`.", mermaid_diagram: null, source_node_ids: [leaf.node_id] },
    [leaf],
    repo.fullCodeMap,
    "",
    { valid: true, errors: [], mermaidLiveUrl: "" }
  );

  return {
    probeNode: `${leaf.name} (${leaf.file_path})`,
    d1_nullDiagramCounted: {
      nodeModeSingleNull: { diagram: docOf(nullDiagram)?.mermaid_diagram, ...metricsOf(nullDiagram.result) },
      nodeModeWholeRepo: {
        documentsWithDiagram: clean.result.documents.filter((d) => d.mermaid_diagram !== null).length,
        documentsWithNull: clean.result.documents.filter((d) => d.mermaid_diagram === null).length,
        ...metricsOf(clean.result),
      },
      moduleModeNull: await runModuleMode(repo, repoDir, leaf, null),
      moduleModeValidControl: await runModuleMode(repo, repoDir, leaf, 'flowchart TD\n  A["a"] --> B["b"]'),
    },
    d2_brokenMermaidExhausted: {
      attempts: brokenAlways.calls.length,
      finalDiagram: docOf(brokenAlways)?.mermaid_diagram,
      checks: brokenAlways.result.checks,
      metrics: metricsOf(brokenAlways.result),
      wholeRepoEveryDiagramAlwaysBroken: {
        diagramsProduced: repo.codeMap.filter((n) => n.calls.length >= 2).length,
        diagramsLeftInDocuments: everyDiagramBroken.result.documents.filter((d) => d.mermaid_diagram !== null).length,
        metrics: metricsOf(everyDiagramBroken.result),
      },
    },
    d3_hallucinationExhausted: {
      attempts: hallucinatedAlways.calls.length,
      documentAccepted: docOf(hallucinatedAlways) !== undefined,
      documentContainsFakeSymbol: docOf(hallucinatedAlways)?.markdown.includes(FAKE_SYMBOL),
      checks: hallucinatedAlways.result.checks,
    },
    d4_hallucinationFixedOnRetry: {
      attempts: hallucinatedOnce.calls.length,
      firstAttemptContainedFakeSymbol: hallucinatedOnce.calls[0]!.completion.includes(FAKE_SYMBOL),
      checks: hallucinatedOnce.result.checks,
      metrics: metricsOf(hallucinatedOnce.result),
    },
    d5_duplicatePaths: await probeDuplicatePaths(repo, workDir),
    d6_batchCap: { batchesNeeded: uncapped.length, nodes: repo.codeMap.length, caps },
    extra: {
      oneSchemaInvalidItemRejectsWholeBatch: { requestedPerAttempt: requestCounts(oneInvalidItem) },
      garbageJsonStaticFallback: {
        attempts: garbage.calls.length,
        documentFromStaticTemplate: docOf(garbage)?.title === `${leaf.name} (${leaf.file_path})`,
        metrics: metricsOf(garbage.result),
      },
      missingThenBrokenMermaid: {
        requestedPerAttempt: requestCounts(missingThenBroken),
        metrics: metricsOf(missingThenBroken.result),
      },
      summaryIsNotVerified: {
        attemptsTotal: badSummary.calls.length,
        batches: badSummary.result.batchesProcessed,
        callersOfNode: edges.filter((e) => e.callee.node_id === leaf.node_id).length,
        laterPromptsContainingFakeSymbol: badSummary.calls.filter((c) => c.userPrompt.includes(FAKE_SYMBOL)).length,
        hallucinatedAfterRetry: metricsOf(badSummary.result).hallucinatedAfterRetry,
      },
      bareFakeIdentifiersNotFlagged: {
        passed: bareIdentifier.passed,
        referencedSymbolCount: bareIdentifier.referencedSymbolCount,
      },
    },
  };
}

// ---------------------------------------------------------------- main

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { "repo-dir": { type: "string" }, out: { type: "string" } } });
  if (!values["repo-dir"] || !values.out) {
    throw new Error("Usage: npx tsx experiments/RAG/tools/mechanismProbe.ts --repo-dir <path> --out <json path>");
  }
  const repoDir = path.resolve(values["repo-dir"]);
  const outPath = path.resolve(values.out);
  await fs.mkdir(path.dirname(outPath), { recursive: true });

  const repo = await analyzeRepositoryToCodeMap(repoDir);
  const batches = planTopologicalNodeBatches(repo.codeMap, repo.fullCodeMap, repo.parsedFiles, {
    maxNodeBatches: MAX_NODE_BATCHES,
  });
  if (sum(batches.map((b) => b.nodes.length)) !== repo.codeMap.length) {
    throw new Error("The batch cap drops nodes for this repository; sections A-C assume full coverage");
  }
  const clean = await runNodeMode(repo, repoDir);

  const report = {
    label: "MECHANISM TEST - scripted fake LLM, offline. Not a model-quality result.",
    input: {
      commit: execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf-8" }).trim(),
      parsedFiles: repo.parsedFiles.length,
      nodes: repo.codeMap.length,
      batches: batches.length,
      coreBatches: batches.filter((b) => b.tier === "core").length,
      shortBatches: batches.filter((b) => b.tier === "short").length,
      settings: { coreBatchSize: 6, shortBatchSize: 15, maxNodeBatches: MAX_NODE_BATCHES, maxRetries: MAX_RETRIES },
      syntheticText: DEFAULT_PROFILE,
    },
    A_topologicalBatching: probeTopology(repo, batches, clean),
    B_graphLookup: await probeGraphLookup(repo, repoDir, batches),
    C_partialRetry: await probePartialRetry(repo, repoDir, batches),
    D_issues: await probeIssues(repo, repoDir, path.dirname(outPath), clean),
  };
  await fs.writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf-8");
  console.log(`Mechanism probe written to ${outPath}`);
}

await main();
