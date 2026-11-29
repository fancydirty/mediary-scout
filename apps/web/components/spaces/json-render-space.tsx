"use client";

import { useMemo, useState } from "react";
import { defineRegistry, JSONUIProvider, Renderer } from "@json-render/react";
import { Film, Play } from "lucide-react";
import type { CinemaPosterEntry } from "../../lib/cinema-library";
import {
  buildJsonRenderSpaceSpec,
  mediarySpaceCatalog,
  type SpaceRecipe,
} from "../../lib/spaces/catalog";
import { tmdbImageUrl } from "../../lib/tmdb-image-url";
import { Button } from "../ui/button";
import { useCinemaOverlay } from "../cinema-overlay-context";

export function filterEntriesByRecipe(
  entries: CinemaPosterEntry[],
  playedSet: Set<number>,
  recipe: SpaceRecipe,
): CinemaPosterEntry[] {
  const f = recipe.filters;
  return entries.filter((entry) => {
    if (f.mediaTypes && f.mediaTypes.length > 0 && !f.mediaTypes.includes(entry.type)) {
      return false;
    }
    if (f.onlyUnwatched && playedSet.has(entry.tmdbId)) return false;
    if (f.onlyComplete && entry.state !== "complete") return false;
    if (f.onlyAiring && !entry.airing) return false;
    if (f.minYear && entry.year < f.minYear) return false;
    if (f.maxYear && entry.year > f.maxYear) return false;
    if (f.keywords && f.keywords.length > 0) {
      const hay = `${entry.title} ${entry.overview}`.toLowerCase();
      if (!f.keywords.some((kw) => hay.includes(kw.toLowerCase()))) return false;
    }
    return true;
  });
}

