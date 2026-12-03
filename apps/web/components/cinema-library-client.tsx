"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ChevronLeft, ChevronRight, Film, Info, Play, Search, Sparkles } from "lucide-react";
import type {
  CinemaContinueItem,
  CinemaLibraryData,
  CinemaPosterEntry,
} from "../lib/cinema-library";
import { tmdbImageUrl } from "../lib/tmdb-image-url";
import { Button } from "./ui/button";
import {
  parseOpenMediaFromSearch,
  useCinemaOverlay,
  type MediaSheetTarget,
} from "./cinema-overlay-context";

export type WallTypeFilter = "all" | "movie" | "tv" | "anime";
export type WallStateFilter = "all" | "airing" | "missing" | "complete";
export type WallSortMode = "added" | "watched" | "year" | "title";

export interface WallFilterState {
  type: WallTypeFilter;
  state: WallStateFilter;
  sort: WallSortMode;
}

export interface InitialOpenMediaTarget {
  tmdbId: number;
  mediaType?: "movie" | "tv" | "anime";
}

const VALID_WALL_TYPES = new Set<WallTypeFilter>(["all", "movie", "tv", "anime"]);
const VALID_WALL_STATES = new Set<WallStateFilter>(["all", "airing", "missing", "complete"]);
const VALID_WALL_SORTS = new Set<WallSortMode>(["added", "watched", "year", "title"]);

function isPlayablePosterEntry(
  entry: Pick<CinemaPosterEntry, "type" | "state" | "obtainedEpisodes">,
): boolean {
  return entry.type === "movie"
    ? entry.state === "complete" || entry.obtainedEpisodes > 0
    : entry.obtainedEpisodes > 0;
}

export function isPosterEntryMissing(entry: CinemaPosterEntry): boolean {
  if (entry.type !== "movie") {
    return entry.totalAiredEpisodes > entry.obtainedEpisodes;
  }
  return !isPlayablePosterEntry(entry) && entry.state !== "reserved";
}

export function parseWallQueryState(search: string): WallFilterState {
  const raw = search.startsWith("?") ? search.slice(1) : search;
  const params = new URLSearchParams(raw);
  const typeParam = (params.get("type") ?? "").trim() as WallTypeFilter;
  const stateParam = (params.get("state") ?? "").trim() as WallStateFilter;
  const sortParam = (params.get("sort") ?? "").trim() as WallSortMode;
  return {
    type: VALID_WALL_TYPES.has(typeParam) ? typeParam : "all",
    state: VALID_WALL_STATES.has(stateParam) ? stateParam : "all",
    sort: VALID_WALL_SORTS.has(sortParam) ? sortParam : "added",
  };
}

export function buildWallQueryUrl(currentHref: string, next: WallFilterState): string {
  const url = new URL(currentHref, "http://localhost");
  if (next.type !== "all") {
    url.searchParams.set("type", next.type);
  } else {
    url.searchParams.delete("type");
  }
  if (next.state !== "all") {
    url.searchParams.set("state", next.state);
  } else {
    url.searchParams.delete("state");
  }
  if (next.sort !== "added") {
    url.searchParams.set("sort", next.sort);
  } else {
    url.searchParams.delete("sort");
  }
  const qs = url.searchParams.toString();
  return `${url.pathname}${qs ? `?${qs}` : ""}${url.hash}`;
}

function compareByAddedDesc(a: CinemaPosterEntry, b: CinemaPosterEntry): number {
  const hasA = Boolean(a.addedAt);
  const hasB = Boolean(b.addedAt);
  if (hasA !== hasB) return hasA ? -1 : 1;
  if (a.addedAt && b.addedAt && a.addedAt !== b.addedAt) {
    return b.addedAt.localeCompare(a.addedAt);
  }
  if (a.year !== b.year) return b.year - a.year;
  const relA = a.releaseDate ?? "";
  const relB = b.releaseDate ?? "";
  if (relA !== relB) return relB.localeCompare(relA);
  return a.title.localeCompare(b.title, "zh-CN");
}

