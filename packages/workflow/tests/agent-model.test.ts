import { describe, expect, it } from "vitest";
import {
  FREE_LLM_PRESET,
  createAgentModel,
  createAgentProviderConfig,
  createAgentModelFromEnv,
  isFreeLlmPreset,
  llmConfigError,
  normalizeLlmBaseUrl,
  resolveAgentModelEnvApiKey,
  sanitizeLlmApiKey,
} from "../src/agent-model.js";

/**
 * The live vercel-ai model factory — RESTORED after Phase 8 (764ae19) deleted it
 * with the dead structured-output agent. It is NOT dead: apps/web `getAgentModel`
 * calls createAgentModelFromEnv for every real (vercel-ai) run, and the §6a
 * interrogation script uses it. Losing it breaks live e2e at runtime even though
 * tsc stayed green (the web typechecked against a stale dist .d.ts).
 *
 * BYO model: the factory is model-AGNOSTIC. Explicit config still requires
 * baseURL + modelId; apiKey is OPTIONAL (keyless local LLMs — ollama/LM Studio
 * — are valid). When env configures NOTHING the env-resolution layer falls back
 * to FREE_LLM_PRESET (Kilo 免费池) — an informed, explicit factory default that
 * is visible/editable in 设置 → AI 模型, not the old silent author default
 * (issue #49 反的是后者).
 */
