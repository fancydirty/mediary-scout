import { connection } from "next/server";
import * as React from "react";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { managedSession } from "../../lib/sync/v2-access";
import { deviceLabel, deviceSummary } from "../../lib/sync/device-summary";
import type { AccountView } from "../../lib/sync/v2-actions";
import { CinemaAccountProvider, PREPARING_POLL_TIMEOUT_MS, preparingActionLabel, submitSyncRequest, syncError, usePreparingPoll, type SyncScreen } from "./sync-client";
import * as syncClient from "./sync-client";
import {
  dialogAccountKey,
  hostPreviewMatchesApproval,
  joinProgressLabel,
  consentSignature,
  DriveChoices,
  leaveLabel,
  MAX_SILENT_REFRESH_RETRIES,
  nextSilentRefreshAttempt,
  resolveHostImportPlan,
  resolveUnjoinedHostAction,
  shouldRefreshDialogAccount,
  staleSyncSuccess,
  SyncDialogs,
} from "./sync-dialogs";
import { normalizeTvCode, needsTvReplacement, tvPreviewExpiryMs, TvPairingDialog, TvReview, TvSeats } from "./sync-tv";
import { SyncRoster } from "./sync-roster";
import { buildRoster } from "../../lib/sync/roster";
import { managedAction } from "../../lib/sync/v2-actions";
import type { TvPairingPreview } from "@media-track/workflow/sync";
import { normalizeCode } from "./sync-otp";
import { CinemaLock, lockCopy, MobileAccount } from "./cinema-lock";
import { CinemaWelcome } from "./cinema-welcome";
import { SyncPanel } from "./sync-panel";
import { SyncSection } from "./sync-section";
import { SyncShowcase } from "./sync-showcase";
import { needsHostSetup } from "./sync-payment";
import { CinemaDevices } from "../cinema-devices";
import { QuickLoginCode } from "./quick-login";
import { DriveSharing, ManageCinema } from "./sync-management";
import { SyncConfirm } from "./sync-ui";
import { Dialog } from "../ui/dialog";

const f = vi.hoisted(() => ({ demo: vi.fn(), owner: vi.fn(), accountView: vi.fn(), repo: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("react", async load => ({ ...await load<typeof import("react")>() }));
vi.mock("next/server", () => ({ connection: vi.fn().mockResolvedValue(undefined) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("../../app/actions", () => ({ beginStandaloneCinemaAction: vi.fn() }));
vi.mock("../../lib/use-router", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("../../lib/demo-mode", () => ({ isDemoMode: f.demo }));
vi.mock("../../lib/settings-attention-server", () => ({ resolveCurrentIsOwner: f.owner }));
vi.mock("../../lib/workflow-runtime", async load => ({
  ...await load<typeof import("../../lib/workflow-runtime")>(), getWorkflowRepository: f.repo,
}));
// Keep the real dialog and its controls inline during server rendering.
vi.mock("@radix-ui/react-dialog", async original => ({
  ...await original<typeof import("@radix-ui/react-dialog")>(), Portal: ({ children }: { children: ReactNode }) => children,
}));

const now = 1_800_000_000_000;
const drives: AccountView["drives"] = ["pan115", "quark", "uc", "guangya", "pan123", "tianyi", "pikpak"].map((provider, i) =>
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
const unjoinedHost: AccountView = { ...solo, phase: "account", accountState: "inactive", hasCinema: false, drives,
  online: true, mayBill: true, mayRequestOwnDeletion: true, email: active.email! };
const paidHost: AccountView = { ...unjoinedHost, accountState: "needs_host", passEnd: now + 365 * 86_400_000 };
const trialEndsAt = now + 7 * 86_400_000;
const trialHost: AccountView = { ...paidHost, trialEndsAt, passEnd: trialEndsAt };
const trialMounted: AccountView = { ...active, trialEndsAt, passEnd: trialEndsAt };
const trialUploading: AccountView = { ...trialMounted, phase: "preparing", preparingActive: true,
  access: { view: "locked", cause: "needs-host" } };
const checkout = "https://sync.mediaryscout.app/checkout?plan=year#t=" + "d".repeat(43);
const render = (s: AccountView, child?: ReactNode) => renderToStaticMarkup(createElement(CinemaAccountProvider,
  { initial: deviceSummary(s), children: child ?? createElement(SyncPanel, { initialStatus: s }) }));

function renderScreen(account: AccountView, screen: SyncScreen, busy = "") {
  const hook = vi.spyOn(syncClient, "useCinemaAccount").mockReturnValue({
    account: busy === "read" ? null : account, summary: deviceSummary(account), screen, busy, error: "", notice: "",
    run: vi.fn(), close: vi.fn(), back: vi.fn(), open: vi.fn(), observe: vi.fn(), trigger: vi.fn(), refreshPresence: vi.fn(), refresh: vi.fn(), clearMessage: vi.fn(),
  });
  try { return renderToStaticMarkup(createElement(SyncDialogs)); }
  finally { hook.mockRestore(); }
}

const renderConsent = (s: AccountView, busy = "") => renderScreen(s, "consent", busy);
const renderSwitch = (s: AccountView) => renderScreen(s, "switch");

beforeEach(() => {
  vi.clearAllMocks();
  f.demo.mockReturnValue(false);
  f.owner.mockResolvedValue(true);
  f.repo.mockReturnValue({ [managedSession]: f });
  f.accountView.mockResolvedValue(active);
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks(); });

// Re-render the actual step handlers without a DOM. The clock, replies and
// state survive each event, including the original switch OTP.
function dialogSession(initial: AccountView, screen: SyncScreen) {
  const slots: unknown[] = [];
  let cursor = 0;
  const run = vi.fn<ReturnType<typeof syncClient.useCinemaAccount>["run"]>();
  const api = {
    account: initial, summary: deviceSummary(initial), screen: screen as SyncScreen | null, busy: "", error: "", notice: "",
    run, close: vi.fn(() => { slots.length = 0; }), back: vi.fn(), open: vi.fn((next: SyncScreen) => {
      if (next !== api.screen) slots.length = 0;
      api.screen = next;
    }), observe: vi.fn(), trigger: vi.fn(), refreshPresence: vi.fn(), refresh: vi.fn(), clearMessage: vi.fn(),
  };
  vi.spyOn(syncClient, "useCinemaAccount").mockReturnValue(api);
  vi.spyOn(syncClient, "usePreparingPoll").mockImplementation(() => {});
  vi.spyOn(React, "useState").mockImplementation((initial?: unknown) => {
    const index = cursor++;
    if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
    return [slots[index], (next: unknown) => { slots[index] = typeof next === "function" ? next(slots[index]) : next; }];
  });
  vi.spyOn(React, "useRef").mockImplementation((initial?: unknown) => ({ current: initial }));
  vi.spyOn(React, "useEffect").mockImplementation(() => {});
  vi.spyOn(React, "useEffectEvent").mockImplementation(fn => fn);
  const update = (next: AccountView) => {
    api.account = next;
    api.summary = deviceSummary(next);
    return next;
  };
  function draw(component?: () => ReactNode) {
    cursor = 0;
    if (component) return component();
    const sheet = SyncDialogs()!;
    const flow = React.Children.toArray(sheet.props.children)[0];
    if (!React.isValidElement(flow) || typeof flow.type !== "function") throw new Error("Missing dialog flow");
    return (flow.type as (props: unknown) => ReactNode)(flow.props);
  }
  return { run, api, update, draw };
}

function findControl(node: ReactNode, match: (props: Record<string, unknown>) => boolean) {
  function visit(item: ReactNode): Record<string, unknown> | undefined {
    for (const child of React.Children.toArray(item)) {
      if (!React.isValidElement<Record<string, unknown>>(child)) continue;
      if (match(child.props)) return child.props;
      const found = visit(child.props.children as ReactNode) ?? visit(child.props.footer as ReactNode);
      if (found) return found;
    }
  }
  const props = visit(node);
  if (!props) throw new Error("Expected dialog control was not rendered");
  return props;
}

async function fireControl(props: Record<string, unknown>, event: string, value?: unknown) {
  const fn = props[event];
  if (typeof fn !== "function" || props.disabled) throw new Error("Missing or disabled " + event);
  await fn(value);
  await Promise.resolve();
}

function openQuickSheet(scope: string) {
  const effects: React.EffectCallback[] = [];
  const effect = vi.spyOn(React, "useEffect").mockImplementation(fn => { effects.push(fn); });
  try {
    render({ ...active, scope }, createElement(Dialog, { open: true }, createElement(QuickLoginCode)));
  } finally { effect.mockRestore(); }
  const cleanups = effects.map(fn => fn());
  return () => { for (const dispose of cleanups.splice(0).reverse()) dispose?.(); };
}

it.each([
  ["503", 1_000], ["timeout", 8_500], ["401", 1_000], ["partition_changed", 1_000],
] as const)("R1 F3 waits for a confirmed DELETE even when reopening after a settled %s", async (failure, delay) => {
  vi.useFakeTimers();
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", new EventTarget());
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const scope = "settled-" + failure;
  const methods: string[] = [];
  let allow = false;
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    methods.push(init!.method!);
    if (init?.method === "POST") return Response.json({ ok: true, status: { ...active, scope,
      qr: { image: "test", expiresAt: now + 120_000 } } });
    if (allow) return new Response(null, { status: 204 });
    if (failure === "timeout") return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    });
    return Response.json({ ok: false, code: failure === "401" ? "unauthorized" : failure },
      { status: failure === "401" ? 401 : failure === "503" ? 503 : 409 });
  });
  vi.stubGlobal("fetch", fetch);
  const close = openQuickSheet(scope);
  await vi.advanceTimersByTimeAsync(0);
  close();
  await vi.advanceTimersByTimeAsync(delay);
  if (failure === "503") expect(methods).toEqual(["POST", "DELETE", "DELETE", "DELETE"]);
  if (failure === "timeout") expect(fetch.mock.calls[1]![1]?.signal?.aborted).toBe(true);
  const settled = methods.length;
  const second = openQuickSheet(scope);
  await vi.advanceTimersByTimeAsync(delay);
  expect(methods[settled]).toBe("DELETE");
  expect(methods.filter(m => m === "POST")).toHaveLength(1);
  second();
  allow = true;
  const retry = openQuickSheet(scope);
  await vi.advanceTimersByTimeAsync(0);
  expect(methods.slice(-2)).toEqual(["DELETE", "POST"]);
  retry();
  await vi.advanceTimersByTimeAsync(0);
  const clean = openQuickSheet(scope);
  await vi.advanceTimersByTimeAsync(0);
  expect(methods.slice(-3)).toEqual(["POST", "DELETE", "POST"]);
  clean();
});

it("R1 F3 checks each in-place retry and isolates failed revocation from another scope", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("window", new EventTarget());
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const { run, draw, update, api } = dialogSession({ ...active, scope: "retry-A" }, "quick");
  let effect!: React.EffectCallback;
  vi.mocked(React.useEffect).mockImplementation(fn => { effect = fn; });
  const calls: string[] = [];
  run.mockImplementation(async action => {
    expect(action.op).toBe("quick");
    calls.push(api.account.scope + " POST");
    return { ...api.account, qr: { image: "test", expiresAt: now + 120_000 } };
  });
  let status = 503;
  vi.stubGlobal("fetch", vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    calls.push(new Headers(init?.headers).get("X-Mediary-View") + " " + init?.method);
    return status === 204 ? new Response(null, { status }) :
      Response.json({ code: status === 401 ? "unauthorized" : "sync_unavailable" }, { status });
  }));
  const mount = () => { draw(QuickLoginCode); return effect(); };
  let close = mount();
  await vi.advanceTimersByTimeAsync(0);
  close?.();
  await vi.advanceTimersByTimeAsync(1_000);
  update({ ...active, scope: "retry-B" });
  status = 204;
  close = mount();
  await vi.advanceTimersByTimeAsync(0);
  expect(calls.at(-1)).toBe("retry-B POST");
  close?.();
  await vi.advanceTimersByTimeAsync(0);
  update({ ...active, scope: "retry-A" });
  status = 401;
  close = mount();
  await vi.advanceTimersByTimeAsync(0);
  for (const code of [401, 204]) {
    status = code;
    await fireControl(findControl(draw(QuickLoginCode), p => p.children === "重新获取二维码"), "onClick");
    close?.();
    close = mount();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.slice(-2)).toEqual(["retry-A DELETE", code === 401 ? "retry-A DELETE" : "retry-A POST"]);
  }
  close?.();
});

