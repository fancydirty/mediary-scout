import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { connectorFixture } from "../lib/connector-test-fixtures";
import { ConnectorConfigPanel, LegacyDiscoveryUpgradeNotice } from "./connector-config-panel";

vi.mock("../app/actions", () => ({
  addConnectorAction: vi.fn(),
  dismissLegacyDiscoveryUpgradeHintAction: vi.fn(),
  removeConnectorAction: vi.fn(),
  reprobeConnectorAction: vi.fn(),
  toggleConnectorAction: vi.fn(),
}));
vi.mock("../lib/use-router", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

describe("ConnectorConfigPanel", () => {
  it("shows an empty state and accessible address and write-only token inputs", () => {
    const html = renderToStaticMarkup(createElement(ConnectorConfigPanel, { connectors: [] }));
    expect(html).toContain("尚未接入资源连接器");
    expect(html).not.toContain('type="password"');
    const inputs = html.match(/<input\b[^>]*>/g) ?? [];
    const url = inputs.find((input) => input.includes('aria-label="资源连接器地址"'));
    const key = inputs.find((input) => input.includes('aria-label="资源连接器访问密钥"'));
    expect(url).toContain('type="url"');
    expect(key).toContain('type="text"');
    expect(key).toContain("m2-secret-masked");
    for (const input of [url, key]) {
      for (const attr of ['autoComplete="off"', 'data-1p-ignore="true"', 'data-lpignore="true"', 'data-form-type="other"']) {
        expect(input).toContain(attr);
      }
    }
    expect(html).toContain("接入连接器");
    expect(html).not.toContain('role="switch"');
  });

  it.each([["ok", "正常", "ok"], ["degraded", "部分降级", "warn"], ["fault", "连接异常", "danger"]] as const)(
    "renders connector capabilities and %s health", (status, label, tone) => {
      const item = connectorFixture({ status, message: "最近一次请求状态" });
      const html = renderToStaticMarkup(createElement(ConnectorConfigPanel, { connectors: [item] }));
      expect(html).toContain(`m2-badge m2-badge-${tone}">${label}</span>`);
      for (const capability of ["115", "夸克", "UC", "光鸭", "123", "天翼", "磁力", "免Key字幕"]) {
        expect(html).toContain(`>${capability}</span>`);
      }
      for (const detail of [item.baseUrl, "v1.2.3", "家庭连接器", "已配密钥", 'role="switch"', 'aria-checked="true"', 'aria-label="启用 家庭连接器"', 'aria-label="检测 家庭连接器"', 'aria-label="移除 家庭连接器"']) {
        expect(html).toContain(detail);
      }
      expect(html.includes("最近一次请求状态")).toBe(status !== "ok");
    },
  );
});

describe("LegacyDiscoveryUpgradeNotice", () => {
  const render = (hasDbLegacy: boolean, hasEnvLegacy: boolean, connectorCount: number) =>
    renderToStaticMarkup(createElement(LegacyDiscoveryUpgradeNotice, { legacyHint: { hasDbLegacy, hasEnvLegacy }, connectorCount }));

  it("offers DB dismissal even with connectors installed, then hides the notice once dismissed", () => {
    const html = render(true, false, 1);
    expect(html).toContain("不再提示");
    expect(html).toContain("docker compose up -d --remove-orphans");
    expect(html).not.toContain("PANSOU_BASE_URL");
    expect(render(false, false, 1)).toBe("");
  });

  it("explains env cleanup and lets the owner dismiss the hint", () => {
    const html = render(false, true, 0);
    expect(html).toContain("PANSOU_BASE_URL");
    expect(html).toContain("HAISOU_API_KEY");
    expect(html).toContain("不再提示");
    expect(render(false, true, 1)).toBe("");
  });
});
