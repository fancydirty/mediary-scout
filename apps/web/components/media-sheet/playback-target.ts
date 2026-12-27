import type { KeyboardEvent } from "react";
import { PLAYBACK_TICKS_PER_SECOND } from "@media-track/workflow/playback-thresholds";
import type { EpisodePlaybackInfo, MediaSheetResponse } from "../../app/api/media/[tmdbId]/route";
import type {
  EpisodeDriveBadge,
  SheetEpisodeDisplayState,
  TitleHubEpisode,
  TitleHubSeason,
  TitleHubView,
} from "../../lib/library-catalog";
import { consecutiveEpisode, continuation, episodeInSeason, finished, resumeSeconds } from "../../lib/episode-continuation";
import type { MediaSourceOption } from "../cinema-web-player";

export type PrimaryPlaybackTarget =
  | {
      status: "choose_episode";
      kind: "tv";
      seasonNumber: number;
      episodeNumber: number | null;
      played: boolean;
      fromTimeline?: true;
    }
  | {
      status: "playable";
      kind: "movie" | "tv";
      embyItemId: string;
      token: string;
      label: string;
      title: string;
      seasonNumber: number;
      episodeNumber: number;
      startSeconds: number;
    }
  | {
      status: "preparing";
      kind: "movie" | "tv";
      preparingLabel: string;
      title: string;
      seasonNumber: number;
      episodeNumber: number;
      startSeconds: number;
    }
  | {
      status: "unplayable_target";
      kind: "movie" | "tv";
      unplayableLabel: string;
      title: string;
      seasonNumber: number;
      episodeNumber: number;
    };

export function episodeNumFromCode(code: string): number {
  const match = code.match(/E(\d+)/i) ?? code.match(/(\d+)$/);
  return match ? Number(match[1]) : 1;
}

export function formatRemainingMinutes(mins: number): string {
  if (mins >= 60) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m > 0 ? `${h} 小时 ${m} 分` : `${h} 小时`;
  }
  return `${mins} 分钟`;
}

const shanghaiYearFormatter = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Shanghai", year: "numeric" });

export function currentShanghaiYear(now = new Date()): number {
  return Number(shanghaiYearFormatter.format(now));
}

function airDateParts(airDate: string | null | undefined) {
  const iso = airDate?.trim() ?? "";
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match) return null;
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== iso) return null;
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
}

export function seasonSpansPastOrMultipleYears(episodes: readonly Pick<TitleHubEpisode, "airDate">[], currentYear: number): boolean {
  return episodes.some(({ airDate }) => {
    const parts = airDateParts(airDate);
    return parts !== null && parts.year !== currentYear;
  });
}

export function formatMonthDayLabel(
  airDate: string | null | undefined,
  options?: number | { currentYear?: number; forceFullYear?: boolean },
): string | null {
  const parts = airDateParts(airDate);
  if (!parts) return null;
  const { year, month, day } = parts;
  const settings = typeof options === "number" ? { currentYear: options } : options;
  const includeYear = settings?.forceFullYear || year !== (settings?.currentYear ?? currentShanghaiYear());
  return `${includeYear ? `${year}年` : ""}${month}月${day}日`;
}

export function formatBytesHuman(bytes: number | null | undefined): string | null {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return null;
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) {
    return `${gb >= 10 ? gb.toFixed(1) : gb.toFixed(2)} GB`;
  }
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) {
    return `${mb.toFixed(0)} MB`;
  }
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

type SourceSpec = Pick<EpisodeDriveBadge, "storageId" | "brandLabel" | "label" | "quality" | "sizeBytes" | "mediaSourceId">;

export function formatSourceLabel(source: SourceSpec, peers: readonly SourceSpec[]): string {
  const { brandLabel, label } = source;
  let driveLabel = brandLabel || label.replace(/\s*(?:网盘|云盘)$/, "") || label;
  if (brandLabel) {
    const otherDrives = peers.filter((peer) => peer.storageId !== source.storageId && peer.brandLabel === brandLabel);
    if (otherDrives.length > 0) {
      const brandDrives = [...new Set(peers.filter((peer) => peer.brandLabel === brandLabel).map((peer) => peer.storageId))];
      driveLabel = label !== brandLabel && !otherDrives.some((peer) => peer.label === label)
        ? label
        : `${brandLabel} #${brandDrives.indexOf(source.storageId) + 1}`;
    }
  }
  const size = formatBytesHuman(source.sizeBytes);
  const sameSpecs = peers.filter((peer) => peer.storageId === source.storageId &&
    peer.quality === source.quality && formatBytesHuman(peer.sizeBytes) === size);
  const index = sameSpecs.findIndex((peer) => peer === source ||
    (peer.mediaSourceId && peer.mediaSourceId === source.mediaSourceId));
  return [driveLabel, source.quality, size, sameSpecs.length > 1 && index >= 0 ? `版本 ${index + 1}` : null]
    .filter(Boolean).join(" · ");
}