describe("agent-model — the live OpenAI-compatible (BYO) LanguageModel factory", () => {
  it("maps explicit options onto provider settings (no invented defaults)", () => {
    const { providerSettings, modelId } = createAgentProviderConfig({
      baseURL: "https://example.test/v1",
      modelId: "custom-model",
    });
    expect(modelId).toBe("custom-model");
    expect(providerSettings.name).toBe("agent-model");
    expect(providerSettings.baseURL).toBe("https://example.test/v1");
  });

  // #49 real root cause: the key must go out BOTH ways. Standard OpenAI-compatible
  // providers (DeepSeek/OpenAI/Groq/OpenRouter) authenticate via
  // `Authorization: Bearer <key>`, which @ai-sdk/openai-compatible emits ONLY from
  // the provider's `apiKey` field — they IGNORE the `api-key` header. MiMo/Azure
  // read the `api-key` header. Sending both = universal compatibility.
  it("sends the key BOTH ways when apiKey is set (apiKey→Bearer AND api-key header)", () => {
    const { providerSettings } = createAgentProviderConfig({
      apiKey: "secret",
      baseURL: "https://example.test/v1",
      modelId: "custom-model",
    });
    expect(providerSettings.apiKey).toBe("secret");
    expect(providerSettings.headers).toEqual({ "api-key": "secret" });
  });

  it("omits BOTH apiKey and headers for a keyless local LLM", () => {
    const { providerSettings } = createAgentProviderConfig({
      baseURL: "http://localhost:11434/v1",
      modelId: "qwen2.5",
    });
    expect(providerSettings.apiKey).toBeUndefined();
    expect(providerSettings.headers).toBeUndefined();
  });

  // C1 (Copilot #51): a blank/whitespace apiKey (e.g. AGENT_MODEL_API_KEY= in
  // .env) must NOT send a key at all — neither Bearer nor `api-key: ""` — that
  // breaks keyless local LLMs with an avoidable 401.
  it("omits BOTH apiKey and headers for an EMPTY-STRING apiKey (keyless)", () => {
    const { providerSettings } = createAgentProviderConfig({
      apiKey: "",
      baseURL: "http://localhost:11434/v1",
      modelId: "qwen2.5",
    });
    expect(providerSettings.apiKey).toBeUndefined();
    expect(providerSettings.headers).toBeUndefined();
  });

  it("omits BOTH apiKey and headers for a whitespace-only apiKey (keyless)", () => {
    const { providerSettings } = createAgentProviderConfig({
      apiKey: "   ",
      baseURL: "http://localhost:11434/v1",
      modelId: "qwen2.5",
    });
    expect(providerSettings.apiKey).toBeUndefined();
    expect(providerSettings.headers).toBeUndefined();
  });

  it("trims the key (both Bearer + header), baseURL and modelId before building provider settings", () => {
    const { providerSettings, modelId } = createAgentProviderConfig({
      apiKey: "  secret  ",
      baseURL: "  https://example.test/v1  ",
      modelId: "  custom-model  ",
    });
    expect(providerSettings.apiKey).toBe("secret");
    expect(providerSettings.headers).toEqual({ "api-key": "secret" });
    expect(providerSettings.baseURL).toBe("https://example.test/v1");
    expect(modelId).toBe("custom-model");
  });

  it("throws an agnostic error (no MiMo) when baseURL is missing", () => {
    expect(() => createAgentProviderConfig({ modelId: "x" })).toThrow();
    try {
      createAgentProviderConfig({ modelId: "x" });
    } catch (error) {
      expect((error as Error).message.toLowerCase()).not.toContain("mimo");
    }
  });

  it("throws an agnostic error when modelId is missing", () => {
    expect(() => createAgentModel({ baseURL: "https://example.test/v1" })).toThrow();
  });

  it("builds a model from AGENT_MODEL_* env", () => {
    const model = createAgentModelFromEnv({
      AGENT_MODEL_API_KEY: "k",
      AGENT_MODEL_BASE_URL: "https://example.test/v1",
      AGENT_MODEL_ID: "some-model",
    } as NodeJS.ProcessEnv);
    expect(model).toBeDefined();
    expect((model as { modelId?: string }).modelId).toBe("some-model");
  });

  it("still reads the XIAOMI_MIMO_* env fallback (back-compat for existing instances)", () => {
    const fallback = createAgentModelFromEnv({
      XIAOMI_MIMO_API_KEY: "k2",
      XIAOMI_MIMO_BASE_URL: "https://token-plan-sgp.xiaomimimo.com/v1",
      XIAOMI_MIMO_MODEL_ID: "mimo-v2.5-pro",
    } as NodeJS.ProcessEnv);
    expect((fallback as { modelId?: string }).modelId).toBe("mimo-v2.5-pro");
  });

  // Copilot r2 A：出厂 .env.example 带三个空串 AGENT_MODEL_* 键 —— 部署若同时
  // 保留有值的 XIAOMI_MIMO_*，空 modern 键不能遮蔽 legacy 值。?? 链把空串当
  // 有效值，会让「三键全空→免费预设」判定把 legacy 配置静默换成 Kilo；每对
  // modern/legacy 键必须取第一个非空白值。
  it("blank AGENT_MODEL_* strings do NOT shadow a configured XIAOMI_MIMO_* env (first non-blank wins)", () => {
    const model = createAgentModelFromEnv({
      AGENT_MODEL_BASE_URL: "",
      AGENT_MODEL_ID: "",
      XIAOMI_MIMO_BASE_URL: "https://x/v1",
      XIAOMI_MIMO_MODEL_ID: "m",
    } as NodeJS.ProcessEnv);
    expect((model as { modelId?: string }).modelId).toBe("m");
    const endpoint = (
      model as unknown as {
        config: { url: (o: { path: string }) => string };
      }
    ).config.url({ path: "/chat/completions" });
    expect(endpoint).toBe("https://x/v1/chat/completions");
  });

  // 出厂回落（免费内置模型）：env 三键全空（未设或空串）→ 不再抛「未配置」，
  // 构造 Kilo 免费池模型。@ai-sdk/openai-compatible 把 endpoint 藏在私有
  // config.url 里 —— 从 model 上取它来断言 provider baseURL 真的是 Kilo 网关。
  it("falls back to FREE_LLM_PRESET (Kilo 免费池) when env configures nothing", () => {
    const model = createAgentModelFromEnv({} as NodeJS.ProcessEnv);
    expect((model as { modelId?: string }).modelId).toBe(FREE_LLM_PRESET.modelId);
    expect((model as { modelId?: string }).modelId).toBe("kilo-auto/free");
    const endpoint = (
      model as unknown as {
        config: { url: (o: { path: string }) => string };
      }
    ).config.url({ path: "/chat/completions" });
    expect(endpoint).toBe("https://api.kilo.ai/api/gateway/chat/completions");
    // 免费池无 key：回落模型不能带任何鉴权头（Kilo 无 key 直连是设计前提）。
    const headers = (
      model as unknown as {
        config: { headers: () => Record<string, string> };
      }
    ).config.headers();
    expect(headers["Authorization"]).toBeUndefined();
    expect(headers["api-key"]).toBeUndefined();
  });

  // .env.example 出厂就是三个空串键 —— 复制不改的环境文件是「未配置」的
  // 最常见形态，必须同样回落（空串 = 没配置，不是半截配置）。
  it("falls back when env has the .env.example pattern: three BLANK-STRING keys", () => {
    const model = createAgentModelFromEnv({
      AGENT_MODEL_API_KEY: "",
      AGENT_MODEL_BASE_URL: "",
      AGENT_MODEL_ID: "",
    } as NodeJS.ProcessEnv);
    expect((model as { modelId?: string }).modelId).toBe(FREE_LLM_PRESET.modelId);
  });

  // Copilot r4 High：env 显式配置的 baseURL/modelId 逐字等于 FREE_LLM_PRESET
  // 且带非空 key —— 三键非全空 → 不走回落分支 → key 被拷进 options → 以
  // Authorization Bearer + api-key 两个鉴权头发给 Kilo。web 解析层
  // （resolveAgentModelConfig）已守同一不变量（生效值==预设 → 丢 key），env
  // 直连工厂服务 worker 直连 / CLI / §6a 脚本，必须同样防护：
  // preset-valued configs never carry a key。
  it("drops a residual apiKey when env EXPLICITLY equals the free preset (never send a key to the free pool)", () => {
    const model = createAgentModelFromEnv({
      AGENT_MODEL_API_KEY: "sk-residual",
      AGENT_MODEL_BASE_URL: FREE_LLM_PRESET.baseURL,
      AGENT_MODEL_ID: FREE_LLM_PRESET.modelId,
    } as NodeJS.ProcessEnv);
    expect((model as { modelId?: string }).modelId).toBe(FREE_LLM_PRESET.modelId);
    const endpoint = (
      model as unknown as {
        config: { url: (o: { path: string }) => string };
      }
    ).config.url({ path: "/chat/completions" });
    expect(endpoint).toBe(`${FREE_LLM_PRESET.baseURL}/chat/completions`);
    // 免费池无 key：残留 key 不得以任何鉴权头发给 Kilo。@ai-sdk 2.0.48 会把
    // 头名规范化为小写（authorization），大小写两种形态都要断言到。
    const headers = (
      model as unknown as {
        config: { headers: () => Record<string, string> };
      }
    ).config.headers();
    expect(headers["Authorization"]).toBeUndefined();
    expect(headers["authorization"]).toBeUndefined();
    expect(headers["api-key"]).toBeUndefined();
  });

  it("does not borrow another origin's legacy env key for a modern Kilo URL", () => {
    const model = createAgentModelFromEnv({
      AGENT_MODEL_BASE_URL: FREE_LLM_PRESET.baseURL,
      AGENT_MODEL_ID: "vendor/paid",
      XIAOMI_MIMO_BASE_URL: "https://api.xiaomimimo.com/v1",
      XIAOMI_MIMO_API_KEY: "sk-legacy-mimo",
    });
    const { headers } = (model as unknown as { config: { headers: () => Record<string, string> } }).config;
    expect(new Headers(headers()).get("authorization")).toBeNull();
    expect(new Headers(headers()).get("api-key")).toBeNull();
  });

  it("isolates env API keys by normalized full endpoint (protocol, host, port, and case-sensitive path)", () => {
    // Same origin + same normalized path (trailing slash / /chat/completions / /messages) may inherit legacy key.
    expect(
      resolveAgentModelEnvApiKey({
        AGENT_MODEL_BASE_URL: "https://gw.example.com/tenant-a/v1/chat/completions/",
        AGENT_MODEL_API_KEY: "",
        XIAOMI_MIMO_BASE_URL: "https://gw.example.com/tenant-a/v1",
        XIAOMI_MIMO_API_KEY: "sk-tenant-a",
      }),
    ).toBe("sk-tenant-a");
    expect(
      resolveAgentModelEnvApiKey({
        AGENT_MODEL_BASE_URL: "https://api.kimi.com/coding/v1",
        XIAOMI_MIMO_BASE_URL: "https://api.kimi.com/coding/v1/messages/",
        XIAOMI_MIMO_API_KEY: "sk-kimi-legacy",
      }),
    ).toBe("sk-kimi-legacy");
    // Bare `/coding` is no longer rewritten via a vendor-specific special case.
    expect(
      resolveAgentModelEnvApiKey({
        AGENT_MODEL_BASE_URL: "https://api.kimi.com/coding",
        XIAOMI_MIMO_BASE_URL: "https://api.kimi.com/coding/v1/messages/",
        XIAOMI_MIMO_API_KEY: "sk-kimi-legacy",
      }),
    ).toBeUndefined();

    // Same origin + different tenant path (or path case) MUST NOT borrow legacy key.
    for (const [modernUrl, legacyUrl] of [
      ["https://gw.example.com/tenant-b/v1", "https://gw.example.com/tenant-a/v1"],
      ["https://gw.example.com/Tenant-A/v1", "https://gw.example.com/tenant-a/v1"],
      ["https://gw.example.com:8443/tenant-a/v1", "https://gw.example.com/tenant-a/v1"],
      ["http://gw.example.com/tenant-a/v1", "https://gw.example.com/tenant-a/v1"],
      ["https://other.example.com/tenant-a/v1", "https://gw.example.com/tenant-a/v1"],
      ["https://gw.example.com/tenant-a/v1?tenant=b", "https://gw.example.com/tenant-a/v1?tenant=a"],
    ] as const) {
      const env: NodeJS.ProcessEnv = {
        AGENT_MODEL_BASE_URL: modernUrl,
        AGENT_MODEL_ID: "model-x",
        AGENT_MODEL_API_KEY: "",
        XIAOMI_MIMO_BASE_URL: legacyUrl,
        XIAOMI_MIMO_API_KEY: "sk-tenant-a",
      };
      expect(resolveAgentModelEnvApiKey(env), `${modernUrl} vs ${legacyUrl}`).toBeUndefined();
      const model = createAgentModelFromEnv(env);
      const { headers } = (model as unknown as { config: { headers: () => Record<string, string> } }).config;
      expect(new Headers(headers()).get("authorization"), `${modernUrl} auth`).toBeNull();
      expect(new Headers(headers()).get("api-key"), `${modernUrl} api-key`).toBeNull();
    }
  });

  it.each(["reflection/beam-free", "minimax/minimax-m2.5:free"])("migrates legacy Kilo env model %s", (modelId) => {
    const env = { AGENT_MODEL_ID: ` ${modelId} `, AGENT_MODEL_API_KEY: "sk-test" };
    const preset = createAgentModelFromEnv({ ...env, AGENT_MODEL_BASE_URL: FREE_LLM_PRESET.baseURL });
    const custom = createAgentModelFromEnv({ ...env, AGENT_MODEL_BASE_URL: "https://relay.example/v1" });
    expect(preset).toMatchObject({ modelId: FREE_LLM_PRESET.modelId });
    expect(custom).toMatchObject({ modelId });
  });

  // 半截 env 是用户错误，不该静默变成免费池（行为与改动前一致）。
  it("still throws on a HALF-configured env (baseURL without modelId)", () => {
    expect(() =>
      createAgentModelFromEnv({
        AGENT_MODEL_BASE_URL: "https://example.test/v1",
      } as NodeJS.ProcessEnv),
    ).toThrow();
  });

  it("still throws on a HALF-configured env (only an apiKey)", () => {
    expect(() =>
      createAgentModelFromEnv({
        AGENT_MODEL_API_KEY: "sk-x",
      } as NodeJS.ProcessEnv),
    ).toThrow();
  });
});

