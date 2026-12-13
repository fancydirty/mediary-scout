"use client";

import { useEffect, useRef, type ReactNode, type Ref } from "react";
import * as Popover from "@radix-ui/react-popover";
import { Check, ChevronDown, Loader2, Play } from "lucide-react";
import {
  PLAYBACK_TICKS_PER_SECOND,
  isMeaningfulResumePosition,
} from "@media-track/workflow/playback-thresholds";
import type { EpisodePlaybackInfo } from "../../app/api/media/[tmdbId]/route";
import type { TitleHubSeason } from "../../lib/library-catalog";
import { tmdbImageUrl } from "../../lib/tmdb-image-url";
import { Button } from "../ui/button";
import { CueFace } from "../mediary-brand";
import {
  currentShanghaiYear,
  episodeNumFromCode,
  formatMonthDayLabel,
  formatRemainingMinutes,
  formatSourceLabel,
  handleSourceMenuNavigation,
  pickPlaybackSource,
  playableMediaSources,
  resolveEpisodeRowState,
  seasonSpansPastOrMultipleYears,
} from "./playback-target";

export interface EpisodeGuideProps {
  ref?: Ref<HTMLElement>;
  showTitle: string;
  preferredStorageId?: string | undefined;
  episodeSourceOverrides?: Readonly<Record<string, string>>;
  seasons: TitleHubSeason[];
  currentSeason: TitleHubSeason;
  acquiring: boolean;
  busyAction: string | null;
  playbackTokens: Record<string, string>;
  progressByEpisode: Record<string, EpisodePlaybackInfo>;
  isDemo: boolean;
  playbackEnabled: boolean;
  playbackIndexRepairable: boolean;
  isIndexingPlayback: boolean;
  indexAttemptSettled?: boolean;
  onSelectSeason: (seasonNumber: number) => void;
  onDiscuss?: (episodeNumber: number, trigger: HTMLButtonElement) => void;
  onAcquireSeason: (seasonNumber: number) => void;
  onPlayEpisode: (input: {
    embyItemId: string;
    token: string;
    title: string;
    seasonNumber: number;
    episodeNumber: number;
    startSeconds: number;
    mediaSourceId?: string | undefined;
    rememberSource?: boolean | undefined;
  }) => void;
  onDemoPlay?: () => void;
  onEnablePlayback?: () => void;
}

