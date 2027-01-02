"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { CueFace, LibraryMark } from "./mediary-brand";
import { Check, ChevronLeft, ChevronRight, Film, Info, ListFilterPlus, Play, Search, X } from "lucide-react";
import { useReducedMotion } from "motion/react";
import { TrialHint } from "./trial-hint";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover";
import type {
  CinemaContinueItem,
  CinemaLibraryData,
  CinemaPosterEntry,
} from "../lib/cinema-library";
import { activityKey, libraryActivityRuns } from "../lib/activity-observation";
import { useActivityPageRefresh } from "./use-activity";
import { CATALOG_CHANGE_EVENT } from "../lib/activity-poll";
import { nextLocalPlaybackExpiry, withLocalPlayback } from "../lib/playback-updates";
import { useRouter } from "../lib/use-router";
import { tmdbImageUrl } from "../lib/tmdb-image-url";
import { Button } from "./ui/button";
import {
  parseOpenMediaFromSearch,
  useCinemaOverlay,
  type MediaSheetTarget,
} from "./cinema-overlay-context";

import {
  buildWallQueryUrl, filterAndSortLibraryPosters, isCinemaEntryPlayable, isPosterEntryMissing, libraryGenreOptions, parseWallQueryState,
  posterSummary, type WallFilterState,
} from "../lib/library-wall";

export interface InitialOpenMediaTarget {
  tmdbId: number;
  mediaType?: "movie" | "tv" | "anime";
}

