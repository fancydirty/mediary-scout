import { existsSync, readFileSync } from "node:fs";
import { InMemoryWorkflowRepository } from "@media-track/workflow";
import fc from "fast-check";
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
import { DriveSettings } from "./drive-settings";
import { PushNotificationForm } from "../push-notification-form";
import { TestQueryFields } from "../connector-check";
import { DailySweepForm, EditTime, PresetTimes, sweepPosition, timelineTime } from "../daily-sweep-form";
import { SettingsTabs, restoreSettingsPosition, revealSettingsHash } from "../settings-tabs";

const accountId = "acct_emerald";
const state = vi.hoisted(() => ({
  repo: null as InMemoryWorkflowRepository | null,
  env115: false, drives: vi.fn(), save: vi.fn(), refresh: vi.fn(), pushSave: vi.fn(), pushClear: vi.fn(), unbind: vi.fn(),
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
  savePushSettingsAction: state.pushSave, clearPushChannelAction: state.pushClear, unbindStorageAction: state.unbind,
}));
vi.mock("../../lib/workflow-runtime", async load => {
  const runtime = await load<typeof import("../../lib/workflow-runtime")>();
  return {
    ...runtime,
    getCurrentAccountId: async () => accountId,
    getWorkflowRepository: () => state.repo!,
    getAccountScopedSettings: (id: string) => runtime.getAccountScopedSettings(id, state.repo!),
    getPan115ConnectionStatus: async () => ({ connected: state.env115, source: state.env115 ? "env" : "none" }),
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
      "../../../desktop/src/main.ts", "../../../desktop/src/preload.ts", "../../app/settings/preferences.css",
      "./source-setup.tsx", "./sync-panel.tsx", "./update-section.tsx",
    ]) {
      expect(source(name), name).not.toMatch(/obsidian|spotify|mediary[-:]theme|themeFile|ThemeSwitcher|data-theme|m2-setting-fold/i);
    }
    const css = source("../../app/mediary-2.css");
    expect(css).toMatch(/:root\s*\{[^}]*--m2-accent:\s*oklch\(72\.5% 0\.172 150\)/);
    expect(css).not.toMatch(/\.m2-settings-rail\s*\{[^}]*(?:mask-image|overflow-x:\s*auto)|\.pass-line\b/);
  });

  it.each([true, false])("includes season and episode in the test request only when enabled (%s)", expanded => {
    const html = renderToStaticMarkup(createElement(TestQueryFields, {
      pending: false, submitText: "检测", note: "", showContext: expanded,
    }));
    expect(html).not.toMatch(/<details|<summary|<select/);
    expect(html).toContain("按作品编号或季集检测");
    for (const field of ["tmdbId", "season", "episode", "mediaType"]) {
      const input = html.match(new RegExp('<input[^>]*name="' + field + '"[^>]*>'))?.[0];
      expect(input, field).toBeTruthy();
      expect(input?.includes('disabled=""'), field).toBe(!expanded);
    }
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
    state.env115 = false;
    state.drives.mockResolvedValue([{ ...drive, status: "active", provisioned: true }]);
    await repo.upsertAgentMemory({
      accountId, titleKey: null, now: "2026-01-01T00:00:00Z",
      entry: { scope: "global", name: "entry", kind: "works", body: "sample", description: "找片笔记样本" },
    });
  });

  it("shows coverage and partial failure without sending the private connector configuration", async () => {
    const connector = connectorFixture({ status: "fault" });
    await state.repo!.setAccountSetting(accountId, CONNECTOR_REGISTRY_KEY,
      JSON.stringify({ v: 1, rev: 1, items: [connector] }));
    const tabs = await serverTabs("standalone");
    const html = await markup(tabs.props.drives);
    expect(html).toContain('id="source-list"');
    for (const text of ["影院连接器", "需要检查", "文本字幕", "接入指引", "字幕与资料"]) expect(html).toContain(text);
    expect(html).not.toMatch(/<details|<form|<textarea|<input|<select|管理 家庭连接器/);
    expect(html).not.toContain(connector.baseUrl);
  });

  it("does not serialize a UID via titles, labels, props, legacy IDs, errors or log messages", async () => {
    const uid = "710492836";
    const row = { id: "cs_" + uid, provider: "pan115", providerUid: uid, label: uid,
      status: "frozen", provisioned: false, space: { totalBytes: 100, usedBytes: 99 } };
    state.drives.mockResolvedValue([row, { ...row, id: "another", providerUid: "012345678", status: "active" }]);
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const tabs = await serverTabs("host");
    const slot = elements(tabs.props.drives).find(el => typeof el.type === "function" && el.type.name === "DriveSection")!;
    const component = await (slot.type as () => Promise<ReactElement>)();
    const html = await markup(component);
    expect(JSON.stringify([component.props, html, log.mock.calls, error.mock.calls])).not.toContain(uid);
    expect(html).toContain("71•••36");
    expect(html.match(/115 网盘/g)).toHaveLength(2);
    expect(html).toContain("重新登录");
    expect(html).toContain("目录待建");
    expect(html).not.toMatch(/<article|测试连接|解绑|已连接 [0-9]|已用 [0-9]|选择网盘品牌|空间紧张/);
  });

  it("supports an empty library, an environment-only 115 and seven independent brands", async () => {
    const tabs = await serverTabs("standalone");
    state.drives.mockResolvedValue([]);
    const empty = await markup(tabs.props.drives);
    expect(empty).toContain("选择用来保存影片的网盘");
    expect(empty).not.toMatch(/选择网盘品牌|测试连接|<form/);
    expect(empty).toContain("Prowlarr");
    state.env115 = true;
    const envOnly = await markup(tabs.props.drives);
    expect(envOnly).toContain("115 网盘");
    expect(envOnly).toContain("来自环境变量");
    expect(envOnly).not.toMatch(/选择用来保存影片|测试连接|解绑/);
    const providers = ["pan115", "quark", "uc", "pan123", "tianyi", "guangya", "pikpak"];
    const rows = providers.map((provider, index) => ({ id: "D-" + index, provider, providerUid: "9972134" + index,
      status: "active", provisioned: true, space: index === 0 ? null : provider === "pikpak" ? { totalBytes: -1, usedBytes: 1024 }
        : { totalBytes: 1000, usedBytes: [0, 0, 850, 851, 1000, 1250][index] } }));
    state.drives.mockResolvedValue(rows);
    const all = await markup(tabs.props.drives);
    expect(all.match(/class="drive-line"/g)).toHaveLength(providers.length);
    expect(all).toContain("容量不限");
    for (const row of rows) {
      expect(all).not.toContain(row.providerUid);
      expect(all).toContain('src="/brands/' + row.provider + '.svg"');
    }
    expect(all.match(/class="capacity almost"/g)).toHaveLength(4);
    expect(all.match(/空间已满/g)).toHaveLength(2);
    expect(all).toContain('aria-valuenow="0"');
    expect(all).toContain('aria-valuenow="85"');
    const driveRows = [...all.matchAll(/<button[^>]+class="drive-line"[^>]*>(.*?)<\/button>/g)].map(m => m[1]!);
    expect(driveRows).toHaveLength(providers.length);
    expect(driveRows.map(row => ["就绪", "空间紧张", "空间已满"].filter(status => row.includes(status)))).toEqual([
      ["就绪"], ["就绪"], ["空间紧张"], ["空间紧张"], ["空间已满"], ["空间已满"], ["就绪"],
    ]);
    expect(all).toContain("容量暂不可用");
    expect(all).not.toContain("来自环境变量");
    const repo = state.repo!;
    await repo.tryUnbindConnectedStorage(accountId, "stage6");
    state.env115 = false;
    await repo.upsertConnectedStorage({ id: "magnet", accountId, provider: "pikpak", providerUid: "pk123", payload: {}, createdAt: "2026-01-01" });
    state.drives.mockResolvedValue([rows.at(-1)]);
    expect(await markup(tabs.props.drives)).toContain("Prowlarr");
    await repo.tryUnbindConnectedStorage(accountId, "magnet");
    await repo.upsertConnectedStorage({ id: "nonmagnet", accountId, provider: "uc", providerUid: "uc123", payload: {}, createdAt: "2026-01-01" });
    state.drives.mockResolvedValue([rows[2]]);
    expect(await markup(tabs.props.drives)).not.toContain("Prowlarr");
  });

  it.each(["standalone", "host"] as const)("renders the %s companion summary without mounting private fields, operational notes or dangerous forms", async role => {
    const tabs = await serverTabs(role);
    expect(tabs.props.viewer).toBe(false);
    const visible = await markup(tabs);
    expect(visible).not.toMatch(/生成二维码|选择网盘品牌|添加网盘|预选巡检整点/);
    expect(visible).not.toMatch(/访问密码与浏览器|使用自建反代|每日自动更新|重设密码/);
    const security = await markup(tabs.props.update);
    expect(security).toMatch(/系统与更新.*更新日志.*诊断与隐私.*访问与安全.*访问密码与浏览器.*使用自建反代/s);
    // 匿名诊断与体验改进 is an unchecked Radix switch (renders one aria-hidden bubble checkbox during SSR).
    const diagnosticsBubble = /<input type="checkbox" aria-hidden="true" tabindex="-1" style="[^"]*" value="on"\/>/g;
    expect(security.match(diagnosticsBubble)).toHaveLength(1);
    expect(security.replace(diagnosticsBubble, "")).not.toMatch(/<details|<summary|<input|MEDIA_TRACK_PROXY_ORIGIN|锁定此浏览器|重设密码/);
    const html = visible + security + await markup([tabs.props.drives, tabs.props.playback, tabs.props.patrol]);
    expect(html).not.toMatch(/<details|<summary/);
    for (const id of ["sources", "source-list", "subtitle-sources", "drive-stage6", "virtual-emby", "model-center-entry",
      "companion-channels", "remote-access"]) {
      expect(html.split(`id="${id}"`), id).toHaveLength(2);
    }
    for (const text of ["添加网盘", "接入指引", "TMDB 影视资料", "射手网", "SubDL",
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
    // 自动选片推荐 is a Radix switch. During SSR it renders one aria-hidden,
    // unnamed bubble checkbox that hydration removes; it is not a form field.
    expect(cue).toMatch(/role="switch" aria-checked="true"[^>]*>/);
    const bubble = /<input type="checkbox" aria-hidden="true" tabindex="-1" style="[^"]*" checked="" value="on"\/>/g;
    expect(cue.match(bubble)).toHaveLength(1);
    expect(cue.replace(bubble, "")).not.toMatch(/<form|<details|<select|<input|主模型|找片笔记样本|微信与 Telegram|LLM API Key|Bot Token|>保存<|生成绑定二维码|确认清除/);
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
  it("keeps the 940×180 scene, five mountains, 96 stars, 97 ticks and never mounts a permanent editor", () => {
    const html = renderToStaticMarkup(createElement(DailySweepForm, { initial: ["99:00"], max: 6 }));
    expect(html).toContain('viewBox="0 0 940 180"');
    expect(html.split('viewBox="0 0 940 180"')[1]!.split("</svg>")[0]!.match(/<circle /g)).toHaveLength(97);
    expect(html.match(/<path d="M0 [78][0-9]|<path d="M0 103/g)).toHaveLength(5);
    expect(html.match(/<ellipse /g)).toHaveLength(2);
    expect(html.match(/<linearGradient /g)).toHaveLength(3);
    expect(html).toContain("<radialGradient");
    expect(html.split('class="h-bars"')[1]!.split("</div>")[0]!.match(/<i[ >]/g)).toHaveLength(97);
    expect(html).toContain("now-marker");
    expect(html).toContain('data-time="' + DEFAULT_DAILY_SWEEP_TIME + '"');
    expect(html).not.toMatch(/<select|type="range"|移除|删除 |模拟|<details|新增巡检小时/);
    expect(DEFAULT_DAILY_SWEEP_TIME).toBe(RUNTIME_DEFAULT_DAILY_SWEEP_TIME);
  });

  it("maps every click to the closest quarter hour with a 23:59 cap, while saved markers retain precise minutes", () => {
    fc.assert(fc.property(minute, fc.integer({ min: -1000, max: 10000 }), (n, x) => {
      expect(sweepPosition(hhmm(n))).toBeCloseTo(n / 14.4, 9);
      const time = timelineTime(x, 15, 900);
      expect(time).toBe(hhmm(Math.min(1439, Math.max(0, Math.round((x - 15) / 900 * 96) * 15))));
    }), { examples: [[0, 15], [765, 465], [1439, 915], [1, 914]] });
    expect(timelineTime(0, 0, 0)).toBe("12:00");
  });

  it("keeps one to six sorted unique chips, the precise next marker and correct day at both edges", () => {
    fc.assert(fc.property(schedule, minute, (times, now) => {
      const initial = [...times, ...times].reverse();
      const html = renderToStaticMarkup(createElement(DailySweepForm, { initial, max: 6, initialTime: hhmm(now) }));
      expect([...html.matchAll(/<time dateTime="([^"]+)"/gi)].map(m => m[1])).toEqual(times);
      const marks = [...html.matchAll(/data-time="([^"]+)" data-next="(true|false)"[^>]+left:([\d.]+)%/g)];
      expect(marks.map(m => m[1])).toEqual(times);
      expect(marks.map(m => Number(m[3]))).toEqual(times.map(sweepPosition));
      const first = times.find(t => t > hhmm(now));
      expect(marks.filter(m => m[2] === "true").map(m => m[1])).toEqual([first ?? times[0]]);
      expect(html.includes("明天")).toBe(!first);
      expect(html.includes("添加时间")).toBe(times.length < 6);
      expect(html).not.toMatch(/<select|删除 |type="range"/);
    }), { examples: [[["00:00", "23:59"], 1439], [["06:00", "21:00"], 360], [["00:00","06:00","07:00","08:00","20:15","23:59"], 1438]], numRuns: 40 });
  });
});

// Run the real event handlers with retained state in the repository's Node runner.
function editor(initial: string[]) {
  let cursor = 0, current = initial, revision = "first", pending = false;
  const slots: unknown[] = [];
  let transition: Promise<unknown> | undefined;
  vi.spyOn(React, "useState").mockImplementation((value?: unknown) => {
    const i = cursor++;
    if (!(i in slots)) slots[i] = typeof value === "function" ? value() : value;
    return [slots[i], (next: unknown) => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }];
  });
  vi.spyOn(React, "useEffect").mockImplementation(() => {});
  vi.spyOn(React, "useCallback").mockImplementation(fn => fn);
  vi.spyOn(React, "useRef").mockImplementation(value => {
    const i = cursor++;
    return (slots[i] ??= { current: value }) as { current: unknown };
  });
  vi.spyOn(React, "useTransition").mockImplementation(() => [pending, run => { transition = Promise.resolve(run()); }]);
  const draw = () => {
    cursor = 0;
    const tree = DailySweepForm({ initial: current, max: 6, initialTime: "18:10", revision });
    const nodes = elements(tree);
    const dialog = nodes.find(el => el.type === EditTime || el.type === PresetTimes);
    if (dialog) nodes.push(...elements((dialog.type as (p: unknown) => ReactNode)(dialog.props)));
    for (const el of [...nodes]) if (el.props.footer) nodes.push(...elements(el.props.footer));
    return nodes;
  };
  function get(label: string) {
    return draw().find(el => el.props["aria-label"] === label || el.props.label === label ||
      (el.props.onClick && [el.props.children].flat().includes(label)));
  }
  return {
    change(label: string, value: string) {
      const item = get(label)!;
      (item.props.onChange as (next: string) => void)(value);
    },
    click(label: string) {
      const button = get(label);
      if (!button || button.props.disabled || typeof button.props.onClick !== "function") throw Error("Unavailable: " + label);
      button.props.onClick();
      return transition;
    },
    update(times: string[], token: string) { current = times; revision = token; },
    busy(value: boolean) { pending = value; },
    has(label: string) { return !!get(label); },
    disabled(label: string) { return !!get(label)?.props.disabled; },
    times: () => draw().filter(el => el.type === "time").map(el => el.props.dateTime),
    error: () => draw().find(el => el.props.role === "alert")?.props.children,
  };
}

