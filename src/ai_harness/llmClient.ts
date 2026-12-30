import "dotenv/config";
import {
  createPartFromFunctionResponse,
  GoogleGenAI,
  type Content,
  type Part,
} from "@google/genai";
import type { CodeMapNode } from "../types/index.js";
import { logger } from "../utils/logger.js";
import type {
  LLMGenerateRequest,
  LLMGenerateResponse,
  LLMProviderName,
  ToolCallLogEntry,
} from "./harnessTypes.js";
import { JobBudgetExceededError, type MetricsTracker } from "./metrics.js";
import {
  AI_DOCUMENT_JSON_SCHEMA,
  AIDocumentOutputSchema,
  AINodeBatchOutputSchema,
} from "./schema.js";
import {
  executeHarnessTool,
  getHarnessGeminiTools,
  getHarnessOpenAITools,
} from "./tools/toolRegistry.js";

export interface LLMFallbackProviderConfig {
  provider: Exclude<LLMProviderName, "mock">;
  apiKey: string;
  model?: string;
  baseUrl?: string;
  /** Danh sách model phụ để tự trượt trong cùng provider khi model chính dính 429/404/503 */
  fallbackModels?: string[];
}

export interface LLMRateLimitEvent {
  provider: LLMProviderName;
  model: string;
  status?: number;
  reason: string;
}

export interface LLMClientConfig {
  provider?: LLMProviderName;
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  /** Danh sách model phụ trong cùng provider OpenAI-compatible (OpenRouter / Groq) */
  fallbackModels?: string[];
  /** Chuỗi nhà cung cấp dự phòng khi provider chính lỗi 503/429/timeout (trước khi fallback về static) */
  fallbackProviders?: LLMFallbackProviderConfig[];
  /** Thời gian tạm bỏ qua (ms) một fallback provider vừa bị 429/503 (mặc định 60000ms) */
  fallbackCooldownMs?: number;
  /** Nhiệt độ sinh văn bản của LLM (mặc định 0 để output ổn định nhất quán giữa các lần chạy) */
  temperature?: number;
  /** Mốc thời gian hết hạn của job (epoch ms); vượt quá sẽ Fail-Fast bằng JOB_TIMEOUT */
  jobDeadlineAt?: number;
  /** Ngân sách tổng token tối đa cho job (prompt + completion); vượt quá sẽ Fail-Fast bằng JOB_TOKEN_BUDGET_EXCEEDED */
  maxTotalTokens?: number;
  /** Callback thông báo ngay khi phát hiện HTTP 429/rate-limit để Worker Pool kích hoạt AIMD tức thời. */
  onRateLimit?: (event: LLMRateLimitEvent) => void;
  metrics?: MetricsTracker;
}

const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const DEFAULT_GROQ_BASE_URL = "https://api.groq.com/openai/v1";
const DEFAULT_FALLBACK_COOLDOWN_MS = 60_000;

function isUsableApiKey(key: string | undefined): key is string {
  const trimmed = key?.trim();
  if (!trimmed) return false;
  return !/^your[-_]/i.test(trimmed) && trimmed !== "change-me-in-local-env";
}

function parseCsvList(raw: string | undefined): string[] {
  if (!raw) return [];
  return Array.from(
    new Set(
      raw
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
    )
  );
}

function resolveDefaultModelForProvider(provider: LLMProviderName): string {
  switch (provider) {
    case "openai":
      return "gpt-4o-mini";
    case "openrouter":
      return "openrouter/free";
    case "groq":
      return "llama-3.3-70b-versatile";
    case "gemini":
      return "gemini-2.5-flash";
    case "mock":
      return "mock-simulator-v3";
  }
}

function resolveDefaultBaseUrlForProvider(provider: LLMProviderName): string {
  switch (provider) {
    case "openrouter":
      return DEFAULT_OPENROUTER_BASE_URL;
    case "groq":
      return DEFAULT_GROQ_BASE_URL;
    default:
      return DEFAULT_OPENAI_BASE_URL;
  }
}

function resolveProviderApiKeyFromEnv(provider: LLMProviderName, isPrimary: boolean): string {
  if (isPrimary) {
    const primaryKey = process.env.LLM_API_KEY?.trim();
    if (isUsableApiKey(primaryKey)) return primaryKey;
  }
  switch (provider) {
    case "openrouter":
      return process.env.OPENROUTER_API_KEY?.trim() ?? "";
    case "groq":
      return process.env.GROQ_API_KEY?.trim() ?? "";
    case "openai":
      return process.env.OPENAI_API_KEY?.trim() ?? "";
    case "gemini":
      return process.env.GEMINI_API_KEY?.trim() ?? "";
    default:
      return "";
  }
}

function resolveProviderModelFromEnv(provider: LLMProviderName, isPrimary: boolean): string {
  if (isPrimary) {
    const primaryModel = process.env.LLM_MODEL?.trim();
    if (primaryModel) return primaryModel;
  }
  switch (provider) {
    case "openrouter":
      return process.env.OPENROUTER_MODEL?.trim() || resolveDefaultModelForProvider("openrouter");
    case "groq":
      return process.env.GROQ_MODEL?.trim() || resolveDefaultModelForProvider("groq");
    case "openai":
      return process.env.OPENAI_MODEL?.trim() || resolveDefaultModelForProvider("openai");
    case "gemini":
      return process.env.GEMINI_MODEL?.trim() || resolveDefaultModelForProvider("gemini");
    default:
      return resolveDefaultModelForProvider(provider);
  }
}

function resolveProviderFallbackModelsFromEnv(provider: LLMProviderName): string[] {
  switch (provider) {
    case "openrouter":
      return parseCsvList(process.env.OPENROUTER_FALLBACK_MODELS);
    case "groq":
      return parseCsvList(process.env.GROQ_FALLBACK_MODELS);
    case "openai":
      return parseCsvList(process.env.OPENAI_FALLBACK_MODELS);
    default:
      return [];
  }
}

function resolveProviderBaseUrlFromEnv(provider: LLMProviderName, isPrimary: boolean): string | undefined {
  if (isPrimary && process.env.LLM_BASE_URL?.trim()) {
    return process.env.LLM_BASE_URL.trim();
  }
  switch (provider) {
    case "openrouter":
      return process.env.OPENROUTER_BASE_URL?.trim() || DEFAULT_OPENROUTER_BASE_URL;
    case "groq":
      return process.env.GROQ_BASE_URL?.trim() || DEFAULT_GROQ_BASE_URL;
    case "openai":
      return process.env.OPENAI_BASE_URL?.trim() || DEFAULT_OPENAI_BASE_URL;
    default:
      return undefined;
  }
}

/**
 * Kiểm tra an toàn URL endpoint của provider OpenAI-compatible (chỉ chấp nhận `https://`
 * hoặc `http://localhost` / `http://127.0.0.1` khi test cục bộ để chống SSRF).
 */
