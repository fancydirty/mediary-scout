import { readFileSync } from "node:fs";
import { parse as parseCss } from "postcss";
import * as React from "react";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { PlaybackPreferences, PlaybackPreview } from "./playback-preferences";
import type { WebPlaybackPreferences } from "../../lib/web-playback-preferences";
import { Picker, Segments } from "./companion-ui";
import { Switch } from "../ui/switch";

const actions = vi.hoisted(() => ({ autoplay: vi.fn() }));
vi.mock("react", async load => ({ ...await load<typeof import("react")>() }));
vi.mock("../../app/actions", () => ({ saveDesktopAutoplayAction: actions.autoplay }));

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

it("renders the owned widescreen scene and all 84 combinations of speed, subtitle language and size", () => {
  const labels = { preferred: "跟随影片", zh: "中文优先", hans: "简体中文优先", hant: "繁体中文优先",
    bilingual: "双语优先", embedded: "内嵌优先", off: "默认关闭" };
  for (const subtitles of Object.keys(labels) as WebPlaybackPreferences["subtitles"][]) {
    for (const subtitleSize of ["sm", "md", "lg"] as const) for (const speed of [1, 1.25, 1.5, 2] as const) {
      const html = renderToStaticMarkup(createElement(PlaybackPreview, { prefs: { speed, subtitleSize, subtitles, autoplayNext: true } }));
      expect(html).toContain('src="/cinema-sky.avif"');
      expect(html).toContain('data-size="' + subtitleSize + '"');
      expect(html).toContain(speed + "×");
      expect(html).toContain(labels[subtitles]);
      expect(html).toContain(({ sm: "小", md: "标准", lg: "大" })[subtitleSize]);
      expect(html.includes('lang="en"')).toBe(subtitles === "bilingual");
      expect(html.includes("風起時")).toBe(subtitles === "hant");
      expect(html.includes("<span>")).toBe(subtitles !== "off");
    }
  }
  const css = readFileSync(new URL("../../app/settings/preferences.css", import.meta.url), "utf8");
  for (const value of ["min-height: 177px", "min-height: 148px", "border-radius: 17px", "object-position: 50% 41%",
    "font-size: .73em"]) expect(css).toContain(value);
});

it.each([390, 1440])("keeps each playback size at its actual pixel setting at %ipx", width => {
  const sheet = parseCss(readFileSync(new URL("../../app/settings/preferences.css", import.meta.url), "utf8"));
  const fonts = new Map<string, string>();
  sheet.walkRules(rule => {
    const query = rule.parent;
    if (query?.type === "atrule" && "params" in query && typeof query.params === "string" &&
      width > Number(/max-width:\s*(\d+)px/.exec(query.params)?.[1] ?? Infinity)) return;
    rule.walkDecls("font-size", d => { fonts.set(rule.selector, d.value); });
  });
  const normal = fonts.get(".playback-preview span");
  expect([fonts.get(".playback-preview[data-size=sm] span"), normal,
    fonts.get(".playback-preview[data-size=lg] span")]).toEqual(["15px", "20px", "24px"]);
});

function flatten(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(flatten);
  if (!isValidElement<Record<string, ReactNode>>(node)) return [];
  return [node, ...flatten(node.props.children)];
}

function controls(desktop: boolean) {
  let cursor = 0, effect: (() => void) | undefined, pending: Promise<void> | undefined;
  const state: unknown[] = [];
  vi.spyOn(React, "useState").mockImplementation((value?: unknown) => {
    const i = cursor++;
    if (!(i in state)) state[i] = value;
    return [state[i], (v: unknown) => { state[i] = v; }];
  });
  vi.spyOn(React, "useEffect").mockImplementation(run => { effect = run; });
  vi.spyOn(React, "useTransition").mockImplementation(() => [false, run => { pending = Promise.resolve(run()).then(() => {}); }]);
  const draw = () => {
    cursor = 0;
    return flatten(PlaybackPreferences({ desktop, autoplayNext: true }));
  };
  draw();
  effect!();
  return {
    draw,
    async change(label: string, value: boolean | string) {
      const control = draw().find(n => n.props.label === label || n.props["aria-label"] === label);
      if (!control) throw Error("Missing control " + label);
      const handler = control.props.onChange ?? control.props.onCheckedChange;
      (handler as (v: string | boolean) => void)(value);
      await pending;
    },
    preview() { return draw().find(n => n.type === PlaybackPreview)?.props.prefs; },
  };
}

it.each([false, true])("keeps settings changes in the correct store, restores a failed change, desktop=%s", async desktop => {
  let record = "{}";
  const storage = { getItem: vi.fn(() => record), setItem: vi.fn((_key: string, value: string) => { record = value; }) };
  const prefs = { speed: 1, subtitles: "preferred", subtitleSize: "md", openAtLogin: false, keepRunning: true };
  const bridge = { getDevicePreferences: vi.fn(async () => prefs), isMpvAvailable: vi.fn(async () => ({ available: true })),
    setDevicePreference: vi.fn(async (key: string, value: unknown) => Object.assign(prefs, { [key]: value })) };
  vi.stubGlobal("window", { localStorage: storage, mediaryDesktop: bridge });
  actions.autoplay.mockResolvedValue({ success: true });
  const editor = controls(desktop);
  await vi.waitFor(() => expect(editor.preview()).toMatchObject({ speed: 1 }));
  expect(editor.draw().filter(n => n.type === Segments)).toHaveLength(2);
  expect(editor.draw().filter(n => n.type === Picker)).toHaveLength(1);
  expect(editor.draw().filter(n => n.type === Switch)).toHaveLength(desktop ? 3 : 1);
  expect(editor.draw().some(n => n.type === "select" || n.props.name === "海报与剧集资料")).toBe(false);
  await editor.change("默认倍速", "1.5");
  await editor.change("字幕偏好", "bilingual");
  await editor.change("字幕大小", "lg");
  await editor.change("自动播放下一集", false);
  expect(editor.preview()).toMatchObject({ speed: 1.5, subtitles: "bilingual", subtitleSize: "lg", autoplayNext: false });
  if (desktop) {
    await editor.change("登录系统时启动巡影", true);
    await editor.change("关闭窗口后继续运行", false);
    expect(bridge.setDevicePreference).toHaveBeenCalledTimes(5);
    expect(actions.autoplay).toHaveBeenCalledExactlyOnceWith(false);
    expect(storage.setItem).not.toHaveBeenCalled();
    bridge.setDevicePreference.mockRejectedValueOnce(Error("unavailable"));
  } else {
    expect(actions.autoplay).not.toHaveBeenCalled();
    expect(bridge.getDevicePreferences).not.toHaveBeenCalled();
    expect(bridge.setDevicePreference).not.toHaveBeenCalled();
    expect(JSON.parse(record)).toMatchObject({ speed: 1.5, subtitles: "bilingual", size: "lg", autoplayNext: false });
    storage.setItem.mockImplementationOnce(() => { throw Error("denied"); });
  }
  await editor.change("默认倍速", "2");
  expect(editor.preview()).toMatchObject({ speed: 1.5 });
  expect(editor.draw().some(n => n.props.role === "alert")).toBe(true);
});
