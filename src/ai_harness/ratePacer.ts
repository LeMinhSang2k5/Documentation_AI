/**
 * Bộ điều tiết nhịp phóng request LLM theo Token-Bucket RPM (`RpmTokenBucket`)
 * và điều khiển độ đồng thời thích ứng AIMD (`AimdConcurrencyController`).
 *
 * Mục tiêu (Phần 4.C — Bước 1 & Bước 3):
 * - Thay thế `sleep(2500ms)` cứng nhắc bằng Token-Bucket tự hồi theo thời gian thực (0ms ngủ thừa sau request dài).
 * - Giãn nhịp khởi phóng tối thiểu (`minStartGapMs`) để tránh nhiều worker bắn cùng 1 mili-giây gây burst-429.
 * - Phục hồi tuyến tính độ đồng thời (`1 -> 2 -> 3 -> ...`) sau chuỗi batch sạch 429 thay vì bị khóa cứng ở `1` vĩnh viễn.
 */

export const DEFAULT_LLM_TARGET_RPM = 20;
export const DEFAULT_LLM_MIN_START_GAP_MS = 350;
export const DEFAULT_AIMD_RECOVERY_SUCCESS_STREAK = 5;
export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 3000;

export function resolveLlmTargetRpm(
  explicit?: number,
  env: NodeJS.ProcessEnv = process.env
): number {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit >= 0) {
    return Math.min(600, Math.floor(explicit));
  }
  const raw = env.LLM_TARGET_RPM?.trim();
  if (raw !== undefined && raw !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.min(600, Math.floor(parsed));
    }
  }
  return DEFAULT_LLM_TARGET_RPM;
}

export function resolveLlmMinStartGapMs(
  explicit?: number,
  env: NodeJS.ProcessEnv = process.env
): number {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit >= 0) {
    return Math.min(10_000, Math.floor(explicit));
  }
  const raw = env.LLM_MIN_START_GAP_MS?.trim();
  if (raw !== undefined && raw !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.min(10_000, Math.floor(parsed));
    }
  }
  return DEFAULT_LLM_MIN_START_GAP_MS;
}

export function resolveAimdRecoveryStreak(
  explicit?: number,
  env: NodeJS.ProcessEnv = process.env
): number {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit >= 2) {
    return Math.min(20, Math.floor(explicit));
  }
  const raw = env.AIMD_RECOVERY_SUCCESS_STREAK?.trim();
  if (raw !== undefined && raw !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 2) {
      return Math.min(20, Math.floor(parsed));
    }
  }
  return DEFAULT_AIMD_RECOVERY_SUCCESS_STREAK;
}

export interface RpmTokenBucketOptions {
  /** Số request tối đa mỗi phút (RPM). Phải > 0. */
  rpm: number;
  /** Khoảng giãn tối thiểu (ms) giữa 2 thời điểm khởi phóng request liên tiếp (chống burst). */
  minStartGapMs?: number;
  /** Dung lượng burst tối đa của thùng token (mặc định: clamp(ceil(rpm / 6), 1, 4)). */
  burstCapacity?: number;
  /** Hàm đọc đồng hồ (tiêm mock trong unit test). */
  now?: () => number;
  /** Hàm ngủ bất đồng bộ (tiêm mock trong unit test). */
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

export class RpmTokenBucket {
  private readonly rpm: number;
  private readonly minStartGapMs: number;
  private readonly capacity: number;
  private readonly refillRatePerMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  private tokens: number;
  private lastRefillMs: number;
  private nextEarliestStartMs: number;
  private queueTail: Promise<void> = Promise.resolve();

  constructor(options: RpmTokenBucketOptions) {
    this.rpm = Math.max(1, Math.min(600, Math.floor(options.rpm)));
    this.minStartGapMs = Math.max(0, Math.floor(options.minStartGapMs ?? DEFAULT_LLM_MIN_START_GAP_MS));
    this.capacity = Math.max(
      1,
      Math.floor(options.burstCapacity ?? Math.min(4, Math.ceil(this.rpm / 6)))
    );
    this.refillRatePerMs = this.rpm / 60_000;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;

    this.tokens = this.capacity;
    this.lastRefillMs = this.now();
    this.nextEarliestStartMs = this.lastRefillMs;
  }

  getTargetRpm(): number {
    return this.rpm;
  }

  getMinStartGapMs(): number {
    return this.minStartGapMs;
  }

  private refill(currentMs: number): void {
    const elapsed = Math.max(0, currentMs - this.lastRefillMs);
    if (elapsed > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillRatePerMs);
      this.lastRefillMs = currentMs;
    }
  }