export function normalizeSafeProviderBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid LLM base URL: ${rawUrl}`);
  }
  const isHttps = parsed.protocol === "https:";
  const isLocalHttp =
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
  if (!isHttps && !isLocalHttp) {
    throw new Error(`Unsafe LLM base URL protocol (must be https://): ${rawUrl}`);
  }
  return trimmed;
}

function parseFallbackProvidersFromEnv(
  primaryProvider: LLMProviderName
): LLMFallbackProviderConfig[] {
  if (primaryProvider === "mock") return [];

  const listRaw =
    process.env.LLM_FALLBACK_PROVIDERS?.trim() ||
    process.env.LLM_FALLBACK_PROVIDER?.trim() ||
    "";
  if (!listRaw) return [];

  const allowedProviders = new Set<Exclude<LLMProviderName, "mock">>([
    "gemini",
    "openai",
    "openrouter",
    "groq",
  ]);
  const singleFallbackKey = process.env.LLM_FALLBACK_API_KEY?.trim();
  const singleFallbackModel = process.env.LLM_FALLBACK_MODEL?.trim();
  const singleFallbackBaseUrl = process.env.LLM_FALLBACK_BASE_URL?.trim();

  const names = parseCsvList(listRaw).map((n) => n.toLowerCase());
  const configs: LLMFallbackProviderConfig[] = [];

  for (const name of names) {
    if (!allowedProviders.has(name as Exclude<LLMProviderName, "mock">)) continue;
    const provider = name as Exclude<LLMProviderName, "mock">;
    if (provider === primaryProvider) continue;

    const envKey = resolveProviderApiKeyFromEnv(provider, false);
    const apiKey = isUsableApiKey(envKey)
      ? envKey
      : names.length === 1 && isUsableApiKey(singleFallbackKey)
        ? singleFallbackKey
        : "";

    if (!isUsableApiKey(apiKey)) {
      continue;
    }

    const model =
      names.length === 1 && singleFallbackModel
        ? singleFallbackModel
        : resolveProviderModelFromEnv(provider, false);
    const baseUrl =
      names.length === 1 && singleFallbackBaseUrl
        ? singleFallbackBaseUrl
        : resolveProviderBaseUrlFromEnv(provider, false);

    configs.push({
      provider,
      apiKey,
      model,
      ...(baseUrl ? { baseUrl } : {}),
      fallbackModels: resolveProviderFallbackModelsFromEnv(provider),
    });
  }

  return configs;
}

function buildExtraHeadersForProvider(provider: LLMProviderName): Record<string, string> {
  if (provider !== "openrouter") return {};
  return {
    "HTTP-Referer":
      process.env.OPENROUTER_SITE_URL?.trim() ||
      "https://github.com/LeMinhSang2k5/Documentation_AI",
    "X-Title":
      process.env.OPENROUTER_APP_NAME?.trim() || "Code Documentation Generator",
  };
}

function isResponseFormatUnsupportedError(errText: string): boolean {
  return (
    /HTTP\s+400/i.test(errText) &&
    /response_format|json_object|json mode|structured output|unsupported|not supported/i.test(
      errText
    )
  );
}

function isProviderFailoverEligibleError(errText: string): boolean {
  return (
    /"code":\s*(401|403|404|429|500|502|503|504)\b/i.test(errText) ||
    /\bHTTP\s+(401|403|404|429|500|502|503|504)\b/i.test(errText) ||
    /UNAVAILABLE|RESOURCE_EXHAUSTED|PERMISSION_DENIED|CONSUMER_SUSPENDED|NOT_FOUND|high demand|quota|rate[_\s-]?limit|timed?\s*out|abort|fetch failed|ECONNRESET|ETIMEDOUT/i.test(
      errText
    )
  );
}

function isPermanentAuthError(errText: string): boolean {
  return (
    /"code":\s*(401|403)\b/.test(errText) ||
    /\bHTTP\s+(401|403)\b/i.test(errText) ||
    /PERMISSION_DENIED|CONSUMER_SUSPENDED|API_KEY_INVALID|Invalid API key|Unauthorized/i.test(
      errText
    )
  );
}

function resolveTemperature(explicit?: number): number {
  if (typeof explicit === "number" && Number.isFinite(explicit) && explicit >= 0 && explicit <= 2) {
    return explicit;
  }
  const envRaw = process.env.LLM_TEMPERATURE?.trim();
  if (envRaw !== undefined && envRaw !== "") {
    const parsed = Number(envRaw);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 2) {
      return parsed;
    }
  }
  return 0;
}

export class LLMClient {
  private readonly provider: LLMProviderName;
  private activeModel: string;
  private readonly apiKey: string;
  private readonly baseUrl?: string;
  private readonly fallbackModels: string[];
  private readonly fallbackProviders: LLMFallbackProviderConfig[];
  private readonly fallbackCooldownMs: number;
  private readonly temperature: number;
  private readonly jobDeadlineAt?: number;
  private readonly maxTotalTokens?: number;
  private readonly metrics?: MetricsTracker;
  private onRateLimit?: (event: LLMRateLimitEvent) => void;
  /** Danh sách model đã trả 404 NOT_FOUND trong phiên hiện tại (tránh gọi lại vô ích) */
  private readonly unavailableModels = new Set<string>();
  /** Danh sách model OpenAI-compatible không hỗ trợ `response_format: { type: "json_object" }` */
  private readonly modelsWithoutJsonObjectMode = new Set<string>();
  /** Thời điểm (epoch ms) hết hạn cooldown của từng fallback provider vừa bị lỗi 429/503/401/403 */
  private readonly providerCooldownUntil = new Map<string, number>();

  constructor(config: LLMClientConfig = {}) {
    const envProvider = (process.env.LLM_PROVIDER ?? "mock").toLowerCase() as LLMProviderName;
    this.provider = config.provider ?? envProvider;
    this.apiKey = config.apiKey ?? resolveProviderApiKeyFromEnv(this.provider, true);
    this.baseUrl = config.baseUrl ?? resolveProviderBaseUrlFromEnv(this.provider, true);
    this.fallbackModels =
      config.fallbackModels ?? resolveProviderFallbackModelsFromEnv(this.provider);
    this.fallbackProviders =
      config.fallbackProviders ?? parseFallbackProvidersFromEnv(this.provider);
    this.fallbackCooldownMs = config.fallbackCooldownMs ?? DEFAULT_FALLBACK_COOLDOWN_MS;
    this.temperature = resolveTemperature(config.temperature);
    this.jobDeadlineAt = config.jobDeadlineAt;
    this.maxTotalTokens = config.maxTotalTokens;
    this.onRateLimit = config.onRateLimit;
    this.metrics = config.metrics;

    this.activeModel = config.model ?? resolveProviderModelFromEnv(this.provider, true);
  }

  /** Đăng ký hoặc gỡ callback nhận sự kiện HTTP 429 tức thời cho bộ điều khiển AIMD. */
  setOnRateLimit(handler?: (event: LLMRateLimitEvent) => void): void {
    this.onRateLimit = handler;
  }

