import type { CodeMapNode } from "../types/index.js";

/** Ngân sách input token mặc định cho mỗi lô node (đồng bộ đề xuất Phần 4.C Bước 4). */
export const DEFAULT_BATCH_MAX_INPUT_TOKENS = 3500;
/** Ngân sách output token dự kiến mặc định cho mỗi lô node (tránh chạm max_tokens làm cụt JSON). */
export const DEFAULT_BATCH_MAX_OUTPUT_TOKENS = 3600;
/** Trần số lượng sơ đồ Mermaid bắt buộc trong cùng 1 lô để giữ chất lượng sinh đồ thị. */
export const DEFAULT_BATCH_MAX_MERMAIDS = 3;
/** Trần cứng số node cho 1 lô `core` (nâng từ 6 lên 9 để gộp hiệu quả cụm hàm ngắn, vẫn phanh bằng token cap). */
export const DEFAULT_BATCH_MAX_CORE_NODES = 9;
/** Trần cứng số node cho 1 lô `short`. */
export const DEFAULT_BATCH_MAX_SHORT_NODES = 15;
/** Độ sâu chẻ đôi batch tối đa khi Auto-Split (3 tầng: 16 -> 8 -> 4 -> 2 -> 1). */
export const DEFAULT_MAX_AUTO_SPLIT_DEPTH = 3;

/** Token overhead cố định mỗi hàm cho metadata JSON & dòng ngữ cảnh Graph-Lookup. */
export const NODE_PROMPT_OVERHEAD_TOKENS = 100;
/** Ước lượng output token cho 1 hàm `core` có yêu cầu vẽ sơ đồ Mermaid. */
export const CORE_MERMAID_OUTPUT_TOKENS = 650;
/** Ước lượng output token cho 1 hàm `core` không cần vẽ sơ đồ Mermaid. */
export const CORE_PLAIN_OUTPUT_TOKENS = 350;
/** Ước lượng output token cho 1 hàm `short` (1–4 dòng, viết gọn 2 specs, không Mermaid). */
export const SHORT_NODE_OUTPUT_TOKENS = 180;
/** Hệ số nhân output cho model có suy luận/Thinking tokens (DeepSeek-R1, o1/o3/o4, QwQ...). */
export const THINKING_OUTPUT_MULTIPLIER = 1.5;

/** Số ký tự ASCII ước lượng cho 1 dòng mã nguồn khi không đọc trực tiếp file từ đĩa. */
const FALLBACK_AVG_ASCII_CHARS_PER_LINE = 42;

export interface NodeBatchBudgetConfig {
  maxInputTokens: number;
  maxOutputTokens: number;
  maxMermaids: number;
  maxCoreNodes: number;
  maxShortNodes: number;
  isThinkingModel?: boolean;
}

export interface ModelBudgetProfile {
  contextWindow: number;
  modelMaxOutput: number;
  /** Giới hạn Token-Per-Minute của gói API (tùy chọn; bỏ trống sẽ không bị kẹp bởi TPM). */
  tpm?: number;
  /** Số worker chạy song song trong cùng Wave (mặc định 1). */
  concurrency?: number;
  /** Số token cố định của system prompt (mặc định 450). */
  systemPromptTokens?: number;
  /** Bật hệ số 1.5x cho model có reasoning/thinking tokens. */
  isThinkingModel?: boolean;
}

export interface NodeTokenEstimate {
  inputTokens: number;
  outputTokens: number;
  requireMermaid: boolean;
}

export interface PackedNodeBatchSlice<T extends CodeMapNode> {
  nodes: T[];
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  requiredMermaidCount: number;
}

export interface OverflowSplitSignal {
  shouldSplit: boolean;
  reason: string;
}

function parseClampedEnvInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}

/**
 * Ước lượng số token của chuỗi văn bản/mã nguồn không cần thư viện tokenizer nặng:
 * `ceil(asciiChars / 3.2 + nonAsciiChars / 1.5)` (phân biệt mã ASCII với tiếng Việt/Unicode).
 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let asciiChars = 0;
  let nonAsciiChars = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) <= 0x7f) {
      asciiChars += 1;
    } else {
      nonAsciiChars += 1;
    }
  }
  return Math.ceil(asciiChars / 3.2 + nonAsciiChars / 1.5);
}

/**
 * Nhận diện các model có pha suy luận (Thinking / Reasoning tokens) chiếm dụng quỹ output `max_tokens`.
 */
export function isReasoningOrThinkingModel(modelName?: string): boolean {
  if (!modelName) return false;
  const normalized = modelName.trim().toLowerCase();
  return /(deepseek[-_]?r1|deepseek[-_]?reasoner|qwq|thinking|reasoner|(^|[/:_-])o[134]($|[-_]))/i.test(
    normalized
  );
}