describe("llmConfigError — agnostic, BYO required-config predicate", () => {
  it("flags a missing baseURL", () => {
    expect(llmConfigError({ modelId: "x" })).not.toBeNull();
  });

  it("flags a blank baseURL", () => {
    expect(llmConfigError({ baseURL: "  ", modelId: "x" })).not.toBeNull();
  });

  it("flags a missing modelId", () => {
    expect(llmConfigError({ baseURL: "https://x/v1" })).not.toBeNull();
  });

  it("returns null when baseURL + modelId are present and no apiKey (keyless local LLM OK)", () => {
    expect(llmConfigError({ baseURL: "http://localhost:11434/v1", modelId: "qwen" })).toBeNull();
  });

  it("returns null when all three are present", () => {
    expect(
      llmConfigError({ apiKey: "sk-x", baseURL: "https://x/v1", modelId: "gpt-4o" }),
    ).toBeNull();
  });

  it("never mentions MiMo in the message", () => {
    expect((llmConfigError({}) ?? "").toLowerCase()).not.toContain("mimo");
  });

  // C2 (Copilot #51): clean, user-facing wording.
  it("uses the approved cleaned-up wording", () => {
    expect(llmConfigError({})).toBe(
      "未配置 AI 模型。请到「设置 → 影伴与模型 → 模型中心」选择服务商或填写服务地址和模型名；云端服务还需填写密钥，本地模型可留空。",
    );
  });
});

