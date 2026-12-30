/** Per-browser "last seen notifications" watermark (the 按浏览器消费 model). A
 *  single timestamp drives both the 通知 nav unread badge and the per-card NEW
 *  marks; opening the 通知 page advances it, clearing both. */
export const LAST_SEEN_KEY = "mt_notifications_last_seen";

export function getLastSeen(): string {
  try {
    return localStorage.getItem(LAST_SEEN_KEY) ?? "";
  } catch {
    return "";
  }
}

export function setLastSeen(value: string): void {
  try {
    localStorage.setItem(LAST_SEEN_KEY, value);
  } catch {
    // storage unavailable (private mode) — degrade silently
  }
}

import type { ActivityCompletedItem } from "./activity-view";
import { parseDisplaySeasonNumber } from "./episode-ranges";

type NoticeTarget = {
  frozenDriveId?: string;
  tmdbId?: number | null;
  mediaType?: string;
  seasonLabel: string | null;
  intent?: "explicit" | "replace";
  workflowRunId?: string | undefined;
  driveLabels?: readonly string[];
  summary?: string;
};

const normalizeMediaType = (type: string) => type === "movie" ? "movie" : "tv";
const normalizedSeason = (label: string | null) => parseDisplaySeasonNumber(label) ?? label;

export function notificationTarget(row: NoticeTarget) {
  if (row.frozenDriveId) return "drive:" + row.frozenDriveId;
  if (!row.tmdbId || !row.mediaType) return "run:" + row.workflowRunId;
  const scopeDetail = row.intent
    ? [row.driveLabels?.length ? [...row.driveLabels].sort() : null, row.intent === "replace" ? row.summary?.trim() || null : null]
    : null;
  return JSON.stringify([
    normalizeMediaType(row.mediaType),
    row.tmdbId,
    normalizedSeason(row.seasonLabel),
    row.intent,
    ...(scopeDetail?.some(Boolean) ? scopeDetail : []),
  ]);
}

export function patrolTarget(row: NoticeTarget) {
  return row.tmdbId && row.mediaType
    ? JSON.stringify([normalizeMediaType(row.mediaType), row.tmdbId, normalizedSeason(row.seasonLabel)])
    : notificationTarget(row);
}

/** A replicated patrol also has remote=true. Only the trigger or an actual
 * order proves a human asked for a result. Unknown legacy gaps stay quiet. */
export function requiresAction(status: string, trigger?: "user" | "scheduled") {
  return status === "failed" || status === "transfer_failed" || status === "drive_frozen" ||
    (trigger === "user" && (status === "no_coverage" || status === "partial"));
}

const chinaTime = (ms: number) => new Date(ms + 8 * 3_600_000).toISOString();
export function notificationGroups(rows: readonly ActivityCompletedItem[], now: number, seenThrough: number, clearedThrough: number) {
  const today = chinaTime(now).slice(0, 10);
  const yesterday = chinaTime(now - 86_400_000).slice(0, 10);
  const pending: ActivityCompletedItem[] = [];
  const groups = new Map<string, ActivityCompletedItem[]>();
  const unreadIds = new Set<string>();
  const active = new Set<string>();
  const daily = new Set<string>();
  let latest = 0;
  const valid = rows.filter(item => Number.isFinite(Date.parse(item.createdAt)));
  for (const item of valid.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))) {
    const at = Date.parse(item.createdAt);
    latest = Math.max(latest, at);
    const target = notificationTarget(item);
    const day = chinaTime(at).slice(0, 10);
    if (item.status === "complete") daily.add(day + target);
    const action = !item.resolved && requiresAction(item.status, item.trigger) && !active.has(target);
    if (action) {
      active.add(target);
      pending.push(item);
    } else if (at > clearedThrough) {
      if (item.status === "no_coverage" && item.trigger !== "user") {
        const key = day + patrolTarget(item);
        if (daily.has(day + target) || daily.has(key)) continue;
        daily.add(key);
      }
      const list = groups.get(day) ?? [];
      list.push(item);
      groups.set(day, list);
    }
    if (at > seenThrough && !item.resolved && (action || ["complete", "acquired", "airing", "replaced", "processed"].includes(item.status))) {
      unreadIds.add(item.workflowRunId);
    }
  }
  return { pending, unreadIds, unread: unreadIds.size, latest, history: [...groups].map(([day, items]) => ({
    day, items, label: day === today ? "今天" : day === yesterday ? "昨天" :
      (day.slice(0, 4) === today.slice(0, 4) ? "" : day.slice(0, 4) + "年") +
      Number(day.slice(5, 7)) + "月" + Number(day.slice(8)) + "日",
  })) };
}

export const notificationTime = (iso: string) => chinaTime(Date.parse(iso)).slice(11, 16);

export function readNotificationCursor(key: string) {
  const empty = { seen: 0, cleared: 0 };
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? "null");
    if (Number.isSafeInteger(value?.seen) && value.seen >= 0 && Number.isSafeInteger(value?.cleared) &&
        value.cleared >= 0 && value.cleared <= value.seen) return { seen: Number(value.seen), cleared: Number(value.cleared) };
  } catch { /* Browsers may disable storage. The open page still keeps a cursor. */ }
  return empty;
}