function rowEditor(parent: () => ReactNode) {
  const slots: unknown[] = [];
  let cursor = 0, transition: Promise<unknown> | undefined;
  vi.spyOn(React, "useState").mockImplementation((value?: unknown) => {
    const i = cursor++;
    if (!(i in slots)) slots[i] = value;
    return [slots[i], (next: unknown) => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }];
  });
  vi.spyOn(React, "useTransition").mockImplementation(() => [false, run => { transition = Promise.resolve(run()); }]);
  vi.spyOn(React, "useEffect").mockImplementation(() => {});
  vi.spyOn(React, "useRef").mockImplementation(value => {
    const i = cursor++;
    return (slots[i] ??= { current: value }) as { current: unknown };
  });
  const draw = () => {
    cursor = 0;
    const nodes = elements(parent());
    const editor = nodes.find(el => el.props.close && (el.props.channel || el.props.drive));
    if (editor) nodes.push(...elements((editor.type as (props: unknown) => ReactNode)(editor.props)));
    else slots.length = cursor;
    for (const node of [...nodes]) if (node.props.footer) nodes.push(...elements(node.props.footer));
    return nodes;
  };
  const click = (label: string) => {
    const item = draw().find(el => el.props.name === label || el.props.id === label || (el.props.children === label && el.props.onClick));
    if (!item || item.props.disabled || typeof item.props.onClick !== "function") throw Error("Unavailable: " + label);
    item.props.onClick();
    return transition;
  };
  return { click, draw };
}

