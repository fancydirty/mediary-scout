"use client";

import { useEffect, useRef, useState, type Ref } from "react";
import * as Popover from "@radix-ui/react-popover";
import { Captions, Check, ChevronDown, Loader2, Play } from "lucide-react";
import { todayInShanghai } from "@media-track/workflow/episode-airing";
import { aggregateAiring, aggregateStateFromSeasons } from "../../lib/title-aggregate";
import { seasonBroadcastCounts } from "../../lib/episode-airing";
import { resumeSeconds } from "../../lib/episode-continuation";
import type { EpisodePlaybackInfo } from "../../app/api/media/[tmdbId]/route";
import type { EpisodeDriveBadge, TitleHubSeason } from "../../lib/library-catalog";
import { tmdbImageUrl } from "../../lib/tmdb-image-url";
import { Button } from "../ui/button";
import { CueFace } from "../mediary-brand";
import {
  episodeNumFromCode,
  formatMonthDayLabel,
  formatRemainingMinutes,
  formatSourceLabel,
  handleSourceMenuNavigation,
  pickPlaybackSource,
  playableMediaSources,
  requiresPrivateNetwork,
  resolveEpisodeRowState,
  seasonSpansPastOrMultipleYears,
  sourceLabelParts,
} from "./playback-target";

export interface EpisodeGuideProps {
  ref?: Ref<HTMLElement>;
  showTitle: string;
  queued?: boolean;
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

function EpisodeTitle({ title, episode, onPlay }: {
  title: string;
  episode: number;
  onPlay: (() => void) | undefined;
}) {
  const text = useRef<HTMLElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  useEffect(() => {
    const el = text.current;
    if (!el || expanded || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setClipped(el.scrollHeight > el.clientHeight + 1));
    observer.observe(el);
    return () => observer.disconnect();
  }, [expanded, title, Boolean(onPlay)]);

  const name = <strong ref={text} className={expanded ? "" : "line-clamp-2"}>{title}</strong>;
  return (
    <div className="m2-chapter-title">
      {onPlay ? (
        <button type="button" className="m2-chapter-title-btn" aria-label={`播放第 ${episode} 集 ${title}`} onClick={onPlay}>
          {name}
        </button>
      ) : name}
      {clipped && (
        <button
          type="button"
          className="m2-title-expand"
          aria-label={`${expanded ? "收起" : "展开"}第 ${episode} 集完整标题`}
          aria-expanded={expanded}
          onClick={() => setExpanded(value => !value)}
        >
          <ChevronDown size={15} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

function EpisodeSource({ badges, selectedSource, playableBadges, epNum, onSelect }: {
  badges: EpisodeDriveBadge[];
  selectedSource: EpisodeDriveBadge | undefined;
  playableBadges: EpisodeDriveBadge[];
  epNum: number;
  onSelect: ((id: string) => void) | undefined;
}) {
  const source = selectedSource ?? badges[0];
  if (!source) return <span />;
  const { driveLabel, quality, size, version } = sourceLabelParts(source, badges);
  const label = (
    <span className="m2-source-label">
      {driveLabel}
      {quality && <span className="m2-source-quality"> · {quality}</span>}
      {size && <span className="m2-source-size"> · {size}</span>}
      {version && <span> · {version}</span>}
    </span>
  );
  if (!onSelect || !selectedSource || playableBadges.length < 2) {
    return <span className="m2-chapter-source" title={formatSourceLabel(source, badges)}>{label}</span>;
  }
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button
          type="button"
          aria-haspopup="menu"
          aria-label={`选择第 ${epNum} 集片源：${formatSourceLabel(selectedSource, badges)}`}
          className="m2-chapter-source-btn"
        >
          {label}
          <span className="m2-source-count" aria-hidden="true">{playableBadges.length}<span> 版</span></span>
          <ChevronDown size={12} aria-hidden="true" />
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
                    onClick={() => { if (badge.mediaSourceId) onSelect(badge.mediaSourceId); }}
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
    </Popover.Root>
  );
}

export function EpisodeGuide({
  ref,
  showTitle,
  queued = false,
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

  const seasonBusy = busyAction === `season-${currentSeason.seasonNumber}` || acquiring;
  const today = todayInShanghai();
  const currentYear = Number(today.slice(0, 4));
  const current = seasonBroadcastCounts(currentSeason, today);
  const progress = `已入库 ${current.obtainedCount} · 已播 ${current.aired}`;
  const showTotal = currentSeason.broadcastStatus !== "ongoing" || current.aired < currentSeason.totalEpisodes;
  const coverage = seasons.map(s => (s === currentSeason ? current : seasonBroadcastCounts(s, today)).coverage);
  const missingCount = coverage.reduce((sum, s) => sum + (s.tracked ? s.missingAiredCount : 0), 0);
  const missingScope = seasons.every(s => s.tracked) ? "全剧" : "已追踪季";
  const removedElsewhere = seasons.some(s => s.tracked && s.seasonNumber !== currentSeason.seasonNumber &&
    s.episodes.some(ep => ep.obtained && ep.allMissingOnDrive));
  let statusLabel: string | null = null;
  if (acquiring) statusLabel = queued ? "排队中" : "正在获取新集";
  else if (aggregateAiring(coverage)) statusLabel = "追更中";
  else if (!removedElsewhere && aggregateStateFromSeasons(coverage) === "complete") statusLabel = "已收齐";
  const forceFullYear = seasonSpansPastOrMultipleYears(currentSeason.episodes, currentYear);

  return (
    <section
      ref={ref}
      tabIndex={-1}
      data-testid="sheet-episode-guide"
      data-tracked={currentSeason.tracked}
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

        {(statusLabel || removedElsewhere || missingCount > 0) && (
          <div className="m2-guide-status">
            {statusLabel && <span>{statusLabel}</span>}
            {removedElsewhere && <span className="text-danger">其他季有盘内文件已移除</span>}
            {missingCount > 0 && (
              <span className="text-warn">
                {seasons.length > 1 ? `${missingScope}缺 ${missingCount} 集` : `缺 ${missingCount} 集待补`}
              </span>
            )}
          </div>
        )}
        <div className="m2-guide-count m2-tabular">
          <span>
            {!showTotal ? progress : currentSeason.totalEpisodes > 0 && current.availableAired === currentSeason.totalEpisodes
              ? `共 ${currentSeason.totalEpisodes} 集`
              : `${progress} · 共 ${currentSeason.totalEpisodes} 集`}
          </span>
          {(!currentSeason.episodes.length || !currentSeason.tracked || current.missing > 0) && (
            <Button
              variant="secondary"
              size="sm"
              disabled={seasonBusy}
              onClick={() => onAcquireSeason(currentSeason.seasonNumber)}
            >
              {acquireSeasonLabel(currentSeason)}
            </Button>
          )}
        </div>
      </div>

      {currentSeason.episodes.length > 0 && (
        <div className="m2-episode-grid">
          {currentSeason.episodes.map((ep, idx) => {
            const epNum = episodeNumFromCode(ep.episodeCode);
            const paddedNum = String(epNum).padStart(2, "0");
            const prog = progressByEpisode[`${currentSeason.seasonNumber}:${epNum}`];
            const token = ep.embyItemId ? playbackTokens[ep.embyItemId] : undefined;
            const playable = Boolean(ep.obtained && !ep.allMissingOnDrive && ep.embyItemId && token);
            const rowState = resolveEpisodeRowState({
              today,
              episode: ep,
              season: currentSeason,
              hasPlayToken: playable,
              isIndexingPlayback,
              playbackEnabled,
              repairable: playbackIndexRepairable,
              indexAttemptSettled,
            });

            const epPosSec = resumeSeconds(prog);
            const epCanResume = epPosSec > 0;
            const isWatching = Boolean(ep.obtained && !ep.allMissingOnDrive && !prog?.played && epCanResume);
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

            const status = {
              playable: null,
              preparing: "准备播放中…",
              missing_on_drive: "盘内文件已移除",
              missing_aired: currentSeason.tracked ? "已播缺集" : "已播出",
              unaired: "未播出",
              provider_ahead: "超前入库",
              unavailable: playbackEnabled && !isDemo ? "暂不可播放" : null,
            }[rowState];
            let remaining: string | null = null;
            if (isWatching && prog) {
              remaining = prog.remainingMinutes > 0
                ? `还剩 ${formatRemainingMinutes(prog.remainingMinutes)}`
                : `已看 ${prog.progressPercent}%`;
            }

            function fallbackAction() {
              if (playable || rowState === "preparing" || rowState === "unaired") return null;
              const needsAcquisition = rowState === "missing_on_drive" || rowState === "missing_aired";
              if (!needsAcquisition && isDemo) {
                return <Button variant="ghost" size="sm" onClick={onDemoPlay}><Play size={11} aria-hidden="true" />播放</Button>;
              }
              if (!needsAcquisition && !playbackEnabled) {
                return <Button variant="ghost" size="sm" onClick={onEnablePlayback}>开启直连</Button>;
              }
              if (requiresPrivateNetwork(badges)) return null;
              return (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={seasonBusy}
                  onClick={() => onAcquireSeason(currentSeason.seasonNumber)}
                >
                  {needsAcquisition && !currentSeason.tracked ? "获取本季" : "立即补齐"}
                </Button>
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

                {status && (
                  <span id={`status-${ep.episodeCode}`} className="m2-chapter-status">
                    {rowState === "preparing" && <Loader2 size={12} className="animate-spin" aria-hidden="true" />}
                    {status}
                  </span>
                )}
                {playable ? (
                  <span className="m2-chapter-hover" aria-hidden="true">
                    <Play size={14} fill="currentColor" />
                    <span>{playableHoverLabel(isWatching, isWatched)}</span>
                  </span>
                ) : null}

                {isWatching && prog ? (
                  <>
                    <span className="m2-chapter-remaining m2-tabular">{remaining}</span>
                    <span className="m2-chapter-progress" aria-hidden="true">
                      <span style={{ width: `${prog.progressPercent}%` }} />
                    </span>
                  </>
                ) : isWatched ? (
                  <span className="m2-chapter-watched">
                    <Check size={11} strokeWidth={2.6} aria-hidden="true" />
                    {!playable && <span className="sr-only">已看完</span>}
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
                    aria-label={[`播放 ${paddedNum} ${displayTitle}`, isWatched ? "已看完" : remaining].filter(Boolean).join("，")}
                    aria-describedby={status ? `status-${ep.episodeCode}` : undefined}
                    onClick={() => triggerPlay()}
                    className="m2-chapter-thumb is-playable"
                  >
                    {thumbInner}
                  </button>
                ) : (
                  <div className="m2-chapter-thumb">{thumbInner}</div>
                )}

                <div className="m2-chapter-info m2-tabular">
                  <span className="m2-chapter-num">{paddedNum}</span>
                  {airDateLabel && <time dateTime={ep.airDate ?? undefined}>{airDateLabel}</time>}
                  {ep.runtimeMinutes && ep.runtimeMinutes > 0 ? (
                    <span className="m2-chapter-runtime">{ep.runtimeMinutes} 分钟</span>
                  ) : null}
                </div>
                <EpisodeTitle title={displayTitle} episode={epNum} onPlay={playable ? () => triggerPlay() : undefined} />
                <p className="m2-chapter-overview line-clamp-2">{ep.overview}</p>
                <div className="m2-chapter-footer m2-tabular">
                  <EpisodeSource
                    badges={badges}
                    playableBadges={playableBadges}
                    selectedSource={selectedSource}
                    epNum={epNum}
                    onSelect={playable ? id => triggerPlay(id, true) : undefined}
                  />
                  {fallbackAction()}
                  {onOpenSubtitles && playable && !isDemo ? (
                    <button
                      type="button"
                      aria-label={`第 ${currentSeason.seasonNumber} 季第 ${epNum} 集更多字幕`}
                      title="这集的字幕"
                      className="m2-chapter-icon-btn"
                      onClick={(event) => onOpenSubtitles(epNum, event.currentTarget)}
                    >
                      <Captions size={16} aria-hidden="true" />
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
                      <CueFace size={19} />
                    </button>
                  ) : null}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
