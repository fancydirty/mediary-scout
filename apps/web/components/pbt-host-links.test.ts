import { createElement as h, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { CinemaDevices } from "./cinema-devices";
import { CinemaAccountProvider } from "./settings/sync-client";
import { SyncRoster } from "./settings/sync-roster";
import { deviceSummary } from "../lib/sync/device-summary";
import type { AccountView } from "../lib/sync/v2-actions";
import { HostEndpointButtons } from "./host-links";
import { hostPreference, loadHostLinks, rememberHostPreference } from "../lib/sync/host-links-client";

vi.mock("../lib/use-router", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("./ui/popover", () => ({
  Popover: ({ children }: { children: ReactNode }) => children,
  PopoverTrigger: ({ children }: { children: ReactNode }) => children,
  PopoverContent: ({ children }: { children: ReactNode }) => children,
  returnTopbarFocus: vi.fn(),
}));
afterEach(() => { vi.unstubAllGlobals(); });

const now = Date.now();
const host = { slot: "a".repeat(43), kind: "nas", displayName: "家庭 NAS", role: "host" as const, lastSeenAt: now };
const peer = { slot: "b".repeat(43), kind: "desktop", displayName: "书房电脑", role: "viewer" as const, lastSeenAt: now };
const scope = "ab".repeat(16);
const endpoints = [{ kind: "lan" as const, origin: "http://192.168.1.1:3300" }];

it.each(["host", "viewer"] as const)("exposes one isolated host action from either surface as %s, without leaking addresses into the shell", role => {
  const status: AccountView = { scope, revision: 1, surface: role === "host" ? "nas" : "desktop", role, enabled: true,
    phase: "mounted", online: true, localLabel: "本机", lastSuccessAt: now, observedAt: now, serverNow: now, epoch: 2, passEnd: now + 60000,
    mayBill: false, mayRequestOwnDeletion: true, mayDispatch: false, mayRunCinemaJobs: false, drives: [],
    access: { view: "cinema", role, epoch: 2, until: now + 60000 },
    devices: [{ ...host, self: role === "host" }, { ...peer, self: role !== "host" }] };
  const summary = deviceSummary({ ...status, ...{ endpoints } });
  expect(JSON.stringify(summary)).not.toContain(endpoints[0]!.origin);
  for (const child of [h(CinemaDevices, { visible: true, toggle: vi.fn() }), h(SyncRoster, { status })]) {
    const html = renderToStaticMarkup(h(CinemaAccountProvider, { initial: summary, children: child }));
    const rows = [...html.matchAll(/<li\b[^>]*>(.*?)<\/li>/gs)].map(m => m[1]!);
    expect(rows).toHaveLength(2);
    expect(rows.filter(row => row.includes("m2-host-links"))).toHaveLength(1);
    const row = rows.find(r => r.includes("家庭 NAS"))!;
    expect(row).toContain("m2-host-links");
    expect(row).not.toMatch(/<button\b(?:(?!<\/button>)[\s\S])*<button\b/);
    expect(row).not.toContain(endpoints[0]!.origin);
  }
});

it("renders two separate native keyboard triggers, per-entry actions and no inert controls for an empty host", () => {
  const render = (list = endpoints) => renderToStaticMarkup(h(HostEndpointButtons, {
    endpoints: list, preferred: "lan", select: vi.fn(), feedback: "", refresh: vi.fn(),
  }));
  const html = render();
  expect(html).not.toMatch(/<button\b(?:(?!<\/button>)[\s\S])*<button\b/);
  expect(html).not.toContain('tabindex="-1"');
  expect(html.match(/<button\b/g)).toHaveLength(4);
  expect(html).toContain("复制链接");
  expect(html).toContain("查看主机访问入口");
  expect(html).toContain("在浏览器打开");
  expect(html).toContain(endpoints[0]!.origin);
  expect(render([])).toContain("主机尚未开启远程访问");
  expect(render([])).not.toContain("<button");
  const emptyFeedback = renderToStaticMarkup(h(HostEndpointButtons, {
    endpoints: [], preferred: "lan", select: vi.fn(), feedback: "入口已变更，请重新选择", refresh: vi.fn(),
  }));
  expect(emptyFeedback).toContain("主机尚未开启远程访问");
  expect(emptyFeedback).toContain('role="status"');
  expect(emptyFeedback).toContain("入口已变更，请重新选择");
  expect(emptyFeedback).not.toContain("<button");
});

it("falls back to in-memory preference per scope when localStorage throws", () => {
  vi.stubGlobal("localStorage", {
    getItem: () => { throw new Error("blocked"); },
    setItem: () => { throw new Error("blocked"); },
    removeItem: () => { throw new Error("blocked"); },
  });
  rememberHostPreference(scope, "tailscale");
  expect(hostPreference(scope)).toBe("tailscale");
  expect(hostPreference("other")).toBeUndefined();
  expect(hostPreference(scope)).toBeUndefined();
  rememberHostPreference(scope, "proxy");
  expect(hostPreference(null)).toBeUndefined();
  expect(hostPreference(scope)).toBeUndefined();
});

it("persists a type only in this browser, clears old scope and rejects malformed or late responses", async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) });
  rememberHostPreference(scope, "lan");
  expect(hostPreference(scope)).toBe("lan");
  expect([...storage.values()].join("")).not.toContain("http");
  expect(hostPreference("next")).toBeUndefined();
  expect(storage.size).toBe(0);
  rememberHostPreference(scope, "proxy");
  hostPreference(null);
  expect(storage.size).toBe(0);
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ endpoints }))
    .mockResolvedValueOnce(Response.json({ endpoints: [{ ...endpoints[0], origin: "https://evil.example.org/login" }] }))
    .mockResolvedValueOnce(new Response(null, { status: 409 }));
  vi.stubGlobal("fetch", fetch);
  const controller = new AbortController();
  expect((await loadHostLinks(scope, controller.signal))?.endpoints).toEqual(endpoints);
  expect(fetch).toHaveBeenCalledWith("/api/sync/host-endpoints", expect.objectContaining({ headers: { "X-Mediary-View": scope }, cache: "no-store" }));
  expect((await loadHostLinks(scope, controller.signal))?.endpoints).toEqual([]);
  expect(await loadHostLinks(scope, controller.signal)).toBeNull();
});
