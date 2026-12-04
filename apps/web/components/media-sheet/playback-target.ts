import type { KeyboardEvent } from "react";
import {
  PLAYBACK_TICKS_PER_SECOND,
  isMeaningfulResumePosition,
} from "@media-track/workflow/playback-thresholds";
import type { EpisodePlaybackInfo, MediaSheetResponse } from "../../app/api/media/[tmdbId]/route";
import type {
  EpisodeDriveBadge,
  SheetEpisodeDisplayState,
  TitleHubEpisode,
  TitleHubSeason,
  TitleHubView,
} from "../../lib/library-catalog";
import type { MediaSourceOption } from "../cinema-web-player";

export type PrimaryPlaybackTarget =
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

export function playableMediaSources(badges?: readonly EpisodeDriveBadge[]): MediaSourceOption[] {
  return (badges ?? []).flatMap(({ playable, mediaSourceId, storageId, label, brandLabel, quality, sizeBytes }) =>
    playable && mediaSourceId ? [{ mediaSourceId, storageId, label, brandLabel: brandLabel || label, quality, sizeBytes }] : [],
  );
}

export function pickPlaybackSource(
  sources: readonly MediaSourceOption[],
  preferredStorageId?: string,
  mediaSourceId?: string,
): MediaSourceOption | undefined {
  return sources.find((source) => source.mediaSourceId === mediaSourceId) ??
    sources.find((source) => source.storageId === preferredStorageId) ?? sources[0];
}

/**
 * Deterministic Primary Play Target Resolver (Grill 1 — NEVER skips unindexed obtained episodes!):
 *  1) Latest half-watched `obtained` episode (`isMeaningfulResumePosition && !played`), OR
 *  2) Next `obtained` episode immediately after the highest/latest `played: true` episode, OR
 *  3) Very first `obtained` episode in chronological `(seasonNumber, episodeNumber)` order (`S01E01`).
 */
