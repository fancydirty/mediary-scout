import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canShallowSettingsHashNav, restoreSettingsPosition, SettingsTabs } from "./settings-tabs";

const nav = vi.hoisted(() => ({
  pathname: "/settings",
  search: "tab=sync",
  onTablistKeyDown: undefined as ((event: React.KeyboardEvent<HTMLDivElement>) => void) | undefined,
}));
vi.mock("next/navigation", () => ({
  usePathname: () => nav.pathname,
  useSearchParams: () => new URLSearchParams(nav.search),
}));
vi.mock("../lib/use-is-desktop", () => ({ useIsDesktop: () => true }));
vi.mock("react/jsx-dev-runtime", async load => {
  const actual = await load<typeof import("react/jsx-dev-runtime")>();
  const jsxDEV: typeof actual.jsxDEV = (type, props, key, isStatic, source, self) => {
    const rec = props as Record<string, unknown> | null;
    if (rec?.role === "tablist" && typeof rec.onKeyDown === "function") {
      nav.onTablistKeyDown = rec.onKeyDown as typeof nav.onTablistKeyDown;
    }
    return actual.jsxDEV(type, props, key, isStatic, source, self);
  };
  return { ...actual, jsxDEV };
});
vi.mock("react/jsx-runtime", async load => {
  const actual = await load<typeof import("react/jsx-runtime")>();
  const capture = (props: unknown) => {
    const rec = props as Record<string, unknown> | null;
    if (rec?.role === "tablist" && typeof rec.onKeyDown === "function") {
      nav.onTablistKeyDown = rec.onKeyDown as typeof nav.onTablistKeyDown;
    }
  };
  const jsx: typeof actual.jsx = (type, props, key) => { capture(props); return actual.jsx(type, props, key); };
  const jsxs: typeof actual.jsxs = (type, props, key) => { capture(props); return actual.jsxs(type, props, key); };
  return { ...actual, jsx, jsxs };
});

