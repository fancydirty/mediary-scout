import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { deviceSummary, type DeviceSource } from "../lib/sync/device-summary";
import { CinemaPersistentShell } from "./cinema-shell";

const nav = vi.hoisted(() => ({ path: "/", router: { refresh: vi.fn() } }));
vi.mock("next/navigation", () => ({ usePathname: () => nav.path, useRouter: () => nav.router }));
vi.mock("./media-detail-sheet", () => ({ MediaDetailSheet: () => null }));
vi.mock("./dual-search-modal", () => ({ DualSearchModal: () => null }));
const now = 1_800_000_000_000;
const host: DeviceSource = { scope: "isolated-qa", revision: 1, enabled: true, surface: "desktop", role: "host",
  localLabel: "书房", lastSuccessAt: now, serverNow: now, observedAt: now, phase: "mounted", online: true, passEnd: now + 1,
  access: { view: "cinema", role: "host", epoch: 1, until: now + 1 }, mayRequestOwnDeletion: true, mayBill: true };
const shell = (state: DeviceSource | null) => renderToStaticMarkup(createElement(CinemaPersistentShell, {
  initialDevices: state && deviceSummary(state), children: "fixture library",
}));

describe("primary cinema shell", () => {
  it("keeps search, devices and activity in order without an account or fifth tab", () => {
    const html = shell(host);
    const dom = html.slice(html.indexOf("m2-topbar-right"), html.indexOf("</header>"));
    expect(dom).toMatch(/搜片名.*影院设备.*通知与获取队列/);
    expect(dom).not.toMatch(/m2-desktop-update|重启更新|正在保存进度/);
    expect(dom).not.toContain("退出登录");
    expect(html).not.toMatch(/<svg[^>]*\bheight="auto"/);
    expect(html.match(/m2-mobile-tab\b/g)).toHaveLength(4);
    expect(dom.match(/m2-device-warning/g)).toHaveLength(1);
    expect(html).not.toMatch(/开通多端同步|MS1-|订单|显示快捷登录二维码|fixture@/);
  });
  it("never advertises in solo or to a non-owner", () => {
    expect(shell({ ...host, role: "standalone", enabled: false })).not.toMatch(/m2-device-warning|会员|¥|续费/);
    expect(shell(null)).not.toContain("影院设备");
  });
  it("keeps mobile account and device states free of checkout controls, even with stale billing flags", () => {
    for (const state of [host, { ...host, enabled: false, role: "standalone" as const, mayBill: false },
      { ...host, role: "viewer" as const, access: { view: "locked" as const, cause: "expired" as const } }]) {
      const html = shell({ ...state, surface: "mobile" });
      expect(html).not.toMatch(/用邮箱开通|登录已有账号|续费|开通通行证|月卡|年卡|¥|￥|支付|购买|结账|checkout/);
    }
  });
  it.each(["expired", "recheck", "needs-host", "removed", "wiping", "deleted"] as const)("unmounts the entire library, navigation and overlay on %s", cause => {
    const html = shell({ ...host, access: { view: "locked", cause }, role: "viewer" });
    expect(html).toContain("m2-cinema-lock");
    expect(html).not.toMatch(/fixture library|m2-topbar|m2-mobile-bar|m2-device-warning/);
    expect(html.includes("续费恢复影院")).toBe(cause === "expired");
  });
  it("A-H1: renders CinemaLock on /login when locked, and renders login children when unauthenticated", () => {
    nav.path = "/login";
    try {
      const lockedHtml = shell({ ...host, access: { view: "locked", cause: "expired" }, role: "viewer" });
      expect(lockedHtml).toContain("m2-cinema-lock");
      expect(lockedHtml).not.toContain("fixture library");
      const anonHtml = shell(null);
      expect(anonHtml).toContain("fixture library");
      expect(anonHtml).not.toContain("m2-cinema-lock");
    } finally {
      nav.path = "/";
    }
  });
});