  hasValidApiKey(): boolean {
    if (this.provider === "mock") return true;
    return isUsableApiKey(this.apiKey);
  }

  getProviderInfo(): { provider: LLMProviderName; model: string } {
    return { provider: this.provider, model: this.activeModel };
  }

  private assertWithinBudget(): void {
    if (this.jobDeadlineAt !== undefined && Date.now() >= this.jobDeadlineAt) {
      throw new JobBudgetExceededError(
        "JOB_TIMEOUT",
        "Analysis job exceeded its maximum allowed execution time (JOB_TIMEOUT_MS)."
      );
    }
    if (
      this.maxTotalTokens !== undefined &&
      this.maxTotalTokens > 0 &&
      this.metrics &&
      this.metrics.getTotalTokens() >= this.maxTotalTokens
    ) {
      throw new JobBudgetExceededError(
        "JOB_TOKEN_BUDGET_EXCEEDED",
        `Analysis job exceeded its token budget (${this.metrics.getTotalTokens()}/${this.maxTotalTokens} tokens).`
      );
    }
  }

  async generate(request: LLMGenerateRequest): Promise<LLMGenerateResponse> {
    this.assertWithinBudget();
    const startTime = Date.now();
    let response: LLMGenerateResponse;

    if (this.provider === "mock") {
      response = await this.generateMock(request, startTime);
      this.metrics?.recordLLMUsage(response.usage);
      return response;
    }

    try {
      response = await this.invokeProviderTarget(
        {
          provider: this.provider,
          apiKey: this.apiKey,
          model: this.activeModel,
          ...(this.baseUrl ? { baseUrl: this.baseUrl } : {}),
          fallbackModels: this.fallbackModels,
        },
        request,
        startTime,
        true
      );
      this.metrics?.recordLLMUsage(response.usage);
      return response;
    } catch (primaryErr) {
      if (primaryErr instanceof JobBudgetExceededError) {
        throw primaryErr;
      }
      const primaryErrText =
        primaryErr instanceof Error ? primaryErr.message : String(primaryErr);

      // Chỉ chuyển sang chuỗi Fallback Provider khi có cấu hình và lỗi thuộc nhóm quá tải/429/503/404/auth
      if (
        this.fallbackProviders.length === 0 ||
        !isProviderFailoverEligibleError(primaryErrText)
      ) {
        throw primaryErr;
      }

      let lastErr: unknown = primaryErr;
      const now = Date.now();

      for (const fallback of this.fallbackProviders) {
        const cooldownKey = `${fallback.provider}:${fallback.model ?? ""}`;
        const blockedUntil = this.providerCooldownUntil.get(cooldownKey) ?? 0;
        if (blockedUntil > now) {
          continue;
        }

        const fallbackModel =
          fallback.model || resolveDefaultModelForProvider(fallback.provider);
        logger.warn("Primary LLM provider failed; failing over to backup provider", {
          from_provider: this.provider,
          to_provider: fallback.provider,
          to_model: fallbackModel,
          reason: primaryErrText.slice(0, 240),
        });

        try {
          response = await this.invokeProviderTarget(
            {
              ...fallback,
              model: fallbackModel,
            },
            request,
            startTime,
            false
          );
          this.metrics?.recordLLMUsage(response.usage);
          return response;
        } catch (fbErr) {
          lastErr = fbErr;
          const fbErrText = fbErr instanceof Error ? fbErr.message : String(fbErr);
          const cooldownDuration = isPermanentAuthError(fbErrText)
            ? Number.POSITIVE_INFINITY
            : this.fallbackCooldownMs;
          this.providerCooldownUntil.set(cooldownKey, Date.now() + cooldownDuration);
          logger.warn("Backup LLM provider failed; entering cooldown", {
            provider: fallback.provider,
            model: fallbackModel,
            cooldown_ms: Number.isFinite(cooldownDuration) ? cooldownDuration : "session",
            reason: fbErrText.slice(0, 240),
          });
        }
      }

      throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
    }
  }

  private async invokeProviderTarget(
    target: LLMFallbackProviderConfig & { model: string },
    request: LLMGenerateRequest,
    startTime: number,
    isPrimary: boolean
  ): Promise<LLMGenerateResponse> {
    if (!isUsableApiKey(target.apiKey)) {
      throw new Error(
        `Chưa cấu hình API Key cho provider '${target.provider}' trong file .env (hoặc chạy kèm cờ --mock để test offline).`
      );
    }

    if (target.provider === "gemini") {
      return this.generateGemini(request, startTime, target.apiKey, target.model, isPrimary);
    }

    if (
      target.provider === "openai" ||
      target.provider === "openrouter" ||
      target.provider === "groq"
    ) {
      return this.generateOpenAICompatible(
        request,
        startTime,
        { ...target, provider: target.provider },
        isPrimary
      );
    }

    throw new Error(`LLM_PROVIDER không hợp lệ: ${String(target.provider)}`);
  }

