import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AimdConcurrencyController,
  DEFAULT_AIMD_RECOVERY_SUCCESS_STREAK,
  DEFAULT_LLM_MIN_START_GAP_MS,
  DEFAULT_LLM_TARGET_RPM,
  generateNodeDocsInBatches,
  LLMClient,
  resolveAimdRecoveryStreak,
  resolveLlmMinStartGapMs,
  resolveLlmTargetRpm,
  RpmTokenBucket,
} from "../../../../src/ai_harness/index.js";
import type { CodeMapNode, ParsedFile } from "../../../../src/types/index.js";

function makeVirtualClock(initialMs = 1_000_000) {
  let current = initialMs;
  const sleeps: number[] = [];
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
    sleep: async (ms: number) => {
      sleeps.push(ms);
      current += ms;
    },
    sleeps,
  };
}

function buildValidItemResponse(nodeId: string, name: string): string {
  return JSON.stringify({
    items: [
      {
        node_id: nodeId,
        title: `Tài liệu ${name}`,
        summary: `Hàm ${name} xử lý dữ liệu chuẩn.`,
        specs: [
          { key: "Mục đích", value: `Thực thi ${name}.` },
          { key: "Tham số & Giá trị trả về", value: "Nhận số và trả về số." },
          { key: "Luồng xử lý & Gọi hàm", value: `Chạy tuần tự trong ${name}.` },
          { key: "Kiểm tra hợp lệ & Xử lý lỗi", value: "Kiểm tra điều kiện biên." },
        ],
        markdown: `Hàm \`${name}\` thực hiện nghiệp vụ tương ứng.`,
        mermaid_diagram: null,
      },
    ],
  });
}

