import { existsSync, readFileSync } from "node:fs";
import { InMemoryWorkflowRepository } from "@media-track/workflow";
import fc from "fast-check";
import { parseFragment, type DefaultTreeAdapterTypes } from "parse5";
import { parse as parseCss } from "postcss";
import * as React from "react";
import { createElement, isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { prerender } from "react-dom/static";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SettingsPage from "../../app/settings/page";
import { CONNECTOR_REGISTRY_KEY } from "../../lib/connector-registry";
import { connectorFixture } from "../../lib/connector-test-fixtures";
import { getCinemaRole } from "../../lib/sync/access";
import { managedSession } from "../../lib/sync/v2-access";
import type { CinemaRole } from "../../lib/sync-types";
import { DEFAULT_DAILY_SWEEP_TIME } from "../../lib/daily-sweep";
import { DEFAULT_DAILY_SWEEP_TIME as RUNTIME_DEFAULT_DAILY_SWEEP_TIME, getDailySweepTimes, resolveAgentModelConfig } from "../../lib/workflow-runtime";
import { TestQueryFields } from "../connector-check";
import { DailySweepForm, sweepPosition } from "../daily-sweep-form";
import { ServiceBlock } from "../service-block";
import { SettingsTabs, restoreSettingsPosition, revealSettingsHash } from "../settings-tabs";

const accountId = "acct_emerald";
const state = vi.hoisted(() => ({
  repo: null as InMemoryWorkflowRepository | null,
  drives: vi.fn(), save: vi.fn(), refresh: vi.fn(),
}));

vi.mock("react", async load => ({ ...await load<typeof import("react")>() }));
vi.mock("next/server", async load => ({
  ...await load<typeof import("next/server")>(), connection: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "127.0.0.1" }) }));
