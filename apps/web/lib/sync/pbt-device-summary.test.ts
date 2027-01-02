import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as React from "react";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CinemaAccountProvider, useCinemaAccount } from "../../components/settings/sync-client";
import { QuickLoginCode } from "../../components/settings/quick-login";
import { Dialog } from "../../components/ui/dialog";
import { CinemaDevices } from "../../components/cinema-devices";
import { BrowserLock } from "../../components/browser-lock";
import { SyncPanel } from "../../components/settings/sync-panel";
import { startActivityPoll } from "../activity-poll";
import type { AccountView } from "./v2-actions";
import { buildRoster } from "./roster";
import { staleSyncSuccess } from "../../components/settings/sync-dialogs";
import { deviceLabel, deviceSummary, deviceWarning, isTrialOnly, newerSummary, safeDeviceName, trialStatus, type DeviceSource } from "./device-summary";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("react", async load => ({ ...await load<typeof import("react")>() }));
vi.mock("../use-router", () => ({ useRouter: () => ({ refresh }) }));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); refresh.mockClear(); });

vi.mock("@radix-ui/react-dialog", async load => ({
  ...await load<typeof import("@radix-ui/react-dialog")>(), Portal: ({ children }: { children: ReactNode }) => children,
}));
const now = 1_820_000_000_000;
const week = 7 * 86_400_000;
const seed = 520505;
const roles = ["standalone", "host", "viewer", "standby"] as const;
function sample(overrides: Partial<DeviceSource> = {}): DeviceSource {
  return { enabled: true, surface: "desktop", phase: "mounted", role: "host", scope: "A", revision: 1,
    access: { view: "cinema", role: "host", epoch: 2, until: now + 1000 },
    mayBill: true, mayRequestOwnDeletion: true, online: true, observedAt: now, passEnd: now + week,
    localLabel: "书房电脑", lastSuccessAt: now, serverNow: now, devices: [
      { slot: "slot-b", role: "viewer", kind: "mobile", self: false, lastSeenAt: now },
      { slot: "slot-a", role: "host", kind: "desktop", self: true, lastSeenAt: now },
    ], ...overrides };
}

describe("local cinema device summary", () => {
  const day = 86_400_000;
  it.each([
    [week, null, "免费体验中 · 还剩 7 天"],
    [2 * day + 1, null, "免费体验中 · 还剩 3 天"],
    [2 * day, "soon", "免费体验还剩 2 天 · 购买时长后剩余时间自动顺延"],
    [day, "soon", "免费体验还剩 2 天 · 购买时长后剩余时间自动顺延"],
    [day - 1, "soon", "免费体验将在明天 20:30 结束 · 本机功能不受影响"],
    [20 * 3_600_000, "soon", "免费体验将在今天 20:30 结束 · 本机功能不受影响"],
    [1, "soon", "免费体验将在今天 20:30 结束 · 本机功能不受影响"],
  ] as const)("uses the server clock for the trial warning at %i ms", (remaining, warning, label) => {
    const end = Date.parse("2027-01-09T20:30:00+08:00");
    const at = end - remaining;
    const s = deviceSummary(sample({ trialEndsAt: end, passEnd: end, serverNow: at, observedAt: at,
      access: { view: "cinema", role: "host", epoch: 2, until: end } }));
    expect(isTrialOnly(s)).toBe(true);
    expect(trialStatus(s)).toBe(label);
    expect(deviceWarning(s)).toBe(warning);
    expect(s.canAddTv).toBe(true);
  });

  it("does not promote invalid, mobile, expired or extended trial hints to trial state or grant rights", () => {
    for (const value of [null, -1, 0, now + 0.5, String(now + week), Number.MAX_SAFE_INTEGER + 1, NaN]) {
      const s = deviceSummary(sample({ trialEndsAt: value as number }));
      expect(s).not.toHaveProperty("trialEndsAt");
      expect(deviceWarning(s)).toBe("soon");
    }
    const mobile = deviceSummary(sample({ surface: "mobile", trialEndsAt: now + week }));
    expect(mobile).not.toHaveProperty("trialEndsAt");
    expect(mobile.canAddTv).toBe(false);
    expect(isTrialOnly(deviceSummary(sample({ passEnd: now, trialEndsAt: now })))).toBe(false);
    expect(deviceWarning(deviceSummary(sample({ trialEndsAt: now + day })))).toBe("soon");
    expect(deviceSummary(sample({ trialEndsAt: now + week, online: false })).canAddTv).toBe(false);
  });

  it.each(roles)("limits the amber dot to verified %s state, including the millisecond boundaries", role => {
    const boundary = [-1, 0, 1, week - 1, week, week + 1];
    fc.assert(fc.property(fc.integer({ min: -week, max: 2 * week }), fc.boolean(), fc.boolean(), fc.boolean(),
      (remaining, enabled, expired, online) => {
        const s = deviceSummary(sample({ role, enabled, online, passEnd: now + remaining, hostExpired: role === "host" && expired,
          access: expired ? role === "host" ? { view: "solo", scope: "current-host", cloud: false }
            : { view: "locked", cause: "expired" } : role === "standalone" ? { view: "solo", scope: "local", cloud: false }
              : { view: "cinema", role, epoch: 2, until: now + 1000 } }));
        const eligible = role === "host" && enabled;
        const expected = eligible && expired ? "expired" : eligible && online && remaining > 0 && remaining <= week ? "soon" : null;
        expect(deviceWarning(s)).toBe(expected);
      }), { seed, numRuns: 400, examples: boundary.flatMap(ms => [true, false].map(expired => [ms, true, expired, true] as [number, boolean, boolean, boolean])) });
  });

  it("discards stale responses and never leaks a former account, device or roster through a late request", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 10000 }), fc.string({ minLength: 1 }), fc.boolean(), (revision, other, switched) => {
      const before = deviceSummary(sample({ revision }));
      const current = deviceSummary(sample({ revision: revision + 1, scope: switched ? "B" + other : "A" }));
      expect(newerSummary(current, before, before.scope)).toBe(current);
      const incoming = deviceSummary(sample({ revision: revision + 2 }));
      expect(newerSummary(current, incoming, before.scope)).toBe(switched ? current : incoming);
    }), { seed, numRuns: 400 });
  });

  it("retires an open payment receipt when a later summary invalidates the pass or seat", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: week }), fc.integer({ min: 2, max: 10000 }),
      fc.constantFrom("expired", "evicted", "no-pass", "cutoff"), (remaining, revision, reason) => {
        const before = deviceSummary(sample({ passEnd: now + remaining }));
        const patch: Partial<DeviceSource> = reason === "expired" ? { hostExpired: true, access: { view: "solo", scope: "current-host", cloud: false } }
          : reason === "evicted" ? { access: { view: "locked", cause: "removed" } }
          : { passEnd: reason === "no-pass" ? null : now };
        const next = newerSummary(before, deviceSummary(sample({ revision, ...patch })), before.scope);
        expect(staleSyncSuccess("done", before)).toBe(false);
        expect(staleSyncSuccess("done", next)).toBe(true);
        expect(staleSyncSuccess("waiting", next)).toBe(false);
      }), { seed, numRuns: 100 });
  });

  it("counts occupied seats independent of presence and only exposes the minimum local projection", () => {
    fc.assert(fc.property(fc.integer({ min: 180001, max: 86400000 * 3 }), age => {
      const stale = deviceSummary(sample({ observedAt: now - age }));
      expect(stale.used).toBe(2);
      expect(stale.roster[0]?.self).toBe(true);
      expect(stale.roster.every(r => r.presence === "unknown")).toBe(true);
      expect(deviceWarning(stale)).toBeNull();
      expect(stale.canIssue).toBe(false);
      expect(JSON.stringify(stale)).not.toMatch(/slot-|email|sessionToken|masterKey|receipt|order|credential|ticket|providerUid/);
    }), { seed, numRuns: 400 });
    for (const cause of ["wiping", "deleted", "removed"] as const) {
      const locked = deviceSummary(sample({ access: { view: "locked", cause } }));
      expect(locked.roster).toEqual([]);
      expect(locked.canIssue).toBe(false);
      expect(deviceWarning(locked)).toBeNull();
    }
    expect(deviceSummary(sample({ devices: Array.from({ length: 5 }, (_, i) => ({
      slot: String(i), role: i === 0 ? "host" : "viewer", kind: "desktop", self: i === 0, lastSeenAt: now,
    })) })).canIssue).toBe(false);
  });
});