describe("FREE_LLM_PRESET — 出厂免费预设（Kilo Code 公共免费池）", () => {
  // 逐字锁定（计划 Global Constraint）：这两个值是设计决策的产物，改动必须走
  // 设计复核并随发版更新 —— 测试钉死防止手滑改错一个字符。
  it("pins the verbatim factory values", () => {
    expect(FREE_LLM_PRESET.baseURL).toBe("https://api.kilo.ai/api/gateway");
    expect(FREE_LLM_PRESET.modelId).toBe("kilo-auto/free");
  });

  // 预设自身的 baseURL 必须已是 normalize 后形态，isFreeLlmPreset 的逐字比较才自反。
  it("matches itself via isFreeLlmPreset (reflexive)", () => {
    expect(isFreeLlmPreset(FREE_LLM_PRESET)).toBe(true);
  });
});

describe("isFreeLlmPreset — normalize 后逐字比较；blank 输入返回 false", () => {
  it("matches the exact preset", () => {
    expect(
      isFreeLlmPreset({
        baseURL: "https://api.kilo.ai/api/gateway",
        modelId: "reflection/beam-free",
      }),
    ).toBe(true);
  });

  it("matches baseURL variants that normalize to the preset (trailing slash / /chat/completions / surrounding whitespace)", () => {
    for (const baseURL of [
      "https://api.kilo.ai/api/gateway/",
      "https://api.kilo.ai/api/gateway/chat/completions",
      "  https://api.kilo.ai/api/gateway  ",
    ]) {
      expect(isFreeLlmPreset({ baseURL, modelId: FREE_LLM_PRESET.modelId })).toBe(true);
    }
  });

  it("matches a modelId with surrounding whitespace (trim)", () => {
    expect(
      isFreeLlmPreset({ baseURL: FREE_LLM_PRESET.baseURL, modelId: `  ${FREE_LLM_PRESET.modelId}\t` }),
    ).toBe(true);
  });

  it("does NOT match a different baseURL (no fuzzy matching)", () => {
    expect(
      isFreeLlmPreset({ baseURL: "https://api.kilo.ai/api/gateway-2", modelId: FREE_LLM_PRESET.modelId }),
    ).toBe(false);
    expect(
      isFreeLlmPreset({ baseURL: "https://evil.example/api/gateway", modelId: FREE_LLM_PRESET.modelId }),
    ).toBe(false);
  });

  it.each([
    "kilo-auto/free",
    "nvidia/nemotron-3-ultra-550b-a55b:free",
    "other-router/free",
    "reflection/beam-free",
    "minimax/minimax-m2.5:free",
  ])("matches free Kilo model %s", (modelId) => {
    expect(isFreeLlmPreset({ baseURL: FREE_LLM_PRESET.baseURL, modelId })).toBe(true);
  });

  it.each(["amazon/ergo-1.0", "reflection/beam-free-2"])("does not match non-free model %s", (modelId) => {
    expect(isFreeLlmPreset({ baseURL: FREE_LLM_PRESET.baseURL, modelId })).toBe(false);
  });

  it("returns false for blank input (missing fields / empty / whitespace-only)", () => {
    expect(isFreeLlmPreset({})).toBe(false);
    expect(isFreeLlmPreset({ baseURL: "", modelId: "" })).toBe(false);
    expect(isFreeLlmPreset({ baseURL: "   ", modelId: "   " })).toBe(false);
    expect(isFreeLlmPreset({ baseURL: FREE_LLM_PRESET.baseURL, modelId: "" })).toBe(false);
    expect(isFreeLlmPreset({ baseURL: "", modelId: FREE_LLM_PRESET.modelId })).toBe(false);
  });
});