it("removes only the acknowledged drive before a delayed server refresh and accepts later rebinds", async () => {
  const drives = ["one","two"].map(id => ({ id, provider: "quark" as const, account: id, capacity: "1 GB",
    percent: 20, frozen: false, provisioned: true }));
  let incoming = drives;
  const { click, draw } = rowEditor(() => DriveSettings({ drives: incoming, envConnected: false }));
  const ids = () => draw().filter(el => el.props.className === "drive-line").map(el => el.props.id);
  await click("drive-two");
  await click("解绑网盘");
  await click("取消");
  expect(state.unbind).not.toHaveBeenCalled();
  expect(ids()).toEqual(["drive-one","drive-two"]);
  await click("解绑网盘");
  state.unbind.mockResolvedValueOnce({ ok: false, message: "获取中" }).mockResolvedValueOnce({ ok: true });
  await click("确认解绑");
  expect(ids()).toEqual(["drive-one","drive-two"]);
  expect(draw().some(el => el.props.role === "alert")).toBe(true);
  await click("确认解绑");
  expect(state.unbind).toHaveBeenLastCalledWith("two");
  expect(ids()).toEqual(["drive-one"]);
  incoming = [...drives];
  expect(ids()).toEqual(["drive-one","drive-two"]);
});

it("updates the notification row only on a successful receipt without waiting for a streamed refresh", async () => {
  const channels = [{ key: "webhook" as const, saved: false, inherited: false }];
  const { click, draw } = rowEditor(() => PushNotificationForm({ channels }));
  const label = () => draw().find(el => el.props.name === "通用 Webhook")!.props.children as ReactElement<{ children: string }>;
  await click("通用 Webhook");
  (draw().find(el => el.props.onCheckedChange)!.props.onCheckedChange as (v: boolean) => void)(true);
  (draw().find(el => el.type === "input")!.props.onChange as (e: unknown) => void)({ target: { value: "https://unit.example/test" } });
  state.pushSave.mockResolvedValueOnce({ success: false }).mockResolvedValueOnce({ success: true });
  await click("保存");
  expect(label().props.children).toBe("未连接");
  expect(draw().some(el => el.props.role === "alert")).toBe(true);
  await click("保存");
  expect(label().props.children).toBe("已开启");
  expect(draw().some(el => el.type === "input")).toBe(false);
  await click("通用 Webhook");
  expect(draw().find(el => el.type === "input")?.props.value).toBe("");
  state.pushClear.mockResolvedValueOnce({ success: true });
  await click("清除");
  expect(label().props.children).toBe("未连接");
  expect(state.refresh).toHaveBeenCalledTimes(2);
  expect(channels[0]!.saved).toBe(false);
});

