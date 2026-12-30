"use client";

import { createContext, Suspense, useContext, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { Bell, Cloud, MonitorPlay, MonitorSmartphone, ShieldCheck } from "lucide-react";
import { CueFace } from "./mediary-brand";
import { LlmConfigForm } from "./llm-config-form";
import { SectionAttention } from "./settings-action-inbox";
import type { SettingsAttentionItem } from "../lib/settings-attention";
import { usePathname, useSearchParams } from "next/navigation";
import {
  OBSERVED_SETTINGS_TABS,
  isSettingsTabSelectedInUrl,
  isViewerUnavailableHash,
  visibleSettingsTabs,
  resolveSettingsTab,
  settingsTabQuery,
  type ObservedSettingsTabId,
  type SettingsTabId,
  type SettingsTabVisibility,
} from "../lib/settings-tabs-model";
import { useIsDesktop } from "../lib/use-is-desktop";

const ActivePanel = createContext(true);

// Keep the streamed section marker for capability discovery, but do not
// mount live account effects while another settings section is open.
export function ActiveSettingsContent({ children, persist = false }: { children: ReactNode; persist?: boolean }) {
  const active = useContext(ActivePanel);
  const [visited, setVisited] = useState(active);
  if (active && !visited) setVisited(true);
  return active || (persist && visited) ? children : null;
}

const tabIcons = {
  drives: Cloud, playback: MonitorPlay, sync: MonitorSmartphone,
  cue: CueFace, patrol: Bell, update: ShieldCheck,
};

/** 「内容为空即隐藏」的受观察 tab？（narrowing 供 ref map / 可见性查表用） */
function isObserved(tab: SettingsTabId): tab is ObservedSettingsTabId {
  return (OBSERVED_SETTINGS_TABS as readonly SettingsTabId[]).includes(tab);
}

function decodeHashId(hash: string): string {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function revealSettingsHash(panel: HTMLElement, hash: string): boolean {
  const id = decodeHashId(hash);
  if (!id) return false;
  const check = id === "source-check" ? panel.querySelector<HTMLElement>("[data-source-check]") : null;
  const target = panel.ownerDocument.getElementById(check?.dataset.sourceCheck ?? id);
  if (!target || !panel.contains(target) || target.dataset?.settingsOpen === "pending") return false;
  if (target.tabIndex < 0 && !target.hasAttribute("tabindex")) target.tabIndex = -1;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: "start" });
  if (target.dataset?.settingsOpen === "ready") target.click();
  return true;
}

function needsScrollRetry(panel: HTMLElement, savedY: number): boolean {
  const win = panel.ownerDocument.defaultView;
  const docEl = panel.ownerDocument.documentElement;
  if (!win || !docEl || savedY <= 0) return false;
  const maxScroll = Math.max(0, docEl.scrollHeight - win.innerHeight);
  return maxScroll < savedY;
}

export function restoreSettingsPosition(
  panel: HTMLElement,
  saved: { y: number; focus?: string; focused?: boolean } | null,
  hash?: string,
  viewer = false,
): boolean {
  if (!saved) return !hash || (viewer && isViewerUnavailableHash(hash)) || revealSettingsHash(panel, hash);
  if (saved.focus) {
    const focusTarget = panel.ownerDocument.getElementById(saved.focus);
    if (!focusTarget || focusTarget.closest?.("[hidden]")) return false;
    if (!saved.focused) {
      focusTarget.focus({ preventScroll: true });
      saved.focused = true;
    }
  }
  if (needsScrollRetry(panel, saved.y)) return false;
  panel.ownerDocument.defaultView?.scrollTo({ top: saved.y, behavior: "instant" });
  return true;
}

export function canShallowSettingsHashNav(current: URL, next: URL, pathname: string): boolean {
  if (next.pathname !== pathname || !next.hash) return false;
  const left = new URLSearchParams(current.search);
  const right = new URLSearchParams(next.search);
  left.delete("tab");
  right.delete("tab");
  left.sort();
  right.sort();
  return left.toString() === right.toString();
}

