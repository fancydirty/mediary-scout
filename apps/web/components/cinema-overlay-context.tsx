"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";

import { ACTIVITY_REFRESH_EVENT } from "../lib/activity-poll";
import { getDesktopBridge } from "../lib/desktop-player";
import {
  desktopPlaybackUpdate,
  isPlaybackCutoffForView,
  nextLocalPlaybackExpiry,
  observePlayback,
  PLAYBACK_CUTOFF_EVENT,
  PLAYBACK_LOCAL_LIFETIME_MS,
  pruneExpiredPlayback,
  type LocalPlayback,
  type PlaybackUpdate,
} from "../lib/playback-updates";

export interface MediaSheetTarget {
  tmdbId: number;
  mediaType?: "movie" | "tv" | "anime";
  autoPlay?: boolean;
  seasonNumber?: number | undefined;
  episodeNumber?: number | undefined;
  /** Timeline links name an episode. Continue-watching links must recheck the latest progress. */
  fromTimeline?: boolean;
  localStart?: boolean;
}

interface CinemaOverlayContextValue {
  viewScope?: string | undefined;
  viewGeneration?: number | undefined;
  recentPlayback: LocalPlayback[];
  publishPlayback: (update: PlaybackUpdate) => void;
  mediaTarget: MediaSheetTarget | null;
  openMediaSheet: (target: MediaSheetTarget) => void;
  closeMediaSheet: () => void;
  dismissMediaSheetForNavigation: () => void;
  searchOpen: boolean;
  searchInitialQuery: string;
  openSearch: (initialQuery?: string) => void;
  closeSearch: () => void;
  refreshActivity: (requestKey?: string) => void;
  showToast: (message: string) => void;
}

const CinemaOverlayContext = createContext<CinemaOverlayContextValue | null>(null);

export function dispatchActivityRefresh(requestKey?: string): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(ACTIVITY_REFRESH_EVENT, { detail: { requestKey } }));
  }
}

export function parseOpenMediaFromSearch(search: string): MediaSheetTarget | null {
  const rawSearch = search.startsWith("?") ? search.slice(1) : search;
  if (!rawSearch) return null;
  const params = new URLSearchParams(rawSearch);
  const openRaw = (params.get("open") ?? "").trim();
  if (!/^\d+$/.test(openRaw)) return null;
  const tmdbId = Number(openRaw);
  if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) return null;
  const tRaw = (params.get("t") ?? "").trim();
  const mediaType: "movie" | "tv" | "anime" | undefined =
    tRaw === "movie" || tRaw === "tv" || tRaw === "anime" ? tRaw : undefined;
  return mediaType ? { tmdbId, mediaType } : { tmdbId };
}

export function buildUrlWithMediaSheet(
  currentHref: string,
  target: Pick<MediaSheetTarget, "tmdbId" | "mediaType"> | null,
): string {
  const url = new URL(currentHref, "http://localhost");
  if (target) {
    url.searchParams.set("open", String(target.tmdbId));
    if (target.mediaType) {
      url.searchParams.set("t", target.mediaType);
    } else {
      url.searchParams.delete("t");
    }
  } else {
    url.searchParams.delete("open");
    url.searchParams.delete("t");
  }
  const qs = url.searchParams.toString();
  return `${url.pathname}${qs ? `?${qs}` : ""}${url.hash}`;
}

export type SheetHistoryOpenTransition =
  | { kind: "push"; url: string; nextPushed: true }
  | { kind: "replace"; url: string; nextPushed: boolean }
  | { kind: "noop"; url: string; nextPushed: boolean };

export type SheetHistoryCloseTransition =
  | { kind: "back"; nextPushed: false }
  | { kind: "replace"; url: string; nextPushed: false }
  | { kind: "noop"; nextPushed: false };

export function computeOpenSheetHistoryTransition(
  currentHref: string,
  target: MediaSheetTarget,
  pushedInSession: boolean,
): SheetHistoryOpenTransition {
  const parsedUrl = new URL(currentHref, "http://localhost");
  const currentInUrl = parseOpenMediaFromSearch(parsedUrl.search);
  const urlTarget: Pick<MediaSheetTarget, "tmdbId" | "mediaType"> = target.mediaType
    ? { tmdbId: target.tmdbId, mediaType: target.mediaType }
    : { tmdbId: target.tmdbId };
  const nextUrl = buildUrlWithMediaSheet(currentHref, urlTarget);

  if (!currentInUrl) {
    return { kind: "push", url: nextUrl, nextPushed: true };
  }
  if (
    currentInUrl.tmdbId !== target.tmdbId ||
    (currentInUrl.mediaType ?? undefined) !== (target.mediaType ?? undefined)
  ) {
    return { kind: "replace", url: nextUrl, nextPushed: pushedInSession };
  }
  return { kind: "noop", url: nextUrl, nextPushed: pushedInSession };
}