export function resolvePrimaryPlaybackTarget(
  payload: MediaSheetResponse | null,
  options?: { isIndexingPlayback?: boolean; indexAttemptSettled?: boolean },
): PrimaryPlaybackTarget | null {
  if (!payload) return null;
  const { view } = payload;
  const canPrepare = Boolean(
    options?.isIndexingPlayback ||
      (payload.virtualEmbyEnabled && payload.playbackIndex.repairable && !options?.indexAttemptSettled),
  );

  if (view.kind === "movie") {
    if (!view.obtained || view.allMissingOnDrive) return null;
    const id = view.embyItemId;
    const token = id ? payload.playbackTokens[id] : undefined;
    const prog = payload.progressByEpisode["1:1"];
    const posSec = prog ? Math.floor(prog.positionTicks / PLAYBACK_TICKS_PER_SECOND) : 0;
    const durSec = prog ? prog.durationTicks / PLAYBACK_TICKS_PER_SECOND : 0;
    const canResume = Boolean(prog && !prog.played && isMeaningfulResumePosition(posSec, durSec));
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

  interface ChronologicalCandidate {
    seasonNumber: number;
    episodeNumber: number;
    ep: TitleHubEpisode;
    prog: EpisodePlaybackInfo | undefined;
    posSec: number;
    durSec: number;
    canResume: boolean;
    played: boolean;
  }

  const obtainedCandidates: ChronologicalCandidate[] = [];
  const sortedSeasons = [...view.seasons].sort((a, b) => a.seasonNumber - b.seasonNumber);
  for (const season of sortedSeasons) {
    const sortedEps = [...season.episodes].sort(
      (a, b) => episodeNumFromCode(a.episodeCode) - episodeNumFromCode(b.episodeCode),
    );
    for (const ep of sortedEps) {
      if (!ep.obtained || ep.allMissingOnDrive) continue;
      const episodeNumber = episodeNumFromCode(ep.episodeCode);
      const prog = payload.progressByEpisode[`${season.seasonNumber}:${episodeNumber}`];
      const posSec = prog ? Math.floor(prog.positionTicks / PLAYBACK_TICKS_PER_SECOND) : 0;
      const durSec = prog ? prog.durationTicks / PLAYBACK_TICKS_PER_SECOND : 0;
      const canResume = Boolean(prog && !prog.played && isMeaningfulResumePosition(posSec, durSec));
      obtainedCandidates.push({
        seasonNumber: season.seasonNumber,
        episodeNumber,
        ep,
        prog,
        posSec,
        durSec,
        canResume,
        played: Boolean(prog?.played),
      });
    }
  }

  if (obtainedCandidates.length === 0) return null;

  const isAfter = (
    cand: { seasonNumber: number; episodeNumber: number },
    anchor: { seasonNumber: number; episodeNumber: number },
  ): boolean =>
    cand.seasonNumber > anchor.seasonNumber ||
    (cand.seasonNumber === anchor.seasonNumber && cand.episodeNumber > anchor.episodeNumber);

  // 1) Latest half-watched obtained episode (`isMeaningfulResumePosition && !played`)
  const resumable = obtainedCandidates.filter((c) => c.canResume && !c.played);
  let chosen: ChronologicalCandidate | undefined;
  let tier: "resume" | "next" | "first" | "rewatch" = "first";

  if (resumable.length > 0) {
    resumable.sort((a, b) => {
      const timeA = a.prog?.lastPlayedAt ?? "";
      const timeB = b.prog?.lastPlayedAt ?? "";
      if (timeA !== timeB) return timeB.localeCompare(timeA);
      if (a.seasonNumber !== b.seasonNumber) return b.seasonNumber - a.seasonNumber;
      return b.episodeNumber - a.episodeNumber;
    });
    chosen = resumable[0];
    tier = "resume";
  }

  // 2) Next obtained episode immediately after the highest/latest `played: true` episode
  if (!chosen) {
    const playedEntries = Object.values(payload.progressByEpisode).filter((p) => p.played);
    if (playedEntries.length > 0) {
      const byRecent = [...playedEntries].sort((a, b) => {
        const timeA = a.lastPlayedAt ?? "";
        const timeB = b.lastPlayedAt ?? "";
        if (timeA !== timeB) return timeB.localeCompare(timeA);
        if (a.seasonNumber !== b.seasonNumber) return b.seasonNumber - a.seasonNumber;
        return b.episodeNumber - a.episodeNumber;
      });
      const mostRecentPlayed = byRecent[0]!;
      const nextAfterRecent = obtainedCandidates.find((c) => isAfter(c, mostRecentPlayed));
      if (nextAfterRecent && !nextAfterRecent.played) {
        chosen = nextAfterRecent;
        tier = "next";
      } else {
        const byHighest = [...playedEntries].sort((a, b) =>
          a.seasonNumber !== b.seasonNumber ? b.seasonNumber - a.seasonNumber : b.episodeNumber - a.episodeNumber,
        );
        const highestPlayed = byHighest[0]!;
        const nextAfterHighest = obtainedCandidates.find((c) => isAfter(c, highestPlayed));
        if (nextAfterHighest) {
          chosen = nextAfterHighest;
          tier = "next";
        }
      }
    }
  }

  // 3) Very first obtained episode in chronological `(seasonNumber, episodeNumber)` order (`S01E01`)
  if (!chosen) {
    chosen = obtainedCandidates[0]!;
    tier = chosen.played ? "rewatch" : "first";
  }

  const { seasonNumber, episodeNumber, ep, posSec } = chosen;
  const id = ep.embyItemId;
  const token = id ? payload.playbackTokens[id] : undefined;
  const epTitle = `${view.title} S${seasonNumber}E${episodeNumber}`;
  const startSeconds = tier === "resume" ? posSec : 0;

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

  if (payload.virtualEmbyEnabled && !payload.isDemo) {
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
  const flatAll: Array<{ seasonNumber: number; episodeNumber: number; ep: TitleHubEpisode }> = [];
  const sortedSeasons = [...view.seasons].sort((a, b) => a.seasonNumber - b.seasonNumber);
  for (const s of sortedSeasons) {
    const sortedEps = [...s.episodes].sort(
      (a, b) => episodeNumFromCode(a.episodeCode) - episodeNumFromCode(b.episodeCode),
    );
    for (const ep of sortedEps) {
      flatAll.push({
        seasonNumber: s.seasonNumber,
        episodeNumber: episodeNumFromCode(ep.episodeCode),
        ep,
      });
    }
  }
  const curIdx = flatAll.findIndex(
    (x) => x.seasonNumber === currentSeason && x.episodeNumber === currentEpisode,
  );
  const nxt = curIdx >= 0 ? flatAll[curIdx + 1] : undefined;
  if (!nxt || !nxt.ep.obtained || nxt.ep.allMissingOnDrive || !nxt.ep.embyItemId) {
    return null;
  }
  const tok = playbackTokens[nxt.ep.embyItemId];
  if (!tok) return null;
  const nxtProg = progressByEpisode[`${nxt.seasonNumber}:${nxt.episodeNumber}`];
  const nxtPos = nxtProg ? Math.floor(nxtProg.positionTicks / PLAYBACK_TICKS_PER_SECOND) : 0;
  const nxtDur = nxtProg ? nxtProg.durationTicks / PLAYBACK_TICKS_PER_SECOND : 0;
  const nxtStart = nxtProg && !nxtProg.played && isMeaningfulResumePosition(nxtPos, nxtDur) ? nxtPos : 0;
  return {
    seasonNumber: nxt.seasonNumber,
    episodeNumber: nxt.episodeNumber,
    embyItemId: nxt.ep.embyItemId,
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
  virtualEmbyEnabled: boolean;
  repairable: boolean;
  indexAttemptSettled?: boolean;
}): SheetEpisodeDisplayState {
  const {
    episode,
    season,
    hasPlayToken,
    isIndexingPlayback,
    virtualEmbyEnabled,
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
      (isIndexingPlayback || (virtualEmbyEnabled && repairable && !indexAttemptSettled))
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
