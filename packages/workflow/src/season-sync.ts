import { broadcastMetadataStatus, isEpisodeAired } from "./episode-airing.js";
import { createEpisodeStates, episodeCode, episodePartsFromCode } from "./domain.js";
import type { EpisodeState, SeasonBroadcastStatus, TrackedSeason } from "./domain.js";

export function normalizeRealEpisodeTitle(
  rawTitle: string | null | undefined,
  episodeNumber: number,
  episodeCode = "",
): string | null {
  if (!rawTitle) return null;
  const trimmed = rawTitle.trim();
  if (!trimmed) return null;
  if (trimmed.toUpperCase() === episodeCode.trim().toUpperCase()) return null;
  if (/^S\d{1,3}E\d{1,4}$/i.test(trimmed)) return null;
  if (/^E\d{1,4}$/i.test(trimmed)) return null;
  if (/^(?:episode|ep\.?)\s*#?\s*0*\d+$/i.test(trimmed)) return null;
  if (/^第\s*(?:[0-9]+|[零〇一二三四五六七八九十百千两]+)\s*[集话話回幕期]$/u.test(trimmed)) return null;
  if (/^0*\d+$/.test(trimmed) && Number(trimmed) === episodeNumber) return null;
  return trimmed;
}

/** Dated episodes can advance a lagging summary or correct a postponed
 * finale. Undated episodes still use the season-local summary. */
export function airedThrough(cursor: number, dates: ReadonlyMap<number, string>, today: string): number {
  let latest = cursor;
  while (latest > 0 && !isEpisodeAired(dates.get(latest), today, true)) latest--;
  for (const [n, date] of dates) {
    if (n > latest && isEpisodeAired(date, today, false)) latest = n;
  }
  return latest;
}

/** A growing schedule reopens tracking before acquisition, even if that run
 * fails. Only the bridge can close it after verifying account-wide coverage. */
function withBroadcastStatus(season: TrackedSeason, broadcastStatus?: SeasonBroadcastStatus): TrackedSeason {
  if (!broadcastStatus) return season;
  return { ...season, broadcastStatus, status: broadcastStatus === "ongoing" ? "active" : season.status };
}

/** Share the broadcast schedule across existing drives, never file bindings. */
export function siblingSchedule(prior: TrackedSeason, local: EpisodeState[],
  source: { season: TrackedSeason; episodes: EpisodeState[] }) {
  const { totalEpisodes, latestAiredEpisode, latestAiredSource, summaryAiredEpisode } = source.season;
  const season = withBroadcastStatus({
    ...prior, totalEpisodes: Math.max(prior.totalEpisodes, totalEpisodes), latestAiredEpisode, latestAiredSource,
  }, source.season.broadcastStatus);
  if (totalEpisodes > prior.totalEpisodes) season.status = "active";
  if (summaryAiredEpisode === undefined) delete season.summaryAiredEpisode;
  else season.summaryAiredEpisode = summaryAiredEpisode;
  const byCode = new Map(local.map(ep => [ep.episodeCode, ep]));
  for (const ep of source.episodes) {
    const { episodeNumber } = episodePartsFromCode(ep.episodeCode);
    if (episodeNumber > totalEpisodes) continue; // A provider-ahead file is not a new scheduled row.
    const old = byCode.get(ep.episodeCode);
    const obtained = old?.obtained ?? false;
    const realTitle = normalizeRealEpisodeTitle(ep.title, episodeNumber, ep.episodeCode)
      ?? (old ? normalizeRealEpisodeTitle(old.title, episodeNumber, old.episodeCode) : null)
      ?? ep.title;
    byCode.set(ep.episodeCode, {
      ...ep, trackedSeasonId: prior.id, obtained, verifiedFileIds: old?.verifiedFileIds ?? [],
      title: realTitle,
      metadataStatus: broadcastMetadataStatus(old?.metadataStatus ?? "confirmed", obtained, ep.airStatus === "aired"),
    });
  }
  return {
    season,
    episodes: [...byCode.values()].sort(
      (a, b) => episodePartsFromCode(a.episodeCode).episodeNumber - episodePartsFromCode(b.episodeCode).episodeNumber,
    ),
  };
}

/**
 * Re-sync a tracked season against fresh TMDB metadata — the GUI equivalent of
 * the original skill's Type 3 `db.sync_all(tmdb)`. Without this, a season's
 * `latestAiredEpisode` is frozen at tracking time and the sweep can never
 * discover episodes that aired AFTER tracking began.
 *
 * Rules:
 * - `totalEpisodes` only ever advances (max). `latestAiredEpisode` follows fresh
 *   TMDB metadata in both directions so a bad read (including the old future-date
 *   bug) can heal; the floor keeps obtained episodes aired and is capped by the
 *   stored count, so it never raises the count and provider-ahead episodes remain
 *   reported as ahead.
 * - Newly-aired episodes surface as aired-but-not-obtained (real gaps the
 *   sweep will then acquire); a higher total grows the episode list.
 * - Already-obtained episodes keep their obtained flag and verified files.
 * - Broadcast evidence can reopen a season even with unchanged counts.
 *   Without it the existing acquisition state is preserved.
 */
export function syncSeasonAgainstMetadata(input: {
  season: TrackedSeason;
  episodes: EpisodeState[];
  latestAiredEpisode: number;
  totalEpisodes: number;
  broadcastStatus?: SeasonBroadcastStatus;
}): { season: TrackedSeason; episodes: EpisodeState[]; changed: boolean } {
  const newTotal = Math.max(input.season.totalEpisodes, input.totalEpisodes);
  const highestObtained = Math.max(
    0,
    ...input.episodes
      .filter((episode) => episode.obtained)
      .map((episode) => episodePartsFromCode(episode.episodeCode).episodeNumber),
  );
  const newLatest = Math.min(
    newTotal,
    Math.max(input.latestAiredEpisode, Math.min(input.season.latestAiredEpisode, highestObtained)),
  );
  const refreshed = withBroadcastStatus(input.season, input.broadcastStatus);
  const changed = newTotal !== input.season.totalEpisodes || newLatest !== input.season.latestAiredEpisode ||
    refreshed.status !== input.season.status || refreshed.broadcastStatus !== input.season.broadcastStatus;
  // A partial import can have the correct total but lack an in-range row.
  const codes = new Set(input.episodes.map(ep => ep.episodeCode));
  const missingRows = !changed && Array.from({ length: newTotal }, (_, i) =>
    episodeCode(input.season.seasonNumber, i + 1)).some(code => !codes.has(code));
  if (!changed && !missingRows) {
    return { season: input.season, episodes: input.episodes, changed: false };
  }

  const season: TrackedSeason = { ...refreshed, totalEpisodes: newTotal, latestAiredEpisode: newLatest };
  const baseline = createEpisodeStates({
    trackedSeasonId: input.season.id,
    seasonNumber: input.season.seasonNumber,
    totalEpisodes: newTotal,
    latestAiredEpisode: newLatest,
  });
  const oldByCode = new Map(input.episodes.map((episode) => [episode.episodeCode, episode]));
  const merged: EpisodeState[] = baseline.map((base) => {
    const old = oldByCode.get(base.episodeCode);
    if (old === undefined) {
      return base;
    }
    return {
      ...base,
      airDate: old.airDate,
      ...(old.airDateCheckedAt && { airDateCheckedAt: old.airDateCheckedAt }),
      title: old.title,
      ...(old.obtained && { obtained: true, verifiedFileIds: old.verifiedFileIds, metadataStatus: old.metadataStatus }),
    };
  });

  // Preserve obtained provider-ahead episodes that sit beyond the (new) total.
  const mergedCodes = new Set(merged.map((episode) => episode.episodeCode));
  for (const old of input.episodes) {
    if (!mergedCodes.has(old.episodeCode) && old.obtained) {
      merged.push(old);
    }
  }

  return { season, episodes: merged, changed: true };
}