afterEach(() => {
  nav.onTablistKeyDown = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function fakePanel(opts: { scrollHeight?: number; innerHeight?: number; elements?: Map<string, HTMLElement> } = {}) {
  const scrollTo = vi.fn();
  const elements = opts.elements ?? new Map<string, HTMLElement>();
  const doc = {
    getElementById: (id: string) => elements.get(id) ?? null,
    documentElement: { scrollHeight: opts.scrollHeight ?? 900 },
    defaultView: { innerHeight: opts.innerHeight ?? 900, scrollTo },
  } as unknown as Document;
  const panel = {
    ownerDocument: doc,
    contains: (el: HTMLElement) => [...elements.values()].includes(el),
  } as unknown as HTMLElement;
  return { panel, scrollTo, elements, doc };
}

describe("SettingsTabs restoration and keyboard visibility", () => {
  it("keeps Back restoration pending until a delayed target mounts and page height grows", () => {
    const target = { focus: vi.fn(), scrollIntoView: vi.fn(), tabIndex: 0, hasAttribute: () => true } as unknown as HTMLElement;
    const { panel, scrollTo, elements, doc } = fakePanel({ scrollHeight: 400, innerHeight: 900 });
    const saved = { y: 320, focus: "delayed-control" };

    // Target missing -> stays pending.
    expect(restoreSettingsPosition(panel, saved, undefined, false)).toBe(false);
    expect(target.focus).not.toHaveBeenCalled();

    // Target appears while height is still too short -> focuses once, stays pending for scrollHeight.
    elements.set("delayed-control", target);
    expect(restoreSettingsPosition(panel, saved, undefined, false)).toBe(false);
    expect(target.focus).toHaveBeenCalledOnce();
    expect(scrollTo).not.toHaveBeenCalled();

    // Streamed content raises scrollHeight -> finishes restoration without refocusing.
    (doc.documentElement as { scrollHeight: number }).scrollHeight = 1400;
    expect(restoreSettingsPosition(panel, saved, undefined, false)).toBe(true);
    expect(target.focus).toHaveBeenCalledOnce();
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 320, behavior: "instant" });
  });

  it("finishes immediately without observing for intentionally unavailable viewer bookmarks", () => {
    const { panel, scrollTo } = fakePanel({ scrollHeight: 900, innerHeight: 900 });
    expect(restoreSettingsPosition(panel, { y: 0 }, "#llm", true)).toBe(true);
    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: "instant" });
    expect(restoreSettingsPosition(panel, { y: 0 }, "#remote-access", true)).toBe(true);

    // Zero is itself a valid saved position. Only a fresh fragment link waits for #llm.
    expect(restoreSettingsPosition(panel, { y: 0 }, "#llm", false)).toBe(true);
    expect(restoreSettingsPosition(panel, null, "#llm", false)).toBe(false);
  });

  it.each([[false, false], [true, false], [false, true], [true, true]])(
    "R1 F6 keeps Back above an existing hash (delayed focus %s, delayed height %s)", (withId, grows) => {
      vi.stubGlobal("HTMLDetailsElement", class {});
      const { panel, elements, doc, scrollTo } = fakePanel({ scrollHeight: grows ? 950 : 1470, innerHeight: 900 });
      const hashTarget = { parentElement: panel, tabIndex: 0, querySelector: () => null, focus: vi.fn(), scrollIntoView: vi.fn() };
      elements.set("sources", hashTarget as unknown as HTMLElement);
      const focus = vi.fn();
      const saved = { y: 570, ...(withId ? { focus: "original-trigger" } : {}) };
      const attempt = () => restoreSettingsPosition(panel, saved, "#sources");
      if (withId) {
        expect(attempt()).toBe(false);
        expect(scrollTo).not.toHaveBeenCalled();
        elements.set("original-trigger", { focus } as unknown as HTMLElement);
      }
      if (grows) {
        expect(attempt()).toBe(false);
        expect(scrollTo).not.toHaveBeenCalled();
        Object.assign(doc.documentElement, { scrollHeight: 1470 });
      }
      expect(attempt()).toBe(true);
      expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 570, behavior: "instant" });
      expect(focus).toHaveBeenCalledTimes(withId ? 1 : 0);
      expect(hashTarget.focus).not.toHaveBeenCalled();
      expect(hashTarget.scrollIntoView).not.toHaveBeenCalled();
      expect(restoreSettingsPosition(panel, null, "#sources")).toBe(true);
      expect(hashTarget.scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: "start" });
    });

  it("calls scrollIntoView({ block: 'nearest' }) after arrow-key tab selection", () => {
    const focus = vi.fn();
    const scrollIntoView = vi.fn();
    const scrollTo = vi.fn();
    const pushState = vi.fn();
    const replaceState = vi.fn();
    vi.stubGlobal("window", {
      location: { search: "?tab=playback", hash: "", href: "http://localhost/settings?tab=playback" },
      history: { state: null, pushState, replaceState },
      scrollY: 0,
      scrollTo,
    });
    vi.stubGlobal("document", {
      activeElement: { id: "settings-tab-playback" },
      getElementById: (id: string) => id === "settings-tab-cue" ? { focus, scrollIntoView } : null,
    });
    renderToStaticMarkup(createElement(SettingsTabs, {
      drives: null, playback: null, sync: null, cue: null, patrol: null, update: null, viewer: true,
    }));
    expect(nav.onTablistKeyDown).toBeTypeOf("function");
    nav.onTablistKeyDown!({
      key: "ArrowRight",
      preventDefault: vi.fn(),
      target: { id: "settings-tab-playback" },
    } as unknown as React.KeyboardEvent<HTMLDivElement>);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
  });

  it("only allows shallow hash navigation when non-tab query parameters are unchanged", () => {
    const cur = new URL("http://localhost/settings?w=ws1&tab=cue#llm");
    expect(canShallowSettingsHashNav(cur, new URL("http://localhost/settings?w=ws1&tab=drives#sources"), "/settings")).toBe(true);
    expect(canShallowSettingsHashNav(cur, new URL("http://localhost/settings?w=ws1&check=sources#sources"), "/settings")).toBe(false);
    expect(canShallowSettingsHashNav(cur, new URL("http://localhost/settings?w=ws2&tab=drives#sources"), "/settings")).toBe(false);
    expect(canShallowSettingsHashNav(cur, new URL("http://localhost/other?w=ws1#sources"), "/settings")).toBe(false);
    const withCheck = new URL("http://localhost/settings?check=sources#sources");
    expect(canShallowSettingsHashNav(withCheck, new URL("http://localhost/settings?check=sources&tab=drives#source-list"), "/settings")).toBe(true);
  });
});