it("R1.04 binds approved and fallback labels to slots, independent of ordering, replacements and same-kind peers", () => {
  const slots = fc.uniqueArray(fc.stringMatching(/^[A-Za-z0-9_-]{43}$/), { minLength: 5, maxLength: 5 });
  fc.assert(fc.property(slots, fc.integer({ min: 1, max: 48 }), (ids, length) => {
    const name = "屏".repeat(length);
    const devices = ids.map((slot, i) => ({ slot, self: i === 0, role: i ? "viewer" as const : "host" as const,
      kind: i ? "tv" : "desktop", lastSeenAt: now, ...(i < 3 && i > 0 ? { displayName: name } : {}) }));
    const labels = (list: typeof devices) => {
      const state = { ...sample({ devices: list }), epoch: 2, mayRunCinemaJobs: true, mayDispatch: true };
      const { roster } = buildRoster(state);
      const summary = deviceSummary(state);
      expect(summary.roster.map(d => d.label).sort()).toEqual(roster.map(d => d.label).sort());
      for (const slot of ids) expect(JSON.stringify(summary)).not.toContain(slot);
      return new Map(roster.map(d => [d.slot, d.label]));
    };
    const before = labels(devices);
    expect(before.get(ids[1]!)).toContain(name);
    expect(before.get(ids[2]!)).toContain(name);
    expect(before.get(ids[3]!)).not.toBe(before.get(ids[4]!));
    expect(labels([...devices].reverse())).toEqual(before);
    const replacement = { slot: "new-" + ids[1], self: false, role: "viewer" as const, kind: "tv", lastSeenAt: now };
    const after = labels([replacement, ...devices.filter((_, i) => i !== 1).reverse()]);
    expect(after.get(replacement.slot)).not.toContain(name);
    expect(after.get(ids[3]!)).toBe(before.get(ids[3]!));
    expect(after.has(ids[1]!)).toBe(false);
  }), { seed: 520104, numRuns: 60 });
});