// These are play-now menus, not form radios: arrows navigate, Enter/Space activates.
export function handleSourceMenuNavigation(event: KeyboardEvent<HTMLDivElement>) {
  const { key } = event;
  if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(key)) return;
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="menuitemradio"]:not(:disabled)'));
  if (buttons.length === 0) return;
  const active = buttons.findIndex((button) => button === event.target);
  const next = key === "Home" || (active < 0 && key === "ArrowDown") ? 0 :
    key === "End" || active < 0 ? buttons.length - 1 :
      (active + (key === "ArrowUp" ? -1 : 1) + buttons.length) % buttons.length;
  event.preventDefault();
  event.stopPropagation();
  for (const [index, button] of buttons.entries()) button.tabIndex = index === next ? 0 : -1;
  buttons[next]?.focus();
}

export function normalizePlayableSource(badge: EpisodeDriveBadge): MediaSourceOption | null {
  const {
    playable, mediaSourceId, storageId, label, brandLabel, quality, sizeBytes,
    codec, hdr, durationSeconds, durationDiffSeconds, cutEvidence, audioSummary,
  } = badge;
  if (!playable || !mediaSourceId) return null;
  return {
    mediaSourceId,
    storageId,
    label,
    brandLabel: brandLabel || label,
    quality,
    sizeBytes,
    ...(codec ? { codec } : {}),
    ...(hdr ? { hdr } : {}),
    ...(typeof durationSeconds === "number" && Number.isFinite(durationSeconds) && durationSeconds > 0 ? { durationSeconds } : {}),
    ...(typeof durationDiffSeconds === "number" && Number.isFinite(durationDiffSeconds) ? { durationDiffSeconds } : {}),
    ...(cutEvidence ? { cutEvidence } : {}),
    ...(audioSummary ? { audioSummary } : {}),
  };
}

export function playableMediaSources(badges?: readonly EpisodeDriveBadge[]): MediaSourceOption[] {
  return (badges ?? []).flatMap((badge) => {
    const source = normalizePlayableSource(badge);
    return source ? [source] : [];
  });
}

export function pickPlaybackSource(
  sources: readonly MediaSourceOption[],
  preferredStorageId?: string,
  mediaSourceId?: string,
): MediaSourceOption | undefined {
  return sources.find((source) => source.mediaSourceId === mediaSourceId) ??
    sources.find((source) => source.storageId === preferredStorageId) ?? sources[0];
}

