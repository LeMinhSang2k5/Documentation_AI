import type { TokenUsage } from "./harnessTypes.js";

export type JobBudgetExceededReason = "JOB_EXECUTION_TIMEOUT" | "JOB_TOKEN_BUDGET_EXCEEDED";

/**
 * Lỗi Fail-Fast khi một job phân tích vượt trần thời gian (`JOB_TIMEOUT_MS`)
 * hoặc vượt ngân sách token (`MAX_TOKENS_PER_JOB`). Không được retry hay fallback sang static.
 */
export class JobBudgetExceededError extends Error {
  constructor(
    public readonly code: JobBudgetExceededReason,
    message: string
  ) {
    super(message);
    this.name = "JobBudgetExceededError";
  }
}

export interface RunSummaryMetrics {
  totalCalls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  totalHallucinatedSymbolsBeforeRetry: number;
  totalReferencedSymbolsBeforeRetry: number;
  hallucinationRateBeforePercent: number;
  totalHallucinatedSymbols: number;
  totalReferencedSymbols: number;
  hallucinationRatePercent: number;
  diagramsChecked: number;
  diagramsValidBeforeRetry: number;
  diagramsValidAfterRetry: number;
  mermaidSuccessBeforePercent: number;
  mermaidSuccessAfterPercent: number;
}

export class MetricsTracker {
  private calls = 0;
  private promptTokens = 0;
  private completionTokens = 0;
  private hallucinatedSymbolsBeforeRetry = 0;
  private referencedSymbolsBeforeRetry = 0;
  private hallucinatedSymbols = 0;
  private referencedSymbols = 0;
  private diagramsChecked = 0;
  private validBeforeRetry = 0;
  private validAfterRetry = 0;

  recordLLMUsage(usage: TokenUsage): void {
    this.calls += 1;
    this.promptTokens += usage.promptTokens;
    this.completionTokens += usage.completionTokens;
  }

  /** Tổng số token (prompt + completion) đã tiêu thụ trong job hiện tại. */
  getTotalTokens(): number {
    return this.promptTokens + this.completionTokens;
  }

  recordDocumentCheck(params: {
    hallucinatedBeforeRetryCount?: number;
    referencedBeforeRetryCount?: number;
    hallucinatedCount: number;
    referencedCount: number;
    validBeforeRetry: boolean;
    validAfterRetry: boolean;
    /** Mặc định true; đặt false cho tài liệu không yêu cầu sơ đồ (mermaid_diagram=null theo thiết kế) để không làm lệch mẫu số tỷ lệ Mermaid */
    hasDiagram?: boolean;
  }): void {
    this.hallucinatedSymbolsBeforeRetry +=
      params.hallucinatedBeforeRetryCount ?? params.hallucinatedCount;
    this.referencedSymbolsBeforeRetry +=
      params.referencedBeforeRetryCount ?? params.referencedCount;
    this.hallucinatedSymbols += params.hallucinatedCount;
    this.referencedSymbols += params.referencedCount;
    if (params.hasDiagram !== false) {
      this.diagramsChecked += 1;
      if (params.validBeforeRetry) this.validBeforeRetry += 1;
      if (params.validAfterRetry) this.validAfterRetry += 1;
    }
  }

  summarize(): RunSummaryMetrics {
    const totalTokens = this.promptTokens + this.completionTokens;
    const hallucinationRateBeforePercent =
      this.referencedSymbolsBeforeRetry > 0
        ? Number(
            (
              (this.hallucinatedSymbolsBeforeRetry / this.referencedSymbolsBeforeRetry) *
              100
            ).toFixed(2)
          )
        : 0;
    const hallucinationRatePercent =
      this.referencedSymbols > 0
        ? Number(((this.hallucinatedSymbols / this.referencedSymbols) * 100).toFixed(2))
        : 0;
    const mermaidSuccessBeforePercent =
      this.diagramsChecked > 0
        ? Number(((this.validBeforeRetry / this.diagramsChecked) * 100).toFixed(2))
        : 0;
    const mermaidSuccessAfterPercent =
      this.diagramsChecked > 0
        ? Number(((this.validAfterRetry / this.diagramsChecked) * 100).toFixed(2))
        : 0;

    return {
      totalCalls: this.calls,
      promptTokens: this.promptTokens,
      completionTokens: this.completionTokens,
      totalTokens,
      totalHallucinatedSymbolsBeforeRetry: this.hallucinatedSymbolsBeforeRetry,
      totalReferencedSymbolsBeforeRetry: this.referencedSymbolsBeforeRetry,
      hallucinationRateBeforePercent,
      totalHallucinatedSymbols: this.hallucinatedSymbols,
      totalReferencedSymbols: this.referencedSymbols,
      hallucinationRatePercent,
      diagramsChecked: this.diagramsChecked,
      diagramsValidBeforeRetry: this.validBeforeRetry,
      diagramsValidAfterRetry: this.validAfterRetry,
      mermaidSuccessBeforePercent,
      mermaidSuccessAfterPercent,
    };
  }
}