describe("daily patrol edits", () => {
  it.each(["rejected", "exception"])("preserves the schedule and editable minute after a %s save", async failure => {
    const form = editor(["06:00", "21:30"]);
    if (failure === "exception") state.save.mockRejectedValueOnce(Error("private details"));
    else state.save.mockResolvedValueOnce({ success: false, message: "没有保存" });
    form.click("添加时间");
    form.change("小时", "23");
    form.change("分钟", "59");
    expect(state.save).not.toHaveBeenCalled();
    await form.click("保存");
    expect(state.save).toHaveBeenCalledExactlyOnceWith(["06:00", "21:30", "23:59"], "first");
    expect(form.times()).toEqual(["06:00", "21:30"]);
    expect(form.has("分钟")).toBe(true);
    expect(form.error()).toBeTruthy();
    expect(JSON.stringify(form.error())).not.toContain("private details");
    expect(state.refresh).not.toHaveBeenCalled();
    state.save.mockResolvedValueOnce({ success: true, revision: "second" });
    await form.click("重试");
    expect(form.times()).toEqual(["06:00", "21:30", "23:59"]);
    expect(form.has("分钟")).toBe(false);
    expect(state.refresh).toHaveBeenCalledOnce();
  });

  it("edits to the minute, wraps hour and minute independently and prevents duplicates, a seventh slot or an empty list", async () => {
    const form = editor(["00:00", "04:00", "10:30", "17:30", "21:00", "23:59"]);
    expect(form.has("添加时间")).toBe(false);
    form.click("调整 00:00");
    form.click("减少小时");
    form.click("减少分钟");
    expect(form.disabled("保存")).toBe(true);
    form.click("增加分钟");
    state.save.mockResolvedValueOnce({ success: true, revision: "b" });
    await form.click("保存");
    expect(form.times()).toEqual(["04:00", "10:30", "17:30", "21:00", "23:00", "23:59"]);
    expect(state.save).toHaveBeenCalledTimes(1);
    form.click("调整 23:59");
    state.save.mockResolvedValueOnce({ success: true, revision: "c" });
    await form.click("移除");
    expect(form.times()).toHaveLength(5);
    expect(form.has("添加时间")).toBe(true);
    form.update(["23:59"], "d");
    form.click("调整 23:59");
    expect(form.disabled("移除")).toBe(true);
    form.click("取消");
    expect(state.save).toHaveBeenCalledTimes(2);
  });

  it("requires preset confirmation, restores the exact previous schedule and invalidates undo on revision change", async () => {
    const previous = ["00:00", "04:03", "08:23", "23:59"];
    const form = editor(previous);
    form.click("早晚各一次");
    form.click("取消");
    expect(state.save).not.toHaveBeenCalled();
    form.click("早晚各一次");
    state.save.mockResolvedValueOnce({ success: true, revision: "preset" });
    await form.click("应用预设");
    expect(state.save).toHaveBeenCalledExactlyOnceWith(["06:00", "21:00"], "first");
    form.update(["06:00", "21:00"], "preset");
    state.save.mockResolvedValueOnce({ success: true, revision: "undo" });
    await form.click("撤销");
    expect(state.save).toHaveBeenLastCalledWith(previous, "preset");
    expect(form.times()).toEqual(previous);
    form.click("早晚各一次");
    form.change("选择预设", "2");
    state.save.mockResolvedValueOnce({ success: true, revision: "preset2" });
    await form.click("应用预设");
    expect(form.has("撤销")).toBe(true);
    form.update(["06:00","12:30","21:00"], "other-device");
    expect(form.has("撤销")).toBe(false);
    expect(state.save).toHaveBeenCalledTimes(3);
  });
});