it("R1.04 rejects email, bidirectional controls and opaque identifiers before the topbar projection", () => {
  const slot = "a".repeat(43);
  for (const displayName of ["private@example.org", "\u202e隐藏", slot, "x".repeat(49)]) {
    const devices = [{ slot, kind: "tv", role: "viewer" as const, self: false, lastSeenAt: now, displayName }];
    const summary = deviceSummary(sample({ devices, localLabel: "local@example.org" }));
    expect(JSON.stringify(summary)).not.toMatch(/@|\u202e|a{43}|x{49}/);
    expect(summary.roster[0]!.label).toMatch(/^电视/);
  }
});

it("R1.04 rejects links and sensitive query fragments at both the topbar and roster boundary", () => {
  for (const name of [
    "https://example.invalid/video.mkv", "http://example.invalid", "file:///video.mkv", "mediary://example.invalid",
    "电视://x", "WWW.example.invalid", "example.invalid/video", "example.invalid:443/x", "example.invalid?k=v",
    "video?foo=bar", "access_token=value", "SIG=sample", "token = value", "Cookie=sample", "x?sig=1",
    "ｈｔｔｐｓ：／／example.invalid", "example.\u200binvalid/video",
  ]) {
    const devices = [{ slot: "s".repeat(43), kind: "tv", role: "viewer" as const, self: false, lastSeenAt: now, displayName: name }];
    const s = { ...sample({ devices, localLabel: name }), epoch: 1, mayRunCinemaJobs: true, mayDispatch: true };
    expect(safeDeviceName(name)).toBeUndefined();
    const summary = deviceSummary(s);
    expect(summary.localLabel).toBe("这台电脑");
    expect(summary.roster[0]!.label).toMatch(/^电视 · [A-Z0-9]{5}$/);
    expect(buildRoster(s).group.devices[0]!.label).toBe(summary.roster[0]!.label);
  }
  expect(safeDeviceName("客厅 4K · 2.1")).toBe("客厅 4K · 2.1");
});

it("R1.04 resolves collisions with the first and second generated labels, including identical five-character codes", () => {
  const seat = (n: number, displayName?: string) => ({ slot: String(n).padStart(43, "0"), kind: "tv", self: false,
    role: "viewer" as const, lastSeenAt: now, ...(displayName ? { displayName } : {}) });
  const labels = (list: ReturnType<typeof seat>[]) => {
    const state = { ...sample({ devices: list }), epoch: 1, mayRunCinemaJobs: true, mayDispatch: true };
    const names = new Map(buildRoster(state).roster.map(d => [d.slot, d.label]));
    expect(new Set(names.values()).size).toBe(list.length);
    expect(deviceSummary(state).roster.map(d => d.label)).toEqual(list.map(d => names.get(d.slot)));
    return names;
  };
  const twins = [seat(1, "客厅"), seat(2, "客厅")];
  const generated = labels(twins).get(twins[0]!.slot)!;
  const triple = [...twins, seat(3, generated)];
  const second = labels(triple).get(twins[0]!.slot)!;
  expect(second).not.toBe(generated);
  const all = [...triple, seat(4, second), seat(5)];
  const expected = labels(all);
  fc.assert(fc.property(fc.shuffledSubarray(all, { minLength: 5 }), order => {
    expect(labels(order)).toEqual(expected);
  }), { seed: 510410, numRuns: 40 });
  const changed = labels([seat(6), ...all.slice(1)]);
  expect(changed.has(twins[0]!.slot)).toBe(false);
  expect(changed.get(all[4]!.slot)).toBe(expected.get(all[4]!.slot));
  for (const label of [undefined, "📺".repeat(48)]) {
    const pair = [seat(13718, label), seat(28442, label)]; // Both original display codes are PIQC7.
    const names = labels(pair);
    expect(labels([...pair].reverse())).toEqual(names);
    for (const name of names.values()) {
      expect(name.startsWith((label ?? "电视") + " · ")).toBe(true);
      expect(name).toMatch(/ · [0-9A-Z]{5}$/);
    }
  }
});

it("R1.01 never treats stale, paused or expired presence as a live assertion", () => {
  const devices = [0, 180_000, 180_001, 86_400_000, 86_400_001, -60_001].map((age, i) => ({
    slot: "s" + i, role: "viewer" as const, kind: "tv", self: false, lastSeenAt: now - age,
  }));
  const state = sample({ devices });
  expect(deviceSummary(state).roster.map(d => d.presence)).toEqual(["online", "online", "recent", "recent", "offline", "unknown"]);
  for (const patch of [{ observedAt: now - 180_001 }, { upgradeRequired: true }, { online: false }, { passEnd: now },
    { access: { view: "solo" as const, scope: "current-host" as const, cloud: false as const }, hostExpired: true }]) {
    const summary = deviceSummary({ ...state, ...patch });
    expect(summary.roster.every(d => d.presence === "unknown")).toBe(true);
    expect(summary.canIssue || summary.canAddTv).toBe(false);
  }
});

function mountedView(initialStatus: AccountView, child?: ReactNode) {
  if (typeof window === "undefined") vi.stubGlobal("window", new EventTarget());
  const effects: React.EffectCallback[] = [];
  const spy = vi.spyOn(React, "useEffect").mockImplementation(effect => { effects.push(effect); });
  let api!: ReturnType<typeof useCinemaAccount>;
  function Observe() {
    api = useCinemaAccount();
    return child ?? createElement(SyncPanel, { initialStatus });
  }
  try {
    renderToStaticMarkup(createElement(CinemaAccountProvider, {
      initial: deviceSummary(initialStatus), children: createElement(Observe),
    }));
  } finally { spy.mockRestore(); }
  const cleanups = effects.map(effect => effect());
  return { api, dispose: () => cleanups.reverse().forEach(cleanup => cleanup?.()) };
}