export function filterAndSortLibraryPosters(
  entries: readonly CinemaPosterEntry[],
  filters: WallFilterState,
): CinemaPosterEntry[] {
  const filtered = entries.filter((entry) => {
    if (filters.type !== "all" && entry.type !== filters.type) {
      return false;
    }
    if (filters.state === "airing" && !entry.airing) {
      return false;
    }
    if (filters.state === "missing" && !isPosterEntryMissing(entry)) {
      return false;
    }
    if (filters.state === "complete" && entry.state !== "complete") {
      return false;
    }
    return true;
  });

  return [...filtered].sort((a, b) => {
    if (filters.sort === "watched") {
      const hasW_A = Boolean(a.lastPlayedAt);
      const hasW_B = Boolean(b.lastPlayedAt);
      if (hasW_A !== hasW_B) return hasW_A ? -1 : 1;
      if (a.lastPlayedAt && b.lastPlayedAt && a.lastPlayedAt !== b.lastPlayedAt) {
        return b.lastPlayedAt.localeCompare(a.lastPlayedAt);
      }
      return compareByAddedDesc(a, b);
    }
    if (filters.sort === "year") {
      if (a.year !== b.year) return b.year - a.year;
      const relA = a.releaseDate ?? "";
      const relB = b.releaseDate ?? "";
      if (relA !== relB) return relB.localeCompare(relA);
      return a.title.localeCompare(b.title, "zh-CN");
    }
    if (filters.sort === "title") {
      const cmp = a.title.localeCompare(b.title, "zh-CN");
      if (cmp !== 0) return cmp;
      return b.year - a.year;
    }
    return compareByAddedDesc(a, b);
  });
}