describe("repeated same-fragment anchor activation", () => {
  it("reopens the source editor from the same fragment, preserving modified clicks and restoration", () => {
    class MockElement {}
    class MockRow extends MockElement {
      dataset = { settingsOpen: "pending" };
      click = vi.fn();
      parentElement: HTMLElement | null = null;
      scrollIntoView = vi.fn();
      focus = vi.fn();
      tabIndex = -1;
      querySelector() { return null; }
      hasAttribute() { return false; }
      contains(node: unknown) { return node === this; }
    }
    const ancestor = new MockRow();
    const target = new MockRow();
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
      HTMLDetailsElement: class extends MockElement {},
      window: { location: { hash: "#source-list" }, history: { replaceState: vi.fn() } },
      document: {
        getElementById: (id: string) => (id === "settings-panel-drives" ? panel : id === "source-list" ? target : null),
      },
    });
    try {
      expect(revealSettingsHash(panel, "#source-list")).toBe(false);
      expect(target.click).not.toHaveBeenCalled();
      target.dataset.settingsOpen = "ready";
      expect(revealSettingsHash(panel, "#source-list")).toBe(true);
      expect(target.click).toHaveBeenCalledOnce();
      expect(ancestor.click).not.toHaveBeenCalled();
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

      // Arrived at #source-list (resolves to drives panel), closed, then clicked again
      target.click.mockClear();
      ancestor.click.mockClear();
      target.scrollIntoView.mockClear();
      const firstClick = makeAnchorEvent("#source-list");
      const first = drawContent();
      expect(first.drivesHidden).toBe(false);
      first.onClick(firstClick);
      expect(target.click).toHaveBeenCalledOnce();
      expect(ancestor.click).not.toHaveBeenCalled();
      expect(target.scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: "start" });
      expect(firstClick.preventDefault).toHaveBeenCalledTimes(1);

      // Second close + repeated same-hash click still reopens
      target.click.mockClear();
      target.scrollIntoView.mockClear();
      const secondClick = makeAnchorEvent("#source-list");
      drawContent().onClick(secondClick);
      expect(target.click).toHaveBeenCalledOnce();
      expect(target.scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: "start" });
      expect(secondClick.preventDefault).toHaveBeenCalledTimes(1);

      // Modified click is left to the browser
      target.click.mockClear();
      target.scrollIntoView.mockClear();
      const ctrlClick = makeAnchorEvent("#source-list", { ctrlKey: true });
      drawContent().onClick(ctrlClick);
      expect(target.click).not.toHaveBeenCalled();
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
