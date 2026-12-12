"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { motion, useReducedMotion } from "motion/react";
import { CalendarDays, Search, Settings } from "lucide-react";
import { CueFace, LibraryMark, MediaryWordmark } from "./mediary-brand";
import type { ActivityActiveRun } from "../lib/activity-view";
import { ActiveRunsContext, CinemaOverlayProvider, useCinemaOverlay } from "./cinema-overlay-context";
import { ActivityIsland } from "./activity-island";
import { DualSearchModal } from "./dual-search-modal";
import { MediaDetailSheet } from "./media-detail-sheet";
import { ThemeSwitcher } from "./theme-switcher";

export type CinemaNavTab = "library" | "feed" | "cue" | "settings" | "none";

interface ShellMetaUpdate {
  libraryCount?: number;
  hasSpaceAttention?: boolean;
}

interface CinemaPersistentContextValue {
  setShellMeta: (meta: ShellMetaUpdate) => void;
}

const CinemaPersistentContext = createContext<CinemaPersistentContextValue | null>(null);

export function deriveCinemaNavTab(pathname: string | null | undefined): CinemaNavTab {
  if (!pathname) return "none";
  if (pathname === "/" || pathname.startsWith("/w/")) return "library";
  if (pathname.startsWith("/feed")) return "feed";
  if (pathname.startsWith("/cue") || pathname.startsWith("/foreign-work")) return "cue";
  if (pathname.startsWith("/settings")) return "settings";
  return "none";
}

export function CinemaPersistentShell({
  accountSlot,
  children,
}: {
  accountSlot?: ReactNode;
  children: ReactNode;
}) {
  const pathname = usePathname();
  const [shellMeta, setShellMetaState] = useState<{
    libraryCount?: number;
    hasSpaceAttention: boolean;
  }>({ hasSpaceAttention: false });

  const setShellMeta = useCallback((meta: ShellMetaUpdate) => {
    setShellMetaState((prev) => {
      const nextCount = typeof meta.libraryCount === "number" ? meta.libraryCount : prev.libraryCount;
      const nextAttention =
        typeof meta.hasSpaceAttention === "boolean" ? meta.hasSpaceAttention : prev.hasSpaceAttention;
      if (nextCount === prev.libraryCount && nextAttention === prev.hasSpaceAttention) {
        return prev;
      }
      return {
        ...(typeof nextCount === "number" ? { libraryCount: nextCount } : {}),
        hasSpaceAttention: nextAttention,
      };
    });
  }, []);

  const persistentCtxValue = useMemo(() => ({ setShellMeta }), [setShellMeta]);

  if (pathname?.startsWith("/login")) {
    return <>{children}</>;
  }

  const active = deriveCinemaNavTab(pathname);

  return (
    <CinemaPersistentContext.Provider value={persistentCtxValue}>
      <CinemaOverlayProvider>
        <CinemaShellFrame
          active={active}
          pathname={pathname}
          libraryCount={shellMeta.libraryCount}
          hasSpaceAttention={shellMeta.hasSpaceAttention}
          accountSlot={accountSlot}
          pillLayoutId="m2-nav-active-pill"
        >
          {children}
        </CinemaShellFrame>
        <DualSearchModal />
        <MediaDetailSheet />
      </CinemaOverlayProvider>
    </CinemaPersistentContext.Provider>
  );
}

export function CinemaShell({
  active,
  storageId,
  libraryCount,
  hasSpaceAttention,
  accountSlot,
  children,
}: {
  active: CinemaNavTab;
  storageId?: string | undefined;
  libraryCount?: number | undefined;
  hasSpaceAttention?: boolean | undefined;
  accountSlot?: ReactNode;
  children: ReactNode;
}) {
  const persistentCtx = useContext(CinemaPersistentContext);

  useEffect(() => {
    if (!persistentCtx) return;
    if (typeof libraryCount !== "number" && typeof hasSpaceAttention !== "boolean") return;
    persistentCtx.setShellMeta({
      ...(typeof libraryCount === "number" ? { libraryCount } : {}),
      ...(typeof hasSpaceAttention === "boolean" ? { hasSpaceAttention } : {}),
    });
  }, [persistentCtx, libraryCount, hasSpaceAttention]);

  if (persistentCtx) {
    return <>{children}</>;
  }

  return (
    <CinemaOverlayProvider>
      <CinemaShellFrame
        active={active}
        storageId={storageId}
        libraryCount={libraryCount}
        hasSpaceAttention={hasSpaceAttention ?? false}
        accountSlot={accountSlot}
        pillLayoutId="m2-nav-active-pill"
      >
        {children}
      </CinemaShellFrame>
      <DualSearchModal storageId={storageId} />
      <MediaDetailSheet storageId={storageId} />
    </CinemaOverlayProvider>
  );
}

