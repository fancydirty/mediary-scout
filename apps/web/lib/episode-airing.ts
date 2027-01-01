import type { SeasonBroadcastStatus, TrackedSeasonState } from "@media-track/workflow";
import { isEpisodeAired, isSeasonComplete } from "@media-track/workflow/episode-airing";
import { episodeInSeason } from "./episode-continuation";
import type { SheetEpisodeDisplayState, TitleHubSeason } from "./library-catalog";

/** A drive can lag the account-wide coverage. Share the same broadcast veto
 * across the wall, channel snapshots and detail view when unioning copies. */
export function trackedSeasonCoverage(states: readonly TrackedSeasonState[], codes: Iterable<string>, totalEpisodes: number,
  aired: number) {
  const seasonNumber = states[0]!.season.seasonNumber;
  const numbers = new Set<number>();
  let covered = 0;
  for (const code of codes) {
    const n = episodeInSeason(code, seasonNumber);
    if (n === null || numbers.has(n)) continue;
    numbers.add(n);
    if (n <= aired) covered++;
  }
  const ongoing = states.some(s => s.season.broadcastStatus === "ongoing");
  const broadcastStatus: SeasonBroadcastStatus | undefined = ongoing ? "ongoing"
    : states.find(s => s.season.broadcastStatus)?.season.broadcastStatus;
  const evidence = broadcastStatus ? { broadcastStatus } : {};
  const active = ongoing || (states.some(s => s.season.status === "active") &&
    !isSeasonComplete({ totalEpisodes, ...evidence }, covered));
  return { ...evidence, active, count: numbers.size, missing: Math.max(0, aired - covered) };
}

/** Partial inventories omit episodes. Only adjust the season count for
 * known dates that override the numbered fallback, once per episode. */
export function seasonBroadcastCounts(season: TitleHubSeason, today: string) {
  let aired = Math.min(season.latestAiredEpisode, season.totalEpisodes);
  let ownedAired = 0;
  let availableAired = 0;
  let obtainedCount = 0;
  const seen = new Set<number>();
  for (const ep of season.episodes) {
    const n = episodeInSeason(ep.episodeCode, season.seasonNumber);
    // This is the "of N" season statistic. Extra files have their own
    // playable rows but are not members of the numbered schedule.
    if (!n || n > season.totalEpisodes || seen.has(n)) continue;
    seen.add(n);
    if (ep.obtained && !ep.allMissingOnDrive) obtainedCount++;
    const counted = n <= season.latestAiredEpisode;
    const broadcast = isEpisodeAired(ep.airDate, today, counted);
    aired += Number(broadcast) - Number(counted);
    // A removed file has its own warning. Its acquisition history is retained.
    if (broadcast && ep.obtained) {
      ownedAired++;
      if (!ep.allMissingOnDrive) availableAired++;
    }
  }
  const { tracked, totalEpisodes } = season;
  const missing = aired - ownedAired;
  let status = season.status;
  if (tracked && (aired < totalEpisodes || season.broadcastStatus === "ongoing")) status = "active";
  if (tracked && isSeasonComplete(season, availableAired)) status = "completed";
  // Project actual broadcast coverage without letting an early file hide a gap.
  const coverage = { tracked, status, totalEpisodes, latestAiredEpisode: aired,
    obtainedCount: availableAired, missingAiredCount: missing };
  return { aired, missing, availableAired, obtainedCount, coverage };
}

export function episodeSheetState(
  episode: { obtained: boolean; allMissingOnDrive?: boolean },
  aired: boolean,
  hasPlayToken: boolean,
  preparing: boolean,
): SheetEpisodeDisplayState {
  if (episode.allMissingOnDrive) return "missing_on_drive";
  if (!episode.obtained) return aired ? "missing_aired" : "unaired";
  if (!hasPlayToken) return preparing ? "preparing" : "unavailable";
  return aired ? "playable" : "provider_ahead";
}