const view = (patch: Partial<AccountView> = {}): AccountView => ({
  ...sample(), access: { view: "cinema", role: "host", epoch: 2, until: now + 86_400_000 },
  epoch: 2, mayDispatch: true, mayRunCinemaJobs: true, drives: [], ...patch,
});

it.each(["open", "visible", "focus", "stale", "server-offline", "failed", "offline", "expired"])("P4.5 refreshes device presence without flashing unknown on %s", async reason => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const doc = Object.assign(new EventTarget(), { hidden: reason === "visible" });
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("navigator", { onLine: reason !== "offline" });
  vi.stubGlobal("localStorage", { getItem: () => null });
  const initial = view({ access: { view: "cinema", role: "host", epoch: 2, until: now + (reason === "expired" ? 120_000 : 600_000) } });
  const set = vi.fn();
  vi.spyOn(React, "useState").mockImplementationOnce((value?: unknown) => [value, set]);
  const read = vi.fn(async () => {
    if (reason === "failed") throw new Error("unreachable");
    const at = Date.now();
    return Response.json({ ok: true, status: { ...initial, revision: 2, observedAt: at, serverNow: at,
      devices: initial.devices!.map(d => ({ ...d, lastSeenAt: at })), online: reason !== "server-offline" } });
  });
  vi.stubGlobal("fetch", read);
  function Probe() {
    CinemaDevices({ visible: reason === "open", toggle: vi.fn() });
    return null;
  }
  const { dispose } = mountedView(initial, createElement(Probe));
  try {
    if (reason === "focus") window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(reason === "open" || reason === "focus" ? 10 : 180_100);
    if (reason === "visible") {
      expect(read).not.toHaveBeenCalled();
      expect(set.mock.calls.some(([s]) => !s.fresh)).toBe(false);
      doc.hidden = false;
      doc.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(read).toHaveBeenCalledTimes(["expired", "offline"].includes(reason) ? 0 : 1);
    const latest = set.mock.calls.at(-1)?.[0];
    if (reason === "expired") expect(latest.access.view).toBe("solo");
    else if (reason === "failed" || reason === "offline" || reason === "server-offline") expect(latest.roster[0].presence).toBe("unknown");
    else {
      expect(latest).toMatchObject({ revision: 2, fresh: true });
      expect(set.mock.calls.some(([s]) => !s.fresh)).toBe(false);
    }
  } finally { dispose(); }
});

it("R1.07 ignores silent replies that finish after a user action even with a larger revision, or another scope", async () => {
  vi.stubGlobal("document", new EventTarget());
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", fetch);
  const reply = (status: AccountView) => Response.json({ ok: true, status });
  await fc.assert(fc.asyncProperty(fc.nat({ max: 10_000 }), fc.boolean(), async (revision, changed) => {
    const { api, dispose } = mountedView(view({ revision }));
    try {
      let resolve!: (result: Response) => void;
      fetch.mockReturnValueOnce(new Promise<Response>(done => { resolve = done; }))
        .mockResolvedValueOnce(reply(view({ revision: revision + 1 })));
      const old = api.run({ op: "read" }, { silent: true });
      expect(await api.run({ op: "read" }, { silent: true })).toBeNull();
      expect((await api.run({ op: "sync" }))?.revision).toBe(revision + 1);
      resolve(reply(view({ revision: revision + 2, scope: changed ? "B" : "A" })));
      expect(await old).toBeNull();
      fetch.mockResolvedValueOnce(reply(view({ revision: revision + 3, scope: "other" })));
      expect(await api.run({ op: "read" }, { silent: true })).toBeNull();
      expect(refresh).not.toHaveBeenCalled();
    } finally { dispose(); }
  }), { seed: 520107, numRuns: 12, examples: [[1, false]] });
});

it("R1.07 observes a single visible activity stream, 60s browser checks and no idle sync, channel or whole-page refresh", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const page = Object.assign(new EventTarget(), { hidden: false, documentElement: { dataset: {} } });
  vi.stubGlobal("document", page);
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("BroadcastChannel", undefined);
  vi.stubGlobal("localStorage", { getItem: () => null });
  const initialStatus = view();
  const requests: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    requests.push(url);
    return Response.json(url === "/api/auth/session" ? { key: "test" } :
      { active: [], recentCompleted: [], cinemaDevices: deviceSummary(initialStatus) });
  }));
  const { api, dispose } = mountedView(initialStatus, createElement(BrowserLock, {
    sessionKey: "test", expiresAt: new Date(now + 3_600_000).toISOString(), children: createElement(SyncPanel, { initialStatus }),
  }));
  const stop = startActivityPoll(undefined, snapshot => api.observe(snapshot.cinemaDevices), true);
  const count = (url: string) => requests.filter(item => item === url).length;
  try {
    await vi.advanceTimersByTimeAsync(180_000);
    expect(count("/api/activity")).toBe(11);
    expect(count("/api/auth/session")).toBe(3);
    for (let n = 1; n <= 3; ++n) {
      page.hidden = true;
      page.dispatchEvent(new Event("visibilitychange"));
      const before = requests.length;
      await vi.advanceTimersByTimeAsync(90_000);
      expect(requests).toHaveLength(before);
      page.hidden = false;
      page.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
      expect(count("/api/activity")).toBe(11 + n);
      expect(count("/api/auth/session")).toBe(3 + n);
    }
    expect(new Set(requests)).toEqual(new Set(["/api/activity", "/api/auth/session"]));
    expect(refresh).not.toHaveBeenCalled();
  } finally { stop(); dispose(); }
  const before = requests.length;
  await vi.advanceTimersByTimeAsync(180_000);
  expect(requests).toHaveLength(before);
});