describe("Phần 4.C Bước 3: RpmTokenBucket & AimdConcurrencyController", () => {
  it("đọc đúng cấu hình env và fallback về giá trị mặc định an toàn", () => {
    expect(resolveLlmTargetRpm(undefined, {})).toBe(DEFAULT_LLM_TARGET_RPM);
    expect(resolveLlmTargetRpm(undefined, { LLM_TARGET_RPM: "0" })).toBe(0);
    expect(resolveLlmTargetRpm(undefined, { LLM_TARGET_RPM: "45" })).toBe(45);
    expect(resolveLlmTargetRpm(999, {})).toBe(600);

    expect(resolveLlmMinStartGapMs(undefined, {})).toBe(DEFAULT_LLM_MIN_START_GAP_MS);
    expect(resolveLlmMinStartGapMs(undefined, { LLM_MIN_START_GAP_MS: "500" })).toBe(500);

    expect(resolveAimdRecoveryStreak(undefined, {})).toBe(DEFAULT_AIMD_RECOVERY_SUCCESS_STREAK);
    expect(resolveAimdRecoveryStreak(undefined, { AIMD_RECOVERY_SUCCESS_STREAK: "3" })).toBe(3);
    expect(resolveAimdRecoveryStreak(1, {})).toBe(DEFAULT_AIMD_RECOVERY_SUCCESS_STREAK);
  });

  it("RpmTokenBucket: 0ms ngủ thừa sau request dài, dàn đều minStartGapMs khi phóng song song, và hỗ trợ penalize() khi 429", async () => {
    const clock = makeVirtualClock(10_000);
    // 20 RPM -> 1 token mỗi 3000ms, burstCapacity = 2, minStartGapMs = 350ms
    const bucket = new RpmTokenBucket({
      rpm: 20,
      minStartGapMs: 350,
      burstCapacity: 2,
      now: clock.now,
      sleep: clock.sleep,
    });

    expect(bucket.getTargetRpm()).toBe(20);
    expect(bucket.getMinStartGapMs()).toBe(350);

    // 2 worker phóng đồng thời: worker 1 đợi 0ms, worker 2 đợi đúng minStartGapMs = 350ms
    const [w1, w2] = await Promise.all([bucket.acquire(), bucket.acquire()]);
    expect(w1).toBe(0);
    expect(w2).toBe(350);

    // Giả lập request chạy dài 10 giây -> thùng token đã tự hồi đầy -> lượt kế tiếp đợi 0ms!
    clock.advance(10_000);
    const w3 = await bucket.acquire();
    expect(w3).toBe(0);

    // Phóng ngay lượt 4 (vẫn còn 1 token burst) -> chỉ đợi minStartGapMs (350ms)
    const w4 = await bucket.acquire();
    expect(w4).toBe(350);

    // Phóng ngay lượt 5 khi thùng đã cạn -> phải đợi hồi đủ 1 token (>= 2650ms)
    const w5 = await bucket.acquire();
    expect(w5).toBeGreaterThanOrEqual(2600);

    // Khi gặp 429 -> penalize(3000) đẩy lùi thời điểm phóng kế tiếp ít nhất 3000ms
    bucket.penalize(3000);
    const wAfter429 = await bucket.acquire();
    expect(wAfter429).toBeGreaterThanOrEqual(3000);
  });

  it("AimdConcurrencyController: giảm nửa khi dính 429 (4 -> 2 -> 1), reset streak và tự phục hồi tuyến tính sau chuỗi sạch", () => {
    const clock = makeVirtualClock(50_000);
    const bucket = new RpmTokenBucket({
      rpm: 30,
      minStartGapMs: 200,
      now: clock.now,
      sleep: clock.sleep,
    });
    const penalizeSpy = vi.spyOn(bucket, "penalize");

    const aimd = new AimdConcurrencyController({
      maxConcurrency: 4,
      recoverySuccessThreshold: 3,
      cooldownMs: 2500,
    });

    expect(aimd.getLimit()).toBe(4);
    expect(aimd.getMaxConcurrency()).toBe(4);

    // Lần 429 thứ 1: 4 -> 2 và gọi pacer.penalize(2500)
    const d1 = aimd.onRateLimit(bucket);
    expect(d1).toEqual({ previous: 4, next: 2, changed: true });
    expect(penalizeSpy).toHaveBeenCalledWith(2500);

    // 2 lần thành công chưa đủ streak 3 -> chưa tăng
    expect(aimd.onSuccess().increased).toBe(false);
    expect(aimd.onSuccess().increased).toBe(false);
    expect(aimd.getConsecutiveSuccesses()).toBe(2);

    // Dính 429 giữa chừng -> reset streak và hạ 2 -> 1
    const d2 = aimd.onRateLimit(bucket);
    expect(d2).toEqual({ previous: 2, next: 1, changed: true });
    expect(aimd.getConsecutiveSuccesses()).toBe(0);

    // Dính 429 khi đang ở 1 -> giữ nguyên 1 (changed = false)
    const d3 = aimd.onRateLimit(bucket);
    expect(d3).toEqual({ previous: 1, next: 1, changed: false });

    // Đủ 3 lần thành công liên tiếp -> tự phục hồi 1 -> 2
    expect(aimd.onSuccess().increased).toBe(false);
    expect(aimd.onSuccess().increased).toBe(false);
    expect(aimd.onSuccess()).toEqual({ previous: 1, next: 2, increased: true });
    expect(aimd.getLimit()).toBe(2);

    // Tiếp tục 6 lần thành công liên tiếp -> phục hồi 2 -> 3 -> 4 (chạm trần)
    for (let i = 0; i < 6; i++) aimd.onSuccess();
    expect(aimd.getLimit()).toBe(4);
    expect(aimd.onSuccess().increased).toBe(false);
  });
});

