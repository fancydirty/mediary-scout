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

const chinaTime = (ms: number) => new Date(ms + 8 * 3_600_000).toISOString();
export function notificationGroups(rows: readonly ActivityCompletedItem[], now: number, seenThrough: number, clearedThrough: number) {
  const today = chinaTime(now).slice(0, 10);
  const yesterday = chinaTime(now - 86_400_000).slice(0, 10);
  const pending: ActivityCompletedItem[] = [];
  const groups = new Map<string, ActivityCompletedItem[]>();
  const unreadIds = new Set<string>();
  let latest = 0;
  const valid = rows.filter(item => Number.isFinite(Date.parse(item.createdAt)));
  for (const item of valid.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))) {
    const at = Date.parse(item.createdAt);
    latest = Math.max(latest, at);
    if (!item.resolved && at > seenThrough) unreadIds.add(item.workflowRunId);
    if (!item.resolved && (item.needsAction ?? ["no_coverage", "failed", "partial"].includes(item.status))) {
      pending.push(item);
    } else if (at > clearedThrough) {
      const day = chinaTime(at).slice(0, 10);
      const list = groups.get(day) ?? [];
      list.push(item);
      groups.set(day, list);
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