it("R1.06 fences a late operation immediately on loss of the authenticated browser", async () => {
  vi.stubGlobal("document", new EventTarget());
  let resolve!: (value: Response) => void;
  const fetch = vi.fn<typeof globalThis.fetch>().mockReturnValue(new Promise<Response>(done => { resolve = done; }));
  vi.stubGlobal("fetch", fetch);
  const { api, dispose } = mountedView(view());
  try {
    const pending = api.run({ op: "sync" });
    api.observe(null);
    resolve(Response.json({ ok: true, status: view({ revision: 10, email: "former@example.org" }) }));
    expect(await pending).toBeNull();
    expect(await api.run({ op: "read" })).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally { dispose(); }
});

it("R1.07 rejects older observations at the same revision and a stale whole-account read across installations", async () => {
  vi.stubGlobal("document", new EventTarget());
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", fetch);
  const { api, dispose } = mountedView(view());
  try {
    const staleTime = view({ serverNow: now - 1 });
    expect(newerSummary(deviceSummary(view()), deviceSummary(staleTime), "A").serverNow).toBe(now);
    fetch.mockResolvedValueOnce(Response.json({ ok: true, status: view({ scope: "another", revision: 10 }) }));
    expect(await api.run({ op: "read" })).toBeNull();
  } finally { dispose(); }
});

it("R1.07 does not re-read the whole account for a heartbeat-only activity revision", () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("document", new EventTarget());
  const prior = view({ detailsRevision: "stable" });
  const next = { ...prior, revision: prior.revision + 1, serverNow: now + 18_000 };
  const session = mountedView(next, createElement(SyncPanel, { initialStatus: prior }));
  try { expect(fetch).not.toHaveBeenCalled(); } finally { session.dispose(); }
  const changed = mountedView({ ...next, detailsRevision: "another" }, createElement(SyncPanel, { initialStatus: prior }));
  try { expect(fetch).toHaveBeenCalledOnce(); } finally { changed.dispose(); }
});

it("R1.04 rejects invisible-only names and disambiguates collisions against generated labels", () => {
  for (const invisible of ["\u200B", "\u200B \uFEFF", "\u00AD\u2060", "\u034F"]) {
    expect(safeDeviceName(invisible)).toBeUndefined();
    const slot = "b".repeat(43);
    const summary = deviceSummary(sample({
      devices: [{ slot, kind: "tv", role: "viewer", self: false, lastSeenAt: now, displayName: invisible }],
    }));
    expect(summary.roster[0]!.label).toMatch(/^电视 · [0-9A-Z]{5}$/);
  }
  const unnamed = { slot: "c".repeat(43), kind: "tv", role: "viewer" as const, self: false, lastSeenAt: now };
  const generated = deviceLabel(unnamed, undefined, [unnamed]);
  expect(generated).toMatch(/^电视 · [0-9A-Z]{5}$/);
  const colliding = { slot: "d".repeat(43), kind: "desktop", role: "viewer" as const, self: false, lastSeenAt: now, displayName: generated };
  const aLabel = deviceLabel(unnamed, undefined, [unnamed, colliding]);
  const bLabel = deviceLabel(colliding, undefined, [unnamed, colliding]);
  expect(aLabel).toBe(generated);
  expect(bLabel).not.toBe(generated);
  expect(bLabel.startsWith(generated + " · ")).toBe(true);
});

it("R1.07 accepts a genuine cross-scope switch even when the new partition starts at a lower revision", async () => {
  vi.stubGlobal("document", new EventTarget());
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ ok: true, status: view({ scope: "scope-new", revision: 2 }) }));
  vi.stubGlobal("fetch", fetch);
  const { api, dispose } = mountedView(view({ scope: "scope-old", revision: 5000 }));
  try {
    api.observe(deviceSummary(view({ scope: "scope-old", revision: 4999 })));
    await api.run({ op: "read" });
    expect(new Headers(fetch.mock.calls[0]![1]?.headers).get("X-Mediary-View")).toBe("scope-old");
    expect(refresh).not.toHaveBeenCalled();

    api.observe(deviceSummary(view({ scope: "scope-new", revision: 1 })));
    expect(refresh).toHaveBeenCalledOnce();
    await api.run({ op: "read" });
    expect(new Headers(fetch.mock.calls[1]![1]?.headers).get("X-Mediary-View")).toBe("scope-new");
  } finally { dispose(); }
});

