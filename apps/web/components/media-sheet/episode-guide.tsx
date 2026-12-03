"use client";

import type { ReactNode } from "react";
import { Check, Loader2, Play } from "lucide-react";
import {
  PLAYBACK_TICKS_PER_SECOND,
  isMeaningfulResumePosition,
} from "@media-track/workflow/playback-thresholds";
import type { EpisodePlaybackInfo } from "../../app/api/media/[tmdbId]/route";
import type { TitleHubSeason } from "../../lib/library-catalog";
import { tmdbImageUrl } from "../../lib/tmdb-image-url";
import { Button } from "../ui/button";
import {
  episodeNumFromCode,
  formatMonthDayLabel,
  formatRemainingMinutes,
  formatShortAirMonthDay,
  resolveEpisodeRowState,
} from "./playback-target";

export interface EpisodeGuideProps {
  showTitle: string;
  showYear: number;
  seasons: TitleHubSeason[];
  currentSeason: TitleHubSeason;
  acquiring: boolean;
  busyAction: string | null;
  playbackTokens: Record<string, string>;
  progressByEpisode: Record<string, EpisodePlaybackInfo>;
  isDemo: boolean;
  virtualEmbyEnabled: boolean;
  playbackIndexRepairable: boolean;
  isIndexingPlayback: boolean;
  indexAttemptSettled?: boolean;
  onSelectSeason: (seasonNumber: number) => void;
  onAcquireSeason: (seasonNumber: number) => void;
  onPlayEpisode: (input: {
    embyItemId: string;
    token: string;
    title: string;
    seasonNumber: number;
    episodeNumber: number;
    startSeconds: number;
  }) => void;
  onDemoPlay?: () => void;
  onEnablePlayback?: () => void;
}

