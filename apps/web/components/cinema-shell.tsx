"use client";

import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { motion, useReducedMotion } from "motion/react";
import { Search, Settings } from "lucide-react";
import { clearStaleBuildReloadMark } from "../lib/stale-build-error";
import { CueFace, LibraryMark, MediaryWordmark } from "./mediary-brand";
import { ActivityContext, useActivityPoll } from "./use-activity";
import { CinemaOverlayProvider, useCinemaOverlay } from "./cinema-overlay-context";
import { ActivityIsland } from "./activity-island";
import { CinemaDevices } from "./cinema-devices";
import { DesktopUpdatePill, DesktopUpdateProvider } from "./desktop-update";
import { CinemaAccountProvider, useCinemaAccount, type Status } from "./settings/sync-client";
import { SyncDialogs } from "./settings/sync-dialogs";
import { CinemaLock } from "./settings/cinema-lock";
import { DualSearchModal } from "./dual-search-modal";
import { MediaDetailSheet } from "./media-detail-sheet";

export type CinemaNavTab = "library" | "feed" | "cue" | "settings" | "none";

const CinemaPersistentContext = createContext<((attention: boolean) => void) | null>(null);

function useFeedDate() {
  const [day, setDay] = useState<number>();
  useEffect(() => {
    // The feed and mobile app publish on the same day in Asia/Shanghai.
    let timer: ReturnType<typeof setTimeout>;
    const update = () => {
      clearTimeout(timer);
      const now = Date.now() + 8 * 3_600_000;
      setDay(new Date(now).getUTCDate());
      timer = setTimeout(update, 86_400_000 - now % 86_400_000 + 100);
    };
    update();
    document.addEventListener("visibilitychange", update);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  return day;
}

export function deriveCinemaNavTab(pathname: string | null | undefined): CinemaNavTab {
  if (!pathname) return "none";
  if (pathname === "/" || pathname.startsWith("/w/")) return "library";
  if (pathname.startsWith("/feed") || pathname.startsWith("/foreign-work")) return "feed";
  if (pathname.startsWith("/cue")) return "cue";
  if (pathname.startsWith("/settings")) return "settings";
  return "none";
}

export function CinemaPersistentShell({ initialDevices, children }: {
  initialDevices?: Status;
  children: ReactNode;
}) {
  const pathname = usePathname();
  if (pathname?.startsWith("/login") && initialDevices?.access.view !== "locked") return <>{children}</>;
  return <CinemaAccountProvider initial={initialDevices}>
    <CinemaBoundary>
      {pathname === "/welcome" ? children : <PersistentShell>{children}</PersistentShell>}
    </CinemaBoundary>
  </CinemaAccountProvider>;
}

function CinemaBoundary({ children }: { children: ReactNode }) {
  const { summary, screen, close } = useCinemaAccount();
  const locked = summary?.access.view === "locked";
  const prevRef = useRef<{ scope: string | undefined; locked: boolean }>({
    scope: summary?.scope,
    locked: Boolean(locked),
  });
  useEffect(() => {
    const prev = prevRef.current;
    const isLocked = Boolean(locked);
    const preparingTv = screen === "setup-tv" && summary?.phase === "preparing" && summary.role === "host" &&
      summary.access.view === "locked" && summary.access.cause === "needs-host";
    if (summary?.scope === prev.scope && !prev.locked && isLocked && !preparingTv) {
      close();
    }
    prevRef.current = { scope: summary?.scope, locked: isLocked };
  }, [summary, locked, screen, close]);
  return <>
    {locked ? <CinemaLock /> : children}
    <SyncDialogs />
  </>;
}

function PersistentShell({
  children,
}: {
  children: ReactNode;
}) {
  const pathname = usePathname();
  const [hasAttention, setAttention] = useState(false);
  const { summary } = useCinemaAccount();

  const active = deriveCinemaNavTab(pathname);

  return (
    <CinemaPersistentContext.Provider value={setAttention}>
      <CinemaOverlayProvider key={summary?.scope} viewScope={summary?.scope}>
        <CinemaShellFrame
          active={active}
          pathname={pathname}
          hasSpaceAttention={hasAttention}
        >
          {children}
        </CinemaShellFrame>
        <DualSearchModal />
        <MediaDetailSheet subtitleRevision={summary?.subtitleRevision} />
      </CinemaOverlayProvider>
    </CinemaPersistentContext.Provider>
  );
}

export function CinemaShell({
  active,
  storageId,
  hasSpaceAttention,
  children,
}: {
  active: CinemaNavTab;
  storageId?: string | undefined;
  hasSpaceAttention?: boolean | undefined;
  children: ReactNode;
}) {
  const setAttention = useContext(CinemaPersistentContext);
  useEffect(() => {
    clearStaleBuildReloadMark();
  }, []);
  useEffect(() => {
    if (typeof hasSpaceAttention === "boolean") setAttention?.(hasSpaceAttention);
  }, [setAttention, hasSpaceAttention]);

  if (setAttention) return <>{children}</>;

  return (
    <CinemaAccountProvider initial={undefined}><CinemaBoundary>
    <CinemaOverlayProvider>
      <CinemaShellFrame
        active={active}
        storageId={storageId}
        hasSpaceAttention={hasSpaceAttention ?? false}
      >
        {children}
      </CinemaShellFrame>
      <DualSearchModal storageId={storageId} />
      <MediaDetailSheet storageId={storageId} />
    </CinemaOverlayProvider>
    </CinemaBoundary></CinemaAccountProvider>
  );
}

function CinemaShellFrame({
  active,
  pathname,
  storageId,
  hasSpaceAttention,
  children,
}: {
  active: CinemaNavTab;
  pathname?: string | null | undefined;
  storageId?: string | undefined;
  hasSpaceAttention: boolean;
  children: ReactNode;
}) {
  const [scrolled, setScrolled] = useState(false);
  const snapshot = useActivityPoll(storageId);
  const [pendingUnread, setPendingUnread] = useState<boolean>();
  const { openSearch, searchOpen, mediaTarget } = useCinemaOverlay();
  const { observe, summary, screen } = useCinemaAccount();
  const [island, setIsland] = useState<"activity" | "devices" | null>(null);
  useEffect(() => {
    if (snapshot && "cinemaDevices" in snapshot) observe(snapshot.cinemaDevices);
  }, [observe, snapshot]);
  useEffect(() => { setIsland(null); }, [pathname, summary?.scope, searchOpen, mediaTarget, screen]);
  const prefersReducedMotion = useReducedMotion();
  const day = useFeedDate();
  const [shortcut, setShortcut] = useState("Ctrl K");
  useEffect(() => {
    if (navigator.platform.includes("Mac")) setShortcut("⌘ K");
  }, []);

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
    { id: "feed", label: "动态", href: feedHref, dot: snapshot ? pendingUnread ?? hasSpaceAttention : hasSpaceAttention },
    { id: "cue", label: "影伴", href: cueHref },
    { id: "settings", label: "设置", href: settingsHref },
  ];

  const navIcon = (id: CinemaNavTab, mobile: boolean) => {
    if (id === "library") return <LibraryMark size={mobile ? 27 : 23} active={active === id} />;
    if (id === "cue") return <CueFace size={mobile ? 29 : 25} muted={active !== id} />;
    if (id === "feed") return <span className="m2-date-mark" aria-hidden="true">{day}</span>;
    return <Settings size={mobile ? 23 : 20} strokeWidth={1.8} aria-hidden="true" />;
  };

  return (
    <DesktopUpdateProvider>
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
                    layoutId="m2-nav-indicator"
                    className="m2-nav-indicator"
                    aria-hidden="true"
                    transition={
                      prefersReducedMotion
                        ? { duration: 0 }
                        : { type: "spring", stiffness: 420, damping: 34 }
                    }
                  />
                ) : null}
                <span className="m2-nav-tab-label">
                  {navIcon(item.id, false)}
                  {item.label}
                </span>
                {item.dot ? <span className="m2-nav-dot" aria-hidden="true" /> : null}
              </Link>
            ))}
          </nav>

          <div className="m2-topbar-right">
            <DesktopUpdatePill />
            <button
              type="button"
              onClick={() => { setIsland(null); openSearch(""); }}
              className="m2-search-pill"
              aria-label="搜索片库和新片" aria-keyshortcuts="Meta+k Control+k"
            >
              <Search size={18} strokeWidth={1.8} aria-hidden="true" />
              <span className="m2-search-text">搜片名</span>
              <span className="m2-kbd m2-search-kbd" aria-hidden="true">
                {shortcut}
              </span>
            </button>

            <CinemaDevices storageId={storageId} visible={island === "devices"} toggle={value => setIsland(current =>
              value ? "devices" : current === "devices" ? null : current)} />
            <ActivityIsland onPendingUnread={setPendingUnread} storageId={storageId} snapshot={snapshot} open={island === "activity"} onOpenChange={value =>
              setIsland(current => value ? "activity" : current === "activity" ? null : current)} />
          </div>
        </div>
      </header>

      <main className="m2-main">
        <ActivityContext.Provider value={{ storageId, snapshot }}>{children}</ActivityContext.Provider>
      </main>

      <nav className="m2-mobile-bar" aria-label="底部导航">
        {navItems.map(item => (
          <Link key={item.id} href={item.href} aria-current={active === item.id ? "page" : undefined}
            className={`m2-mobile-tab${active === item.id ? " is-active" : ""}`}>
            <span className="relative inline-flex h-7 items-center">
              {navIcon(item.id, true)}
              {item.dot && <span className="m2-nav-dot absolute -right-1.5 top-0" aria-hidden="true" />}
            </span>
            {item.label}
          </Link>
        ))}
      </nav>
    </div>
    </DesktopUpdateProvider>
  );
}
