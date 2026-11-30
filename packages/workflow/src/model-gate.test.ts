import { afterEach, describe, expect, it, vi } from "vitest";
import { buildReasoningProviderOptions, createAgentModel, createAgentProviderConfig } from "./agent-model.js";
import {
  BUILTIN_FALLBACK_CATALOG,
  FREE_LLM_PRESET,
  MODEL_GATE_MIN_RELEASE_DATE,
  evaluateModelCapability,
  isAnthropicBaseUrl,
  lookupModelInCatalog,
  normalizeLlmBaseUrl,
} from "./model-gate-shared.js";
import { clearModelCatalogCache, fetchDistilledModelCatalog, probeModelToolCapability } from "./model-gate.js";

describe("model-gate-shared & catalog normalization", () => {
  it("ships real 2026-06+ models in BUILTIN_FALLBACK_CATALOG that all pass the capability gate", () => {
    const entries = Object.values(BUILTIN_FALLBACK_CATALOG);
    expect(entries.length).toBeGreaterThanOrEqual(20);
    for (const item of entries) {
      expect(item.releaseDate).toBeTruthy();
      expect(item.releaseDate! >= MODEL_GATE_MIN_RELEASE_DATE).toBe(true);
      expect(item.toolCall).toBe(true);
      expect(item.context).toBeGreaterThanOrEqual(128_000);
      const verdict = evaluateModelCapability({
        baseURL: "https://api.example.com/v1",
        modelId: item.id,
        catalog: BUILTIN_FALLBACK_CATALOG,
      });
      expect(verdict.status).toBe("pass");
    }
  });

  it("normalizes provider prefixes, routing tags, date suffixes, dot/hyphen variants, and mixed case", () => {
    expect(lookupModelInCatalog("anthropic/claude-sonnet-5-5", BUILTIN_FALLBACK_CATALOG)?.id).toBe(
      "claude-sonnet-5-5",
    );
    expect(lookupModelInCatalog("claude-sonnet-5.5:exacto", BUILTIN_FALLBACK_CATALOG)?.id).toBe(
      "claude-sonnet-5-5",
    );
    expect(lookupModelInCatalog("claude-sonnet-5-5-20260928", BUILTIN_FALLBACK_CATALOG)?.id).toBe(
      "claude-sonnet-5-5",
    );
    expect(lookupModelInCatalog("openai/gpt-6-2-sol:nitro", BUILTIN_FALLBACK_CATALOG)?.id).toBe("gpt-6.2-sol");
    expect(lookupModelInCatalog("deepseek/deepseek-flash:online", BUILTIN_FALLBACK_CATALOG)?.id).toBe(
      "deepseek-flash",
    );
    expect(lookupModelInCatalog("MiniMax-M3.1-Flash", BUILTIN_FALLBACK_CATALOG)?.id).toBe("MiniMax-M3.1-Flash");
    expect(lookupModelInCatalog("deepseek-ai/DeepSeek-V4.1-Flash", BUILTIN_FALLBACK_CATALOG)?.id).toBe(
      "deepseek-v4.1-flash",
    );
    expect(lookupModelInCatalog("deepseek-v4.1-flash-1017", BUILTIN_FALLBACK_CATALOG)?.id).toBe(
      "deepseek-v4.1-flash",
    );
    expect(lookupModelInCatalog("gpt-6.1-sol", BUILTIN_FALLBACK_CATALOG)?.id).toBe("gpt-6.1-sol");
  });

  it("returns accurate verdicts for free preset, deprecated, no-tools, small-context, outdated, and unknown models", () => {
    const customCatalog = {
      ...BUILTIN_FALLBACK_CATALOG,
      "old-deprecated": {
        id: "old-deprecated",
        name: "Old Deprecated",
        provider: "test",
        releaseDate: "2026-09-01",
        toolCall: true,
        structuredOutput: true,
        context: 256_000,
        output: 32_000,
        status: "deprecated",
      },
      "no-tools-model": {
        id: "no-tools-model",
        name: "No Tools",
        provider: "test",
        releaseDate: "2026-09-01",
        toolCall: false,
        structuredOutput: false,
        context: 256_000,
        output: 32_000,
      },
      "tiny-ctx": {
        id: "tiny-ctx",
        name: "Tiny Ctx",
        provider: "test",
        releaseDate: "2026-09-01",
        toolCall: true,
        structuredOutput: true,
        context: 32_000,
        output: 4_096,
      },
      "legacy-2025": {
        id: "legacy-2025",
        name: "Legacy 2025",
        provider: "test",
        releaseDate: "2025-11-01",
        toolCall: true,
        structuredOutput: true,
        context: 256_000,
        output: 32_000,
      },
    };

    expect(
      evaluateModelCapability({
        baseURL: FREE_LLM_PRESET.baseURL,
        modelId: FREE_LLM_PRESET.modelId,
        catalog: customCatalog,
      }).status,
    ).toBe("free_fallback");

    expect(evaluateModelCapability({ modelId: "old-deprecated", catalog: customCatalog }).status).toBe(
      "warn_deprecated",
    );
    expect(evaluateModelCapability({ modelId: "no-tools-model", catalog: customCatalog }).status).toBe(
      "warn_no_tools",
    );
    expect(evaluateModelCapability({ modelId: "tiny-ctx", catalog: customCatalog }).status).toBe(
      "warn_small_context",
    );
    expect(evaluateModelCapability({ modelId: "legacy-2025", catalog: customCatalog }).status).toBe(
      "warn_outdated",
    );
    expect(evaluateModelCapability({ modelId: "totally-unknown-xyz", catalog: customCatalog }).status).toBe(
      "unknown",
    );
  });

  it("detects Anthropic URLs and strips /chat/completions or /messages suffixes", () => {
    expect(normalizeLlmBaseUrl("https://api.anthropic.com/v1/messages/")).toBe("https://api.anthropic.com/v1");
    expect(normalizeLlmBaseUrl("https://api.deepseek.com/v1/chat/completions")).toBe("https://api.deepseek.com/v1");
    expect(isAnthropicBaseUrl("https://api.anthropic.com/v1")).toBe(true);
    expect(isAnthropicBaseUrl("https://api.minimax.cn/anthropic/v1")).toBe(true);
    expect(isAnthropicBaseUrl("https://api.deepseek.com/v1")).toBe(false);
  });
});