export function CinemaLibraryClient({
  data,
  initialQuery = "",
  initialOpen = null,
  initialWallFilters,
}: {
  data: CinemaLibraryData;
  initialQuery?: string;
  initialOpen?: InitialOpenMediaTarget | null;
  initialWallFilters?: Partial<WallFilterState>;
}) {
  const router = useRouter();
  const { mediaTarget, openMediaSheet, openSearch } = useCinemaOverlay();
  const [heroIndex, setHeroIndex] = useState(0);
  const [typeFilter, setTypeFilter] = useState<WallTypeFilter>(initialWallFilters?.type ?? "all");
  const [stateFilter, setStateFilter] = useState<WallStateFilter>(initialWallFilters?.state ?? "all");
  const [sortMode, setSortMode] = useState<WallSortMode>(initialWallFilters?.sort ?? "added");
  const openedInitialKeyRef = useRef<string | null>(null);
  const openedQueryRef = useRef<string>("");

  const initialOpenKey = initialOpen
    ? `${initialOpen.tmdbId}:${initialOpen.mediaType ?? ""}`
    : null;

  // Deep-link `/?open=<tmdbId>&t=<type>`: CinemaOverlayProvider handles URL `?open=` globally
  // without pushing duplicate history entries; keep this fallback guarded so prop-only invocations work cleanly.
  useEffect(() => {
    if (!initialOpen || !initialOpenKey) return;
    if (openedInitialKeyRef.current === initialOpenKey) return;
    openedInitialKeyRef.current = initialOpenKey;
    if (
      mediaTarget &&
      mediaTarget.tmdbId === initialOpen.tmdbId &&
      (mediaTarget.mediaType ?? undefined) === (initialOpen.mediaType ?? undefined)
    ) {
      return;
    }
    if (typeof window !== "undefined") {
      const inUrl = parseOpenMediaFromSearch(window.location.search);
      if (inUrl && inUrl.tmdbId === initialOpen.tmdbId) {
        // CinemaOverlayProvider's URL effect owns initial `?open=` hydration without double pushState
        return;
      }
    }
    openMediaSheet({
      tmdbId: initialOpen.tmdbId,
      ...(initialOpen.mediaType ? { mediaType: initialOpen.mediaType } : {}),
    });
  }, [initialOpen, initialOpenKey, mediaTarget, openMediaSheet]);

  // Legacy `/?q=...` bookmarks open our Dual-Mode Search palette directly (skip when deep-linking a detail sheet)
  useEffect(() => {
    const trimmed = initialQuery.trim();
    if (!trimmed || initialOpenKey) return;
    if (openedQueryRef.current === trimmed) return;
    openedQueryRef.current = trimmed;
    openSearch(trimmed);
  }, [initialOpenKey, initialQuery, openSearch]);

  // Initialize and sync wall filters (`type`, `state`, `sort`) with URL query parameters
  useEffect(() => {
    const syncWallFromUrl = () => {
      const parsed = parseWallQueryState(window.location.search);
      setTypeFilter(parsed.type);
      setStateFilter(parsed.state);
      setSortMode(parsed.sort);
    };
    if (!initialWallFilters) {
      syncWallFromUrl();
    }
    window.addEventListener("popstate", syncWallFromUrl);
    return () => window.removeEventListener("popstate", syncWallFromUrl);
  }, [initialWallFilters]);

  const applyWallFilters = useCallback((next: WallFilterState) => {
    setTypeFilter(next.type);
    setStateFilter(next.state);
    setSortMode(next.sort);
    if (typeof window !== "undefined") {
      const nextUrl = buildWallQueryUrl(window.location.href, next);
      window.history.replaceState(window.history.state, "", nextUrl);
    }
  }, []);

  const resetWallFilters = useCallback(() => {
    applyWallFilters({ type: "all", state: "all", sort: sortMode });
  }, [applyWallFilters, sortMode]);

  const activeHero = data.heroItems[heroIndex] ?? data.heroItems[0] ?? null;
  const recentlyAdded = data.recentlyAdded ?? [];

  const filteredPosters = useMemo(
    () =>
      filterAndSortLibraryPosters(data.posterEntries, {
        type: typeFilter,
        state: stateFilter,
        sort: sortMode,
      }),
    [data.posterEntries, sortMode, stateFilter, typeFilter],
  );

  if (data.posterEntries.length === 0 && data.inProgress.length === 0) {
    return (
      <div className="m2-container">
        <section className="flex min-h-[460px] flex-col items-start justify-center rounded-[24px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] px-8 py-14 sm:px-14">
          <h1 className="m2-display mb-3 max-w-[18ch] text-3xl font-semibold tracking-[-0.025em] text-[var(--m2-ink)] sm:text-5xl">
            开始收藏你的第一部影片
          </h1>
          <p className="mb-8 max-w-[52ch] text-[15px] leading-relaxed text-[var(--m2-ink-2)]">
            点顶部搜索（桌面端可按 ⌘K）输入确切片名即可直接一键入库；也可以打开影伴，说说你喜欢的导演或今晚的心情，让它帮你挑片、入库并配齐字幕。
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <Button variant="primary" onClick={() => openSearch("")}>
              <Search size={15} aria-hidden="true" />
              搜片直接获取
            </Button>
            <Button variant="secondary" asChild>
              <Link href="/cue">
                <Sparkles size={15} aria-hidden="true" />
                打开影伴挑片
              </Link>
            </Button>
          </div>
        </section>
      </div>
    );
  }

  return (
    <>
      {/* Full-Bleed Photographic Cinema Hero */}
      {activeHero ? (
        <section className="m2-hero" aria-label="精选影片">
          {tmdbImageUrl(activeHero.backdropPath ?? activeHero.posterPath, "w1280") ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={tmdbImageUrl(activeHero.backdropPath ?? activeHero.posterPath, "w1280")!}
              alt={activeHero.title}
              className="absolute inset-0 h-full w-full object-cover object-[center_22%] opacity-90 transition-opacity duration-300"
            />
          ) : null}
          <div className="m2-hero-scrim-bottom" aria-hidden="true" />
          <div className="m2-hero-scrim-left" aria-hidden="true" />

          <div className="relative z-[2] mx-auto grid w-full max-w-[var(--m2-page-max)] grid-cols-1 items-end gap-6 px-[var(--m2-page-gutter)] pt-12 pb-8 sm:gap-8 sm:pt-10 sm:pb-12 md:grid-cols-[minmax(0,1fr)_auto]">
            <div className="min-w-0 max-w-[56ch]">
              <p className="m2-tabular mb-2.5 text-xs font-medium text-[var(--m2-ink-2)] sm:mb-3">
                {activeHero.metaLine}
              </p>
              <h1 className="m2-display mb-2.5 text-[clamp(1.75rem,4.5vw,3.375rem)] font-semibold leading-[1.1] tracking-[-0.025em] text-[var(--m2-ink)] sm:mb-3">
                {activeHero.title}
              </h1>
              <p className="mb-5 line-clamp-2 max-w-[50ch] text-[14px] leading-[1.6] text-[var(--m2-ink-2)] sm:mb-6 sm:text-[15px]">
                {activeHero.overview}
              </p>

              {activeHero.progressPercent > 0 && activeHero.remainingLabel ? (
                <div className="mb-5 flex max-w-[320px] items-center gap-3 sm:mb-6">
                  <div className="h-[3px] flex-1 overflow-hidden rounded-full bg-[var(--m2-progress-track)]">
                    <div
                      className="h-full rounded-full bg-[var(--m2-accent)]"
                      style={{ width: `${activeHero.progressPercent}%` }}
                    />
                  </div>
                  <span className="m2-tabular whitespace-nowrap text-xs text-[var(--m2-ink-2)]">
                    {activeHero.remainingLabel}
                  </span>
                </div>
              ) : null}

              <div className="flex flex-wrap items-center gap-2.5 sm:gap-3">
                {activeHero.playable ? (
                  <>
                    <Button
                      variant="primary"
                      data-testid="hero-play-btn"
                      className="max-sm:h-10 max-sm:px-4"
                      onClick={() =>
                        openMediaSheet({
                          tmdbId: activeHero.tmdbId,
                          mediaType: activeHero.type,
                          autoPlay: true,
                        })
                      }
                    >
                      <Play size={14} fill="currentColor" aria-hidden="true" />
                      {activeHero.progressPercent > 0 ? "继续观看" : "立即播放"}
                    </Button>
                    <Button
                      variant="heroGhost"
                      className="max-sm:h-10 max-sm:px-4"
                      onClick={() =>
                        openMediaSheet({
                          tmdbId: activeHero.tmdbId,
                          mediaType: activeHero.type,
                          autoPlay: false,
                        })
                      }
                    >
                      {activeHero.type === "movie" ? "影片详情" : "选集与详情"}
                    </Button>
                  </>
                ) : (
                  <Button
                    variant="primary"
                    className="max-sm:h-10 max-sm:px-4"
                    onClick={() =>
                      openMediaSheet({
                        tmdbId: activeHero.tmdbId,
                        mediaType: activeHero.type,
                      })
                    }
                  >
                    查看详情与获取
                  </Button>
                )}
                <Button
                  variant="heroGhost"
                  className="max-sm:h-10 max-sm:px-4"
                  onClick={() =>
                    router.push(
                      `/cue?ask=${encodeURIComponent(`帮我找和《${activeHero.title}》风格相近的高分影视，先看看片库有没有`)}`,
                    )
                  }
                >
                  问影伴
                </Button>
              </div>
            </div>

            {data.heroItems.length > 1 ? (
              <div
                className="flex min-w-0 max-w-full flex-row flex-nowrap items-center gap-1.5 overflow-x-auto pr-6 pb-0.5 [mask-image:linear-gradient(to_right,black_84%,transparent)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden sm:pr-0 sm:[mask-image:none] md:flex-col md:items-end md:overflow-visible"
                role="group"
                aria-label="切换精选影片"
              >
                {data.heroItems.map((item, idx) => (
                  <button
                    key={`${item.type}-${item.tmdbId}`}
                    type="button"
                    aria-pressed={idx === heroIndex}
                    onClick={() => setHeroIndex(idx)}
                    className={`inline-flex shrink-0 cursor-pointer items-center gap-2.5 whitespace-nowrap rounded-full px-3.5 py-2 text-xs font-medium leading-none backdrop-blur-md transition-[background-color,color] duration-150 md:rounded-[12px] ${
                      idx === heroIndex
                        ? "bg-[var(--m2-hero-btn-bg)] text-[var(--m2-ink)] ring-1 ring-white/15"
                        : "bg-black/35 text-white/75 hover:bg-[var(--m2-ghost-bg)] hover:text-[var(--m2-ink)] md:bg-transparent md:text-[var(--m2-ink-3)]"
                    }`}
                  >
                    <span className="max-w-[160px] truncate md:max-w-[220px]">{item.title}</span>
                    <span
                      className={`h-[2px] w-4 shrink-0 rounded-full ${
                        idx === heroIndex ? "bg-[var(--m2-accent)]" : "bg-[var(--m2-rule-strong)]"
                      }`}
                      aria-hidden="true"
                    />
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        </section>
      ) : null}

      <div className="m2-container">
        {/* Shelf 0: In-Progress Acquisitions (visible even before first title lands in library) */}
        {data.inProgress.length > 0 ? (
          <section className="mb-10" aria-label="正在获取中">
            <div className="mb-4 flex items-center justify-between gap-4">
              <div className="flex items-center gap-2.5">
                <span className="m2-pulse" aria-hidden="true" />
                <h2 className="m-0 text-xl font-semibold tracking-[-0.015em] text-[var(--m2-ink)]">
                  正在获取中
                </h2>
                <span className="m2-tabular rounded-full border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-2)] px-2 py-0.5 text-xs text-[var(--m2-ink-2)]">
                  {data.inProgress.length}
                </span>
              </div>
            </div>
            <div className="m2-shelf-container">
              <div className="m2-shelf-grid m2-shelf-grid-6">
                {data.inProgress.map((item) => {
                  const poster = tmdbImageUrl(item.posterPath, "w342");
                  const cardInner = (
                    <>
                      <div className="relative aspect-[2/3] w-full overflow-hidden rounded-[12px] border border-[var(--m2-accent-ring)] bg-[var(--m2-paper-1)]">
                        {poster ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            src={poster}
                            alt={item.title}
                            loading="lazy"
                            decoding="async"
                            className="h-full w-full object-cover opacity-75"
                          />
                        ) : (
                          <div className="flex h-full w-full items-center justify-center px-3 text-center text-xs text-[var(--m2-ink-3)]">
                            {item.title}
                          </div>
                        )}
                        <span className="absolute right-2 bottom-2 inline-flex items-center gap-1.5 rounded-full bg-black/75 px-2.5 py-1 text-[11px] font-medium text-[var(--m2-accent-text)] backdrop-blur-sm">
                          <span className="m2-pulse" aria-hidden="true" />
                          获取中
                        </span>
                      </div>
                      <div className="min-w-0">
                        <p className="m-0 truncate text-sm font-medium text-[var(--m2-ink)]">{item.title}</p>
                        <p className="m2-tabular m-0 text-xs text-[var(--m2-ink-3)]">{item.year || "片源寻找中"}</p>
                      </div>
                    </>
                  );
                  if (item.tmdbId) {
                    return (
                      <button
                        key={`${item.type}-${item.tmdbId}`}
                        type="button"
                        onClick={() => openMediaSheet({ tmdbId: item.tmdbId, mediaType: item.type })}
                        className="flex min-w-0 cursor-pointer flex-col gap-2 text-left"
                        aria-label={`${item.title} 正在获取中，点击查看详情`}
                      >
                        {cardInner}
                      </button>
                    );
                  }
                  return (
                    <div
                      key={`${item.type}-${item.tmdbId}`}
                      className="flex min-w-0 flex-col gap-2"
                      aria-label={`${item.title} 正在获取中`}
                    >
                      {cardInner}
                    </div>
                  );
                })}
              </div>
            </div>
          </section>
        ) : null}

        {/* Rail 1: Continue Watching & Up Next (Horizontal 16:9 Scroll Rail, up to 15 items) */}
        {data.continueWatching.length > 0 ? (
          <section className="mb-12" aria-label="继续观看">
            <div className="mb-4 flex items-center justify-between gap-4">
              <h2 className="m-0 text-xl font-semibold tracking-[-0.015em] text-[var(--m2-ink)]">继续观看</h2>
              <Button variant="ghost" size="sm" asChild>
                <Link href="/feed">去动态看看</Link>
              </Button>
            </div>
            <HorizontalScrollRail label="继续观看" itemCount={data.continueWatching.length}>
              {data.continueWatching.map((item) => (
                <ContinueWatchingCard
                  key={`${item.type}-${item.tmdbId}`}
                  item={item}
                  onOpenSheet={openMediaSheet}
                />
              ))}
            </HorizontalScrollRail>
          </section>
        ) : null}

        {/* Rail 2: Recently Added (Horizontal 2:3 Poster Scroll Rail, up to 15 items) */}
        {recentlyAdded.length > 0 ? (
          <section className="mb-12" aria-label="最近入库">
            <div className="mb-4 flex items-center justify-between gap-4">
              <h2 className="m-0 text-xl font-semibold tracking-[-0.015em] text-[var(--m2-ink)]">最近入库</h2>
            </div>
            <HorizontalScrollRail label="最近入库" itemCount={recentlyAdded.length}>
              {recentlyAdded.map((entry) => (
                <div
                  key={`recent-${entry.type}-${entry.tmdbId}`}
                  className="w-[152px] shrink-0 snap-start sm:w-[172px]"
                >
                  <PosterCard
                    entry={entry}
                    onOpen={() => openMediaSheet({ tmdbId: entry.tmdbId, mediaType: entry.type })}
                  />
                </div>
              ))}
            </HorizontalScrollRail>
          </section>
        ) : null}

        {/* Full Library Wall: Split Type + Status Filters + Sort + Live Count */}
        <section className="mb-12" aria-label="全部片库">
          <div className="mb-5 flex flex-col gap-3.5 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex items-baseline gap-2.5">
              <h2 className="m-0 text-xl font-semibold tracking-[-0.015em] text-[var(--m2-ink)]">片库收藏</h2>
              <span className="m2-tabular text-xs font-medium text-[var(--m2-ink-3)]">
                共 {filteredPosters.length} 部
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <div className="flex flex-wrap items-center gap-1" role="group" aria-label="类型筛选">
                {(
                  [
                    { id: "all", label: "全部" },
                    { id: "movie", label: "电影" },
                    { id: "tv", label: "剧集" },
                    { id: "anime", label: "动画" },
                  ] as const
                ).map((pill) => (
                  <button
                    key={pill.id}
                    type="button"
                    aria-pressed={typeFilter === pill.id}
                    onClick={() => applyWallFilters({ type: pill.id, state: stateFilter, sort: sortMode })}
                    className={`h-8 cursor-pointer whitespace-nowrap rounded-full px-3 text-xs font-medium leading-none transition-[background-color,color] duration-150 ${
                      typeFilter === pill.id
                        ? "bg-[var(--m2-paper-2)] text-[var(--m2-ink)]"
                        : "text-[var(--m2-ink-2)] hover:bg-[var(--m2-ghost-bg)] hover:text-[var(--m2-ink)]"
                    }`}
                  >
                    {pill.label}
                  </button>
                ))}
              </div>

              <span className="hidden h-4 w-px bg-[var(--m2-rule-subtle)] sm:inline-block" aria-hidden="true" />

              <div className="flex flex-wrap items-center gap-1" role="group" aria-label="状态筛选">
                {(
                  [
                    { id: "all", label: "全部状态" },
                    { id: "airing", label: "追更中" },
                    { id: "missing", label: "有缺集" },
                    { id: "complete", label: "已收齐" },
                  ] as const
                ).map((pill) => (
                  <button
                    key={pill.id}
                    type="button"
                    aria-pressed={stateFilter === pill.id}
                    onClick={() => applyWallFilters({ type: typeFilter, state: pill.id, sort: sortMode })}
                    className={`h-8 cursor-pointer whitespace-nowrap rounded-full px-3 text-xs font-medium leading-none transition-[background-color,color] duration-150 ${
                      stateFilter === pill.id
                        ? "bg-[var(--m2-paper-2)] text-[var(--m2-ink)]"
                        : "text-[var(--m2-ink-2)] hover:bg-[var(--m2-ghost-bg)] hover:text-[var(--m2-ink)]"
                    }`}
                  >
                    {pill.label}
                  </button>
                ))}
              </div>

              <span className="hidden h-4 w-px bg-[var(--m2-rule-subtle)] sm:inline-block" aria-hidden="true" />

              <label className="inline-flex items-center gap-1.5 text-xs text-[var(--m2-ink-3)]">
                <span className="sr-only">排序方式</span>
                <select
                  aria-label="排序方式"
                  value={sortMode}
                  onChange={(e) =>
                    applyWallFilters({
                      type: typeFilter,
                      state: stateFilter,
                      sort: e.target.value as WallSortMode,
                    })
                  }
                  className="m2-select !min-h-8 !w-auto !rounded-full !bg-[var(--m2-paper-1)] !py-1 !pr-7 !pl-3 text-xs font-medium text-[var(--m2-ink-2)]"
                >
                  <option value="added">最近入库</option>
                  <option value="watched">最近观看</option>
                  <option value="year">年份</option>
                  <option value="title">片名</option>
                </select>
              </label>
            </div>
          </div>

          {filteredPosters.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-3 rounded-[20px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] px-6 py-12 text-center">
              <p className="m-0 text-sm text-[var(--m2-ink-3)]">当前筛选条件下暂无影片</p>
              {typeFilter !== "all" || stateFilter !== "all" ? (
                <Button variant="secondary" size="sm" onClick={resetWallFilters}>
                  重置筛选
                </Button>
              ) : null}
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 lg:gap-5">
              {filteredPosters.map((entry) => (
                <PosterCard
                  key={`${entry.type}-${entry.tmdbId}`}
                  entry={entry}
                  wallCard
                  onOpen={() => openMediaSheet({ tmdbId: entry.tmdbId, mediaType: entry.type })}
                />
              ))}
            </div>
          )}
        </section>

        {/* Quiet Dual-Entry Bridge */}
        <section className="flex flex-col items-start justify-between gap-6 rounded-[20px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] px-6 py-6 sm:flex-row sm:items-center sm:px-8">
          <div>
            <h2 className="m-0 mb-1 text-[17px] font-semibold text-[var(--m2-ink)]">
              知道片名直接搜，不知道片名问影伴
            </h2>
            <p className="m-0 text-[13px] text-[var(--m2-ink-2)]">
              点顶部搜索（桌面端按 ⌘K）可直接检索全网影视并一键入库，不走对话；拿不定主意或想定制片单再交给影伴。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button variant="secondary" onClick={() => openSearch("")}>
              搜片直接获取
            </Button>
            <Button variant="primary" asChild>
              <Link href="/cue">打开影伴</Link>
            </Button>
          </div>
        </section>
      </div>
    </>
  );
}

function HorizontalScrollRail({
  label,
  itemCount,
  children,
}: {
  label: string;
  itemCount: number;
  children: ReactNode;
}) {
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [canPrev, setCanPrev] = useState(false);
  const [canNext, setCanNext] = useState(false);

  const updateScrollBounds = useCallback(() => {
    const el = trackRef.current;
    if (!el) return;
    setCanPrev(el.scrollLeft > 4);
    setCanNext(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  }, []);

  useEffect(() => {
    updateScrollBounds();
    const el = trackRef.current;
    if (!el) return;
    el.addEventListener("scroll", updateScrollBounds, { passive: true });
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => updateScrollBounds());
      ro.observe(el);
    }
    return () => {
      el.removeEventListener("scroll", updateScrollBounds);
      ro?.disconnect();
    };
  }, [itemCount, updateScrollBounds]);

  const scrollByPage = (dir: -1 | 1) => {
    const el = trackRef.current;
    if (!el) return;
    const step = Math.max(280, Math.round(el.clientWidth * 0.82));
    el.scrollBy({ left: dir * step, behavior: "smooth" });
  };

  return (
    <div className="m2-rail-wrap">
      {canPrev ? (
        <button
          type="button"
          onClick={() => scrollByPage(-1)}
          aria-label={`向左滚动${label}`}
          className="m2-rail-arrow m2-rail-arrow-prev"
        >
          <ChevronLeft size={16} aria-hidden="true" />
        </button>
      ) : null}
      <div ref={trackRef} className="m2-rail-track">
        {children}
      </div>
      {canNext ? (
        <button
          type="button"
          onClick={() => scrollByPage(1)}
          aria-label={`向右滚动${label}`}
          className="m2-rail-arrow m2-rail-arrow-next"
        >
          <ChevronRight size={16} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

export function ContinueWatchingCard({
  item,
  onOpenSheet,
}: {
  item: CinemaContinueItem;
  onOpenSheet: (target: MediaSheetTarget) => void;
}) {
  const still = tmdbImageUrl(item.backdropPath ?? item.posterPath, "w1280");
  return (
    <div className="m2-still-card relative w-[78vw] max-w-[320px] shrink-0 snap-start sm:w-[296px] md:w-[312px]">
      <button
        type="button"
        data-testid={`continue-play-${item.type}-${item.tmdbId}`}
        onClick={() =>
          onOpenSheet({
            tmdbId: item.tmdbId,
            mediaType: item.type,
            autoPlay: true,
          })
        }
        className="flex w-full cursor-pointer flex-col gap-3 text-left"
      >
        <div className="relative aspect-video w-full overflow-hidden rounded-[16px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] transition-[border-color] duration-150 hover:border-[var(--m2-rule-strong)]">
          {still ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={still}
              alt={item.title}
              loading="lazy"
              decoding="async"
              className="h-full w-full object-cover"
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center px-4 text-center text-xs text-[var(--m2-ink-3)]">
              {item.title}
            </div>
          )}
          <div className="m2-still-scrim" aria-hidden="true" />
          {item.isUpNext ? (
            <span className="m2-badge m2-badge-ok absolute bottom-3 left-3 z-[1]">接着看</span>
          ) : null}
          <span
            className="m2-still-play absolute right-3 bottom-4 z-[1] flex h-[38px] w-[38px] items-center justify-center rounded-full bg-[var(--m2-cta-bg)] text-[var(--m2-cta-ink)] shadow-[var(--m2-shadow-subtle)]"
            aria-hidden="true"
          >
            <Play size={14} fill="currentColor" />
          </span>
          {!item.isUpNext && item.progressPercent > 0 ? (
            <div className="absolute right-0 bottom-0 left-0 h-[3px] bg-[var(--m2-progress-track)]">
              <div
                className="h-full bg-[var(--m2-accent)]"
                style={{ width: `${item.progressPercent}%` }}
              />
            </div>
          ) : null}
        </div>
        <div className="flex min-w-0 items-baseline justify-between gap-3">
          <span className="truncate text-[15px] font-medium text-[var(--m2-ink)]">
            {item.subtitle}
          </span>
          <span className="m2-tabular shrink-0 whitespace-nowrap text-xs text-[var(--m2-ink-3)]">
            {item.remainingLabel}
          </span>
        </div>
      </button>

      <button
        type="button"
        data-testid={`continue-info-${item.type}-${item.tmdbId}`}
        aria-label={`查看《${item.title}》详情与选集`}
        onClick={(e) => {
          e.stopPropagation();
          onOpenSheet({
            tmdbId: item.tmdbId,
            mediaType: item.type,
            autoPlay: false,
          });
        }}
        className="absolute top-2.5 right-2.5 z-[2] flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border border-[var(--m2-rule)] bg-[var(--m2-hero-btn-bg)] text-[var(--m2-ink-2)] backdrop-blur-md transition-[background-color,color,border-color] duration-150 hover:border-[var(--m2-rule-strong)] hover:bg-[var(--m2-hero-btn-hover)] hover:text-[var(--m2-ink)]"
      >
        <Info size={15} aria-hidden="true" />
      </button>
    </div>
  );
}

function PosterCard({
  entry,
  wallCard = false,
  onOpen,
}: {
  entry: CinemaPosterEntry;
  wallCard?: boolean;
  onOpen: () => void;
}) {
  const posterSrc = tmdbImageUrl(entry.posterPath, "w342");
  const isSeries = entry.type !== "movie";
  const isPlayable = isPlayablePosterEntry(entry);
  const subMeta = isSeries
    ? `${entry.year} · ${entry.seasonCount} 季 · ${entry.obtainedEpisodes}/${Math.max(entry.totalAiredEpisodes, entry.obtainedEpisodes)} 集`
    : `${entry.year} · ${entry.state === "reserved" ? "上映预定" : isPlayable ? "电影" : "待获取"}`;

  return (
    <button
      type="button"
      onClick={onOpen}
      className={`m2-poster-card${wallCard ? " m2-wall-card" : ""} flex w-full min-w-0 cursor-pointer flex-col gap-2.5 text-left`}
    >
      <div className="relative aspect-[2/3] w-full overflow-hidden rounded-[12px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] transition-[border-color] duration-150 hover:border-[var(--m2-rule-strong)]">
        {posterSrc ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={posterSrc}
            alt={entry.title}
            loading="lazy"
            decoding="async"
            className="h-full w-full object-cover"
          />
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center gap-2 p-3 text-center text-[var(--m2-ink-3)]">
            <Film size={20} aria-hidden="true" />
            <span className="line-clamp-2 text-xs font-medium">{entry.title}</span>
          </div>
        )}
        <div className="m2-poster-hover" aria-hidden="true">
          <span className="text-xs font-medium text-[var(--m2-ink)]">
            {isPlayable && isSeries ? "选集播放" : "查看详情"}
          </span>
          {isPlayable ? (
            <span className="inline-flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-full bg-[var(--m2-cta-bg)] text-[var(--m2-cta-ink)] shadow-[var(--m2-shadow-subtle)]">
              <Play size={13} fill="currentColor" />
            </span>
          ) : (
            <span className="inline-flex h-[34px] w-[34px] shrink-0 items-center justify-center rounded-full border border-[var(--m2-rule)] bg-[var(--m2-paper-2)]/90 text-[var(--m2-ink)] shadow-[var(--m2-shadow-subtle)] backdrop-blur-sm">
              <ChevronRight size={15} />
            </span>
          )}
        </div>
      </div>
      <div className="truncate text-[13px] font-medium leading-[1.35] text-[var(--m2-ink)]">
        {entry.title}
      </div>
      <div className="m2-tabular -mt-1.5 truncate text-xs text-[var(--m2-ink-3)]">{subMeta}</div>
    </button>
  );
}