export function CinemaLibraryClient({
  data,
  storageId,
  initialQuery = "",
  initialOpen = null,
  initialWallFilters,
}: {
  data: Pick<CinemaLibraryData, "continueWatching" | "posterEntries" | "recentlyAdded" | "inProgress">;
  storageId?: string | undefined;
  initialQuery?: string;
  initialOpen?: InitialOpenMediaTarget | null;
  initialWallFilters?: Partial<WallFilterState>;
}) {
  const { mediaTarget, searchOpen, openMediaSheet, openSearch, recentPlayback } = useCinemaOverlay();
  // Use the unfiltered wall and its first committed state. An existing library,
  // a filter change or navigating to a different drive is not a first import.
  const playable = useMemo(() => data.posterEntries.some(isCinemaEntryPlayable), [data.posterEntries]);
  const [initialWall] = useState(() => ({ storageId, playable }));
  const firstImport = !initialWall.playable && playable && initialWall.storageId === storageId;
  const router = useRouter();
  const latest = recentPlayback?.[0];
  const [playbackNow, setPlaybackNow] = useState(() => Date.now());
  const continueWatching = useMemo(
    () => withLocalPlayback(data.continueWatching, data.posterEntries, recentPlayback, playbackNow),
    [data.continueWatching, data.posterEntries, recentPlayback, playbackNow],
  );
  useEffect(() => {
    if (!recentPlayback?.length) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const now = Date.now();
      const nextExpiry = nextLocalPlaybackExpiry(recentPlayback, playbackNow);
      if (nextExpiry === null) return;
      if (nextExpiry <= now) {
        setPlaybackNow(now);
        return;
      }
      timer = setTimeout(() => {
        const tickNow = Date.now();
        if (tickNow < nextExpiry) {
          schedule();
          return;
        }
        setPlaybackNow(tickNow);
      }, Math.min(Math.max(1, nextExpiry - now), 2_147_483_647));
    };
    schedule();
    return () => clearTimeout(timer);
  }, [recentPlayback, playbackNow]);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const scheduleCatalogRefresh = useCallback(() => {
    clearTimeout(refreshTimerRef.current);
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = undefined;
      router.refresh();
    }, 100);
  }, [router]);
  useEffect(() => {
    window.addEventListener(CATALOG_CHANGE_EVENT, scheduleCatalogRefresh);
    return () => {
      window.removeEventListener(CATALOG_CHANGE_EVENT, scheduleCatalogRefresh);
      clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = undefined;
    };
  }, [scheduleCatalogRefresh]);
  useEffect(() => {
    if (latest?.refresh) scheduleCatalogRefresh();
  }, [latest, scheduleCatalogRefresh]);
  const activity = useActivityPageRefresh(data.inProgress.map(item => activityKey(item.type, item.tmdbId)));
  const inProgress = activity ? libraryActivityRuns(activity.active, storageId) : data.inProgress;
  const [filters, setFilters] = useState<WallFilterState>({
    type: "all", state: "all", sort: "added", ...initialWallFilters,
  });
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

  useEffect(() => {
    const syncWallFromUrl = () => setFilters(parseWallQueryState(window.location.search));
    if (!initialWallFilters) syncWallFromUrl();
    window.addEventListener("popstate", syncWallFromUrl);
    return () => window.removeEventListener("popstate", syncWallFromUrl);
  }, [initialWallFilters]);

  const applyWallFilters = useCallback((next: WallFilterState) => {
    setFilters(next);
    window.history.replaceState(window.history.state, "", buildWallQueryUrl(window.location.href, next));
  }, []);

  const resetWallFilters = () => applyWallFilters({ type: "all", state: "all", sort: filters.sort });

  const posters = useMemo(() => filterAndSortLibraryPosters(
    data.posterEntries, filters, data.recentlyAdded,
  ), [data.posterEntries, data.recentlyAdded, filters]);
  const genreOptions = useMemo(() => libraryGenreOptions(data.posterEntries), [data.posterEntries]);

  const open = (entry: CinemaPosterEntry, autoPlay = false) =>
    openMediaSheet({ tmdbId: entry.tmdbId, mediaType: entry.type, autoPlay });

  if (!data.posterEntries.length && !inProgress.length) {
    return (
      <div className="m2-container">
        <section className="flex min-h-[60dvh] flex-col items-center justify-center gap-7 text-center">
          <LibraryMark size={52} active />
          <h1 className="text-3xl font-semibold tracking-tight">想先看哪部？</h1>
          <div className="flex flex-wrap items-center justify-center gap-3">
            <Button variant="primary" onClick={() => openSearch("")}>
              <Search size={17} aria-hidden="true" />
              搜片名
            </Button>
            <Button variant="secondary" asChild>
              <Link href="/cue">
                <CueFace size={22} />
                让影伴推荐
              </Link>
            </Button>
          </div>
        </section>
      </div>
    );
  }

  return (
    <div className="m2-container m2-library">
      <h1 className="sr-only">片库</h1>
      <TrialHint kind="library" visible={firstImport && !mediaTarget && !searchOpen} />
      {continueWatching.length > 0 && (
        <ContinueRail>
          {continueWatching.map(item => (
            <ContinueWatchingCard key={`${item.type}-${item.tmdbId}`} item={item} onOpenSheet={openMediaSheet} />
          ))}
        </ContinueRail>
      )}

      {inProgress.length > 0 && (
        <section className="m2-pending" aria-label="获取进度">
          <Link href="/activity" className="inline-flex shrink-0 items-center gap-2">
            <span className="m2-pulse" aria-hidden="true" />
            获取进度
            <ChevronRight size={16} aria-hidden="true" />
          </Link>
          <div className="m2-rail-track">
            {inProgress.map(item => {
              const status = "queueLabel" in item && item.queueLabel ? item.queueLabel : item.status === "queued" ? "排队中" : "获取中";
              return (
                <button
                  key={`${item.type}-${item.tmdbId}-${item.title}`}
                  type="button"
                  disabled={!item.tmdbId}
                  className="inline-flex max-w-full shrink-0 items-center gap-2 enabled:cursor-pointer enabled:hover:text-accent-text"
                  onClick={() => openMediaSheet({ tmdbId: item.tmdbId, mediaType: item.type })}
                  aria-label={`${item.title} ${status}`}
                >
                  <span className="truncate">{item.title}</span>
                  <span className="shrink-0 text-ink-2">{status}</span>
                </button>
              );
            })}
          </div>
        </section>
      )}

      {data.posterEntries.length > 0 && (
        <section aria-label="全部片库" className="min-w-0">
          <WallControls filters={filters} change={applyWallFilters} count={posters.length} genreOptions={genreOptions} />
          {posters.length === 0 ? (
            <div className="flex min-h-44 flex-col items-center justify-center gap-4 text-ink-2">
              <p>没有符合条件的作品</p>
              <Button variant="secondary" size="sm" onClick={resetWallFilters}>重置筛选</Button>
            </div>
          ) : (
            <div className="m2-poster-grid">
              {posters.map(entry => (
                <PosterCard key={`${entry.type}-${entry.tmdbId}`} entry={entry} open={open} />
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}

const types = [
  ["all", "全部"], ["movie", "电影"], ["tv", "剧集"], ["anime", "动漫"],
] as const;
const states = [
  ["all", "全部状态"], ["recent", "最近入库"], ["airing", "追更中"], ["missing", "有缺集"], ["complete", "已收齐"],
] as const;
const sorts = [
  ["added", "最近入库"], ["watched", "最近观看"], ["year", "上映年份"], ["title", "片名"],
] as const;

function WallControls({ filters, change, count, genreOptions }: {
  filters: WallFilterState;
  change: (next: WallFilterState) => void;
  count: number;
  genreOptions: readonly (readonly [number, string])[];
}) {
  const [options, setOptions] = useState(false);
  const hasGenre = typeof filters.genre === "number";
  const selectedGenre = typeof filters.genre === "number" ? filters.genre : null;
  const genreLabel = genreOptions.find(([id]) => id === selectedGenre)?.[1] ?? (selectedGenre !== null ? `题材 ${selectedGenre}` : "");
  const stateLabel = states.find(([id]) => id === filters.state)?.[1];
  const sortLabel = sorts.find(([id]) => id === filters.sort)?.[1];
  const stateButtons = (
    <div role="group" aria-label="状态筛选" className="m2-wall-states">
      {states.map(([state, label]) => (
        <button key={state} type="button" aria-pressed={state === filters.state}
          onClick={() => {
            change({ ...filters, state: filters.state === state ? "all" : state });
            setOptions(false);
          }}>
          {label}
        </button>
      ))}
    </div>
  );

  return (
    <div className="m2-wall-controls">
      <div className="m2-wall-types" role="group" aria-label="类型筛选">
        {types.map(([type, label]) => (
          <button key={type} type="button" aria-pressed={filters.type === type} onClick={() => change({ ...filters, type })}>
            {label}
          </button>
        ))}
      </div>
      <span className="m2-wall-count m2-tabular" role="status">共 {count} 部</span>
      <div className="m2-wall-wide">{stateButtons}</div>
      <Popover open={options} onOpenChange={setOptions}>
        <PopoverTrigger asChild>
          <button className="m2-wall-sort" type="button" aria-label={`筛选和排序，${genreLabel ? `${genreLabel}，` : ""}${stateLabel}，按${sortLabel}`}
            data-filtered={hasGenre || filters.state !== "all" || filters.sort !== "added"}>
            <ListFilterPlus size={21} aria-hidden="true" />
            {genreLabel ? <span>{genreLabel}</span> : filters.sort !== "added" && <span>{sortLabel}</span>}
          </button>
        </PopoverTrigger>
        <PopoverContent className="m2-wall-options w-[204px] rounded-2xl p-2" collisionPadding={12}>
          {(genreOptions.length > 0 || hasGenre) && (
            <label className="block px-3 pt-2 text-[13px] text-ink-3">
              题材
              <select className="mt-1 block min-h-11 w-full cursor-pointer text-[15px] text-ink" value={selectedGenre ?? ""}
                onChange={event => { change({ ...filters, genre: Number(event.target.value) || null }); }}>
                <option value="">全部题材</option>
                {selectedGenre !== null && !genreOptions.some(([id]) => id === selectedGenre) && (
                  <option hidden value={selectedGenre}>{genreLabel}</option>
                )}
                {genreOptions.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
              </select>
            </label>
          )}
          <div className="m2-wall-compact">
            <h3>筛选</h3>
            {stateButtons}
          </div>
          <h3>排序方式</h3>
          <div role="group" aria-label="排序方式">
            {sorts.map(([sort, label]) => (
              <button key={sort} type="button" aria-pressed={sort === filters.sort}
                onClick={() => { change({ ...filters, sort }); setOptions(false); }}>
                {label}
                {filters.sort === sort && <Check size={17} aria-hidden="true" />}
              </button>
            ))}
          </div>
        </PopoverContent>
      </Popover>
      {hasGenre && (
        <button className="m2-wall-clear m2-wall-compact" type="button" onClick={() => change({ ...filters, genre: null })}>
          {genreLabel} <X size={14} aria-label="清除题材" />
        </button>
      )}
      {filters.state !== "all" && (
        <button className="m2-wall-clear m2-wall-compact" type="button" onClick={() => change({ ...filters, state: "all" })}>
          {stateLabel} · {count} 部 <X size={14} aria-label="清除筛选" />
        </button>
      )}
    </div>
  );
}

function ContinueRail({ children }: { children: ReactNode }) {
  const track = useRef<HTMLDivElement>(null);
  const [bounds, setBounds] = useState({ prev: false, next: false });
  const reduce = useReducedMotion();

  useEffect(() => {
    const el = track.current;
    if (!el) return;
    const update = () => {
      const prev = el.scrollLeft > 3;
      const next = el.scrollLeft + el.clientWidth < el.scrollWidth - 3;
      setBounds(last => last.prev === prev && last.next === next ? last : { prev, next });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    el.addEventListener("scroll", update, { passive: true });
    return () => {
      el.removeEventListener("scroll", update);
      observer.disconnect();
    };
  }, [children]);

  const page = (dir: number) => {
    const el = track.current;
    if (!el) return;
    const item = el.firstElementChild;
    if (!item) return;
    const stride = item.getBoundingClientRect().width + parseFloat(getComputedStyle(el).columnGap);
    const count = Math.max(1, Math.round(el.clientWidth / stride));
    el.scrollBy({ left: dir * stride * count, behavior: reduce ? "instant" : "smooth" });
  };

  return (
    <section aria-label="继续观看" className="m2-continue">
      <div className="m2-continue-heading">
        <h2>继续观看</h2>
        {(bounds.prev || bounds.next) && (
          <div className="inline-flex gap-1">
            <Button variant="ghost" size="icon" aria-label="向左滚动继续观看" disabled={!bounds.prev} onClick={() => page(-1)}>
              <ChevronLeft size={21} aria-hidden="true" />
            </Button>
            <Button variant="ghost" size="icon" aria-label="向右滚动继续观看" disabled={!bounds.next} onClick={() => page(1)}>
              <ChevronRight size={21} aria-hidden="true" />
            </Button>
          </div>
        )}
      </div>
      <div ref={track} className="m2-rail-track">{children}</div>
    </section>
  );
}

export function ContinueWatchingCard({ item, onOpenSheet }: {
  item: CinemaContinueItem;
  onOpenSheet: (target: MediaSheetTarget) => void;
}) {
  const target = { tmdbId: item.tmdbId, mediaType: item.type,
    ...(item.localStart ? { localStart: true, episodeNumber: item.episodeNumber } : {}),
    ...(item.type !== "movie" ? { seasonNumber: item.seasonNumber } : {}) };
  return (
    <div className="m2-continue-item">
      <button
        type="button"
        data-testid={`continue-play-${item.type}-${item.tmdbId}`}
        aria-label={`${item.subtitle}，${item.remainingLabel}`}
        onClick={() => onOpenSheet({ ...target,
          ...(item.type !== "movie" ? { episodeNumber: item.episodeNumber } : {}), autoPlay: true })}
        className="m2-continue-play"
      >
        <span className="m2-continue-art">
          <Artwork path={item.backdropPath ?? item.posterPath} wide />
          <span className="m2-continue-time m2-tabular">
            <Play size={19} fill="currentColor" aria-hidden="true" />
            {item.isUpNext ? "下一集" : item.remainingLabel}
          </span>
          {!item.isUpNext && item.progressPercent > 0 && (
            <span className="m2-continue-meter"><span style={{ width: `${item.progressPercent}%` }} /></span>
          )}
        </span>
        <span className="m2-continue-caption">
          <strong className="truncate">{item.title}</strong>
          {item.type !== "movie" && item.seasonNumber && item.episodeNumber ? (
            <span className="m2-tabular shrink-0 text-ink-2">第 {item.seasonNumber} 季 · 第 {item.episodeNumber} 集</span>
          ) : null}
        </span>
      </button>
      <button
        type="button"
        data-testid={`continue-info-${item.type}-${item.tmdbId}`}
        aria-label={`查看《${item.title}》详情与选集`}
        title="查看详情"
        onClick={event => {
          event.stopPropagation();
          onOpenSheet({ ...target, autoPlay: false });
        }}
        className="m2-continue-info"
      >
        <Info size={18} aria-hidden="true" />
      </button>
    </div>
  );
}

function Artwork({ path, wide = false }: { path: string | null; wide?: boolean }) {
  const { viewScope } = useCinemaOverlay();
  const src = tmdbImageUrl(path, wide ? "w500" : "w342", viewScope);
  const [failed, setFailed] = useState<string>();
  return src && failed !== src ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={src} loading="lazy" alt="" decoding="async" onError={() => setFailed(src)} />
  ) : <Film size={27} className="text-ink-3" aria-hidden="true" />;
}

function PosterCard({ entry, open }: {
  entry: CinemaPosterEntry;
  open: (entry: CinemaPosterEntry, autoPlay?: boolean) => void;
}) {
  return (
    <div className="m2-wall-card">
      <button type="button" className="m2-poster-card" onClick={() => open(entry)}>
        <span className="m2-poster-art"><Artwork path={entry.posterPath} /></span>
        <strong>{entry.title}</strong>
        <span className="m2-poster-meta m2-tabular" data-missing={isPosterEntryMissing(entry)}>{posterSummary(entry)}</span>
      </button>
      {isCinemaEntryPlayable(entry) && !entry.chooseEpisode && (
        <button type="button" className="m2-poster-play" onClick={() => open(entry, true)}
          aria-label={`播放《${entry.title}》`} title="播放">
          <Play size={17} fill="currentColor" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