  private async generateGemini(
    request: LLMGenerateRequest,
    startTime: number,
    apiKey: string,
    initialModel: string,
    isPrimary: boolean
  ): Promise<LLMGenerateResponse> {
    const ai = new GoogleGenAI({ apiKey });
    const candidateModels: string[] = [];
    if (!this.unavailableModels.has(initialModel)) {
      candidateModels.push(initialModel);
    }
    let discoveredFallbacks = false;
    let lastError: unknown;

    // Nếu model đang hoạt động đã bị đánh dấu 404 trước đó -> tìm model khả dụng ngay
    if (candidateModels.length === 0) {
      discoveredFallbacks = true;
      const fallbacks = await discoverAvailableGeminiFlashModels(
        apiKey,
        initialModel,
        this.unavailableModels
      );
      candidateModels.push(...(fallbacks.length > 0 ? fallbacks : [initialModel]));
    }

    for (let mIdx = 0; mIdx < candidateModels.length; mIdx++) {
      const targetModel = candidateModels[mIdx];
      if (!targetModel || this.unavailableModels.has(targetModel)) continue;
      const maxAttempts = 2;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          const result = await this.runGeminiConversation(ai, targetModel, request, startTime);
          if (isPrimary && targetModel !== this.activeModel) {
            logger.info("Switched active Gemini model due to overload/availability", {
              previous_model: this.activeModel,
              active_model: targetModel,
            });
            this.activeModel = targetModel;
          }
          return result;
        } catch (err) {
          lastError = err;
          const errText = err instanceof Error ? err.message : String(err);
          const isRateLimited =
            /"code":\s*429|\b429\b|RESOURCE_EXHAUSTED|rate[_\s-]?limit|too many requests/i.test(
              errText
            );
          if (isRateLimited) {
            this.onRateLimit?.({
              provider: "gemini",
              model: targetModel,
              status: 429,
              reason: errText,
            });
          }
          const isOverloadedOrRateLimited =
            isRateLimited ||
            /"code":\s*503|UNAVAILABLE|high demand|abort|timed?\s*out|deadline/i.test(errText);
          const isModelNotFound =
            /"code":\s*404|NOT_FOUND|no longer available/i.test(errText);

          if (isModelNotFound) {
            // Đưa ngay model trả 404 (vd gemini-2.5-flash-lite đã ngừng cấp) vào blacklist của phiên
            this.unavailableModels.add(targetModel);
          }

          if (isOverloadedOrRateLimited && attempt < maxAttempts) {
            const delayMs = attempt * 4000;
            logger.warn("Gemini server busy (503/429), retrying automatically", {
              model: targetModel,
              retry_in_seconds: delayMs / 1000,
            });
            await sleep(delayMs);
            continue;
          }

          if ((isOverloadedOrRateLimited || isModelNotFound) && !discoveredFallbacks) {
            discoveredFallbacks = true;
            const fallbacks = await discoverAvailableGeminiFlashModels(
              apiKey,
              targetModel,
              this.unavailableModels
            );
            const freshFallbacks = fallbacks.filter((m) => !candidateModels.includes(m));
            if (freshFallbacks.length > 0) {
              logger.warn("Switching to fallback Gemini models", {
                from_model: targetModel,
                candidates: freshFallbacks,
              });
              candidateModels.push(...freshFallbacks);
            }
          }
          break;
        }
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private async runGeminiConversation(
    ai: GoogleGenAI,
    targetModel: string,
    request: LLMGenerateRequest,
    startTime: number
  ): Promise<LLMGenerateResponse> {
    const toolCtx = request.toolContext;
    const toolCallsLog: ToolCallLogEntry[] = [];
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;

    const activeJsonSchema = request.responseJsonSchema ?? AI_DOCUMENT_JSON_SCHEMA;
    const isNodeBatchSchema = Boolean(request.responseJsonSchema);

    // Nếu không bật toolContext, gọi thẳng 1 lượt với Structured Output như cũ
    if (!toolCtx) {
      const res = await ai.models.generateContent({
        model: targetModel,
        contents: request.userPrompt,
        config: {
          systemInstruction: request.systemPrompt,
          temperature: this.temperature,
          httpOptions: { timeout: resolveLlmTimeoutMs(60_000) },
          ...(request.expectJsonSchema
            ? {
                responseMimeType: "application/json",
                responseJsonSchema: activeJsonSchema,
              }
            : {}),
        },
      });

      const rawText = res.text ?? "";
      const promptTokens =
        res.usageMetadata?.promptTokenCount ?? estimateTokens(request.userPrompt);
      const completionTokens =
        res.usageMetadata?.candidatesTokenCount ?? estimateTokens(rawText);

      return {
        rawText,
        usage: {
          promptTokens,
          completionTokens,
          totalTokens: promptTokens + completionTokens,
        },
        latencyMs: Date.now() - startTime,
        provider: "gemini",
        model: targetModel,
        toolCallsCount: 0,
        toolCallsLog: [],
      };
    }

    // Có bật Tool Calling (lọc theo allowedTools nếu chỉ định, mặc định đủ 3 công cụ)
    const maxToolRounds = toolCtx.maxToolRounds ?? 10;
    const geminiTools = getHarnessGeminiTools(toolCtx.allowedTools);
    const contents: Content[] = [
      {
        role: "user",
        parts: [{ text: request.userPrompt }],
      },
    ];

    let latestText = "";

    for (let round = 0; round < maxToolRounds; round++) {
      const res = await ai.models.generateContent({
        model: targetModel,
        contents,
        config: {
          systemInstruction: request.systemPrompt,
          temperature: this.temperature,
          httpOptions: { timeout: resolveLlmTimeoutMs(60_000) },
          tools: [{ functionDeclarations: geminiTools }],
        },
      });

      totalPromptTokens +=
        res.usageMetadata?.promptTokenCount ?? estimateTokens(request.userPrompt);
      totalCompletionTokens +=
        res.usageMetadata?.candidatesTokenCount ?? estimateTokens(res.text ?? "");

      const calls = res.functionCalls ?? [];
      if (calls.length === 0) {
        latestText = res.text ?? "";
        break;
      }

      const modelContent = res.candidates?.[0]?.content;
      if (modelContent) {
        contents.push(modelContent);
      }

      const responseParts: Part[] = [];
      for (const call of calls) {
        const fnName = call.name ?? "unknown_tool";
        const fnArgs = (call.args ?? {}) as Record<string, unknown>;
        toolCallsLog.push({ name: fnName, args: fnArgs });

        logger.info("AI Harness executing tool call", {
          tool: fnName,
          args: fnArgs,
        });

        const output = await executeHarnessTool(fnName, fnArgs, toolCtx);
        responseParts.push(
          createPartFromFunctionResponse(call.id ?? fnName, fnName, { result: output })
        );
      }

      contents.push({
        role: "user",
        parts: responseParts,
      });
    }

    // Nếu cần đảm bảo đầu ra khớp chặt JSON Schema sau khi gọi tool xong:
    if (request.expectJsonSchema && !isValidStructuredDocumentJson(latestText, isNodeBatchSchema)) {
      // Chỉ giữ lại latestText vào hội thoại nếu đã thực sự có vòng gọi tool;
      // khi chưa gọi tool nào (toolCallsLog rỗng), tránh nhồi lặp nguyên bản nháp sai định dạng gây tốn prompt token.
      if (toolCallsLog.length > 0 && latestText.trim()) {
        contents.push({
          role: "model",
          parts: [{ text: latestText }],
        });
      }
      contents.push({
        role: "user",
        parts: [
          {
            text: isNodeBatchSchema
              ? 'Xuất kết quả cuối cùng đúng JSON Schema: { "items": [{ "node_id", "title", "summary", "specs": [{ "key", "value" }], "markdown", "mermaid_diagram" }] }.'
              : 'Xuất kết quả cuối cùng đúng JSON Schema: { "title", "specs": [{ "key", "value" }], "markdown", "mermaid_diagram", "source_node_ids" }.',
          },
        ],
      });

      const finalRes = await ai.models.generateContent({
        model: targetModel,
        contents,
        config: {
          systemInstruction: request.systemPrompt,
          temperature: this.temperature,
          httpOptions: { timeout: resolveLlmTimeoutMs(60_000) },
          responseMimeType: "application/json",
          responseJsonSchema: activeJsonSchema,
        },
      });

      latestText = finalRes.text ?? latestText;
      totalPromptTokens +=
        finalRes.usageMetadata?.promptTokenCount ?? estimateTokens(latestText);
      totalCompletionTokens +=
        finalRes.usageMetadata?.candidatesTokenCount ?? estimateTokens(latestText);
    }

    return {
      rawText: latestText,
      usage: {
        promptTokens: totalPromptTokens,
        completionTokens: totalCompletionTokens,
        totalTokens: totalPromptTokens + totalCompletionTokens,
      },
      latencyMs: Date.now() - startTime,
      provider: "gemini",
      model: targetModel,
      toolCallsCount: toolCallsLog.length,
      toolCallsLog,
    };
  }

  /**
   * Gọi các nhà cung cấp chuẩn OpenAI Chat Completions (`openai`, `openrouter`, `groq`, DeepSeek, Mistral...):
   * - Tự trượt qua `fallbackModels` nội bộ của hãng khi gặp 404/429/503.
   * - Tự gỡ `response_format: { type: "json_object" }` khi model `:free` báo HTTP 400 không hỗ trợ JSON mode.
   */
  private async generateOpenAICompatible(
    request: LLMGenerateRequest,
    startTime: number,
    target: Omit<LLMFallbackProviderConfig, "provider"> & {
      provider: Exclude<LLMProviderName, "mock" | "gemini">;
      model: string;
    },
    isPrimary: boolean
  ): Promise<LLMGenerateResponse> {
    const rawBase = target.baseUrl || resolveDefaultBaseUrlForProvider(target.provider);
    const endpointBase = normalizeSafeProviderBaseUrl(rawBase);
    const extraHeaders = buildExtraHeadersForProvider(target.provider);
    const candidateModels = Array.from(
      new Set([target.model, ...(target.fallbackModels ?? [])])
    ).filter((m) => !this.unavailableModels.has(`${target.provider}:${m}`));

    const effectiveModels =
      candidateModels.length > 0 ? candidateModels : [target.model];
    let lastError: unknown;

    for (let idx = 0; idx < effectiveModels.length; idx++) {
      const modelName = effectiveModels[idx]!;
      try {
        const result = await this.runOpenAICompatibleConversation(
          request,
          startTime,
          target.provider,
          endpointBase,
          target.apiKey,
          modelName,
          extraHeaders
        );
        if (isPrimary && modelName !== this.activeModel) {
          logger.info("Switched active OpenAI-compatible model due to overload/availability", {
            provider: target.provider,
            previous_model: this.activeModel,
            active_model: modelName,
          });
          this.activeModel = modelName;
        }
        return result;
      } catch (err) {
        lastError = err;
        const errText = err instanceof Error ? err.message : String(err);
        const isNotFound = /\bHTTP\s+404\b|NOT_FOUND|No endpoints found/i.test(errText);
        if (isNotFound) {
          this.unavailableModels.add(`${target.provider}:${modelName}`);
        }
        const canTryNextModel =
          idx < effectiveModels.length - 1 &&
          (isNotFound ||
            /\bHTTP\s+(429|500|502|503|504)\b|rate[_\s-]?limit|overloaded|timed?\s*out|abort/i.test(
              errText
            ));
        if (canTryNextModel) {
          logger.warn("Switching to next fallback model within provider", {
            provider: target.provider,
            from_model: modelName,
            to_model: effectiveModels[idx + 1],
            reason: errText.slice(0, 200),
          });
          continue;
        }
        throw err;
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private async runOpenAICompatibleConversation(
    request: LLMGenerateRequest,
    startTime: number,
    provider: Exclude<LLMProviderName, "mock" | "gemini">,
    endpointBase: string,
    apiKey: string,
    modelName: string,
    extraHeaders: Record<string, string>
  ): Promise<LLMGenerateResponse> {
    const toolCtx = request.toolContext;
    const toolCallsLog: ToolCallLogEntry[] = [];
    let totalPromptTokens = 0;
    let totalCompletionTokens = 0;
    const jsonModeKey = `${provider}:${modelName}`;

    type OpenAIMessage =
      | { role: "system" | "user"; content: string }
      | {
          role: "assistant";
          content?: string | null;
          tool_calls?: Array<{
            id: string;
            type: "function";
            function: { name: string; arguments: string };
          }>;
        }
      | { role: "tool"; tool_call_id: string; content: string };

    const messages: OpenAIMessage[] = [
      { role: "system", content: request.systemPrompt },
      { role: "user", content: request.userPrompt },
    ];

    const sendChatRequest = async (
      payload: Record<string, unknown>
    ): Promise<Response> => {
      const wantJsonMode =
        "response_format" in payload && !this.modelsWithoutJsonObjectMode.has(jsonModeKey);
      const bodyToSend = wantJsonMode
        ? payload
        : (() => {
            const copy = { ...payload };
            delete copy.response_format;
            return copy;
          })();

      const emitRateLimit = (reason: string) =>
        this.onRateLimit?.({
          provider,
          model: modelName,
          status: 429,
          reason,
        });

      try {
        return await fetchOpenAIWithRetry(
          `${endpointBase}/chat/completions`,
          apiKey,
          bodyToSend,
          3,
          extraHeaders,
          provider,
          emitRateLimit
        );
      } catch (err) {
        const errText = err instanceof Error ? err.message : String(err);
        if (wantJsonMode && isResponseFormatUnsupportedError(errText)) {
          this.modelsWithoutJsonObjectMode.add(jsonModeKey);
          logger.warn("Provider model does not support response_format=json_object; retrying without it", {
            provider,
            model: modelName,
          });
          const fallbackPayload = { ...payload };
          delete fallbackPayload.response_format;
          return fetchOpenAIWithRetry(
            `${endpointBase}/chat/completions`,
            apiKey,
            fallbackPayload,
            2,
            extraHeaders,
            provider,
            emitRateLimit
          );
        }
        throw err;
      }
    };

    const maxRounds = toolCtx ? Math.max(2, (toolCtx.maxToolRounds ?? 5) + 1) : 1;
    const openAITools = toolCtx ? getHarnessOpenAITools(toolCtx.allowedTools) : [];
    let rawText = "";

    for (let round = 0; round < maxRounds; round++) {
      const isLastRound = round === maxRounds - 1;
      const includeTools = Boolean(toolCtx) && openAITools.length > 0 && !isLastRound;

      const resp = await sendChatRequest({
        model: modelName,
        temperature: this.temperature,
        messages,
        ...(includeTools ? { tools: openAITools } : {}),
        ...(!includeTools && request.expectJsonSchema
          ? { response_format: { type: "json_object" } }
          : {}),
      });

      const completion = (await resp.json()) as {
        choices?: Array<{
          message?: {
            content?: string | null;
            tool_calls?: Array<{
              id: string;
              type: "function";
              function: { name: string; arguments: string };
            }>;
          };
        }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };

      const msg = completion.choices?.[0]?.message;
      const content = msg?.content ?? "";
      totalPromptTokens +=
        completion.usage?.prompt_tokens ?? estimateTokens(request.userPrompt);
      totalCompletionTokens +=
        completion.usage?.completion_tokens ?? estimateTokens(content);

      const toolCalls = msg?.tool_calls ?? [];
      if (!toolCtx || toolCalls.length === 0) {
        rawText = content;
        break;
      }

      messages.push({
        role: "assistant",
        content: msg?.content ?? null,
        tool_calls: toolCalls,
      });

      for (const tc of toolCalls) {
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = JSON.parse(tc.function.arguments || "{}") as Record<string, unknown>;
        } catch {
          parsedArgs = {};
        }

        toolCallsLog.push({ name: tc.function.name, args: parsedArgs });
        logger.info("AI Harness executing OpenAI-compatible tool call", {
          provider,
          tool: tc.function.name,
          args: parsedArgs,
        });

        const toolResult = await executeHarnessTool(tc.function.name, parsedArgs, toolCtx);
        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify(toolResult),
        });
      }
    }

    const isNodeBatchSchema = Boolean(request.responseJsonSchema);
    if (
      toolCtx &&
      request.expectJsonSchema &&
      !isValidStructuredDocumentJson(rawText, isNodeBatchSchema)
    ) {
      if (rawText.trim()) {
        messages.push({ role: "assistant", content: rawText });
      }
      messages.push({
        role: "user",
        content: isNodeBatchSchema
          ? 'Xuất kết quả cuối cùng đúng JSON Schema: { "items": [{ "node_id", "title", "summary", "specs": [{ "key", "value" }], "markdown", "mermaid_diagram" }] }.'
          : 'Xuất kết quả cuối cùng đúng JSON Schema: { "title", "specs": [{ "key", "value" }], "markdown", "mermaid_diagram", "source_node_ids" }.',
      });
      const finalResp = await sendChatRequest({
        model: modelName,
        temperature: this.temperature,
        messages,
        response_format: { type: "json_object" },
      });
      const finalJson = (await finalResp.json()) as {
        choices?: Array<{ message?: { content?: string | null } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      rawText = finalJson.choices?.[0]?.message?.content ?? rawText;
      totalPromptTokens += finalJson.usage?.prompt_tokens ?? 0;
      totalCompletionTokens += finalJson.usage?.completion_tokens ?? 0;
    }

    return {
      rawText,
      usage: {
        promptTokens: totalPromptTokens,
        completionTokens: totalCompletionTokens,
        totalTokens: totalPromptTokens + totalCompletionTokens,
      },
      latencyMs: Date.now() - startTime,
      provider,
      model: modelName,
      toolCallsCount: toolCallsLog.length,
      toolCallsLog,
    };
  }

  private async generateMock(
    request: LLMGenerateRequest,
    startTime: number
  ): Promise<LLMGenerateResponse> {
    const ctx = request.mockContext;
    const filePath = ctx?.filePath ?? "src/sample.ts";
    const nodes: CodeMapNode[] = ctx?.codeMap ?? [];
    const fileNodes = nodes.filter((n) => n.file_path === filePath);
    const activeNodes = fileNodes.length > 0 ? fileNodes : nodes.slice(0, 5);
    const primaryNames = activeNodes.map((n) => `\`${n.name}\``).join(", ") || "`main`";
    const firstNode = activeNodes[0];
    const firstNodeName = firstNode?.name ?? "handle";
    const toolCallsLog: ToolCallLogEntry[] = [];

    let rawText: string;

    if (ctx?.mode === "node_batch") {
      // Giả lập phản hồi JSON mảng 1-1 cho từng node_id trong lô (phục vụ kiểm thử offline chế độ DOC_GRANULARITY=node)
      const targetNodes = nodes.length > 0 ? nodes : activeNodes;
      const items = targetNodes.map((node) => {
        const callNames = node.calls
          .map((cid) => request.toolContext?.codeMap.find((x) => x.node_id === cid)?.name)
          .filter((name): name is string => Boolean(name));
        const callDesc =
          callNames.length > 0
            ? `Gọi tới ${callNames.map((n) => `\`${n}\``).join(", ")}.`
            : "Thực thi xử lý nội bộ và trả kết quả trực tiếp.";
        const promptRequiresMermaid = new RegExp(
          `"node_id"\\s*:\\s*"${node.node_id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"[\\s\\S]{0,400}"require_mermaid"\\s*:\\s*true`
        ).test(request.userPrompt);
        const mermaidDiagram =
          node.calls.length >= 2 || promptRequiresMermaid
            ? buildCleanMockMermaid([
                node,
                ...(request.toolContext?.codeMap.filter((x) => node.calls.includes(x.node_id)) ?? []),
              ])
            : null;

        return {
          node_id: node.node_id,
          title: `${node.name} — Xử lý trong ${node.file_path}`,
          summary: `Hàm ${node.name} (${node.file_path}, dòng ${node.start_line}–${node.end_line}). ${callDesc}`,
          specs: [
            {
              key: "Mục đích",
              value: `Thực hiện tác vụ \`${node.name}\` tại tệp ${node.file_path} (dòng ${node.start_line}–${node.end_line}).`,
            },
            {
              key: "Luồng xử lý & Gọi hàm",
              value: callDesc,
            },
          ],
          markdown: [
            `## \`${node.name}\``,
            "",
            `- **Tệp nguồn:** ${node.file_path} (dòng ${node.start_line}–${node.end_line})`,
            `- **Mô tả:** Hàm \`${node.name}\` xử lý nghiệp vụ cốt lõi. ${callDesc}`,
          ].join("\n"),
          mermaid_diagram: mermaidDiagram,
        };
      });

