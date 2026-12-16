import type { CueMemoryChange, CuePreference } from "./cue-memory.js";
import { cueTitleKey, type CueTitle } from "./cue.js";

/** Saved as a single independent, encrypted workspace topic, never a copy of a chat turn. */
export type CueSubject = CueTitle & { seasonNumber?: number | undefined };
export type CueReminder = CueTitle & { seasonNumber: number; condition: "complete" | "hd" | "uhd" };
export interface CueNoticeFacts extends CueTitle {
  seasonNumber: number;
  total: number;
  aired: number;
  watched: boolean;
  copies: readonly { episode: number; quality: string | null }[];
}
export type CueNotice = CueReminder & { reason: string; id: string; revision: string };

export function reminderText(watch: CueReminder) {
  const target = `《${watch.title}》` + (watch.seasonNumber ? `第 ${watch.seasonNumber} 季` : "");
  if (watch.condition === "complete") return target + "收齐后提醒我";
  const quality = watch.condition === "uhd" ? "4K" : "1080P 或更清晰";
  return target + (watch.seasonNumber ? `收齐 ${quality} 的版本后提醒我` : `有 ${quality} 的版本入库后提醒我`);
}

export function reminderPath(watch: CueReminder) {
  const { mediaType, tmdbId, seasonNumber, condition } = watch;
  return `memories/watch-${mediaType}-${tmdbId}-${seasonNumber}-${condition}.md`;
}

/** Decode only the canonical format we wrote. An edit to ordinary prose cancels the action. */
export function readReminder(path: string, content: string): CueReminder | null {
  const match = /^memories\/watch-(tv|movie|anime)-([1-9]\d*)-(\d{1,2})-(complete|hd|uhd)\.md$/.exec(path);
  const title = /^# ([^\n]+)\n\n/.exec(content)?.[1];
  if (!match || !title) return null;
  const subject = { mediaType: match[1] as CueTitle["mediaType"], title, tmdbId: Number(match[2]), seasonNumber: Number(match[3]) };
  const watch = reminderFor(subject, match[4], undefined);
  return watch && path === reminderPath(watch) && content === "# " + title + "\n\n" + reminderText(watch) ? watch : null;
}

export function reminderFor(subject: CueSubject | undefined, condition: unknown, requestedSeason: unknown): CueReminder | null {
  if (!subject || !Number.isSafeInteger(subject.tmdbId) || subject.tmdbId <= 0 ||
    !["tv", "anime", "movie"].includes(subject.mediaType) ||
    (condition !== "complete" && condition !== "hd" && condition !== "uhd")) return null;
  const title = subject.title.trim();
  if (!title || title.length > 80 || /[\r\n\p{Cc}\p{Cf}]/u.test(title)) return null;
  const movie = subject.mediaType === "movie";
  const seasonNumber = movie ? 0 : requestedSeason ?? subject.seasonNumber;
  if (movie && (requestedSeason != null && requestedSeason !== 0 || condition === "complete")) return null;
  if (typeof seasonNumber !== "number" || !Number.isSafeInteger(seasonNumber) || seasonNumber < (movie ? 0 : 1) || seasonNumber > 99 ||
    (!movie && subject.seasonNumber != null && seasonNumber !== subject.seasonNumber)) return null;
  return { mediaType: subject.mediaType, tmdbId: subject.tmdbId, title, seasonNumber, condition };
}

export function cueNotice(pref: CuePreference, facts: CueNoticeFacts): CueNotice | null {
  const watch = pref.reminder;
  if (!watch || pref.locked || cueTitleKey(watch) !== cueTitleKey(facts) || facts.watched ||
    watch.seasonNumber !== facts.seasonNumber || !facts.title.trim()) return null;
  const movie = watch.mediaType === "movie";
  const count = movie ? 1 : facts.total;
  if (!Number.isSafeInteger(count) || count < 1 || count > 9999 ||
    !movie && (!Number.isSafeInteger(facts.aired) || facts.aired !== count)) return null;
  const covered = new Set<number>();
  for (const copy of facts.copies) {
    // A later real episode contradicts an outdated "finale" from another drive.
    if (!movie && copy.episode > count) return null;
    const quality = copy.quality?.trim().toUpperCase();
    const ultra = quality === "4K" || quality === "2160P";
    if (watch.condition === "complete" || ultra || (watch.condition === "hd" && quality === "1080P")) {
      covered.add(movie ? 1 : copy.episode);
    }
  }
  for (let n = 1; n <= count; n++) if (!covered.has(n)) return null;
  const format = watch.condition === "uhd" ? "4K" : "1080P 或更清晰";
  const reason = movie ? `你等的 ${format} 版本已入库` :
    `第 ${watch.seasonNumber} 季 ${count} 集已收齐` + (watch.condition === "complete" ? "" : ` · ${format}`);
  return { ...watch, title: facts.title, id: pref.id, revision: pref.revision, reason };
}

/** Local chat evidence. The revision belongs to the committed document, not to a subsequent read. */
export type CueChangeReceipt = {
  id: string; revision: string; version: string; text: string;
  op: "save" | "correct"; previous?: string; reminder?: boolean;
};

export function cueCommitReceipt(before: readonly CuePreference[], written: readonly CuePreference[],
  change: CueMemoryChange, version: string): CueChangeReceipt | null {
  if (change.op === "forget" || !version) return null;
  const prior = change.op === "correct" ? before.find(p => p.id === change.id && p.revision === change.revision) : undefined;
  if (change.op === "correct" && (!prior || prior.locked || prior.text === change.text.trim())) return null;
  const matches = written.filter(p => {
    if (p.text !== change.text.trim()) return false;
    if (change.op === "correct") return p.id === change.id;
    if (change.reminder) return p.id === reminderPath(change.reminder);
    return p.kind === change.kind && !before.some(old => old.text === p.text);
  });
  const next = matches[0];
  if (!next || matches.length !== 1 || next.locked) return null;
  return { id: next.id, revision: next.revision, version, text: next.text, op: change.op,
    ...(prior && { previous: prior.text }), ...(next.reminder && { reminder: true }) };
}

export function undoCueChange(receipt: CueChangeReceipt): CueMemoryChange {
  const { id, revision } = receipt;
  if (receipt.op === "correct") {
    if (!receipt.previous) throw new Error("没有可恢复的偏好。");
    return { op: "correct", id, revision, text: receipt.previous };
  }
  return { op: "forget", id, revision };
}


/** Labels describe the actual retrieval path, never a guess about the viewer. */
export const CUE_LIBRARY_LABEL = "片库现片 · 尚未观看";
export function cueDiscoveryLabel(kind: CueTitle["mediaType"]) {
  return "TMDB " + (kind === "movie" ? "电影" : kind === "tv" ? "剧集" : "动画") + "精选";
}
export function cueRelatedLabel(title: string) {
  const characters = [...title];
  return "关联自《" + (characters.length > 43 ? characters.slice(0, 42).join("") + "…" : title) + "》";
}