it.each([
  ["A", 11, "B", 12], ["A", 13, "B", 12], ["A", 11, "A", 12], ["B", 13, "B", 13],
] as const)("R1.07 fences queued %s/%i during a commit to %s/12, retaining revision %i", async (scope, revision, target, final) => {
  vi.stubGlobal("document", new EventTarget());
  const reply = (scope: string, revision: number) => Response.json({ ok: true, status: view({ scope, revision }) });
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(reply(target, 12))
    .mockResolvedValueOnce(reply(target, final - 1)).mockResolvedValueOnce(reply(target, final))
    .mockResolvedValueOnce(reply("another", 1));
  vi.stubGlobal("fetch", fetch);
  const { api, dispose } = mountedView(view({ revision: 10 }));
  try {
    const pending = api.run({ op: "join-viewer" });
    api.observe(deviceSummary(view({ scope, revision })));
    if (scope === "B") api.observe(deviceSummary(view({ scope: "A", revision: 14 })));
    expect((await pending)?.scope).toBe(target);
    expect(refresh).not.toHaveBeenCalled();
    expect(await api.run({ op: "read" })).toBeNull();
    expect(await api.run({ op: "read" })).toMatchObject({ scope: target, revision: final });
    // A later independent observation is authoritative even if its revision restarts.
    api.observe(deviceSummary(view({ scope: "another", revision: 1 })));
    expect(refresh).toHaveBeenCalledOnce();
    await api.run({ op: "read" });
    expect(fetch.mock.calls.map(([, init]) => new Headers(init?.headers).get("X-Mediary-View")))
      .toEqual(["A", target, target, "another"]);
  } finally { dispose(); }
});

it("R1.07 fences queued old snapshots even when the action installs a new revision sequence", async () => {
  vi.stubGlobal("document", new EventTarget());
  const next = view({ scope: "new", revision: 12 });
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ ok: true, status: next }));
  vi.stubGlobal("fetch", fetch);
  const { api, dispose } = mountedView(view({ scope: "old", revision: 5000 }));
  try {
    const pending = api.run({ op: "join-viewer" });
    api.observe(deviceSummary(view({ scope: "old", revision: 5001 })));
    expect(await pending).toMatchObject({ scope: "new", revision: 12 });
    expect(refresh).not.toHaveBeenCalled();
    await api.run({ op: "read" });
    expect(new Headers(fetch.mock.calls.at(-1)![1]?.headers).get("X-Mediary-View")).toBe("new");
  } finally { dispose(); }
});

it.each(["pagehide", "close"])("R1.03 %s revokes a QR before and after its delayed issue response arrives, ordered before reuse", async how => {
  vi.useFakeTimers();
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", new EventTarget());
  let resolveIssue!: (result: Response) => void;
  let resolveFollowUpRevoke!: (result: Response) => void;
  const methods: string[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
    const method = init?.method ?? "GET";
    methods.push(method);
    if (methods.length === 1) return new Promise<Response>(done => { resolveIssue = done; });
    if (methods.length === 3) return new Promise<Response>(done => { resolveFollowUpRevoke = done; });
    if (methods.length === 4) {
      return Response.json({ ok: true, status: view({ qr: { image: "reopened", expiresAt: now + 120_000 } }) });
    }
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal("fetch", fetch);
  const mounted = mountedView(view(), createElement(Dialog, { open: true }, createElement(QuickLoginCode)));
  await vi.advanceTimersByTimeAsync(0);
  expect(methods).toEqual(["POST"]);
  if (how === "close") mounted.dispose();
  else window.dispatchEvent(new Event("pagehide"));
  expect(methods).toEqual(["POST", "DELETE"]);
  expect(fetch.mock.calls[1]![1]).toMatchObject({ keepalive: true, credentials: "same-origin" });

  // A reopened QR sheet must wait for the prior issue + follow-up DELETE before issuing a new ticket.
  const reopened = mountedView(view(), createElement(Dialog, { open: true }, createElement(QuickLoginCode)));
  await vi.advanceTimersByTimeAsync(0);
  expect(methods).toEqual(["POST", "DELETE"]);

  resolveIssue(Response.json({ ok: true, status: view({ qr: { image: "unused", expiresAt: now + 120_000 } }) }));
  await vi.advanceTimersByTimeAsync(0);
  expect(methods).toEqual(["POST", "DELETE", "DELETE"]);

  resolveFollowUpRevoke(new Response(null, { status: 204 }));
  await vi.advanceTimersByTimeAsync(0);
  expect(methods).toEqual(["POST", "DELETE", "DELETE", "POST"]);
  if (how !== "close") mounted.dispose();
  reopened.dispose();
  expect(methods).toEqual(["POST", "DELETE", "DELETE", "POST", "DELETE"]);
});

it.each(["delayed-delete", "lost-reply", "retry", "pagehide"] as const)(
  "R1.03 serializes QR cleanup on %s through the last confirmed DELETE before reopening", async scenario => {
    vi.useFakeTimers();
    vi.stubGlobal("document", new EventTarget());
    vi.stubGlobal("window", new EventTarget());
    const scope = "quick-" + scenario;
    const issued = () => Response.json({ ok: true, status: view({ scope, qr: { image: "qr", expiresAt: now + 120_000 } }) });
    const revoked = () => new Response(null, { status: 204 });
    let finishIssue!: (r: Response) => void, loseIssue!: () => void, finishEarly!: () => void;
    const methods: string[] = [];
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      methods.push(init!.method!);
      if (methods.length === 1) return new Promise<Response>((resolve, reject) => {
        finishIssue = resolve;
        loseIssue = () => reject(new TypeError("lost response"));
      });
      if (init?.method === "POST") return issued();
      if (methods.length === 2 && scenario === "delayed-delete") {
        return new Promise<Response>(resolve => { finishEarly = () => resolve(revoked()); });
      }
      if (methods.length === 3 && scenario === "retry") return Response.json({ ok: false }, { status: 503 });
      return revoked();
    });
    vi.stubGlobal("fetch", fetch);
    const mount = () => mountedView(view({ scope }), createElement(Dialog, { open: true }, createElement(QuickLoginCode)));
    const first = mount();
    await vi.advanceTimersByTimeAsync(0);
    if (scenario === "pagehide") window.dispatchEvent(new Event("pagehide"));
    else first.dispose();
    expect(methods).toEqual(["POST", "DELETE"]);
    const next = mount();
    try {
      await vi.advanceTimersByTimeAsync(0);
      if (scenario === "lost-reply" || scenario === "pagehide") loseIssue();
      else finishIssue(issued());
      await vi.advanceTimersByTimeAsync(0);
      if (scenario === "delayed-delete") {
        expect(methods).toEqual(["POST", "DELETE"]);
        finishEarly();
      }
      await vi.advanceTimersByTimeAsync(2_000);
      const deletes = scenario === "retry" ? 3 : 2;
      expect(methods).toEqual(["POST", ...Array(deletes).fill("DELETE"), "POST"]);
      for (const [, init] of fetch.mock.calls) {
        expect(new Headers(init?.headers).get("X-Mediary-View")).toBe(scope);
        if (init?.method === "DELETE") expect(init.keepalive).toBe(true);
      }
    } finally {
      if (scenario === "pagehide") first.dispose();
      next.dispose();
      await vi.advanceTimersByTimeAsync(0);
    }
  });

