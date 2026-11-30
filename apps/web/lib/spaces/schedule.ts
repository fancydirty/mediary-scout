import type { TrackedSeasonState } from "@media-track/workflow";

export type SpaceQualityWatchMode = "any" | "high" | "medium";

export interface SpaceScheduleSettings {
  qualityPreference: SpaceQualityWatchMode;
  dailySweepTimes: string[];
  /** True when the account has a non-empty custom `selection_preference` (which overrides `quality_preference` in orchestrator). */
  hasCustomSelectionPreference?: boolean;
  /** Preview snippet of the active custom selection preference. */
  customSelectionPreview?: string | null;
  /** Persisted `tv:<tmdbId>` keys whose daily auto-chase patrol is paused without removing them from the library. */
  pausedChaseKeys?: string[];
}

export function formatQualityWatchBadge(pref: SpaceQualityWatchMode): string {
  if (pref === "high") return "4K 高清守候";
  if (pref === "medium") return "1080p 守候";
  return "不限画质（覆盖优先）";
}

export interface SpaceScheduleEvent {
  tmdbId: number;
  mediaType: "movie" | "tv" | "anime";
  title: string;
  badge: string;
  obtained: boolean;
}

export interface SpaceScheduleDay {
  /** YYYY-MM-DD in Asia/Shanghai timezone (computed server-side for zero hydration drift). */
  dateIso: string;
  dayNumber: number;
  weekdayLabel: string;
  isToday: boolean;
  events: SpaceScheduleEvent[];
}

const WEEKDAYS_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

function shanghaiDateIso(baseMs: number, offsetDays: number): {
  dateIso: string;
  dayNumber: number;
  weekdayLabel: string;
} {
  // Shift to UTC+8 (Asia/Shanghai has no DST)
  const shifted = new Date(baseMs + 8 * 3600 * 1000 + offsetDays * 86_400_000);
  const y = shifted.getUTCFullYear();
  const m = shifted.getUTCMonth() + 1;
  const d = shifted.getUTCDate();
  const dow = shifted.getUTCDay();
  return {
    dateIso: `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`,
    dayNumber: d,
    weekdayLabel: WEEKDAYS_ZH[dow] ?? "周",
  };
}

/**
 * Pure server-side 7-day airing & release calendar builder (today − 2d .. today + 4d in Asia/Shanghai).
 * Reads REAL `EpisodeState.airDate` and `MediaTitle.releaseDate` from `trackedStates` — NEVER fabricates dates!
 */
export function buildRealScheduleDays(
  trackedStates: readonly TrackedSeasonState[],
  nowMs: number = Date.now(),
): SpaceScheduleDay[] {
  const days: SpaceScheduleDay[] = [];
  const byDate = new Map<string, SpaceScheduleDay>();

  for (let offset = -2; offset <= 4; offset += 1) {
    const info = shanghaiDateIso(nowMs, offset);
    const day: SpaceScheduleDay = {
      dateIso: info.dateIso,
      dayNumber: info.dayNumber,
      weekdayLabel: offset === 0 ? "今天" : info.weekdayLabel,
      isToday: offset === 0,
      events: [],
    };
    days.push(day);
    byDate.set(info.dateIso, day);
  }

  const seenEventKeys = new Set<string>();

  for (const state of trackedStates) {
    const { title, season, episodes } = state;

    if (title.type === "movie" && title.releaseDate) {
      const dateStr = title.releaseDate.slice(0, 10);
      const bucket = byDate.get(dateStr);
      const dedup = `movie:${title.tmdbId}:${dateStr}`;
      if (bucket && !seenEventKeys.has(dedup)) {
        seenEventKeys.add(dedup);
        const obtained = episodes.some((e) => e.obtained);
        bucket.events.push({
          tmdbId: title.tmdbId,
          mediaType: "movie",
          title: title.title,
          badge: obtained ? "已入库" : "上映日",
          obtained,
        });
      }
      continue;
    }

    for (const ep of episodes) {
      if (!ep.airDate) continue;
      const dateStr = ep.airDate.slice(0, 10);
      const bucket = byDate.get(dateStr);
      if (!bucket) continue;
      const dedup = `${title.type}:${title.tmdbId}:S${season.seasonNumber}:${ep.episodeCode}:${dateStr}`;
      if (seenEventKeys.has(dedup)) continue;
      seenEventKeys.add(dedup);
      const rawCode = ep.episodeCode.trim();
      const sxeMatch = rawCode.match(/^S0*(\d+)E0*(\d+)$/i);
      const eOnlyMatch = rawCode.match(/^E0*(\d+)$/i);
      const badge = sxeMatch
        ? `S${Number(sxeMatch[1])}E${String(Number(sxeMatch[2])).padStart(2, "0")}`
        : eOnlyMatch
          ? `S${season.seasonNumber}E${String(Number(eOnlyMatch[1])).padStart(2, "0")}`
          : `S${season.seasonNumber} ${rawCode}`;
      bucket.events.push({
        tmdbId: title.tmdbId,
        mediaType: title.type,
        title: title.title,
        badge,
        obtained: ep.obtained,
      });
    }
  }

  return days;
}
