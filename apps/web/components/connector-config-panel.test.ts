import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { connectorFixture } from "../lib/connector-test-fixtures";
import { DiscoveryResults, observationText } from "./connector-check";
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
  it("offers the three authentication modes and separate import without exposing credentials", () => {
    const html = renderToStaticMarkup(createElement(ConnectorConfigPanel, { connectors: [] }));
    expect(html.match(/role="tab"/g)).toHaveLength(3);
    expect(html).not.toContain("<select");
    expect(html).toMatch(/认证方式.*访问密钥.*账号密码.*无需认证.*服务地址.*接口格式.*自动识别（默认）.*连接服务.*导入来源定义/);
    expect(html).not.toMatch(/pansou|haisou|type="password"|role="switch"|name="(?:key|username|password)"/i);
    const fields = html.match(/<input\b[^>]*>/g)!;
    expect(fields).toHaveLength(1);
    for (const attr of ['name="baseUrl"', 'inputMode="url"', 'autoComplete="off"', 'data-1p-ignore="true"',
      'data-lpignore="true"', 'data-form-type="other"']) expect(fields[0]).toContain(attr);
  });

  it("describes the service without disclosing the internal driver name", () => {
    const html = renderToStaticMarkup(createElement(DiscoveryResults, { check: {
      sourceId: "demo", diagnostics: { authEnabled: true, channelCount: 3, pluginCount: 1, tgReachable: false },
    } }));
    expect(html).toContain("搜索服务");
    expect(html).toContain("需要认证 · 3 个频道 · 1 个插件 · 频道网络不可达");
    expect(html).not.toMatch(/pansou|haisou/i);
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
  it("only guides unconfigured 1.x instances to the old compose address or a new connector", () => {
    const migrated = (connectorCount: number, hasProwlarr: boolean) =>
      renderToStaticMarkup(createElement(LegacyDiscoveryUpgradeNotice, {
        legacyHint: { upgradedFromV1: true, hasDbLegacy: false, hasEnvLegacy: false },
        connectorCount, hasProwlarr, composeAddress: "http://pansou",
      }));
    const html = migrated(0, false);
    for (const label of ["片库", "照常播放", "http://pansou", "连接服务", "新连接器", "不再提示", "保留原容器和配置"]) expect(html).toContain(label);
    expect(migrated(1, false)).toBe("");
    expect(migrated(0, true)).toBe("");
    const overrideHtml = renderToStaticMarkup(createElement(LegacyDiscoveryUpgradeNotice, {
      legacyHint: { upgradedFromV1: true, hasDbLegacy: false, hasEnvLegacy: false },
      connectorCount: 1, hasProwlarr: true, needsDriveSource: true, composeAddress: "http://pansou",
    }));
    expect(overrideHtml).toContain("接入片源连接器");
    expect(overrideHtml).toContain("保留原容器和配置");
  });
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
    expect(html).not.toMatch(/pansou|haisou/i);
    expect(html).toContain("旧版环境变量不再用于搜索");
    expect(html).toContain("不再提示");
    expect(render(false, true, 1)).toBe("");
  });
});