// The primary action, home rail and auto-advance agree on the exact episode.
// Source indexing happens after selecting it, never as a reason to skip ahead.
export function resolvePrimaryPlaybackTarget(
  payload: MediaSheetResponse | null,
  options?: { isIndexingPlayback?: boolean; indexAttemptSettled?: boolean; seasonNumber?: number; timelineEpisode?: number | null; timelineSeason?: number | undefined },
): PrimaryPlaybackTarget | null {
  if (!payload) return null;
  const { view } = payload;
  const canPrepare = Boolean(
    options?.isIndexingPlayback ||
      ((payload.virtualEmbyEnabled || payload.desktopPlayback) && payload.playbackIndex.repairable && !options?.indexAttemptSettled),
  );

  if (view.kind === "movie") {
    if (!view.obtained || view.allMissingOnDrive) return null;
    const id = view.embyItemId;
    const token = id ? payload.playbackTokens[id] : undefined;
    const prog = payload.progressByEpisode["1:1"];
    const posSec = resumeSeconds(prog);
    const canResume = posSec > 0;
    if (id && token) {
      return {
        status: "playable",
        kind: "movie",
        embyItemId: id,
        token,
        label: canResume ? "继续播放" : prog?.played ? "重新播放" : "立即播放",
        title: view.title,
        seasonNumber: 1,
        episodeNumber: 1,
        startSeconds: canResume ? posSec : 0,
      };
    }
    if (canPrepare) {
      return {
        status: "preparing",
        kind: "movie",
        preparingLabel: "正在准备播放…",
        title: view.title,
        seasonNumber: 1,
        episodeNumber: 1,
        startSeconds: canResume ? posSec : 0,
      };
    }
    return null;
  }

  const history = Object.values(payload.progressByEpisode);
  const plan = continuation(history, view.seasons);
  const selected = options?.seasonNumber;
  const candidates = view.seasons.flatMap(s =>
    s.episodes.flatMap(ep => {
      const episodeNumber = episodeInSeason(ep.episodeCode, s.seasonNumber);
      if (!episodeNumber || !ep.obtained || ep.allMissingOnDrive || s.seasonNumber <= 0) return [];
      return [{ seasonNumber: s.seasonNumber, episodeNumber, ep,
        progress: payload.progressByEpisode[`${s.seasonNumber}:${episodeNumber}`] }];
    }),
  ).sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber);
  const forSeason = selected == null ? candidates : candidates.filter(c => c.seasonNumber === selected);
  const planned = plan && plan.mode !== "choose" ? candidates.find(c =>
    c.seasonNumber === plan.seasonNumber && c.episodeNumber === plan.episodeNumber) : undefined;
  const sameSeason = selected == null || selected === plan?.seasonNumber;
  // Explicitly selecting a different season changes the primary button, never the saved history.
  const manual = selected != null && selected !== plan?.latest.seasonNumber && !sameSeason;
  const rewatch = forSeason.length > 0 && !plan?.latest.lastPlayedAt && forSeason.every(c => c.progress && finished(c.progress));
  const requested = options?.timelineEpisode;
  const inRequestedSeason = options?.timelineSeason === undefined || options.timelineSeason === selected;
  const pinned = requested && inRequestedSeason && selected ? forSeason.find(c => c.episodeNumber === requested) : undefined;
  // An unnumbered arrival is a title entry point for a new viewer. A specific
  // missing episode must never turn into permission to play another file.
  if ((requested != null || (requested === null && plan)) && !pinned) {
    return { status: "choose_episode", kind: "tv", fromTimeline: true, seasonNumber: selected ?? 0,
      episodeNumber: requested, played: false };
  }
  if (!pinned && plan && (!planned || !sameSeason) && !manual && !rewatch) {
    return { status: "choose_episode", kind: "tv", seasonNumber: plan.latest.seasonNumber,
      episodeNumber: plan.latest.episodeNumber, played: finished(plan.latest) };
  }
  if (!pinned && !plan && forSeason.length && forSeason[0]!.episodeNumber !== 1) {
    return { status: "choose_episode", kind: "tv", seasonNumber: forSeason[0]!.seasonNumber, episodeNumber: 1, played: false };
  }
  const chosen = pinned ?? (planned && sameSeason ? planned :
    forSeason.find(c => !c.progress || !finished(c.progress)) ?? forSeason[0]);
  if (!chosen) return null;
  const { seasonNumber, episodeNumber, ep } = chosen;
  const id = ep.embyItemId;
  const token = id ? payload.playbackTokens[id] : undefined;
  const epTitle = `${view.title} S${seasonNumber}E${episodeNumber}`;
  const startSeconds = resumeSeconds(chosen.progress);
  const tier = startSeconds ? "resume" : chosen.progress && finished(chosen.progress) ? "rewatch" : "first";

  if (id && token) {
    const label =
      tier === "resume"
        ? `继续播放 · 第 ${seasonNumber} 季第 ${episodeNumber} 集`
        : tier === "rewatch"
          ? `重播 · 第 ${seasonNumber} 季第 ${episodeNumber} 集`
          : `播放 · 第 ${seasonNumber} 季第 ${episodeNumber} 集`;
    return {
      status: "playable",
      kind: "tv",
      embyItemId: id,
      token,
      label,
      title: epTitle,
      seasonNumber,
      episodeNumber,
      startSeconds,
    };
  }

  if (canPrepare) {
    return {
      status: "preparing",
      kind: "tv",
      preparingLabel: `正在准备第 ${seasonNumber} 季第 ${episodeNumber} 集…`,
      title: epTitle,
      seasonNumber,
      episodeNumber,
      startSeconds,
    };
  }

  if ((payload.virtualEmbyEnabled || payload.desktopPlayback) && !payload.isDemo) {
    return {
      status: "unplayable_target",
      kind: "tv",
      unplayableLabel: `重抓第 ${seasonNumber} 季第 ${episodeNumber} 集`,
      title: epTitle,
      seasonNumber,
      episodeNumber,
    };
  }

  return null;
}

/**
 * Resolves the strictly consecutive next episode for auto-advance (never jumps over missing/unindexed gaps!).
 */