      rawText = JSON.stringify({ items }, null, 2);
    } else if (!request.expectJsonSchema || ctx?.mode === "v1_raw") {
      const hasHallucination = filePath.length % 2 === 0;
      const hallucinatedNote = hasHallucination
        ? "\n- Sau khi xử lý xong, hàm tự động gọi `AuditLogger.recordCloudEvent` và `CacheManager.invalidateTaskCache` để đồng bộ trạng thái."
        : "";

      const brokenMermaid = hasHallucination
        ? [
            "flowchart TD",
            `  Req[Nhận Request từ Client (${filePath})] --> Handler[Xử lý nghiệp vụ (${firstNodeName})]`,
            "  Handler --> DB: Lưu dữ liệu xuống Cloud",
          ].join("\n")
        : [
            "sequenceDiagram",
            "  participant Client",
            "  participant Module",
            `  Client->>Module: Gọi ${firstNodeName}`,
            "  Module-->>Client: Trả kết quả JSON",
          ].join("\n");

      rawText = [
        `# Tài liệu file \`${filePath}\``,
        "",
        "## Tổng quan",
        `File \`${filePath}\` chịu trách nhiệm xử lý các tác vụ cốt lõi thông qua ${primaryNames}.${hallucinatedNote}`,
        "",
        "```mermaid",
        brokenMermaid,
        "```",
      ].join("\n");
    } else {
      const retryAttempt = ctx?.retryAttempt ?? 0;
      const nodeIds = activeNodes.map((n) => n.node_id);

      // Thực thi thật các công cụ tra cứu được phép trong toolContext để kiểm chứng toàn trình
      if (request.toolContext && firstNode) {
        const allowList = request.toolContext.allowedTools;
        const canUseTool = (name: string) =>
          !allowList || allowList.length === 0 || allowList.includes(name);
        const prepackedIds = request.toolContext.prepackedNodeIds;

        let targetToRead: string | undefined;
        if (canUseTool("xem_ham_lien_quan")) {
          const relArgs = { node_id: firstNode.node_id };
          toolCallsLog.push({ name: "xem_ham_lien_quan", args: relArgs });
          const relOut = await executeHarnessTool("xem_ham_lien_quan", relArgs, request.toolContext);
          const crossTarget = (
            (relOut.callsTo as CodeMapNode[] | undefined) ?? []
          ).find((target) => target.file_path !== filePath);
          targetToRead = crossTarget?.node_id ?? firstNode.node_id;
        } else if (prepackedIds && prepackedIds.size > 0) {
          // Chế độ Hybrid: chỉ đọc tối đa 1 hàm NGOÀI module (chưa có trong prepackedNodeIds)
          const externalId = activeNodes
            .flatMap((n) => n.calls)
            .find((cid) => !prepackedIds.has(cid));
          targetToRead = externalId;
        } else {
          targetToRead = firstNode.node_id;
        }

        if (canUseTool("doc_ma_nguon_ham") && targetToRead) {
          const readArgs = prepackedIds
            ? { node_ids: [targetToRead] }
            : { node_id: targetToRead };
          toolCallsLog.push({ name: "doc_ma_nguon_ham", args: readArgs });
          await executeHarnessTool("doc_ma_nguon_ham", readArgs, request.toolContext);
        }
      }

      const mermaidDiagram =
        retryAttempt === 0 && filePath.toLowerCase().includes("auth")
          ? `flowchart TD\n  Start[Tiếp nhận yêu cầu (${firstNodeName})] --> Done["Hoàn tất"]`
          : buildCleanMockMermaid(activeNodes);

      const canCheckMermaid =
        !request.toolContext?.allowedTools ||
        request.toolContext.allowedTools.length === 0 ||
        request.toolContext.allowedTools.includes("kiem_tra_cu_phap_so_do");
      if (request.toolContext && retryAttempt > 0 && canCheckMermaid) {
        const checkArgs = { mermaid_code: mermaidDiagram };
        toolCallsLog.push({ name: "kiem_tra_cu_phap_so_do", args: checkArgs });
        await executeHarnessTool("kiem_tra_cu_phap_so_do", checkArgs, request.toolContext);
      }

      const fnDetailText = activeNodes
        .map((n) => {
          const callTargets = n.calls
            .map((cid) => nodes.find((x) => x.node_id === cid)?.name)
            .filter((name): name is string => Boolean(name));
          const callDesc =
            callTargets.length > 0
              ? `gọi tiếp tới ${callTargets.map((c) => `\`${c}\``).join(", ")}`
              : "thực thi xử lý cục bộ và trả kết quả";
          return `\`${n.name}\` (dòng ${n.start_line}–${n.end_line}, ${callDesc})`;
        })
        .join("; ");

      const specs = [
        {
          key: "Mục đích & Vai trò",
          value: `Thành phần \`${filePath}\` đảm nhận xử lý nghiệp vụ và điều phối dữ liệu thông qua ${primaryNames}.`,
        },
        {
          key: "Giao diện & Tham số (Inputs/Outputs)",
          value: `Tiếp nhận đầu vào qua các hàm thành phần ${primaryNames} và trả về dữ liệu chuẩn hóa theo hợp đồng của module.`,
        },
        {
          key: "Đặc tả chi tiết từng hàm",
          value: fnDetailText || `Khởi tạo cấu trúc cho \`${filePath}\`.`,
        },
        {
          key: "Luồng gọi hàm & Phụ thuộc",
          value: `Liên kết chặt chẽ giữa các hàm trong bản đồ mã nguồn (${primaryNames}) để đảm bảo tính nhất quán dữ liệu.`,
        },
        {
          key: "Kiểm tra hợp lệ & Xử lý lỗi",
          value: `Kiểm tra điều kiện đầu vào trước khi thực thi trong ${primaryNames} và trả trạng thái an toàn khi phát sinh ngoại lệ.`,
        },
      ];

      const bulletList = activeNodes
        .map(
          (n) =>
            `- \`${n.name}\` (dòng ${n.start_line}–${n.end_line}): Thực thi nghiệp vụ chính trong \`${n.file_path}\`.`
        )
        .join("\n");

      rawText = JSON.stringify(
        {
          title: `Tài liệu kỹ thuật — ${filePath}`,
          specs,
          markdown: [
            `## Tổng quan thành phần \`${filePath}\``,
            "",
            specs.map((s) => `- **${s.key}:** ${s.value}`).join("\n"),
            "",
            "## Danh sách hàm & phương thức",
            bulletList || `- Thành phần khởi tạo tại \`${filePath}\`.`,
          ].join("\n"),
          mermaid_diagram: mermaidDiagram,
          source_node_ids: nodeIds,
        },
        null,
        2
      );
    }

    const promptTokens = estimateTokens(request.systemPrompt + request.userPrompt);
    const completionTokens = estimateTokens(rawText);

    return {
      rawText,
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens,
      },
      latencyMs: Math.max(1, Date.now() - startTime),
      provider: "mock",
      model: "mock-simulator-v3",
      toolCallsCount: toolCallsLog.length,
      toolCallsLog,
    };
  }
}

