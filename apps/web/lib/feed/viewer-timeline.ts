import type { TrackedSeasonState } from "@media-track/workflow";
import type { MobileFeedDigestPayload } from "@media-track/workflow/sync";
import { existingVersion, type DeviceInventory } from "./inventory";
import { parseDisplaySeasonNumber } from "../episode-ranges";
import { feedTitleKey } from "./artwork";
import type { FeedTimelineDay } from "./feed-server-data";

// The host owns acquisition receipts. Playback remains a local decision: a
// receipt can precede the copy projection or refer to a non-shared drive.
export function mergeViewerTimeline(
  days: FeedTimelineDay[],
  digest: MobileFeedDigestPayload,
  states: readonly TrackedSeasonState[],
  dateOf: (at: string) => string | null,
  inventory?: DeviceInventory,
) {
  function playable(key: string, season?: number | null, episode?: number) {
    if (inventory) return inventory.has(key, season, episode);
    return states.some((state) => {
      if (feedTitleKey(state.title.type, state.title.tmdbId) !== key) return false;
      if (state.title.type === "movie") return state.episodes.some((e) => e.obtained);
      if (!episode || !season || state.season.seasonNumber !== season) return false;
      return state.episodes.some((e) => {
        const parsed = /^(?:S(\d+))?E(\d+)$/i.exec(e.episodeCode);
        return e.obtained && parsed && (!parsed[1] || Number(parsed[1]) === season) && Number(parsed[2]) === episode;
      });
    });
  }
  for (const day of days) {
    const date = day.dateIso;
    const arrivals = day.isFuture
      ? []
      : digest.landed.filter((row) => row.dateIso === date && dateOf(row.createdAt) === date);
    const alerts = day.isFuture
      ? []
      : digest.attention.filter((row) => row.kind !== "drive_frozen" && dateOf(row.createdAt) === date);
    const schedule = digest.scheduled.filter((row) => row.dateIso === date && (day.offset >= 0 || row.outcome));
    const reported = [...arrivals, ...alerts, ...schedule];
    if (!reported.length) continue;
    const matches = (item: {
      tmdbId: number | null;
      mediaType: string;
      seasonLabel?: string | null;
      seasonNumber?: number;
    }) =>
      item.tmdbId &&
      reported.some(
        (row) =>
          row.titleKey === feedTitleKey(item.mediaType, item.tmdbId!) &&
          (item.mediaType === "movie" ||
            (row.seasonNumber ?? null) === (item.seasonNumber ?? parseDisplaySeasonNumber(item.seasonLabel))),
      );
    // Locally authored receipts on a standby can be newer than the host digest.
    const ids = new Set([...day.landed, ...day.attention].map((row) => row.notificationId));
    day.scheduled = day.scheduled.filter((row) => !matches(row));
    day.routineChecked = day.routineChecked.filter((row) => !matches(row));
    for (const row of arrivals) {
      if (ids.has(row.id)) continue;
      day.landed.push({
        key: `host:${date}:landed:${day.landed.length}`,
        tmdbId: row.tmdbId,
        mediaType: row.mediaType,
        title: row.title,
        year: null,
        seasonLabel: row.seasonNumber ? `第 ${row.seasonNumber} 季` : null,
        posterPath: row.posterPath,
        summary: row.summary,
        addedEpisodeBadge: row.addedBadge,
        addedRanges: [],
        missingRanges: [],
        agentLines: [],
        driveLabels: row.driveLabels,
        sizeLabel: row.sizeLabel,
        createdAt: row.createdAt,
        playable: playable(row.titleKey, row.seasonNumber, row.episodeNumber),
        ...(row.seasonNumber ? { seasonNumber: row.seasonNumber } : {}),
        ...(row.episodeNumber ? { episodeNumber: row.episodeNumber } : {}),
        ...(row.followUp ? { followUp: row.followUp } : {}),
      });
    }
    for (const row of alerts) {
      if (row.kind === "drive_frozen" || ids.has(row.id) || arrivals.some((a) => a.id + ":partial" === row.id)) continue;
      const key = `host:${date}:attention:${day.attention.length}`;
      const resolved = inventory ? inventory.resolves(row) : row.resolved;
      day.attention.push({
        key,
        notificationId: key,
        workflowRunId: key,
        kind: row.kind,
        tmdbId: row.tmdbId,
        mediaType: row.mediaType ?? "tv",
        title: row.title,
        seasonLabel: row.seasonNumber ? `第 ${row.seasonNumber} 季` : null,
        posterPath: row.posterPath,
        summary: resolved && !row.intent && !row.resolved ? existingVersion : !resolved && row.resolvedByInventory ? "获取未完成，暂无可播版本" : row.summary,
        missingBadge: null,
        missingRanges: [],
        agentLines: [],
        createdAt: row.createdAt,
        ...(resolved ? { resolved: true } : {}),
      });
    }
    for (const row of schedule) {
      day.scheduled.push({
        key: `host:${date}:scheduled:${day.scheduled.length}`,
        tmdbId: row.tmdbId,
        mediaType: row.mediaType,
        title: row.title,
        label: row.label,
        posterPath: row.posterPath,
        obtained: row.obtained,
        playable: !day.isFuture && row.obtained && playable(row.titleKey, row.seasonNumber, row.episodeNumber),
        ...(row.seasonNumber ? { seasonNumber: row.seasonNumber } : {}),
        ...(row.episodeNumber ? { episodeNumber: row.episodeNumber } : {}),
      });
    }
    day.badgeCount = day.landed.length + day.scheduled.length + day.attention.length;
  }
}