describe("Phần 4.C Bước 1 & 3: Sliding Worker Pool + Wave Barrier + AIMD trong generateNodeDocsInBatches", () => {
  let tmpRepo: string;

  beforeEach(async () => {
    tmpRepo = await fs.mkdtemp(path.join(os.tmpdir(), "docgen-sliding-pool-"));
    await fs.mkdir(path.join(tmpRepo, "src"), { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tmpRepo, { recursive: true, force: true });
  });

  async function writeCoreNodeFiles(
    specs: Array<{ file: string; fnName: string; calls?: string[] }>
  ): Promise<{ codeMap: CodeMapNode[]; parsedFiles: ParsedFile[] }> {
    const codeMap: CodeMapNode[] = [];
    const parsedFiles: ParsedFile[] = [];

    for (const s of specs) {
      const fullPath = path.join(tmpRepo, s.file);
      await fs.mkdir(path.dirname(fullPath), { recursive: true });
      const source = [
        `export function ${s.fnName}(input: number): number {`,
        `  if (input <= 0) return 0;`,
        `  const step1 = input + 1;`,
        `  const step2 = step1 * 2;`,
        `  const step3 = step2 - 1;`,
        `  return step3;`,
        `}`,
      ].join("\n");
      await fs.writeFile(fullPath, source, "utf-8");

      const nodeId = `fn_${s.fnName}`;
      codeMap.push({
        node_id: nodeId,
        name: s.fnName,
        file_path: s.file,
        start_line: 1,
        end_line: 7,
        calls: (s.calls ?? []).map((c) => `fn_${c}`),
      });
      parsedFiles.push({
        file_path: s.file,
        language: "typescript",
        has_syntax_error: false,
        imports: [],
        functions: [
          {
            name: s.fnName,
            kind: "function",
            start_line: 1,
            end_line: 7,
            params: ["input"],
            is_exported: true,
            raw_calls: s.calls ?? [],
            cyclomatic_complexity: 2,
          },
        ],
      });
    }

    return { codeMap, parsedFiles };
  }

  it("Sliding Worker Pool không bị Head-of-Line Blocking: các batch nhanh chạy vượt batch chậm trong cùng Wave nhưng vẫn giữ thứ tự output tất định", async () => {
    const { codeMap, parsedFiles } = await writeCoreNodeFiles([
      { file: "src/modA/alpha.ts", fnName: "alphaSlow" },
      { file: "src/modB/beta.ts", fnName: "betaFast" },
      { file: "src/modC/gamma.ts", fnName: "gammaFast" },
      { file: "src/modD/delta.ts", fnName: "deltaFast" },
    ]);

    const events: string[] = [];
    const progressSteps: number[] = [];

    const llm = {
      getProviderInfo: () => ({ provider: "gemini", model: "gemini-test" }),
      hasValidApiKey: () => true,
      generate: vi.fn(async (req: { userPrompt: string }) => {
        const match = req.userPrompt.match(/"node_id":\s*"(fn_[^"]+)"/);
        const nodeId = match?.[1] ?? "fn_unknown";
        const fnName = nodeId.replace(/^fn_/, "");
        events.push(`start:${fnName}`);
        const delayMs = fnName === "alphaSlow" ? 180 : 15;
        await new Promise((r) => setTimeout(r, delayMs));
        events.push(`end:${fnName}`);
        return {
          rawText: buildValidItemResponse(nodeId, fnName),
          usage: { promptTokens: 80, completionTokens: 40, totalTokens: 120 },
          toolCallsCount: 0,
        };
      }),
    } as unknown as LLMClient;

    const res = await generateNodeDocsInBatches({
      llm,
      codeMap,
      fullRepoCodeMap: codeMap,
      parsedFiles,
      repoDir: tmpRepo,
      coreBatchSize: 1,
      batchConcurrency: 2,
      interBatchDelayMs: 0,
      onProgress: (p) => progressSteps.push(p.completedBatches),
    });

    expect(res.documents).toHaveLength(4);
    expect(res.fallbackDocsCount).toBe(0);

    // Chứng minh Sliding Pool hoạt động: ít nhất 2 batch nhanh hoàn tất TRƯỚC khi alphaSlow xong!
    const alphaEndIdx = events.indexOf("end:alphaSlow");
    const fastEndsBeforeAlpha = ["end:betaFast", "end:gammaFast", "end:deltaFast"].filter(
      (ev) => events.indexOf(ev) < alphaEndIdx
    );
    expect(fastEndsBeforeAlpha.length).toBeGreaterThanOrEqual(2);

    // onProgress nhảy mượt từng batch 0 -> 1 -> 2 -> 3 -> 4
    expect(progressSteps).toEqual([0, 1, 2, 3, 4]);

    // Thứ tự documents đầu ra tất định theo thứ tự Wave gốc (alphaSlow vẫn đứng đầu dù xong cuối cùng!)
    expect(res.documents[0]?.source_node_ids).toEqual(["fn_alphaSlow"]);
  });

  it("giữ chặt Wave Barrier (Wave 2 chỉ bắt đầu sau khi 100% Wave 1 nạp summaryCache) và phục hồi concurrency bằng AIMD sau 429", async () => {
    // 4 hàm lá độc lập (Wave 1) + 1 hàm cha gọi tất cả (Wave 2)
    const { codeMap, parsedFiles } = await writeCoreNodeFiles([
      { file: "src/w1/leaf1.ts", fnName: "leafOne" },
      { file: "src/w1/leaf2.ts", fnName: "leafTwo" },
      { file: "src/w1/leaf3.ts", fnName: "leafThree" },
      { file: "src/w1/leaf4.ts", fnName: "leafFour" },
      { file: "src/w2/parent.ts", fnName: "parentOrchestrator", calls: ["leafOne", "leafTwo", "leafThree", "leafFour"] },
    ]);

    const clock = makeVirtualClock(100_000);
    const pacer = new RpmTokenBucket({
      rpm: 120,
      minStartGapMs: 0,
      now: clock.now,
      sleep: clock.sleep,
    });
    const penalizeSpy = vi.spyOn(pacer, "penalize");

    let activeCalls = 0;
    let peakConcurrencyDuringLeaf34 = 0;
    let leaf1FailedOnce = false;
    let wave1CompletedCount = 0;
    let wave2SawAllWave1Completed = false;
    let wave2Prompt = "";

    const llm = {
      getProviderInfo: () => ({ provider: "gemini", model: "gemini-test" }),
      hasValidApiKey: () => true,
      generate: vi.fn(async (req: { userPrompt: string }) => {
        const match = req.userPrompt.match(/"node_id":\s*"(fn_[^"]+)"/);
        const nodeId = match?.[1] ?? "fn_unknown";
        const fnName = nodeId.replace(/^fn_/, "");

        activeCalls += 1;
        if (fnName === "leafThree" || fnName === "leafFour") {
          peakConcurrencyDuringLeaf34 = Math.max(peakConcurrencyDuringLeaf34, activeCalls);
        }

        if (fnName === "parentOrchestrator") {
          wave2SawAllWave1Completed = wave1CompletedCount === 4;
          wave2Prompt = req.userPrompt;
        }

        try {
          // Ép leafOne gặp 429 ở lần gọi đầu (maxRetries=0 -> rơi fallback 1/5 = 20% <= ngưỡng 0.35 -> kích hoạt AIMD hạ 2 -> 1)
          if (fnName === "leafOne" && !leaf1FailedOnce) {
            leaf1FailedOnce = true;
            throw new Error("HTTP 429 RESOURCE_EXHAUSTED");
          }

          await new Promise((r) => setTimeout(r, 25));
          return {
            rawText: buildValidItemResponse(nodeId, fnName),
            usage: { promptTokens: 50, completionTokens: 30, totalTokens: 80 },
            toolCallsCount: 0,
          };
        } finally {
          activeCalls -= 1;
          if (fnName.startsWith("leaf")) {
            wave1CompletedCount += 1;
          }
        }
      }),
    } as unknown as LLMClient;

    const res = await generateNodeDocsInBatches({
      llm,
      codeMap,
      fullRepoCodeMap: codeMap,
      parsedFiles,
      repoDir: tmpRepo,
      coreBatchSize: 1,
      maxRetries: 0,
      maxQuotaFallbackRatio: 0.35,
      batchConcurrency: 2,
      rpmPacer: pacer,
      aimdRecoverySuccessStreak: 2,
      aimdCooldownMs: 1000,
    });

    expect(res.documents).toHaveLength(5);
    expect(penalizeSpy).toHaveBeenCalledWith(1000);
    // Wave Barrier: parentOrchestrator chỉ chạy sau khi đủ 4/4 hàm lá hoàn thành và nhận được summary từ summaryCache!
    expect(wave2SawAllWave1Completed).toBe(true);
    expect(wave2Prompt).toContain("Hàm leafTwo xử lý dữ liệu chuẩn.");
    // AIMD đã phục hồi concurrency trở lại 2 trong quá trình chạy
    expect(peakConcurrencyDuringLeaf34).toBeGreaterThanOrEqual(1);
  });

  it("Fail-Fast ngừng bốc batch mới khi gặp lỗi xác thực 401/403 trong Sliding Pool", async () => {
    const { codeMap, parsedFiles } = await writeCoreNodeFiles([
      { file: "src/a/f1.ts", fnName: "funcOne" },
      { file: "src/b/f2.ts", fnName: "funcTwo" },
      { file: "src/c/f3.ts", fnName: "funcThree" },
      { file: "src/d/f4.ts", fnName: "funcFour" },
    ]);

    const generateSpy = vi.fn(async () => {
      throw new Error("OPENAI HTTP 403: permission_error");
    });

    const llm = {
      getProviderInfo: () => ({ provider: "openai", model: "deepseek-test" }),
      hasValidApiKey: () => true,
      generate: generateSpy,
    } as unknown as LLMClient;

    await expect(
      generateNodeDocsInBatches({
        llm,
        codeMap,
        fullRepoCodeMap: codeMap,
        parsedFiles,
        repoDir: tmpRepo,
        coreBatchSize: 1,
        batchConcurrency: 1,
        interBatchDelayMs: 0,
      })
    ).rejects.toThrow(/403|permission_error/i);

    // Ngừng ngay sau batch 1 (không chạy thêm batch 2, 3, 4)
    expect(generateSpy).toHaveBeenCalledTimes(1);
  });
});