it.each(["close", "pagehide", "open"])("R1 F3 times out hung issuance on %s and serializes cleanup before reopening", async how => {
  vi.useFakeTimers();
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", new EventTarget());
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const scope = "hung-" + how;
  const methods: string[] = [];
  let allow = how !== "open";
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    methods.push(init!.method!);
    // A transport that never settles must not hold the per-scope queue forever.
    if (methods.length === 1) return new Promise<Response>(() => {});
    if (init?.method === "DELETE") return allow ? new Response(null, { status: 204 }) :
      Response.json({ code: "unauthorized" }, { status: 401 });
    return Response.json({ ok: true, status: { ...active, scope, qr: { image: "test", expiresAt: now + 120_000 } } });
  });
  vi.stubGlobal("fetch", fetch);
  const first = openQuickSheet(scope);
  await vi.advanceTimersByTimeAsync(0);
  const signal = fetch.mock.calls[0]![1]?.signal;
  let second: (() => void) | undefined;
  if (how !== "open") {
    if (how === "pagehide") window.dispatchEvent(new Event("pagehide"));
    else first();
    second = openQuickSheet(scope);
  }
  await vi.advanceTimersByTimeAsync(11_999);
  expect(methods.filter(m => m === "POST")).toHaveLength(1);
  expect(signal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1_001);
  expect(signal?.aborted).toBe(true);
  if (!second) {
    first();
    allow = true;
    second = openQuickSheet(scope);
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(methods.slice(-2)).toEqual(["DELETE", "POST"]);
  expect(methods.filter(m => m === "POST")).toHaveLength(2);
  expect(methods.filter(m => m === "DELETE").length).toBeGreaterThanOrEqual(2);
  first();
  second();
});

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
    expect(login).toContain("已有账号登录");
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
    expect(html.match(/class="m2-cinema-choice"/g)).toHaveLength(3);
    expect(html).toMatch(/先用这台电脑.*免费体验 7 天多端同步.*登录已有影院账号/);
    expect(html).toContain("连接客厅电视");
    expect(html).toContain("合上电脑，躺回沙发接着看。");
    expect(html).not.toContain("连接已有影院");
  });
  it("has standalone choices and no remote fetch, status dot or untrusted invitation input", () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const html = render(solo);
    expect(html).toContain("合上电脑，躺回沙发接着看。");
    expect(html.replace(/<[^>]+>/g, "")).toContain("在外用手机跟 Cue 说声想看什么，回家打开电视已经连同双语字幕准备好了。新用户直接免费体验 7 天，不用先付钱，到期绝不自动扣费。");
    expect(html).toMatch(/免费体验 7 天.*连接客厅电视.*已有账号登录/);
    expect(html).not.toContain("扫码加入家里的影院");
    expect(html).not.toMatch(/MS1-|邀请码|自建|恢复密钥|同步服务地址|m2-device-warning|登录已有账号|开通多端同步|夸克、UC 仅/);
    expect(html.match(/role="tab"/g)).toHaveLength(4);
    for (const text of [
      "接着看", "片库与追更", "Cue 记得你", "客厅电视", "iPhone", "最多 5 台设备", "¥68", "¥10", "180 天",
      "115", "夸克", "UC", "光鸭", "123", "天翼", "PikPak", "七大网盘", "外网也能直接播放", "巡影不做公网中转", "客厅电视用短码连接",
    ]) {
      expect(html).toContain(text);
    }
    const nas = render({ ...solo, surface: "nas" });
    for (const showcase of [html, nas]) {
      const intro = showcase.slice(0, showcase.indexOf("sx-stream"));
      expect(intro.replace(/<[^>]+>/g, "")).toContain("1 台主机（电脑或 NAS）＋ 最多 4 台观影设备 · 体验满意后再按需购买时长（¥10/月 · ¥68/首发年，微信 / 支付宝一次付清）；不买也不影响本机永久免费使用。");
      expect(intro).toContain("1 台主机（电脑或 NAS）");
      expect(intro).toContain("最多 4 台观影设备");
      expect(showcase).not.toMatch(/自动开通|连接已有影院/);
      expect(showcase.replace(/<[^>]+>/g, "")).toContain("手机或平板可扫描主机「影院设备」里的二维码，或用同一邮箱登录；另一台电脑用邮箱登录；客厅电视用短码连接。");
    }
    expect(nas.match(/已有账号登录/g)).toHaveLength(1);
    expect(nas).not.toContain("扫码加入家里的影院");
    const mobile = render({ ...solo, surface: "mobile" });
    expect(mobile).toContain("扫码加入家里的影院");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["desktop", "nas", "mobile"] as const)("explains requirements before OTP on %s", async surface => {
    const state = { ...solo, surface };
    const email = renderScreen(state, "email");
    const { draw, api } = dialogSession(state, "email");
    const menu = draw(() => CinemaDevices({ visible: true, toggle: vi.fn() }));
    const intro = findControl(menu, p => p.className === "m2-devices-intro");
    const copy = renderToStaticMarkup(intro.children as ReactNode);
    expect(email + copy).not.toContain("自动开通");
    if (surface === "mobile") {
      expect(email + copy).not.toMatch(/¥|通行证|开通|支付|免费试/);
      expect(copy).toContain("电脑或 NAS");
    } else {
      expect(email).toContain("用邮箱开启多端同步");
      expect(email).toContain("新用户验证邮箱即自动开启 7 天多端同步体验，不用先付钱；已有账号直接登录即可。");
      const tv = renderScreen(state, "setup-tv");
      expect(tv).toContain("先用邮箱把这台电脑（或 NAS）设为影院主机，接着就能输入电视上的 8 位短码。首次使用直接免费体验 7 天，不用先付钱。");
      expect(email + tv + renderScreen(trialHost, "consent")).not.toMatch(/¥|月卡|年卡|验证后再付款|绑卡|结账|通行证|支付/);
      expect(email).not.toContain("台观影设备");
      expect(copy).toContain("换到手机或客厅电视接着看");
      expect(copy).toContain("填个邮箱直接免费试 7 天，不用先付钱。");
      expect(copy).toContain("免费体验 7 天");
      await fireControl(findControl(menu, p => p["aria-label"] === "连接客厅电视"), "onClick");
      expect(api.open).toHaveBeenCalledWith("setup-tv", null);
    }
  });

  it("derives showcase capacity copy from the supplied device limit", () => {
    const html = renderToStaticMarkup(createElement(SyncShowcase, {
      surface: "desktop", limit: 7, disabled: false, onEmail: vi.fn(), onScan: vi.fn(), onTv: vi.fn(),
    }));
    expect(html).toContain("最多 7 台设备");
    expect(html).toContain("最多 6 台观影设备");
    expect(html).not.toContain("最多 5 台设备");
  });

  it("rejects host preview if returned drive set or consent signature changes", () => {
    const approvedDrives = drives.slice(0, 2);
    const approvedModes = Object.fromEntries(approvedDrives.map(d => [d.storageId, d.mode]));
    const signature = consentSignature(approvedDrives, approvedModes, true);
    expect(hostPreviewMatchesApproval(approvedDrives, approvedModes, signature, {
      drives: [...approvedDrives].reverse(), hasCinema: true,
    })).toBe(true);
    expect(hostPreviewMatchesApproval(approvedDrives, approvedModes, signature, {
      drives: drives.slice(0, 3), hasCinema: true,
    })).toBe(false);
    expect(hostPreviewMatchesApproval(approvedDrives, approvedModes, signature, {
      drives: approvedDrives.slice(0, 1), hasCinema: true,
    })).toBe(false);
    expect(hostPreviewMatchesApproval(approvedDrives, approvedModes, signature, {
      drives: approvedDrives, hasCinema: false,
    })).toBe(false);
  });
  it.each([{ provider: "quark" }, { label: "新账号" }])("invalidates drive consent on a visible change %o even with the same ID", patch => {
    const approved = { [drives[0]!.storageId]: "local_override" as const };
    const changed = drives.map((drive, index) => index ? drive : { ...drive, ...patch });
    const signature = consentSignature(drives, approved, true);
    expect(consentSignature(changed, approved, true)).not.toBe(signature);
    expect(hostPreviewMatchesApproval(drives, approved, signature, { drives: changed, hasCinema: true })).toBe(false);
  });
  it("refreshes cached dialog accounts once per changed same-scope detailsRevision", () => {
    const cached: AccountView = { ...active, detailsRevision: "rev-1" };
    const same = deviceSummary({ ...active, detailsRevision: "rev-1" });
    const next = deviceSummary({ ...active, detailsRevision: "rev-2" });
    const otherScope = deviceSummary({ ...active, scope: "other", detailsRevision: "rev-2" });
    expect(shouldRefreshDialogAccount(true, same, cached, null)).toBeNull();
    expect(shouldRefreshDialogAccount(false, next, cached, null)).toBeNull();
    expect(shouldRefreshDialogAccount(true, otherScope, cached, null)).toBeNull();
    const token = shouldRefreshDialogAccount(true, next, cached, null);
    expect(token).toBe(`${next.scope}:rev-2`);
    expect(shouldRefreshDialogAccount(true, next, cached, token)).toBeNull();
    expect(shouldRefreshDialogAccount(true, deviceSummary({ ...active, detailsRevision: "rev-3" }), cached, token))
      .toBe(`${next.scope}:rev-3`);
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
  it("directs a verified phone without a cinema to the host, even when the pass is active", () => {
    const phone = { ...paidHost, surface: "mobile" as const };
    for (const view of [render(phone), renderConsent(phone)]) {
      expect(view).toContain("电脑或 NAS");
      expect(view).toContain("同一邮箱");
      expect(view).not.toMatch(/通行证|付款|开通|续费|¥|设为影院主机/);
    }
  });
  it("keeps all seven choices distinct, including an existing local-only 123 login", () => {
    const html = renderToStaticMarkup(createElement(DriveChoices, { drives, modes: {}, disabled: false, choose: vi.fn() }));
    expect(html).not.toContain("<select");
    for (const d of drives) {
      expect(html).toContain('src="/brands/' + d.provider + '.svg"');
    }
    expect(html.match(/aria-checked="true"/g)).toHaveLength(6);
    expect(html.match(/aria-checked="false"/g)).toHaveLength(1);
    expect(html).toMatch(/pan123\.svg.*?仅本机登录.*?aria-checked="false"/);
    for (const brand of ["115", "夸克", "UC", "光鸭", "123", "天翼", "PikPak", "多地同时登录", "凭证不会离开这台设备", "其他设备可以播放这里的内容"]) expect(html).toContain(brand);
  });
  it.each(drives)("R1 F4 never labels a pending $provider credential local-only or shared", drive => {
    const pending: AccountView = { ...active, drives: [{ ...drive, mode: "local_override", sharePending: true }] };
    const html = renderScreen(pending, "sharing");
    expect(html).toContain("未能确认共享是否已上传，请重新检查状态");
    expect(html).toContain("重新检查状态</button>");
    expect(html).not.toMatch(/凭证不会离开这台设备|其他设备可以播放这里的内容|role="switch"/);
  });
  it.each(["synced", "local_override"] as const)("R1 F4 retires the original confirmation after pending sharing settles to %s", async mode => {
    const drive = { ...drives[0]!, mode: "local_override" as const };
    const initial = { ...active, drives: [drive] };
    const { api, run, draw, update } = dialogSession(initial, "sharing");
    const page = () => draw(() => DriveSharing({ account: api.account }));
    const pending = { ...active, drives: [{ ...drive, sharePending: true }] };
    run.mockResolvedValueOnce(null).mockResolvedValueOnce(pending);
    const actions = findControl(page(), p => !!p.choose);
    if (typeof actions.choose !== "function") throw new Error("Missing drive choices");
    actions.choose(drive.storageId, "synced");
    api.busy = "drive";
    const saving = findControl(page(), p => !!p.choose);
    const hint = renderToStaticMarkup(createElement(DriveChoices, saving as React.ComponentProps<typeof DriveChoices>));
    expect(hint).toContain("正在确认共享状态");
    expect(hint).not.toContain("凭证不会离开这台设备");
    api.busy = "";
    await fireControl(findControl(page(), p => !!p.confirm), "confirm");
    expect(run.mock.calls.map(([action]) => action.op)).toEqual(["drive", "read"]);
    update(pending);
    page();
    update({ ...active, drives: [{ ...drive, mode }] });
    expect(React.Children.toArray(findControl(page(), p => p.title === "网盘共享").children as ReactNode)
      .some(child => React.isValidElement(child) && child.type === SyncConfirm)).toBe(false);
    expect(run).toHaveBeenCalledTimes(2);
  });
  it.each(drives)("R1.08 $provider cancels both ways without writes and keeps the sheet open for unconfirmed sharing", async drive => {
    const slots: unknown[] = [];
    let cursor = 0;
    const state = vi.spyOn(React, "useState").mockImplementation((initial?: unknown) => {
      const index = cursor++;
      if (!(index in slots)) slots[index] = initial;
      return [slots[index], (next: unknown) => { slots[index] = next; }];
    });
    const run = vi.fn();
    const hook = vi.spyOn(syncClient, "useCinemaAccount").mockReturnValue({
      account: active, summary: deviceSummary(active), screen: "sharing", busy: "", error: "", notice: "",
      run, close: vi.fn(), back: vi.fn(), open: vi.fn(), observe: vi.fn(), trigger: vi.fn(), refreshPresence: vi.fn(), refresh: vi.fn(), clearMessage: vi.fn(),
    });
    try {
      for (const mode of ["synced", "local_override"] as const) {
        const target = mode === "synced" ? "local_override" : "synced";
        const account = { ...active, drives: [{ ...drive, mode }] };
        const draw = () => {
          cursor = 0;
          const children = React.Children.toArray(DriveSharing({ account }).props.children);
          const choices = children.find((el): el is React.ReactElement<React.ComponentProps<typeof DriveChoices>> =>
            React.isValidElement(el) && el.type === DriveChoices);
          const confirm = children.find((el): el is React.ReactElement<React.ComponentProps<typeof SyncConfirm>> =>
            React.isValidElement(el) && el.type === SyncConfirm);
          return { choose: choices!.props.choose, confirm: confirm?.props };
        };
        draw().choose(drive.storageId, target);
        expect(draw().confirm).toBeDefined();
        draw().confirm!.cancel();
        expect(draw().confirm).toBeUndefined();
        expect(run).not.toHaveBeenCalled();
        if (mode === "local_override") {
          const success = { ...account, drives: [{ ...drive, mode: target }] };
          for (const failure of [null, { ...success, online: false }, { ...success, mayRequestOwnDeletion: false },
            { ...success, access: { view: "locked", cause: "recheck" } }, { ...success, upgradeRequired: true }]) {
            draw().choose(drive.storageId, target);
            run.mockResolvedValueOnce(failure);
            await draw().confirm!.confirm();
            if (failure === null) {
              // Consumed draft stays closed before readback settles so a later refresh cannot reopen it.
              expect(draw().confirm).toBeUndefined();
            } else {
              expect(draw().confirm).toBeDefined();
              draw().confirm!.cancel();
            }
          }
          draw().choose(drive.storageId, target);
          run.mockResolvedValueOnce(success);
          await draw().confirm!.confirm();
          expect(draw().confirm).toBeUndefined();
          expect(run).toHaveBeenLastCalledWith({ op: "drive", storageId: drive.storageId, mode: target });
        }
      }
    } finally { hook.mockRestore(); state.mockRestore(); }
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
      for (const d of drives) expect(html).toContain('src="/brands/' + d.provider + '.svg"');
      expect(html).not.toContain("<select");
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
  it("keeps four real seats first with seven drives and a ten-day pass, without the order queue row", () => {
    const state = { ...active, devices: active.devices!.slice(0, 4), orders: [{
      state: "running" as const, key: "job", title: "订单详情", op: "track" as const, since: now, requestedByLabel: null, executorLabel: null,
    }] };
    const html = render(state);
    expect(html).toMatch(/<h2[^>]*>多端同步<\/h2>.*影院设备.*4 \/ 5.*立即同步.*书房电脑.*连接客厅电视.*快捷登录/);
    expect(html).toMatch(/共享与隐私.*网盘共享.*数据与隐私.*管理影院.*同步通行证 · 有效至/);
    expect(html).not.toContain("跨设备获取队列");
    expect(html).toContain("正在负责追更");
    expect(html.indexOf("同步通行证")).toBeGreaterThan(html.indexOf("书房电脑"));
    expect(html).not.toMatch(/<details|<select|>管理<|管理「|清空云端数据|注销账号|影院持有人账号|退出同步组|订单详情|还剩 10 天|续费|@|slot-hidden|scope-hidden|MS1-|邀请码/);
    expect(html).not.toMatch(/填入示例|模拟加入|模拟退出|离线占位码|预演设备与身份|>未开通<|>已连接</);
    expect(render({ ...state, orders: [] })).not.toContain("跨设备获取队列");
    expect(render({ ...state, passEnd: now + 7 * 86_400_000 })).toContain("还剩 7 天");
    expect(render({ ...state, draining: true })).toContain("取消移交");
    expect(render({ ...state, draining: true })).not.toMatch(/连接客厅电视|快捷登录/);
    const manager = renderScreen(state, "account");
    for (const text of ["管理影院", "test@example.org", "同步通行证", "有效至", "续费", "设备席位", "退出同步组", "清空云端数据", "注销账号"]) {
      expect(manager).toContain(text);
    }
    expect(renderScreen(state, "wipe")).toMatch(/清空云端数据.*账号与剩余时长保留.*发送邮箱验证码.*取消/);
    expect(renderScreen(state, "delete")).toMatch(/注销巡影同步账号.*剩余同步时长作废.*发送邮箱验证码.*保留账号/);
    expect(renderScreen(state, "privacy")).toMatch(/加密同步.*仅在此设备.*仅在主机/);
    const sharing = renderScreen(state, "sharing");
    for (const d of drives) expect(sharing).toContain('src="/brands/' + d.provider + '.svg"');
    expect(sharing).not.toMatch(/<details|<select/);
  });

  it("separates historical records, capacity, and recovery actions", () => {
    const html = render(active);
    for (const text of ["5 / 5", "近期活跃", "在线", "昨天在线", "状态未知", "替换电视"]) expect(html).toContain(text);
    expect(html).not.toMatch(/快捷登录|连接客厅电视/);
    expect(render({ ...active, devices: [] })).toMatch(/0 \/ 5.*暂无设备/);
    const offline = render({ ...active, online: false });
    expect(offline).toMatch(/上次同步.*重新检查状态.*上次的设备记录/);
    expect(offline).not.toMatch(/>在线<|>近期活跃<|>昨天在线<|立即同步|快捷登录|连接客厅电视|还剩|>续费</);
    expect(render({ ...active, deletionPending: true, remoteReleasePending: true })).toMatch(/查看注销清理进度.*尚未确认远端席位释放/);
  });
  it("R1.07 keeps a live host online while another device changes presence and the roster refresh is in flight", () => {
    const old = { ...active, revision: 4, detailsRevision: "all-online", devices: active.devices!.slice(0, 2) };
    const later = now + 182_000;
    const next = { ...old, revision: 5, serverNow: later, observedAt: later, detailsRevision: "phone-recent",
      access: { ...old.access, view: "cinema" as const, role: "host" as const, until: later + 120000, epoch: 2 },
      devices: old.devices.map(d => d.self ? { ...d, lastSeenAt: later } : d) };
    const html = render(next, createElement(SyncPanel, { initialStatus: old }));
    const rows = html.match(/<li>.*?<\/li>/g);
    expect(rows).toHaveLength(2);
    expect(rows?.[0]).toMatch(/本机.*>在线</);
    expect(rows?.[1]).toContain("近期活跃");
  });

  it("explains who may scan the QR and which permissions it grants", () => {
    const html = render(active, createElement(Dialog, { open: true }, createElement(QuickLoginCode)));
    expect(html).toContain("在手机巡影登录页点击「扫码加入影院」，直接扫描或从相册选取二维码即可加入。");
  });
  it("keeps a host's pass date after the email session expires without offering a payment action", () => {
    const state = { ...active, mayRequestOwnDeletion: false, mayBill: false, needsEmail: true };
    const html = render(state);
    expect(html).toContain("管理影院");
    expect(html).not.toMatch(/还剩 10 天|影院持有人账号|>验证邮箱<|>用邮箱登录<|>续费<|前往续费|结账|支付|test@example/);
    const manager = renderScreen(state, "account");
    expect(manager).toMatch(/验证邮箱/);
    expect(manager).toContain("有效至");
    expect(manager).not.toMatch(/>续费<|注销账号|清空云端数据|test@example/);
    const pending = render({ ...solo, phase: "account", needsEmail: true });
    expect(pending).toContain("验证持有人邮箱后可继续设置影院。");
    expect(pending).not.toContain("影院同步照常运行");
  });
  it("R1.06 keeps both pairing entries on a four-seat host but requires an owner check before showing invitations", () => {
    const host = { ...active, devices: active.devices!.slice(0, 4), mayRequestOwnDeletion: false, mayBill: false, needsEmail: true };
    expect(render(host)).toMatch(/连接客厅电视.*快捷登录/);
    expect(deviceSummary(host).canIssue).toBe(false);
    for (const screen of ["quick", "tv"] as const) {
      const html = renderScreen(host, screen);
      expect(html).toMatch(/验证影院持有人的邮箱.*验证邮箱/);
      expect(html).not.toMatch(/准备二维码|开通|短码输入|test@example/);
    }
    expect(render({ ...host, devices: active.devices! })).not.toContain("快捷登录");
  });
  it.each(["viewer", "standby"] as const)("does not give a device-only %s holder actions or an email", role => {
    const viewer = { ...guest, role, needsEmail: false, access: { view: "cinema" as const, role, epoch: 2, until: now + 60_000 } };
    const html = render(viewer);
    expect(html).toMatch(/数据与隐私.*退出这座影院/);
    expect(html).not.toMatch(/@|邮箱|注销账号|续费|支付|通行证|清空云端|管理影院|移交|设为影院主机|快捷登录|网盘共享/);
    const owner = { ...viewer, mayRequestOwnDeletion: true };
    expect(render(owner)).toContain("管理影院");
    expect(renderScreen(owner, "account")).toContain("将这台设为影院主机");
  });
  it.each(["viewer", "standby"] as const)("lets an enabled %s with expired holder verification re-verify email without exposing holder details", role => {
    const expiredViewer = { ...guest, role, needsEmail: true, access: { view: "cinema" as const, role, epoch: 2, until: now + 60_000 } };
    const html = render(expiredViewer);
    expect(html).toMatch(/数据与隐私.*验证持有人邮箱.*退出这座影院/);
    expect(html).not.toMatch(/@|注销账号|续费|支付|通行证|清空云端|管理影院|移交|设为影院主机|快捷登录|网盘共享/);
  });
  it("disables the data and privacy row while a panel request is busy", () => {
    const poll = vi.spyOn(syncClient, "usePreparingPoll").mockImplementation(() => {});
    const hook = vi.spyOn(syncClient, "useCinemaAccount").mockReturnValue({
      account: active, summary: deviceSummary(active), screen: null, busy: "sync", error: "", notice: "",
      run: vi.fn(), close: vi.fn(), back: vi.fn(), open: vi.fn(), observe: vi.fn(), trigger: vi.fn(), refreshPresence: vi.fn(), refresh: vi.fn(), clearMessage: vi.fn(),
    });
    try {
      const html = renderToStaticMarkup(createElement(SyncPanel, { initialStatus: active }));
      expect(html).toMatch(/<button[^>]*disabled=""[^>]*>.*数据与隐私<\/strong>/);
    } finally {
      hook.mockRestore();
      poll.mockRestore();
    }
  });
  it("renders unique ids for seat and handoff rows in ManageCinema", () => {
    const html = renderScreen(active, "account");
    expect(html).toContain('id="sync-account-seats"');
    expect(html).toContain('id="sync-account-handoff"');
    expect(html).not.toContain('id="sync-account-roster"');
  });
  it("distinguishes a local library, independent logins and an empty exit", () => {
    for (const [flag, text] of [["hasLocalLibrary", "原来的单机片库"], ["hasLocalDrives", "保留本机网盘"], ["empty", "全新免费单机"]]) {
      expect(leaveLabel({ ...deviceSummary(guest), [flag!]: true })).toContain(text);
    }
  });
  it("keeps deletion available even with no host, no pass, or an expired host", () => {
    for (const s of [{ ...solo, mayRequestOwnDeletion: true, phase: "account" },
      { ...active, hostExpired: true, access: { view: "solo", scope: "current-host", cloud: false } as const }]) {
      expect(render(s)).not.toContain("注销账号");
      expect(render(s)).toContain("管理影院");
      expect(renderScreen(s, "account")).toContain("注销账号");
    }
    expect(render({ ...solo, legacy: true })).toMatch(/旧开发版同步已停止.*邮箱不能恢复旧云端副本/);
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

describe("trial handoff", () => {
  it.each([168, 49, 48, 24, 2])("shows trial status with %i hours left and only warns in the last 48", hours => {
    const end = now + hours * 3_600_000;
    const status = { ...trialMounted, passEnd: end, trialEndsAt: end };
    const panel = render(status);
    const topbar = render(status, createElement(CinemaDevices, { visible: false, toggle: vi.fn() }));
    expect(topbar.includes("m2-device-warning")).toBe(hours <= 48);
    const { draw } = dialogSession(status, "account");
    const menu = draw(() => CinemaDevices({ visible: true, toggle: vi.fn() }));
    const row = findControl(menu, p => typeof p.className === "string" && p.className.includes("m2-trial-status"));
    for (const html of [panel, renderToStaticMarkup(row.children as ReactNode)]) {
      if (hours > 48) {
        expect(html).toContain("免费体验中 · 还剩 " + Math.ceil(hours / 24) + " 天");
      } else if (hours < 24) {
        expect(html).toMatch(/免费体验将在(?:今天|明天) \d{2}:\d{2} 结束 · 本机功能不受影响/);
      } else {
        expect(html).toContain("免费体验还剩 2 天 · 购买时长后剩余时间自动顺延");
      }
      expect(html).toContain("购买时长");
      expect(html).not.toMatch(/剩 0 天|前往续费/);
    }
  });
  it("offers host setup and direct TV access for an unmounted trial", () => {
    const page = render(trialHost);
    expect(page).toMatch(/7 天免费体验已开启.*确认一下哪些网盘要在设备间共用，手机和电视就能连进来了。.*把本机设为影院主机.*连接客厅电视/);
    expect(page).not.toContain("无需再次付款");
  });
  it.each([trialHost, trialUploading, trialMounted])("continues TV setup from $phase, including a full roster", status => {
    const html = renderScreen(status, "setup-tv");
    if (status.phase === "account") {
      expect(html).toContain("7 天免费体验已开启");
      expect(html).toContain("勾选允许电视直连播放的网盘，设为影院主机后马上就能配对电视。");
      expect(html).toContain("设为主机并继续连电视");
    } else if (status.phase === "preparing") {
      expect(html).toContain("正在把片库准备好…");
      expect(html).toContain('role="progressbar"');
    } else {
      expect(html).toContain("输入电视上的 8 位短码");
      expect(html).toContain('id="tv-code"');
    }
  });

  it.each([solo, guest, { ...trialMounted, online: false }, { ...trialMounted, mayRequestOwnDeletion: false },
    { ...trialMounted, draining: true }, { ...trialMounted, surface: "mobile" as const }])(
    "keeps pairing gated for $role on $surface", status => {
      const html = renderScreen(status, "setup-tv");
      expect(html).not.toContain('id="tv-code"');
      if (status.surface === "mobile") expect(html).not.toMatch(/体验|通行证|¥/);
    });

  async function login(next: AccountView, screen: SyncScreen = "setup-tv") {
    const flow = dialogSession(solo, screen);
    const { draw, run, update } = flow;
    run.mockResolvedValueOnce(solo).mockImplementationOnce(async () => update(next));
    if (next.enabled) run.mockImplementationOnce(async () => update(next));
    await fireControl(findControl(draw(), p => p.id === "cinema-email"), "onChange", { currentTarget: { value: "test@example.org" } });
    await fireControl(findControl(draw(), p => !!p.onSubmit), "onSubmit", { preventDefault() {} });
    await fireControl(findControl(draw(), p => !!p.onVerify), "onVerify", "123456");
    return flow;
  }
  it.each([trialUploading, trialMounted])("keeps TV intent through verify, explicit sharing and $phase", async initial => {
    const { draw, api, run, update } = await login(trialHost);
    expect(findControl(draw(), p => p.children === "设为主机并继续连电视").disabled).toBe(true);
    await fireControl(findControl(draw(), p => p.type === "checkbox"), "onChange", { currentTarget: { checked: true } });
    run.mockImplementationOnce(async () => update(initial));
    await fireControl(findControl(draw(), p => p.children === "设为主机并继续连电视"), "onClick");
    expect(run.mock.calls.map(([action]) => action.op)).toEqual(["send", "verify", "start"]);
    expect(run.mock.calls.at(-1)?.[0]).toMatchObject({ driveModes: { "drive-4": "local_override" } });
    if (initial.phase === "preparing") {
      expect(findControl(draw(), p => !!p.title).title).toBe("正在把片库准备好…");
      update({ ...initial, preparingActive: false });
      run.mockImplementationOnce(async () => update(trialMounted));
      await fireControl(findControl(draw(), p => p.children === "继续完成上传"), "onClick");
    }
    expect(findControl(draw(), p => !!p.verify)).toBeTruthy();
    expect(api.close).not.toHaveBeenCalled();
    expect(api.open).not.toHaveBeenCalled();
  });
  it("groups the eight letters like the TV and submits only the normalized short code", async () => {
    const { run, draw } = dialogSession(trialMounted, "setup-tv");
    const step = () => draw(() => TvPairingDialog({ verify: vi.fn() }));
    await fireControl(findControl(step(), p => p.id === "tv-code"), "onChange", { currentTarget: { value: "bcdf-ghjk" } });
    expect(findControl(step(), p => p.id === "tv-code").value).toBe("BCDF GHJK");
    await fireControl(findControl(step(), p => p.id === "tv-lookup"), "onSubmit", { preventDefault() {} });
    expect(run).toHaveBeenCalledWith({ op: "tv-preview", userCode: "BCDFGHJK" });
  });
  it("keeps the same TV flow when owner re-verification yields a mounted host", async () => {
    const { draw, api } = await login(trialMounted);
    expect(findControl(draw(), p => !!p.verify)).toBeTruthy();
    expect(api.close).not.toHaveBeenCalled();
  });
  it.each(["setup-tv", "email"] as const)("explains a used trial and asks before payment or sharing via %s", async screen => {
    const { draw, api, run } = await login({ ...unjoinedHost, passEnd: 0 }, screen);
    const html = renderToStaticMarkup(createElement(Dialog, { open: true }, draw()));
    expect(html).toContain("这台设备或邮箱已经体验过 7 天多端同步啦。本机所有功能依然永久免费；想继续连手机和电视，购买同步时长就能立刻接着用。");
    expect(html).toContain("前往浏览器支付");
    expect(html).not.toContain('role="alert"');
    expect(run.mock.calls.map(([action]) => action.op)).toEqual(["send", "verify"]);
    expect(api.close).not.toHaveBeenCalled();
  });
  it("continues from a used trial through payment verification, fresh consent and TV pairing", async () => {
    const tab = { location: { replace: vi.fn() }, opener: {}, closed: false };
    vi.stubGlobal("window", { open: vi.fn(() => tab) });
    const inactive = { ...unjoinedHost, passEnd: 0 };
    const { draw, api, run, update } = await login(inactive);
    run.mockResolvedValueOnce({ ...inactive, checkout, checkoutPassEnd: 0 })
      .mockImplementationOnce(async () => update(paidHost))
      .mockImplementationOnce(async () => update(active));
    await fireControl(findControl(draw(), p => p.children === "前往浏览器支付 ¥68"), "onClick");
    expect(tab.location.replace).toHaveBeenCalledExactlyOnceWith(checkout);
    await fireControl(findControl(draw(), p => p.children === "我已付款，检查状态"), "onClick");
    expect(findControl(draw(), p => p.children === "设为主机并继续连电视").disabled).toBe(true);
    expect(run.mock.calls.map(([a]) => a.op)).toEqual(["send", "verify", "checkout", "check"]);
    await fireControl(findControl(draw(), p => p.type === "checkbox"), "onChange", { currentTarget: { checked: true } });
    await fireControl(findControl(draw(), p => p.children === "设为主机并继续连电视"), "onClick");
    expect(findControl(draw(), p => !!p.verify)).toBeTruthy();
    expect(api.close).not.toHaveBeenCalled();
    expect(api.open).not.toHaveBeenCalled();
  });
  it("retains the TV sheet through real OTP, host partition changes and a ready lease", async () => {
    const { managedFixture } = await import("../../lib/sync/test-worker");
    const test = await managedFixture();
    try {
      const { f } = test;
      f.state.passEnd = f.clock.now + 7 * 86_400_000;
      test.transport.mockImplementation(async (url, init) => {
        const res = await f.transport(url, init);
        if (!res.ok || !/\/(otp\/verify|me)$/.test(String(url))) return res;
        return Response.json({ ...await res.json(), trialEndsAt: f.state.passEnd });
      });
      const { s } = test.device("nas");
      const before = await s.accountView();
      const { draw, api, run, update } = dialogSession(before, "setup-tv");
      run.mockImplementation(async action => {
        const reply = action.op === "read" ? undefined : await s.action(action, api.summary.scope);
        return update(await s.accountView(reply));
      });
      await fireControl(findControl(draw(), p => p.id === "cinema-email"), "onChange", { currentTarget: { value: test.address } });
      await fireControl(findControl(draw(), p => !!p.onSubmit), "onSubmit", { preventDefault() {} });
      await run.mock.results.at(-1)!.value;
      await fireControl(findControl(draw(), p => !!p.onVerify), "onVerify", test.code());
      await run.mock.results.at(-1)!.value;
      const owner = api.summary.scope;
      expect(owner).not.toBe(before.scope);
      expect(findControl(draw(), p => !!p.title).title).toBe("7 天免费体验已开启");
      await fireControl(findControl(draw(), p => p.type === "checkbox"), "onChange", { currentTarget: { checked: true } });
      await fireControl(findControl(draw(), p => p.children === "设为主机并继续连电视"), "onClick");
      await run.mock.results.at(-1)!.value;
      expect(api.summary.scope).not.toBe(owner);
      expect(api.summary).toMatchObject({ phase: "mounted", canAddTv: true, holder: true, trialEndsAt: f.state.passEnd });
      expect(findControl(draw(), p => !!p.verify)).toBeTruthy();
      expect(run.mock.calls.map(([a]) => a.op)).toEqual(["send", "verify", "start"]);
      expect(api.close).not.toHaveBeenCalled();
      expect(api.open).not.toHaveBeenCalled();
    } finally { await test.close(); }
  });
  it("leaves Welcome only after the newly mounted host has finished pairing or closed the TV sheet", () => {
    const replace = vi.fn();
    vi.stubGlobal("window", { location: { replace } });
    const { api, draw } = dialogSession(trialMounted, "setup-tv");
    vi.spyOn(React, "useId").mockReturnValue("telemetry");
    vi.spyOn(React, "useTransition").mockReturnValue([false, vi.fn()]);
    const effects: React.EffectCallback[] = [];
    vi.mocked(React.useEffect).mockImplementation(fn => { effects.push(fn); });
    const renderWelcome = () => {
      draw(() => CinemaWelcome({ desktop: true }));
      effects.splice(0).forEach(effect => effect());
    };
    renderWelcome();
    expect(replace).not.toHaveBeenCalled();
    api.screen = null;
    renderWelcome();
    expect(replace).toHaveBeenCalledExactlyOnceWith("/");
  });
  it("lets a verified trial holder buy time from Manage Cinema", async () => {
    const { api, draw } = dialogSession(trialMounted, "account");
    const manage = draw(() => ManageCinema({ s: api.summary }));
    const action = findControl(manage, p => p.id === "sync-account-checkout");
    expect(action.children).toBe("购买时长");
    await fireControl(action, "onClick");
    expect(api.open).toHaveBeenCalledWith("checkout");
  });
  it("describes extension only while the current pass is a trial", () => {
    const message = "现在购买时长，剩下的免费体验时间会一秒不少地顺延上去。";
    expect(renderScreen(trialMounted, "checkout")).toContain(message);
    expect(renderScreen({ ...active, trialEndsAt }, "checkout")).not.toContain(message);
  });
});

describe("first host payment", () => {
  it("recovers an annual pass paid while closed and creates exactly one vault 29 hours later", async () => {
    const { managedFixture } = await import("../../lib/sync/test-worker");
    const test = await managedFixture();
    try {
      const app = test.device();
      await app.login();
      const before = await app.s.action({ op: "checkout", plan: "year" });
      expect(before.checkoutPassEnd).toBe(0);
      await app.s.close();
      test.f.advance(51_000);
      test.f.state.passEnd = test.f.clock.now + 365 * 86_400_000;
      test.f.advance(29 * 3_600_000);
      const restored = app.open();
      const cached = await restored.accountView();
      expect(cached).toMatchObject({ scope: before.scope, hasCinema: false, passEnd: 0 });
      const checked = await restored.accountView(await restored.action({ op: "check" }, cached.scope));
      expect(needsHostSetup(deviceSummary(checked))).toBe(true);
      expect(test.f.hasCinema).toBe(false);
      const { run, draw, update, api } = dialogSession(checked, "resume-host");
      vi.stubGlobal("window", { location: { pathname: "/" } });
      run.mockImplementation(async action => update(await restored.accountView(action.op === "read" ? undefined :
        await restored.action(action, api.summary.scope))));
      await fireControl(findControl(draw(), p => p.children === "同意以上网盘范围并设为影院主机"), "onClick");
      expect(api.account.phase).toBe("mounted");
      expect(test.f.routes.filter(r => r.startsWith("POST /v2/cinema/"))).toEqual(["POST /v2/cinema/start", "POST /v2/cinema/ready"]);
      expect(test.f.hasCinema).toBe(true);
      expect(api.account).toMatchObject({ enabled: true, hasCinema: true, role: "host" });
    } finally { await test.close(); }
  });

  function recovery(state: AccountView, step?: "waiting") {
    vi.useFakeTimers();
    vi.stubGlobal("window", new EventTarget());
    vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
    const effects: React.EffectCallback[] = [];
    const { api, draw, run } = dialogSession(state, "consent");
    api.screen = null;
    if (step) vi.mocked(React.useState).mockImplementationOnce(() => [step, vi.fn()]);
    vi.mocked(React.useEffect).mockImplementation(fn => { effects.push(fn); });
    draw(() => SyncDialogs());
    const cleanups = effects.map(fn => fn());
    return { api, run, close: () => cleanups.reverse().forEach(fn => fn?.()) };
  }

  it("rechecks the cached unpaid account on restart and return from the browser without starting or billing", async () => {
    const { api, run, close } = recovery(unjoinedHost);
    run.mockResolvedValue(unjoinedHost);
    await vi.advanceTimersByTimeAsync(0);
    expect(run).toHaveBeenCalledWith({ op: "check" }, { silent: true, signal: expect.any(AbortSignal) });
    await vi.advanceTimersByTimeAsync(90_000);
    expect(run).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(1);
    expect(run.mock.calls.map(([a]) => a.op)).toEqual(["check", "check"]);
    expect(api.open).not.toHaveBeenCalled();
    close();
    window.dispatchEvent(new Event("focus"));
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("checks for delayed settlement briefly after dismissal and stops without an indefinite poll", async () => {
    const { run, close } = recovery(unjoinedHost, "waiting");
    run.mockResolvedValue(unjoinedHost);
    await vi.advanceTimersByTimeAsync(120_000);
    const count = run.mock.calls.length;
    expect(count).toBeGreaterThan(1);
    expect(run.mock.calls.every(([a]) => a.op === "check")).toBe(true);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(run).toHaveBeenCalledTimes(count);
    close();
  });

  it.each(["desktop", "nas"] as const)("offers fresh approval for a paid %s on restart without silently creating a host", surface => {
    const { api, run, close } = recovery({ ...paidHost, surface });
    expect(api.open).toHaveBeenCalledExactlyOnceWith("resume-host");
    expect(run).not.toHaveBeenCalled();
    close();
  });

  it.each([{ surface: "mobile" as const }, { hasCinema: true }, { accountState: "wiping" },
    { accountState: "preparing" }, { mayRequestOwnDeletion: false }, { upgradeRequired: true }])(
    "never prompts for host setup or polls in an ineligible state %o", async patch => {
      const { api, run, close } = recovery({ ...paidHost, ...patch });
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(api.open).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      close();
    });

  async function approve(surface: "desktop" | "nas" = "desktop") {
    const session = dialogSession({ ...unjoinedHost, surface }, "consent");
    const { draw } = session;
    const choices = findControl(draw(), p => typeof p.choose === "function");
    (choices.choose as (id: string, mode: string) => void)("drive-0", "local_override");
    await fireControl(findControl(draw(), p => p.type === "checkbox"), "onChange", { currentTarget: { checked: true } });
    await fireControl(findControl(draw(), p => p.children === "去开通通行证"), "onClick");
    return session;
  }

  it("automatically continues on browser return with a null initial pass and keeps upload progress visible", async () => {
    vi.useFakeTimers();
    const tab = { location: { replace: vi.fn() }, opener: {}, closed: false };
    vi.stubGlobal("window", Object.assign(new EventTarget(), { open: vi.fn(() => tab) }));
    vi.stubGlobal("document", new EventTarget());
    const { run, draw, update } = await approve("nas");
    const nas = { ...unjoinedHost, surface: "nas" as const };
    run.mockResolvedValueOnce({ ...nas, checkout, passEnd: null });
    await fireControl(findControl(draw(), p => p.children === "前往浏览器支付 ¥68"), "onClick");
    expect(tab.opener).toBeNull();
    expect(tab.location.replace).toHaveBeenCalledExactlyOnceWith(checkout);
    const effects: React.EffectCallback[] = [];
    vi.mocked(React.useEffect).mockImplementation(fn => { effects.push(fn); });
    draw();
    const cleanups = effects.map(fn => fn());
    try {
      run.mockImplementationOnce(async () => update({ ...paidHost, surface: "nas" }))
        .mockImplementationOnce(async () => update({ ...active, surface: "nas", phase: "preparing", preparingActive: true }));
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(0);
      expect(run.mock.calls.map(([a]) => a.op)).toEqual(["checkout", "check", "start"]);
      expect(findControl(draw(), p => !!p.title).title).toBe("正在加密上传片库");
    } finally { cleanups.reverse().forEach(fn => fn?.()); }
  });

  it.each(["account-A", "account-B"])("keeps host consent on account-A when check queues %s", async scope => {
    const approved = { ...paidHost, scope: "account-A" };
    const observed = { ...paidHost, scope, revision: 3 };
    let provider!: ReturnType<typeof syncClient.useCinemaAccount>;
    function Probe() {
      provider = syncClient.useCinemaAccount();
      return null;
    }
    render(approved, createElement(Probe));
    const { run, draw } = dialogSession(approved, "resume-host");
    run.mockImplementation(provider.run);
    const sent: { op: string; scope: string | null }[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const op = init.method === "GET" ? "read" : JSON.parse(String(init.body)).op;
      sent.push({ op, scope: new Headers(init.headers).get("X-Mediary-View") });
      if (op === "check") {
        provider.observe(deviceSummary(observed));
        return Response.json({ ok: true, status: { ...approved, revision: 2 } });
      }
      return Response.json({ ok: true, status: observed });
    });
    await fireControl(findControl(draw(), p => p.children === "同意以上网盘范围并设为影院主机"), "onClick");
    await provider.run({ op: "read" });
    expect(sent).toEqual([
      { op: "check", scope: approved.scope },
      ...(scope === approved.scope ? [{ op: "start", scope: approved.scope }] : []),
      { op: "read", scope },
    ]);
  });

  it("requires fresh consent if drives change during a one-click resume", async () => {
    const { run, draw, update } = dialogSession(paidHost, "resume-host");
    run.mockImplementationOnce(async () => update({ ...paidHost, drives: drives.slice(1) }));
    await fireControl(findControl(draw(), p => p.children === "同意以上网盘范围并设为影院主机"), "onClick");
    expect(run.mock.calls.map(([a]) => a.op)).toEqual(["check"]);
    expect(findControl(draw(), p => p.type === "checkbox").checked).toBe(false);
    expect(findControl(draw(), p => p.children === "开始同步").disabled).toBe(true);
  });

  it("waits for account details instead of showing empty drives while restoring a paid setup", () => {
    const loading = renderScreen(paidHost, "resume-host", "read");
    expect(loading).toContain("正在读取本机网盘");
    expect(loading).not.toMatch(/本机暂未登录网盘|同意以上网盘范围/);
  });

  it("checks the updated lease instead of reopening checkout when a renewal has settled", async () => {
    const open = vi.fn(() => null);
    vi.stubGlobal("window", { open, mediaryDesktop: { isDesktop: true } });
    const { run, draw, update } = dialogSession(active, "checkout");
    const extended = active.passEnd! + 365 * 86_400_000;
    run.mockResolvedValueOnce({ ...active, checkout, checkoutPassEnd: active.passEnd! })
      .mockResolvedValueOnce({ ...active, checkout, checkoutPassEnd: extended })
      .mockImplementationOnce(async () => update({ ...active, passEnd: extended }));
    await fireControl(findControl(draw(), p => p.children === "前往浏览器支付 ¥68"), "onClick");
    await fireControl(findControl(draw(), p => p.children === "重新打开结账页"), "onClick");
    expect(open).toHaveBeenCalledTimes(1);
    expect(run.mock.calls.map(([a]) => a.op)).toEqual(["checkout", "checkout", "check"]);
    expect(findControl(draw(), p => !!p.title).title).toBe("同步已续费");
  });

  it.each(["desktop", "nas"] as const)("starts the approved %s host after a first payment with a zero baseline", async surface => {
    const open = vi.fn(() => null);
    vi.stubGlobal("window", { open, mediaryDesktop: { isDesktop: surface === "desktop" } });
    const { run, draw, update } = await approve(surface);
    run.mockResolvedValueOnce({ ...unjoinedHost, surface, checkout, checkoutPassEnd: 0 });
    await fireControl(findControl(draw(), p => p.children === "前往浏览器支付 ¥68"), "onClick");
    if (surface === "desktop") {
      expect(open).toHaveBeenCalledExactlyOnceWith(checkout, "_blank", "noopener,noreferrer");
      expect(() => findControl(draw(), p => p.href === checkout)).toThrow();
    } else {
      expect(findControl(draw(), p => p.href === checkout).rel).toBe("noopener noreferrer");
    }
    run.mockImplementationOnce(async () => update({ ...paidHost, surface, drives: [...drives].reverse() }))
      .mockImplementationOnce(async () => update({ ...active, surface }));
    await fireControl(findControl(draw(), p => p.children === "我已付款，检查状态"), "onClick");
    expect(run.mock.calls.map(([a]) => a.op)).toEqual(["checkout", "check", "start"]);
    expect(run).toHaveBeenLastCalledWith({ op: "start", driveModes: {
      ...Object.fromEntries(drives.map(d => [d.storageId, d.mode])), "drive-0": "local_override",
    } }, { expectedScope: unjoinedHost.scope });
    expect(findControl(draw(), p => !!p.title).title).toBe("同步已开通");
  });

  it("uses a pass confirmed by checkout itself without reopening the browser or asking again", async () => {
    const open = vi.fn();
    vi.stubGlobal("window", { open, mediaryDesktop: { isDesktop: true }, location: { pathname: "/" } });
    const { run, draw, update } = await approve();
    run.mockImplementationOnce(async () => update({ ...paidHost, checkout }))
      .mockImplementationOnce(async () => update(active));
    await fireControl(findControl(draw(), p => p.children === "前往浏览器支付 ¥68"), "onClick");
    expect(run.mock.calls.map(([a]) => a.op)).toEqual(["checkout", "start"]);
    expect(open).not.toHaveBeenCalled();
  });

  it.each([{ drives: drives.slice(1) }, { hasCinema: true }, { scope: "other-login" }, { mayRequestOwnDeletion: false }])(
    "does not reuse payment approval when the account or drives change %o", async patch => {
      vi.stubGlobal("window", { open: vi.fn(() => null), mediaryDesktop: { isDesktop: true } });
      const { run, draw, update } = await approve();
      run.mockResolvedValueOnce({ ...unjoinedHost, checkout, passEnd: null });
      await fireControl(findControl(draw(), p => p.children === "前往浏览器支付 ¥68"), "onClick");
      run.mockImplementationOnce(async () => update({ ...paidHost, ...patch }));
      await fireControl(findControl(draw(), p => p.children === "我已付款，检查状态"), "onClick");
      expect(run.mock.calls.map(([a]) => a.op)).toEqual(["checkout", "check"]);
    });

  it("takes unjoined owners through approval before checkout, including the account menu", async () => {
    const { api, draw } = dialogSession(unjoinedHost, "account");
    const menu = draw(() => ManageCinema({ s: api.summary }));
    await fireControl(findControl(menu, p => p.id === "sync-account-checkout"), "onClick");
    expect(api.open).toHaveBeenCalledWith("consent");
  });

  it.each(["desktop", "nas"] as const)("guides paid %s accounts to explicit host setup instead of renewal", async surface => {
    const state = { ...paidHost, surface };
    expect(render(state)).toMatch(/通行证已生效.*设为影院主机/);
    expect(renderScreen(state, "account")).not.toContain("续费");
    expect(render(state, createElement(CinemaWelcome, { desktop: surface === "desktop" }))).toContain("设为影院主机");
    const { run, draw, update } = dialogSession(state, "resume-host");
    const page = draw();
    expect(findControl(page, p => typeof p.choose === "function").drives).toEqual(drives);
    expect(run).not.toHaveBeenCalled();
    run.mockResolvedValueOnce(state).mockImplementationOnce(async () => update(active));
    vi.stubGlobal("window", { location: { pathname: "/" } });
    await fireControl(findControl(page, p => p.children === "同意以上网盘范围并设为影院主机"), "onClick");
    expect(run.mock.calls.map(([a]) => a.op)).toEqual(["check", "start"]);
    expect(run).toHaveBeenLastCalledWith({ op: "start", driveModes: Object.fromEntries(drives.map(d => [d.storageId, d.mode])) },
      { expectedScope: state.scope });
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
    expect(html).not.toMatch(/id="mediary-sync"[^>]*m2-card/);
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
  expect(html).toContain("替换电视");
  expect(html).not.toContain("快捷登录");
  expect(render(guest)).not.toContain("连接客厅电视");
  expect(render({ ...view, surface: "mobile" })).not.toContain("连接客厅电视");
  expect(render({ ...view, draining: true })).not.toContain("连接客厅电视");
  expect(deviceSummary(view)).toMatchObject({ canAddTv: true, canIssue: false });
  expect(buildRoster(view).group.devices.at(-1)).toMatchObject({ platformKind: "tv", canAcquire: false, role: "follower" });
  const p: TvPairingPreview = { pairId: "p".repeat(43), deviceName: "客厅电视", checkDigits: "0042",
    expiresAt: now + 120000, serverTime: now, reviewTag: "b".repeat(64), maxDevices: 5, existingSlot: null,
    devices: devices.map(({ lastSeenAt, slot, kind }, i) => ({ slot, lastSeenAt, createdAt: now,
      kind: kind as "desktop" | "mobile" | "tv", role: i ? "viewer" : "host", replaceable: i > 1 })) };
  const seats = () => renderToStaticMarkup(createElement(TvSeats, { preview: p, selected: null, select: vi.fn(), disabled: false }));
  const review = () => renderToStaticMarkup(createElement(Dialog, { open: true }, createElement(TvReview, {
    preview: p, selected: null, select: vi.fn(), disabled: false, decide: vi.fn(),
  })));
  expect(needsTvReplacement(p)).toBe(true);
  expect(seats()).toContain("已满 5 台，请选择要替换的设备");
  expect(seats().match(/type="radio"/g)).toHaveLength(3);
  expect(seats()).not.toMatch(/影院主机|当前设备|slot-hidden/);
  expect(seats()).not.toContain("checked=");
  p.existingSlot = devices[4]!.slot;
  p.devices[4]!.replaceable = false;
  expect(needsTvReplacement(p)).toBe(false);
  expect(seats()).toBe("");
  p.existingSlot = null;
  p.devices.pop();
  expect(needsTvReplacement(p)).toBe(false);
  expect(seats()).toBe("");
  expect(review()).toMatch(/核对电视上的数字.*00　42.*客厅电视.*数字一致，批准/);
  expect(review()).not.toMatch(/<fieldset|最近在线|影院设备|替换|slot-hidden/);
});
it("R1.04 uses each roster name in both the replacement list and the confirmation, including a colliding local alias", () => {
  const state = { ...active, localLabel: "客厅", devices: active.devices!.map((d, i) => ({
    ...d, kind: i ? "tv" as const : "desktop" as const, ...(i === 1 ? { displayName: "客厅" }
      : i > 1 ? { displayName: "卧室" } : {}),
  })) };
  const preview: NonNullable<AccountView["tvPreview"]> = {
    pairId: "p".repeat(43), deviceName: "新电视", checkDigits: "0007", expiresAt: now + 120000,
    serverTime: now, reviewTag: "b".repeat(64), maxDevices: 5, existingSlot: null,
    devices: state.devices.map(({ slot, kind, displayName, lastSeenAt }, i) => ({ slot, kind, lastSeenAt, createdAt: now,
      role: i ? "viewer" as const : "host" as const, replaceable: !!i, ...(displayName && { displayName }) })).reverse(),
  };
  const list = render(state);
  for (const d of state.devices.slice(1)) {
    const label = deviceLabel(d, state.localLabel, state.devices);
    expect(list).toContain("<bdi>" + label + "</bdi>");
    const seats = render(state, createElement(TvSeats, { preview, selected: d.slot, select: vi.fn(), disabled: false }));
    expect(seats).toContain('aria-label="替换' + label + '"');
    expect(seats).toContain("将移除「<bdi>" + label + "</bdi>」");
  }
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

  const localChangedHtml = render({ ...interrupted, preparingError: "local_changed" });
  expect(localChangedHtml).toContain("重新确认并继续");
  expect(localChangedHtml).toContain("重新确认合并范围");
  expect(resolveUnjoinedHostAction({
    ...interrupted, hasCinema: true, drives: [], preparingError: "local_changed",
  })).toBe("preview");
});

it.each([
  ["local_changed", "merge", false], ["local_changed", "cloud-only", false],
  ["local_changed", "merge", true], ["local_changed", "cloud-only", true],
  ["incomplete_snapshot", "merge", false], ["incomplete_snapshot", "cloud-only", true],
] as const)("R1 F7 revalidates %s before %s (reopened from lock %s) without repeating takeover", async (cause, choice, reopen) => {
  vi.stubGlobal("window", { location: { pathname: "/settings" } });
  const { api, draw, update, run } = dialogSession({ ...guest, mayRequestOwnDeletion: true, hasCinema: true }, "switch");
  const preparing: AccountView = { ...active, phase: "preparing", hasCinema: true, preparingActive: true,
    needsEmail: true, mayRequestOwnDeletion: false, mayBill: false, drives: [], access: { view: "locked", cause: "needs-host" } };
  const interrupted = { ...preparing, preparingActive: false, preparingError: cause };
  const verified = { ...interrupted, needsEmail: false, mayRequestOwnDeletion: true, mayBill: true,
    accountState: "preparing", mergePending: true, drives: [drives[4]!] };
  const preview = { ...verified, hostPreview: { local: 3, remote: 5, drives: 1, revision: "a".repeat(64) } };
  run.mockImplementation(async action => {
    switch (action.op) {
      case "challenge": case "send": return api.account;
      case "switch": return update(preparing);
      case "verify": return update(verified);
      case "preview": return update(preview);
      case "resolve-merge": return update(active);
      default: return null;
    }
  });
  const click = (label: string) => fireControl(findControl(draw(), p => p.children === label || p.name === label), "onClick");
  const verify = () => fireControl(findControl(draw(), p => !!p.onVerify), "onVerify", "123456");
  await click("发送邮箱验证码");
  await verify();
  expect(findControl(draw(), p => !!p.title).title).toBe("正在加密上传片库");
  update(interrupted);
  if (reopen) {
    await click("稍后再说");
    expect(api.close).toHaveBeenCalledOnce();
    api.screen = null;
    const lock = draw(CinemaLock);
    await fireControl(findControl(lock, p => p.children === (cause === "local_changed" ? "重新确认并继续" : "重新确认并上传")), "onClick");
  } else await click("继续完成上传");
  expect(findControl(draw(), p => !!p.title).title).toBe("用邮箱继续");
  await fireControl(findControl(draw(), p => p.id === "cinema-email"), "onChange", { currentTarget: { value: "owner@example.invalid" } });
  await fireControl(findControl(draw(), p => !!p.onSubmit), "onSubmit", { preventDefault() {} });
  await verify();
  const checkbox = findControl(draw(), p => p.type === "checkbox");
  expect(checkbox.checked).toBe(false);
  await fireControl(checkbox, "onChange", { currentTarget: { checked: true } });
  await click("预览变更范围");
  await click(choice === "merge" ? "合并片库" : "仅使用云端片库");
  expect(run.mock.calls.map(([a]) => a.op)).toEqual(["challenge", "switch", "send", "verify", "preview", "resolve-merge"]);
  expect(run.mock.calls.at(-1)?.[0]).toEqual({ op: "resolve-merge", choice, revision: preview.hostPreview.revision,
    driveModes: choice === "merge" ? { "drive-4": "local_override" } : {} });
  expect(api.account.phase).toBe("mounted");
});

it("retries silent dialog account refreshes after failure/superseded null up to the retry bound", () => {
  const cached: AccountView = { ...active, detailsRevision: "rev-1" };
  const next = deviceSummary({ ...active, detailsRevision: "rev-2" });
  const state = { inFlight: null as string | null, settled: null as string | null, attempts: new Map<string, number>() };
  const first = nextSilentRefreshAttempt(true, next, cached, state);
  expect(first).toEqual({ token: `${next.scope}:rev-2`, attempt: 1 });
  state.inFlight = first!.token;
  state.attempts.set(first!.token, 1);
  // In-flight suppresses duplicate requests.
  expect(nextSilentRefreshAttempt(true, next, cached, state)).toBeNull();
  // Failed/superseded read clears inFlight without settling, allowing bounded retry.
  state.inFlight = null;
  const second = nextSilentRefreshAttempt(true, next, cached, state);
  expect(second).toEqual({ token: `${next.scope}:rev-2`, attempt: 2 });
  state.attempts.set(second!.token, MAX_SILENT_REFRESH_RETRIES);
  expect(nextSilentRefreshAttempt(true, next, cached, state)).toBeNull();
  // A newer revision starts fresh.
  const newer = deviceSummary({ ...active, detailsRevision: "rev-3" });
  expect(nextSilentRefreshAttempt(true, newer, cached, state)).toEqual({ token: `${next.scope}:rev-3`, attempt: 1 });
});

it("preserves explicit replace intent for full-capacity dead-host replacement and anchors TV expiry to request start", () => {
  expect(resolveHostImportPlan("replace", false, 2, 5)).toBe("replace");
  expect(resolveHostImportPlan("handoff", false, 5, 5)).toBe("replace");
  expect(resolveHostImportPlan("takeover", false, 2, 5)).toBe("takeover");
  expect(resolveHostImportPlan("takeover", true, 5, 5)).toBe("takeover");

  const started = 200;
  expect(tvPreviewExpiryMs({ serverTime: now + 5_000, expiresAt: now + 9_000 }, started)).toBe(started + 4_000);
  expect(tvPreviewExpiryMs({ serverTime: now + 9_001, expiresAt: now + 9_000 }, started)).toBe(started);
});

it.each([1_999, 2_000, 2_100])("R1 F5 charges %ims of TV response latency despite a skewed browser clock", async delay => {
  const { run, draw } = dialogSession(active, "tv");
  let elapsed = 90, wall = now + 24 * 3600000;
  vi.spyOn(performance, "now").mockImplementation(() => elapsed);
  vi.spyOn(Date, "now").mockImplementation(() => wall);
  run.mockImplementation(async () => {
    elapsed += delay;
    wall -= 48 * 3600000;
    return { ...active, tvPreview: { pairId: "p".repeat(43), deviceName: "客厅", checkDigits: "0042",
      serverTime: now, expiresAt: now + 2000, existingSlot: null, maxDevices: 5, reviewTag: "b".repeat(64), devices: [] } };
  });
  const step = () => draw(() => TvPairingDialog({ verify: vi.fn() }));
  await fireControl(findControl(step(), p => p.id === "tv-code"), "onChange", { currentTarget: { value: "BCDFGHJK" } });
  await fireControl(findControl(step(), p => p.id === "tv-lookup"), "onSubmit", { preventDefault() {} });
  if (delay < 2000) {
    const review = findControl(step(), p => typeof p.decide === "function");
    elapsed += 1;
    await fireControl(review, "decide", "approve");
  }
  expect(run.mock.calls.map(([a]) => a.op)).toEqual(["tv-preview"]);
  expect(findControl(step(), p => !!p.title).title).toBe("未确认或已失效");
});

it("lets a pure device desktop viewer reach email verification from its own roster row while keeping the initial screen minimal", () => {
  const viewer: AccountView = {
    ...guest, role: "viewer", surface: "desktop", mayRequestOwnDeletion: false, mayBill: false, needsEmail: false,
    access: { view: "cinema", role: "viewer", epoch: 2, until: now + 60_000 },
  };
  const initialHtml = render(viewer);
  expect(initialHtml).toMatch(/数据与隐私.*退出这座影院/);
  expect(initialHtml).not.toMatch(/邮箱|设为影院主机|管理影院|验证持有人邮箱/);

  const open = vi.fn();
  const clearMessage = vi.fn();
  const slots: unknown[] = [];
  let cursor = 0;
  const stateSpy = vi.spyOn(React, "useState").mockImplementation((init?: unknown) => {
    const idx = cursor++;
    if (!(idx in slots)) slots[idx] = init;
    return [slots[idx], (next: unknown) => { slots[idx] = next; }];
  });
  const hook = vi.spyOn(syncClient, "useCinemaAccount").mockReturnValue({
    account: viewer, summary: deviceSummary(viewer), screen: null, busy: "", error: "", notice: "",
    run: vi.fn(), close: vi.fn(), back: vi.fn(), open, observe: vi.fn(), trigger: vi.fn(), refreshPresence: vi.fn(), refresh: vi.fn(), clearMessage,
  });
  try {
    const selfSlot = viewer.devices!.find(d => d.self)!.slot;
    slots[0] = { slot: selfSlot };
    const sheetMarkup = renderToStaticMarkup(createElement(SyncRoster, { status: viewer }));
    expect(sheetMarkup).toContain("设备管理");
    expect(sheetMarkup).toContain("验证持有人邮箱以设为影院主机");
  } finally {
    hook.mockRestore();
    stateSpy.mockRestore();
  }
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
  expect(html).toContain("管理影院");
  expect(renderScreen(expiredNeedsEmail, "account")).toContain("验证邮箱");
  expect(html).not.toContain("影院同步照常运行");
});

it("preserves explicit replace intent for an unjoined desktop with local data even when accountState is not needs_host", async () => {
  const unjoined: AccountView = {
    ...solo,
    hasCinema: true,
    hasLocalLibrary: true,
    accountState: "active",
    passEnd: now + 86_400_000,
    mayRequestOwnDeletion: true,
    mayBill: true,
    drives: [drives[0]!],
  };
  expect(resolveUnjoinedHostAction(unjoined, false)).toBe("join-viewer");
  expect(resolveUnjoinedHostAction(unjoined, true)).toBe("preview");

  const { draw, run } = dialogSession(unjoined, "replace");
  const initialReplace = findControl(draw(), p => p.children === "先预览合并范围");
  expect(initialReplace).toBeTruthy();
  await fireControl(initialReplace, "onClick");

  const consentPage = draw();
  expect(findControl(consentPage, p => p.title === "确认同步范围")).toBeTruthy();
  expect(() => findControl(consentPage, p => p.title === "加入这座影院")).toThrow();
  const checkbox = findControl(consentPage, p => p.type === "checkbox");
  await fireControl(checkbox, "onChange", { currentTarget: { checked: true } });

  run.mockResolvedValueOnce({
    ...unjoined,
    hostPreview: { local: 2, remote: 3, drives: 1, revision: "r".repeat(64) },
  });
  const submit = findControl(draw(), p => p.children === "预览合并范围");
  await fireControl(submit, "onClick");
  expect(run).toHaveBeenCalledWith({
    op: "preview",
    driveModes: { [drives[0]!.storageId]: drives[0]!.mode },
    replaceHost: true,
  }, { expectedScope: unjoined.scope });
});

it("invalidates dialog silent refresh settled state when the account changes across non-monotonic detailsRevision hashes", () => {
  const baseSummary = deviceSummary({ ...active, revision: 12, detailsRevision: "rev-A" });
  const acctA: AccountView = { ...active, revision: 10, detailsRevision: "rev-A" };
  const acctB: AccountView = { ...active, revision: 11, detailsRevision: "rev-B" };
  const state = {
    inFlight: null as string | null,
    settled: `${active.scope}:rev-A`,
    settledAccountKey: dialogAccountKey(acctA),
    attempts: new Map<string, number>(),
  };
  // Same account stays settled.
  expect(nextSilentRefreshAttempt(true, baseSummary, acctA, state)).toBeNull();
  // Foreground read installs B while summary detailsRevision oscillates back to A.
  expect(nextSilentRefreshAttempt(true, baseSummary, acctB, state)).toEqual({
    token: `${active.scope}:rev-A`,
    attempt: 1,
  });
});

it("checks live summary freshness for prejoin roster and disables handoff when mounted detailsRevision disagrees", () => {
  const prejoin: AccountView = {
    ...solo,
    hasCinema: true,
    online: true,
    observedAt: now,
    serverNow: now,
    mayRequestOwnDeletion: true,
    devices: [
      { slot: "h".repeat(43), kind: "nas", self: false, role: "host", lastSeenAt: now },
    ],
  };
  const offlineSummary = deviceSummary({ ...prejoin, revision: 2, online: false, observedAt: now, serverNow: now });
  const hook1 = vi.spyOn(syncClient, "useCinemaAccount").mockReturnValue({
    account: prejoin, summary: offlineSummary, screen: null, busy: "", error: "", notice: "",
    run: vi.fn(), close: vi.fn(), back: vi.fn(), open: vi.fn(), observe: vi.fn(), trigger: vi.fn(), refreshPresence: vi.fn(), refresh: vi.fn(), clearMessage: vi.fn(),
  });
  try {
    const html = renderToStaticMarkup(createElement(SyncRoster, { status: prejoin }));
    expect(html).toContain('data-state="unknown"');
  } finally {
    hook1.mockRestore();
  }

  const mountedStatus: AccountView = {
    ...active,
    revision: 1,
    detailsRevision: "old",
    devices: active.devices!.map((d, i) => i === 2
      ? { ...d, kind: "desktop", role: "viewer", self: false, ownerVerified: true, lastSeenAt: now }
      : d),
  };
  const newerSummary = deviceSummary({
    ...mountedStatus,
    revision: 2,
    detailsRevision: "new",
    devices: mountedStatus.devices!.map((d, i) => i === 2 ? { ...d, lastSeenAt: now - 700_000 } : d),
  });
  const slots: unknown[] = [];
  let cursor = 0;
  const stateSpy = vi.spyOn(React, "useState").mockImplementation((init?: unknown) => {
    const idx = cursor++;
    if (!(idx in slots)) slots[idx] = init;
    return [slots[idx], (next: unknown) => { slots[idx] = next; }];
  });
  const hook2 = vi.spyOn(syncClient, "useCinemaAccount").mockReturnValue({
    account: mountedStatus, summary: newerSummary, screen: null, busy: "", error: "", notice: "",
    run: vi.fn(), close: vi.fn(), back: vi.fn(), open: vi.fn(), observe: vi.fn(), trigger: vi.fn(), refreshPresence: vi.fn(), refresh: vi.fn(), clearMessage: vi.fn(),
  });
  try {
    slots[0] = { slot: mountedStatus.devices![2]!.slot };
    const html = renderToStaticMarkup(createElement(SyncRoster, { status: mountedStatus }));
    expect(html).toContain('data-state="offline"');
    expect(html).not.toContain("设为主机");
  } finally {
    hook2.mockRestore();
    stateSpy.mockRestore();
  }
});

it("aborts stalled preparing poll requests on timeout and cleanup", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false }));
  const signals: AbortSignal[] = [];
  const fetchMock = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    if (init?.signal) signals.push(init.signal);
    return new Promise<Response>(() => {});
  });
  vi.stubGlobal("fetch", fetchMock);
  const effects: (() => void | (() => void))[] = [];
  const cleanups: (() => void)[] = [];
  vi.spyOn(React, "useEffect").mockImplementation(fn => { effects.push(fn); });
  const Probe = () => { usePreparingPoll(true); return null; };
  renderToStaticMarkup(createElement(CinemaAccountProvider, {
    initial: deviceSummary({ ...active, phase: "preparing", preparingActive: true }),
    children: createElement(Probe),
  }));
  for (const fn of effects) {
    const cleanup = fn();
    if (typeof cleanup === "function") cleanups.push(cleanup);
  }
  await vi.advanceTimersByTimeAsync(3_000);
  expect(signals).toHaveLength(1);
  expect(signals[0]!.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(PREPARING_POLL_TIMEOUT_MS);
  expect(signals[0]!.aborted).toBe(true);
  for (const cleanup of cleanups) cleanup();
});

it("consumes DriveSharing draft before awaiting so double failure never reopens confirmation while keeping error", async () => {
  const drive = { storageId: "drive-lo", provider: "quark", label: "夸克", mode: "local_override" as const };
  const acct: AccountView = { ...active, drives: [drive] };
  const slots: unknown[] = [];
  let cursor = 0;
  const run = vi.fn()
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce(null);
  const clearMessage = vi.fn();
  const stateSpy = vi.spyOn(React, "useState").mockImplementation((init?: unknown) => {
    const idx = cursor++;
    if (!(idx in slots)) slots[idx] = typeof init === "function" ? init() : init;
    return [slots[idx], (next: unknown) => { slots[idx] = typeof next === "function" ? next(slots[idx]) : next; }];
  });
  const hook = vi.spyOn(syncClient, "useCinemaAccount").mockReturnValue({
    account: acct, summary: deviceSummary(acct), screen: "sharing", busy: "", error: "share_pending", notice: "",
    run, close: vi.fn(), back: vi.fn(), open: vi.fn(), observe: vi.fn(), trigger: vi.fn(), refreshPresence: vi.fn(), refresh: vi.fn(), clearMessage,
  });
  const draw = () => { cursor = 0; return DriveSharing({ account: acct }); };
  try {
    const choices = findControl(draw(), p => typeof p.choose === "function");
    (choices.choose as (id: string, mode: "synced" | "local_override") => void)("drive-lo", "synced");
    const confirmBox = findControl(draw(), p => typeof p.confirm === "function");
    expect(confirmBox).toBeTruthy();
    await fireControl(confirmBox, "confirm");
    expect(slots[0]).toBeUndefined();
    expect(clearMessage).toHaveBeenCalledTimes(1); // Only when opening the draft, NOT wiping the failure error.
    expect(run).toHaveBeenNthCalledWith(1, { op: "drive", storageId: "drive-lo", mode: "synced" });
    expect(run).toHaveBeenNthCalledWith(2, { op: "read" }, { silent: true });
  } finally {
    hook.mockRestore();
    stateSpy.mockRestore();
  }
});

it("displays preparingError on CinemaLock for non-consent failures and shares preparingActionLabel", () => {
  const lockedPreparing: AccountView = {
    ...active,
    phase: "preparing",
    role: "host",
    preparingActive: false,
    preparingError: "mailbox_full",
    access: { view: "locked", cause: "needs-host" },
  };
  const html = render(lockedPreparing, createElement(CinemaLock));
  expect(html).toContain(syncError("mailbox_full"));
  expect(html).toContain(preparingActionLabel(false, false));
  expect(preparingActionLabel(true, true)).toBe("重新确认并继续");
  expect(preparingActionLabel(false, true)).toBe("重新确认并上传");
  expect(preparingActionLabel(false, false)).toBe("继续完成同步");
});

it("clears stale error on QuickLoginCode retry and cancels cross-tab retry DELETE on BroadcastChannel supersede", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", new EventTarget());
  const scope = "cross-tab-qr";
  const methods: string[] = [];
  const bcA = new BroadcastChannel("mediary-quick-login");
  const bcB = new BroadcastChannel("mediary-quick-login");
  let tabADeleteCalls = 0;
  let resolveTabADelete!: (res: Response) => void;
  const fetchMock = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    const method = init?.method ?? "GET";
    methods.push(method);
    if (method === "POST") {
      return Response.json({ ok: true, status: { ...active, scope, qr: { image: "data:image/png;base64,a", expiresAt: now + 120_000 } } });
    }
    tabADeleteCalls++;
    if (tabADeleteCalls === 1) {
      return new Promise<Response>(done => { resolveTabADelete = done; });
    }
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal("fetch", fetchMock);
  const clearMessage = vi.fn();
  const stateSlots: unknown[] = [];
  let cursor = 0;
  const stateSpy = vi.spyOn(React, "useState").mockImplementation((init?: unknown) => {
    const idx = cursor++;
    if (!(idx in stateSlots)) stateSlots[idx] = typeof init === "function" ? init() : init;
    return [stateSlots[idx], (next: unknown) => { stateSlots[idx] = typeof next === "function" ? next(stateSlots[idx]) : next; }];
  });
  let effectCleanup: (() => void) | undefined;
  const effectSpy = vi.spyOn(React, "useEffect").mockImplementation(fn => {
    effectCleanup = fn() as (() => void) | undefined;
  });
  const hook = vi.spyOn(syncClient, "useCinemaAccount").mockReturnValue({
    account: { ...active, scope }, summary: deviceSummary({ ...active, scope }),
    screen: "quick", busy: "", error: "旧发码错误", notice: "",
    run: async (action, opts) => {
      const reply = await submitSyncRequest(action, scope, opts);
      return reply.ok ? reply.status : null;
    },
    close: vi.fn(), back: vi.fn(), open: vi.fn(), observe: vi.fn(), trigger: vi.fn(), refreshPresence: vi.fn(), refresh: vi.fn(), clearMessage,
  });
  try {
    cursor = 0;
    QuickLoginCode();
    await vi.advanceTimersByTimeAsync(0);
    expect(methods).toEqual(["POST"]);
    // Simulate closing tab A: first DELETE hangs/fails, then tab B broadcasts supersede before retry.
    effectCleanup?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(tabADeleteCalls).toBe(1);
    bcB.postMessage({ type: "supersede", scope, issueId: "tab-b-issue" });
    resolveTabADelete(Response.json({ ok: false }, { status: 503 }));
    await vi.advanceTimersByTimeAsync(1_000);
    // Tab A must NOT issue retry DELETE #2 that would revoke tab B's new QR.
    expect(tabADeleteCalls).toBe(1);

    // Retry button must clear stale error so a revoke failure stays visible.
    stateSlots[2] = true; // failed = true
    stateSlots[3] = true; // revokeFailed = true
    cursor = 0;
    const retryTree = QuickLoginCode();
    const html = renderToStaticMarkup(createElement(Dialog, { open: true }, retryTree));
    expect(html).toContain("未能确认旧二维码已撤销");
    const retryBtn = findControl(retryTree, p => p.children === "重新获取二维码");
    await fireControl(retryBtn, "onClick");
    expect(clearMessage).toHaveBeenCalledOnce();
  } finally {
    bcA.close();
    bcB.close();
    hook.mockRestore();
    stateSpy.mockRestore();
    effectSpy.mockRestore();
  }
});

it("B2/B4 exposes replace-host recovery from preparing roster/waiting/consent even when the stalled host looks online", async () => {
  const stalledHostAccount: AccountView = {
    ...solo,
    hasCinema: true,
    online: true,
    observedAt: now,
    serverNow: now,
    passEnd: now + 86_400_000,
    mayRequestOwnDeletion: true,
    mayBill: true,
    accountState: "preparing",
    devices: [{ slot: "b".repeat(43), kind: "desktop", self: false, role: "host", lastSeenAt: now }],
  };
  const rosterHtml = renderScreen(stalledHostAccount, "roster");
  expect(rosterHtml).toContain("替换失联的主机");

  const { draw: drawWaiting, run: runWaiting, update: updateWaiting } = dialogSession(stalledHostAccount, "email");
  runWaiting.mockImplementation(async action => {
    if (action.op === "send") return stalledHostAccount;
    if (action.op === "verify") return updateWaiting(stalledHostAccount);
    return null;
  });
  await fireControl(findControl(drawWaiting(), p => p.id === "cinema-email"), "onChange", { currentTarget: { value: "owner@example.invalid" } });
  await fireControl(findControl(drawWaiting(), p => !!p.onSubmit), "onSubmit", { preventDefault() {} });
  await fireControl(findControl(drawWaiting(), p => !!p.onVerify), "onVerify", "123456");
  expect(findControl(drawWaiting(), p => p.children === "查看设备")).toBeTruthy();

  const wipingAccount: AccountView = { ...stalledHostAccount, accountState: "wiping" };
  const { draw: drawWiping, run: runWiping, update: updateWiping } = dialogSession(wipingAccount, "email");
  runWiping.mockImplementation(async action => {
    if (action.op === "send") return wipingAccount;
    if (action.op === "verify") return updateWiping(wipingAccount);
    return null;
  });
  await fireControl(findControl(drawWiping(), p => p.id === "cinema-email"), "onChange", { currentTarget: { value: "owner@example.invalid" } });
  await fireControl(findControl(drawWiping(), p => !!p.onSubmit), "onSubmit", { preventDefault() {} });
  await fireControl(findControl(drawWiping(), p => !!p.onVerify), "onVerify", "123456");
  expect(() => findControl(drawWiping(), p => p.children === "查看设备")).toThrow();

  const { draw: drawReplace } = dialogSession({ ...stalledHostAccount, drives: [drives[0]!] }, "replace");
  await fireControl(findControl(drawReplace(), p => p.children === "先预览合并范围"), "onClick");
  expect(findControl(drawReplace(), p => p.title === "确认同步范围")).toBeTruthy();
  expect(() => findControl(drawReplace(), p => p.title === "正在更新影院状态")).toThrow();
});

it("cancels an unconfirmed preview partition when dismissing setup-tv from its initial consent stage", async () => {
  const previewAccount: AccountView = {
    ...solo,
    phase: "preview",
    hasCinema: true,
    online: true,
    observedAt: now,
    serverNow: now,
    passEnd: now + 86_400_000,
    mayRequestOwnDeletion: true,
    mayBill: true,
    drives: [drives[0]!],
  };
  const { draw, run, api } = dialogSession(previewAccount, "setup-tv");
  run.mockResolvedValue(solo);
  const sheet = draw(() => SyncDialogs()) as React.ReactElement<Record<string, unknown>>;
  await fireControl(sheet.props, "dismiss");
  expect(run).toHaveBeenCalledWith({ op: "cancel" });
  expect(api.back).toHaveBeenCalledOnce();
});