/**
 * Tính trần Input & Output an toàn theo hồ sơ năng lực model (`ModelBudgetProfile`):
 * - `safeInputBudget = min(0.25 * contextWindow, 0.40 * (TPM / concurrency), 4500) - systemPromptTokens`
 * - `safeOutputBudget = min(0.55 * modelMaxOutput, 4000)`
 */
export function computeModelSafeBudget(
  profile: ModelBudgetProfile,
  base?: Partial<NodeBatchBudgetConfig>
): NodeBatchBudgetConfig {
  const concurrency = Math.max(1, Math.floor(profile.concurrency ?? 1));
  const systemPromptTokens = Math.max(0, Math.floor(profile.systemPromptTokens ?? 450));
  const ctxCap = Math.floor(0.25 * Math.max(2048, profile.contextWindow));
  const tpmCap =
    profile.tpm !== undefined && Number.isFinite(profile.tpm) && profile.tpm > 0
      ? Math.floor(0.4 * (profile.tpm / concurrency))
      : Number.POSITIVE_INFINITY;

  const safeInputBudget = Math.max(
    500,
    Math.min(ctxCap, tpmCap, 4500) - systemPromptTokens
  );
  const safeOutputBudget = Math.max(
    400,
    Math.min(Math.floor(0.55 * Math.max(1024, profile.modelMaxOutput)), 4000)
  );

  return {
    maxInputTokens: base?.maxInputTokens ?? safeInputBudget,
    maxOutputTokens: base?.maxOutputTokens ?? safeOutputBudget,
    maxMermaids: base?.maxMermaids ?? DEFAULT_BATCH_MAX_MERMAIDS,
    maxCoreNodes: base?.maxCoreNodes ?? DEFAULT_BATCH_MAX_CORE_NODES,
    maxShortNodes: base?.maxShortNodes ?? DEFAULT_BATCH_MAX_SHORT_NODES,
    isThinkingModel: base?.isThinkingModel ?? profile.isThinkingModel ?? false,
  };
}

/**
 * Đọc bộ ngưỡng Ngân sách 4 khóa từ `.env` kèm giá trị mặc định bảo thủ (có hỗ trợ override trực tiếp).
 */
export function resolveNodeBatchBudgetConfig(
  overrides: Partial<NodeBatchBudgetConfig> = {},
  env: NodeJS.ProcessEnv = process.env
): NodeBatchBudgetConfig {
  const maxInputTokens =
    overrides.maxInputTokens !== undefined && Number.isFinite(overrides.maxInputTokens)
      ? Math.min(32_000, Math.max(500, Math.floor(overrides.maxInputTokens)))
      : parseClampedEnvInt(env.BATCH_MAX_INPUT_TOKENS, DEFAULT_BATCH_MAX_INPUT_TOKENS, 500, 32_000);

  const maxOutputTokens =
    overrides.maxOutputTokens !== undefined && Number.isFinite(overrides.maxOutputTokens)
      ? Math.min(16_000, Math.max(400, Math.floor(overrides.maxOutputTokens)))
      : parseClampedEnvInt(env.BATCH_MAX_OUTPUT_TOKENS, DEFAULT_BATCH_MAX_OUTPUT_TOKENS, 400, 16_000);

  const maxMermaids =
    overrides.maxMermaids !== undefined && Number.isFinite(overrides.maxMermaids)
      ? Math.min(10, Math.max(1, Math.floor(overrides.maxMermaids)))
      : parseClampedEnvInt(env.BATCH_MAX_MERMAIDS, DEFAULT_BATCH_MAX_MERMAIDS, 1, 10);

  const maxCoreNodes =
    overrides.maxCoreNodes !== undefined && Number.isFinite(overrides.maxCoreNodes)
      ? Math.min(20, Math.max(1, Math.floor(overrides.maxCoreNodes)))
      : parseClampedEnvInt(env.BATCH_MAX_CORE_NODES, DEFAULT_BATCH_MAX_CORE_NODES, 1, 20);

  const maxShortNodes =
    overrides.maxShortNodes !== undefined && Number.isFinite(overrides.maxShortNodes)
      ? Math.min(40, Math.max(1, Math.floor(overrides.maxShortNodes)))
      : parseClampedEnvInt(env.BATCH_MAX_SHORT_NODES, DEFAULT_BATCH_MAX_SHORT_NODES, 1, 40);

  return {
    maxInputTokens,
    maxOutputTokens,
    maxMermaids,
    maxCoreNodes,
    maxShortNodes,
    ...(overrides.isThinkingModel !== undefined
      ? { isThinkingModel: overrides.isThinkingModel }
      : {}),
  };
}