function CinemaShellFrame({
  active,
  pathname,
  storageId,
  libraryCount,
  hasSpaceAttention,
  accountSlot,
  pillLayoutId,
  children,
}: {
  active: CinemaNavTab;
  pathname?: string | null | undefined;
  storageId?: string | undefined;
  libraryCount?: number | undefined;
  hasSpaceAttention: boolean;
  accountSlot?: ReactNode;
  pillLayoutId: string;
  children: ReactNode;
}) {
  const [scrolled, setScrolled] = useState(false);
  const [activeRuns, setActiveRuns] = useState<readonly ActivityActiveRun[]>([]);
  const { openSearch } = useCinemaOverlay();
  const prefersReducedMotion = useReducedMotion();

  useEffect(() => {
    setScrolled(typeof window !== "undefined" ? window.scrollY > 18 : false);
  }, [pathname]);

  useEffect(() => {
    const onScroll = (event: Event) => {
      const target = event.target;
      if (
        !target ||
        target === document ||
        target === document.documentElement ||
        target === document.body
      ) {
        setScrolled(window.scrollY > 18);
        return;
      }
      if (target instanceof HTMLElement) {
        if (target.closest('[role="dialog"], .m2-dialog')) return;
        // Ignore purely horizontal scroll rails / filter strips
        if (target.scrollHeight <= target.clientHeight + 2) return;
        setScrolled(Math.max(window.scrollY, target.scrollTop) > 18);
      }
    };

    setScrolled(window.scrollY > 18);
    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => document.removeEventListener("scroll", onScroll, { capture: true });
  }, []);

  const wQuery = storageId ? `?w=${encodeURIComponent(storageId)}` : "";
  const libraryHref = "/";
  const feedHref = `/feed${wQuery}`;
  const cueHref = `/cue${wQuery}`;
  const settingsHref = `/settings${wQuery}`;

  const navItems: Array<{ id: CinemaNavTab; label: string; href: string; dot?: boolean }> = [
    { id: "library", label: "片库", href: libraryHref },
    { id: "feed", label: "动态", href: feedHref },
    { id: "cue", label: "影伴", href: cueHref, dot: hasSpaceAttention },
    { id: "settings", label: "设置", href: settingsHref },
  ];

  return (
    <div className={`m2-shell${active === "cue" ? " m2-shell-cue" : ""}`}>
      <header className={`m2-topbar${scrolled ? " is-scrolled" : ""}`}>
        <div className="m2-topbar-inner">
          <Link href={libraryHref} className="m2-brand" aria-label="巡影首页">
            <MediaryWordmark />
          </Link>

          <nav className="m2-nav-center" aria-label="主导航">
            {navItems.map((item) => (
              <Link
                key={item.id}
                href={item.href}
                aria-current={active === item.id ? "page" : undefined}
                className={`m2-nav-tab${active === item.id ? " is-active" : ""}`}
              >
                {active === item.id ? (
                  <motion.span
                    layoutId={pillLayoutId}
                    className="m2-nav-pill"
                    aria-hidden="true"
                    transition={
                      prefersReducedMotion
                        ? { duration: 0 }
                        : { type: "spring", stiffness: 420, damping: 34 }
                    }
                  />
                ) : null}
                <span className="m2-nav-tab-label">
                  {item.id === "library" ? <LibraryMark size={20} active={active === item.id} />
                    : item.id === "cue" ? <CueFace size={23} muted={active !== item.id} />
                    : item.id === "feed" ? <CalendarDays size={17} aria-hidden="true" />
                    : <Settings size={17} aria-hidden="true" />}
                  {item.label}
                </span>
                {item.dot ? <span className="m2-nav-dot" aria-hidden="true" /> : null}
              </Link>
            ))}
          </nav>

          <div className="m2-topbar-right">
            <button
              type="button"
              onClick={() => openSearch("")}
              className="m2-search-pill"
              aria-label="搜片库或全网直接获取"
            >
              <Search size={15} aria-hidden="true" />
              <span className="m2-search-text">搜片直接获取…</span>
              <span className="m2-kbd m2-search-kbd" aria-hidden="true">
                ⌘K
              </span>
            </button>

            <ActivityIsland storageId={storageId} onActiveRuns={setActiveRuns} />
            {accountSlot ? <div className="flex shrink-0 items-center">{accountSlot}</div> : null}
          </div>
        </div>
      </header>

      <main className="m2-main">
        <ActiveRunsContext.Provider value={activeRuns}>{children}</ActiveRunsContext.Provider>
      </main>

      {active !== "cue" ? (
        <footer className="m2-footer">
          <span>巡影 Mediary · 私人影院</span>
          <div className="m2-tabular flex flex-wrap items-center gap-3">
            {typeof libraryCount === "number" ? (
              <>
                <span>共 {libraryCount} 部影视</span>
                <span aria-hidden="true">·</span>
              </>
            ) : null}
            <ThemeSwitcher />
          </div>
        </footer>
      ) : null}

      <nav className="m2-mobile-bar" aria-label="底部导航">
        <Link href={libraryHref} className={`m2-mobile-tab${active === "library" ? " is-active" : ""}`}>
          <LibraryMark active={active === "library"} />
          片库
        </Link>
        <Link href={feedHref} className={`m2-mobile-tab${active === "feed" ? " is-active" : ""}`}>
          <CalendarDays size={19} aria-hidden="true" />
          动态
        </Link>
        <Link href={cueHref} className={`m2-mobile-tab${active === "cue" ? " is-active" : ""}`}>
          <span className="relative inline-flex">
            <CueFace size={24} muted={active !== "cue"} />
            {hasSpaceAttention ? (
              <span className="m2-nav-dot absolute -top-0.5 -right-1.5" aria-hidden="true" />
            ) : null}
          </span>
          影伴
        </Link>
        <Link href={settingsHref} className={`m2-mobile-tab${active === "settings" ? " is-active" : ""}`}>
          <Settings size={18} aria-hidden="true" />
          设置
        </Link>
      </nav>
    </div>
  );
}
