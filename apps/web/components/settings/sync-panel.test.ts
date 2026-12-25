import { connection } from "next/server";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { managedSession } from "../../lib/sync/v2-access";
import { deviceSummary } from "../../lib/sync/device-summary";
import type { AccountView } from "../../lib/sync/v2-actions";
import { CinemaAccountProvider, submitSyncRequest, syncError } from "./sync-client";
import * as syncClient from "./sync-client";
import { joinProgressLabel, consentSignature, DriveChoices, leaveLabel, resolveUnjoinedHostAction, staleSyncSuccess, SyncDialogs } from "./sync-dialogs";
import { normalizeTvCode, needsTvReplacement, TvSeats } from "./sync-tv";
import { buildRoster } from "../../lib/sync/roster";
import { managedAction } from "../../lib/sync/v2-actions";
import type { TvPairingPreview } from "@media-track/workflow/sync";
import { normalizeCode } from "./sync-otp";
import { CinemaLock, lockCopy, MobileAccount } from "./cinema-lock";
import { CinemaWelcome } from "./cinema-welcome";
import { SyncPanel } from "./sync-panel";
import { SyncSection } from "./sync-section";
import { SyncShowcase } from "./sync-showcase";
import { QuickLoginCode } from "./quick-login";
import { Dialog } from "../ui/dialog";

