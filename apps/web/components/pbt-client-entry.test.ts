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
afterEach(() => vi.restoreAllMocks());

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
    if (role === "viewer") expect(html).not.toMatch(/添加电视|快捷登录/);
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

it("P5.6 offers desktop and phone clients for restricted Web playback without a TV or a playback ticket", async () => {
  const { PlaybackDownloads } = await import("./client-downloads");
  const html = renderToStaticMarkup(createElement(PlaybackDownloads));
  for (const label of ["macOS", "Windows", "Android"]) expect(html).toContain(label);
  expect(html.match(/href="https:\/\/updates\.mediaryscout\.app\//g)).toHaveLength(3);
  expect(html).not.toMatch(/releases\/latest|查看发布页|target=|\sdownload\b/);
  expect(html).not.toMatch(/Android TV|iPhone|iOS|TestFlight|ticket=|\/emby\//);
});
