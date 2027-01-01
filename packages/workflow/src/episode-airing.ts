import type { MetadataStatus, SeasonBroadcastStatus } from "./domain.js";

/** Count only distinct, in-range episodes that have aired and are owned.
 * Older providers without a broadcast signal retain their fixed-count contract. */
export function isSeasonComplete(
  season: { totalEpisodes: number; broadcastStatus?: SeasonBroadcastStatus },
  obtainedAired: number,
): boolean {
  return season.broadcastStatus !== "ongoing" && season.totalEpisodes > 0 && obtainedAired === season.totalEpisodes;
}

let shanghaiDay: Intl.DateTimeFormat | undefined;

export function todayInShanghai(now = new Date()): string {
  shanghaiDay ??= new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai", dateStyle: "short" });
  return shanghaiDay.format(now);
}

export function airDateParts(airDate: string | null | undefined) {
  const iso = airDate?.trim() ?? "";
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match) return null;
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== iso) return null;
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
}

/** The release day is inclusive. File availability and cached badges are
 * independent of the schedule, even for an episode already in the library. */
export function isEpisodeAired(airDate: string | null | undefined, today: string, fallback: boolean): boolean {
  return airDate && airDateParts(airDate) ? airDate.trim() <= today : fallback;
}

export function broadcastMetadataStatus(status: MetadataStatus, obtained: boolean, aired: boolean): MetadataStatus {
  if (obtained && !aired) return "provider_ahead";
  return status === "provider_ahead" ? "confirmed" : status;
}
