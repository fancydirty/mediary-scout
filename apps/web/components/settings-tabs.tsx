"use client";

import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Bell, Cloud, MonitorPlay, MonitorSmartphone, ShieldCheck } from "lucide-react";
import { CueFace } from "./mediary-brand";
import { usePathname, useSearchParams } from "next/navigation";
import {
  OBSERVED_SETTINGS_TABS,
  visibleSettingsTabs,
  resolveSettingsTab,
  settingsTabQuery,
  type ObservedSettingsTabId,
  type SettingsTabId,
  type SettingsTabVisibility,
} from "../lib/settings-tabs-model";
import { useIsDesktop } from "../lib/use-is-desktop";

const tabIcons = {
  drives: Cloud, playback: MonitorPlay, sync: MonitorSmartphone,
  cue: CueFace, patrol: Bell, update: ShieldCheck,
};

/** 「内容为空即隐藏」的受观察 tab？（narrowing 供 ref map / 可见性查表用） */
function isObserved(tab: SettingsTabId): tab is ObservedSettingsTabId {
  return (OBSERVED_SETTINGS_TABS as readonly SettingsTabId[]).includes(tab);
}

/**
 * 设置页 tab 壳：服务端区域保持流式挂载，私人偏好只在进入时读取。
 * - tab 状态 = ?tab=（原生 replaceState 软导航，保留 ?w）。
 * - 「设备与同步」与「更新与安全」是否可见取决于服务端实际流出的内容，
 *   不读取会被 cacheComponents 烤进静态壳的构建时 env 值。
 */
export function SettingsTabs(props: {
  desktop?: boolean;
  drives: ReactNode;
  playback: ReactNode;
  sync: ReactNode;
  viewer?: boolean;
  privateViewer?: boolean;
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

  useEffect(() => {
    // Hash 只能挂载后读 + 订阅变化：SSR 渲染不知道 hash，若用 lazy initializer
    // 从 window.location.hash 初始化会造成 hydration mismatch——一帧回落是
    // hydration-safe 的代价。
    const readHash = () => setHash(window.location.hash || undefined);
    readHash();
    window.addEventListener("hashchange", readHash);
    const observers: MutationObserver[] = [];
    for (const id of OBSERVED_SETTINGS_TABS) {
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
      for (const observer of observers) observer.disconnect();
    };
  }, []);

  const requested = resolveSettingsTab(searchParams.get("tab"), observedVisible, hash, props.viewer);
  const active = props.privateViewer && requested !== "cue" ? "playback" : requested;
  const isDesktopRail = useIsDesktop(1025);

  const visibleTabs = visibleSettingsTabs(observedVisible, props.viewer)
    .filter(tab => !props.privateViewer || tab.id === "playback" || tab.id === "cue");

  useEffect(() => {
    if (!hash) return;
    const panel = document.getElementById(`settings-panel-${active}`);
    if (!panel) return;
    const reveal = () => {
      const target = document.getElementById(hash.slice(1));
      if (!target || !panel.contains(target)) return false;
      let current: HTMLElement | null = target;
      while (current && current !== panel) {
        if (current instanceof HTMLDetailsElement) current.open = true;
        current = current.parentElement;
      }
      target.scrollIntoView({ block: "start" });
      return true;
    };
    if (reveal()) return;
    const observer = new MutationObserver(() => { if (reveal()) observer.disconnect(); });
    observer.observe(panel, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [active, hash]);

  // Horizontally center the active tab in the mobile rail without hijacking vertical page scroll
  useEffect(() => {
    if (isDesktopRail !== false) return;
    const rafId = window.requestAnimationFrame(() => {
      const tabEl = document.getElementById(`settings-tab-${active}`);
      const rail = tabEl?.parentElement;
      if (!tabEl || !rail || window.matchMedia("(min-width: 1025px)").matches) return;
      if (rail.scrollWidth <= rail.clientWidth) return;
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const railRect = rail.getBoundingClientRect();
      const tabRect = tabEl.getBoundingClientRect();
      const maxScroll = Math.max(0, rail.scrollWidth - rail.clientWidth);
      const targetLeft = Math.min(
        maxScroll,
        Math.max(
          0,
          rail.scrollLeft + tabRect.left - railRect.left - (rail.clientWidth - tabRect.width) / 2,
        ),
      );
      rail.scrollTo({ left: targetLeft, behavior: reduced ? "auto" : "smooth" });
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [active, isDesktopRail, visibleTabs.length]);

  const select = (tab: SettingsTabId) => {
    // 显式选 tab 即废弃 legacy hash 提示：replaceState 清 URL 片段但不触发
    // hashchange，避免历史锚点把默认 tab 拉偏。
    setHash(undefined);
    const query = settingsTabQuery(new URLSearchParams(searchParams), tab);
    // 浅路由（官方 Native History API 姿势）：tab 状态只有客户端消费、面板全部
    // 常挂载，用 router.replace 会走一次 RSC 服务器往返且高亮要等提交——高延迟
    // 链路（CF Tunnel）下每次点击都卡。原生 replaceState 与 useSearchParams
    // 保持同步，零网络、即时切换。
    window.history.replaceState(null, "", query ? `${pathname}?${query}` : pathname);
  };

  const panels: Array<{ id: SettingsTabId; content: ReactNode }> = [
    ...(!props.viewer ? [{ id: "drives" as const, content: props.drives }] : []),
    { id: "playback", content: props.playback },
    ...(!props.privateViewer ? [{ id: "sync" as const, content: props.sync }] : []),
    { id: "cue", content: active === "cue" ? props.cue : null },
    ...(!props.viewer ? [{ id: "patrol" as const, content: props.patrol }] : []),
    ...(!props.privateViewer ? [{ id: "update" as const, content: props.update }] : []),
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
    document.getElementById(`settings-tab-${next.id}`)?.focus();
  };

  return (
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
              <span>{props.desktop && tab.id === "update" ? "更新" : tab.label}</span>
            </button>
          );
        })}
      </div>
      <div className="m2-settings-content min-w-0">
        {panels.map((panel) => (
          <div
            key={panel.id}
            id={`settings-panel-${panel.id}`}
            role="tabpanel"
            aria-labelledby={`settings-tab-${panel.id}`}
            className="[&:not([hidden])]:flex [&:not([hidden])]:flex-col [&:not([hidden])]:gap-6"
            ref={
              isObserved(panel.id)
                ? (node) => {
                    observedRefs.current.set(panel.id as ObservedSettingsTabId, node);
                  }
                : undefined
            }
            hidden={active !== panel.id}
          >
            {panel.content}
          </div>
        ))}
      </div>
    </div>
  );
}
