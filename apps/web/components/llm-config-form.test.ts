import { readFileSync, readdirSync } from "node:fs";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { LLM_PROVIDER_PRESETS, detectLlmProviderPreset, isMobileLlmCredential, type ModelCenterView, type ProviderConnection } from "../lib/llm-providers";
import { LlmConfigForm, ModelPicker, ProviderList, assignedRoute, filterProviders, isCueShareable } from "./llm-config-form";
import { sharingLabel } from "./model-brand";
import { ModelCenterEditor } from "./model-center-editor";

vi.mock("../app/actions", () => ({ updateModelCenterAction: vi.fn() }));
vi.mock("../lib/use-router", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
// Render the portal contents for these server-side form tests. Real focus
// handling and navigation are exercised in Chromium.
vi.mock("./ui/dialog", () => {
  const pass = ({ children }: { children: ReactNode }) => children;
  return { Dialog: pass, DialogContent: pass, DialogTitle: pass, DialogDescription: pass, DialogClose: pass };
});

const kiloBaseURL = "https://api.kilo.ai/api/gateway";
const noop = () => {};
function connection(id: string): ProviderConnection {
  const preset = LLM_PROVIDER_PRESETS.find(p => p.id === id)!;
  return { connectionId: id, presetId: id, displayName: preset.label, baseURL: preset.baseURL,
    protocol: preset.protocol ?? "openai-compatible", hasApiKey: !preset.keyOptional,
    apiKeyMask: preset.keyOptional ? null : "sk-••••test", credentialRev: 2, updatedAt: 1, shareWithMobile: false,
    models: [{ modelId: preset.defaultModel || "mine", enabled: true, source: "preset" }] };
}
const connections = LLM_PROVIDER_PRESETS.map(p => connection(p.id));
const initialView: ModelCenterView = { revision: 2, connections, routing: {
  defaultRef: { connectionId: "deepseek", modelId: "deepseek-flash" }, enabled: true, overrides: {}, fallbackRef: null,
} };

describe("independent model center", () => {
  it("keeps the current banner, real brand art and three views without an inline provider or route form", () => {
    const html = renderToStaticMarkup(createElement(LlmConfigForm, { initialView, onBack: noop }));
    expect(html).toContain('class="model-banner"');
    expect(html).toContain('viewBox="0 0 600 185"');
    expect(html.match(/stroke="url\(#/g)).toHaveLength(39);
    for (const label of ["返回设置", "当前通用模型", "切换模型", "添加服务商", "已启用 16", "用途分配", "共享范围"]) expect(html).toContain(label);
    expect(html.match(/class="provider-row"/g)).toHaveLength(16);
    expect(html).not.toMatch(/<select|<details|<input|llm-provider-pill|模型厂商预设|离线预演|模拟通用模型限流|sk-••••test|>保存</);
    for (const icon of ["deepseek-color", "volcengine-color", "qwen-color", "kimi-color", "zhipu-color", "xiaomimimo",
      "siliconcloud-color", "minimax-color", "openrouter", "openai", "claude-color", "gemini-color", "ollama", "kilocode"]) {
      expect(html).toContain('src="/brands/llm/' + icon + '.svg"');
    }
    expect(html.match(/src="\/brands\/llm\/kimi-color.svg"/g)).toHaveLength(2);
    expect(html).toContain("lucide-cable");
  });

  it("shows all 16 searchable entries with distinct Kimi plans and custom first", () => {
    const html = renderToStaticMarkup(createElement(ProviderList, { connections: [], onClose: noop, onChoose: noop }));
    expect(html).toContain('aria-label="搜索服务商"');
    expect(html.indexOf("自定义网关")).toBeLessThan(html.indexOf("DeepSeek"));
    expect(html).toContain("包月");
    expect(html.match(/data-preset=/g)).toHaveLength(16);
    expect(html.match(/src="\/brands\/llm\//g)).toHaveLength(15);
    expect(html).not.toMatch(/<select|>保存<|llm-provider-pill/);
    for (const p of LLM_PROVIDER_PRESETS) for (const q of [p.id, p.label, " " + p.label.toUpperCase().split("").join(" ")]) {
      expect(filterProviders(q).map(item => item.id), q).toContain(p.id);
    }
    for (const [query, id] of [["月之暗面", "moonshot"], ["kimi coding", "kimi-coding"], ["包 月", "kimi-coding"],
      ["doubao", "volcengine"], ["阿里云", "qwen"], ["深度求索", "deepseek"], ["open router", "openrouter"],
      ["智谱", "zhipuai"], ["谷歌", "gemini"], ["中转", "custom"]] as const) {
      expect(filterProviders(query).map(p => p.id)).toContain(id);
    }
    expect(filterProviders("no such vendor")).toHaveLength(0);
  });

  it("ships only 14 passive SVGs and their MIT notice", () => {
    const dir = new URL("../public/brands/llm/", import.meta.url);
    const files = readdirSync(dir);
    expect(files).toHaveLength(15);
    expect(readFileSync(new URL("lobe-license.txt", dir), "utf8")).toContain("Copyright (c) 2023 LobeHub");
    for (const file of files.filter(name => name !== "lobe-license.txt")) {
      expect(file).toMatch(/^[a-z-]+\.svg$/);
      const svg = readFileSync(new URL(file, dir), "utf8");
      expect(svg).toMatch(/<svg\b/);
      expect(svg).not.toMatch(/<script|<foreignObject|<image|\bon\w+=|(?:href|src)=["'](?!#)|url\(\s*[^#]|@import|<!ENTITY/i);
    }
  });
});

describe("editor safeguards", () => {
  it("keeps paid Kilo connections distinct from the anonymous preset", () => {
    expect(detectLlmProviderPreset(kiloBaseURL + "/")).toMatchObject({ id: "kilo-free", noApiKey: true });
    expect(detectLlmProviderPreset("https://api.kilo.ai/API/Gateway").id).toBe("custom");
    expect(detectLlmProviderPreset("https://relay.example/v1").id).toBe("custom");
  });
  it.each(LLM_PROVIDER_PRESETS)("only enables saving after an edit and never renders a stored credential for $id", preset => {
    const saved = connection(preset.id);
    if (saved.presetId === "custom") saved.baseURL = kiloBaseURL;
    const html = renderToStaticMarkup(createElement(ModelCenterEditor, {
      preset, connection: saved, revision: 1, routedModelIds: [], busy: false,
      onChange: noop, onClose: noop, onConflict: noop, feedback: null,
    }));
    expect(html).toMatch(/<button\b[^>]* disabled=""[^>]*>(?:(?!<\/button>).)*保存<\/button>/s);
    expect(html).toContain("测试连接与工具");
    expect(html).not.toMatch(/sk-••••test|type="password"|<select|llm-provider-pill|离线探针情景/);
    if (preset.noApiKey) expect(html).not.toMatch(/LLM API Key|LLM Base URL|替换密钥/);
    else {
      expect(html).toContain('aria-label="LLM Base URL"');
      if (saved.hasApiKey) expect(html).toContain("替换密钥");
    }
    const fields = html.match(/<input\b[^>]*>/g) ?? [];
    for (const field of fields) {
      if (field.includes('type="checkbox"')) continue;
      for (const attr of ['autoComplete="off"', 'data-1p-ignore="true"', 'data-lpignore="true"', 'data-form-type="other"']) {
        expect(field).toContain(attr);
      }
    }
  });

  it("allows deleting unused saved Kilo connections and blocks sharing incompatible saved keys", () => {
    const kilo = connection("kilo-free");
    const kiloHtml = renderToStaticMarkup(createElement(ModelCenterEditor, {
      preset: LLM_PROVIDER_PRESETS.find(p => p.id === "kilo-free")!, connection: kilo, revision: 1,
      routedModelIds: [], busy: false, onChange: noop, onClose: noop, onConflict: noop, feedback: null,
    }));
    expect(kiloHtml).toContain('aria-label="移除服务商"');

    const tooLong: ProviderConnection = { ...connection("deepseek"), shareWithMobile: true, mobileKeyIncompatible: true };
    expect(sharingLabel(tooLong)).toBe("仅主机");
    expect(isCueShareable(tooLong)).toBe(false);
    expect(isCueShareable({ ...connection("deepseek"), shareWithMobile: true })).toBe(true);
    expect(isCueShareable({ ...connection("deepseek"), shareWithMobile: true, mobileReviewRequired: true })).toBe(false);
    const longHtml = renderToStaticMarkup(createElement(ModelCenterEditor, {
      preset: LLM_PROVIDER_PRESETS.find(p => p.id === "deepseek")!, connection: tooLong, revision: 1,
      routedModelIds: [], busy: false, onChange: noop, onClose: noop, onConflict: noop, feedback: null,
    }));
    expect(longHtml).toContain("密钥超过手机支持的长度");
    expect(longHtml).not.toContain("共享给手机 Cue");
    expect(isMobileLlmCredential("x".repeat(4096))).toBe(true);
    expect(isMobileLlmCredential("x".repeat(4097))).toBe(false);
    expect(isMobileLlmCredential("bad key")).toBe(false);
  });

  it("preserves fallback when promoting it to default if another role override can still use it", () => {
    const refA = { connectionId: "deepseek", modelId: "deepseek-flash" };
    const refB = { connectionId: "openai", modelId: "gpt-6.2-sol" };
    const withOverride = {
      defaultRef: refA,
      enabled: true,
      overrides: { cue: refA },
      fallbackRef: refB,
    };
    expect(assignedRoute(withOverride, "default", refB).fallbackRef).toEqual(refB);
    expect(assignedRoute({ ...withOverride, overrides: {} }, "default", refB).fallbackRef).toBeNull();
    expect(assignedRoute({ ...withOverride, enabled: false }, "default", refB).fallbackRef).toBeNull();
  });

  it("deduplicates Kilo free-pool entry in ModelPicker when inherited source is free-preset and blocks empty-primary fallback", () => {
    const deepseek = connection("deepseek");
    const withDefault: ModelCenterView = {
      revision: 3,
      connections: [deepseek],
      inherited: { source: "free-preset", modelId: "kilo-auto/free", presetId: "kilo-free" },
      routing: {
        defaultRef: { connectionId: "deepseek", modelId: "deepseek-flash" },
        enabled: true,
        overrides: {},
        fallbackRef: null,
      },
    };
    const pickerDefault = renderToStaticMarkup(createElement(ModelPicker, {
      role: "default", center: withDefault, busy: false, choose: noop, free: noop, add: noop, close: noop,
      feedback: null, restore: () => null,
    }));
    expect(pickerDefault.match(/Kilo 免费池/g)).toHaveLength(1);
    expect(pickerDefault).toContain("沿用Kilo 免费池");

    const pickerInherited: ModelCenterView = {
      ...withDefault,
      routing: { defaultRef: null, enabled: true, overrides: {}, fallbackRef: null },
    };
    const pickerDefaultNull = renderToStaticMarkup(createElement(ModelPicker, {
      role: "default", center: pickerInherited, busy: false, choose: noop, free: noop, add: noop, close: noop,
      feedback: null, restore: () => null,
    }));
    expect(pickerDefaultNull.match(/Kilo 免费池/g)).toHaveLength(1);

    const pickerFallback = renderToStaticMarkup(createElement(ModelPicker, {
      role: "fallback", center: pickerInherited, busy: false, choose: noop, free: noop, add: noop, close: noop,
      feedback: null, restore: () => null,
    }));
    expect(pickerFallback).toContain("需先在模型中心选择通用模型或至少一个用途覆盖");
    expect(pickerFallback).toMatch(/<button\b[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*deepseek-flash/s);
    expect(pickerFallback).toMatch(/<button\b(?![^>]*disabled="")[^>]*>(?:(?!<\/button>).)*不自动切换/s);
  });
});
