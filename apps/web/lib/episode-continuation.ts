import {
  PLAYBACK_TICKS_PER_SECOND,
  hasReachedWatchedThreshold,
  isMeaningfulResumePosition,
} from "@media-track/workflow/playback-thresholds";

interface Coordinate { seasonNumber: number; episodeNumber: number }
interface Watch extends Coordinate {
  played: boolean;
  positionTicks: number;
  durationTicks: number;
  lastPlayedAt?: string | null;
}
export interface SeasonEvidence {
  seasonNumber: number;
  totalEpisodes: number;
  latestAiredEpisode: number;
  episodes: readonly { episodeCode: string }[];
}

export function recentFirst(a: Watch, b: Watch) {
  const time = (row: Watch) => Date.parse(row.lastPlayedAt ?? "") || 0;
  return time(b) - time(a) || b.seasonNumber - a.seasonNumber || b.episodeNumber - a.episodeNumber;
}

export function finished(row: Watch) {
  return row.played || hasReachedWatchedThreshold(
    row.positionTicks / PLAYBACK_TICKS_PER_SECOND, row.durationTicks / PLAYBACK_TICKS_PER_SECOND,
  );
}

export function resumeSeconds(row: Watch | undefined) {
  if (!row || row.played) return 0;
  const at = row.positionTicks / PLAYBACK_TICKS_PER_SECOND;
  return isMeaningfulResumePosition(at, row.durationTicks / PLAYBACK_TICKS_PER_SECOND) ? Math.floor(at) : 0;
}

export function episodeInSeason(code: string, season: number): number | null {
  const match = /^(?:S(\d+))?E(\d+)$/i.exec(code);
  if (!match || (match[1] && Number(match[1]) !== season)) return null;
  const n = Number(match[2]);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

// The last file on a drive isn't necessarily the finale. Later episodes on
// another drive or in viewing history overrule an obsolete season count.
export function consecutiveEpisode(
  { seasonNumber, episodeNumber }: Coordinate,
  seasons: readonly SeasonEvidence[],
  history: readonly Watch[],
): Coordinate | null {
  if (seasonNumber < 1 || episodeNumber < 1) return null;
  const same = seasons.filter(s => s.seasonNumber === seasonNumber);
  const finale = same.some(s => s.totalEpisodes === episodeNumber) &&
    !same.some(s => s.totalEpisodes > episodeNumber || s.latestAiredEpisode > episodeNumber ||
      s.episodes.some(ep => (episodeInSeason(ep.episodeCode, seasonNumber) ?? 0) > episodeNumber)) &&
    !history.some(row => row.seasonNumber === seasonNumber && row.episodeNumber > episodeNumber);
  return finale ? { seasonNumber: seasonNumber + 1, episodeNumber: 1 } : { seasonNumber, episodeNumber: episodeNumber + 1 };
}

// Rank before looking at files. A missing item is an explicit choice, never
// permission to resume a different episode or to skip to a later one.
export function continuation(history: readonly Watch[], seasons: readonly SeasonEvidence[]) {
  const latest = history.filter(row => row.played || row.positionTicks > 0 || row.lastPlayedAt).sort(recentFirst)[0];
  // A client can publish an opening timestamp (or a few seconds of probing)
  // before it has a real resume point. Keep a later reset from exposing older history.
  if (!latest || !history.some(row => finished(row) || resumeSeconds(row) > 0)) return null;
  const next = finished(latest) ? consecutiveEpisode(latest, seasons, history) : null;
  const target = next ?? latest;
  const saved = next ? history.find(p => p.seasonNumber === target.seasonNumber && p.episodeNumber === target.episodeNumber) : latest;
  const startSeconds = resumeSeconds(saved);
  const mode = next ? saved && finished(saved) ? "choose" : "next" : startSeconds ? "resume" : "choose";
  return { latest, seasonNumber: target.seasonNumber, episodeNumber: target.episodeNumber, startSeconds, mode } as const;
}