vi.mock("next/navigation", () => ({
  usePathname: () => "/settings", useSearchParams: () => new URLSearchParams("tab=cue"),
  useRouter: () => ({ refresh: state.refresh }),
}));
vi.mock("../../lib/use-router", () => ({ useRouter: () => ({ refresh: state.refresh }) }));
vi.mock("../../lib/cinema-library", () => ({ getHasSpaceAttention: async () => false }));
vi.mock("../cinema-shell", () => ({ CinemaShell: ({ children }: { children: ReactNode }) => children }));
vi.mock("../../app/actions", async load => ({
  ...await load<typeof import("../../app/actions")>(), saveDailySweepTimesAction: state.save,
}));
vi.mock("../../lib/workflow-runtime", async load => {
  const runtime = await load<typeof import("../../lib/workflow-runtime")>();
  return {
    ...runtime,
    getCurrentAccountId: async () => accountId,
    getWorkflowRepository: () => state.repo!,
    getAccountScopedSettings: (id: string) => runtime.getAccountScopedSettings(id, state.repo!),
    getPan115ConnectionStatus: async () => ({ connected: false }),
    getAccountConnectedStorages: state.drives,
    getDailySweepTimes: vi.fn(runtime.getDailySweepTimes),
    resolveAgentModelConfig: vi.fn(runtime.resolveAgentModelConfig),
    getJevInheritedBaseUrl: () => runtime.getJevInheritedBaseUrl(state.repo!, { NODE_ENV: "test" }),
    getJevBaseUrlOverride: (id: string) => runtime.getJevBaseUrlOverride(id, state.repo!),
    hasLegacyDiscoveryConfigHint: async () => ({ hasDbLegacy: false, hasEnvLegacy: false }),
    currentBrowser: async () => null,
    hasLoginPassword: async () => false,
  };
});
vi.mock("../../lib/settings-attention-server", () => ({
  resolveCurrentIsOwner: async () => true, loadSettingsAttentionSummary: async () => ({ items: [] }), markSettingsAttentionSeen: vi.fn(),
}));
vi.mock("../../lib/virtual-emby-backfill-runner", () => ({ getVirtualEmbyBackfillStatus: async () => null }));
vi.mock("../../lib/update-view-server", () => ({
  loadUpdateView: async () => ({ current: { label: "local" }, status: "offline", releases: [] }),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function elements(node: unknown): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  return [node, ...elements(node.props.children)];
}

function checkDisclosures(html: string) {
  function visit(node: DefaultTreeAdapterTypes.ParentNode, inDetails: boolean) {
    for (const child of node.childNodes) {
      if (!("tagName" in child)) continue;
      const details = child.tagName === "details";
      if (details) {
        expect(inDetails, "nested <details>").toBe(false);
      }
      visit(child, inDetails || details);
    }
  }
  visit(parseFragment(html), false);
}

describe("emerald settings and accessible service controls", () => {
  it("R1.01 fits the full 44px scrub target above the fixed navigation at 390×844 and reserves its safe inset", () => {
    const css = parseCss(readFileSync(new URL("../../app/mediary-2.css", import.meta.url), "utf8"));
    const value = (selector: string, property: string) => {
      let result = "";
      css.walkRules(selector, rule => {
        const parent = rule.parent;
        if (parent?.type === "atrule" && "params" in parent && typeof parent.params === "string") {
          const width = parent.name === "container" ? 350 : 390;
          if (Number(/max-width:\s*(\d+)px/.exec(parent.params)?.[1] ?? Infinity) < width ||
              Number(/max-height:\s*(\d+)px/.exec(parent.params)?.[1] ?? Infinity) < 844) return;
        }
        rule.walkDecls(property, declaration => { result = declaration.value; });
      });
      return result;
    };
    const length = (selector: string, prop: string) => parseFloat(value(selector, prop));
    // Measured top of the artwork in CinemaShell. Keep its original size and
    // both full touch targets, even when the fixed navigation is present.
    const artBottom = 482.03 + 350 / length(".sx-stage", "aspect-ratio");
    const target = length(".sx-scrub input", "height");
    const bottom = artBottom + length(".sx .sx-tabs", "margin-top") + length(".sx .sx-tabs button", "height") +
      length(".sx-caption", "margin-top") + length(".sx-caption", "font-size") * length(".sx-caption p", "line-height") +
      length(".sx-scrub", "margin-top") + target;
    const bar = length(".m2-mobile-tab", "height") + 2 * length(".m2-mobile-bar", "padding") + length(".m2-mobile-bar", "border-top");
    expect(target).toBeGreaterThanOrEqual(44);
    expect(bottom).toBeLessThanOrEqual(844 - bar - 4);
    expect(value(".m2-shell .m2-main", "padding-bottom")).toContain("env(safe-area-inset-bottom");
    expect(value("html:has(.m2-main > .m2-settings-shell:not([hidden]))", "scroll-padding-bottom")).toContain("env(safe-area-inset-bottom");
  });

  it("retires the selector, boot script, desktop IPC, alternate palettes and legacy folds", () => {
    expect(existsSync(new URL("../theme-switcher.tsx", import.meta.url))).toBe(false);
    const source = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");
    for (const name of [
      "../../app/mediary-2.css", "../../app/layout.tsx", "../../app/settings/page.tsx",
      "../../../desktop/src/main.ts", "../../../desktop/src/preload.ts", "../service-block.tsx",
      "./source-setup.tsx", "./sync-panel.tsx", "./update-section.tsx",
    ]) {
      expect(source(name), name).not.toMatch(/obsidian|spotify|mediary[-:]theme|themeFile|ThemeSwitcher|data-theme|m2-setting-fold/i);
    }
    const css = source("../../app/mediary-2.css");
    expect(css).toMatch(/:root\s*\{[^}]*--m2-accent:\s*oklch\(72\.5% 0\.172 150\)/);
    expect(css).not.toMatch(/\.m2-settings-rail\s*\{[^}]*(?:mask-image|overflow-x:\s*auto)|\.pass-line\b/);
  });

  it.each([true, false])("keeps advanced connector fields in a single service (expanded %s)", expanded => {
    const html = renderToStaticMarkup(createElement(ServiceBlock, {
      name: "资源来源", summary: "检测", collapsible: true, defaultOpen: expanded,
      pills: [{ tone: "on", label: "已连接" }], details: createElement("p", null, "说明"),
      children: createElement(TestQueryFields, { pending: false, submitText: "检测", note: "", showContext: expanded }),
    }));
    checkDisclosures(html);
    for (const text of ["资源来源", "检测", "已连接", "说明"]) expect(html).toContain(text);
    expect(html).toContain("按作品编号或季集检测");
  });
});

async function serverTabs(role: CinemaRole) {
  const repo = state.repo!;
  if (role !== "standalone") {
    Object.assign(repo, { [managedSession]: {
      start: async () => {}, attached: true, role, accountView: async () => null,
      decision: async () => ({ access: { view: role === "quarantined" ? "locked" : "cinema", role, epoch: 1 } }),
    } });
  }
  expect(await getCinemaRole(accountId, repo)).toBe(role);
  const page = SettingsPage({ searchParams: Promise.resolve({}) });
  const boundary = elements(page).find(el => typeof el.type === "function" && el.type.name === "DeviceSettingsTabs");
  if (!boundary || typeof boundary.type !== "function") throw Error("DeviceSettingsTabs missing");
  const tabs = await (boundary.type as (p: unknown) => Promise<ReactElement<ComponentProps<typeof SettingsTabs>>>)(boundary.props);
  expect(tabs.type).toBe(SettingsTabs);
  return tabs;
}

async function markup(tree: ReactNode) {
  const errors: unknown[] = [];
  const { prelude } = await prerender(tree, { onError: error => { errors.push(error); } });
  const html = await new Response(prelude).text();
  expect(errors).toEqual([]);
  return html;
}

describe("request-time settings surface", () => {
  beforeEach(async () => {
    vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
    vi.stubEnv("MEDIA_TRACK_DESKTOP", "0");
    vi.stubEnv("MEDIA_TRACK_PLATFORM_KIND", "");
    vi.stubEnv("PROWLARR_BASE_URL", "");
    vi.stubEnv("MEDIA_TRACK_STORAGE_ADAPTER", "fake");
    vi.stubEnv("MEDIA_TRACK_REMOTE_ACCESS", "0");
    vi.stubEnv("MEDIA_TRACK_TAILNET", "0");
    const repo = state.repo = new InMemoryWorkflowRepository();
    const drive = { id: "stage6", accountId, provider: "pan115", providerUid: "fixture", createdAt: "2026-01-01", payload: {} };
    await repo.upsertConnectedStorage(drive);
    state.drives.mockResolvedValue([{ ...drive, status: "active", provisioned: true }]);
    await repo.upsertAgentMemory({
      accountId, titleKey: null, now: "2026-01-01T00:00:00Z",
      entry: { scope: "global", name: "entry", kind: "works", body: "sample", description: "找片笔记样本" },
    });
  });

  it("reveals a damaged source directly while connector subtitles remain a sibling disclosure", async () => {
    await state.repo!.setAccountSetting(accountId, CONNECTOR_REGISTRY_KEY,
      JSON.stringify({ v: 1, rev: 1, items: [connectorFixture({ status: "fault" })] }));
    const tabs = await serverTabs("standalone");
    const html = await markup(tabs.props.drives);
    checkDisclosures(html);
    expect(html).toMatch(/<details[^>]+id="source-list"[^>]+open=""/);
    expect(html).toContain("连接器字幕");
    expect(html).toContain("家庭连接器");
    expect(html).toContain('href="#source-list"');
  });

  it.each(["standalone", "host"] as const)("renders the %s companion summary without mounting private fields, operational notes or dangerous forms", async role => {
    const tabs = await serverTabs(role);
    expect(tabs.props.viewer).toBe(false);
    const html = await markup(tabs);
    checkDisclosures(html);
    for (const id of ["sources", "source-list", "subtitle-sources", "drive-stage6", "virtual-emby", "model-center-entry",
      "companion-channels", "remote-access"]) {
      expect(html.split(`id="${id}"`), id).toHaveLength(2);
    }
    for (const text of ["添加或重新登录网盘", "自己配置", "TMDB 影视资料", "assrt.net 字幕", "SubDL 字幕",
      "模型中心", "Jev 候选预筛", "找片经验记忆", "微信影伴", "Telegram 影伴", "清空本机聊天", "清除长期偏好", "同时处理", "获取通知"]) {
      expect(html).toContain(text);
    }
    expect(html).toContain("影伴与模型");
    for (const read of [state.drives, getDailySweepTimes, resolveAgentModelConfig]) expect(read).toHaveBeenCalledTimes(1);
    const cue = await markup(tabs.props.cue);
    expect(cue).toContain('href="#llm"');
    expect(cue).toContain("和 Cue 聊聊");
    expect(cue).toContain("Cue 记得你");
    expect(cue).toContain('data-cue-face="idle"');
    expect(cue).toContain("0 条口味");
    expect(cue).toContain("0 条雷区");
    expect(cue).not.toMatch(/<form|<details|<select|<input|主模型|找片笔记样本|微信与 Telegram|LLM API Key|Bot Token|>保存<|生成绑定二维码|确认清除/);
    expect(cue.indexOf("模型中心")).toBeLessThan(cue.indexOf("Jev 候选预筛"));
    expect(cue.indexOf("Jev 候选预筛")).toBeLessThan(cue.indexOf("找片经验记忆"));
    expect(cue.indexOf("微信影伴")).toBeLessThan(cue.indexOf("Telegram 影伴"));
  });

  it.each(["viewer", "standby", "quarantined"] as const)("cuts host slots on the server before %s rendering", async role => {
    const tabs = await serverTabs(role);
    expect(tabs.props).toMatchObject({ viewer: true, drives: null, patrol: null });
    expect(tabs.props).not.toHaveProperty("services");
    const html = await markup(tabs);
    expect(html).toContain("Cue 记得你");
    expect(html).toContain("清空本机聊天");
    expect(html).not.toMatch(/清除长期偏好|微信影伴|Telegram 影伴|启用找片经验|Jev 候选预筛/);
    expect(html).toContain("影伴与隐私");
    expect(html).not.toMatch(/id="virtual-emby"|id="remote-access"|id="access-password"|影伴与模型/);
    expect(html).not.toMatch(/settings-panel-(drives|patrol)|id="llm"|companion-channels|模型中心|找片笔记样本|添加或重新登录网盘/);
    for (const read of [state.drives, getDailySweepTimes, resolveAgentModelConfig]) expect(read).not.toHaveBeenCalled();
  });
});

const minute = fc.integer({ min: 0, max: 1439 });
const hhmm = (minutes: number) => new Date(minutes * 60_000).toISOString().slice(11, 16);
const schedule = fc.uniqueArray(minute, { minLength: 1, maxLength: 6 }).map(values => values.map(hhmm).sort());

describe("Beijing patrol timeline", () => {
  it("retains at least one valid slot, honors the supplied max without a second cap, and never offers oversized presets", () => {
    const minimal = renderToStaticMarkup(createElement(DailySweepForm, { initial: ["24:00", "99:00"], max: 1 }));
    expect(minimal).toContain(`data-time="${DEFAULT_DAILY_SWEEP_TIME}" data-next="true"`);
    expect(minimal).not.toMatch(/早晚各一次|早中晚三次|删除 |添加时间/);
    const sevenOfEight = renderToStaticMarkup(createElement(DailySweepForm, {
      initial: Array.from({ length: 7 }, (_, i) => hhmm(i * 60)), max: 8,
    }));
    expect(sevenOfEight.match(/data-time=/g)).toHaveLength(7);
    expect(sevenOfEight.match(/class="m2-sweep-tick"/g)).toHaveLength(25);
    expect(sevenOfEight).toContain("添加时间");
    const cappedAtMax = renderToStaticMarkup(createElement(DailySweepForm, {
      initial: Array.from({ length: 9 }, (_, i) => hhmm(i * 60)), max: 8,
    }));
    expect(cappedAtMax.match(/data-time=/g)).toHaveLength(8);
    expect(cappedAtMax).not.toContain("添加时间");
  });

  it("shares a single client-safe default sweep time constant with the runtime", () => {
    expect(DEFAULT_DAILY_SWEEP_TIME).toBe(RUNTIME_DEFAULT_DAILY_SWEEP_TIME);
    const shared = readFileSync(new URL("../../lib/daily-sweep.ts", import.meta.url), "utf8");
    expect(shared).not.toMatch(/node:|Buffer|"use client"/);
  });

  it("maps minutes onto a monotone 24-hour rail, including both edge slots", () => {
    fc.assert(fc.property(minute, minute, (a, b) => {
      const left = sweepPosition(hhmm(a)), right = sweepPosition(hhmm(b));
      expect(left).toBeGreaterThanOrEqual(0);
      expect(left).toBeLessThan(100);
      expect(left).toBeCloseTo(a / 14.4, 9);
      expect(Math.sign(left - right)).toBe(Math.sign(a - b));
    }), { examples: [[0, 1439], [1439, 0], [719, 720], [0, 0]] });
    expect(sweepPosition("24:00")).toBe(100);
  });

  it("renders sorted, deduplicated, bounded chips and exactly one upcoming marker including overnight", () => {
    const extendedSchedule = fc.uniqueArray(minute, { minLength: 1, maxLength: 9 }).map(values => values.map(hhmm).sort());
    fc.assert(fc.property(extendedSchedule, fc.integer({ min: 1, max: 8 }), minute, (times, max, now) => {
      const initial = [...times, ...times].reverse();
      const expected = times.slice(0, Math.max(1, max));
      const html = renderToStaticMarkup(createElement(DailySweepForm, { initial, max, initialTime: hhmm(now) }));
      expect([...html.matchAll(/<time dateTime="([^"]+)"/gi)].map(m => m[1])).toEqual(expected);
      const marks = [...html.matchAll(/data-time="([^"]+)" data-next="(true|false)"[^>]+left:([\d.]+)%/g)];
      expect(marks.map(m => m[1])).toEqual(expected);
      expect(marks.map(m => Number(m[3]))).toEqual(expected.map(sweepPosition));
      expect(marks.filter(m => m[2] === "true").map(m => m[1])).toEqual([expected.find(t => t > hhmm(now)) ?? expected[0]]);
      expect(html.includes("新增巡检分钟")).toBe(expected.length < Math.max(1, max));
      expect(html.includes("新增巡检小时（24小时制）")).toBe(expected.length < Math.max(1, max));
      expect(html.match(/aria-label="删除 /g)?.length ?? 0).toBe(expected.length > 1 ? expected.length : 0);
    }), { examples: [[["00:00", "23:59"], 6, 1439], [["06:00", "21:00"], 2, 360]] });
  });
});

// Exercise the actual handlers under the repository's Node-only Vitest runner.
// Keep state for one mounted form and expose both sides of its async transition.
function interactiveForm(initial: string[], max: number) {
  let cursor = 0;
  let currentInitial = initial;
  let currentMax = max;
  let pending = false;
  const slots: unknown[] = [];
  let transition: Promise<unknown> | undefined;
  vi.spyOn(React, "useState").mockImplementation((value?: unknown) => {
    const index = cursor++;
    if (!(index in slots)) slots[index] = typeof value === "function" ? value() : value;
    return [slots[index], (next: unknown) => { slots[index] = typeof next === "function" ? next(slots[index]) : next; }];
  });
  vi.spyOn(React, "useEffect").mockImplementation(() => {});
  vi.spyOn(React, "useRef").mockReturnValue({ current: null });
  vi.spyOn(React, "useTransition").mockImplementation(() => [pending, run => { transition = Promise.resolve(run()); }]);

  const draw = () => {
    cursor = 0;
    return elements(DailySweepForm({ initial: currentInitial, max: currentMax, initialTime: "07:15" }));
  };
  const click = (name: string) => {
    const button = draw().find(el => el.props.onClick && (el.props["aria-label"] === name || renderToStaticMarkup(el).includes(name)));
    if (!button || button.props.disabled) throw Error("Missing or disabled button " + name);
    (button.props.onClick as (e: { detail: number }) => void)({ detail: 1 });
    return transition;
  };
  const set = (label: string, value: string) => {
    const control = draw().find(el => el.props["aria-label"] === label);
    if (!control || control.props.disabled) throw Error("Missing or disabled control " + label);
    (control.props.onChange as (e: { currentTarget: { value: string } }) => void)({ currentTarget: { value } });
  };
  return {
    click, set,
    update: (nextInitial: string[], nextMax = currentMax) => { currentInitial = nextInitial; currentMax = nextMax; },
    setPending: (value: boolean) => { pending = value; },
    times: () => draw().filter(el => el.type === "time").map(el => el.props.dateTime),
    marks: () => draw().filter(el => typeof el.props["data-time"] === "string").map(el => el.props["data-time"]),
    has: (name: string) => draw().some(el => el.props["aria-label"] === name),
    status: () => {
      const node = draw().find(el => el.props.role === "status");
      return node ? renderToStaticMarkup(node) : "";
    },
    error: () => draw().find(el => el.props.role === "alert")?.props.children,
  };
}

describe("immediate patrol edits", () => {
  beforeEach(() => { vi.useFakeTimers(); });

  it.each(["rejection", "exception"])("rolls back the exact previous selection on %s without refreshing", async failure => {
    await fc.assert(fc.asyncProperty(schedule, async previous => {
      state.save.mockReset();
      state.refresh.mockClear();
      const form = interactiveForm(previous, 6);
      const changed = previous.length === 1 ? ["06:00", "21:00"] : previous.slice(1);
      if (failure === "exception") state.save.mockRejectedValueOnce(Error("private exception"));
      else state.save.mockResolvedValueOnce({ success: false, message: "没有保存" });
      const pending = form.click(previous.length === 1 ? "早晚各一次" : "删除 " + previous[0]);
      expect(state.save).toHaveBeenCalledExactlyOnceWith(changed);
      expect(form.times()).toEqual(changed);
      await pending;
      expect(form.times()).toEqual(previous);
      expect(form.error()).toBe(failure === "exception" ? "操作失败了。刷新页面后再试一次。" : "没有保存");
      expect(state.refresh).not.toHaveBeenCalled();
    }), { numRuns: 32, examples: [[["23:59"]], [["00:00", "06:00", "12:30", "21:00", "22:00", "23:59"]]] });
  });

  it("saves precise additions in order, enforces limits, and refreshes only after a successful change", async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 2, max: 6 }), minute, async (max, value) => {
      const previous = Array.from({ length: max }, (_, i) => hhmm((value + i) % 1440)).slice(1).sort();
      state.save.mockReset().mockResolvedValue({ success: true });
      state.refresh.mockClear();
      const form = interactiveForm(previous, max);
      const time = hhmm(value);
      form.set("新增巡检小时（24小时制）", time.slice(0, 2));
      form.set("新增巡检分钟", time.slice(-2));
      const pending = form.click("添加时间");
      expect(state.refresh).not.toHaveBeenCalled();
      await pending;
      const expected = [...previous, time].sort();
      expect(form.times()).toEqual(expected);
      expect(state.save).toHaveBeenCalledExactlyOnceWith(expected);
      expect(state.refresh).toHaveBeenCalledTimes(1);
      expect(form.has("新增巡检分钟")).toBe(false);
      expect(form.has("预选巡检整点")).toBe(false);
      for (const t of expected.slice(1)) await form.click("删除 " + t);
      expect(form.times()).toEqual([expected[0]]);
      expect(form.has("删除 " + expected[0])).toBe(false);
      expect(state.save.mock.calls.every(([list]) => list.length >= 1 && list.length <= max)).toBe(true);
    }), { numRuns: 30, examples: [[6, 0], [2, 1439]] });
  });

  it("previews whole hours, ignores repeats, and restores a custom list after a failed preset", async () => {
    const form = interactiveForm(["06:00"], 6);
    state.save.mockReset().mockResolvedValueOnce({ success: true }).mockResolvedValueOnce({ success: false });
    form.set("新增巡检分钟", "59");
    form.set("预选巡检整点", "23");
    await form.click("清晨追更");
    expect(state.save).not.toHaveBeenCalled();
    await form.click("添加时间");
    expect(state.save).toHaveBeenCalledExactlyOnceWith(["06:00", "23:00"]);
    await form.click("早中晚三次");
    expect(state.save).toHaveBeenLastCalledWith(["06:00", "12:30", "21:00"]);
    expect(form.times()).toEqual(["06:00", "23:00"]);
    expect(state.refresh).toHaveBeenCalledTimes(1);
  });

  it("reconciles refreshed server schedules when idle, preserves optimistic edits while pending, and separates status states", async () => {
    const form = interactiveForm(["06:00", "21:00"], 6);
    state.save.mockReset().mockResolvedValueOnce({ success: true });
    state.refresh.mockClear();

    // Equivalent unsorted/duplicated server input must not discard an unsynced local save.
    await form.click("早中晚三次");
    expect(form.times()).toEqual(["06:00", "12:30", "21:00"]);
    expect(form.status()).toContain("已保存");
    form.update(["21:00", "06:00", "06:00"]);
    expect(form.times()).toEqual(["06:00", "12:30", "21:00"]);

    // While a save is pending, remote prop updates wait until the transition settles.
    form.setPending(true);
    expect(form.status()).toContain("保存中");
    expect(form.status()).not.toContain("已保存");
    form.update(["08:00", "22:00"]);
    expect(form.times()).toEqual(["06:00", "12:30", "21:00"]);

    // Once idle, displayed times and timeline markers align with the fresh server schedule,
    // and the next edit operates on that schedule rather than overwriting it.
    form.setPending(false);
    expect(form.times()).toEqual(["08:00", "22:00"]);
    expect(form.marks()).toEqual(["08:00", "22:00"]);
    state.save.mockResolvedValueOnce({ success: true });
    await form.click("删除 08:00");
    expect(state.save).toHaveBeenLastCalledWith(["22:00"]);
  });
});

