import { describe, expect, it } from "vitest";
import { LLM_PROVIDER_PRESETS, detectLlmProviderPreset, sameLlmEndpoint, mergeModelChoices } from "./llm-providers";
import { resolveLlmRequestApiKey } from "./workflow-runtime";

describe("model center provider boundaries", () => {
  it("keeps all sixteen entries including Kimi Coding Plan and a dedicated anonymous Kilo preset", () => {
    expect(LLM_PROVIDER_PRESETS.map(p => p.label)).toEqual([
      "DeepSeek", "火山引擎方舟", "通义千问", "Kimi", "Kimi Coding Plan", "智谱 GLM", "小米 MiMo", "硅基流动", "MiniMax",
      "OpenRouter", "OpenAI", "Anthropic Claude", "Google Gemini", "本地 Ollama", "Kilo 免费池", "自定义",
    ]);
    expect(LLM_PROVIDER_PRESETS.filter(p => p.noApiKey).map(p => p.id)).toEqual(["kilo-free"]);
    for (const p of LLM_PROVIDER_PRESETS) expect(detectLlmProviderPreset(p.baseURL).id).toBe(p.id);
    expect(detectLlmProviderPreset("https://api.kimi.com/coding").id).toBe("kimi-coding");
    expect(detectLlmProviderPreset("https://api.kimi.com/v1").id).toBe("custom");
  });

  it.each(["https://relay.test/tenant-B", "https://relay.test/tenant-a", "http://relay.test/tenant-A",
    "https://relay.test:9443/tenant-A", "https://relay.test/tenant-A?token=x", "https://user@relay.test/tenant-A"])(
    "does not reuse a key for %s", baseURL => {
      expect(resolveLlmRequestApiKey({ baseURL, savedBaseURL: "https://relay.test/tenant-A", savedApiKey: "sentinel" })).toBe("");
    },
  );

  it("recognizes the same normalized endpoint without relaxing the tenant or protocol", () => {
    const base = "https://relay.test/tenant-A";
    expect(sameLlmEndpoint(base, "https://RELAY.test:443/tenant-A/chat/completions/")).toBe(true);
    expect(sameLlmEndpoint(base, base, "anthropic", "openai-compatible")).toBe(false);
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
