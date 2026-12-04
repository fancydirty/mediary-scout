import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { detectLlmProviderPreset } from "../lib/llm-providers";
import { LlmConfigForm } from "./llm-config-form";

vi.mock("../app/actions", () => ({ saveLlmConfigAction: vi.fn() }));
vi.mock("../lib/use-router", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const kiloBaseURL = "https://api.kilo.ai/api/gateway";

function renderForm(modelId: string): string {
  return renderToStaticMarkup(createElement(LlmConfigForm, {
    baseURL: kiloBaseURL,
    modelId,
    apiKeySet: true,
    apiKeyMask: "sk-••••test",
  }));
}

describe("Kilo provider preset", () => {
  it("detects the fixed Kilo gateway and labels unrecognized endpoints 自定义", () => {
    expect(detectLlmProviderPreset(`${kiloBaseURL}/`)).toMatchObject({
      id: "kilo-free", label: "Kilo 免费池", noApiKey: true, defaultModel: "kilo-auto/free",
    });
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

  it("keeps Custom editable when the saved Kilo model is paid", () => {
    const html = renderForm("amazon/ergo-1.0");
    expect(html).toMatch(/<button\b[^>]*id="llm-provider-pill-custom"[^>]*aria-pressed="true"/);
    expect(html).toContain('aria-label="LLM API Key"');
    expect(html).toContain('aria-label="LLM Base URL"');
    expect(html).not.toContain("sk-••••test");
  });
});
