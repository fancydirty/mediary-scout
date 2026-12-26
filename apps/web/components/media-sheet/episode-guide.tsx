"use client";

import { useEffect, useRef, useState, type ReactNode, type Ref } from "react";
import * as Popover from "@radix-ui/react-popover";
import { Captions, Check, ChevronDown, Loader2, Play } from "lucide-react";
import { resumeSeconds } from "../../lib/episode-continuation";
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
  viewScope?: string | undefined;
  preferredStorageId?: string | undefined;
  episodeSourceOverrides?: Readonly<Record<string, string>>;
  selectedEpisodeNumber?: number | null | undefined;
  currentEpisodeNumber?: number | null | undefined;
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
  onOpenSubtitles?: (episodeNumber: number, trigger: HTMLButtonElement) => void;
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

function acquireSeasonLabel(season: TitleHubSeason): string {
  if (season.tracked) return "补齐缺集";
  return season.seasonNumber === 0 ? "获取特别篇" : `获取第 ${season.seasonNumber} 季`;
}

function playableHoverLabel(isWatching: boolean, isWatched: boolean): string {
  if (isWatching) return "继续播放";
  if (isWatched) return "重播";
  return "播放";
}

export function EpisodeGuide({
  ref,
  showTitle,
  viewScope,
  preferredStorageId,
  episodeSourceOverrides,
  selectedEpisodeNumber,
  currentEpisodeNumber,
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
  onOpenSubtitles,
  onAcquireSeason,
  onPlayEpisode,
  onDemoPlay,
  onEnablePlayback,
}: EpisodeGuideProps) {
  const picker = useRef<HTMLDivElement>(null);
  const [brokenStills, setBrokenStills] = useState<Readonly<Record<string, boolean>>>({});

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
        {seasons.length === 1 ? (
          <h3>{currentSeason.seasonNumber === 0 ? "特别篇" : "分集"}</h3>
        ) : (
          <div ref={picker} className="m2-season-seg" role="group" aria-label="切换季数">
            {seasons.map((s) => (
              <button
                key={s.seasonNumber}
                type="button"
                aria-pressed={s.seasonNumber === currentSeason.seasonNumber}
                onClick={() => onSelectSeason(s.seasonNumber)}
                className="m2-tabular"
              >
                {s.seasonNumber === 0 ? "特别篇" : `第 ${s.seasonNumber} 季`}
              </button>
            ))}
          </div>
        )}

        <div className="m2-guide-count m2-tabular">
          <span>
            {currentSeason.totalEpisodes === currentSeason.obtainedCount && currentSeason.totalEpisodes > 0
              ? `共 ${currentSeason.totalEpisodes} 集`
              : `已入库 ${currentSeason.obtainedCount} · 已播 ${airedInSeason} · 共 ${currentSeason.totalEpisodes} 集`}
          </span>
          {currentSeason.episodes.length > 0 && (!currentSeason.tracked || currentSeason.missingAiredCount > 0) ? (
            <Button
              variant="secondary"
              size="sm"
              disabled={seasonBusy}
              onClick={() => onAcquireSeason(currentSeason.seasonNumber)}
            >
              {acquireSeasonLabel(currentSeason)}
            </Button>
          ) : null}
        </div>
      </div>

      {currentSeason.episodes.length === 0 ? (
        <div className="m2-episode-empty">
          <p>
            {currentSeason.seasonNumber === 0 ? "特别篇" : `第 ${currentSeason.seasonNumber} 季`}共 {currentSeason.totalEpisodes} 集（已播 {airedInSeason} 集）
          </p>
          <Button
            variant="secondary"
            size="sm"
            disabled={seasonBusy}
            onClick={() => onAcquireSeason(currentSeason.seasonNumber)}
          >
            {acquireSeasonLabel(currentSeason)}
          </Button>
        </div>
      ) : (
        <div className="m2-episode-grid">
          {currentSeason.episodes.map((ep, idx) => {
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

            const epPosSec = resumeSeconds(prog);
            const epCanResume = epPosSec > 0;
            const isWatching = Boolean(ep.obtained && !ep.allMissingOnDrive && epCanResume);
            const isWatched = Boolean(ep.obtained && !ep.allMissingOnDrive && prog?.played);
            const isSelected = selectedEpisodeNumber !== undefined && selectedEpisodeNumber !== null
              ? selectedEpisodeNumber === epNum
              : idx === 0 && playable;
            const isCurrentPlaying = currentEpisodeNumber != null && currentEpisodeNumber === epNum;

            const displayTitle = ep.realTitle ?? `第 ${epNum} 集`;
            const stillUrl = tmdbImageUrl(ep.stillPath, "w342", viewScope);
            const stillFailed = Boolean(stillUrl && brokenStills[stillUrl]);
            const showStill = Boolean(stillUrl && !stillFailed);
            const airDateLabel = formatMonthDayLabel(ep.airDate, { currentYear, forceFullYear });
            const badges = ep.driveBadges ?? [];
            const playableBadges = playableMediaSources(badges);
            const selectedSource = pickPlaybackSource(
              playableBadges,
              preferredStorageId,
              episodeSourceOverrides?.[`${currentSeason.seasonNumber}:${epNum}`],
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
            if (airDateLabel) {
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
                      className="m2-chapter-source-btn"
                    >
                      <span>{formatSourceLabel(selectedSource, badges)}</span>
                      <ChevronDown size={11} aria-hidden="true" />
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
                        {badges.map((badge, badgeIdx) => {
                          const checked = Boolean(badge.mediaSourceId && badge.mediaSourceId === selectedSource.mediaSourceId);
                          const available = Boolean(badge.playable && badge.mediaSourceId);
                          return (
                            <Popover.Close asChild key={badge.mediaSourceId ?? `${badge.storageId}:${badgeIdx}`}>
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
              metaSegments.push(
                <span className="m2-chapter-source" key="source">
                  {formatSourceLabel(inlineSource, badges)}
                </span>,
              );
            }
            if (isWatched) {
              metaSegments.push(
                <span key="watched" className="text-[var(--m2-accent-text)]">已看完</span>,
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
                <span key="ahead" className="m2-badge m2-badge-ok px-1.5 py-0.5 text-[10px]">超前入库</span>,
              );
            }
            if (rowState === "missing_on_drive") {
              metaSegments.push(
                <span key="missing-drive" className="font-medium text-[var(--m2-danger)]">盘内文件已移除</span>,
              );
            } else if (rowState === "preparing") {
              metaSegments.push(
                <span key="preparing" className="text-[var(--m2-ink-2)]">准备播放中…</span>,
              );
            } else if (ep.obtained && !playable && playbackEnabled && !isDemo) {
              metaSegments.push(
                <span key="unindexed-offline" className="text-[var(--m2-warn)]">暂未建立播放直连</span>,
              );
            } else if (rowState === "missing_aired") {
              metaSegments.push(
                <span key="missing-aired" className="font-medium text-[var(--m2-warn)]">
                  {currentSeason.tracked ? "已播缺集" : "已播出"}
                </span>,
              );
            } else if (isUnaired) {
              metaSegments.push(
                <span key="unaired" className="text-[var(--m2-ink-3)]">未播出</span>,
              );
            }

            const thumbInner = (
              <>
                {showStill && stillUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img
                    src={stillUrl}
                    alt={displayTitle}
                    loading="lazy"
                    onError={() => setBrokenStills((prev) => (prev[stillUrl] ? prev : { ...prev, [stillUrl]: true }))}
                  />
                ) : (
                  <span className="m2-chapter-placeholder m2-tabular" aria-hidden="true">
                    {paddedNum}
                  </span>
                )}

                {playable ? (
                  <span className="m2-chapter-hover" aria-hidden="true">
                    <Play size={14} fill="currentColor" />
                    <span>{playableHoverLabel(isWatching, isWatched)}</span>
                  </span>
                ) : null}

                {isWatching && prog ? (
                  <span className="m2-chapter-progress" aria-hidden="true">
                    <span style={{ width: `${prog.progressPercent}%` }} />
                  </span>
                ) : isWatched ? (
                  <span className="m2-chapter-watched" aria-hidden="true">
                    <Check size={11} strokeWidth={2.6} />
                  </span>
                ) : null}
              </>
            );

            return (
              <article
                key={ep.episodeCode}
                data-episode-code={ep.episodeCode}
                data-episode-state={rowState}
                data-selected={isSelected ? "true" : undefined}
                className="m2-chapter"
              >
                {playable ? (
                  <button
                    type="button"
                    aria-current={isCurrentPlaying ? "true" : undefined}
                    aria-label={`播放 ${paddedNum} ${displayTitle}`}
                    onClick={() => triggerPlay()}
                    className="m2-chapter-thumb is-playable"
                  >
                    {thumbInner}
                  </button>
                ) : (
                  <div className="m2-chapter-thumb">{thumbInner}</div>
                )}

                <div className="m2-chapter-head">
                  {playable ? (
                    <button
                      type="button"
                      className="m2-chapter-title-btn"
                      onClick={() => triggerPlay()}
                    >
                      <strong className="m2-tabular">
                        <span className="m2-chapter-num">{paddedNum}</span>
                        <span>{displayTitle}</span>
                      </strong>
                    </button>
                  ) : (
                    <strong className="m2-chapter-title m2-tabular">
                      <span className="m2-chapter-num">{paddedNum}</span>
                      <span>{displayTitle}</span>
                    </strong>
                  )}
                  {ep.runtimeMinutes && ep.runtimeMinutes > 0 ? (
                    <small className="m2-tabular m2-chapter-runtime">{ep.runtimeMinutes} 分钟</small>
                  ) : null}
                </div>

                {ep.overview ? (
                  <p className="m2-chapter-overview line-clamp-2">{ep.overview}</p>
                ) : null}

                <div className="m2-chapter-footer">
                  {metaSegments.length > 0 ? (
                    <div className="m2-chapter-meta m2-tabular">{metaSegments}</div>
                  ) : (
                    <span />
                  )}

                  <div className="m2-chapter-actions">
                    {onOpenSubtitles && playable && !isDemo ? (
                      <button
                        type="button"
                        aria-label={`第 ${currentSeason.seasonNumber} 季第 ${epNum} 集更多字幕`}
                        title="这集的字幕"
                        className="m2-chapter-icon-btn"
                        onClick={(event) => onOpenSubtitles(epNum, event.currentTarget)}
                      >
                        <Captions size={14} aria-hidden="true" />
                      </button>
                    ) : null}
                    {onDiscuss && epNum > 0 ? (
                      <button
                        type="button"
                        aria-label={`和 Cue 聊第 ${currentSeason.seasonNumber} 季第 ${epNum} 集`}
                        title="聊聊这集"
                        className="m2-chapter-icon-btn m2-chapter-cue"
                        onClick={(event) => onDiscuss(epNum, event.currentTarget)}
                      >
                        <CueFace size={18} />
                      </button>
                    ) : null}
                    {!playable ? (
                      rowState === "preparing" ? (
                        <span className="m2-chapter-state-pill">
                          <Loader2 size={11} className="animate-spin text-[var(--m2-accent-text)]" aria-hidden="true" />
                          准备中…
                        </span>
                      ) : rowState === "missing_on_drive" || rowState === "missing_aired" ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          className="h-7 px-2.5 text-[11px]"
                          disabled={seasonBusy}
                          onClick={() => onAcquireSeason(currentSeason.seasonNumber)}
                        >
                          {currentSeason.tracked ? "立即补齐" : "获取本季"}
                        </Button>
                      ) : rowState === "unaired" ? (
                        <span className="m2-chapter-state-pill m2-tabular">待播</span>
                      ) : isDemo ? (
                        <Button variant="ghost" size="sm" className="h-7 px-2 text-[11px]" onClick={onDemoPlay}>
                          <Play size={11} aria-hidden="true" />
                          播放
                        </Button>
                      ) : !playbackEnabled ? (
                        <Button variant="ghost" size="sm" className="h-7 px-2 text-[11px]" onClick={onEnablePlayback}>
                          开启直连
                        </Button>
                      ) : (
                        <Button
                          variant="secondary"
                          size="sm"
                          className="h-7 px-2.5 text-[11px]"
                          disabled={seasonBusy}
                          onClick={() => onAcquireSeason(currentSeason.seasonNumber)}
                        >
                          立即补齐
                        </Button>
                      )
                    ) : null}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