/**
 * Ước lượng chi phí input & output token của từng hàm:
 * - Input: `ceil(ascii / 3.2 + nonAscii / 1.5) + 100` (nếu chưa có thân code thật sẽ ước lượng từ số dòng).
 * - Output: `core` có Mermaid ≈ `650`, `core` không Mermaid ≈ `350`, `short` ≈ `180` (×`1.5` với Thinking model).
 */
export function estimateNodeTokenCost(
  node: CodeMapNode,
  params: {
    sourceText?: string;
    tier: "core" | "short";
    requireMermaid: boolean;
    isThinkingModel?: boolean;
  }
): NodeTokenEstimate {
  const lineSpan = Math.max(1, node.end_line - node.start_line + 1);
  const bodyInputTokens =
    params.sourceText !== undefined
      ? estimateTextTokens(params.sourceText)
      : Math.ceil((lineSpan * FALLBACK_AVG_ASCII_CHARS_PER_LINE) / 3.2);
  const inputTokens = bodyInputTokens + NODE_PROMPT_OVERHEAD_TOKENS;

  const baseOutput =
    params.tier === "short"
      ? SHORT_NODE_OUTPUT_TOKENS
      : params.requireMermaid
        ? CORE_MERMAID_OUTPUT_TOKENS
        : CORE_PLAIN_OUTPUT_TOKENS;
  const outputTokens = params.isThinkingModel
    ? Math.ceil(baseOutput * THINKING_OUTPUT_MULTIPLIER)
    : baseOutput;

  return {
    inputTokens,
    outputTokens,
    requireMermaid: params.tier === "core" && params.requireMermaid,
  };
}

/**
 * Gom danh sách node thành các lô thỏa mãn ĐỒNG THỜI 4 khóa ngân sách:
 * 1. `inputTokens <= maxInputTokens`
 * 2. `outputTokens <= maxOutputTokens`
 * 3. `requiredMermaidCount <= maxMermaids`
 * 4. `nodes.length <= maxNodes`
 *
 * Bảo toàn thứ tự đầu vào (Bottom-Up); nếu 1 hàm đơn lẻ tự vượt trần token vẫn được đóng riêng thành lô 1 hàm.
 */
export function packNodesByTripleCapBudget<T extends CodeMapNode>(
  nodes: T[],
  getEstimate: (node: T) => NodeTokenEstimate,
  limits: {
    maxInputTokens: number;
    maxOutputTokens: number;
    maxMermaids: number;
    maxNodes: number;
  }
): PackedNodeBatchSlice<T>[] {
  if (nodes.length === 0) return [];

  const hardMaxNodes = Math.max(1, Math.floor(limits.maxNodes));
  const packed: PackedNodeBatchSlice<T>[] = [];

  let curNodes: T[] = [];
  let curInput = 0;
  let curOutput = 0;
  let curMermaids = 0;

  const flush = () => {
    if (curNodes.length === 0) return;
    packed.push({
      nodes: curNodes,
      estimatedInputTokens: curInput,
      estimatedOutputTokens: curOutput,
      requiredMermaidCount: curMermaids,
    });
    curNodes = [];
    curInput = 0;
    curOutput = 0;
    curMermaids = 0;
  };

  for (const node of nodes) {
    const est = getEstimate(node);
    const mermaidDelta = est.requireMermaid ? 1 : 0;

    const exceedsBudget =
      curNodes.length > 0 &&
      (curNodes.length + 1 > hardMaxNodes ||
        curInput + est.inputTokens > limits.maxInputTokens ||
        curOutput + est.outputTokens > limits.maxOutputTokens ||
        curMermaids + mermaidDelta > limits.maxMermaids);

    if (exceedsBudget) {
      flush();
    }

    curNodes.push(node);
    curInput += est.inputTokens;
    curOutput += est.outputTokens;
    curMermaids += mermaidDelta;
  }

  flush();
  return packed;
}

/**
 * Sắp xếp các hàm trong lô theo đường cong **U-Curve** chống hiệu ứng **Lost-in-the-Middle**:
 * Đặt các hàm phức tạp nhất / có yêu cầu Mermaid vào ĐẦU và CUỐI prompt (vùng LLM tập trung cao nhất),
 * đẩy các hàm đơn giản hơn vào vùng giữa.
 */