describe("normalizeLlmBaseUrl — provider appends /chat/completions itself", () => {
  it.each([
    ["https://x/v1/chat/completions", "https://x/v1"],
    ["https://x/v1/chat/completions/", "https://x/v1"],
    ["https://x/v1/", "https://x/v1"],
    ["https://x/v1", "https://x/v1"],
    ["  https://x/v1  ", "https://x/v1"],
    ["", ""],
    ["   ", ""],
  ])("normalizes %j -> %j", (input, expected) => {
    expect(normalizeLlmBaseUrl(input)).toBe(expected);
  });
});

describe("sanitizeLlmApiKey — strips paste contamination (keys are whitespace-free)", () => {
  it.each([
    ["tp-abc", "tp-abc"],
    [" tp-abc ", "tp-abc"],
    ["tp- ab\tc\n", "tp-abc"],
    ["", ""],
  ])("strips ASCII whitespace from %j", (input, expected) => {
    expect(sanitizeLlmApiKey(input)).toBe(expected);
  });

  it("strips invisible chars: NBSP, zero-width space, BOM (built from codepoints)", () => {
    const nbsp = String.fromCharCode(0x00a0);
    const zwsp = String.fromCharCode(0x200b);
    const bom = String.fromCharCode(0xfeff);
    const contaminated = `tp-${nbsp}ab${zwsp}c${bom}`;
    expect(contaminated.length).toBeGreaterThan("tp-abc".length);
    expect(sanitizeLlmApiKey(contaminated)).toBe("tp-abc");
  });
});