describe("repeated same-fragment anchor activation", () => {
  it("reopens a collapsed disclosure when clicking the same #source-list anchor again", () => {
    class MockElement {}
    class MockDetails extends MockElement {
      open = false;
      parentElement: HTMLElement | null = null;
      scrollIntoView = vi.fn();
      focus = vi.fn();
      tabIndex = -1;
      querySelector() { return null; }
      hasAttribute() { return false; }
      contains(node: unknown) { return node === this; }
    }
    const ancestor = new MockDetails();
    const target = new MockDetails();
    target.parentElement = ancestor as unknown as HTMLElement;
    const panel = {
      contains: (node: unknown) => node === target || node === ancestor,
      ownerDocument: { getElementById: (id: string) => (id === "source-list" ? target : null) },
    } as unknown as HTMLElement;
    ancestor.parentElement = panel;

    const prevElement = globalThis.Element;
    const prevDetails = globalThis.HTMLDetailsElement;
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    let cursor = 0;
    const slots: unknown[] = [{}, "#source-list", 0, true];
    vi.spyOn(React, "useState").mockImplementation((value?: unknown) => {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof value === "function" ? value() : value;
      return [slots[index], (next: unknown) => { slots[index] = typeof next === "function" ? next(slots[index]) : next; }];
    });
    vi.spyOn(React, "useEffect").mockImplementation(() => {});
    vi.spyOn(React, "useRef").mockImplementation((initial?: unknown) => ({ current: initial }));

    const makeAnchorEvent = (href: string, extra: Record<string, unknown> = {}) => {
      const anchor = {
        getAttribute: (name: string) => (name === "href" ? href : null),
        hasAttribute: () => false,
      };
      const eventTarget = Object.assign(new MockElement(), {
        closest: (selector: string) => (selector === "a[href]" ? anchor : null),
      });
      return {
        defaultPrevented: false,
        button: 0,
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        target: eventTarget,
        preventDefault: vi.fn(),
        ...extra,
      };
    };

    Object.assign(globalThis, {
      Element: MockElement,
      HTMLDetailsElement: MockDetails,
      window: { location: { hash: "#source-list" }, history: { replaceState: vi.fn() } },
      document: {
        getElementById: (id: string) => (id === "settings-panel-drives" ? panel : id === "source-list" ? target : null),
      },
    });
    try {
      expect(revealSettingsHash(panel, "#source-list")).toBe(true);
      expect(target.open).toBe(true);
      expect(ancestor.open).toBe(true);
      expect(target.focus).toHaveBeenCalledWith({ preventScroll: true });
      expect(target.scrollIntoView).toHaveBeenCalledWith({ block: "start" });

      const drawContent = () => {
        cursor = 0;
        const tree = SettingsTabs({
          drives: null, playback: null, sync: null, cue: null, patrol: null, update: null,
        });
        const all = elements(tree);
        const content = all.find(el => typeof el.props.onClick === "function" && el.props.role !== "tab");
        if (!content || typeof content.props.onClick !== "function") {
          throw Error("Missing settings content click handler");
        }
        return {
          onClick: content.props.onClick as (event: ReturnType<typeof makeAnchorEvent>) => void,
          drivesHidden: all.find(el => el.props.id === "settings-panel-drives")?.props.hidden,
        };
      };

      // Arrived at #source-list (resolves to drives panel), collapsed, then clicked again
      target.open = false;
      ancestor.open = false;
      target.scrollIntoView.mockClear();
      const firstClick = makeAnchorEvent("#source-list");
      const first = drawContent();
      expect(first.drivesHidden).toBe(false);
      first.onClick(firstClick);
      expect(target.open).toBe(true);
      expect(ancestor.open).toBe(true);
      expect(target.scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: "start" });
      expect(firstClick.preventDefault).toHaveBeenCalledTimes(1);

      // Second collapse + repeated same-hash click still reopens
      target.open = false;
      target.scrollIntoView.mockClear();
      const secondClick = makeAnchorEvent("#source-list");
      drawContent().onClick(secondClick);
      expect(target.open).toBe(true);
      expect(target.scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: "start" });
      expect(secondClick.preventDefault).toHaveBeenCalledTimes(1);

      // Modified click is left to the browser
      target.open = false;
      target.scrollIntoView.mockClear();
      const ctrlClick = makeAnchorEvent("#source-list", { ctrlKey: true });
      drawContent().onClick(ctrlClick);
      expect(target.open).toBe(false);
      expect(target.scrollIntoView).not.toHaveBeenCalled();
      expect(ctrlClick.preventDefault).not.toHaveBeenCalled();

      // Cross-panel fragment still updates hash state so the tab switches and effect re-runs
      const otherClick = makeAnchorEvent("#llm");
      drawContent().onClick(otherClick);
      expect(otherClick.preventDefault).not.toHaveBeenCalled();
      cursor = 0;
      const standalone = SettingsTabs({ drives: null, playback: null, sync: null, cue: null, patrol: null, update: null });
      expect(elements(standalone).some(el => el.props.role === "tablist" || el.props.role === "tabpanel")).toBe(false);
      expect(typeof standalone.props.onBack).toBe("function");

      // A saved history position owns focus and scroll, even with a valid fragment.
      const savedTabFocus = vi.fn();
      const scrollTo = vi.fn();
      const fallbackTarget = {
        parentElement: panel,
        tabIndex: -1,
        hasAttribute: () => true,
        querySelector: () => null,
        focus: vi.fn(),
        scrollIntoView: vi.fn(),
      };
      const restorePanel = {
        contains: (node: unknown) => node === fallbackTarget,
        ownerDocument: {
          getElementById: (id: string) => (id === "settings-tab-drives" ? { focus: savedTabFocus } : id === "sources" ? fallbackTarget : null),
          defaultView: { scrollTo },
        },
      } as unknown as HTMLElement;
      restoreSettingsPosition(restorePanel, { y: 420, focus: "settings-tab-drives" }, "#sources");
      expect(savedTabFocus).toHaveBeenCalledWith({ preventScroll: true });
      expect(scrollTo).toHaveBeenCalledWith({ top: 420, behavior: "instant" });
      expect(fallbackTarget.focus).not.toHaveBeenCalled();
      expect(fallbackTarget.scrollIntoView).not.toHaveBeenCalled();

      // A streamed trigger must not surrender the scroll position to a visible fragment.
      scrollTo.mockClear();
      expect(restoreSettingsPosition(restorePanel, { y: 420, focus: "missing-id" }, "#sources")).toBe(false);
      expect(scrollTo).not.toHaveBeenCalled();
      expect(fallbackTarget.focus).not.toHaveBeenCalled();
      expect(restoreSettingsPosition(restorePanel, { y: 420 }, "#sources")).toBe(true);
      expect(scrollTo).toHaveBeenCalledWith({ top: 420, behavior: "instant" });
      expect(fallbackTarget.scrollIntoView).not.toHaveBeenCalled();
      expect(restoreSettingsPosition(restorePanel, null, "#sources")).toBe(true);
      expect(fallbackTarget.focus).toHaveBeenCalledWith({ preventScroll: true });
      expect(fallbackTarget.scrollIntoView).toHaveBeenCalledWith({ block: "start" });
    } finally {
      Object.assign(globalThis, {
        Element: prevElement,
        HTMLDetailsElement: prevDetails,
        window: prevWindow,
        document: prevDocument,
      });
    }
  });
});