const f = vi.hoisted(() => ({ demo: vi.fn(), owner: vi.fn(), accountView: vi.fn(), repo: vi.fn() }));
vi.mock("next/server", () => ({ connection: vi.fn().mockResolvedValue(undefined) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("../../app/actions", () => ({ beginStandaloneCinemaAction: vi.fn() }));
vi.mock("../../lib/use-router", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("../../lib/demo-mode", () => ({ isDemoMode: f.demo }));
vi.mock("../../lib/settings-attention-server", () => ({ resolveCurrentIsOwner: f.owner }));
vi.mock("../../lib/workflow-runtime", () => ({ getWorkflowRepository: f.repo }));
// Keep the real dialog and its controls inline during server rendering.
vi.mock("@radix-ui/react-dialog", async original => ({
  ...await original<typeof import("@radix-ui/react-dialog")>(), Portal: ({ children }: { children: ReactNode }) => children,
}));

const now = 1_800_000_000_000;
const drives: AccountView["drives"] = ["pan115", "quark", "uc", "guangya", "pan123", "tianyi"].map((provider, i) =>
  ({ storageId: "drive-" + i, provider, label: "", mode: i === 4 ? "local_override" : "synced" }));
const solo: AccountView = { enabled: false, role: "standalone", phase: "standalone", surface: "desktop", online: false,
  serverNow: now, passEnd: null, observedAt: null, lastSuccessAt: null, scope: "scope-hidden", revision: 1, localLabel: "书房电脑",
  access: { view: "solo", scope: "local", cloud: false }, mayBill: false, mayRequestOwnDeletion: false, mayRunCinemaJobs: false,
  mayDispatch: false, epoch: null, drives: [] };
const active: AccountView = { ...solo, enabled: true, phase: "mounted", role: "host", online: true, observedAt: now, lastSuccessAt: now,
  mayRequestOwnDeletion: true, mayBill: true, passEnd: now + 10 * 86_400_000, mayRunCinemaJobs: true, epoch: 2,
  access: { view: "cinema", role: "host", epoch: 2, until: now + 60000 }, drives, email: "test@example.org",
  devices: ["desktop", "mobile", "desktop", "mobile", "desktop"].map((kind, i) => ({
    slot: "slot-hidden-" + i, kind, self: i === 0, role: i === 0 ? "host" : "viewer",
    lastSeenAt: [now, now, now - 700000, now - 90000000, now + 70000][i]!,
  })) };
const guest: AccountView = { ...active, role: "viewer", mayRequestOwnDeletion: false, mayBill: false,
  devices: active.devices!.map((d, i) => ({ ...d, self: i === 2 })) };
const render = (s: AccountView, child?: ReactNode) => renderToStaticMarkup(createElement(CinemaAccountProvider,
  { initial: deviceSummary(s), children: child ?? createElement(SyncPanel, { initialStatus: s }) }));

function renderConsent(account: AccountView, busy = "") {
  const hook = vi.spyOn(syncClient, "useCinemaAccount").mockReturnValue({
    account: busy === "read" ? null : account, summary: deviceSummary(account), screen: "consent", busy, error: "", notice: "",
    run: vi.fn(), close: vi.fn(), open: vi.fn(), observe: vi.fn(), trigger: vi.fn(), refresh: vi.fn(), clearMessage: vi.fn(),
  });
  try { return renderToStaticMarkup(createElement(SyncDialogs)); }
  finally { hook.mockRestore(); }
}

function renderSwitch(account: AccountView) {
  const hook = vi.spyOn(syncClient, "useCinemaAccount").mockReturnValue({
    account, summary: deviceSummary(account), screen: "switch", busy: "", error: "", notice: "",
    run: vi.fn(), close: vi.fn(), open: vi.fn(), observe: vi.fn(), trigger: vi.fn(), refresh: vi.fn(), clearMessage: vi.fn(),
  });
  try { return renderToStaticMarkup(createElement(SyncDialogs)); }
  finally { hook.mockRestore(); }
}

beforeEach(() => {
  vi.clearAllMocks();
  f.demo.mockReturnValue(false);
  f.owner.mockResolvedValue(true);
  f.repo.mockReturnValue({ [managedSession]: f });
  f.accountView.mockResolvedValue(active);
});
afterEach(() => vi.unstubAllGlobals());

describe("v2 account and device controls", () => {
  it("distinguishes a protocol pause from expiration or removal and keeps the last sync time", () => {
    const paused = { ...active, upgradeRequired: true, online: false };
    const html = render(paused);
    expect(html).toContain("需要更新客户端后继续同步");
    expect(html).toContain("上次同步于");
    expect(html).not.toMatch(/暂时无法联网|通行证已到期|前往续费|已移出影院|已同步，内容是最新/);
    expect(syncError("client_upgrade_required")).toBe("需要更新客户端后继续同步");
    expect(render({ ...paused, access: { view: "locked", cause: "recheck" } }, createElement(CinemaLock)))
      .toContain("需要更新客户端后继续同步");
    const login = render({ ...solo, upgradeRequired: true });
    expect(login).toContain("需要更新客户端后继续同步");
    expect(login).toContain("用邮箱开通或登录");
    const expiredUpgrading = { ...active, upgradeRequired: true, online: false, hostExpired: true,
      access: { view: "solo" as const, scope: "current-host" as const, cloud: false as const } };
    const expiredHtml = render(expiredUpgrading);
    expect(expiredHtml).toContain("同步已暂停");
    expect(expiredHtml).toContain("需要更新客户端后继续同步");
    const expiredLock = render({ ...guest, upgradeRequired: true, access: { view: "locked", cause: "expired" } }, createElement(CinemaLock));
    expect(expiredLock).toContain(lockCopy("expired", false)[0]);
    expect(expiredLock).toContain("需要更新客户端后继续同步");
    for (const cause of ["recheck", "needs-host"] as const) {
      const mobileAccount = render({ ...guest, surface: "mobile", upgradeRequired: true, access: { view: "locked", cause } },
        createElement(MobileAccount, { back: vi.fn() }));
      expect(mobileAccount).toContain("需要更新客户端后继续同步");
    }
    const mobileExpired = render({ ...guest, surface: "mobile", upgradeRequired: true, access: { view: "locked", cause: "expired" } },
      createElement(MobileAccount, { back: vi.fn() }));
    expect(mobileExpired).toContain(lockCopy("expired", true)[0]);
    expect(mobileExpired).toContain("需要更新客户端后继续同步");
  });
  it("reports only committed page counts during join, without exposing the cursor", () => {
    const unjoined = { ...solo, phase: "account", hasCinema: true, passEnd: active.passEnd, mayBill: true };
    expect(renderConsent(unjoined)).not.toContain("m2-sync-progress");
    expect(renderConsent(unjoined, "join-viewer")).toContain("正在验证席位并连接影院…");
    const syncProgress = { pulled: 4500, hasMore: true, cursor: 9000 };
    const status = deviceSummary({ ...unjoined, syncProgress });
    expect(status.syncProgress).toEqual({ pulled: 4500, hasMore: true });
    expect(joinProgressLabel(status.syncProgress)).toBe("正在同步加密片库 · 已接收 4,500 条记录…");
    expect(joinProgressLabel({ pulled: 4597, hasMore: false })).toBe("正在挂载片库 · 已接收 4,597 条记录…");
    expect(deviceSummary({ ...unjoined, syncProgress: { ...syncProgress, pulled: -1 } }).syncProgress).toBeUndefined();
  });
  it("offers local and email (without desktop webcam scan) on first desktop launch", () => {
    const html = render(solo, createElement(CinemaWelcome, { desktop: true }));
    expect(html.match(/class="m2-cinema-choice"/g)).toHaveLength(2);
    expect(html).toMatch(/在这台电脑上开始.*登录已有账号/);
    expect(html).not.toContain("连接已有影院");
  });
  it("has standalone choices and no remote fetch, status dot or untrusted invitation input", () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const html = render(solo);
    expect(html.match(/用邮箱开通或登录/g)).toHaveLength(1);
    expect(html).not.toContain("扫码加入家里的影院");
    expect(html).not.toMatch(/MS1-|邀请码|自建|恢复密钥|同步服务地址|m2-device-warning|登录已有账号|开通多端同步|夸克、UC 仅/);
    expect(html.match(/role="tab"/g)).toHaveLength(4);
    for (const text of [
      "接着看", "片库与追更", "Cue 记得你", "客厅电视", "iPhone", "最多 5 台设备", "¥68", "¥10", "180 天",
      "115", "夸克", "UC", "光鸭", "123", "天翼", "六大网盘组内共用后", "外网也能直接播放", "巡影不做公网中转", "客厅电视用短码连接",
    ]) {
      expect(html).toContain(text);
    }
    const nas = render({ ...solo, surface: "nas" });
    for (const showcase of [html, nas]) {
      expect(showcase.replace(/<[^>]+>/g, "")).toContain("手机或平板可扫描主机「影院设备」里的二维码，或用同一邮箱登录；另一台电脑用邮箱登录；客厅电视用短码连接。");
    }
    expect(nas.match(/用邮箱开通或登录/g)).toHaveLength(1);
    expect(nas).not.toContain("扫码加入家里的影院");
    const mobile = render({ ...solo, surface: "mobile" });
    expect(mobile).toContain("扫码加入家里的影院");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("derives showcase capacity copy from the supplied device limit", () => {
    const html = renderToStaticMarkup(createElement(SyncShowcase, {
      surface: "desktop", limit: 7, disabled: false, onEmail: vi.fn(), onScan: vi.fn(),
    }));
    expect(html).toContain("最多 7 台设备");
    expect(html).toContain("最多 6 台观影设备");
    expect(html).not.toContain("最多 5 台设备");
  });

  it("invalidates consented signature when hasCinema flips even if drives stay unchanged", () => {
    const before = consentSignature(drives, {}, false);
    const same = consentSignature(drives, {}, false);
    const after = consentSignature(drives, {}, true);
    expect(after).not.toBe(before);
    expect(same).toBe(before);
  });
  it("omits billing hints on mobile, even if presented with stale billing rights", () => {
    for (const state of [solo, active, guest, { ...solo, mayBill: true }, { ...active, mayBill: false }]) {
      const html = render({ ...state, surface: "mobile" });
      expect(html).not.toMatch(/开通|通行证|月卡|年卡|套餐|续费|购买|付款|支付|结账|checkout|¥|￥|收银|外部浏览器/);
    }
  });
  it("keeps all six choices distinct, including an existing local-only 123 login", () => {
    const html = renderToStaticMarkup(createElement(DriveChoices, { drives, modes: {}, disabled: false, choose: vi.fn() }));
    expect(html.match(/<select/g)).toHaveLength(6);
    expect(html.match(/value="synced" selected/g)).toHaveLength(5);
    expect(html).toContain('value="local_override" selected');
    for (const brand of ["115", "夸克", "UC", "光鸭", "123", "天翼", "多地同时登录", "凭证不会离开这台设备", "其他设备可以播放这里的内容"]) expect(html).toContain(brand);
  });
  it("offers a single desktop viewer join even when stale local 115 choices are present", () => {
    const account = { ...solo, phase: "account", hasCinema: true, passEnd: now + 1000, mayBill: true,
      mayRequestOwnDeletion: true, drives, hasLocalLibrary: true, hasLocalDrives: true, accountState: "active" };
    const html = renderConsent(account);
    expect(html).toContain("加入这座影院");
    expect(html).toContain("已找到这座影院。这台电脑将作为观影设备，直接同步影院的片库、观看进度、共享网盘和 Cue 偏好。本机原有的单机数据会隔离保留，不会上传，退出影院后仍可恢复。");
    expect(html).toContain(">确认加入影院</button>");
    expect(html).toContain(">暂不加入</button>");
    expect(html).not.toMatch(/<select|checkbox|115|登录方式|组内共用|仅本机登录|合并片库|仅使用云端片库|disabled=/);
    expect(renderConsent(account, "join-viewer")).toMatch(/disabled=.*正在加入影院/);
    const loading = renderConsent(account, "read");
    expect(loading).toMatch(/加入这座影院.*disabled=.*确认加入影院/);
    expect(loading).not.toMatch(/将成为影院主机|<select|checkbox/);
    const unpaid = renderConsent({ ...account, passEnd: now - 1, accountState: "expired" });
    expect(unpaid).toContain("去开通通行证");
    expect(unpaid).not.toMatch(/确认加入影院|<select|checkbox/);
  });
  it.each(["desktop", "nas"] as const)("retains all drive choices for a new or resuming %s host", surface => {
    for (const resume of [false, true]) {
      const html = renderConsent({ ...active, surface, enabled: resume, hasCinema: resume, role: resume ? "host" : "standalone",
        phase: resume ? "preparing" : "account", accountState: resume ? "preparing" : "needs_host" });
      expect(html).toContain("将成为影院主机");
      expect(html.match(/<select/g)).toHaveLength(6);
      expect(html).toContain('type="checkbox"');
      expect(html).toMatch(/disabled=.*开始同步/);
      expect(html).not.toContain("确认加入影院");
    }
  });
  it("keeps preview/merge conflict resolution for unjoined NAS or needs_host desktop with local data", () => {
    const base = { ...solo, phase: "account" as const, hasCinema: true, enabled: false, drives: [] };
    expect(resolveUnjoinedHostAction({ ...base, surface: "desktop", accountState: "active", hasLocalLibrary: true, hasLocalDrives: true })).toBe("join-viewer");
    expect(resolveUnjoinedHostAction({ ...base, surface: "nas", accountState: "active", hasLocalLibrary: true })).toBe("preview");
    expect(resolveUnjoinedHostAction({ ...base, surface: "nas", accountState: "active", hasLocalDrives: true })).toBe("preview");
    expect(resolveUnjoinedHostAction({ ...base, surface: "nas", accountState: "active", drives })).toBe("preview");
    expect(resolveUnjoinedHostAction({ ...base, surface: "desktop", accountState: "needs_host", hasLocalLibrary: true })).toBe("preview");
    expect(resolveUnjoinedHostAction({ ...base, surface: "desktop", accountState: "needs_host", hasLocalDrives: true })).toBe("preview");
    expect(resolveUnjoinedHostAction({ ...base, surface: "nas", accountState: "active", hasLocalLibrary: false, hasLocalDrives: false })).toBe("switch");
    expect(resolveUnjoinedHostAction({ ...base, surface: "desktop", accountState: "needs_host", hasLocalLibrary: false, hasLocalDrives: false })).toBe("switch");
    expect(resolveUnjoinedHostAction({ ...base, hasCinema: false })).toBe("start");
    expect(resolveUnjoinedHostAction({ ...base, phase: "preparing", role: "host" })).toBe("start");

    const previewPrompt = renderConsent({ ...active, surface: "nas", enabled: false, hasCinema: true, role: "standalone", phase: "account", accountState: "active" });
    expect(previewPrompt).toContain("本机已有的片库会先让你预览。");
    expect(renderSwitch({ ...solo, surface: "nas", hasCinema: true, hasLocalLibrary: true })).toContain("请先退出当前步骤并完成合并预览确认。");
  });
  it("shows the actual roster, presence and only one management path at capacity", () => {
    const html = render(active);
    for (const text of ["5 / 5 台", "影院设备", "近期活跃", "在线", "离线", "状态未知", "已满 5 台", "网盘共享设置", "注销账号",
      "退出同步组", "正在负责追更", "清空云端数据", "同步通行证", "有效至", "还剩 10 天"]) expect(html).toContain(text);
    expect(html.match(/>续费</g)).toHaveLength(1);
    expect(html.indexOf("同步通行证")).toBeLessThan(html.indexOf("m2-sync-roster"));
    expect(html).not.toMatch(/slot-hidden|scope-hidden|显示快捷登录二维码|管理「书房电脑」|MS1-|邀请码/);
    const available = render({ ...active, devices: active.devices!.slice(0, 3) });
    expect(available).toMatch(/3 \/ 5 台.*显示快捷登录二维码/);
    expect(available).toContain("电视用短码连接。手机可直接扫码加入影院。");
    expect(available).toMatch(/影院持有人账号.*test@example\.org/);
    expect(available).not.toMatch(/账号与同步|手机或电脑可用快捷登录二维码/);
  });
  it("explains who may scan the QR and which permissions it grants", () => {
    const html = render(active, createElement(Dialog, { open: true }, createElement(QuickLoginCode)));
    expect(html).toContain("在手机巡影的登录页选择「扫码加入影院」（支持扫一扫或从相册选图）。扫码后与邮箱登录权限一致，请只给本人或信任的设备扫描。");
  });
  it("keeps a host's pass date after the email session expires without offering a payment action", () => {
    const html = render({ ...active, mayRequestOwnDeletion: false, mayBill: false, needsEmail: true });
    expect(html).toContain("还剩 10 天");
    expect(html).toContain("影院持有人账号");
    expect(html).toContain("影院同步照常运行。验证持有人邮箱后，可调整网盘共享、续费、添加电视或移除设备。");
    expect(html).toContain(">验证邮箱<");
    expect(html).not.toContain(">用邮箱登录<");
    expect(html).not.toMatch(/>续费<|前往续费|结账|支付|test@example/);
    const pending = render({ ...solo, phase: "account", needsEmail: true });
    expect(pending).toContain("验证持有人邮箱后可继续设置影院。");
    expect(pending).not.toContain("影院同步照常运行");
  });
  it.each(["viewer", "standby"] as const)("does not give a device-only %s holder actions or an email", role => {
    expect(render({ ...guest, role })).not.toMatch(/@|注销账号|前往续费|支付|通行证|清空云端|管理「|移交|设为影院主机|显示快捷登录二维码/);
  });
  it("distinguishes a local library, independent logins and an empty exit", () => {
    for (const [flag, text] of [["hasLocalLibrary", "原来的单机片库"], ["hasLocalDrives", "保留本机网盘"], ["empty", "全新免费单机"]]) {
      expect(leaveLabel({ ...deviceSummary(guest), [flag!]: true })).toContain(text);
    }
  });
  it("keeps deletion available even with no host, no pass, or an expired host", () => {
    for (const s of [{ ...solo, mayRequestOwnDeletion: true, phase: "account" },
      { ...active, hostExpired: true, access: { view: "solo", scope: "current-host", cloud: false } as const }]) expect(render(s)).toContain("注销账号");
    expect(render({ ...solo, legacy: true })).toMatch(/旧开发版同步已停止.*邮箱不能恢复旧云端副本/);
    const offline = render({ ...active, offline: true, online: false } as AccountView);
    expect(offline).not.toContain("显示快捷登录二维码");
    expect(offline).not.toContain("添加设备");
    expect(offline).toContain("上次同步记录");
    expect(offline).toContain("请先刷新状态");
    expect(offline).toContain("刷新状态");
    expect(offline).not.toContain("还剩 10 天");
    expect(offline).not.toContain(">续费<");
  });
  it("shows all order states and limits cancellation to pending requests", () => {
    const states = ["dispatched", "waiting_for_device", "running", "done", "failed", "cancelled"] as const;
    const html = render({ ...active, orders: states.map((state, i) => ({ state, key: "key" + i, title: "作品" + i,
      op: i === 1 ? "replace" : "track", since: now, requestedByLabel: null, executorLabel: null })) });
    expect(html).toContain("网盘共享设置");
    expect(html).toContain("跨设备获取队列");
    expect(html.match(/<\/?details\b/g)).toEqual(["<details", "</details", "<details", "</details"]);
    expect(html.match(/data-slot="service-collapsible"/g)).toHaveLength(2);
    for (const label of ["已交给主机", "等待主机上线", "正在处理", "已完成", "未成功", "已取消", "换源"]) expect(html).toContain(label);
    expect(html.match(/aria-label="取消「[^」]+」的请求"/g)).toEqual(['aria-label="取消「作品0」的请求"', 'aria-label="取消「作品1」的请求"']);
  });
  it("preserves leading zeros and normalizes full-width grouped input without extracting digits from arbitrary text", () => {
    expect(normalizeCode("００１ ２-３４")).toBe("001234");
    expect(normalizeCode("code: 234567")).not.toMatch(/^\d{6}$/);
  });
  it.each(["expired", "recheck", "removed", "wiping", "needs-host", "deleted"] as const)("keeps %s mobile copy neutral", cause => {
    const locked = { ...guest, surface: "mobile" as const, access: { view: "locked" as const, cause } };
    const html = render(locked, createElement(CinemaLock));
    expect(html).toContain(lockCopy(cause, true)[0]);
    expect(html).not.toMatch(/官网|续费|会员|开通|付费|¥|￥|支付|购买|通行证|收银台|升级|@|<a\b/);
    expect(render({ ...locked, surface: "desktop" }, createElement(CinemaLock))).toContain(lockCopy(cause, false)[0]);
  });
  it.each([{ op: "sync" }, { op: "join-viewer" }, { op: "redeem", ticket: "z".repeat(43) }, { op: "remove", slot: "u".repeat(43) },
    { op: "drive", storageId: "drive-1", mode: "local_override" }, { op: "start", driveModes: { d: "synced" } }] as const)(
    "uses a same-origin body and never follows a proxy redirect for $op", async action => {
      const fetch = vi.fn().mockResolvedValue(Response.json({ ok: true, status: active }));
      vi.stubGlobal("fetch", fetch);
      expect(await submitSyncRequest(action, "first")).toEqual({ ok: true, status: active });
      expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/sync/v2", expect.objectContaining({ method: "POST", body: JSON.stringify(action),
        cache: "no-store", credentials: "same-origin", redirect: "manual" }));
    });
  it("revokes via DELETE and never renders raw upstream messages", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetch);
    await submitSyncRequest({ op: "revoke-quick" });
    expect(fetch).toHaveBeenCalledWith("/api/sync/v2", expect.objectContaining({ method: "DELETE", keepalive: true }));
    expect(syncError("hidden@example.org")).not.toContain("@");
  });
});