export function orderNodesForUCurve<T>(
  nodes: T[],
  getAttentionWeight: (node: T) => number
): T[] {
  if (nodes.length <= 2) return [...nodes];

  const ranked = nodes
    .map((item, idx) => ({ item, idx, weight: getAttentionWeight(item) }))
    .sort((a, b) => b.weight - a.weight || a.idx - b.idx);

  const arranged = new Array<T>(nodes.length);
  let left = 0;
  let right = nodes.length - 1;

  for (let i = 0; i < ranked.length; i++) {
    if (i % 2 === 0) {
      arranged[left] = ranked[i]!.item;
      left += 1;
    } else {
      arranged[right] = ranked[i]!.item;
      right -= 1;
    }
  }

  return arranged;
}

/**
 * Tạo khối **Bookend Checklist** ngắn ở cuối `userPrompt` nhằm nhắc lại chính xác tập `node_id`
 * bắt buộc phải xuất hiện trong mảng `items[]` (chống bỏ sót hàm cuối lô).
 */
export function buildBookendChecklistSection(
  nodes: Array<{ node_id: string; name: string; require_mermaid: boolean }>
): string {
  const bullets = nodes.map(
    (n) =>
      `- ${n.node_id} (${n.name}) | require_mermaid=${n.require_mermaid ? "true" : "false"}`
  );
  return [
    "=== BOOKEND CHECKLIST (ĐỐI CHIẾU CUỐI TRƯỚC KHI TRẢ JSON) ===",
    `Bắt buộc trả ĐẦY ĐỦ 100% (${nodes.length}/${nodes.length}) node_id sau trong mảng items[] (mỗi ID đúng 1 lần):`,
    ...bullets,
  ].join("\n");
}

/**
 * Nhận diện tín hiệu quá tải ngữ cảnh hoặc cụt phản hồi JSON để kích hoạt **Auto-Split** (chẻ đôi batch):
 * 1. `finish_reason` là `length` / `MAX_TOKENS` / `max_output_tokens`.
 * 2. Lỗi HTTP `413` hoặc thông báo `context_length_exceeded` / `maximum context length` / `too many tokens` / `prompt is too long`.
 * 3. Lỗi `JSON.parse` đặc trưng của chuỗi JSON bị cắt ngang giữa chừng (`Unexpected end of JSON input`, `Unterminated string`, ...).
 */
export function detectBatchOverflowOrTruncation(params: {
  errorMessage?: string;
  finishReason?: string;
  rawText?: string;
  parseErrorMessage?: string;
}): OverflowSplitSignal {
  const finish = params.finishReason?.trim();
  if (finish && /^(length|max_tokens|max_output_tokens)$/i.test(finish)) {
    return {
      shouldSplit: true,
      reason: `finish_reason=${finish}`,
    };
  }

  const errMsg = params.errorMessage?.trim() ?? "";
  if (errMsg) {
    if (/\bHTTP\s+413\b|"code":\s*413\b|payload too large|request entity too large|request too large/i.test(errMsg)) {
      return {
        shouldSplit: true,
        reason: `HTTP 413 / payload too large (${errMsg.slice(0, 120)})`,
      };
    }
    if (
      /context[_\s-]?length[_\s-]?exceeded|maximum context length|max[_\s-]?context|too many tokens|prompt is too long|input is too long|exceeds the maximum number of tokens|token limit exceeded/i.test(
        errMsg
      )
    ) {
      return {
        shouldSplit: true,
        reason: `context_length_exceeded (${errMsg.slice(0, 120)})`,
      };
    }
  }

  const parseErr = params.parseErrorMessage?.trim() ?? "";
  if (parseErr) {
    // Chỉ trigger Auto-Split với tín hiệu cắt cụt thật (KHÔNG bắt lỗi cú pháp JSON thông thường
    // như thiếu dấu phẩy/nháy kép giữa JSON hoàn chỉnh — các lỗi đó để Partial Retry tự sửa 1 lượt)
    if (/unexpected end of json input|unterminated string in json/i.test(parseErr)) {
      return {
        shouldSplit: true,
        reason: `truncated JSON output (${parseErr.slice(0, 120)})`,
      };
    }

    // Trường hợp chuỗi trông như JSON bị cắt ngang giữa chừng (mở `{` nhưng không đóng `}`)
    const trimmedRaw = (params.rawText ?? "")
      .trim()
      .replace(/^```(?:json)?\s*\r?\n?/i, "")
      .replace(/\r?\n?```\s*$/i, "")
      .trim();
    if (trimmedRaw.startsWith("{") && !trimmedRaw.endsWith("}")) {
      return {
        shouldSplit: true,
        reason: `incomplete JSON object (missing closing '}')`,
      };
    }
  }

  return { shouldSplit: false, reason: "" };
}
