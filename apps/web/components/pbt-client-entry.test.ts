import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { deviceSummary } from "../lib/sync/device-summary";
import type { AccountView } from "../lib/sync/v2-actions";
import { CinemaDevices } from "./cinema-devices";
import { SyncPanel } from "./settings/sync-panel";
import { SyncDialogs } from "./settings/sync-dialogs";
import * as client from "./settings/sync-client";

vi.mock("../lib/use-router", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@radix-ui/react-dialog", async load => ({
  ...await load<typeof import("@radix-ui/react-dialog")>(), Portal: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("./ui/popover", async load => {
  const inline = ({ children }: { children: ReactNode }) => children;
  return { ...await load<typeof import("./ui/popover")>(), Popover: inline, PopoverTrigger: inline, PopoverContent: inline };
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const now = 1_800_000_000_000;
function enter(role: "standalone" | "host" | "viewer", screen: client.SyncScreen | null = null) {
  const solo = role === "standalone", host = role === "host";
  const account: AccountView = { enabled: !solo, role, phase: solo ? "standalone" : "mounted", surface: "desktop",
    localLabel: "书房电脑", scope: "local", revision: 3, serverNow: now, online: !solo, observedAt: now, lastSuccessAt: now,
    access: solo ? { view: "solo", scope: "local", cloud: false } : { view: "cinema", role, epoch: 1, until: now + 60000 },
    mayBill: host, mayRequestOwnDeletion: host, mayRunCinemaJobs: host, mayDispatch: !solo, epoch: 1,
    drives: [], passEnd: solo ? null : now + 30 * 86400000,
    devices: solo ? [] : [{ kind: "desktop", slot: "1", self: true, role, lastSeenAt: now }] };
  vi.spyOn(client, "useCinemaAccount").mockReturnValue({
    account, summary: deviceSummary(account), screen, busy: "", notice: "", error: "", clearMessage: vi.fn(),
    run: vi.fn(), refresh: vi.fn(), refreshPresence: vi.fn(), trigger: vi.fn(), observe: vi.fn(),
    open: vi.fn(), close: vi.fn(), back: vi.fn(),
  });
  return account;
}

it.each(["standalone", "host", "viewer"] as const)("P5.6 downloads remain available without new account permissions on %s", role => {
  const account = enter(role);
  const devices = renderToStaticMarkup(createElement(CinemaDevices, { visible: true, toggle: vi.fn() }));
  const panel = renderToStaticMarkup(createElement(client.CinemaAccountProvider, {
    initial: deviceSummary(account), children: createElement(SyncPanel, { initialStatus: account }),
  }));
  for (const html of [devices, panel]) {
    expect(html).toContain("下载客户端");
    if (role === "standalone") expect(html).toContain("macOS · Windows · Android · Android TV");
    if (role === "viewer") expect(html).not.toMatch(/连接客厅电视|快捷登录/);
  }
});

it.each([["quick", "手机还没装巡影？", "Android"], ["tv", "电视还没装巡影？", "Android TV"]] as const)(
  "P5.6 %s keeps the original pairing control and offers the matching app", (screen, text, platform) => {
    enter("host", screen);
    const html = renderToStaticMarkup(createElement(SyncDialogs));
    expect(html).toContain(screen === "quick" ? "收起二维码" : "8 位字母短码");
    expect(html).toContain(text);
    expect(html).toContain(platform);
    expect(html).not.toMatch(/iPhone|iOS|App Store|TestFlight/);
    if (screen === "tv") expect(html).toContain('href="https://updates.mediaryscout.app/tv/Mediary-TV.apk"');
  },
);

it("P5.6 offers just the four approved platforms in the device sheet", () => {
  enter("standalone", "downloads");
  const html = renderToStaticMarkup(createElement(SyncDialogs));
  for (const label of ["下载客户端", "macOS", "Windows", "Android", "Android TV"]) expect(html).toContain(label);
  for (const field of ["desktop/Mediary-Scout-macOS-arm64.dmg", "desktop/Mediary-Scout-Windows-x64.exe",
    "mobile/Mediary-Android-arm64.apk", "tv/Mediary-TV.apk"]) expect(html).toContain(`href="https://updates.mediaryscout.app/${field}"`);
  for (const label of ["下载 DMG", "下载 EXE", "下载 APK"]) expect(html).toContain(label);
  expect(html).not.toMatch(/releases\/latest|查看发布页|<a [^>]*(?:target=|\sdownload\b)/);
  expect(html).not.toMatch(/iPhone|iOS|App Store|TestFlight|<select|\/api\/sync\//);
});

it.each(["standalone", "host", "viewer"] as const)("splits native playback from sync for %s without a playback ticket", async role => {
  enter(role);
  const { PlaybackDownloads } = await import("./client-downloads");
  const html = renderToStaticMarkup(createElement(PlaybackDownloads, { release: vi.fn() }));
  expect(html).toMatch(/就在电脑上看.*桌面客户端内置原生 mpv，4K HDR 与特效字幕直连播放，永久免费.*下载 macOS 版.*下载 Windows 版/);
  expect(html).toMatch(/去手机或客厅电视上看.*同步片库、看到哪一秒和双语字幕.*Android 手机.*Android TV/);
  expect(html).toContain(role === "standalone" ? "免费体验 7 天" : "连接手机或电视");
  expect(html.includes("直接免费试 7 天（不用先付钱）")).toBe(role === "standalone");
  expect(html.match(/href="https:\/\/updates\.mediaryscout\.app\//g)).toHaveLength(4);
  expect(html).not.toMatch(/releases\/latest|查看发布页|target=|\sdownload\b/);
  expect(html).not.toMatch(/iPhone|iOS|TestFlight|ticket=|\/emby\//);
});

it("routes host setup, quick login, full groups and used trials without granting new rights", async () => {
  const { playbackSyncScreen } = await import("./client-downloads");
  const solo = enter("standalone");
  const host = enter("host");
  const claimed = { ...solo, mayBill: true, mayRequestOwnDeletion: true, phase: "account" as const,
    accountState: "needs_host", trialEndsAt: now + 86_400_000, passEnd: now + 86_400_000 };
  expect(playbackSyncScreen(deviceSummary(solo))).toBe("email");
  expect(playbackSyncScreen(deviceSummary(claimed))).toBe("resume-host");
  expect(playbackSyncScreen(deviceSummary({ ...claimed, accountState: "inactive", passEnd: 0 }))).toBe("checkout");
  expect(playbackSyncScreen(deviceSummary(host))).toBe("quick");
  expect(playbackSyncScreen({ ...deviceSummary(host), canIssue: false, used: 5 })).toBe("setup-tv");
  expect(playbackSyncScreen(deviceSummary({ ...host, surface: "mobile" }))).toBeNull();
  expect(playbackSyncScreen(null)).toBeNull();
});

it("shares only a shown/dismissed flag between the library and the player, even if storage is denied", async () => {
  const { claimTrialHint, dismissTrialHint, canOfferTrial } = await import("./trial-hint");
  const key = "mediary.sync.trialHint.v1";
  const stored = new Map<string, string>();
  const localStorage = { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => stored.set(k, v) };
  vi.stubGlobal("window", { localStorage });
  const solo = enter("standalone");
  expect(canOfferTrial(deviceSummary(solo))).toBe(true);
  for (const state of [{ ...solo, surface: "mobile" as const }, { ...solo, needsEmail: true },
    { ...solo, mayRequestOwnDeletion: true }, { ...solo, legacy: true }, enter("host"), enter("viewer")]) {
    expect(canOfferTrial(deviceSummary(state))).toBe(false);
  }
  expect(claimTrialHint()).toBe(true);
  expect([...stored]).toEqual([[key, "shown"]]);
  expect(claimTrialHint()).toBe(false);
  dismissTrialHint();
  expect([...stored]).toEqual([[key, "dismissed"]]);
  expect(claimTrialHint()).toBe(false);
  vi.stubGlobal("window", { get localStorage() { throw new Error("access denied"); } });
  expect(claimTrialHint()).toBe(false);
  expect(dismissTrialHint).not.toThrow();
});

it("waits until a hidden tab becomes visible before claiming the one-shot first-import hint", async () => {
  const { revealTrialHintWhenVisible } = await import("./trial-hint");
  const key = "mediary.sync.trialHint.v1";
  const stored = new Map<string, string>();
  vi.stubGlobal("window", {
    localStorage: { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => stored.set(k, v) },
  });
  const listeners = new Set<EventListenerOrEventListenerObject>();
  const doc = {
    hidden: true,
    addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => { listeners.add(listener); },
    removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => { listeners.delete(listener); },
  };
  let revealed = 0;
  const cancelCanceled = revealTrialHintWhenVisible(() => { revealed += 1; }, doc);
  expect(revealed).toBe(0);
  expect(stored.has(key)).toBe(false);
  cancelCanceled?.();
  expect(listeners.size).toBe(0);

  const cleanup = revealTrialHintWhenVisible(() => { revealed += 1; }, doc);
  expect(revealed).toBe(0);
  expect(listeners.size).toBe(1);
  doc.hidden = false;
  for (const fn of [...listeners]) {
    if (typeof fn === "function") fn(new Event("visibilitychange"));
  }
  expect(revealed).toBe(1);
  expect([...stored]).toEqual([[key, "shown"]]);
  expect(listeners.size).toBe(0);
  cleanup?.();
});