function isValidStructuredDocumentJson(raw: string, isNodeBatch = false): boolean {
  if (!raw.trim()) return false;
  const unwrapped = raw
    .trim()
    .replace(/^```(?:json)?\s*\r?\n?/i, "")
    .replace(/\r?\n?```\s*$/i, "")
    .trim();

  const tryParse = (candidate: string): boolean => {
    try {
      const parsed: unknown = JSON.parse(candidate);
      return isNodeBatch
        ? AINodeBatchOutputSchema.safeParse(parsed).success
        : AIDocumentOutputSchema.safeParse(parsed).success;
    } catch {
      return false;
    }
  };

  if (tryParse(unwrapped)) return true;

  // Hỗ trợ trường hợp Gemini/OpenAI chèn 1 câu dẫn ngắn quanh đối tượng JSON hợp lệ (tránh tốn thêm lượt 2 thừa)
  const firstBrace = unwrapped.indexOf("{");
  const lastBrace = unwrapped.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    return tryParse(unwrapped.slice(firstBrace, lastBrace + 1));
  }
  return false;
}

function buildCleanMockMermaid(nodes: CodeMapNode[]): string {
  if (nodes.length === 0) {
    return 'flowchart TD\n  Entry["Khởi tạo module"] --> Ready["Sẵn sàng xử lý"]';
  }
  const byId = new Map(nodes.map((n) => [n.node_id, n]));
  const edgeLines: string[] = [];

  for (const node of nodes) {
    for (const targetId of node.calls) {
      const target = byId.get(targetId);
      if (!target) continue;
      const fromLabel = node.name.replace(/"/g, "'");
      const toLabel = target.name.replace(/"/g, "'");
      edgeLines.push(`  ${node.node_id}["${fromLabel}"] --> ${target.node_id}["${toLabel}"]`);
    }
  }

  if (edgeLines.length > 0) {
    return ["flowchart LR", ...edgeLines.slice(0, 20)].join("\n");
  }

  const lines = ["flowchart TD", '  Client["Client / Caller"]'];
  nodes.forEach((node, idx) => {
    const safeId = `N${idx + 1}`;
    const safeLabel = node.name.replace(/"/g, "'");
    lines.push(`  ${safeId}["${safeLabel}"]`);
    if (idx === 0) {
      lines.push(`  Client --> ${safeId}`);
    } else {
      lines.push(`  N${idx} --> ${safeId}`);
    }
  });
  return lines.join("\n");
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function resolveLlmTimeoutMs(defaultMs: number): number {
  const raw = Number(process.env.LLM_TIMEOUT_MS);
  if (!Number.isFinite(raw) || raw <= 0) return defaultMs;
  return Math.min(300_000, Math.max(10_000, Math.floor(raw)));
}

async function fetchOpenAIWithRetry(
  url: string,
  apiKey: string,
  bodyPayload: Record<string, unknown>,
  maxAttempts = 3,
  extraHeaders: Record<string, string> = {},
  providerLabel = "openai",
  onRateLimit?: (reason: string) => void
): Promise<Response> {
  const retryableStatuses = new Set([429, 502, 503, 504]);
  const timeoutMs = resolveLlmTimeoutMs(120_000);
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const resp = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
          ...extraHeaders,
        },
        body: JSON.stringify(bodyPayload),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (resp.ok) {
        return resp;
      }

      const errBody = await resp.text();
      if (resp.status === 429) {
        onRateLimit?.(`${providerLabel.toUpperCase()} HTTP 429: ${errBody.slice(0, 200)}`);
      }
      if (retryableStatuses.has(resp.status) && attempt < maxAttempts) {
        const retryAfterHeader = resp.headers.get("retry-after")?.trim();
        const parsedSeconds =
          retryAfterHeader && /^\d+(\.\d+)?$/.test(retryAfterHeader)
            ? Number(retryAfterHeader)
            : NaN;
        const delayMs = Number.isFinite(parsedSeconds)
          ? Math.min(20_000, Math.max(1000, Math.ceil(parsedSeconds * 1000)))
          : resp.status === 429
            ? attempt * 4000
            : attempt * 3000;

        logger.warn("OpenAI-compatible provider rate-limited or busy, retrying", {
          provider: providerLabel,
          status: resp.status,
          retry_in_ms: delayMs,
          attempt,
          max_attempts: maxAttempts,
        });
        await sleep(delayMs);
        continue;
      }

      throw new Error(`${providerLabel.toUpperCase()} HTTP ${resp.status}: ${errBody}`);
    } catch (err) {
      lastError = err;
      const errText = err instanceof Error ? err.message : String(err);
      const isHttpPermanent = /^[A-Z0-9_-]+\s+HTTP\s+(?!429|502|503|504)\d{3}:/.test(errText);
      const isRetryableNetwork =
        !isHttpPermanent &&
        (/abort|timed?\s*out|fetch failed|network|ECONNRESET|ETIMEDOUT|429|502|503|504/i.test(
          errText
        ) ||
          (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")));

      if (isRetryableNetwork && attempt < maxAttempts) {
        const delayMs = attempt * 3000;
        logger.warn("OpenAI-compatible provider transient network error, retrying", {
          provider: providerLabel,
          reason: errText,
          retry_in_ms: delayMs,
          attempt,
          max_attempts: maxAttempts,
        });
        await sleep(delayMs);
        continue;
      }
      throw err instanceof Error ? err : new Error(errText);
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Chọn tối đa 4 model Gemini fallback đa dạng dòng (kết hợp cả `flash-lite` và `flash` tiêu chuẩn)
 * để tránh tình trạng cả 4 ứng viên đều thuộc cụm `flash-lite` đang quá tải 503/429 hoặc dính model 404.
 */
export function selectDiverseGeminiFallbackModels(
  availableModelIds: string[],
  currentModel: string,
  unavailableModels: ReadonlySet<string> = new Set(),
  limit = 4
): string[] {
  const eligible = Array.from(new Set(availableModelIds)).filter(
    (id) =>
      id.startsWith("gemini-") &&
      id !== currentModel &&
      !unavailableModels.has(id) &&
      !/tts|image|vision|embedding|aqa|robotics|computer-use|live/i.test(id) &&
      /flash|pro/i.test(id)
  );

  const flashLite = eligible
    .filter((id) => id.includes("flash-lite"))
    .sort((a, b) => b.localeCompare(a));
  const standardFlash = eligible
    .filter((id) => id.includes("flash") && !id.includes("flash-lite"))
    .sort((a, b) => b.localeCompare(a));
  const proModels = eligible
    .filter((id) => !id.includes("flash"))
    .sort((a, b) => b.localeCompare(a));

  const picked: string[] = [];
  const pushUnique = (items: string[], maxCount: number) => {
    let added = 0;
    for (const item of items) {
      if (picked.length >= limit || added >= maxCount) break;
      if (!picked.includes(item)) {
        picked.push(item);
        added += 1;
      }
    }
  };

  // Khi model hiện tại là flash-lite bị 503/429 -> ưu tiên 1 flash-lite mới nhất + 2 flash chuẩn + 1 dự phòng
  // Khi model hiện tại là flash chuẩn -> ưu tiên 2 flash chuẩn + 2 flash-lite
  if (currentModel.includes("flash-lite")) {
    pushUnique(flashLite, 1);
    pushUnique(standardFlash, 2);
    pushUnique(flashLite, 2);
    pushUnique(proModels, 1);
  } else {
    pushUnique(standardFlash, 2);
    pushUnique(flashLite, 2);
    pushUnique(proModels, 1);
  }

  // Lấp đầy slot còn trống nếu nguồn nào ít model
  pushUnique([...standardFlash, ...flashLite, ...proModels], limit);
  return picked.slice(0, limit);
}

async function discoverAvailableGeminiFlashModels(
  apiKey: string,
  excludeModel: string,
  unavailableModels: ReadonlySet<string> = new Set()
): Promise<string[]> {
  try {
    const resp = await fetch("https://generativelanguage.googleapis.com/v1beta/models", {
      headers: { "x-goog-api-key": apiKey },
      signal: AbortSignal.timeout(10_000),
    });
    if (!resp.ok) return [];

    const data = (await resp.json()) as {
      models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>;
    };

    const modelIds = (data.models ?? [])
      .filter((m) => (m.supportedGenerationMethods ?? []).includes("generateContent"))
      .map((m) => (m.name ?? "").replace(/^models\//, ""));

    return selectDiverseGeminiFallbackModels(modelIds, excludeModel, unavailableModels, 4);
  } catch {
    return [];
  }
}
