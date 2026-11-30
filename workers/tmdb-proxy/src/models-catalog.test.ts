import { describe, expect, it } from "vitest";
import { handleTmdbProxy, runScheduledModelsRefresh, type KvLike } from "./handler";
import { MODELS_CATALOG_KV_KEY, MODELS_CATALOG_MAX_BYTES, distillModelsDevPayload } from "./models-catalog";

function fakeKv(): KvLike & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    async get(key) {
      return store.get(key) ?? null;
    },
    async put(key, value) {
      store.set(key, value);
    },
  };
}

describe("distillModelsDevPayload (v2 3-tier priority)", () => {
  it("prioritizes Tier 0 first-party and Tier 1 -cn clouds ahead of aggregators, filtering deprecated & image-only models", () => {
    const raw = {
      // Alphabetically earlier aggregator must NOT hijack first-party bare IDs!
      kilo: {
        id: "kilo",
        models: {
          "deepseek/deepseek-flash": {
            id: "deepseek/deepseek-flash",
            name: "Kilo Proxy DeepSeek Flash",
            tool_call: true,
            release_date: "2026-10-17",
            limit: { context: 1048576, output: 65536 },
          },
          "old-aggregator-2025": {
            id: "old-aggregator-2025",
            name: "Old Aggregator Model",
            tool_call: true,
            release_date: "2025-05-01",
            limit: { context: 128000, output: 8192 },
          },
        },
      },
      deepseek: {
        id: "deepseek",
        models: {
          "deepseek-flash": {
            id: "deepseek-flash",
            name: "DeepSeek V4.1 Flash",
            tool_call: true,
            structured_output: true,
            reasoning: true,
            release_date: "2026-10-17",
            canonical_model_id: "deepseek/deepseek-v4.1-flash-1017",
            cost: { input: 0.15, output: 0.6 },
            modalities: { input: ["text"], output: ["text"] },
            limit: { context: 1048576, output: 393216 },
          },
          "deepseek-deprecated": {
            id: "deepseek-deprecated",
            name: "Deprecated DeepSeek",
            status: "deprecated",
            tool_call: true,
            release_date: "2026-07-01",
            limit: { context: 128000, output: 8192 },
          },
        },
      },
      "alibaba-cn": {
        id: "alibaba-cn",
        models: {
          "qwen3.8-flash": {
            id: "qwen3.8-flash",
            name: "Qwen 3.8 Flash",
            tool_call: true,
            release_date: "2026-08-26",
            modalities: { input: ["text", "image"], output: ["text"] },
            limit: { context: 1000000, output: 65536 },
          },
          // Alibaba resells Moonshot Kimi — Tier 0 moonshotai-cn MUST still win bare-id ownership!
          "kimi-k3.1-pro": {
            id: "kimi-k3.1-pro",
            name: "Alibaba Resold Kimi",
            tool_call: true,
            release_date: "2026-10-23",
            limit: { context: 1000000, output: 65536 },
          },
          "qwen-image-2.0-pro": {
            id: "qwen-image-2.0-pro",
            name: "Qwen Image 2.0",
            tool_call: false,
            release_date: "2026-09-01",
            modalities: { input: ["text"], output: ["image"] },
            limit: { context: 32000, output: 1024 },
          },
        },
      },
      "moonshotai-cn": {
        id: "moonshotai-cn",
        models: {
          "kimi-k3.1-pro": {
            id: "kimi-k3.1-pro",
            name: "Kimi K3.1 Pro",
            tool_call: true,
            release_date: "2026-10-23",
            limit: { context: 1000000, output: 65536 },
          },
        },
      },
      reseller_old: {
        id: "reseller_old",
        models: {
          "legacy-2023": {
            id: "legacy-2023",
            name: "Old Model",
            tool_call: false,
            release_date: "2023-11-01",
            limit: { context: 16384, output: 4096 },
          },
        },
      },
    };

    const catalog = distillModelsDevPayload(raw, "2026-11-30T00:00:00.000Z");
    expect(catalog.v).toBe(2);
    // First-party deepseek & moonshotai-cn beat aggregators & multi-model clouds (alibaba-cn)!
    expect(catalog.models["deepseek-flash"]).toMatchObject({
      provider: "deepseek",
      releaseDate: "2026-10-17",
      toolCall: true,
      structuredOutput: true,
      reasoning: true,
      cost: { input: 0.15, output: 0.6 },
      context: 1048576,
    });
    expect(catalog.models["kimi-k3.1-pro"]?.provider).toBe("moonshotai-cn");
    // Tier 0 deprecated models stay indexed with `status: "deprecated"` (so `warn_deprecated` triggers)
    // while NEVER appearing in `providerModels` recommended pickers!
    expect(catalog.models["deepseek-deprecated"]).toMatchObject({
      provider: "deepseek",
      status: "deprecated",
    });
    expect(catalog.providerModels["deepseek"]?.some((m) => m.id === "deepseek-deprecated")).toBe(false);
    // Image-only & old aggregator & old reseller are dropped
    expect(catalog.models["qwen-image-2.0-pro"]).toBeUndefined();
    expect(catalog.models["old-aggregator-2025"]).toBeUndefined();
    expect(catalog.models["legacy-2023"]).toBeUndefined();
    // Per-provider picker groups include mainland -cn clouds with vision tag
    expect(catalog.providerModels["alibaba-cn"]?.some((m) => m.id === "qwen3.8-flash" && m.vision === true)).toBe(true);
    expect(catalog.providerModels["moonshotai-cn"]?.[0]?.id).toBe("kimi-k3.1-pro");
  });

  it("retains Tier 0 deprecated models (including pre-2024) even when a provider has >18 active models", () => {
    const openaiModels: Record<string, unknown> = {};
    for (let i = 0; i < 24; i += 1) {
      openaiModels[`gpt-6-active-${i}`] = {
        id: `gpt-6-active-${i}`,
        name: `GPT 6 Active ${i}`,
        tool_call: true,
        release_date: "2026-10-01",
        limit: { context: 256_000, output: 32_000 },
      };
    }
    openaiModels["gpt-3.5-turbo"] = {
      id: "gpt-3.5-turbo",
      name: "GPT-3.5 Turbo",
      status: "deprecated",
      tool_call: true,
      release_date: "2023-03-01",
      limit: { context: 16_385, output: 4_096 },
    };
    const distilled = distillModelsDevPayload({ openai: { id: "openai", models: openaiModels } });
    expect(distilled.models["gpt-3.5-turbo"]).toMatchObject({
      provider: "openai",
      status: "deprecated",
    });
    expect(distilled.providerModels.openai?.some((m) => m.id === "gpt-3.5-turbo")).toBe(false);
  });

  it("caps distilled payload strictly within the 75 KB budget even with hundreds of upstream models", () => {
    const bigRaw: Record<string, { id: string; models: Record<string, unknown> }> = {};
    for (const p of ["openai", "anthropic", "deepseek", "openrouter", "siliconflow", "longtail_a", "longtail_b"]) {
      const models: Record<string, unknown> = {};
      for (let i = 0; i < 120; i++) {
        models[`${p}-model-${i}`] = {
          id: `${p}-model-${i}`,
          name: `${p} Model ${i}`,
          tool_call: true,
          structured_output: true,
          release_date: "2026-10-01",
          limit: { context: 256_000, output: 32_000 },
        };
      }
      bigRaw[p] = { id: p, models };
    }
    const distilled = distillModelsDevPayload(bigRaw, "2026-11-30T00:00:00.000Z");
    const sizeBytes = Buffer.byteLength(JSON.stringify(distilled), "utf8");
    expect(sizeBytes).toBeLessThanOrEqual(MODELS_CATALOG_MAX_BYTES);
    // Every picker entry must still resolve inside the canonical `models` index!
    for (const entries of Object.values(distilled.providerModels)) {
      for (const entry of entries) {
        const lower = entry.id.toLowerCase();
        const bare = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
        expect(distilled.models[bare]).toBeDefined();
      }
    }
  });

  it("caps distilled payload strictly within 75 KB even with huge multibyte upstream model names", () => {
    const hugeName = "超大汉字模型名称".repeat(400); // ~9.6 KB per entry in UTF-8
    const bigRaw: Record<string, { id: string; models: Record<string, unknown> }> = {
      deepseek: {
        id: "deepseek",
        models: Object.fromEntries(
          Array.from({ length: 12 }, (_, i) => [
            `deepseek-giant-${i}`,
            {
              id: `deepseek-giant-${i}`,
              name: `${hugeName}-${i}`,
              tool_call: true,
              structured_output: true,
              release_date: "2026-10-01",
              limit: { context: 256_000, output: 32_000 },
            },
          ]),
        ),
      },
    };
    const distilled = distillModelsDevPayload(bigRaw, "2026-11-30T00:00:00.000Z");
    expect(Buffer.byteLength(JSON.stringify(distilled), "utf8")).toBeLessThanOrEqual(MODELS_CATALOG_MAX_BYTES);
  });

  it("throws on malformed or empty 0-model upstream payloads so KV snapshots are never overwritten with empty data", async () => {
    expect(() => distillModelsDevPayload(null, "2026-11-30T00:00:00.000Z")).toThrow(/invalid payload/i);
    expect(() => distillModelsDevPayload({}, "2026-11-30T00:00:00.000Z")).toThrow(/0 eligible models/i);

    const kv = fakeKv();
    let nowMs = Date.parse("2026-11-30T00:00:00.000Z");
    const validSample = {
      deepseek: {
        models: {
          "deepseek-flash": {
            id: "deepseek-flash",
            name: "DeepSeek V4.1 Flash",
            tool_call: true,
            release_date: "2026-10-17",
            limit: { context: 1048576, output: 393216 },
          },
        },
      },
    };

    await runScheduledModelsRefresh({
      kv,
      now: () => nowMs,
      originFetch: async () => new Response(JSON.stringify(validSample), { status: 200 }),
    });
    const healthySnapshot = kv.store.get(MODELS_CATALOG_KV_KEY);
    expect(healthySnapshot).toBeTruthy();

    // Cron receives HTTP 200 `{}` (0 models) -> MUST NOT overwrite KV snapshot!
    nowMs += 25 * 60 * 60 * 1000;
    await runScheduledModelsRefresh({
      kv,
      now: () => nowMs,
      originFetch: async () => new Response(JSON.stringify({}), { status: 200 }),
    });
    expect(kv.store.get(MODELS_CATALOG_KV_KEY)).toBe(healthySnapshot);

    // On-demand GET /models with stale KV + HTTP 200 `{}` upstream -> serves STALE healthy snapshot!
    const staleRes = await handleTmdbProxy({
      request: new Request("https://proxy.example/models"),
      kv,
      token: "unused",
      now: () => nowMs,
      originFetch: async () => new Response(JSON.stringify({}), { status: 200 }),
    });
    expect(staleRes.status).toBe(200);
    expect(staleRes.headers.get("X-Cache")).toBe("STALE");
    const staleJson = (await staleRes.json()) as { count: number; models: Record<string, unknown> };
    expect(staleJson.count).toBe(1);
    expect(staleJson.models["deepseek-flash"]).toBeDefined();
    expect(kv.store.get(MODELS_CATALOG_KV_KEY)).toBe(healthySnapshot);
  });

  it("serves GET /models via KV cache, pre-warms via cron, and falls back to STALE on outage", async () => {
    const kv = fakeKv();
    let nowMs = Date.parse("2026-11-30T00:00:00.000Z");
    const sample = {
      deepseek: {
        models: {
          "deepseek-flash": {
            id: "deepseek-flash",
            name: "DeepSeek V4.1 Flash",
            tool_call: true,
            release_date: "2026-10-17",
            limit: { context: 1048576, output: 393216 },
          },
        },
      },
    };

    await runScheduledModelsRefresh({
      kv,
      now: () => nowMs,
      originFetch: async () => new Response(JSON.stringify(sample), { status: 200 }),
    });
    expect(kv.store.has(MODELS_CATALOG_KV_KEY)).toBe(true);

    const hit = await handleTmdbProxy({
      request: new Request("https://proxy.example/models"),
      kv,
      token: "unused",
      now: () => nowMs,
      originFetch: async () => {
        throw new Error("should not call origin on fresh HIT");
      },
    });
    expect(hit.status).toBe(200);
    expect(hit.headers.get("X-Cache")).toBe("HIT");
    const body = (await hit.json()) as {
      v: number;
      models: Record<string, { toolCall: boolean }>;
      providerModels: Record<string, Array<{ id: string }>>;
    };
    expect(body.v).toBe(2);
    expect(body.models["deepseek-flash"]?.toolCall).toBe(true);
    expect(body.providerModels.deepseek?.[0]?.id).toBe("deepseek-flash");

    nowMs += 25 * 60 * 60 * 1000;
    const stale = await handleTmdbProxy({
      request: new Request("https://proxy.example/models"),
      kv,
      token: "unused",
      now: () => nowMs,
      originFetch: async () => {
        throw new Error("upstream down");
      },
    });
    expect(stale.status).toBe(200);
    expect(stale.headers.get("X-Cache")).toBe("STALE");
  });
});