export function resolveNextConsecutivePlayableEpisode(
  view: TitleHubView,
  playbackTokens: Record<string, string>,
  progressByEpisode: Record<string, EpisodePlaybackInfo>,
  currentSeason: number,
  currentEpisode: number,
): {
  seasonNumber: number;
  episodeNumber: number;
  embyItemId: string;
  token: string;
  startSeconds: number;
  label: string;
  title: string;
} | null {
  const seasonNow = view.seasons.find(s => s.seasonNumber === currentSeason);
  if (!seasonNow?.episodes.some(ep => episodeInSeason(ep.episodeCode, currentSeason) === currentEpisode)) return null;
  const next = consecutiveEpisode({ seasonNumber: currentSeason, episodeNumber: currentEpisode }, view.seasons, Object.values(progressByEpisode));
  if (!next) return null;
  const season = view.seasons.find(s => s.seasonNumber === next.seasonNumber);
  const ep = season?.episodes.find(item => episodeInSeason(item.episodeCode, next.seasonNumber) === next.episodeNumber);
  if (!ep?.obtained || ep.allMissingOnDrive || !ep.embyItemId) return null;
  const nxt = { ...next, ep };
  const tok = playbackTokens[ep.embyItemId];
  if (!tok) return null;
  const nxtProg = progressByEpisode[`${nxt.seasonNumber}:${nxt.episodeNumber}`];
  const nxtStart = resumeSeconds(nxtProg);
  return {
    seasonNumber: nxt.seasonNumber,
    episodeNumber: nxt.episodeNumber,
    embyItemId: ep.embyItemId,
    token: tok,
    startSeconds: nxtStart,
    label: `第 ${nxt.seasonNumber} 季第 ${nxt.episodeNumber} 集`,
    title: `${view.title} S${nxt.seasonNumber}E${nxt.episodeNumber}`,
  };
}

/**
 * Resolves all strictly consecutive playable episodes after `(currentSeason, currentEpisode)`
 * for seamless Desktop `mpv` auto-advance (stops immediately at any missing or unindexed gap!).
 */
export function resolveConsecutivePlayableQueueAfter(
  view: TitleHubView,
  playbackTokens: Record<string, string>,
  progressByEpisode: Record<string, EpisodePlaybackInfo>,
  currentSeason: number,
  currentEpisode: number,
  maxItems = 50,
): Array<{
  seasonNumber: number;
  episodeNumber: number;
  embyItemId: string;
  token: string;
  startSeconds: number;
  knownDurationSeconds?: number;
  label: string;
  title: string;
}> {
  const out: Array<{
    seasonNumber: number;
    episodeNumber: number;
    embyItemId: string;
    token: string;
    startSeconds: number;
    knownDurationSeconds?: number;
    label: string;
    title: string;
  }> = [];
  let cursorSeason = currentSeason;
  let cursorEpisode = currentEpisode;

  while (out.length < maxItems) {
    const next = resolveNextConsecutivePlayableEpisode(
      view,
      playbackTokens,
      progressByEpisode,
      cursorSeason,
      cursorEpisode,
    );
    if (!next) break;
    const prog = progressByEpisode[`${next.seasonNumber}:${next.episodeNumber}`];
    const knownDurationSeconds =
      prog && prog.durationTicks > 0
        ? Math.round(prog.durationTicks / PLAYBACK_TICKS_PER_SECOND)
        : undefined;
    out.push({
      ...next,
      ...(knownDurationSeconds !== undefined ? { knownDurationSeconds } : {}),
    });
    cursorSeason = next.seasonNumber;
    cursorEpisode = next.episodeNumber;
  }
  return out;
}

export function resolveEpisodeRowState(input: {
  episode: TitleHubEpisode;
  season: Pick<TitleHubSeason, "latestAiredEpisode">;
  hasPlayToken: boolean;
  isIndexingPlayback: boolean;
  playbackEnabled: boolean;
  repairable: boolean;
  indexAttemptSettled?: boolean;
}): SheetEpisodeDisplayState {
  const {
    episode,
    season,
    hasPlayToken,
    isIndexingPlayback,
    playbackEnabled,
    repairable,
    indexAttemptSettled,
  } = input;
  const epNum = episodeNumFromCode(episode.episodeCode);
  if (episode.allMissingOnDrive) {
    return "missing_on_drive";
  }
  if (episode.obtained) {
    if (
      !hasPlayToken &&
      (isIndexingPlayback || (playbackEnabled && repairable && !indexAttemptSettled))
    ) {
      return "preparing";
    }
    const isAhead =
      episode.displayState === "provider_ahead" ||
      episode.sheetState === "provider_ahead" ||
      (season.latestAiredEpisode > 0 && epNum > season.latestAiredEpisode) ||
      episode.airStatus === "unaired";
    if (isAhead) {
      return "provider_ahead";
    }
    return "playable";
  }
  const isUnaired =
    episode.sheetState === "unaired" ||
    episode.airStatus === "unaired" ||
    episode.displayState === "unaired";
  return isUnaired ? "unaired" : "missing_aired";
}