  /**
   * Đợi cho đến khi thùng có ít nhất 1 token và vượt qua `nextEarliestStartMs` (`minStartGapMs` / cooldown),
   * sau đó trừ đúng 1 token. Các lời gọi đồng thời được xếp tuần tự nguyên tử qua `queueTail`.
   */
  acquire(): Promise<number> {
    const ticket = this.queueTail.then(async (): Promise<number> => {
      let totalWaitedMs = 0;

      while (true) {
        const currentMs = this.now();
        this.refill(currentMs);

        const tokenWaitMs =
          this.tokens >= 1 ? 0 : Math.ceil((1 - this.tokens) / this.refillRatePerMs);
        const gapWaitMs = Math.max(0, this.nextEarliestStartMs - currentMs);
        const waitMs = Math.max(tokenWaitMs, gapWaitMs);

        if (waitMs <= 0) {
          this.tokens = Math.max(0, this.tokens - 1);
          this.nextEarliestStartMs = Math.max(
            this.nextEarliestStartMs,
            currentMs + this.minStartGapMs
          );
          return totalWaitedMs;
        }

        await this.sleep(waitMs);
        totalWaitedMs += waitMs;
      }
    });

    this.queueTail = ticket.then(
      () => undefined,
      () => undefined
    );
    return ticket;
  }

  /**
   * Lùi thời điểm khởi phóng kế tiếp khi gặp HTTP 429 để cả pool nhường nhịp đồng bộ.
   */
  penalize(cooldownMs: number = DEFAULT_RATE_LIMIT_COOLDOWN_MS): void {
    const safeCooldown = Math.max(0, Math.floor(cooldownMs));
    const currentMs = this.now();
    this.refill(currentMs);
    this.tokens = Math.min(this.tokens, 0);
    this.nextEarliestStartMs = Math.max(this.nextEarliestStartMs, currentMs + safeCooldown);
  }
}

export interface AimdConcurrencyOptions {
  /** Độ đồng thời tối đa được phép (1..5). */
  maxConcurrency: number;
  /** Số batch liên tiếp sạch 429 cần đạt để cộng thêm +1 concurrency (mặc định: 5). */
  recoverySuccessThreshold?: number;
  /** Thời gian cooldown (ms) báo sang `RpmTokenBucket` khi dính 429 (mặc định: 3000ms). */
  cooldownMs?: number;
}

export class AimdConcurrencyController {
  private readonly maxConcurrency: number;
  private readonly recoverySuccessThreshold: number;
  private readonly cooldownMs: number;

  private currentLimit: number;
  private consecutiveSuccesses = 0;

  constructor(options: AimdConcurrencyOptions) {
    this.maxConcurrency = Math.max(1, Math.min(5, Math.floor(options.maxConcurrency)));
    this.recoverySuccessThreshold = Math.max(
      2,
      Math.min(20, Math.floor(options.recoverySuccessThreshold ?? DEFAULT_AIMD_RECOVERY_SUCCESS_STREAK))
    );
    this.cooldownMs = Math.max(0, Math.floor(options.cooldownMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS));
    this.currentLimit = this.maxConcurrency;
  }

  getLimit(): number {
    return this.currentLimit;
  }

  getMaxConcurrency(): number {
    return this.maxConcurrency;
  }

  getConsecutiveSuccesses(): number {
    return this.consecutiveSuccesses;
  }

  /**
   * Multiplicative Decrease khi gặp HTTP 429: giảm nửa concurrency (tối thiểu 1),
   * reset streak về 0 và kích hoạt cooldown trên pacer (nếu có).
   */
  onRateLimit(pacer?: RpmTokenBucket): { previous: number; next: number; changed: boolean } {
    const previous = this.currentLimit;
    this.consecutiveSuccesses = 0;
    this.currentLimit = Math.max(1, Math.floor(this.currentLimit / 2));
    if (pacer && this.cooldownMs > 0) {
      pacer.penalize(this.cooldownMs);
    }
    return {
      previous,
      next: this.currentLimit,
      changed: this.currentLimit !== previous,
    };
  }

  /**
   * Additive Increase khi batch thành công không dính 429:
   * đủ `recoverySuccessThreshold` lần sạch liên tiếp -> nâng dần concurrency +1 cho tới `maxConcurrency`.
   */
  onSuccess(): { previous: number; next: number; increased: boolean } {
    const previous = this.currentLimit;
    if (this.currentLimit >= this.maxConcurrency) {
      this.consecutiveSuccesses = 0;
      return { previous, next: this.currentLimit, increased: false };
    }

    this.consecutiveSuccesses += 1;
    if (this.consecutiveSuccesses >= this.recoverySuccessThreshold) {
      this.currentLimit = Math.min(this.maxConcurrency, this.currentLimit + 1);
      this.consecutiveSuccesses = 0;
      return {
        previous,
        next: this.currentLimit,
        increased: this.currentLimit > previous,
      };
    }

    return { previous, next: this.currentLimit, increased: false };
  }
}
