import { readFileSync, readdirSync } from "node:fs";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { LLM_PROVIDER_PRESETS, detectLlmProviderPreset, isMobileLlmCredential, type ModelCenterView, type ProviderConnection } from "../lib/llm-providers";
import { LlmConfigForm, ModelPicker, ProviderList, assignedRoute, filterProviders } from "./llm-config-form";
import { ModelCenterEditor } from "./model-center-editor";

vi.mock("../app/actions", () => ({ updateModelCenterAction: vi.fn() }));
vi.mock("../lib/use-router", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("./ui/dialog", () => {
  const pass = ({ children }: { children: ReactNode }) => children;
  return { Dialog: pass, DialogContent: pass, DialogTitle: pass, DialogDescription: pass, DialogClose: pass };
});

const kiloBaseURL = "https://api.kilo.ai/api/gateway";
const noop = () => {};
function connection(id: string): ProviderConnection {
  const preset = LLM_PROVIDER_PRESETS.find(p => p.id === id)!;
  return {
    connectionId: id,
    presetId: id,
    displayName: preset.label,
    baseURL: preset.baseURL || "https://relay.example.com/v1",
    protocol: "openai-compatible",
    hasApiKey: !preset.keyOptional,
    apiKeyMask: preset.keyOptional ? null : "sk-••••test",
    credentialRev: 2,
    updatedAt: 1,
    models: [{ modelId: preset.defaultModel || "mine", enabled: true, source: "preset" }],
  };
}
const connections = LLM_PROVIDER_PRESETS.map(p => connection(p.id));
const initialView: ModelCenterView = {
  revision: 2,
  connections,
  routing: {
    defaultRef: { connectionId: "deepseek", modelId: "deepseek-flash" },
    enabled: true,
    overrides: {},
    fallbackRef: null,
  },
};

describe("minimal model center", () => {
  it("explains automatic Kilo use only when Cue actually routes to the local connection", () => {
    const local = connection("ollama");
    const localRef = { connectionId: local.connectionId, modelId: local.models[0]!.modelId };
    const publicRef = initialView.routing.defaultRef!;
    const banner = (defaultRef: typeof localRef, cue = defaultRef) => renderToStaticMarkup(createElement(LlmConfigForm, {
      onBack: noop, initialView: { ...initialView, ...(cue === localRef ? { cueEndpointScope: "private" as const } : {}),
        routing: { enabled: true, defaultRef, fallbackRef: null, overrides: { cue } } },
    }));
    expect(banner(localRef)).toContain("仅本机 · 其他设备自动使用 Kilo 免费池");
    expect(banner(publicRef, localRef)).toContain("Cue 仅本机 · 其他设备自动使用 Kilo 免费池");
    expect(banner(localRef, publicRef)).not.toContain("自动使用 Kilo 免费池");
    const warning = renderToStaticMarkup(createElement(LlmConfigForm, { onBack: noop, initialView: {
      ...initialView, routing: { ...initialView.routing, overrides: { cue: localRef } }, cueEndpointScope: "private",
      connections: connections.map(c => c.connectionId === publicRef.connectionId ? { ...c, mobileKeyIncompatible: true as const } : c),
    } }));
    expect(warning).toContain("密钥超出多端同步限制");
    expect(warning).toContain("Cue 仅本机 · 其他设备自动使用 Kilo 免费池");
    const unknown = renderToStaticMarkup(createElement(LlmConfigForm, { onBack: noop, initialView: {
      ...initialView, routing: { ...initialView.routing, overrides: { cue: localRef } }, cueEndpointScope: "unknown",
    } }));
    expect(unknown).toContain("暂时无法验证影伴模型地址");
    expect(unknown).not.toContain("Cue 仅本机");
    const inverse = renderToStaticMarkup(createElement(LlmConfigForm, { onBack: noop, initialView: {
      ...initialView, routing: { ...initialView.routing, defaultRef: localRef, overrides: { cue: publicRef } },
      connections: connections.map(c => c.connectionId === publicRef.connectionId ? { ...c, mobileKeyIncompatible: true as const } : c),
    } }));
    expect(inverse).toContain("Cue 密钥超出多端同步限制");
    const editor = renderToStaticMarkup(createElement(ModelCenterEditor, {
      preset: LLM_PROVIDER_PRESETS.find(p => p.id === "ollama")!, revision: 0, routedModelIds: [], busy: false,
      onChange: noop, onClose: noop, onConflict: noop, feedback: null,
    }));
    expect(editor).toContain("手机和其他设备自动使用 Kilo 免费池");
  });

  it.each(["http://models.example.com/v1", "https://93.184.216.34/v1"])(
    "separates unsupported default endpoints from a private Cue route for %s", baseURL => {
      const active = { ...connection("custom"), baseURL };
      const cue = connection("deepseek");
      const ref = (c: ProviderConnection) => ({ connectionId: c.connectionId, modelId: c.models[0]!.modelId });
      const view: ModelCenterView = { revision: 1, connections: [active, cue], routing: {
        enabled: true, defaultRef: ref(active), overrides: { cue: ref(cue) }, fallbackRef: null,
      } };
      const banner = renderToStaticMarkup(createElement(LlmConfigForm, { initialView: view, onBack: noop }));
      expect(banner).toContain("此地址不支持共享");
      expect(banner).not.toMatch(/仅本机|自动使用 Kilo 免费池/);
    },
  );

  it("shows failed Cue probes independently of the default model and handles a private inherited route", () => {
    const primary = connection("deepseek");
    const fallback = connection("custom");
    const show = (initialView: ModelCenterView) => renderToStaticMarkup(createElement(LlmConfigForm, { initialView, onBack: noop }));
    for (const target of [primary, fallback]) {
      const choice = { ...target.models[0]!, modelId: "failed", probe: { ok: false, at: 1, latencyMs: 3 } };
      const view = show({ ...initialView, connections: [primary, fallback].map(c => c === target
        ? { ...c, models: [...c.models, choice] } : c), routing: { ...initialView.routing,
        overrides: { cue: { connectionId: target.connectionId, modelId: choice.modelId } } } });
      expect(view).toContain("Cue 最近测试未通过");
    }
    expect(show({ revision: 0, connections: [], routing: { enabled: false, defaultRef: null, fallbackRef: null, overrides: {} },
      inherited: { source: "env", modelId: "inherited", presetId: "custom" }, cueEndpointScope: "private" }))
      .toContain("仅本机 · 其他设备自动使用 Kilo 免费池");
    const unverified = show({ revision: 0, connections: [], routing: { enabled: false, defaultRef: null, fallbackRef: null, overrides: {} },
      inherited: { source: "env", modelId: "inherited", presetId: "custom" }, cueEndpointScope: "unknown" });
    expect(unverified).toContain("在模型中心保存此连接");
    expect(unverified).toContain("暂时无法验证影伴模型地址");
  });

  it("keeps the banner, real brand art, 3-column table, and single routing row with zero legacy jargon", () => {
    const html = renderToStaticMarkup(createElement(LlmConfigForm, { initialView, onBack: noop }));
    expect(html).toContain('class="model-banner"');
    expect(html).toContain('viewBox="0 0 600 185"');
    expect(html.match(/stroke="url\(#/g)).toHaveLength(39);
    for (const label of ["返回设置", "当前模型", "切换模型", "我的服务商", "添加服务商", "服务商", "模型", "状态", "使用中", "按用途选择模型", "全部使用当前模型"]) {
      expect(html).toContain(label);
    }
    expect(html.match(/class="provider-row"/g)).toHaveLength(15);
    expect(html).not.toMatch(/已启用 \d+|用途分配|共享范围|上次测试|工具可用|可加密同步|未共享|对话与巡检共用|一个家庭影院|限流回退|包月|Kimi Coding Plan|切换只影响新任务|<select|<details|<input|llm-provider-pill|sk-••••test|>保存</);
    for (const icon of ["deepseek-color", "volcengine-color", "qwen-color", "kimi-color", "zhipu-color", "xiaomimimo",
      "siliconcloud-color", "minimax-color", "openrouter", "openai", "claude-color", "gemini-color", "ollama", "kilocode"]) {
      expect(html).toContain('src="/brands/llm/' + icon + '.svg"');
    }
    expect(html.match(/src="\/brands\/llm\/kimi-color.svg"/g)).toHaveLength(1);
    expect(html).toContain("lucide-cable");
  });

  it("shows Kilo 免费池 + 添加自己的模型 without 未配置 when only the free pool is active", () => {
    const freeOnly: ModelCenterView = {
      revision: 0,
      connections: [],
      inherited: { source: "free-preset", modelId: "kilo-auto/free", presetId: "kilo-free" },
      routing: { defaultRef: null, enabled: false, overrides: {}, fallbackRef: null },
    };
    const html = renderToStaticMarkup(createElement(LlmConfigForm, { initialView: freeOnly, onBack: noop }));
    expect(html).toContain("Kilo 免费池");
    expect(html).toContain("添加自己的模型");
    expect(html).not.toContain("未配置");
    expect(html).not.toContain("尚未配置");
  });

  it("shows custom first + 14 searchable platforms with zero protocol badges or subscription labels", () => {
    const html = renderToStaticMarkup(createElement(ProviderList, { connections: [], onClose: noop, onChoose: noop }));
    expect(html).toContain('aria-label="搜索服务商"');
    expect(html.indexOf("自定义网关")).toBeLessThan(html.indexOf("DeepSeek"));
    expect(html.match(/data-preset=/g)).toHaveLength(15);
    expect(html.match(/src="\/brands\/llm\//g)).toHaveLength(14);
    expect(html).not.toMatch(/包月|Kimi Coding|OpenAI 兼容|Anthropic Messages|>Messages<|<select|>保存<|llm-provider-pill/);
    for (const p of LLM_PROVIDER_PRESETS) for (const q of [p.id, p.label, " " + p.label.toUpperCase().split("").join(" ")]) {
      expect(filterProviders(q).map(item => item.id), q).toContain(p.id);
    }
    for (const [query, id] of [["月之暗面", "moonshot"], ["doubao", "volcengine"], ["阿里云", "qwen"], ["深度求索", "deepseek"],
      ["open router", "openrouter"], ["智谱", "zhipuai"], ["谷歌", "gemini"], ["中转", "custom"]] as const) {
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

  it.each(LLM_PROVIDER_PRESETS)("hides Base URL for standard presets, removes sharing/clone/protocol UI, and never renders credentials for $id", preset => {
    const saved = connection(preset.id);
    if (saved.presetId === "custom") saved.baseURL = kiloBaseURL;
    const html = renderToStaticMarkup(createElement(ModelCenterEditor, {
      preset, connection: saved, revision: 1, routedModelIds: [], busy: false,
      onChange: noop, onClose: noop, onConflict: noop, feedback: null,
    }));
    expect(html).toMatch(/<button\b[^>]* disabled=""[^>]*>(?:(?!<\/button>).)*保存<\/button>/s);
    expect(html).toContain("测试并使用");
    expect(html).not.toMatch(/sk-••••test|type="password"|<select|另建同类连接|共享给手机 Cue|请求协议|Anthropic Messages|OpenAI 兼容|包月|llm-provider-pill|离线探针情景/);
    if (preset.id === "custom" || preset.id === "ollama") {
      expect(html).toContain('aria-label="LLM Base URL"');
    } else {
      expect(html).not.toContain('aria-label="LLM Base URL"');
    }
    if (preset.id === "custom") {
      expect(html).toContain("高级设置：自定义请求头");
      expect(html).toContain('aria-expanded="false"');
    } else {
      expect(html).not.toContain("高级设置：自定义请求头");
    }
    if (preset.noApiKey) expect(html).not.toMatch(/LLM API Key|替换密钥/);
    else if (saved.hasApiKey) expect(html).toContain("替换密钥");
    const fields = html.match(/<input\b[^>]*>/g) ?? [];
    for (const field of fields) {
      if (field.includes('type="checkbox"')) continue;
      for (const attr of ['autoComplete="off"', 'data-1p-ignore="true"', 'data-lpignore="true"', 'data-form-type="other"']) {
        expect(field).toContain(attr);
      }
    }
  });

  it("allows deleting unused saved Kilo connections and shows honest local-only notice for incompatible saved keys", () => {
    const kilo = connection("kilo-free");
    const kiloHtml = renderToStaticMarkup(createElement(ModelCenterEditor, {
      preset: LLM_PROVIDER_PRESETS.find(p => p.id === "kilo-free")!, connection: kilo, revision: 1,
      routedModelIds: [], busy: false, onChange: noop, onClose: noop, onConflict: noop, feedback: null,
    }));
    expect(kiloHtml).toContain('aria-label="移除服务商"');

    const tooLong: ProviderConnection = { ...connection("deepseek"), mobileKeyIncompatible: true };
    const longHtml = renderToStaticMarkup(createElement(ModelCenterEditor, {
      preset: LLM_PROVIDER_PRESETS.find(p => p.id === "deepseek")!, connection: tooLong, revision: 1,
      routedModelIds: [], busy: false, onChange: noop, onClose: noop, onConflict: noop, feedback: null,
    }));
    expect(longHtml).toContain("仅在这台主机上使用");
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

  it("groups models by provider in ModelPicker, deduplicates Kilo free-pool, and blocks empty-primary fallback", () => {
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
    expect(pickerDefault).toContain('class="picker-group"');
    expect(pickerDefault.match(/Kilo 免费池/g)).toHaveLength(1);
    expect(pickerDefault).not.toMatch(/可加密同步|未共享/);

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
    expect(pickerFallback).toContain("需先选择当前模型或至少一个用途设置");
    expect(pickerFallback).toMatch(/<button\b[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*deepseek-flash/s);
    expect(pickerFallback).toMatch(/<button\b(?![^>]*disabled="")[^>]*>(?:(?!<\/button>).)*不启用备用模型/s);
  });

  it("offers 测试并保存 on new providers and hides paused routes and disabled-only models on the center list", () => {
    const newEditor = renderToStaticMarkup(createElement(ModelCenterEditor, {
      preset: LLM_PROVIDER_PRESETS.find(p => p.id === "custom")!,
      revision: 0, routedModelIds: [], busy: false,
      onChange: noop, onClose: noop, onConflict: noop, feedback: null,
      initialDraft: { name: "备用网关", baseURL: "https://backup.example.com/v1", manual: "", models: [{ modelId: "m-backup", source: "manual", enabled: true }] },
    }));
    expect(newEditor).toContain("测试并保存");
    expect(newEditor).toContain("测试并使用");

    const pausedRoutingView: ModelCenterView = {
      revision: 4,
      connections: [
        connection("deepseek"),
        connection("openai"),
        {
          ...connection("qwen"),
          models: [{ modelId: "disabled-model", enabled: false, source: "preset" }],
        },
      ],
      routing: {
        defaultRef: { connectionId: "deepseek", modelId: "deepseek-flash" },
        enabled: false,
        overrides: { cue: { connectionId: "openai", modelId: "gpt-6.2-sol" } },
        fallbackRef: { connectionId: "openai", modelId: "gpt-6.2-sol" },
      },
    };
    const html = renderToStaticMarkup(createElement(LlmConfigForm, { initialView: pausedRoutingView, onBack: noop }));
    // Only DeepSeek (defaultRef) is active when routing.enabled is false; OpenAI becomes 可选 instead of 使用中.
    expect(html.match(/<i><\/i>使用中/g)).toHaveLength(1);
    expect(html.match(/<i><\/i>可选/g)).toHaveLength(1);
    // Disabled-only Qwen connection must show 未启用模型 instead of its disabled model or 可选.
    expect(html).not.toContain("disabled-model");
    expect(html.match(/未启用模型/g)?.length).toBeGreaterThanOrEqual(2);
  });
});

it("makes no sharing claim for a route whose status is unavailable", async () => {
  const { mobileLimit } = await import("./model-brand");
  expect(mobileLimit("https://models.example.com/v1", "unavailable")).toBe("影伴模型状态暂不可用。");
});

it("distinguishes a literal LAN draft from a public HTTP endpoint before saving", async () => {
  const { mobileLimit } = await import("./model-brand");
  for (const host of ["192.168.1.10", "127.0.0.1", "[::1]", "localhost", "10.1.2.3", "172.19.1.1"]) {
    expect(mobileLimit("http://" + host + ":11434/v1")).toContain("仅本机");
  }
  expect(mobileLimit("http://192.168.2.3.example.com/v1")).toContain("不支持共享");
  expect(mobileLimit("http://8.8.8.8/v1")).toContain("不支持共享");
});
