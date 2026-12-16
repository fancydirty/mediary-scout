import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { connectorFixture } from "../lib/connector-test-fixtures";
import { observationText } from "./connector-check";
import { connectorLabel } from "../lib/service-status";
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
  it("offers accessible address and write-only token inputs", () => {
    const html = renderToStaticMarkup(createElement(ConnectorConfigPanel, { connectors: [] }));
    expect(html).not.toContain("正常");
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

  it.each([["ok", "已查到候选", "ok"], ["degraded", "查询不完整", "warn"], ["fault", "片源搜索异常", "danger"]] as const)(
    "renders connector capabilities and %s health", (status, label, tone) => {
      const item = connectorFixture({ status, message: "最近一次请求状态" });
      if (status === "ok") item.lastHealth!.outcome = "found";
      const html = renderToStaticMarkup(createElement(ConnectorConfigPanel, { connectors: [item] }));
      expect(html).toContain(`m2-badge m2-badge-${tone}">${label}</span>`);
      for (const capability of ["115", "夸克", "UC", "光鸭", "123", "天翼", "磁力", "文本字幕"]) {
        expect(html).toContain(capability);
      }
      for (const detail of ["家庭连接器", 'role="switch"', 'aria-checked="true"', 'aria-label="启用 家庭连接器"', 'aria-label="检测 家庭连接器"', 'aria-label="管理 家庭连接器"']) {
        expect(html).toContain(detail);
      }
      expect(html).not.toContain("免Key");
      expect(html).not.toContain(item.baseUrl);
      expect(html).not.toContain("最近一次请求状态");
    },
  );
});

it("keeps declared support separate from observed media, subtitle and text outcomes", () => {
  const item = connectorFixture({ status: "ok" });
  expect(connectorLabel(item).label).toBe("尚未实测");
  item.lastProbe = item.lastHealth;
  item.lastHealth!.outcome = "empty";
  expect(connectorLabel(item).label).toBe("上次未命中");
  item.lastSubtitleFetch = { status: "fault", observedAt: item.createdAt, message: "incompatible_text" };
  expect(connectorLabel(item).label).toBe("字幕正文异常");
  expect(observationText({ sourceId: item.id, status: "skipped", count: 0, missing: ["season", "episode"] })).toBe("缺少季号、集号");
  expect(observationText({ sourceId: item.id, status: "partial", count: 1, reason: "timeout" })).toBe("查询不完整，已返回 1 条 · 查询超时");
});

describe("LegacyDiscoveryUpgradeNotice", () => {
  const render = (hasDbLegacy: boolean, hasEnvLegacy: boolean, connectorCount: number) =>
    renderToStaticMarkup(createElement(LegacyDiscoveryUpgradeNotice, { legacyHint: { hasDbLegacy, hasEnvLegacy }, connectorCount }));

  it("offers DB dismissal even with connectors installed, then hides the notice once dismissed", () => {
    const html = render(true, false, 1);
    expect(html).toContain("不再提示");
    expect(html).not.toContain("--remove-orphans");
    expect(html).toContain("保留原容器和配置");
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