export function EpisodeGuide({
  ref,
  showTitle,
  preferredStorageId,
  episodeSourceOverrides,
  seasons,
  currentSeason,
  acquiring,
  busyAction,
  playbackTokens,
  progressByEpisode,
  isDemo,
  playbackEnabled,
  playbackIndexRepairable,
  isIndexingPlayback,
  indexAttemptSettled = false,
  onSelectSeason,
  onDiscuss,
  onAcquireSeason,
  onPlayEpisode,
  onDemoPlay,
  onEnablePlayback,
}: EpisodeGuideProps) {
  const picker = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const strip = picker.current;
    const active = strip?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!strip || !active || strip.scrollWidth <= strip.clientWidth) return;
    strip.scrollLeft += active.getBoundingClientRect().left - strip.getBoundingClientRect().left
      + (active.offsetWidth - strip.clientWidth) / 2;
  }, [currentSeason.seasonNumber, seasons.length]);
  const airedInSeason = Math.min(currentSeason.latestAiredEpisode, currentSeason.totalEpisodes);
  const seasonBusy = busyAction === `season-${currentSeason.seasonNumber}` || acquiring;
  const currentYear = currentShanghaiYear();
  const forceFullYear = seasonSpansPastOrMultipleYears(currentSeason.episodes, currentYear);

  return (
    <section
      ref={ref}
      tabIndex={-1}
      data-testid="sheet-episode-guide"
      aria-label="分集指南"
      className="m2-episode-guide"
    >
      <div className="m2-guide-heading">
        {seasons.length === 1 ? <h3>分集</h3> : (
          <div ref={picker} className="m2-season-picker" role="group" aria-label="切换季数">
            {seasons.map((s) => (
              <button
                key={s.seasonNumber}
                type="button"
                aria-pressed={s.seasonNumber === currentSeason.seasonNumber}
                onClick={() => onSelectSeason(s.seasonNumber)}
                className="m2-tabular"
              >
                第 {s.seasonNumber} 季
              </button>
            ))}
          </div>
        )}

        <div className="m2-guide-count m2-tabular">
          <span>{currentSeason.totalEpisodes === currentSeason.obtainedCount && currentSeason.totalEpisodes > 0
            ? `共 ${currentSeason.totalEpisodes} 集`
            : `已入库 ${currentSeason.obtainedCount} · 已播 ${airedInSeason} · 共 ${currentSeason.totalEpisodes} 集`}</span>
          {currentSeason.episodes.length > 0 && (!currentSeason.tracked || currentSeason.missingAiredCount > 0) ? (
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
        <div className="m2-guide-episodes">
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
              playbackEnabled,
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
            const airDateLabel = formatMonthDayLabel(ep.airDate, { currentYear, forceFullYear });
            const badges = ep.driveBadges ?? [];
            const playableBadges = playableMediaSources(badges);
            const selectedSource = pickPlaybackSource(
              playableBadges, preferredStorageId, episodeSourceOverrides?.[`${currentSeason.seasonNumber}:${epNum}`],
            );
            const inlineSource = selectedSource ?? badges[0];

            const triggerPlay = (mediaSourceId = selectedSource?.mediaSourceId, rememberSource = false) => {
              if (!playable || !ep.embyItemId || !token) return;
              onPlayEpisode({
                embyItemId: ep.embyItemId,
                token,
                title: `${showTitle} S${currentSeason.seasonNumber}E${epNum}`,
                seasonNumber: currentSeason.seasonNumber,
                episodeNumber: epNum,
                startSeconds: epCanResume ? epPosSec : 0,
                mediaSourceId,
                rememberSource,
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
            if (playable && selectedSource && playableBadges.length >= 2) {
              metaSegments.push(
                <Popover.Root key="sources">
                  <Popover.Trigger asChild>
                    <button
                      type="button"
                      aria-haspopup="menu"
                      aria-label={`选择第 ${epNum} 集片源：${formatSourceLabel(selectedSource, badges)}`}
                      className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-full bg-[var(--m2-paper-3)] px-2 py-0.5 text-[var(--m2-ink-2)] hover:text-[var(--m2-ink)]"
                    >
                      <span>{formatSourceLabel(selectedSource, badges)}</span>
                      <ChevronDown size={12} aria-hidden="true" />
                      <span aria-hidden="true">+{playableBadges.length - 1}</span>
                    </button>
                  </Popover.Trigger>
                  <Popover.Portal>
                    <Popover.Content
                      sideOffset={6}
                      collisionPadding={12}
                      className="z-[580] max-h-[var(--radix-popover-content-available-height)] w-[min(280px,calc(100vw-24px))] overflow-y-auto rounded-[14px] border border-[var(--m2-rule)] bg-[var(--m2-paper-2)] p-1.5 text-xs text-[var(--m2-ink)] shadow-[var(--m2-shadow-overlay)]"
                    >
                      <div role="menu" aria-label="选择播放片源" onKeyDown={handleSourceMenuNavigation}>
                        {badges.map((badge, idx) => {
                          const checked = Boolean(badge.mediaSourceId && badge.mediaSourceId === selectedSource.mediaSourceId);
                          const available = Boolean(badge.playable && badge.mediaSourceId);
                          return (
                            <Popover.Close asChild key={badge.mediaSourceId ?? `${badge.storageId}:${idx}`}>
                              <button
                                type="button"
                                role="menuitemradio"
                                aria-checked={checked}
                                tabIndex={checked ? 0 : -1}
                                disabled={!available}
                                onClick={() => triggerPlay(badge.mediaSourceId, true)}
                                className="flex w-full cursor-pointer items-center justify-between gap-3 rounded-[8px] px-2.5 py-2 text-left hover:bg-[var(--m2-paper-3)] aria-checked:text-[var(--m2-accent-text)] disabled:cursor-default disabled:opacity-50"
                              >
                                <span>{formatSourceLabel(badge, badges)}</span>
                                <span className="shrink-0 text-[11px]">
                                  {!available ? "不可播放" : checked ? "已选" : null}
                                  {badge.mediaSourceId === playableBadges[0]?.mediaSourceId ? `${checked ? " · " : ""}默认` : null}
                                </span>
                              </button>
                            </Popover.Close>
                          );
                        })}
                      </div>
                    </Popover.Content>
                  </Popover.Portal>
                </Popover.Root>,
              );
            } else if (inlineSource) {
              metaSegments.push(<span className="m2-episode-source" key="source">{formatSourceLabel(inlineSource, badges)}</span>);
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
            } else if (ep.obtained && !playable && playbackEnabled && !isDemo) {
              metaSegments.push(
                <span key="unindexed-offline" className="text-[var(--m2-warn)]">
                  暂未建立播放直连
                </span>,
              );
            } else if (rowState === "missing_aired") {
              metaSegments.push(
                <span key="missing-aired" className="font-medium text-[var(--m2-warn)]">
                  {currentSeason.tracked ? "已播缺集" : "已播出"}
                </span>,
              );
            } else if (rowState === "unaired") {
              metaSegments.push(
                <span key="unaired" className="text-[var(--m2-ink-3)]">
                  未播出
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
                    onError={event => { event.currentTarget.hidden = true; }}
                  />
                ) : (
                  <div className="flex h-full w-full items-center justify-center bg-[var(--m2-paper-2)]">
                    <span className="m2-tabular text-sm font-semibold text-[var(--m2-ink-3)]">{paddedNum}</span>
                  </div>
                )}

                {playable && !isWatched && (
                  <span aria-hidden="true" className={`m2-frame-play${isWatching ? " is-watching" : ""}`}>
                    <Play size={13} fill="currentColor" />
                  </span>
                )}

                {isWatching && prog ? (
                  <div
                    aria-hidden="true"
                    className="absolute inset-x-2 bottom-1.5 h-[3px] overflow-hidden rounded-full bg-white/35"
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
                className="m2-episode-row group/episode"
              >
                {playable ? (
                  <button
                    type="button"
                    onClick={() => triggerPlay()}
                    aria-label={`播放 ${paddedNum} ${displayTitle}`}
                    className="m2-episode-frame group cursor-pointer"
                  >
                    {thumbnailInner}
                  </button>
                ) : (
                  <div className="m2-episode-frame">
                    {thumbnailInner}
                  </div>
                )}

                <div className="min-w-0 flex-1">
                  <h4>{playable ? (
                    <button type="button" className="cursor-pointer text-left hover:text-accent-text" onClick={() => triggerPlay()}>
                      {ep.realTitle ? `${epNum}.  ${displayTitle}` : displayTitle}
                    </button>
                  ) : ep.realTitle ? `${epNum}.  ${displayTitle}` : displayTitle}</h4>

                  {metaSegments.length > 0 ? (
                    <div className="m2-episode-meta m2-tabular">{metaSegments}</div>
                  ) : null}

                  {ep.overview ? (
                    <p className="m2-episode-overview line-clamp-2">
                      {ep.overview}
                    </p>
                  ) : null}
                </div>

                <div className="m2-episode-actions">
                  {onDiscuss && epNum > 0 ? (
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`和 Cue 聊第 ${currentSeason.seasonNumber} 季第 ${epNum} 集`}
                      title="聊聊这集"
                      className="m2-episode-cue"
                      onClick={(event) => onDiscuss(epNum, event.currentTarget)}
                    >
                      <CueFace size={23} />
                    </Button>
                  ) : null}
                  {playable ? (
                    <Button
                      variant={isWatching ? "primary" : "ghost"}
                      className="m2-episode-play"
                      size="sm"
                      onClick={() => triggerPlay()}
                    >
                      {isWatching ? (
                        <>
                          <Play size={12} fill="currentColor" aria-hidden="true" />
                          <span>继续播放</span>
                        </>
                      ) : isWatched ? (
                        "重播"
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
                      {currentSeason.tracked ? "立即补齐" : "获取本季"}
                    </Button>
                  ) : rowState === "unaired" ? (
                    <span className="m2-tabular px-2 text-xs text-[var(--m2-ink-3)]">
                      {airDateLabel ? <time dateTime={ep.airDate ?? undefined}>{airDateLabel}</time> : "待播"}
                    </span>
                  ) : isDemo ? (
                    <Button variant="ghost" size="sm" onClick={onDemoPlay}>
                      <Play size={12} aria-hidden="true" />
                      <span>播放</span>
                    </Button>
                  ) : !playbackEnabled ? (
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