export function computeCloseSheetHistoryTransition(
  currentHref: string,
  pushedInSession: boolean,
): SheetHistoryCloseTransition {
  const parsedUrl = new URL(currentHref, "http://localhost");
  const currentInUrl = parseOpenMediaFromSearch(parsedUrl.search);
  if (!currentInUrl) {
    return { kind: "noop", nextPushed: false };
  }
  if (pushedInSession) {
    return { kind: "back", nextPushed: false };
  }
  return {
    kind: "replace",
    url: buildUrlWithMediaSheet(currentHref, null),
    nextPushed: false,
  };
}

let nextViewGeneration = 0;

export function CinemaOverlayProvider({ children, viewScope }: { children: ReactNode; viewScope?: string | undefined }) {
  const [viewGeneration] = useState(() => ++nextViewGeneration);
  const [mediaTarget, setMediaTarget] = useState<MediaSheetTarget | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchInitialQuery, setSearchInitialQuery] = useState("");
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pushedHistoryRef = useRef(false);
  const [recentPlayback, setRecentPlayback] = useState<LocalPlayback[]>([]);
  const publishPlayback = useCallback((update: PlaybackUpdate) => {
    const now = Date.now();
    setRecentPlayback(rows => observePlayback(rows, update, now));
  }, []);

  const clearOpenFromUrlReplace = useCallback(() => {
    if (typeof window === "undefined") return;
    if (parseOpenMediaFromSearch(window.location.search)) {
      const cleanUrl = buildUrlWithMediaSheet(window.location.href, null);
      window.history.replaceState(window.history.state, "", cleanUrl);
    }
    pushedHistoryRef.current = false;
  }, []);

  const closeOpenFromUrl = useCallback(() => {
    if (typeof window === "undefined") return;
    const transition = computeCloseSheetHistoryTransition(
      window.location.href,
      pushedHistoryRef.current,
    );
    pushedHistoryRef.current = transition.nextPushed;
    if (transition.kind === "back") {
      window.history.back();
    } else if (transition.kind === "replace") {
      window.history.replaceState(window.history.state, "", transition.url);
    }
  }, []);

  useEffect(() => {
    if (!recentPlayback.length) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const now = Date.now();
      if (recentPlayback.some(row => now - row.at >= PLAYBACK_LOCAL_LIFETIME_MS)) {
        setRecentPlayback(rows => pruneExpiredPlayback(rows, now));
        return;
      }
      const nextExpiry = nextLocalPlaybackExpiry(recentPlayback, now);
      if (nextExpiry === null) return;
      timer = setTimeout(() => {
        const tickNow = Date.now();
        if (tickNow < nextExpiry) {
          schedule();
          return;
        }
        setRecentPlayback(rows => pruneExpiredPlayback(rows, tickNow));
      }, Math.min(Math.max(1, nextExpiry - now), 2_147_483_647));
    };
    schedule();
    return () => clearTimeout(timer);
  }, [recentPlayback]);

  useEffect(() => () => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
  }, []);

  const showToast = useCallback((message: string) => {
    setToastMsg(message);
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => {
      toastTimer.current = null;
      setToastMsg(null);
    }, 3000);
  }, []);

  useEffect(() => {
    const bridge = getDesktopBridge();
    const unsubscribe = bridge?.onMpvEvent?.(event => {
      if (event.type === "progress-save-failed") {
        showToast(event.message ?? "进度保存失败，请检查网络连接");
        return;
      }
      const update = desktopPlaybackUpdate(event);
      if (update) publishPlayback(update);
    });
    const clear = (event: Event) => {
      if (!isPlaybackCutoffForView(event, viewScope, viewGeneration)) return;
      setRecentPlayback([]);
      setMediaTarget(null);
      closeOpenFromUrl();
      dispatchActivityRefresh();
    };
    window.addEventListener(PLAYBACK_CUTOFF_EVENT, clear);
    return () => {
      unsubscribe?.();
      window.removeEventListener(PLAYBACK_CUTOFF_EVENT, clear);
    };
  }, [closeOpenFromUrl, publishPlayback, showToast, viewGeneration, viewScope]);

  const openMediaSheet = useCallback((target: MediaSheetTarget) => {
    // A result opens above its search. Keep the list and query alive for Back.
    setMediaTarget({ ...target });

    if (typeof window !== "undefined") {
      const transition = computeOpenSheetHistoryTransition(
        window.location.href,
        target,
        pushedHistoryRef.current,
      );
      pushedHistoryRef.current = transition.nextPushed;
      if (transition.kind === "push") {
        const prevState =
          typeof window.history.state === "object" && window.history.state !== null
            ? (window.history.state as Record<string, unknown>)
            : {};
        window.history.pushState({ ...prevState, mediarySheet: true }, "", transition.url);
      } else if (transition.kind === "replace") {
        window.history.replaceState(window.history.state, "", transition.url);
      }
    }
  }, []);

  const closeMediaSheet = useCallback(() => {
    setMediaTarget(null);
    closeOpenFromUrl();
  }, [closeOpenFromUrl]);

  const dismissMediaSheetForNavigation = useCallback(() => {
    // Leave ?open= in this history entry so Back can restore the sheet.
    setSearchOpen(false);
    setMediaTarget(null);
    pushedHistoryRef.current = false;
  }, []);

  const openSearch = useCallback(
    (initialQuery = "") => {
      setMediaTarget(null);
      clearOpenFromUrlReplace();
      setSearchInitialQuery(initialQuery);
      setSearchOpen(true);
    },
    [clearOpenFromUrlReplace],
  );

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchInitialQuery("");
  }, []);

  useEffect(() => {
    const syncFromUrl = () => {
      const target = parseOpenMediaFromSearch(window.location.search);
      const hasSheetMarker = Boolean(
        (window.history.state as { mediarySheet?: unknown } | null)?.mediarySheet,
      );
      if (target) {
        pushedHistoryRef.current = hasSheetMarker;
        closeSearch();
        setMediaTarget((prev) =>
          prev &&
          prev.tmdbId === target.tmdbId &&
          (prev.mediaType ?? undefined) === (target.mediaType ?? undefined)
            ? prev
            : target,
        );
      } else {
        pushedHistoryRef.current = false;
        setMediaTarget(null);
      }
    };

    const initialTarget = parseOpenMediaFromSearch(window.location.search);
    if (initialTarget) {
      pushedHistoryRef.current = Boolean(
        (window.history.state as { mediarySheet?: unknown } | null)?.mediarySheet,
      );
      setMediaTarget((prev) => prev ?? initialTarget);
    }

    window.addEventListener("popstate", syncFromUrl);
    return () => window.removeEventListener("popstate", syncFromUrl);
  }, [closeSearch]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (mediaTarget && searchOpen) {
          closeMediaSheet();
        } else if (searchOpen) {
          closeSearch();
        } else {
          openSearch("");
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closeMediaSheet, closeSearch, mediaTarget, openSearch, searchOpen]);

  return (
    <CinemaOverlayContext.Provider
      value={{
        viewScope,
        viewGeneration,
        recentPlayback,
        publishPlayback,
        mediaTarget,
        openMediaSheet,
        closeMediaSheet,
        dismissMediaSheetForNavigation,
        searchOpen,
        searchInitialQuery,
        openSearch,
        closeSearch,
        refreshActivity: dispatchActivityRefresh,
        showToast,
      }}
    >
      {children}
      <div
        role="status"
        aria-live="polite"
        className={`fixed bottom-6 left-1/2 z-[650] -translate-x-1/2 rounded-full border border-[var(--m2-rule-strong)] bg-[var(--m2-paper-2)] px-5 py-3 text-[13px] font-medium text-[var(--m2-ink)] shadow-[var(--m2-shadow-overlay)] transition-[opacity,transform,visibility] duration-200 ${
          toastMsg ? "visible translate-y-0 opacity-100" : "invisible translate-y-4 opacity-0 pointer-events-none"
        }`}
      >
        {toastMsg ?? ""}
      </div>
    </CinemaOverlayContext.Provider>
  );
}

export function useCinemaOverlay(): CinemaOverlayContextValue {
  const ctx = useContext(CinemaOverlayContext);
  if (!ctx) {
    throw new Error("useCinemaOverlay must be used inside CinemaOverlayProvider");
  }
  return ctx;
}