describe("probeModelToolCapability", () => {
  afterEach(() => {
    clearModelCatalogCache();
    vi.restoreAllMocks();
  });

  it("sends tool_choice='auto', max_tokens=8192, and dual Authorization + api-key headers for OpenAI-compatible endpoints", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const userMsg = (capturedBody.messages as Array<{ content: string }>)[1]!.content;
      const nonceMatch = /nonce="([^"]+)"/.exec(userMsg);
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    type: "function",
                    function: {
                      name: "ping_mediary_probe",
                      arguments: JSON.stringify({ nonce: nonceMatch?.[1], ok: true }),
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const res = await probeModelToolCapability({
      baseURL: "https://api.deepseek.com/v1",
      modelId: "deepseek-flash",
      apiKey: "sk-test-12345678",
      fetchImpl: mockFetch,
    });

    expect(res.ok).toBe(true);
    expect(capturedUrl).toBe("https://api.deepseek.com/v1/chat/completions");
    expect(capturedHeaders.Authorization).toBe("Bearer sk-test-12345678");
    expect(capturedHeaders["api-key"]).toBe("sk-test-12345678");
    expect(capturedBody.tool_choice).toBe("auto");
    expect(capturedBody.max_tokens).toBe(8192);
  });

  it("retries automatically with max_completion_tokens when a reasoning endpoint rejects max_tokens with HTTP 400", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      bodies.push(parsed);
      if ("max_tokens" in parsed) {
        return new Response(
          JSON.stringify({
            error: { message: "Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead." },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      const userMsg = (parsed.messages as Array<{ content: string }>)[1]!.content;
      const nonce = /nonce="([^"]+)"/.exec(userMsg)?.[1];
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    type: "function",
                    function: {
                      name: "ping_mediary_probe",
                      arguments: JSON.stringify({ nonce, ok: true }),
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const res = await probeModelToolCapability({
      baseURL: "https://api.openai.com/v1",
      modelId: "gpt-6.2-sol",
      apiKey: "sk-openai-test",
      fetchImpl: mockFetch,
    });

    expect(res.ok).toBe(true);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toHaveProperty("max_tokens", 8192);
    expect(bodies[1]).toHaveProperty("max_completion_tokens", 8192);
    expect(bodies[1]).not.toHaveProperty("max_tokens");
  });

  it("detects HTTP 200 { error } fake-success gateway envelopes", async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ error: { code: 503, message: "Upstream provider overloaded" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    const res = await probeModelToolCapability({
      baseURL: "https://api.kilo.ai/api/gateway",
      modelId: "nvidia/nemotron-3-ultra-550b-a55b:free",
      fetchImpl: mockFetch,
    });

    expect(res.ok).toBe(false);
    expect(res.reason).toBe("gateway_error");
    expect(res.summary).toContain("503");
  });

  it("uses native Anthropic Messages API headers and tool_use schema when targeting api.anthropic.com", async () => {
    let capturedUrl = "";
    let capturedHeaders: Record<string, string> = {};
    let capturedBody: Record<string, unknown> = {};

    const mockFetch: typeof fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const userMsg = (capturedBody.messages as Array<{ content: string }>)[0]!.content;
      const nonce = /nonce="([^"]+)"/.exec(userMsg)?.[1];
      return new Response(
        JSON.stringify({
          type: "message",
          content: [
            {
              type: "tool_use",
              id: "toolu_1",
              name: "ping_mediary_probe",
              input: { nonce, ok: true },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const res = await probeModelToolCapability({
      baseURL: "https://api.anthropic.com/v1",
      modelId: "claude-sonnet-5-5",
      apiKey: "sk-ant-test-9999",
      fetchImpl: mockFetch,
    });

    expect(res.ok).toBe(true);
    expect(capturedUrl).toBe("https://api.anthropic.com/v1/messages");
    expect(capturedHeaders["x-api-key"]).toBe("sk-ant-test-9999");
    expect(capturedHeaders["anthropic-version"]).toBe("2023-06-01");
    expect(capturedHeaders.Authorization).toBeUndefined();
    expect(capturedBody.tool_choice).toEqual({ type: "auto" });
  });
});

describe("createAgentModel protocol routing", () => {
  it("routes Anthropic URLs to native @ai-sdk/anthropic and OpenAI-compatible URLs to @ai-sdk/openai-compatible", () => {
    const anthropicModel = createAgentModel({
      baseURL: "https://api.anthropic.com/v1",
      modelId: "claude-sonnet-5-5",
      apiKey: "sk-ant-123",
    });
    const minimaxAnthropicModel = createAgentModel({
      baseURL: "https://api.minimax.cn/anthropic/v1",
      modelId: "MiniMax-M3.1-Flash",
      apiKey: "sk-mm-123",
    });
    const deepseekModel = createAgentModel({
      baseURL: "https://api.deepseek.com/v1",
      modelId: "deepseek-flash",
      apiKey: "sk-ds-123",
    });

    expect(typeof anthropicModel).toBe("object");
    expect((anthropicModel as { provider?: string }).provider).toContain("anthropic");
    expect((minimaxAnthropicModel as { provider?: string }).provider).toContain("anthropic");
    expect((deepseekModel as { provider?: string }).provider).not.toContain("anthropic");
  });

  it("forces providerSettings.name='google' and backfills missing historical thought_signature on Gemini endpoints", async () => {
    let forwardedBody: Record<string, unknown> = {};
    const mockFetch: typeof fetch = async (_input, init) => {
      forwardedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const { providerSettings } = createAgentProviderConfig({
      baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
      modelId: "gemini-4-neon",
      apiKey: "AIza-test",
      providerName: "mediary-muse",
      fetch: mockFetch,
    });
    expect(providerSettings.name).toBe("google");

    // Third-party relay routing a Gemini model MUST also force `name: "google"` + signature backfill!
    const relayCfg = createAgentProviderConfig({
      baseURL: "https://openrouter.ai/api/v1",
      modelId: "google/gemini-4-neon",
      apiKey: "or-test",
      providerName: "mediary-muse",
    });
    expect(relayCfg.providerSettings.name).toBe("google");

    await providerSettings.fetch!("https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": "999" },
      body: JSON.stringify({
        model: "gemini-4-neon",
        messages: [
          // Turn 1: Real Gemini parallel tool calls — ONLY tc0 carries real signature, tc1 MUST NOT be mutated!
          {
            role: "assistant",
            tool_calls: [
              {
                id: "call_1",
                type: "function",
                function: { name: "searchTmdb", arguments: "{}" },
                extra_content: { google: { thought_signature: "real_sig_abc" } },
              },
              {
                id: "call_2",
                type: "function",
                function: { name: "saveUserMemory", arguments: "{}" },
              },
            ],
          },
          // Turn 2: Historical cross-model assistant parallel tool calls with NO signature — ONLY tc0 gets sentinel!
          {
            role: "assistant",
            tool_calls: [
              {
                id: "call_3",
                type: "function",
                function: { name: "queryLibrary", arguments: "{}" },
              },
              {
                id: "call_4",
                type: "function",
                function: { name: "inspectDrivesAndQueue", arguments: "{}" },
              },
            ],
          },
        ],
      }),
    });

    const sentMsgs = forwardedBody.messages as Array<{
      tool_calls: Array<{ extra_content?: { google?: { thought_signature?: string } } }>;
    }>;
    // Turn 1 untouched: real signature preserved on tc0, parallel tc1 NOT polluted
    expect(sentMsgs[0]?.tool_calls[0]?.extra_content?.google?.thought_signature).toBe("real_sig_abc");
    expect(sentMsgs[0]?.tool_calls[1]?.extra_content).toBeUndefined();
    // Turn 2 backfilled ONLY on tc0
    expect(sentMsgs[1]?.tool_calls[0]?.extra_content?.google?.thought_signature).toBe(
      "skip_thought_signature_validator",
    );
    expect(sentMsgs[1]?.tool_calls[1]?.extra_content).toBeUndefined();
  });

  it("builds vendor-safe high reasoning providerOptions without breaking legacy models or third-party relays", () => {
    expect(
      buildReasoningProviderOptions({
        baseURL: "https://api.anthropic.com/v1",
        modelId: "claude-opus-5-5",
      }),
    ).toEqual({ anthropic: { thinking: { type: "adaptive" }, effort: "high" } });

    expect(
      buildReasoningProviderOptions({
        baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
        modelId: "gemini-4-neon",
      }),
    ).toEqual({ openaiCompatible: { reasoningEffort: "high" } });

    // Vertex AI endpoint must also receive Gemini reasoningEffort
    expect(
      buildReasoningProviderOptions({
        baseURL: "https://us-central1-aiplatform.googleapis.com/v1beta1/projects/p/locations/us-central1/endpoints/openapi",
        modelId: "gemini-4-neon",
      }),
    ).toEqual({ openaiCompatible: { reasoningEffort: "high" } });

    expect(
      buildReasoningProviderOptions({
        baseURL: "https://api.openai.com/v1",
        modelId: "gpt-6.2-sol",
      }),
    ).toEqual({ openaiCompatible: { reasoningEffort: "high" } });

    // Legacy non-reasoning OpenAI models and custom relays must receive `undefined`
    expect(
      buildReasoningProviderOptions({
        baseURL: "https://api.openai.com/v1",
        modelId: "gpt-4o",
      }),
    ).toBeUndefined();
    expect(
      buildReasoningProviderOptions({
        baseURL: "https://relay.example.com/v1",
        modelId: "claude-opus-5-5",
      }),
    ).toBeUndefined();
  });

  it("preserves status='deprecated' through fetchDistilledModelCatalog so warn_deprecated actually triggers", async () => {
    clearModelCatalogCache();
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          v: 2,
          updatedAt: "2026-11-30T00:00:00.000Z",
          count: 1,
          models: {
            "retired-flagship": {
              id: "retired-flagship",
              name: "Retired Flagship",
              provider: "openai",
              releaseDate: "2026-07-01",
              toolCall: true,
              structuredOutput: true,
              context: 256_000,
              output: 32_000,
              status: "deprecated",
            },
          },
          providerModels: {},
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    const catalog = await fetchDistilledModelCatalog({
      url: "https://proxy.example/models",
      fetchImpl: mockFetch,
    });
    const verdict = evaluateModelCapability({ modelId: "retired-flagship", catalog });
    expect(verdict.status).toBe("warn_deprecated");
    clearModelCatalogCache();
  });

  it("blocks literal 198.18.0.0/15 Fake-IP and wildcard DNS reflectors in resolveAndValidateEndpointUrl", async () => {
    const { resolveAndValidateEndpointUrl } = await import("./model-gate.js");
    const r1 = await resolveAndValidateEndpointUrl("http://198.18.0.1/v1");
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.reason).toBe("blocked_host");

    const r2 = await resolveAndValidateEndpointUrl("http://169.254.169.254.nip.io/v1");
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.reason).toBe("blocked_host");

    const r3 = await resolveAndValidateEndpointUrl("http://127.0.0.1.sslip.io/v1");
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.reason).toBe("blocked_host");

    // Public FQDN resolving to 198.18.x.x is blocked by default, and allowed ONLY when MEDIARY_ALLOW_PROXY_FAKE_IP=1
    const prev = process.env.MEDIARY_ALLOW_PROXY_FAKE_IP;
    try {
      delete process.env.MEDIARY_ALLOW_PROXY_FAKE_IP;
      const blockedByDefault = await resolveAndValidateEndpointUrl("https://api.example.com/v1", {
        lookupImpl: async () => [{ address: "198.18.42.10", family: 4 }],
      });
      expect(blockedByDefault.ok).toBe(false);

      process.env.MEDIARY_ALLOW_PROXY_FAKE_IP = "1";
      const allowedWithOptIn = await resolveAndValidateEndpointUrl("https://api.example.com/v1", {
        lookupImpl: async () => [{ address: "198.18.42.10", family: 4 }],
      });
      expect(allowedWithOptIn.ok).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.MEDIARY_ALLOW_PROXY_FAKE_IP;
      else process.env.MEDIARY_ALLOW_PROXY_FAKE_IP = prev;
    }
  });
});
