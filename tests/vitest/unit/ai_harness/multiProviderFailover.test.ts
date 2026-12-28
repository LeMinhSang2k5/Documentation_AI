import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LLMClient, normalizeSafeProviderBaseUrl } from "../../../../src/ai_harness/llmClient.js";

function makeJsonResponse(status: number, payload: unknown, headers: Record<string, string> = {}) {
  const textBody = typeof payload === "string" ? payload : JSON.stringify(payload);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (k: string) => headers[k.toLowerCase()] ?? null,
    },
    async json() {
      return typeof payload === "string" ? JSON.parse(payload) : payload;
    },
    async text() {
      return textBody;
    },
  } as unknown as Response;
}

describe("LLMClient Multi-Provider (OpenRouter, Groq & Cross-Provider Failover)", () => {
  const prevEnv = {
    LLM_PROVIDER: process.env.LLM_PROVIDER,
    LLM_MODEL: process.env.LLM_MODEL,
    LLM_API_KEY: process.env.LLM_API_KEY,
    LLM_BASE_URL: process.env.LLM_BASE_URL,
    LLM_FALLBACK_MODELS: process.env.LLM_FALLBACK_MODELS,
    LLM_FALLBACK_PROVIDER: process.env.LLM_FALLBACK_PROVIDER,
    LLM_FALLBACK_PROVIDERS: process.env.LLM_FALLBACK_PROVIDERS,
    OPENAI_FALLBACK_MODELS: process.env.OPENAI_FALLBACK_MODELS,
    GROQ_API_KEY: process.env.GROQ_API_KEY,
    GROQ_MODEL: process.env.GROQ_MODEL,
    GROQ_FALLBACK_MODELS: process.env.GROQ_FALLBACK_MODELS,
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
    OPENROUTER_MODEL: process.env.OPENROUTER_MODEL,
    OPENROUTER_FALLBACK_MODELS: process.env.OPENROUTER_FALLBACK_MODELS,
  };

  beforeEach(() => {
    for (const k of Object.keys(prevEnv)) {
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    vi.restoreAllMocks();
  });

  it("chặn URL base không an toàn (chống SSRF) và chấp nhận https:// hoặc localhost", () => {
    expect(normalizeSafeProviderBaseUrl("https://openrouter.ai/api/v1/")).toBe(
      "https://openrouter.ai/api/v1"
    );
    expect(normalizeSafeProviderBaseUrl("http://localhost:11434/v1")).toBe(
      "http://localhost:11434/v1"
    );
    expect(() => normalizeSafeProviderBaseUrl("file:///etc/passwd")).toThrow(/Unsafe LLM base URL/i);
    expect(() => normalizeSafeProviderBaseUrl("http://169.254.169.254/latest")).toThrow(
      /Unsafe LLM base URL/i
    );
  });

  it("OpenRouter chạy độc lập gửi đúng endpoint, headers chuẩn và tự gỡ response_format khi model :free báo 400", async () => {
    const fetchCalls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      fetchCalls.push({ url, headers, body });

      // Lượt 1 có response_format -> giả lập model :free báo 400 không hỗ trợ json_object
      if ("response_format" in body) {
        return makeJsonResponse(400, {
          error: { message: "response_format json_object is not supported by this free model" },
        });
      }

      return makeJsonResponse(200, {
        choices: [{ message: { content: '{"items":[]}' } }],
        usage: { prompt_tokens: 120, completion_tokens: 45 },
      });
    });

    const client = new LLMClient({
      provider: "openrouter",
      apiKey: "sk-or-test-key",
    });

    const res1 = await client.generate({
      systemPrompt: "sys",
      userPrompt: "user",
      expectJsonSchema: true,
    });

    expect(res1.provider).toBe("openrouter");
    expect(res1.model).toBe("openrouter/free");
    expect(res1.rawText).toBe('{"items":[]}');
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls[0]?.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(fetchCalls[0]?.headers["HTTP-Referer"]).toBeTruthy();
    expect(fetchCalls[0]?.headers["X-Title"]).toBe("Code Documentation Generator");
    expect(fetchCalls[0]?.body.response_format).toEqual({ type: "json_object" });
    expect(fetchCalls[1]?.body.response_format).toBeUndefined();

    // Lượt 2 trên cùng model đã ghi nhớ -> bỏ response_format ngay từ đầu (chỉ tốn 1 fetch)
    await client.generate({
      systemPrompt: "sys",
      userPrompt: "user 2",
      expectJsonSchema: true,
    });
    expect(fetchCalls).toHaveLength(3);
    expect(fetchCalls[2]?.body.response_format).toBeUndefined();
  });

  it("OpenRouter tự trượt qua danh sách fallbackModels nội bộ khi model đầu báo 404", async () => {
    const calledModels: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { model: string };
      calledModels.push(body.model);
      if (body.model === "dead/model:free") {
        return makeJsonResponse(404, { error: { message: "No endpoints found for dead/model:free" } });
      }
      return makeJsonResponse(200, {
        choices: [{ message: { content: '{"ok":true}' } }],
        usage: { prompt_tokens: 50, completion_tokens: 10 },
      });
    });

    const client = new LLMClient({
      provider: "openrouter",
      apiKey: "sk-or-test-key",
      model: "dead/model:free",
      fallbackModels: ["qwen/qwen3-coder:free"],
    });

    const res = await client.generate({ systemPrompt: "s", userPrompt: "u" });
    expect(res.model).toBe("qwen/qwen3-coder:free");
    expect(calledModels).toEqual(["dead/model:free", "qwen/qwen3-coder:free"]);
  });

  it("Cross-Provider Failover: Primary lỗi -> nhảy Groq (dính 401 vào cooldown) -> nhảy OpenRouter thành công và lần sau bỏ qua Groq", async () => {
    const visitedUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      visitedUrls.push(url);

      // Provider chính (openai) dính 403 permanent -> kích failover sang chuỗi dự phòng
      if (url.startsWith("https://api.openai.com")) {
        return makeJsonResponse(403, { error: { message: "Primary consumer suspended" } });
      }
      // Dự phòng #1 (Groq) dính 401 -> bị đưa vào cooldown của phiên
      if (url.startsWith("https://api.groq.com")) {
        return makeJsonResponse(401, { error: { message: "Invalid Groq API key" } });
      }
      // Dự phòng #2 (OpenRouter) thành công!
      if (url.startsWith("https://openrouter.ai")) {
        return makeJsonResponse(200, {
          choices: [{ message: { content: '{"rescued":true}' } }],
          usage: { prompt_tokens: 80, completion_tokens: 20 },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const client = new LLMClient({
      provider: "openai",
      apiKey: "sk-primary-test",
      fallbackProviders: [
        { provider: "groq", apiKey: "gsk-test-bad", model: "llama-3.3-70b-versatile" },
        { provider: "openrouter", apiKey: "sk-or-test-good", model: "openrouter/free" },
      ],
    });

    const res1 = await client.generate({ systemPrompt: "s", userPrompt: "u1" });
    expect(res1.provider).toBe("openrouter");
    expect(res1.model).toBe("openrouter/free");
    expect(res1.rawText).toBe('{"rescued":true}');
    expect(visitedUrls).toEqual([
      "https://api.openai.com/v1/chat/completions",
      "https://api.groq.com/openai/v1/chat/completions",
      "https://openrouter.ai/api/v1/chat/completions",
    ]);

    // Gọi lần 2: Groq đang trong cooldown -> bỏ qua Groq, nhảy thẳng OpenRouter!
    visitedUrls.length = 0;
    const res2 = await client.generate({ systemPrompt: "s", userPrompt: "u2" });
    expect(res2.provider).toBe("openrouter");
    expect(visitedUrls).toEqual([
      "https://api.openai.com/v1/chat/completions",
      "https://openrouter.ai/api/v1/chat/completions",
    ]);
  });

  it.each([
    [0, 503], [1, 503], [2, 503], [3, 503], [3, 429],
  ] as const)("Gemini → OpenRouter → Groq sau %i lần lỗi HTTP %i", async (failures, status) => {
    const providers = ["gemini", "openrouter", "groq"];
    const client = new LLMClient({
      provider: "gemini", apiKey: "local-mock",
      fallbackProviders: [
        { provider: "openrouter", apiKey: "local-mock" },
        { provider: "groq", apiKey: "local-mock" },
      ],
    });
    // Giữ vòng failover thật, giả lập ranh giới gọi SDK để không phát sinh request.
    const visited: string[] = [];
    const target = client as unknown as { invokeProviderTarget(t: { provider: string }): Promise<unknown> };
    vi.spyOn(target, "invokeProviderTarget").mockImplementation(async ({ provider }) => {
      visited.push(provider);
      if (visited.length <= failures) throw new Error(`HTTP ${status}`);
      return { provider, rawText: "ok" };
    });
    const response = client.generate({ systemPrompt: "s", userPrompt: "u" });
    if (failures === 3) await expect(response).rejects.toThrow(`HTTP ${status}`);
    else expect((await response).provider).toBe(providers[failures]);
    expect(visited).toEqual(providers.slice(0, failures + 1));
  });

  it("đọc tự động chuỗi LLM_FALLBACK_PROVIDERS=groq,openrouter từ .env và bỏ qua provider thiếu key", async () => {
    process.env.LLM_PROVIDER = "openai";
    process.env.LLM_API_KEY = "sk-primary-env";
    process.env.LLM_FALLBACK_PROVIDERS = "groq,openrouter";
    process.env.GROQ_API_KEY = ""; // Thiếu key -> phải tự bỏ qua không crash
    process.env.OPENROUTER_API_KEY = "sk-or-env-valid";
    process.env.OPENROUTER_MODEL = "openrouter/free";

    const visitedUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      visitedUrls.push(url);
      if (url.startsWith("https://api.openai.com")) {
        return makeJsonResponse(404, { error: { message: "Model not found" } });
      }
      return makeJsonResponse(200, {
        choices: [{ message: { content: '{"from":"env-openrouter"}' } }],
        usage: { prompt_tokens: 40, completion_tokens: 15 },
      });
    });

    const client = new LLMClient();
    const res = await client.generate({ systemPrompt: "s", userPrompt: "u" });
    expect(res.provider).toBe("openrouter");
    expect(visitedUrls).toEqual([
      "https://api.openai.com/v1/chat/completions",
      "https://openrouter.ai/api/v1/chat/completions",
    ]);
  });
});