describe("SyncSection", () => {
  it("does not resolve identity or load a snapshot in demo mode", async () => {
    f.demo.mockReturnValue(true);
    expect(await SyncSection()).toBeNull();
    expect(f.owner).not.toHaveBeenCalled();
    expect(f.accountView).not.toHaveBeenCalled();
  });
  it("is absent for a non-owner", async () => {
    f.owner.mockResolvedValue(false);
    expect(await SyncSection()).toBeNull();
    expect(f.accountView).not.toHaveBeenCalled();
  });
  it("reads only a local account view after connection()", async () => {
    const html = render(active, await SyncSection());
    expect(connection).toHaveBeenCalledBefore(f.accountView);
    expect(f.accountView).toHaveBeenCalledExactlyOnceWith();
    expect(html).toContain('id="mediary-sync"');
    expect(html).toContain("影院设备");
    expect(html).not.toMatch(/MS1-|自建|零知识|密文|slot-hidden/);
  });
});

it("A-M9: MobileAccount displays lockCopy cause for non-expired locked states", () => {
  const locked = { ...guest, surface: "mobile" as const, access: { view: "locked" as const, cause: "recheck" as const } };
  const html = render(locked, createElement(MobileAccount, { back: vi.fn() }));
  expect(html).toContain(lockCopy("recheck", true)[0]);
  expect(html).not.toContain("同步已暂停");
});