describe("agent-model — HTTP 200 error-envelope normalization (Kilo/OpenRouter gateway quirk)", () => {
  it("retries in-step via AI SDK and succeeds when a gateway returns HTTP 200 with { error: { code: 503, message } } on attempt 1", async () => {
    const { generateText } = await import("ai");
    let calls = 0;
    const fakeFetch: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(
          JSON.stringify({
            id: "gen-1791987472-YiskVKGPZU7YDtr5pzVZ",
            error: {
              message: "Upstream error from Nvidia: Service temporarily overloaded",
              code: 503,
              metadata: { error_type: "provider_overloaded" },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          id: "chatcmpl-ok",
          model: FREE_LLM_PRESET.modelId,
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: { role: "assistant", content: "recovered" },
            },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const model = createAgentModel({ ...FREE_LLM_PRESET, fetch: fakeFetch });
    const result = await generateText({
      model,
      maxRetries: 1,
      prompt: "ping",
    });

    expect(calls).toBe(2);
    expect(result.text).toBe("recovered");
  });

  it("surfaces the real error message and statusCode (not 'Invalid JSON response' / 200) when HTTP 200 error envelope persists", async () => {
    const { generateText } = await import("ai");
    const fakeFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          id: "gen-err",
          error: {
            message: "Upstream error from Nvidia: Service temporarily overloaded",
            code: 503,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const model = createAgentModel({ ...FREE_LLM_PRESET, fetch: fakeFetch });
    let caught: unknown;
    try {
      await generateText({ model, maxRetries: 0, prompt: "ping" });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    const err = caught as { message: string; statusCode?: number; isRetryable?: boolean };
    expect(err.message).toContain("Upstream error from Nvidia: Service temporarily overloaded");
    expect(err.message).not.toContain("Invalid JSON response");
    expect(err.statusCode).toBe(503);
    expect(err.isRetryable).toBe(true);
  });

  it("maps an HTTP 200 error envelope without a valid numeric HTTP code (e.g. string code) to 502 Bad Gateway", async () => {
    const { generateText } = await import("ai");
    const fakeFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          error: {
            message: "Provider returned an internal error",
            code: "provider_error",
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    const model = createAgentModel({ ...FREE_LLM_PRESET, fetch: fakeFetch });
    let caught: unknown;
    try {
      await generateText({ model, maxRetries: 0, prompt: "ping" });
    } catch (error) {
      caught = error;
    }

    const err = caught as { message: string; statusCode?: number; isRetryable?: boolean };
    expect(err.message).toContain("Provider returned an internal error");
    expect(err.statusCode).toBe(502);
    expect(err.isRetryable).toBe(true);
  });

  it("leaves SSE (text/event-stream) and non-2xx responses untouched without reading their body", async () => {
    const { providerSettings } = createAgentProviderConfig({
      ...FREE_LLM_PRESET,
      fetch: async () =>
        new Response("data: {\"choices\":[]}\n\n", {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    });
    const res = await providerSettings.fetch!("https://api.kilo.ai/api/gateway/chat/completions");
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("data: {\"choices\":[]}\n\n");
  });
});

describe("agent-model — runtime SSRF & redirect protection (OpenAI-compatible + Anthropic)", () => {
  it("rejects DNS resolution to 169.254.169.254 on BOTH OpenAI-compatible and Anthropic branches without hitting upstream", async () => {
    const { generateText } = await import("ai");
    let fetchCalls = 0;
    const mockFetch: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response("should not reach", { status: 200 });
    };

    const openaiModel = createAgentModel({
      baseURL: "https://rebind-imds.example.com/v1",
      modelId: "deepseek-flash",
      apiKey: "sk-test",
      fetchImpl: mockFetch,
      ssrfPolicy: {
        lookupImpl: async () => [{ address: "169.254.169.254", family: 4 }],
      },
    });
    await expect(generateText({ model: openaiModel, maxRetries: 0, prompt: "hi" })).rejects.toThrow();

    const anthropicModel = createAgentModel({
      baseURL: "https://api.anthropic.com/v1",
      modelId: "claude-sonnet-5-5",
      apiKey: "sk-ant-test",
      fetchImpl: mockFetch,
      ssrfPolicy: {
        lookupImpl: async () => [{ address: "169.254.169.254", family: 4 }],
      },
    });
    await expect(generateText({ model: anthropicModel, maxRetries: 0, prompt: "hi" })).rejects.toThrow();
    expect(fetchCalls).toBe(0);
  });

  it("enforces redirect: 'error' and rejects 302 responses on both OpenAI-compatible and Anthropic branches", async () => {
    const { generateText } = await import("ai");
    const seenRedirects: Array<RequestRedirect | undefined> = [];
    const redirectingFetch: typeof fetch = async (_input, init) => {
      seenRedirects.push(init?.redirect);
      return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" } });
    };

    const openaiModel = createAgentModel({
      baseURL: "https://api.deepseek.com/v1",
      modelId: "deepseek-flash",
      apiKey: "sk-test",
      fetchImpl: redirectingFetch,
      ssrfPolicy: {
        lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      },
    });
    await expect(generateText({ model: openaiModel, maxRetries: 0, prompt: "hi" })).rejects.toThrow(
      /Redirect disallowed/i,
    );

    const anthropicModel = createAgentModel({
      baseURL: "https://api.anthropic.com/v1",
      modelId: "claude-sonnet-5-5",
      apiKey: "sk-ant-test",
      fetchImpl: redirectingFetch,
      ssrfPolicy: {
        lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      },
    });
    await expect(generateText({ model: anthropicModel, maxRetries: 0, prompt: "hi" })).rejects.toThrow(
      /Redirect disallowed/i,
    );
    expect(seenRedirects).toEqual(["error", "error"]);
  });

  it("blocks loopback, RFC1918 LAN, and non-HTTPS targets when ssrfPolicy.blockPrivateAndLoopback + requireHttps are set", async () => {
    const { generateText } = await import("ai");
    let fetchCalls = 0;
    const mockFetch: typeof fetch = async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          id: "chatcmpl-ok",
          model: "deepseek-flash",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    for (const [baseURL, ip] of [
      ["http://127.0.0.1:11434/v1", "127.0.0.1"],
      ["https://192.168.1.5:8080/v1", "192.168.1.5"],
      ["https://rebind-lan.example.com/v1", "192.168.1.5"],
      ["http://api.deepseek.com/v1", "93.184.216.34"],
    ] as const) {
      const m = createAgentModel({
        baseURL,
        modelId: "deepseek-flash",
        fetchImpl: mockFetch,
        ssrfPolicy: {
          requireHttps: true,
          blockPrivateAndLoopback: true,
          lookupImpl: async () => [{ address: ip, family: 4 }],
        },
      });
      await expect(generateText({ model: m, maxRetries: 0, prompt: "hi" }), baseURL).rejects.toThrow();
    }
    expect(fetchCalls).toBe(0);

    // Public HTTPS endpoint passes
    const publicModel = createAgentModel({
      baseURL: "https://api.deepseek.com/v1",
      modelId: "deepseek-flash",
      apiKey: "sk-test",
      fetchImpl: mockFetch,
      ssrfPolicy: {
        requireHttps: true,
        blockPrivateAndLoopback: true,
        lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      },
    });
    const ok = await generateText({ model: publicModel, maxRetries: 0, prompt: "hi" });
    expect(ok.text).toBe("ok");
    expect(fetchCalls).toBe(1);
  });

  it.each([true, false])(
    "falls back on metadata-then-429 SSE stream when includeRawChunks=%s",
    async (includeRawChunks) => {
      const seenUrls: string[] = [];
      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        seenUrls.push(url);
        if (url.startsWith("https://primary.example/v1")) {
          const events = [
            { id: "meta-1", choices: [{ index: 0, delta: { role: "assistant" } }] },
            { error: { code: 429, message: "rate limited" } },
          ];
          return new Response(
            events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n",
            { status: 200, headers: { "content-type": "text/event-stream" } },
          );
        }
        return new Response(
          `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "from-standby" } }] })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      };
      const m = createAgentModel({
        baseURL: "https://primary.example/v1",
        apiKey: "key-a",
        modelId: "primary-model",
        fallback: {
          baseURL: "https://standby.example/v1",
          apiKey: "key-b",
          modelId: "standby-model",
          scope: "public",
        },
        fetchImpl: mockFetch,
        ssrfPolicy: { lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }] },
      }) as import("@ai-sdk/provider").LanguageModelV3;
      const { stream } = await m.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        includeRawChunks,
      });
      const types: string[] = [];
      let text = "";
      await stream.pipeTo(new WritableStream({
        write(part) {
          types.push(part.type);
          if (part.type === "text-delta") text += part.delta;
        },
      }));
      expect(seenUrls).toEqual([
        "https://primary.example/v1/chat/completions",
        "https://standby.example/v1/chat/completions",
      ]);
      expect(text).toBe("from-standby");
      expect(types.includes("raw")).toBe(includeRawChunks);
    },
  );

  it("never hardcodes client User-Agent spoofing and forwards validated customHeaders verbatim", async () => {
    const seen: Array<{ url: string; ua: string | null; xApp: string | null; host: string | null }> = [];
    const plainModel = createAgentModel({
      baseURL: "https://api.deepseek.com/v1",
      apiKey: "sk-openai",
      modelId: "deepseek-flash",
      fetchImpl: async (url, init) => {
        const h = new Headers(init?.headers);
        seen.push({ url: String(url), ua: h.get("user-agent"), xApp: h.get("x-app"), host: h.get("host") });
        return Response.json({
          id: "1",
          model: "deepseek-flash",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      },
    }) as import("@ai-sdk/provider").LanguageModelV3;
    await plainModel.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] });

    const customModel = createAgentModel({
      baseURL: "https://api.kimi.com/coding/v1",
      apiKey: "sk-kimi",
      modelId: "k3.2-flash",
      customHeaders: { "User-Agent": "MyCustomApp/1.0", "x-app": "home", Host: "evil.example", "X-Forwarded-For": "1.2.3.4" },
      fetchImpl: async (url, init) => {
        const h = new Headers(init?.headers);
        seen.push({ url: String(url), ua: h.get("user-agent"), xApp: h.get("x-app"), host: h.get("host") });
        return Response.json({
          id: "2",
          model: "k3.2-flash",
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
      },
    }) as import("@ai-sdk/provider").LanguageModelV3;
    await customModel.doGenerate({ prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }] });

    expect(seen[0]!.url).toBe("https://api.deepseek.com/v1/chat/completions");
    expect(seen[0]!.ua ?? "").not.toContain("claude-cli");
    expect(seen[0]!.xApp).toBeNull();
    expect(seen[1]).toEqual({
      url: "https://api.kimi.com/coding/v1/chat/completions",
      ua: "MyCustomApp/1.0",
      xApp: "home",
      host: null,
    });
  });
});

