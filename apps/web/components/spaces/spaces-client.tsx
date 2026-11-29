"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Film, Play, Plus, Sparkles, Trash2 } from "lucide-react";
import type { SpacesPageData } from "../../lib/spaces/server-data";
import { deriveRuleSummary, type SpaceRecipe } from "../../lib/spaces/recipe";
import { tmdbImageUrl } from "../../lib/tmdb-image-url";
import { Button } from "../ui/button";
import { useCinemaOverlay } from "../cinema-overlay-context";
import { filterEntriesByRecipe, JsonRenderCustomSpace } from "./json-render-space";

const WEEK_NAMES = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

export function SpacesClient({ data }: { data: SpacesPageData }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { openMediaSheet, showToast } = useCinemaOverlay();

  const initialTab = searchParams.get("space") || "tonight";
  const [activeSpace, setActiveSpace] = useState<string>(initialTab);
  const [tonightRecipe, setTonightRecipe] = useState<SpaceRecipe>(data.tonightRecipe);
  const [customSpaces, setCustomSpaces] = useState(data.customSpaces);
  const [typeDial, setTypeDial] = useState<"all" | "movie" | "series">("all");
  const [unwatchedOnly, setUnwatchedOnly] = useState<boolean>(
    Boolean(data.tonightRecipe.filters.onlyUnwatched),
  );
  const [leadTmdbId, setLeadTmdbId] = useState<number | null>(null);
  const [tuneInput, setTuneInput] = useState("");
  const [tuneReply, setTuneReply] = useState("");
  const [tuning, setTuning] = useState(false);

  const playedSet = useMemo(() => new Set(data.playedTmdbIds), [data.playedTmdbIds]);

  const tonightCandidates = useMemo(() => {
    const mergedRecipe: SpaceRecipe = {
      ...tonightRecipe,
      filters: {
        ...tonightRecipe.filters,
        ...(typeDial === "movie"
          ? { mediaTypes: ["movie"] }
          : typeDial === "series"
            ? { mediaTypes: ["tv", "anime"] }
            : {}),
        ...(unwatchedOnly ? { onlyUnwatched: true } : { onlyUnwatched: false }),
      },
    };
    const filtered = filterEntriesByRecipe(data.libraryEntries, playedSet, mergedRecipe);
    const list = filtered.length > 0 ? filtered : data.libraryEntries;
    // Prefer items with backdrops first for the Screening Room
    return [...list].sort((a, b) => Number(Boolean(b.backdropPath)) - Number(Boolean(a.backdropPath)));
  }, [data.libraryEntries, playedSet, tonightRecipe, typeDial, unwatchedOnly]);

  const leadItem =
    tonightCandidates.find((c) => c.tmdbId === leadTmdbId) ?? tonightCandidates[0] ?? null;
  const queueItems = tonightCandidates.slice(0, 4);

  const weekStrip = useMemo(() => {
    const today = new Date();
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(today);
      d.setDate(today.getDate() - 2 + i);
      const isToday = i === 2;
      const airingTitle =
        isToday && data.airingShows[0]
          ? `${data.airingShows[0].title} · 追更检查`
          : i === 3 && data.airingShows[1]
            ? `${data.airingShows[1].title} · 自动巡检`
            : "例行巡检";
      return {
        key: d.toISOString().slice(0, 10),
        dayName: isToday ? `${WEEK_NAMES[d.getDay()]} · 今天` : WEEK_NAMES[d.getDay()]!,
        dateNum: d.getDate(),
        isToday,
        label: airingTitle,
      };
    });
  }, [data.airingShows]);

  const handleTuneSubmit = async (slug: string, title: string) => {
    const instruction = tuneInput.trim();
    if (!instruction || tuning) return;
    setTuning(true);
    try {
      const res = await fetch("/api/muse/spaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ slug, title, instruction }),
      });
      const json = (await res.json()) as { ok?: boolean; recipe?: SpaceRecipe; error?: string };
      if (!res.ok || !json.recipe) {
        showToast(json.error ?? "调整空间失败");
        return;
      }
      setTuneInput("");
      if (slug === "tonight") {
        setTonightRecipe(json.recipe);
        setUnwatchedOnly(Boolean(json.recipe.filters.onlyUnwatched));
      } else {
        setCustomSpaces((prev) =>
          prev.map((sp) => (sp.slug === slug ? { ...sp, recipe: json.recipe! } : sp)),
        );
      }
      setTuneReply(`已按「${instruction}」更新这个空间的筛选规则。`);
    } finally {
      setTuning(false);
    }
  };

  const deleteCustomSpace = async (slug: string) => {
    const res = await fetch(`/api/muse/spaces?slug=${encodeURIComponent(slug)}`, { method: "DELETE" });
    if (res.ok) {
      setCustomSpaces((prev) => prev.filter((s) => s.slug !== slug));
      setActiveSpace("tonight");
      showToast("已移除自定义空间");
    }
  };

  const activeCustom = customSpaces.find((s) => s.slug === activeSpace) ?? null;

  return (
    <div className="m2-container">
      {/* Space Switcher Header */}
      <div className="mb-8 flex flex-wrap items-center justify-between gap-4 border-b border-[var(--m2-rule-subtle)] pb-6">
        <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="切换空间">
          {[
            { id: "tonight", label: "今晚片单", dot: false },
            { id: "schedule", label: "追更日历", dot: false },
            { id: "health", label: "片源巡检", dot: data.hasSpaceAttention },
          ].map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeSpace === tab.id}
              onClick={() => {
                setActiveSpace(tab.id);
                setTuneReply("");
              }}
              className={`inline-flex h-[38px] cursor-pointer items-center gap-2 whitespace-nowrap rounded-full border px-4 text-[13px] font-medium transition-[background-color,color,border-color] duration-150 ${
                activeSpace === tab.id
                  ? "border-[var(--m2-rule)] bg-[var(--m2-paper-2)] text-[var(--m2-ink)]"
                  : "border-transparent text-[var(--m2-ink-2)] hover:bg-[var(--m2-ghost-bg)] hover:text-[var(--m2-ink)]"
              }`}
            >
              {tab.label}
              {tab.dot ? <span className="m2-nav-dot" aria-hidden="true" /> : null}
            </button>
          ))}

          {customSpaces.map((sp) => (
            <button
              key={sp.slug}
              type="button"
              role="tab"
              aria-selected={activeSpace === sp.slug}
              onClick={() => {
                setActiveSpace(sp.slug);
                setTuneReply("");
              }}
              className={`inline-flex h-[38px] cursor-pointer items-center gap-2 whitespace-nowrap rounded-full border px-4 text-[13px] font-medium transition-[background-color,color,border-color] duration-150 ${
                activeSpace === sp.slug
                  ? "border-[var(--m2-rule)] bg-[var(--m2-paper-2)] text-[var(--m2-ink)]"
                  : "border-transparent text-[var(--m2-ink-2)] hover:bg-[var(--m2-ghost-bg)] hover:text-[var(--m2-ink)]"
              }`}
            >
              {sp.title}
            </button>
          ))}
        </div>

        <Button
          variant="secondary"
          size="sm"
          onClick={() =>
            router.push(
              `/muse?ask=${encodeURIComponent("帮我新建一个专属观影空间，比如「周末陪家人看」，只选轻松高分电影")}`,
            )
          }
        >
          <Plus size={14} aria-hidden="true" />
          让影伴新建空间
        </Button>
      </div>

      {/* SPACE 1: 今晚片单 */}
      {activeSpace === "tonight" ? (
        <div>
          <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
            <div className="flex flex-wrap items-center gap-2" role="group" aria-label="类型筛选">
              <span className="mr-1 text-xs text-[var(--m2-ink-3)]">类型</span>
              {(
                [
                  { id: "all", label: "全部" },
                  { id: "movie", label: "电影" },
                  { id: "series", label: "剧集与动画" },
                ] as const
              ).map((d) => (
                <button
                  key={d.id}
                  type="button"
                  aria-pressed={typeDial === d.id}
                  onClick={() => {
                    setTypeDial(d.id);
                    setLeadTmdbId(null);
                  }}
                  className={`h-[34px] cursor-pointer whitespace-nowrap rounded-full border px-3 text-xs font-medium transition-[background-color,color,border-color] duration-150 ${
                    typeDial === d.id
                      ? "border-[var(--m2-accent-ring)] bg-[var(--m2-accent-soft)] text-[var(--m2-accent-text)]"
                      : "border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] text-[var(--m2-ink-2)] hover:border-[var(--m2-rule)] hover:text-[var(--m2-ink)]"
                  }`}
                >
                  {d.label}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2" role="group" aria-label="观看记录筛选">
              <span className="mr-1 text-xs text-[var(--m2-ink-3)]">范围</span>
              <button
                type="button"
                aria-pressed={!unwatchedOnly}
                onClick={() => setUnwatchedOnly(false)}
                className={`h-[34px] cursor-pointer whitespace-nowrap rounded-full border px-3 text-xs font-medium transition-[background-color,color,border-color] duration-150 ${
                  !unwatchedOnly
                    ? "border-[var(--m2-accent-ring)] bg-[var(--m2-accent-soft)] text-[var(--m2-accent-text)]"
                    : "border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] text-[var(--m2-ink-2)] hover:border-[var(--m2-rule)]"
                }`}
              >
                全部片库
              </button>
              <button
                type="button"
                aria-pressed={unwatchedOnly}
                onClick={() => setUnwatchedOnly(true)}
                className={`h-[34px] cursor-pointer whitespace-nowrap rounded-full border px-3 text-xs font-medium transition-[background-color,color,border-color] duration-150 ${
                  unwatchedOnly
                    ? "border-[var(--m2-accent-ring)] bg-[var(--m2-accent-soft)] text-[var(--m2-accent-text)]"
                    : "border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] text-[var(--m2-ink-2)] hover:border-[var(--m2-rule)]"
                }`}
              >
                避开已看完
              </button>
            </div>
          </div>

          {leadItem ? (
            <div className="grid grid-cols-1 items-start gap-10 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
              <article className="min-w-0">
                <div className="relative mb-5 aspect-video w-full overflow-hidden rounded-[20px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)]">
                  {tmdbImageUrl(leadItem.backdropPath ?? leadItem.posterPath, "w1280") ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={tmdbImageUrl(leadItem.backdropPath ?? leadItem.posterPath, "w1280")!}
                      alt={leadItem.title}
                      className="h-full w-full object-cover"
                    />
                  ) : null}
                </div>
                <p className="m2-tabular mb-2 text-xs text-[var(--m2-ink-3)]">
                  {leadItem.year} · {leadItem.type === "movie" ? "电影" : `共 ${leadItem.seasonCount} 季`} · 已在片库
                </p>
                <h2 className="m2-display m-0 mb-3 text-3xl font-semibold tracking-[-0.02em] text-[var(--m2-ink)]">
                  {leadItem.title}
                </h2>
                <p className="mb-6 line-clamp-3 max-w-[56ch] text-[15px] leading-[1.65] text-[var(--m2-ink-2)]">
                  {leadItem.overview || "已在你的私人片库中备好，今晚点开即可直接播放。"}
                </p>
                <div className="flex flex-wrap items-center gap-3">
                  <Button
                    variant="primary"
                    onClick={() => openMediaSheet({ tmdbId: leadItem.tmdbId, mediaType: leadItem.type })}
                  >
                    <Play size={14} fill="currentColor" aria-hidden="true" />
                    立即播放
                  </Button>
                  {tonightCandidates.length > 1 ? (
                    <Button
                      variant="secondary"
                      onClick={() => {
                        const idx = tonightCandidates.findIndex((c) => c.tmdbId === leadItem.tmdbId);
                        const next = tonightCandidates[(idx + 1) % tonightCandidates.length];
                        if (next) setLeadTmdbId(next.tmdbId);
                      }}
                    >
                      换下一部
                    </Button>
                  ) : null}
                </div>
                <div className="mt-6 flex flex-wrap items-center gap-2 border-t border-[var(--m2-rule-subtle)] pt-5 text-xs text-[var(--m2-ink-3)]">
                  <span>空间规则</span>
                  {(tonightRecipe.filters.ruleSummary?.length
                    ? tonightRecipe.filters.ruleSummary
                    : deriveRuleSummary(tonightRecipe.filters)
                  ).map((rule) => (
                    <span key={rule} className="inline-flex items-center gap-2">
                      <span aria-hidden="true">·</span>
                      <span>{rule}</span>
                    </span>
                  ))}
                </div>
              </article>

              <div className="min-w-0">
                <h3 className="m-0 mb-3 text-[13px] font-semibold text-[var(--m2-ink-2)]">顺位备选</h3>
                <div className="overflow-hidden rounded-[20px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)]">
                  {queueItems.map((item) => {
                    const poster = tmdbImageUrl(item.posterPath, "w342");
                    return (
                      <button
                        key={item.tmdbId}
                        type="button"
                        onClick={() => setLeadTmdbId(item.tmdbId)}
                        className={`grid w-full cursor-pointer grid-cols-[48px_minmax(0,1fr)_auto] items-center gap-4 border-b border-[var(--m2-rule-subtle)] p-4 text-left last:border-b-0 transition-colors duration-150 ${
                          item.tmdbId === leadItem.tmdbId
                            ? "bg-[var(--m2-paper-2)]"
                            : "hover:bg-[var(--m2-paper-2)]"
                        }`}
                      >
                        {poster ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={poster} alt={item.title} className="h-[70px] w-[48px] rounded-[8px] object-cover" />
                        ) : (
                          <div className="flex h-[70px] w-[48px] items-center justify-center rounded-[8px] bg-[var(--m2-paper-2)] text-[var(--m2-ink-3)]">
                            <Film size={16} aria-hidden="true" />
                          </div>
                        )}
                        <div className="min-w-0">
                          <div className="truncate text-[15px] font-medium text-[var(--m2-ink)]">{item.title}</div>
                          <div className="mt-1 line-clamp-2 text-xs text-[var(--m2-ink-2)]">
                            {item.overview || "片库现片，点开即可观看"}
                          </div>
                        </div>
                        <span className="m2-tabular whitespace-nowrap text-xs text-[var(--m2-ink-3)]">
                          {item.year}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          ) : (
            <div className="rounded-[20px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] px-6 py-12 text-center text-sm text-[var(--m2-ink-3)]">
              片库里还没有影片，先按 ⌘K 搜一部或让影伴挑片吧。
            </div>
          )}

          {/* One-sentence Space Tuning Bar */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleTuneSubmit("tonight", "今晚片单");
            }}
            className="mt-8 flex items-center gap-3 rounded-full border border-[var(--m2-rule)] bg-[var(--m2-paper-1)] py-2 pr-2 pl-5"
          >
            <input
              value={tuneInput}
              onChange={(e) => setTuneInput(e.target.value)}
              placeholder="一句话改写这个空间，比如：只看电影，避开已看过的，优先 2015 年以后…"
              className="m2-no-outline h-10 min-w-0 flex-1 border-0 bg-transparent text-[13px] text-[var(--m2-ink)] placeholder:text-[var(--m2-ink-3)]"
            />
            <Button type="submit" variant="secondary" size="sm" disabled={tuning || !tuneInput.trim()}>
              {tuning ? "调整中…" : "调整"}
            </Button>
          </form>
          {tuneReply ? <p className="mt-3 text-[13px] text-[var(--m2-accent-text)]">{tuneReply}</p> : null}
        </div>
      ) : null}

      {/* SPACE 2: 追更日历 */}
      {activeSpace === "schedule" ? (
        <div>
          <div className="mb-8 grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
            {weekStrip.map((day) => (
              <div
                key={day.key}
                className={`flex flex-col gap-2 rounded-[12px] border px-4 py-3 ${
                  day.isToday
                    ? "border-[var(--m2-accent-ring)] bg-[var(--m2-paper-2)]"
                    : "border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)]"
                }`}
              >
                <span className="text-xs text-[var(--m2-ink-3)]">{day.dayName}</span>
                <span className="m2-tabular text-[17px] font-semibold text-[var(--m2-ink)]">{day.dateNum}</span>
                <span className="truncate text-xs text-[var(--m2-ink-2)]">{day.label}</span>
              </div>
            ))}
          </div>

          <div className="grid grid-cols-1 items-start gap-8 lg:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
            <div>
              <h2 className="m-0 mb-3 text-[13px] font-semibold text-[var(--m2-ink-2)]">自动追更中</h2>
              <div className="overflow-hidden rounded-[20px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)]">
                {data.airingShows.length === 0 ? (
                  <div className="px-5 py-10 text-center text-xs text-[var(--m2-ink-3)]">
                    当前没有连载中的剧集或动画
                  </div>
                ) : (
                  data.airingShows.map((show) => {
                    const thumb = tmdbImageUrl(show.posterPath, "w342");
                    return (
                      <button
                        key={show.tmdbId}
                        type="button"
                        onClick={() => openMediaSheet({ tmdbId: show.tmdbId, mediaType: show.type })}
                        className="flex w-full cursor-pointer items-center justify-between gap-4 border-b border-[var(--m2-rule-subtle)] px-5 py-4 text-left last:border-b-0 hover:bg-[var(--m2-paper-2)]"
                      >
                        <div className="flex min-w-0 items-center gap-4">
                          {thumb ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={thumb} alt={show.title} className="h-16 w-11 shrink-0 rounded-[6px] object-cover" />
                          ) : null}
                          <div className="min-w-0">
                            <div className="truncate text-[15px] font-medium text-[var(--m2-ink)]">{show.title}</div>
                            <div className="m2-tabular mt-0.5 text-xs text-[var(--m2-ink-2)]">
                              已入库 {show.obtainedEpisodes} / 已播 {show.totalAiredEpisodes} / 共 {show.totalEpisodes} 集 · 自动检查新集
                            </div>
                          </div>
                        </div>
                        <span className="shrink-0 text-xs font-medium text-[var(--m2-accent-text)]">追更中</span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>

            <div>
              <h2 className="m-0 mb-3 text-[13px] font-semibold text-[var(--m2-ink-2)]">上映守候与待补齐</h2>
              <div className="overflow-hidden rounded-[20px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)]">
                {data.reservedMovies.length === 0 && data.partialTitles.length === 0 ? (
                  <div className="px-5 py-10 text-center text-xs text-[var(--m2-ink-3)]">
                    所有已追踪影片均已收齐，暂无缺集或待上映守候
                  </div>
                ) : (
                  <>
                    {data.reservedMovies.map((m) => (
                      <button
                        key={`res-${m.tmdbId}`}
                        type="button"
                        onClick={() => openMediaSheet({ tmdbId: m.tmdbId, mediaType: m.type })}
                        className="flex w-full cursor-pointer items-center justify-between gap-4 border-b border-[var(--m2-rule-subtle)] px-5 py-4 text-left last:border-b-0 hover:bg-[var(--m2-paper-2)]"
                      >
                        <div className="min-w-0">
                          <div className="truncate text-[15px] font-medium text-[var(--m2-ink)]">{m.title}</div>
                          <div className="mt-0.5 text-xs text-[var(--m2-ink-2)]">
                            {m.releaseDate ? `预计 ${m.releaseDate} 上映 · 上线正片后自动入库` : "上线高清正片后自动入库"}
                          </div>
                        </div>
                        <span className="shrink-0 text-xs text-[var(--m2-ink-3)]">守候中</span>
                      </button>
                    ))}
                    {data.partialTitles.map((t) => (
                      <button
                        key={`part-${t.tmdbId}`}
                        type="button"
                        onClick={() => openMediaSheet({ tmdbId: t.tmdbId, mediaType: t.type })}
                        className="flex w-full cursor-pointer items-center justify-between gap-4 border-b border-[var(--m2-rule-subtle)] px-5 py-4 text-left last:border-b-0 hover:bg-[var(--m2-paper-2)]"
                      >
                        <div className="min-w-0">
                          <div className="truncate text-[15px] font-medium text-[var(--m2-ink)]">{t.title}</div>
                          <div className="m2-tabular mt-0.5 text-xs text-[var(--m2-ink-2)]">
                            已入库 {t.obtainedEpisodes} / {t.totalAiredEpisodes} 集 · 每日巡检自动补缺
                          </div>
                        </div>
                        <span className="shrink-0 text-xs text-[var(--m2-warn)]">待补齐</span>
                      </button>
                    ))}
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {/* SPACE 3: 片源巡检（收束旧版「通知」页） */}
      {activeSpace === "health" ? (
        <div className="grid grid-cols-1 items-start gap-8 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
          <div>
            <div className="mb-3 flex items-center justify-between">
              <h2 className="m-0 text-[13px] font-semibold text-[var(--m2-ink-2)]">
                待处理与近期动态
              </h2>
              <Link href="/notifications" className="text-xs text-[var(--m2-ink-3)] hover:text-[var(--m2-ink)]">
                查看完整日报 →
              </Link>
            </div>
            <div className="overflow-hidden rounded-[20px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)]">
              {data.recentNotices.length === 0 ? (
                <div className="px-5 py-10 text-center text-xs text-[var(--m2-ink-3)]">
                  近 7 天片源与字幕一切正常，无需手动干预
                </div>
              ) : (
                data.recentNotices.map((n) => (
                  <div
                    key={n.id}
                    className="flex items-center justify-between gap-4 border-b border-[var(--m2-rule-subtle)] px-5 py-4 last:border-b-0"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-[14px] font-medium text-[var(--m2-ink)]">{n.title}</div>
                      <div className="mt-0.5 text-xs text-[var(--m2-ink-2)]">{n.headline}</div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      {n.tone === "warn" ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() =>
                            router.push(
                              `/muse?ask=${encodeURIComponent(`《${n.title}》刚才遇到问题（${n.headline}），帮我看下怎么解决或换个片源`)}`,
                            )
                          }
                        >
                          <Sparkles size={13} aria-hidden="true" />
                          问影伴
                        </Button>
                      ) : n.tmdbId ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => openMediaSheet({ tmdbId: n.tmdbId! })}
                        >
                          查看
                        </Button>
                      ) : (
                        <span className="text-xs font-medium text-[var(--m2-ok)]">完成</span>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          <div>
            <div className="mb-3 flex items-center justify-between">
              <h2 className="m-0 text-[13px] font-semibold text-[var(--m2-ink-2)]">已连接网盘</h2>
              <Link href="/settings?tab=drives" className="text-xs text-[var(--m2-ink-3)] hover:text-[var(--m2-ink)]">
                管理网盘 →
              </Link>
            </div>
            <div className="overflow-hidden rounded-[20px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)]">
              {data.drives.length === 0 ? (
                <div className="px-5 py-10 text-center text-xs text-[var(--m2-ink-3)]">
                  尚未绑定网盘，前往「设置 → 网盘连接」扫码绑定
                </div>
              ) : (
                data.drives.map((d) => (
                  <div
                    key={d.id}
                    className="flex items-center justify-between gap-4 border-b border-[var(--m2-rule-subtle)] px-5 py-4 last:border-b-0"
                  >
                    <div className="min-w-0">
                      <div className="truncate text-[14px] font-medium text-[var(--m2-ink)]">{d.label}</div>
                      <div className="m2-tabular mt-0.5 text-xs text-[var(--m2-ink-2)]">
                        {d.status === "frozen"
                          ? d.frozenReason || "登录已过期 · 重新扫码即可恢复"
                          : d.spaceSummary || `${d.brandLabel} · 正常在线`}
                      </div>
                    </div>
                    {d.status === "frozen" ? (
                      <Button variant="secondary" size="sm" asChild>
                        <Link href="/settings?tab=drives">重新扫码</Link>
                      </Button>
                    ) : (
                      <span className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-[var(--m2-ok)]">
                        <span className="h-[7px] w-[7px] rounded-full bg-[var(--m2-ok)]" aria-hidden="true" />
                        正常
                      </span>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      ) : null}

      {/* SPACE N: Declarative Custom Space powered by @json-render/react */}
      {activeCustom ? (
        <div>
          <div className="mb-4 flex justify-end">
            <Button variant="ghost" size="sm" onClick={() => void deleteCustomSpace(activeCustom.slug)}>
              <Trash2 size={13} aria-hidden="true" />
              删除这个空间
            </Button>
          </div>
          <JsonRenderCustomSpace
            recipe={activeCustom.recipe}
            entries={data.libraryEntries}
            playedSet={playedSet}
          />
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void handleTuneSubmit(activeCustom.slug, activeCustom.title);
            }}
            className="mt-8 flex items-center gap-3 rounded-full border border-[var(--m2-rule)] bg-[var(--m2-paper-1)] py-2 pr-2 pl-5"
          >
            <input
              value={tuneInput}
              onChange={(e) => setTuneInput(e.target.value)}
              placeholder={`一句话改写「${activeCustom.title}」，比如：改成海报墙平铺、只要 2020 年以后的…`}
              className="m2-no-outline h-10 min-w-0 flex-1 border-0 bg-transparent text-[13px] text-[var(--m2-ink)] placeholder:text-[var(--m2-ink-3)]"
            />
            <Button type="submit" variant="secondary" size="sm" disabled={tuning || !tuneInput.trim()}>
              {tuning ? "调整中…" : "调整"}
            </Button>
          </form>
          {tuneReply ? <p className="mt-3 text-[13px] text-[var(--m2-accent-text)]">{tuneReply}</p> : null}
        </div>
      ) : null}
    </div>
  );
}
