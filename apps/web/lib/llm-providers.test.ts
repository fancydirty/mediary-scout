import { describe, expect, it, vi } from "vitest";
import { readModelStatus, LLM_PROVIDER_PRESETS, detectLlmProviderPreset, sameLlmEndpoint, mergeModelChoices } from "./llm-providers";
import { resolveLlmRequestApiKey } from "./workflow-runtime";

describe("model center provider boundaries", () => {
  it("keeps 14 standard presets plus custom with no kimi-coding, subscription badge, or anthropic protocol metadata", () => {
    expect(LLM_PROVIDER_PRESETS.map(p => p.label)).toEqual([
      "DeepSeek", "火山引擎方舟", "通义千问", "Kimi", "智谱 GLM", "小米 MiMo", "硅基流动", "MiniMax",
      "OpenRouter", "OpenAI", "Anthropic Claude", "Google Gemini", "本地 Ollama", "Kilo 免费池", "自定义",
    ]);
    expect(LLM_PROVIDER_PRESETS.map(p => p.id)).not.toContain("kimi-coding");
    expect(JSON.stringify(LLM_PROVIDER_PRESETS)).not.toMatch(/包月|Kimi Coding Plan|原生 Messages|OpenAI \/ Anthropic/);
    expect(LLM_PROVIDER_PRESETS.find(p => p.id === "minimax")?.baseURL).toBe("https://api.minimaxi.com/v1");
    expect(LLM_PROVIDER_PRESETS.find(p => p.id === "moonshot")?.baseURL).toBe("https://api.moonshot.cn/v1");
    expect(LLM_PROVIDER_PRESETS.filter(p => p.noApiKey).map(p => p.id)).toEqual(["kilo-free"]);
    for (const p of LLM_PROVIDER_PRESETS) expect(detectLlmProviderPreset(p.baseURL).id).toBe(p.id);
    expect(detectLlmProviderPreset("https://api.kimi.com/coding").id).toBe("custom");
    expect(detectLlmProviderPreset("https://api.kimi.com/v1").id).toBe("custom");
  });

  it.each(["https://relay.test/tenant-B", "https://relay.test/tenant-a", "http://relay.test/tenant-A",
    "https://relay.test:9443/tenant-A", "https://relay.test/tenant-A?token=x", "https://user@relay.test/tenant-A"])(
    "does not reuse a key for %s", baseURL => {
      expect(resolveLlmRequestApiKey({ baseURL, savedBaseURL: "https://relay.test/tenant-A", savedApiKey: "sentinel" })).toBe("");
    },
  );

  it("recognizes the same normalized endpoint without relaxing the tenant", () => {
    const base = "https://relay.test/tenant-A";
    expect(sameLlmEndpoint(base, "https://RELAY.test:443/tenant-A/chat/completions/")).toBe(true);
    expect(sameLlmEndpoint(base, "https://relay.test/tenant-A/messages")).toBe(true);
    expect(sameLlmEndpoint(base, "https://relay.test/tenant-a")).toBe(false);
    expect(sameLlmEndpoint("", "")).toBe(false);
  });

  it("never drops hand-added IDs, selections or probe evidence on empty or repeated discovery", () => {
    const manual = { modelId: "vendor/mine", enabled: true, source: "manual" as const, proof: "opaque" };
    expect(mergeModelChoices([manual], [])).toEqual([manual]);
    expect(mergeModelChoices([manual], ["vendor/mine", "other", "other"])).toEqual([
      manual, { modelId: "other", enabled: false, source: "discovered" },
    ]);
  });
});

it("bounds optional model status at 800 ms and cancels the deadline on early completion", async () => {
  vi.useFakeTimers();
  try {
    const done = vi.fn();
    const status = readModelStatus(new Promise<string>(() => {})).then(done);
    await vi.advanceTimersByTimeAsync(799);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await status;
    expect(done).toHaveBeenCalledWith(null);
    expect(await readModelStatus(Promise.resolve("ready"))).toBe("ready");
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});
