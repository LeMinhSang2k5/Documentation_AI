/**
 * CỔNG GIAO TIẾP DUY NHẤT (PUBLIC FACADE) CỦA TRỤ CỘT AI HARNESS
 * Các module trong src/api/ hoặc src/cli/ chỉ cần import từ "../ai_harness/index.js".
 */

export {
  LLMClient,
  normalizeSafeProviderBaseUrl,
  parseOpenAISseStream,
  type LLMClientConfig,
  type LLMFallbackProviderConfig,
  type LLMRateLimitEvent,
  type ParsedOpenAICompletion,
} from "./llmClient.js";
export {
  JobBudgetExceededError,
  MetricsTracker,
  type JobBudgetExceededReason,
  type RunSummaryMetrics,
} from "./metrics.js";
export {
  AI_DOCUMENT_JSON_SCHEMA,
  AI_NODE_BATCH_JSON_SCHEMA,
  AIDocumentOutputSchema,
  AINodeBatchOutputSchema,
  AINodeDocItemSchema,
  DocSpecItemSchema,
  LocalJobResultSchema,
  validateFinalJobOutput,
  type AIDocumentOutput,
  type AINodeBatchOutput,
  type AINodeDocItemOutput,
} from "./schema.js";
export {
  autoFixMermaidSyntax,
  createMermaidLiveUrl,
  kiem_tra_cu_phap_so_do,
  kiem_tra_cu_phap_so_do_chuan,
  stripMarkdownFence,
} from "./tools/checkMermaid.js";
export { doc_ma_nguon_ham, doc_nhieu_ma_nguon_ham } from "./tools/readSource.js";
export {
  xem_ham_lien_quan,
  type RelatedFunctionsResult,
} from "./tools/relatedFunctions.js";
export {
  executeHarnessTool,
  getHarnessGeminiTools,
  getHarnessOpenAITools,
  HARNESS_GEMINI_TOOL_DECLARATIONS,
  HARNESS_OPENAI_TOOLS,
  HARNESS_TOOL_SCHEMAS,
} from "./tools/toolRegistry.js";
export {
  buildCrossModuleOneHopIndex,
  DEFAULT_MODULE_HYBRID_PROMPT,
  DEFAULT_MODULE_PREPACK_PROMPT,
  DEFAULT_STRUCTURED_JSON_PROMPT,
  extractReferencedCodeSymbols,
  formatSpecsToMarkdownSection,
  generateDocumentWithSelfCheck,
  verifyDocument,
  type CrossModuleExternalEntry,
  type CrossModuleOneHopIndexResult,
} from "./verifier.js";
export {
  buildModuleDependencyEdges,
  buildStaticFallbackOverviewDoc,
  computeIncrementalOverviewDiffSummary,
  generateOverviewDocumentWithSelfCheck,
  patchOverviewDocumentWithSelfCheck,
  type IncrementalOverviewDiffSummary,
  type IncrementalOverviewPatchParams,
  type IncrementalOverviewPatchResult,
  type ModuleDependencyEdge,
  type OverviewGenerationParams,
  type OverviewGenerationResult,
} from "./overviewGenerator.js";
export {
  buildFeatureRollupDocs,
  buildNodeDocPath,
  buildUniqueNodeDocPaths,
  generateNodeDocsInBatches,
  groupBatchesIntoTopologicalWaves,
  planTopologicalNodeBatches,
  SHORT_TIER_NODE_BATCH_PROMPT,
  type NodeBatchGenerationParams,
  type NodeBatchGenerationResult,
  type NodeBatchProgressUpdate,
  type NodeBatchTier,
  type NodeDocCheckRecord,
  type PlanNodeBatchesOptions,
  type PlannedNodeBatch,
} from "./nodeBatchGenerator.js";
export {
  detectOutputPromptLeakage,
  detectPromptInjectionPatterns,
  sanitizeDocItemOutput,
  sanitizeMarkdownOutput,
  sanitizeUntrustedSourceCode,
  wrapUntrustedSourceCode,
  type PromptInjectionScanResult,
  type UntrustedSourceMeta,
} from "./promptGuard.js";
export {
  AimdConcurrencyController,
  DEFAULT_AIMD_RECOVERY_SUCCESS_STREAK,
  DEFAULT_LLM_MIN_START_GAP_MS,
  DEFAULT_LLM_TARGET_RPM,
  DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  resolveAimdRecoveryStreak,
  resolveLlmMinStartGapMs,
  resolveLlmTargetRpm,
  RpmTokenBucket,
  type AimdConcurrencyOptions,
  type RpmTokenBucketOptions,
} from "./ratePacer.js";
export {
  buildBookendChecklistSection,
  computeModelSafeBudget,
  CORE_MERMAID_OUTPUT_TOKENS,
  CORE_PLAIN_OUTPUT_TOKENS,
  DEFAULT_BATCH_MAX_CORE_NODES,
  DEFAULT_BATCH_MAX_INPUT_TOKENS,
  DEFAULT_BATCH_MAX_MERMAIDS,
  DEFAULT_BATCH_MAX_OUTPUT_TOKENS,
  DEFAULT_BATCH_MAX_SHORT_NODES,
  DEFAULT_MAX_AUTO_SPLIT_DEPTH,
  detectBatchOverflowOrTruncation,
  estimateNodeTokenCost,
  estimateTextTokens,
  isReasoningOrThinkingModel,
  NODE_PROMPT_OVERHEAD_TOKENS,
  orderNodesForUCurve,
  packNodesByTripleCapBudget,
  resolveNodeBatchBudgetConfig,
  SHORT_NODE_OUTPUT_TOKENS,
  THINKING_OUTPUT_MULTIPLIER,
  type ModelBudgetProfile,
  type NodeBatchBudgetConfig,
  type NodeTokenEstimate,
  type OverflowSplitSignal,
  type PackedNodeBatchSlice,
} from "./batchBudget.js";
export * from "./harnessTypes.js";