it("R1.03 bounds failed QR cleanup after a settled issue and reports an unconfirmed revocation without secrets", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", new EventTarget());
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const scope = "quick-cleanup-failed";
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => init?.method === "POST"
    ? Response.json({ ok: true, status: view({ scope, qr: { image: "private-pixels", expiresAt: now + 120_000 } }) })
    : Response.json({ ok: false, code: "sync_unavailable" }, { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  const sheet = mountedView(view({ scope }), createElement(Dialog, { open: true }, createElement(QuickLoginCode)));
  await vi.advanceTimersByTimeAsync(0);
  sheet.dispose();
  await vi.advanceTimersByTimeAsync(125_000);
  expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "DELETE", "DELETE", "DELETE"]);
  expect(warn).toHaveBeenCalledOnce();
  expect(JSON.stringify(warn.mock.calls)).not.toMatch(/quick-cleanup-failed|private-pixels/);
});

it("R1 F1 checks normalized names and compact identifiers on every roster", () => {
  for (const name of [
    "demo@example.invalid", "demo＠example.invalid", "A".repeat(43), "A".repeat(20) + "\u00AD" + "A".repeat(23),
    "Ａ".repeat(43), "Token: sample", "Authorization: Basic demo", "file:/video.mkv", "https://example.invalid",
    "A".repeat(20) + " " + "A".repeat(23), "data:text/plain,demo", "mailto:demo", "session = sample",
    "receipt : demo", "bearer = sample", "set-cookie : sample", "refresh_token : demo", "api-key: sample",
    "\n电视", "客厅\u202E电视", "客厅\uD800电视", "\u200B", "\u200B \uFEFF", "\u00AD\u2060",
  ]) {
    expect.soft(safeDeviceName(name), name).toBeUndefined();
    expect.soft(deviceLabel({ slot: "s".repeat(43), kind: "tv", displayName: name })).toMatch(/^电视 · [A-Z0-9]{5}$/);
  }
});

it.each([["客厅 电视", "客厅  电视"], ["客厅", "客厅 \u00AD"], ["TV", "T\u00ADV"]])(
  "R1 F1 disambiguates visually identical %s and %s independent of order", (first, second) => {
    const peers = [first, second].map((displayName, i) => ({ displayName, slot: String(i).repeat(43), kind: "tv" }));
    const labels = peers.map(d => deviceLabel(d, undefined, peers));
    for (const [i, d] of peers.entries()) {
      expect(labels[i]).toMatch(/ · [0-9A-Z]{5}$/);
      expect(deviceLabel(d, undefined, [...peers].reverse())).toBe(labels[i]);
    }
    expect(labels[0]!.slice(-5)).not.toEqual(labels[1]!.slice(-5));
  });