export function SettingsTabs(props: {
  attention?: Promise<SettingsAttentionItem[]>;
  drives: ReactNode;
  playback: ReactNode;
  sync: ReactNode;
  viewer?: boolean;
  syncAvailable?: boolean;
  cue: ReactNode;
  patrol: ReactNode;
  update: ReactNode;
}) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  // 每个受观察 tab 一个 ref/可见性位。ref 存在 map 里而不是各自 useRef，
  // 是为了让「加一个受观察 tab」只改 OBSERVED_SETTINGS_TABS 一处。
  const observedRefs = useRef(new Map<ObservedSettingsTabId, HTMLDivElement | null>());
  const [observedVisible, setObservedVisible] = useState<SettingsTabVisibility>({});
  const [hash, setHash] = useState<string | undefined>(undefined);
  const [hashReady, setHashReady] = useState(false);
  const [revealCount, setRevealCount] = useState(0);
  const showModels = !props.viewer && hash === "#llm";
  const restore = useRef<{ y: number; focus?: string; focused?: boolean } | null>(null);

  useEffect(() => {
    // Hash 只能挂载后读 + 订阅变化：SSR 渲染不知道 hash，若用 lazy initializer
    // 从 window.location.hash 初始化会造成 hydration mismatch——一帧回落是
    // hydration-safe 的代价。
    const readHash = () => {
      setHash(window.location.hash || undefined);
      setHashReady(true);
    };
    readHash();
    const onBack = (e: PopStateEvent) => {
      const position = e.state?.settingsPosition;
      restore.current = Number.isFinite(position?.y) ? { y: position.y, focus: position.focus } : null;
      readHash();
      setRevealCount(n => n + 1);
    };
    window.addEventListener("hashchange", readHash);
    window.addEventListener("popstate", onBack);
    const observers: MutationObserver[] = [];
    for (const id of OBSERVED_SETTINGS_TABS) {
      if (id === "sync" && props.syncAvailable !== undefined) continue;
      const node = observedRefs.current.get(id);
      if (!node) continue;
      // 函数式更新：多个 observer 各自异步触发，读闭包里的旧 state 会互相覆盖。
      // 值未变时返回原对象，避免每次 mutation 都换引用触发无谓重渲染。
      const check = () => {
        // React streams templates and temporary fallbacks before the actual section.
        const next = [...node.children].some(
          (child) => !child.matches("template, script, [data-settings-placeholder]"),
        );
        setObservedVisible((prev) => (prev[id] === next ? prev : { ...prev, [id]: next }));
      };
      check();
      const observer = new MutationObserver(check);
      // 只看直接子元素：section 流出即成为 slot 的直接 child，
      // subtree 只会放大无关触发。
      observer.observe(node, { childList: true });
      observers.push(observer);
    }
    return () => {
      window.removeEventListener("hashchange", readHash);
      window.removeEventListener("popstate", onBack);
      for (const observer of observers) observer.disconnect();
    };
  }, [showModels, props.syncAvailable]);

  const requested = searchParams.get("check") === "sources" ? "drives" : searchParams.get("tab");
  // The server already knows whether SyncSection is available. Waiting for
  // its streamed marker can switch the active panel during hydration.
  const visibility = props.syncAvailable === undefined ? observedVisible : { ...observedVisible, sync: props.syncAvailable };
  const active = resolveSettingsTab(requested, visibility, hash, props.viewer);
  const isDesktopRail = useIsDesktop(941);

  const visibleTabs = visibleSettingsTabs(visibility, props.viewer);

  useEffect(() => {
    if (showModels) {
      restore.current = null;
      document.getElementById("llm")?.focus({ preventScroll: true });
      window.scrollTo({ top: 0, behavior: "instant" });
      return;
    }
    const panel = document.getElementById(`settings-panel-${active}`);
    if (!panel) return;
    const saved = restore.current;
    if (saved) {
      // The history entry is made before unmounting the previous panel.
      // Restore after its height/target is available, even when Next defers the URL.
      const current = new URL(window.location.href);
      if (current.searchParams.get("tab") !== searchParams.get("tab") || current.hash !== (hash ?? "")) return;
      let observer: MutationObserver | undefined;
      let resize: ResizeObserver | undefined;
      let timeout: number | undefined;
      let disposed = false;
      const stop = () => {
        disposed = true;
        observer?.disconnect();
        resize?.disconnect();
        window.clearTimeout(timeout);
        window.removeEventListener("wheel", cancelRestore);
        window.removeEventListener("pointerdown", cancelRestore);
        window.removeEventListener("keydown", cancelRestore);
      };
      const cancelRestore = () => {
        if (restore.current === saved) restore.current = null;
        stop();
      };
      const attempt = () => {
        if (disposed || restore.current !== saved) return true;
        if (restoreSettingsPosition(panel, saved, hash, props.viewer)) {
          restore.current = null;
          stop();
          return true;
        }
        return false;
      };
      const raf = window.requestAnimationFrame(() => {
        if (attempt()) return;
        observer = new MutationObserver(() => { void attempt(); });
        observer.observe(panel, { childList: true, subtree: true, attributes: true, attributeFilter: ["id", "hidden"] });
        if (typeof ResizeObserver !== "undefined") {
          resize = new ResizeObserver(() => { void attempt(); });
          resize.observe(panel);
          resize.observe(document.documentElement);
        }
        timeout = window.setTimeout(() => {
          if (disposed || restore.current !== saved) return;
          // A removed trigger or shorter page must not strand observers or
          // let an old fragment overwrite the user's saved scroll position.
          window.scrollTo({ top: saved.y, behavior: "instant" });
          cancelRestore();
        }, 5_000);
        window.addEventListener("wheel", cancelRestore, { once: true, passive: true });
        window.addEventListener("pointerdown", cancelRestore, { once: true, passive: true });
        window.addEventListener("keydown", cancelRestore, { once: true });
      });
      return () => {
        window.cancelAnimationFrame(raf);
        stop();
      };
    }
    const effectiveHash = hashReady ? hash : (window.location.hash || undefined);
    const destination = active === "drives" && searchParams.get("check") === "sources" &&
      (!effectiveHash || effectiveHash === "#sources") ? "#source-check" : effectiveHash;
    if (restoreSettingsPosition(panel, null, destination, props.viewer)) return;
    let disposed = false;
    let observer: MutationObserver | undefined;
    let timeout: number | undefined;
    const stop = () => {
      disposed = true;
      observer?.disconnect();
      window.clearTimeout(timeout);
      window.removeEventListener("wheel", stop);
      window.removeEventListener("pointerdown", stop);
      window.removeEventListener("keydown", stop);
    };
    observer = new MutationObserver(() => {
      if (!disposed && restoreSettingsPosition(panel, null, destination, props.viewer)) stop();
    });
    observer.observe(panel, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-settings-open"] });
    timeout = window.setTimeout(stop, 5_000);
    window.addEventListener("wheel", stop, { once: true, passive: true });
    window.addEventListener("pointerdown", stop, { once: true, passive: true });
    window.addEventListener("keydown", stop, { once: true });
    return stop;
  }, [active, hash, hashReady, props.viewer, revealCount, searchParams, showModels]);

  function rememberPosition(trigger?: string) {
    const id = trigger || document.activeElement?.id;
    const focus = id?.startsWith("settings-tab-") ? "settings-tab-" + active : id;
    window.history.replaceState({ ...window.history.state, settingsPosition: { y: window.scrollY, focus } }, "");
    restore.current = null;
  }

  function select(tab: SettingsTabId) {
    const currentParams = new URLSearchParams(window.location.search);
    if (tab === active && isSettingsTabSelectedInUrl(currentParams, tab, window.location.hash, props.viewer)) return;
    const query = settingsTabQuery(currentParams, tab);
    rememberPosition();
    setHash(undefined);
    // Native history keeps the current workspace and does not refetch the RSC tree.
    window.history.pushState(null, "", query ? `${pathname}?${query}` : pathname);
    window.scrollTo({ top: 0, behavior: "instant" });
  }

  const panels: Array<{ id: SettingsTabId; content: ReactNode }> = [
    ...(!props.viewer ? [{ id: "drives" as const, content: props.drives }] : []),
    { id: "playback", content: props.playback },
    { id: "sync" as const, content: props.sync },
    { id: "cue", content: active === "cue" ? props.cue : null },
    ...(!props.viewer ? [{ id: "patrol" as const, content: props.patrol }] : []),
    { id: "update" as const, content: props.update },
  ];

  // WAI-ARIA tabs pattern: same-page state, not page navigation — so
  // tablist/tab/tabpanel + aria-selected (not aria-current), arrows move tabs.
  const onTablistKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      event.key !== "ArrowRight" &&
      event.key !== "ArrowLeft" &&
      event.key !== "ArrowDown" &&
      event.key !== "ArrowUp"
    ) {
      return;
    }
    event.preventDefault();
    // Roving tabindex：方向键以「焦点所在 tab」为基准，不是 active——back/forward
    // 或动态面板迟到显现时两者会分离，按 active 起跳会从错误位置移动。
    const focusedId = (event.target as HTMLElement).id?.replace("settings-tab-", "");
    const focusedIndex = visibleTabs.findIndex((tab) => tab.id === focusedId);
    const index = focusedIndex >= 0 ? focusedIndex : visibleTabs.findIndex((tab) => tab.id === active);
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : -1;
    const next = visibleTabs[(index + step + visibleTabs.length) % visibleTabs.length]!;
    select(next.id);
    const nextTab = document.getElementById(`settings-tab-${next.id}`);
    nextTab?.focus({ preventScroll: true });
    nextTab?.scrollIntoView({ block: "nearest", inline: "nearest" });
  };

  const onContentClick = (event: MouseEvent<HTMLDivElement>) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    const anchor = event.target instanceof Element ? event.target.closest("a[href]") : null;
    if (!anchor || anchor.hasAttribute("download")) return;
    const targetAttr = anchor.getAttribute("target");
    if (targetAttr && targetAttr !== "_self") return;
    const href = anchor.getAttribute("href");
    if (!href) return;
    if (href === "#llm" && !props.viewer && anchor.id === "model-center-entry") {
      event.preventDefault();
      rememberPosition(anchor.id);
      window.history.pushState({ fromCompanion: true }, "", href);
      setHash(href);
      return;
    }
    if (href.startsWith("/settings") && href.includes("#")) {
      const next = new URL(href, window.location.href);
      if (!canShallowSettingsHashNav(new URL(window.location.href), next, pathname)) return;
      event.preventDefault();
      if (next.href !== window.location.href) {
        rememberPosition();
        window.history.pushState(null, "", href);
      }
      setHash(next.hash);
      setRevealCount(count => count + 1);
      return;
    }
    if (!href.startsWith("#") || href.length < 2) return;
    if (window.location.hash === href) {
      event.preventDefault();
      const panel = document.getElementById(`settings-panel-${active}`);
      if (!panel || !revealSettingsHash(panel, href)) setRevealCount(count => count + 1);
    } else {
      rememberPosition();
    }
    setHash(href);
  };

  if (showModels) return <LlmConfigForm onBack={() => {
    if (window.history.state?.fromCompanion) {
      window.history.back();
      return;
    }
    const query = settingsTabQuery(new URLSearchParams(window.location.search), "cue");
    restore.current = { y: 0, focus: "model-center-entry" };
    window.history.replaceState(null, "", pathname + "?" + query);
    setHash(undefined);
    setRevealCount(count => count + 1);
  }} />;

  const syncAvailable = props.syncAvailable ?? (observedVisible.sync ?? true);
  return (<>
    <header><h1>设置</h1></header>
    <div className="m2-settings-grid">
      <div
        className="m2-settings-rail"
        role="tablist"
        aria-orientation={isDesktopRail === false ? "horizontal" : "vertical"}
        aria-label="设置分区"
        onKeyDown={onTablistKeyDown}
      >
        {visibleTabs.map((tab) => {
          const Icon = tabIcons[tab.id];
          return (
            <button
              key={tab.id}
              id={`settings-tab-${tab.id}`}
              type="button"
              role="tab"
              className={`m2-settings-rail-tab${active === tab.id ? " is-active" : ""}`}
              aria-selected={active === tab.id}
              aria-controls={`settings-panel-${tab.id}`}
              tabIndex={active === tab.id ? 0 : -1}
              onClick={() => select(tab.id)}
            >
              <Icon size={tab.id === "cue" ? 22 : 18} aria-hidden />
              <span>{tab.label}</span>
              {props.attention && <Suspense fallback={null}>
                <SectionAttention pending={props.attention} tab={tab.id} viewer={!!props.viewer} syncAvailable={syncAvailable} badge />
              </Suspense>}
            </button>
          );
        })}
      </div>
      <div className="m2-settings-content" onClick={onContentClick}>
        {props.attention && <Suspense fallback={null}>
          <SectionAttention pending={props.attention} tab={active} viewer={!!props.viewer} syncAvailable={syncAvailable} />
        </Suspense>}
        {panels.map((panel) => (
          <div
            key={panel.id}
            id={`settings-panel-${panel.id}`}
            role="tabpanel"
            aria-labelledby={`settings-tab-${panel.id}`}
            className={panel.id === "sync" || panel.id === "cue"
              ? "[&:not([hidden])]:flex [&:not([hidden])]:flex-col" : "settings-view"}
            ref={
              isObserved(panel.id)
                ? (node) => {
                    observedRefs.current.set(panel.id as ObservedSettingsTabId, node);
                  }
                : undefined
            }
            hidden={active !== panel.id}
          >
            <ActivePanel.Provider value={active === panel.id}>
              {(active === panel.id || isObserved(panel.id)) && panel.content}
            </ActivePanel.Provider>
          </div>
        ))}
      </div>
    </div>
  </>);
}
