import type { TrackedSeasonState } from "@media-track/workflow";
import type { MobileFeedDigestPayload } from "@media-track/workflow/sync";
import { digestResolved, existingVersion, type DeviceInventory } from "./inventory";
import { parseDisplaySeasonNumber } from "../episode-ranges";
import { notificationTarget, patrolTarget, requiresAction } from "../notifications-seen";
import { feedTitleKey } from "./artwork";
import type { FeedTimelineDay } from "./feed-server-data";

/** Recompute after merging receipts from a host and a local standby. Keep
 * older attempts in their own day without another warning or retry button. */
export function markTimelineActions(days: FeedTimelineDay[]) {
  const active = new Set<string>();
  const newest = (a: { createdAt: string }, b: typeof a) => Date.parse(b.createdAt) - Date.parse(a.createdAt);
  for (const day of days) {
    const completed = new Map<string, number>();
    for (const row of day.landed) {
      if (!row.complete) continue;
      const target = notificationTarget(row);
      const ts = Date.parse(row.createdAt);
      if (!Number.isFinite(ts)) continue;
      completed.set(target, Math.max(completed.get(target) ?? 0, ts));
    }
    const daily = new Set<string>();
    day.attention = day.attention.sort(newest).filter(row => {
      if (row.kind !== "no_coverage" || row.trigger === "user") return true;
      const key = patrolTarget(row);
      if (daily.has(key) || (completed.get(notificationTarget(row)) ?? 0) > Date.parse(row.createdAt)) return false;
      daily.add(key);
      return true;
    });
    day.badgeCount = day.landed.length + day.attention.length + day.scheduled.length;
  }
  const rows = days.flatMap(day => [...day.attention, ...day.landed.filter(item => item.missingRanges.length || item.partial)]).sort(newest);
  for (const row of rows) {
    const key = notificationTarget(row);
    const kind = "kind" in row ? row.kind : "partial";
    row.needsAction = !("resolved" in row && row.resolved) && !active.has(key) && requiresAction(kind, row.trigger);
    if (row.needsAction) active.add(key);
  }
}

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
      const gap = alerts.find(a => a.kind === "partial" && a.id === row.id + ":partial" && a.titleKey === row.titleKey);
      const missing = gap && !digestResolved(gap, digest, inventory);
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
        ...(missing && { partial: true }),
        ...(gap?.trigger && { trigger: gap.trigger }),
        ...(gap?.intent && { intent: gap.intent }),
        ...(row.complete && { complete: true }),
        agentLines: missing ? [gap.summary] : [],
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
      const resolved = digestResolved(row, digest, inventory);
      day.attention.push({
        key,
        notificationId: key,
        workflowRunId: key,
        kind: row.kind,
        ...(row.trigger && { trigger: row.trigger }),
        ...(row.intent && { intent: row.intent }),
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
  }
  markTimelineActions(days);
}