it("R1.04 rejects colon-delimited credential headers and disambiguates default-ignorable lookalike names", () => {
  for (const name of ["Authorization: Bearer sample", "Cookie: session=sample", "Token: abc", "Ａｕｔｈｏｒｉｚａｔｉｏｎ： Bearer sample"]) {
    expect(safeDeviceName(name), name).toBeUndefined();
    const devices = [{ slot: "s".repeat(43), kind: "tv", role: "viewer" as const, self: false, lastSeenAt: now, displayName: name }];
    const s = { ...sample({ devices, localLabel: name }), epoch: 1, mayRunCinemaJobs: true, mayDispatch: true };
    const summary = deviceSummary(s);
    expect(summary.localLabel).toBe("这台电脑");
    expect(summary.roster[0]!.label).toMatch(/^电视 · [A-Z0-9]{5}$/);
    expect(buildRoster(s).group.devices[0]!.label).toBe(summary.roster[0]!.label);
  }
  const devices = [
    { slot: "1".padStart(43, "0"), kind: "desktop", role: "host" as const, self: true, lastSeenAt: now, displayName: "Living Room" },
    { slot: "2".padStart(43, "0"), kind: "desktop", role: "viewer" as const, self: false, lastSeenAt: now, displayName: "Living\u200B Room" },
    { slot: "3".padStart(43, "0"), kind: "tv", role: "viewer" as const, self: false, lastSeenAt: now, displayName: "TV" },
    { slot: "4".padStart(43, "0"), kind: "tv", role: "viewer" as const, self: false, lastSeenAt: now, displayName: "T\u00ADV" },
  ];
  const state = { ...sample({ devices }), epoch: 1, mayRunCinemaJobs: true, mayDispatch: true };
  const summaryLabels = deviceSummary(state).roster.map(r => r.label);
  const rosterLabels = buildRoster(state).roster.map(r => r.label);
  expect(new Set(summaryLabels).size).toBe(4);
  expect(rosterLabels.sort()).toEqual(summaryLabels.sort());
  for (const label of summaryLabels) expect(label).toMatch(/ · [A-Z0-9]{5}$/);
});

it("R1.03 aborts a stalled QR DELETE, blocks concurrent POST, and retries cleanup before reissuing", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("document", new EventTarget());
  vi.stubGlobal("window", new EventTarget());
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const scope = "quick-stalled-delete";
  let deleteAttempts = 0;
  let postAttempts = 0;
  let allowDelete = false;
  const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
    if (init?.method === "POST") {
      postAttempts++;
      return Response.json({ ok: true, status: view({ scope, qr: { image: "qr-" + postAttempts, expiresAt: now + 120_000 } }) });
    }
    deleteAttempts++;
    if (!allowDelete) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    }
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal("fetch", fetch);
  const first = mountedView(view({ scope }), createElement(Dialog, { open: true }, createElement(QuickLoginCode)));
  await vi.advanceTimersByTimeAsync(0);
  expect(postAttempts).toBe(1);
  first.dispose();
  expect(deleteAttempts).toBe(1);

  const reopened = mountedView(view({ scope }), createElement(Dialog, { open: true }, createElement(QuickLoginCode)));
  await vi.advanceTimersByTimeAsync(0);
  expect(postAttempts).toBe(1);

  // Advance past the 8s DELETE timeout: first DELETE aborts and no competing POST starts.
  await vi.advanceTimersByTimeAsync(8_500);
  expect(postAttempts).toBe(1);
  expect(deleteAttempts).toBe(2);
  expect(warn).toHaveBeenCalledOnce();

  // Once cleanup succeeds on a later retry, a new POST can proceed.
  allowDelete = true;
  const third = mountedView(view({ scope }), createElement(Dialog, { open: true }, createElement(QuickLoginCode)));
  await vi.advanceTimersByTimeAsync(8_500);
  expect(deleteAttempts).toBe(3);
  expect(postAttempts).toBe(2);
  reopened.dispose();
  third.dispose();
});

it("R1.07 clears preparing upload notice when silent read observes completion or stopped upload", async () => {
  vi.stubGlobal("document", new EventTarget());
  const preparing = view({ phase: "preparing", preparingActive: true, revision: 2 });
  const mounted = view({ phase: "mounted", preparingActive: false, revision: 3 });
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ ok: true, status: preparing }))
    .mockResolvedValueOnce(Response.json({ ok: true, status: mounted }));
  vi.stubGlobal("fetch", fetch);
  const session = mountedView(preparing);
  try {
    await session.api.run({ op: "sync" });
    await session.api.run({ op: "read" }, { silent: true });
    // After switching back to SyncPanel, verify a cross-scope switch from high revision to low revision still refreshes.
    const lowScope = view({ scope: "low-scope", revision: 2, detailsRevision: "rev-2" });
    const prevScope = view({ scope: "low-scope", revision: 1, detailsRevision: "rev-1" });
    fetch.mockResolvedValueOnce(Response.json({ ok: true, status: lowScope }));
    const switched = mountedView(lowScope, createElement(SyncPanel, { initialStatus: prevScope }));
    try { expect(fetch).toHaveBeenCalledTimes(3); } finally { switched.dispose(); }
  } finally { session.dispose(); }
});

it("R1.04 allows ordinary colon-space device names, keeps scheme/credential rejection, and disambiguates soft-hyphen accents", () => {
  expect(safeDeviceName("Living Room: TV")).toBe("Living Room: TV");
  expect(safeDeviceName("javascript: alert(1)")).toBeUndefined();
  expect(safeDeviceName("data: text/plain,x")).toBeUndefined();
  expect(safeDeviceName("file:/video.mkv")).toBeUndefined();
  expect(safeDeviceName("Token: secret")).toBeUndefined();
  const peers = [
    { slot: "a".repeat(43), kind: "tv", displayName: "é" },
    { slot: "b".repeat(43), kind: "tv", displayName: "e\u00AD\u0301" },
  ];
  const a = deviceLabel(peers[0]!, undefined, peers);
  const b = deviceLabel(peers[1]!, undefined, peers);
  expect(a).not.toBe(b);
  expect(a).toMatch(/ · [0-9A-Z]{5}$/);
  expect(b).toMatch(/ · [0-9A-Z]{5}$/);
});
