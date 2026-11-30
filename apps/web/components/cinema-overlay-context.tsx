"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";

export interface MediaSheetTarget {
  tmdbId: number;
  mediaType?: "movie" | "tv" | "anime";
  autoPlay?: boolean;
}

interface CinemaOverlayContextValue {
  mediaTarget: MediaSheetTarget | null;
  openMediaSheet: (target: MediaSheetTarget) => void;
  closeMediaSheet: () => void;
  searchOpen: boolean;
  searchInitialQuery: string;
  openSearch: (initialQuery?: string) => void;
  closeSearch: () => void;
  refreshActivity: () => void;
  showToast: (message: string) => void;
}

const CinemaOverlayContext = createContext<CinemaOverlayContextValue | null>(null);

export const ACTIVITY_REFRESH_EVENT = "mediary:activity-refresh";

export function dispatchActivityRefresh(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(ACTIVITY_REFRESH_EVENT));
  }
}

export function CinemaOverlayProvider({ children }: { children: ReactNode }) {
  const [mediaTarget, setMediaTarget] = useState<MediaSheetTarget | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchInitialQuery, setSearchInitialQuery] = useState("");
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const openMediaSheet = useCallback((target: MediaSheetTarget) => {
    setSearchOpen(false);
    setMediaTarget({ ...target });
  }, []);

  const closeMediaSheet = useCallback(() => {
    setMediaTarget(null);
  }, []);

  const openSearch = useCallback((initialQuery = "") => {
    setMediaTarget(null);
    setSearchInitialQuery(initialQuery);
    setSearchOpen(true);
  }, []);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
  }, []);

  const refreshActivity = useCallback(() => {
    dispatchActivityRefresh();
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
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearchOpen((prev) => {
          const next = !prev;
          if (next) setMediaTarget(null);
          return next;
        });
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      if (toastTimer.current) clearTimeout(toastTimer.current);
    };
  }, []);

  return (
    <CinemaOverlayContext.Provider
      value={{
        mediaTarget,
        openMediaSheet,
        closeMediaSheet,
        searchOpen,
        searchInitialQuery,
        openSearch,
        closeSearch,
        refreshActivity,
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
