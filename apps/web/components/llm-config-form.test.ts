import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { detectLlmProviderPreset } from "../lib/llm-providers";
import { LlmConfigForm } from "./llm-config-form";

vi.mock("../app/actions", () => ({ saveLlmConfigAction: vi.fn() }));
vi.mock("../lib/use-router", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const kiloBaseURL = "https://api.kilo.ai/api/gateway";

function renderForm(modelId: string, apiKeySet = false, hasEffectiveConfig = true): string {
  return renderToStaticMarkup(createElement(LlmConfigForm, {
    baseURL: kiloBaseURL,
    modelId,
    apiKeySet,
    apiKeyMask: apiKeySet ? "sk-••••test" : null,
    hasEffectiveConfig,
  }));
}

describe("Kilo provider preset", () => {
  it("detects the fixed Kilo gateway and labels unrecognized endpoints 自定义", () => {
    expect(detectLlmProviderPreset(`${kiloBaseURL}/`)).toMatchObject({
      id: "kilo-free", label: "Kilo 免费池", noApiKey: true, defaultModel: "kilo-auto/free",
    });
    expect(detectLlmProviderPreset("HTTPS://API.KILO.AI/api/gateway").id).toBe("kilo-free");
    expect(detectLlmProviderPreset("https://api.kilo.ai/API/Gateway").id).toBe("custom");
    expect(detectLlmProviderPreset("https://relay.example/v1")).toMatchObject({ id: "custom", label: "自定义" });
  });

  it("hides both credential and endpoint controls for a keyless Kilo model", () => {
    const html = renderForm("nvidia/nemotron-3.5-lightning:free");
    expect(html).toMatch(/<button\b[^>]*id="llm-provider-pill-kilo-free"[^>]*aria-pressed="true"/);
    expect(html).toContain("拉取服务商模型列表");
    expect(html).toContain('value="nvidia/nemotron-3.5-lightning:free"');
    expect(html).not.toContain('aria-label="LLM API Key"');
    expect(html).not.toContain("sk-••••test");
    expect(html).not.toContain("接口地址：");
    expect(html).not.toContain('aria-label="LLM Base URL"');
    expect(html).not.toContain("自定义 / 中转");
  });

  it.each(["amazon/ergo-1.0", ""])("keeps Custom editable when the saved Kilo ID is %j", (modelId) => {
    const html = renderForm(modelId);
    expect(html).toMatch(/<button\b[^>]*id="llm-provider-pill-custom"[^>]*aria-pressed="true"/);
    expect(html).toContain('aria-label="LLM API Key"');
    expect(html).toContain('aria-label="LLM Base URL"');
    expect(html).not.toContain("sk-••••test");
    expect(html).not.toMatch(/<button\b[^>]* disabled=""[^>]*>(?:(?!<\/button>).)*实测连通与工具能力/s);
  });

  it("keeps API credentials out of password-manager login detection", () => {
    const html = renderForm("amazon/ergo-1.0");
    expect(html).not.toContain('type="password"');
    const inputs = html.match(/<input\b[^>]*>/g) ?? [];
    for (const label of ["LLM API Key", "LLM Base URL", "LLM Model ID"]) {
      const field = inputs.find((input) => input.includes(`aria-label="${label}"`));
      for (const attr of ['type="text"', 'autoComplete="off"', 'data-1p-ignore="true"', 'data-lpignore="true"', 'data-form-type="other"']) {
        expect(field).toContain(attr);
      }
      expect(field?.includes("m2-secret-masked")).toBe(label === "LLM API Key");
    }
  });

  it("reopens an authenticated Kilo free model in Custom with the saved key available", () => {
    const html = renderForm("nvidia/nemotron-3.5-lightning:free", true);
    expect(html).toMatch(/<button\b[^>]*id="llm-provider-pill-custom"[^>]*aria-pressed="true"/);
    expect(html).toContain("已保存 sk-••••test");
    expect(html).toContain('aria-label="LLM Base URL"');
  });

  it("does not offer to save an unchanged prefilled selection", () => {
    const html = renderForm("nvidia/nemotron-3.5-lightning:free");
    expect(html).toMatch(/<button\b[^>]* disabled=""[^>]*>(?:(?!<\/button>).)*保存<\/button>/s);
  });
});