export function JsonRenderCustomSpace({
  recipe,
  entries,
  playedSet,
}: {
  recipe: SpaceRecipe;
  entries: CinemaPosterEntry[];
  playedSet: Set<number>;
}) {
  const { openMediaSheet } = useCinemaOverlay();
  const matched = useMemo(
    () => filterEntriesByRecipe(entries, playedSet, recipe),
    [entries, playedSet, recipe],
  );
  const [leadIdx, setLeadIdx] = useState(0);
  const spec = useMemo(() => buildJsonRenderSpaceSpec(recipe), [recipe]);

  const { registry } = useMemo(
    () =>
      defineRegistry(mediarySpaceCatalog, {
        components: {
          SpaceHeader: ({ props, children }) => (
            <div>
              <div className="mb-6">
                <h2 className="m2-display m-0 mb-1.5 text-2xl font-semibold text-[var(--m2-ink)]">
                  {props.headline}
                </h2>
                {props.note ? <p className="m-0 text-sm text-[var(--m2-ink-2)]">{props.note}</p> : null}
              </div>
              {children}
            </div>
          ),
          RuleStrip: ({ props }) => (
            <div className="mt-6 flex flex-wrap items-center gap-2 border-t border-[var(--m2-rule-subtle)] pt-5 text-xs text-[var(--m2-ink-3)]">
              <span>空间规则</span>
              {props.rules.map((r, i) => (
                <span key={i} className="inline-flex items-center gap-2">
                  <span aria-hidden="true">·</span>
                  <span>{r}</span>
                </span>
              ))}
            </div>
          ),
          ScreeningSpotlight: ({ props }) => {
            if (matched.length === 0) {
              return (
                <div className="rounded-[20px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] px-6 py-12 text-center text-sm text-[var(--m2-ink-3)]">
                  {props.emptyHint ?? "当前筛选条件下暂无影片"}
                </div>
              );
            }
            const safeIdx = leadIdx % matched.length;
            const lead = matched[safeIdx]!;
            const queue = matched.slice(0, 4);
            const still = tmdbImageUrl(lead.backdropPath ?? lead.posterPath, "w1280");
            return (
              <div className="grid grid-cols-1 items-start gap-10 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]">
                <article className="min-w-0">
                  <div className="relative mb-5 aspect-video w-full overflow-hidden rounded-[20px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)]">
                    {still ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={still} alt={lead.title} className="h-full w-full object-cover" />
                    ) : null}
                  </div>
                  <p className="m2-tabular mb-2 text-xs text-[var(--m2-ink-3)]">
                    {lead.year} · {lead.type === "movie" ? "电影" : `共 ${lead.seasonCount} 季`} · 已在片库
                  </p>
                  <h3 className="m2-display m-0 mb-3 text-3xl font-semibold text-[var(--m2-ink)]">
                    {lead.title}
                  </h3>
                  <p className="mb-6 line-clamp-3 max-w-[56ch] text-[15px] leading-relaxed text-[var(--m2-ink-2)]">
                    {lead.overview || "已在你的私人片库中备好，点开即可播放。"}
                  </p>
                  <div className="flex flex-wrap items-center gap-3">
                    <Button
                      variant="primary"
                      onClick={() => openMediaSheet({ tmdbId: lead.tmdbId, mediaType: lead.type })}
                    >
                      <Play size={14} fill="currentColor" aria-hidden="true" />
                      立即播放
                    </Button>
                    {matched.length > 1 ? (
                      <Button variant="secondary" onClick={() => setLeadIdx((prev) => (prev + 1) % matched.length)}>
                        换下一部
                      </Button>
                    ) : null}
                  </div>
                </article>
                <div className="min-w-0">
                  <h4 className="m-0 mb-3 text-[13px] font-semibold text-[var(--m2-ink-2)]">顺位备选</h4>
                  <div className="overflow-hidden rounded-[20px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)]">
                    {queue.map((item, idx) => {
                      const thumb = tmdbImageUrl(item.posterPath, "w342");
                      return (
                        <button
                          key={item.tmdbId}
                          type="button"
                          onClick={() => setLeadIdx(idx)}
                          className={`grid w-full cursor-pointer grid-cols-[48px_minmax(0,1fr)_auto] items-center gap-4 border-b border-[var(--m2-rule-subtle)] p-4 text-left last:border-b-0 transition-colors duration-150 ${
                            item.tmdbId === lead.tmdbId
                              ? "bg-[var(--m2-paper-2)]"
                              : "hover:bg-[var(--m2-paper-2)]"
                          }`}
                        >
                          {thumb ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={thumb} alt={item.title} className="h-[70px] w-[48px] rounded-[8px] object-cover" />
                          ) : (
                            <div className="flex h-[70px] w-[48px] items-center justify-center rounded-[8px] bg-[var(--m2-paper-2)] text-[var(--m2-ink-3)]">
                              <Film size={15} aria-hidden="true" />
                            </div>
                          )}
                          <div className="min-w-0">
                            <div className="truncate text-[15px] font-medium text-[var(--m2-ink)]">{item.title}</div>
                            <div className="mt-1 line-clamp-2 text-xs text-[var(--m2-ink-2)]">
                              {item.overview || "片库现片，点开直接观看"}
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
            );
          },
          PosterShelf: ({ props }) => {
            const list = matched.slice(0, props.limit ?? 18);
            if (list.length === 0) {
              return (
                <div className="rounded-[20px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)] px-6 py-12 text-center text-sm text-[var(--m2-ink-3)]">
                  当前空间还没有匹配的片库影片
                </div>
              );
            }
            return (
              <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 lg:gap-5">
                {list.map((entry) => {
                  const poster = tmdbImageUrl(entry.posterPath, "w342");
                  return (
                    <button
                      key={entry.tmdbId}
                      type="button"
                      onClick={() => openMediaSheet({ tmdbId: entry.tmdbId, mediaType: entry.type })}
                      className="m2-poster-card flex min-w-0 cursor-pointer flex-col gap-2.5 text-left"
                    >
                      <div className="relative aspect-[2/3] w-full overflow-hidden rounded-[12px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper-1)]">
                        {poster ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={poster} alt={entry.title} className="h-full w-full object-cover" />
                        ) : null}
                      </div>
                      <div className="truncate text-[13px] font-medium text-[var(--m2-ink)]">{entry.title}</div>
                      <div className="m2-tabular -mt-1.5 text-xs text-[var(--m2-ink-3)]">{entry.year}</div>
                    </button>
                  );
                })}
              </div>
            );
          },
        },
      }),
    [leadIdx, matched, openMediaSheet],
  );

  return (
    <JSONUIProvider registry={registry}>
      <Renderer spec={spec} registry={registry} />
    </JSONUIProvider>
  );
}