export function EpisodeGuide({
  showTitle,
  showYear,
  seasons,
  currentSeason,
  acquiring,
  busyAction,
  playbackTokens,
  progressByEpisode,
  isDemo,
  virtualEmbyEnabled,
  playbackIndexRepairable,
  isIndexingPlayback,
  indexAttemptSettled = false,
  onSelectSeason,
  onAcquireSeason,
  onPlayEpisode,
  onDemoPlay,
  onEnablePlayback,
}: EpisodeGuideProps) {
  const airedInSeason = Math.min(currentSeason.latestAiredEpisode, currentSeason.totalEpisodes);
  const seasonBusy = busyAction === `season-${currentSeason.seasonNumber}` || acquiring;

  return (
    <section
      data-testid="sheet-episode-guide"
      aria-label="分集指南"
      className="mt-7 border-t border-[var(--m2-rule-subtle)] pt-6"
    >
      <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between">
        <div
          className="flex max-w-full flex-nowrap items-center gap-1 self-start overflow-x-auto rounded-full border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)] p-[3px] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          role="group"
          aria-label="切换季数"
        >
          {seasons.map((s) => (
            <button
              key={s.seasonNumber}
              type="button"
              aria-pressed={s.seasonNumber === currentSeason.seasonNumber}
              onClick={() => onSelectSeason(s.seasonNumber)}
              className={`m2-tabular h-[32px] shrink-0 cursor-pointer whitespace-nowrap rounded-full px-3.5 text-xs font-medium transition-[background-color,color] duration-150 ${
                s.seasonNumber === currentSeason.seasonNumber
                  ? "bg-[var(--m2-paper-3)] text-[var(--m2-ink)]"
                  : "text-[var(--m2-ink-2)] hover:text-[var(--m2-ink)]"
              }`}
            >
              第 {s.seasonNumber} 季
            </button>
          ))}
        </div>

        <div className="m2-tabular flex flex-wrap items-center gap-3 text-xs text-[var(--m2-ink-2)]">
          <span>
            已入库 {currentSeason.obtainedCount} · 已播 {airedInSeason} · 共 {currentSeason.totalEpisodes} 集
          </span>
          {!currentSeason.tracked || currentSeason.missingAiredCount > 0 ? (
            <Button
              variant="secondary"
              size="sm"
              disabled={seasonBusy}
              onClick={() => onAcquireSeason(currentSeason.seasonNumber)}
            >
              {currentSeason.tracked ? "补齐缺集" : `获取第 ${currentSeason.seasonNumber} 季`}
            </Button>
          ) : null}
        </div>
      </div>

      {currentSeason.episodes.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-3 rounded-[16px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)] px-6 py-10 text-center">
          <p className="m-0 text-sm text-[var(--m2-ink-2)]">
            第 {currentSeason.seasonNumber} 季共 {currentSeason.totalEpisodes} 集（已播 {airedInSeason} 集）
          </p>
          <Button
            variant="secondary"
            size="sm"
            disabled={seasonBusy}
            onClick={() => onAcquireSeason(currentSeason.seasonNumber)}
          >
            {currentSeason.tracked ? "补齐缺集" : `获取第 ${currentSeason.seasonNumber} 季`}
          </Button>
        </div>
      ) : (
        <div className="divide-y divide-[var(--m2-rule-subtle)] overflow-hidden rounded-[16px] border border-[var(--m2-rule-subtle)] bg-[var(--m2-paper)]">
          {currentSeason.episodes.map((ep) => {
            const epNum = episodeNumFromCode(ep.episodeCode);
            const paddedNum = String(epNum).padStart(2, "0");
            const prog = progressByEpisode[`${currentSeason.seasonNumber}:${epNum}`];
            const token = ep.embyItemId ? playbackTokens[ep.embyItemId] : undefined;
            const playable = Boolean(ep.obtained && !ep.allMissingOnDrive && ep.embyItemId && token);
            const rowState = resolveEpisodeRowState({
              episode: ep,
              season: currentSeason,
              hasPlayToken: playable,
              isIndexingPlayback,
              virtualEmbyEnabled,
              repairable: playbackIndexRepairable,
              indexAttemptSettled,
            });
            const isUnaired = rowState === "unaired";
            const isAhead =
              ep.obtained &&
              !ep.allMissingOnDrive &&
              (rowState === "provider_ahead" ||
                ep.displayState === "provider_ahead" ||
                (currentSeason.latestAiredEpisode > 0 && epNum > currentSeason.latestAiredEpisode) ||
                ep.airStatus === "unaired");

            const epPosSec = prog ? Math.floor(prog.positionTicks / PLAYBACK_TICKS_PER_SECOND) : 0;
            const epDurSec = prog ? prog.durationTicks / PLAYBACK_TICKS_PER_SECOND : 0;
            const epCanResume = Boolean(
              prog && !prog.played && isMeaningfulResumePosition(epPosSec, epDurSec),
            );
            const isWatching = Boolean(ep.obtained && !ep.allMissingOnDrive && epCanResume);
            const isWatched = Boolean(ep.obtained && !ep.allMissingOnDrive && prog?.played);

            const displayTitle = ep.realTitle ?? `第 ${epNum} 集`;
            const stillUrl = tmdbImageUrl(ep.stillPath, "w342");
            const airDateLabel = formatMonthDayLabel(ep.airDate, showYear > 0 ? showYear : undefined);
            const shortAirMonthDay = formatShortAirMonthDay(ep.airDate);

            const triggerPlay = () => {
              if (!playable || !ep.embyItemId || !token) return;
              onPlayEpisode({
                embyItemId: ep.embyItemId,
                token,
                title: `${showTitle} S${currentSeason.seasonNumber}E${epNum}`,
                seasonNumber: currentSeason.seasonNumber,
                episodeNumber: epNum,
                startSeconds: epCanResume ? epPosSec : 0,
              });
            };

            const metaSegments: ReactNode[] = [];
            if (ep.runtimeMinutes && ep.runtimeMinutes > 0) {
              metaSegments.push(<span key="runtime">{ep.runtimeMinutes} 分钟</span>);
            }
            if (airDateLabel && !isUnaired) {
              metaSegments.push(
                <time key="airdate" dateTime={ep.airDate ?? undefined}>
                  {airDateLabel}
                </time>,
              );
            }
            if (isWatched) {
              metaSegments.push(
                <span key="watched" className="text-[var(--m2-accent-text)]">
                  已看完
                </span>,
              );
            } else if (isWatching && prog) {
              metaSegments.push(
                <span key="watching" className="text-[var(--m2-accent-text)]">
                  {prog.remainingMinutes > 0
                    ? `还剩 ${formatRemainingMinutes(prog.remainingMinutes)}`
                    : `已看 ${prog.progressPercent}%`}
                </span>,
              );
            }
            if (isAhead) {
              metaSegments.push(
                <span key="ahead" className="m2-badge m2-badge-ok px-2 py-0.5 text-[11px]">
                  超前入库
                </span>,
              );
            }
            if (rowState === "missing_on_drive") {
              metaSegments.push(
                <span key="missing-drive" className="font-medium text-[var(--m2-danger)]">
                  盘内文件已移除
                </span>,
              );
            } else if (rowState === "preparing") {
              metaSegments.push(
                <span key="preparing" className="text-[var(--m2-ink-2)]">
                  准备播放中…
                </span>,
              );
            } else if (ep.obtained && !playable && virtualEmbyEnabled && !isDemo) {
              metaSegments.push(
                <span key="unindexed-offline" className="text-[var(--m2-warn)]">
                  所属网盘暂不可直连
                </span>,
              );
            } else if (rowState === "missing_aired") {
              metaSegments.push(
                <span key="missing-aired" className="font-medium text-[var(--m2-warn)]">
                  已播缺集
                </span>,
              );
            } else if (rowState === "unaired") {
              metaSegments.push(
                <span key="unaired" className="text-[var(--m2-ink-3)]">
                  {shortAirMonthDay ? `未播出 · ${shortAirMonthDay}播出` : "未播出"}
                </span>,
              );
            }

            const thumbnailInner = (
              <>
                {stillUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={stillUrl}
                    alt={displayTitle}
                    loading="lazy"
                    className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                  />
                ) : (
                  <div className="flex h-full w-full items-center justify-center bg-[var(--m2-paper-2)]">
                    <span className="m2-tabular text-sm font-semibold text-[var(--m2-ink-3)]">{paddedNum}</span>
                  </div>
                )}

                {playable ? (
                  <div
                    aria-hidden="true"
                    className="m2-still-play pointer-events-none absolute inset-0 flex items-center justify-center bg-black/28"
                  >
                    <span className="inline-flex h-8 w-8 items-center justify-center rounded-full bg-[var(--m2-hero-btn-bg)] text-[var(--m2-ink)] backdrop-blur-sm">
                      <Play size={13} fill="currentColor" />
                    </span>
                  </div>
                ) : null}

                {isWatching && prog ? (
                  <div
                    aria-hidden="true"
                    className="absolute inset-x-0 bottom-0 h-[3px] bg-[var(--m2-progress-track)]"
                  >
                    <div
                      className="h-full bg-[var(--m2-accent)]"
                      style={{ width: `${prog.progressPercent}%` }}
                    />
                  </div>
                ) : isWatched ? (
                  <span
                    aria-hidden="true"
                    className="absolute top-1.5 right-1.5 inline-flex h-5 w-5 items-center justify-center rounded-full bg-[var(--m2-hero-btn-bg)] text-[var(--m2-accent-text)] backdrop-blur-sm"
                  >
                    <Check size={11} strokeWidth={2.5} />
                  </span>
                ) : null}
              </>
            );

            return (
              <div
                key={ep.episodeCode}
                data-episode-code={ep.episodeCode}
                data-episode-state={rowState}
                className={`flex items-start gap-3.5 px-4 py-3.5 sm:items-center sm:gap-4 ${
                  isUnaired ? "opacity-60" : ""
                }`}
              >
                {playable ? (
                  <button
                    type="button"
                    onClick={triggerPlay}
                    aria-label={`播放 ${paddedNum} ${displayTitle}`}
                    className="m2-still-card group relative aspect-video w-[112px] shrink-0 cursor-pointer overflow-hidden rounded-[8px] border-0 bg-[var(--m2-paper-2)] p-0 text-left sm:w-[136px]"
                  >
                    {thumbnailInner}
                  </button>
                ) : (
                  <div className="relative aspect-video w-[112px] shrink-0 overflow-hidden rounded-[8px] bg-[var(--m2-paper-2)] sm:w-[136px]">
                    {thumbnailInner}
                  </div>
                )}

                <div className="min-w-0 flex-1">
                  <div className="min-w-0 text-[14px] font-medium leading-snug text-[var(--m2-ink)]">
                    <span className="m2-tabular mr-2 text-[var(--m2-ink-3)]">{paddedNum}</span>
                    <span>{displayTitle}</span>
                  </div>

                  {metaSegments.length > 0 ? (
                    <div className="m2-tabular mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--m2-ink-3)]">
                      {metaSegments.map((seg, idx) => (
                        <span key={idx} className="inline-flex items-center gap-2">
                          {idx > 0 ? (
                            <span className="text-[var(--m2-ink-3)]/65" aria-hidden="true">
                              ·
                            </span>
                          ) : null}
                          {seg}
                        </span>
                      ))}
                    </div>
                  ) : null}

                  {ep.overview ? (
                    <p className="mt-1 mb-0 line-clamp-2 max-w-[68ch] text-xs leading-relaxed text-[var(--m2-ink-2)]">
                      {ep.overview}
                    </p>
                  ) : null}
                </div>

                <div className="flex shrink-0 items-center self-center">
                  {playable ? (
                    <Button
                      variant={isWatching ? "primary" : isWatched ? "ghost" : "secondary"}
                      size="sm"
                      onClick={triggerPlay}
                    >
                      {isWatching ? (
                        <>
                          <Play size={12} fill="currentColor" aria-hidden="true" />
                          <span>继续播放</span>
                        </>
                      ) : isWatched ? (
                        "✓ 重播"
                      ) : (
                        <>
                          <Play size={12} fill="currentColor" aria-hidden="true" />
                          <span>播放</span>
                        </>
                      )}
                    </Button>
                  ) : rowState === "preparing" ? (
                    <span className="inline-flex h-9 items-center gap-1.5 px-3 text-xs font-medium text-[var(--m2-ink-2)]">
                      <Loader2 size={13} className="animate-spin text-[var(--m2-accent-text)]" aria-hidden="true" />
                      <span>准备中…</span>
                    </span>
                  ) : rowState === "missing_on_drive" || rowState === "missing_aired" ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={seasonBusy}
                      onClick={() => onAcquireSeason(currentSeason.seasonNumber)}
                    >
                      立即补齐
                    </Button>
                  ) : rowState === "unaired" ? (
                    <span className="m2-tabular px-2 text-xs text-[var(--m2-ink-3)]">
                      {shortAirMonthDay ?? "待播"}
                    </span>
                  ) : isDemo ? (
                    <Button variant="ghost" size="sm" onClick={onDemoPlay}>
                      <Play size={12} aria-hidden="true" />
                      <span>播放</span>
                    </Button>
                  ) : !virtualEmbyEnabled ? (
                    <Button variant="ghost" size="sm" onClick={onEnablePlayback}>
                      开启直连
                    </Button>
                  ) : (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={seasonBusy}
                      onClick={() => onAcquireSeason(currentSeason.seasonNumber)}
                    >
                      立即补齐
                    </Button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
