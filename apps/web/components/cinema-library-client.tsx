"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ChevronRight, Film, Play, Search, Sparkles } from "lucide-react";
import type { CinemaLibraryData, CinemaPosterEntry } from "../lib/cinema-library";
import { tmdbImageUrl } from "../lib/tmdb-image-url";
import { Button } from "./ui/button";
import { useCinemaOverlay } from "./cinema-overlay-context";

type CategoryFilter = "all" | "series" | "movie" | "airing" | "complete";

export interface InitialOpenMediaTarget {
  tmdbId: number;
  mediaType?: "movie" | "tv" | "anime";
}

export function CinemaLibraryClient({
  data,
  initialQuery = "",
  initialOpen = null,
}: {
  data: CinemaLibraryData;
  initialQuery?: string;
  initialOpen?: InitialOpenMediaTarget | null;
}) {
  const router = useRouter();
  const { openMediaSheet, openSearch } = useCinemaOverlay();
  const [heroIndex, setHeroIndex] = useState(0);
  const [category, setCategory] = useState<CategoryFilter>("all");
  const openedInitialKeyRef = useRef<string | null>(null);
  const openedQueryRef = useRef<string>("");

  const initialOpenKey = initialOpen
    ? `${initialOpen.tmdbId}:${initialOpen.mediaType ?? ""}`
    : null;

  // Deep-link `/?open=<tmdbId>&t=<type>` opens the unified MediaDetailSheet once on mount
  useEffect(() => {
    if (!initialOpen || !initialOpenKey) return;
    if (openedInitialKeyRef.current === initialOpenKey) return;
    openedInitialKeyRef.current = initialOpenKey;
    openMediaSheet({
      tmdbId: initialOpen.tmdbId,
      ...(initialOpen.mediaType ? { mediaType: initialOpen.mediaType } : {}),
    });
  }, [initialOpen, initialOpenKey, openMediaSheet]);

  // Legacy `/?q=...` bookmarks open our Dual-Mode Search palette directly (skip when deep-linking a detail sheet)
  useEffect(() => {
    const trimmed = initialQuery.trim();
    if (!trimmed || initialOpenKey) return;
    if (openedQueryRef.current === trimmed) return;
    openedQueryRef.current = trimmed;
    openSearch(trimmed);
  }, [initialOpenKey, initialQuery, openSearch]);

  const activeHero = data.heroItems[heroIndex] ?? data.heroItems[0] ?? null;

  const filteredPosters = data.posterEntries.filter((entry) => {
    if (category === "all") return true;
    if (category === "series") return entry.type === "tv" || entry.type === "anime";
    if (category === "movie") return entry.type === "movie";
    if (category === "airing") return entry.airing;
    return entry.state === "complete";
  });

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

        {/* Shelf 1: Real Continue Watching */}
        {data.continueWatching.length > 0 ? (
          <section className="mb-12" aria-label="继续观看">
            <div className="mb-5 flex items-center justify-between gap-4">
              <h2 className="m-0 text-xl font-semibold tracking-[-0.015em] text-[var(--m2-ink)]">继续观看</h2>
              <Button variant="ghost" size="sm" asChild>
                <Link href="/feed">去动态看看</Link>
              </Button>
            </div>
            <div className="grid grid-cols-1 gap-5 md:grid-cols-3">
              {data.continueWatching.map((item) => {
                const still = tmdbImageUrl(item.backdropPath ?? item.posterPath, "w1280");
                return (
                  <button
                    key={`${item.type}-${item.tmdbId}`}
                    type="button"
                    onClick={() => openMediaSheet({ tmdbId: item.tmdbId, mediaType: item.type })}
                    className="m2-still-card flex min-w-0 cursor-pointer flex-col gap-3 text-left"
                  >
                    <div className="relative aspect-video w-full overflow-hidden rounded-[16px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] transition-[border-color] duration-150 hover:border-[var(--m2-rule-strong)]">
                      {still ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={still} alt={item.title} loading="lazy" decoding="async" className="h-full w-full object-cover" />
                      ) : null}
                      <div className="m2-still-scrim" aria-hidden="true" />
                      <span
                        className="m2-still-play absolute right-3 bottom-4 flex h-[38px] w-[38px] items-center justify-center rounded-full bg-[var(--m2-cta-bg)] text-[var(--m2-cta-ink)] shadow-[var(--m2-shadow-subtle)]"
                        aria-hidden="true"
                      >
                        <Play size={14} fill="currentColor" />
                      </span>
                      <div className="absolute right-0 bottom-0 left-0 h-[3px] bg-[var(--m2-progress-track)]">
                        <div className="h-full bg-[var(--m2-accent)]" style={{ width: `${item.progressPercent}%` }} />
                      </div>
                    </div>
                    <div className="flex min-w-0 items-baseline justify-between gap-3">
                      <span className="truncate text-[15px] font-medium text-[var(--m2-ink)]">{item.subtitle}</span>
                      <span className="m2-tabular shrink-0 whitespace-nowrap text-xs text-[var(--m2-ink-3)]">
                        {item.remainingLabel}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </section>
        ) : null}

        {/* Shelf 2: Pure Uncluttered 6-up Poster Wall */}
        <section className="mb-12" aria-label="全部片库">
          <div className="mb-5 flex flex-wrap items-center justify-between gap-4">
            <h2 className="m-0 text-xl font-semibold tracking-[-0.015em] text-[var(--m2-ink)]">片库收藏</h2>
            <div className="flex flex-wrap items-center gap-1" role="group" aria-label="筛选分类">
              {(
                [
                  { id: "all", label: "全部" },
                  { id: "series", label: "剧集与动画" },
                  { id: "movie", label: "电影" },
                  { id: "airing", label: "追更中" },
                  { id: "complete", label: "已收齐" },
                ] as const
              ).map((pill) => (
                <button
                  key={pill.id}
                  type="button"
                  aria-pressed={category === pill.id}
                  onClick={() => setCategory(pill.id)}
                  className={`h-8 cursor-pointer whitespace-nowrap rounded-full px-3 text-xs font-medium leading-none transition-[background-color,color] duration-150 ${
                    category === pill.id
                      ? "bg-[var(--m2-paper-2)] text-[var(--m2-ink)]"
                      : "text-[var(--m2-ink-2)] hover:bg-[var(--m2-ghost-bg)] hover:text-[var(--m2-ink)]"
                  }`}
                >
                  {pill.label}
                </button>
              ))}
            </div>
          </div>

          {filteredPosters.length === 0 ? (
            <div className="rounded-[20px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] px-6 py-12 text-center text-sm text-[var(--m2-ink-3)]">
              当前分类下暂无影片
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 lg:gap-5">
              {filteredPosters.map((entry) => (
                <PosterCard
                  key={`${entry.type}-${entry.tmdbId}`}
                  entry={entry}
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

function PosterCard({ entry, onOpen }: { entry: CinemaPosterEntry; onOpen: () => void }) {
  const posterSrc = tmdbImageUrl(entry.posterPath, "w342");
  const isSeries = entry.type !== "movie";
  const isPlayable = entry.obtainedEpisodes > 0;
  const subMeta = isSeries
    ? `${entry.year} · ${entry.seasonCount} 季 · ${entry.obtainedEpisodes}/${Math.max(entry.totalAiredEpisodes, entry.obtainedEpisodes)} 集`
    : `${entry.year} · ${entry.state === "reserved" ? "上映预定" : isPlayable ? "电影" : "待获取"}`;

  return (
    <button
      type="button"
      onClick={onOpen}
      className="m2-poster-card flex min-w-0 cursor-pointer flex-col gap-2.5 text-left"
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
