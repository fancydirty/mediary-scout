import * as React from "react";
import type { DesktopUpdateState } from "../../../desktop/src/update-check";
import { createElement, isValidElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { UpdateView } from "../../lib/update-state";
import type { UpdaterStatus } from "../../lib/updater-client";
import { PUBLIC_RELEASE_NOTES_PAGE } from "../../lib/release-version";
import { DesktopUpdatePill, DesktopUpdateProvider, resolveDesktopUpdateView } from "../desktop-update";
import { nextPollStep } from "./update-actions";
import { ReleaseBlock, ReleaseNotesContent, UpdateTab } from "./update-section";

vi.mock("react", async load => ({ ...await load<typeof import("react")>() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));

describe("ReleaseBlock", () => {
  it("gives every note a unique key, even when two notes share the same text", () => {
    const block = ReleaseBlock({
      release: {
        tag: "v2026.10.02",
        date: "2026-10-02",
        commit: "c".repeat(40),
        isCurrent: false,
        notes: [
          { kind: "fix", text: "修复 123 云盘的问题" },
          { kind: "fix", text: "修复 123 云盘的问题" },
        ],
      },
    });
    const list = (block.props as { children: ReactElement[] }).children.find(
      (child) => isValidElement(child) && child.type === "ul",
    ) as ReactElement<{ children: ReactElement[] }>;
    const keys = list.props.children.map((item) => item.key);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
  });
});

const view = (overrides: Partial<UpdateView>): UpdateView => ({
  current: { label: "v2026.09.28", tag: "v2026.09.28" },
  available: null,
  status: "latest",
  releases: [],
  updater: null,
  updaterInstalled: false,
  download: null,
  ...overrides,
});
const newer = { tag: "v2026.10.02", date: "2026-10-02", commit: "c".repeat(40), notes: [] };
const DMG = "https://github.com/fancydirty/mediary-scout/releases/download/v2026.10.02/a.dmg";
const render = (props: {
  view: UpdateView;
  desktop: boolean;
  platform?: "macos" | "windows" | null;
  autoUpdate?: { enabled: boolean; time: string; paused?: boolean };
}) =>
  renderToStaticMarkup(createElement(UpdateTab, { autoUpdate: { enabled: false, time: "04:00" }, ...props }));

describe("UpdateTab on desktop", () => {
  it("offers a one-click download of this platform's installer, and says how to install it", () => {
    const html = render({ desktop: true, view: view({ available: newer, status: "available", download: { url: DMG, file: "dmg" } }) });
    expect(html).toContain(`href="${DMG}"`);
    expect(html).toContain("下载 DMG");
    expect(html).not.toContain('target="_blank"');
    expect(html).toContain("先从菜单栏图标退出巡影，再把新版拖进「应用程序」替换");
  });

  it("says what the Windows installer does", () => {
    const html = render({
      desktop: true,
      view: view({ available: newer, status: "available", download: { url: DMG.replace(".dmg", ".exe"), file: "exe" } }),
    });
    expect(html).toContain("下载后运行安装包，它会先关掉正在运行的巡影再安装");
    expect(html).toContain("Windows 安装包尚未签名，请手动下载");
    expect(html).toContain("下载 EXE");
    expect(html).not.toContain("重启并完成更新");
  });

  it("shows nothing extra when already on the newest release", () => {
    const html = render({ desktop: true, view: view({}) });
    expect(html).not.toMatch(/下载 (DMG|EXE)/);
    expect(html).not.toContain("releases/latest");
  });

  it("P5.7 offers an installer directly when the version cannot be determined", () => {
    for (const status of ["offline", "unknown"] as const) {
      const macHtml = render({ desktop: true, platform: "macos", view: view({ status }) });
      expect(macHtml).toContain("https://updates.mediaryscout.app/desktop/Mediary-Scout-macOS-arm64.dmg");
      expect(macHtml).not.toMatch(/releases\/latest|查看发布页|target="_blank"/);

      const winHtml = render({ desktop: true, platform: "windows", view: view({ status }) });
      expect(winHtml).toContain("https://updates.mediaryscout.app/desktop/Mediary-Scout-Windows-x64.exe");
      expect(winHtml).not.toMatch(/releases\/latest|查看发布页|target="_blank"/);

      const linuxHtml = render({ desktop: true, platform: null, view: view({ status }) });
      expect(linuxHtml).not.toMatch(/下载 (DMG|EXE)|releases\/latest|查看发布页/);
    }
  });

  it("never shows the desktop download on a Docker instance", () => {
    const html = render({ desktop: false, view: view({ available: newer, status: "available" }) });
    expect(html).not.toMatch(/下载 (DMG|EXE)/);
    expect(html).not.toContain("releases/latest");
  });

  it("prioritizes error state over stale SSR tag and hides unverified DMG instructions", () => {
    const errVm = resolveDesktopUpdateView({
      state: { status: "error", canRestartToUpdate: false },
      status: "available",
      tag: "v2026.10.02",
      download: { url: DMG, file: "dmg" },
    });
    expect(errVm.message).toBe("检查更新失败，请稍后重试。");
    expect(errVm.asset).toBeNull();
    expect(errVm.checkLabel).toBe("重新检查");

    const verifyVm = resolveDesktopUpdateView({
      state: { status: "manual", reason: "verification", tag: "v2026.10.02", canRestartToUpdate: false },
      status: "available",
      tag: "v2026.10.02",
      download: { url: DMG, file: "dmg" },
    });
    expect(verifyVm.message).toBe("安装包安全签名校验未通过，已拦截自动更新。");
    expect(verifyVm.asset).toBeNull();
    expect(verifyVm.showFallbackLink).toBe(false);
    expect(verifyVm.checkLabel).toBe("重新检查");

    const downloadVm = resolveDesktopUpdateView({
      state: { status: "manual", reason: "download", tag: "v2026.10.02", download: { url: DMG, file: "dmg" }, canRestartToUpdate: false },
      status: "available",
      tag: "v2026.10.02",
      download: { url: DMG, file: "dmg" },
    });
    expect(downloadVm.message).toBe("后台下载失败，请重新检查或手动下载安装包。");
    expect(downloadVm.asset).toEqual({ url: DMG, file: "dmg" });
    expect(downloadVm.checkLabel).toBe("检查更新");

    const manyReleases = Array.from({ length: 11 }, (_, i) => ({
      tag: `v2026.10.${String(11 - i).padStart(2, "0")}`,
      date: `2026-10-${String(11 - i).padStart(2, "0")}`,
      commit: "c".repeat(40),
      isCurrent: i === 0,
      notes: [],
    }));
    const first = render({ desktop: false, view: view({ releases: manyReleases }) });
    expect(first).toContain("更新日志");
    expect(first).not.toContain(manyReleases[6]!.tag);
    expect(first).not.toMatch(/<details|m2-card|升级预检/);
    const opened = renderToStaticMarkup(createElement(ReleaseNotesContent, { releases: manyReleases }));
    expect(opened).toContain(`href="${PUBLIC_RELEASE_NOTES_PAGE}"`);
    expect(opened).toContain(manyReleases[6]!.tag);
  });
});

const FINISHED = "2026-10-02T20:00:00.000Z";
// The button itself; the auto-update note also names 「立即更新」.
const UPDATE_BUTTON = ">立即更新</button>";

function updater(overrides: Partial<UpdaterStatus>): UpdaterStatus {
  return {
    phase: "idle",
    targetTag: null,
    fromCommit: null,
    startedAt: null,
    finishedAt: null,
    message: "",
    logTail: "",
    ...overrides,
  };
}

function shanghai(iso: string): string {
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(iso));
}

describe("UpdateTab one-click update", () => {
  it("shows progress while an update is active even when no newer release is offered", () => {
    const html = render({
      desktop: false,
      view: view({
        available: null,
        status: "latest",
        updater: updater({ phase: "verifying", message: "正在检查新版本是否正常。" }),
      }),
    });
    expect(html).toContain("正在检查新版本是否正常。");
    expect(html).toContain('role="progressbar"');
    expect(html).not.toContain(UPDATE_BUTTON);
    expect(html).not.toContain("检查更新");
  });

  it("offers 立即更新 only on Docker, with an updater and a newer release, and not while one is running", () => {
    const ready = view({ available: newer, status: "available", updater: updater({ phase: "idle" }) });
    expect(render({ desktop: false, view: ready })).toContain(UPDATE_BUTTON);
    const building = render({
      desktop: false,
      view: view({
        available: newer,
        status: "available",
        updater: updater({ phase: "building", message: "正在构建新版本，构建期间一切照常。" }),
      }),
    });
    expect(building).toContain("正在构建新版本，构建期间一切照常。");
    expect(building).not.toContain(UPDATE_BUTTON);
    expect(render({ desktop: false, view: view({ updater: updater({ phase: "idle" }) }) })).not.toContain(UPDATE_BUTTON);
    expect(render({ desktop: true, view: { ...ready, download: { url: DMG, file: "dmg" } } })).not.toContain(UPDATE_BUTTON);
  });

  it("says the updater is not answering, without the migration command, when it is installed", () => {
    const html = render({ view: view({ available: newer, status: "available", updaterInstalled: true }), desktop: false });
    expect(html).toContain("更新助手暂时没有回应，稍后刷新再试。");
    expect(html).not.toContain("一键更新需要先完成一次手动升级");
    expect(html).not.toContain("./scripts/deploy.sh");
    expect(html).not.toContain(UPDATE_BUTTON);
  });

  it("tells a Docker instance with no updater to run deploy.sh once", () => {
    const html = render({ desktop: false, view: view({ available: newer, status: "available" }) });
    expect(html).toContain("一键更新需要先完成一次手动升级。在部署目录运行：");
    expect(html).toContain("./scripts/deploy.sh");
    expect(html).toContain("复制");
    expect(html).not.toContain("git pull");
    expect(html).not.toContain(UPDATE_BUTTON);
  });

  it("does not offer 立即更新 after a failed rollback, only the recovery message", () => {
    const html = render({
      desktop: false,
      view: view({
        available: newer,
        status: "available",
        updaterInstalled: true,
        updater: updater({
          phase: "failed",
          message: "新版本没通过自检，自动回退也没成功。请在部署目录运行 ./scripts/deploy.sh 恢复。",
          needsManualRecovery: true,
          finishedAt: FINISHED,
        }),
      }),
    });
    expect(html).not.toContain(UPDATE_BUTTON);
    expect(html).toContain("自动回退也没成功");
  });

  it("does not offer 立即更新 while the deploy folder was changed by hand, only the reason", () => {
    const html = render({
      desktop: false,
      view: view({
        available: newer,
        status: "available",
        updaterInstalled: true,
        updater: updater({
          phase: "failed",
          message: "更新被中断了，之后部署目录被人手动换过版本，更新助手没有再改动它。请在部署目录运行 ./scripts/deploy.sh，跑起来之后就能再更新。",
          servingUnknown: true,
          finishedAt: FINISHED,
        }),
      }),
    });
    expect(html).not.toContain(UPDATE_BUTTON);
    expect(html).toContain("被人手动换过版本");
  });

  it("shows an amber failure line and the log tail", () => {
    for (const phase of ["rolled_back", "failed"] as const) {
      const html = render({
        desktop: false,
        view: view({
          updater: updater({ phase, message: "失败说明", logTail: "line-from-log", finishedAt: FINISHED }),
        }),
      });
      expect(html).toContain('data-tone="warn"');
      expect(html).toContain("失败说明");
      expect(html).toContain("查看详情");
      expect(html).not.toContain("line-from-log");
    }
  });

  it("shows when the last update finished and how it ended", () => {
    const done = render({
      desktop: false,
      view: view({ updater: updater({ phase: "done", finishedAt: FINISHED, message: "更新完成。" }) }),
    });
    expect(done).toContain(`上次更新：${shanghai(FINISHED)} · 成功`);
    const rolled = render({
      desktop: false,
      view: view({ updater: updater({ phase: "rolled_back", finishedAt: FINISHED, message: "已回滚" }) }),
    });
    expect(rolled).toContain(`上次更新：${shanghai(FINISHED)} · 已回滚`);
    const failed = render({
      desktop: false,
      view: view({ updater: updater({ phase: "failed", finishedAt: FINISHED, message: "没成功" }) }),
    });
    expect(failed).toContain(`上次更新：${shanghai(FINISHED)} · 没成功`);
  });

  it("offers 检查更新 on Docker when already up to date", () => {
    const html = render({ desktop: false, view: view({}) });
    expect(html).toContain("已是最新");
    expect(html).toContain("检查更新");
    expect(html).not.toContain(UPDATE_BUTTON);
    expect(html).not.toContain("./scripts/deploy.sh");
  });

  it("renders unknown status as quiet muted text instead of a pill badge", () => {
    const html = render({ desktop: false, view: view({ status: "unknown" }) });
    expect(html).toContain("无法确认是否最新");
    expect(html).not.toContain('<span class="m2-badge">无法确认是否最新</span>');
  });

  it("leaves the desktop branch without the Docker update controls", () => {
    const html = render({
      desktop: true,
      view: view({
        available: newer,
        status: "available",
        download: { url: DMG, file: "dmg" },
        updater: updater({ phase: "idle", finishedAt: FINISHED }),
      }),
    });
    expect(html).toContain("下载 DMG");
    expect(html).not.toContain('target="_blank"');
    expect(html).toContain("先从菜单栏图标退出巡影，再把新版拖进「应用程序」替换");
    expect(html).not.toContain(UPDATE_BUTTON);
    expect(html).not.toContain("检查更新");
    expect(html).not.toContain("./scripts/deploy.sh");
    expect(html).not.toContain("上次更新");
  });
});

describe("nextPollStep", () => {
  const status = (phase: UpdaterStatus["phase"]): UpdaterStatus => ({
    phase,
    targetTag: "v2026.10.02",
    fromCommit: null,
    startedAt: null,
    finishedAt: null,
    message: "",
    logTail: "",
  });
  it("keeps waiting when the updater does not answer, instead of dropping the progress", () => {
    expect(nextPollStep(null, false)).toBe("wait");
    expect(nextPollStep(null, true)).toBe("wait");
  });
  it("reloads once the update is over, or once the page came back after being down", () => {
    expect(nextPollStep(status("done"), false)).toBe("reload");
    expect(nextPollStep(status("rolled_back"), false)).toBe("reload");
    expect(nextPollStep(status("verifying"), true)).toBe("reload");
  });
  it("shows the new step while the update runs", () => {
    expect(nextPollStep(status("building"), false)).toBe("show");
  });
});

describe("UpdateTab auto-update switch", () => {
  const withUpdater = view({ updater: updater({ phase: "idle" }), updaterInstalled: true });

  it("shows the switch and the hour on Docker when the updater is installed", () => {
    const html = render({ desktop: false, view: withUpdater, autoUpdate: { enabled: true, time: "13:00" } });
    expect(html).toContain("每日自动更新");
    expect(html).toContain('role="switch"');
    expect(html).toMatch(/role="switch"[^>]*aria-checked="true"|aria-checked="true"[^>]*role="switch"/);
    expect(html).not.toContain("<select");
    expect(html).toContain("13:00");
    expect(html).toContain("有获取任务在进行时会等它结束");
    expect(html).toContain("连续两次");
  });

  it("shows it switched off, at the saved hour", () => {
    const html = render({ desktop: false, view: withUpdater, autoUpdate: { enabled: false, time: "04:00" } });
    expect(html).toContain('role="switch"');
    expect(html).toMatch(/role="switch"[^>]*aria-checked="false"|aria-checked="false"[^>]*role="switch"/);
    expect(html).not.toContain("检查时间");
  });

  it("shows it even while an update is running or after a failed one", () => {
    for (const phase of ["building", "failed", "rolled_back", "done"] as const) {
      const html = render({ desktop: false, view: view({ updater: updater({ phase }), updaterInstalled: true }) });
      expect(html).toContain("每日自动更新");
    }
  });

  it("is not there on desktop, without an updater, or in the old-compose migration state", () => {
    expect(render({ desktop: true, view: withUpdater })).not.toContain("每日自动更新");
    expect(render({ desktop: false, view: view({}) })).not.toContain("每日自动更新");
    expect(render({ desktop: false, view: view({ available: newer, status: "available" }) })).not.toContain("每日自动更新");
  });

  it("is there when the updater is installed but did not answer just now", () => {
    const html = render({ desktop: false, view: view({ available: newer, status: "available", updaterInstalled: true }) });
    expect(html).toContain("每日自动更新");
  });
});

it("puts the current build in one release banner before the changelog, without a wizard, sidebar or permanent log", () => {
  for (const desktop of [true, false]) {
    const html = render({ desktop, view: view({ updaterInstalled: true, updater: updater({ phase: "idle" }) }) });
    expect(html).toContain("system-release");
    expect(html.indexOf("system-release")).toBeLessThan(html.indexOf("更新日志"));
    expect(html).not.toMatch(/m2-card|<select|<details|升级预检|升级向导|左侧栏/);
  }
});

it("never advertises restart without the new verified-update IPC capability", () => {
  const input = { state: { status: "ready" as const, tag: "v2026.10.02", canRestartToUpdate: true },
    status: "available" as const, tag: "v2026.10.02", download: null };
  expect(resolveDesktopUpdateView(input).ready).toBe(false);
  expect(resolveDesktopUpdateView({ ...input, restartSupported: true }).ready).toBe(true);
});

it("shows pause and direct recovery for the failing release while blocking the pending-restore state", () => {
  const paused = render({ desktop: false, view: view({ updaterInstalled: true, updater: updater({ phase: "rolled_back" }), available: newer }),
    autoUpdate: { enabled: true, time: "04:00", paused: true } });
  expect(paused).toContain("此版本已暂停自动更新");
  expect(paused).toContain(UPDATE_BUTTON);
  expect(paused).toContain("点「立即更新」重试并恢复");
  const pausedUnavailable = render({ desktop: false, view: view({ updaterInstalled: true, updater: null, available: newer }),
    autoUpdate: { enabled: true, time: "04:00", paused: true } });
  expect(pausedUnavailable).toContain("此版本已暂停自动更新");
  expect(pausedUnavailable).not.toContain("点「立即更新」重试并恢复");
  const recovering = render({ desktop: false, view: view({ updaterInstalled: true, updater: updater({ pendingRestore: true }), available: newer }) });
  expect(recovering).not.toContain(UPDATE_BUTTON);
  expect(recovering).toContain("等待恢复");
  const recoveringPaused = render({ desktop: false, view: view({ updaterInstalled: true, updater: updater({ pendingRestore: true }), available: newer }),
    autoUpdate: { enabled: true, time: "04:00", paused: true } });
  expect(recoveringPaused).not.toContain("点「立即更新」重试并恢复");
});

it("keeps a direct installer link alongside retry when a desktop update check fails", async () => {
  const bridge = {
    isDesktop: true, supportsVerifiedUpdates: true,
    onDesktopUpdateState: vi.fn(() => () => undefined),
    getDesktopUpdateState: vi.fn(async () => ({ status: "error" as const, canRestartToUpdate: false })),
    applyDesktopUpdate: vi.fn(), checkDesktopUpdate: vi.fn(),
    getDevicePreferences: vi.fn(async () => ({ autoDownloadUpdates: true })),
    setDevicePreference: vi.fn(),
  };
  let cursor = 0;
  const slots: unknown[] = [];
  const refs: React.RefObject<unknown>[] = [];
  let init!: React.EffectCallback;
  const draw = () => {
    cursor = 0;
    return DesktopUpdateProvider({
      children: createElement(UpdateTab, {
        desktop: true,
        platform: "macos",
        view: view({ status: "offline" }),
        autoUpdate: { enabled: false, time: "04:00" },
      }),
    });
  };
  vi.stubGlobal("window", { mediaryDesktop: bridge });
  try {
    vi.spyOn(React, "useEffect").mockImplementation(effect => { init = effect; });
    vi.spyOn(React, "useRef").mockImplementation(value => refs[cursor++] ??= { current: value });
    vi.spyOn(React, "useState").mockImplementation((initial?: unknown) => {
      const i = cursor++;
      if (!(i in slots)) slots[i] = initial;
      return [slots[i], (v: unknown) => { slots[i] = v; }];
    });
    draw();
    const cleanup = init();
    await Promise.resolve();
    const source = draw();
    vi.restoreAllMocks();
    const html = renderToStaticMarkup(source);
    expect(html).toContain("重新检查");
    expect(html).toContain("https://updates.mediaryscout.app/desktop/");
    expect(html).not.toMatch(/查看发布页|releases\/latest|target="_blank"/);
    if (typeof cleanup === "function") cleanup();
  } finally { vi.unstubAllGlobals(); vi.restoreAllMocks(); }
});

it.each([true, false])("shares a verified update across the shell and settings, ignoring a stale read (IPC %s)", async supported => {
  let announce!: (value: DesktopUpdateState) => void;
  let resolveRead!: (value: DesktopUpdateState) => void;
  const unsubscribe = vi.fn();
  const bridge = {
    isDesktop: true, supportsVerifiedUpdates: supported,
    onDesktopUpdateState: vi.fn((callback: typeof announce) => { announce = callback; return unsubscribe; }),
    getDesktopUpdateState: vi.fn(() => new Promise<DesktopUpdateState>(done => { resolveRead = done; })),
    applyDesktopUpdate: vi.fn(), checkDesktopUpdate: vi.fn(),
    getDevicePreferences: vi.fn(async () => ({ autoDownloadUpdates: true })),
    setDevicePreference: vi.fn(async (_key: string, autoDownloadUpdates: boolean) => ({ autoDownloadUpdates })),
  };
  const children = createElement(React.Fragment, null, createElement(DesktopUpdatePill),
    createElement(UpdateTab, { desktop: true, view: view({}), autoUpdate: { enabled: false, time: "04:00" } }));
  let cursor = 0;
  const slots: unknown[] = [];
  const refs: React.RefObject<unknown>[] = [];
  let init!: React.EffectCallback;
  const draw = () => { cursor = 0; return DesktopUpdateProvider({ children }); };
  vi.stubGlobal("window", { mediaryDesktop: bridge });
  try {
    vi.spyOn(React, "useEffect").mockImplementation(effect => { init = effect; });
    vi.spyOn(React, "useRef").mockImplementation(value => refs[cursor++] ??= { current: value });
    vi.spyOn(React, "useState").mockImplementation((initial?: unknown) => {
      const i = cursor++;
      if (!(i in slots)) slots[i] = initial;
      return [slots[i], (v: unknown) => { slots[i] = v; }];
    });
    draw();
    const cleanup = init();
    announce({ status: "ready", tag: newer.tag, canRestartToUpdate: true });
    resolveRead({ status: "checking", canRestartToUpdate: false });
    await Promise.resolve();
    const source = draw();
    expect(source.props.value.ready).toBe(supported);
    if (supported) {
      await source.props.value.save(false);
      expect(bridge.setDevicePreference).toHaveBeenCalledExactlyOnceWith("autoDownloadUpdates", false);
      expect(draw().props.value.automatic).toBe(false);
    }
    vi.restoreAllMocks();
    const html = renderToStaticMarkup(source);
    expect(html.includes("新版本已就绪 · 重启更新")).toBe(supported);
    expect(html.includes("重启并完成更新")).toBe(supported);
    expect(html.includes("自动下载已验证的更新")).toBe(supported);
    expect(bridge.onDesktopUpdateState).toHaveBeenCalledOnce();
    if (typeof cleanup === "function") cleanup();
    expect(unsubscribe).toHaveBeenCalledOnce();
  } finally { vi.unstubAllGlobals(); vi.restoreAllMocks(); }
});