it("dismisses done on a live refund, eviction or missing pass without dismissing an ongoing checkout", () => {
  const success = deviceSummary(active);
  expect(staleSyncSuccess("done", success)).toBe(false);
  for (const next of [
    deviceSummary({ ...active, hostExpired: true, access: { view: "solo", scope: "current-host", cloud: false } }),
    deviceSummary({ ...active, access: { view: "locked", cause: "removed" } }),
    { ...success, passEnd: null }, { ...success, passEnd: now },
    { ...success, accountState: "expired" }, { ...success, accountState: "evicted" },
  ]) {
    expect(staleSyncSuccess("done", next)).toBe(true);
    expect(staleSyncSuccess("waiting", next)).toBe(false);
  }
});
it("keeps TV approval available at capacity and reuses the same TV without a replacement", () => {
  const devices = active.devices!.map((d, i) => ({ ...d, kind: i === 4 ? "tv" : d.kind }));
  const view = { ...active, devices };
  const html = render(view);
  expect(html).toContain("添加电视");
  expect(html).toContain("电视 5");
  expect(html).not.toContain("显示快捷登录二维码");
  expect(render(guest)).not.toContain("添加电视");
  expect(render({ ...view, surface: "mobile" })).not.toContain("添加电视");
  expect(render({ ...view, draining: true })).not.toContain("添加电视");
  expect(deviceSummary(view)).toMatchObject({ canAddTv: true, canIssue: false });
  expect(buildRoster(view).group.devices.at(-1)).toMatchObject({ platformKind: "tv", canAcquire: false, role: "follower" });
  const p: TvPairingPreview = { pairId: "p".repeat(43), deviceName: "客厅电视", checkDigits: "0042",
    expiresAt: now + 120000, serverTime: now, reviewTag: "b".repeat(64), maxDevices: 5, existingSlot: null,
    devices: devices.map(({ lastSeenAt, slot, kind }, i) => ({ slot, lastSeenAt, createdAt: now,
      kind: kind as "desktop" | "mobile" | "tv", role: i ? "viewer" : "host", replaceable: i > 1 })) };
  const seats = () => renderToStaticMarkup(createElement(TvSeats, { preview: p, selected: null, select: vi.fn(), disabled: false }));
  expect(needsTvReplacement(p)).toBe(true);
  expect(seats()).toContain("已满 5 台，请选择要替换的设备");
  expect(seats().match(/type="radio"/g)).toHaveLength(5);
  expect(seats().match(/disabled=""/g)).toHaveLength(2);
  expect(seats()).not.toContain("checked=");
  p.existingSlot = devices[4]!.slot;
  p.devices[4]!.replaceable = false;
  expect(needsTvReplacement(p)).toBe(false);
  expect(seats()).not.toContain("radio");
  expect(seats()).toContain("电视 5 · 本次连接");
  expect(seats()).not.toContain("电视 5 · 当前设备");
  expect(seats()).toContain(" · 影院主机");
  expect(seats()).toContain(" · 当前设备");
});
it("accepts only the eight TV letters and never interprets other strings as a short code", () => {
  const parse = (raw: string) => managedAction.safeParse({ op: "tv-preview", userCode: normalizeTvCode(raw) }).success;
  expect(parse(" bcdF-ghjk ")).toBe(true);
  for (const bad of ["bcdfghj", "bcdfghjkL", "12345678", "MSTV1.abc", "ABCDFGHJ", "BCDFGHßJ"]) expect(parse(bad)).toBe(false);
});
it("renders dedicated preparing progress and retry states in SyncPanel without falling into stale offline roster", () => {
  const uploading: AccountView = {
    ...active,
    phase: "preparing",
    online: true,
    access: { view: "locked", cause: "needs-host" },
    preparingActive: true,
  };
  const uploadingHtml = render(uploading);
  expect(uploadingHtml).toContain("正在首次同步片库");
  expect(uploadingHtml).not.toContain("继续完成同步");
  expect(uploadingHtml).not.toContain("暂时无法联网");

  const interrupted: AccountView = {
    ...active,
    phase: "preparing",
    online: true,
    access: { view: "locked", cause: "needs-host" },
    preparingError: "sync_unavailable",
  };
  const interruptedHtml = render(interrupted);
  expect(interruptedHtml).toContain("首次同步尚未完成");
  expect(interruptedHtml).toContain("继续完成同步");
  expect(interruptedHtml).toContain("暂时无法确认同步状态");

  const incompleteImportHtml = render({ ...interrupted, preparingError: "incomplete_snapshot" });
  expect(incompleteImportHtml).toContain("重新确认并上传");
  expect(incompleteImportHtml).not.toContain("继续完成同步");
});
it("does not claim sync is running normally when an expired host needs email re-verification", () => {
  const { email: _ignoredEmail, ...withoutEmail } = active;
  const expiredNeedsEmail: AccountView = {
    ...withoutEmail,
    mayBill: false,
    mayRequestOwnDeletion: false,
    needsEmail: true,
    hostExpired: true,
    access: { view: "solo", scope: "current-host", cloud: false },
  };
  const html = render(expiredNeedsEmail);
  expect(html).toContain("同步已暂停");
  expect(html).toContain("影院持有人账号");
  expect(html).toContain("验证持有人邮箱后可续费或管理影院账号。");
  expect(html).not.toContain("影院同步照常运行");
});
