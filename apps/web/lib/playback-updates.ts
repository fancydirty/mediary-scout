import type { PlaybackReceipt } from "@media-track/workflow";
import { hasPlaybackResume, PLAYBACK_MIN_TRACKED_DURATION_SECONDS } from "@media-track/workflow/playback-thresholds";
import type { MediaSheetResponse } from "../app/api/media/[tmdbId]/route";
import type { CinemaContinueItem, CinemaPosterEntry } from "./cinema-library";
import type { DesktopMpvEvent } from "./desktop-player";
import { isCinemaEntryPlayable } from "./library-wall";

type Clock = Pick<PlaybackReceipt, "tmdbId" | "mediaType" | "seasonNumber" | "episodeNumber" | "clientSessionId">;
export type PlaybackUpdate =
  | { kind: "clock"; clock: Clock; positionSeconds: number; durationSeconds: number }
  | { kind: "saved"; receipt: PlaybackReceipt; event: string };
export type LocalPlayback = Clock & { at: number; saved?: PlaybackReceipt; shortcutAt?: number; refresh: boolean };
export const PLAYBACK_LOCAL_LIFETIME_MS = 24 * 60 * 60 * 1000;
export const PLAYBACK_CUTOFF_EVENT = "mediary:playback-cutoff";

export interface PlaybackCutoffDetail {
  viewScope?: string | undefined;
  viewGeneration?: number | undefined;
}

export function isPlaybackCutoffForView(
  event: Event | undefined,
  activeViewScope: string | undefined,
  activeViewGeneration?: number,
): boolean {
  if (!event || !("detail" in event) || event.detail === null || typeof event.detail !== "object") {
    return true;
  }
  const detail = event.detail as PlaybackCutoffDetail;
  if (detail.viewGeneration !== undefined && activeViewGeneration !== undefined) {
    return detail.viewGeneration === activeViewGeneration;
  }
  if ("viewScope" in detail) {
    return detail.viewScope === activeViewScope;
  }
  return true;
}

const titleKey = (type: string, id: number) => `${type === "movie" ? "movie" : "tv"}:${id}`;
const sameTitle = (a: Clock, type: string, id: number) =>
  a.tmdbId === id && (a.mediaType === "movie") === (type === "movie");

export function formatRemainingLabel(saved?: PlaybackReceipt): string {
  if (!saved) return "刚刚开始";
  const minutes = saved.remainingMinutes;
  if (minutes <= 0) return "继续观看";
  if (minutes < 60) return `剩 ${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (rest === 0) return `剩 ${hours} 小时`;
  return `剩 ${hours} 小时 ${rest} 分钟`;
}

export function pruneExpiredPlayback(rows: LocalPlayback[], now: number): LocalPlayback[] {
  const next = rows.filter(row => now - row.at < PLAYBACK_LOCAL_LIFETIME_MS);
  return next.length === rows.length ? rows : next;
}

export function nextLocalPlaybackExpiry(rows: readonly LocalPlayback[], afterMs: number): number | null {
  let next: number | null = null;
  for (const row of rows) {
    const expiresAt = row.at + PLAYBACK_LOCAL_LIFETIME_MS;
    if (expiresAt <= afterMs) continue;
    if (next === null || expiresAt < next) next = expiresAt;
  }
  return next;
}

export function desktopPlaybackUpdate(ev: DesktopMpvEvent): PlaybackUpdate | null {
  if (ev.type === "progress-saved" && ev.receipt) return { kind: "saved", receipt: ev.receipt, event: ev.reason ?? "" };
  if (ev.type !== "progress" || !ev.tmdbId || !ev.mediaType || !ev.clientSessionId) return null;
  return { kind: "clock", clock: { tmdbId: ev.tmdbId, mediaType: ev.mediaType,
    seasonNumber: ev.seasonNumber ?? 1, episodeNumber: ev.episodeNumber ?? 1, clientSessionId: ev.clientSessionId },
    positionSeconds: ev.positionSeconds ?? 0, durationSeconds: ev.durationSeconds ?? 0 };
}

/** In-memory only, owned by the mounted view. A first clock is permission to
 * offer a local shortcut, never evidence that a household checkpoint moved. */
export function observePlayback(rows: LocalPlayback[], update: PlaybackUpdate, at: number): LocalPlayback[] {
  const clock = update.kind === "saved" ? update.receipt : update.clock;
  const same = (row: LocalPlayback) => sameTitle(row, clock.mediaType, clock.tmdbId) &&
    row.seasonNumber === clock.seasonNumber && row.episodeNumber === clock.episodeNumber;
  const previous = rows.find(same);
  let shortcutForSaved: PlaybackReceipt | undefined;
  if (update.kind === "clock") {
    if (!Number.isFinite(update.positionSeconds) || update.positionSeconds <= 0 ||
        (update.durationSeconds > 0 && update.durationSeconds <= PLAYBACK_MIN_TRACKED_DURATION_SECONDS)) {
      return rows;
    }
    if (previous && at - previous.at < PLAYBACK_LOCAL_LIFETIME_MS) {
      if (previous.clientSessionId === clock.clientSessionId) return rows;
      if (previous.saved) {
        if (hasPlaybackResume(previous.saved)) return rows;
        shortcutForSaved = previous.saved;
      }
    }
  } else if (previous?.saved && (previous.saved.clientSessionId === clock.clientSessionId
    ? previous.saved.clientTimestampMs >= update.receipt.clientTimestampMs
    : previous.saved.lastPlayedAt > update.receipt.lastPlayedAt)) return rows;

  const row: LocalPlayback = update.kind === "clock"
    ? (shortcutForSaved
        ? { ...clock, at, saved: shortcutForSaved, shortcutAt: at, refresh: false }
        : { ...clock, at, refresh: false })
    : {
        ...clock, at, saved: update.receipt, refresh: update.event !== "timeupdate" ||
          previous?.saved?.clientSessionId !== clock.clientSessionId || previous.saved.played !== update.receipt.played,
      };
  return [row, ...rows.filter(r => !same(r) && at - r.at < PLAYBACK_LOCAL_LIFETIME_MS)].slice(0, 15);
}

export function withSavedProgress(payload: MediaSheetResponse | null, rows: readonly LocalPlayback[] = []) {
  if (!payload) return null;
  let result = payload;
  for (const row of rows) {
    if (!row.saved || !sameTitle(row, payload.view.kind, payload.view.tmdbId)) continue;
    const key = row.seasonNumber + ":" + row.episodeNumber;
    const old = payload.progressByEpisode[key];
    if (old?.lastPlayedAt && old.lastPlayedAt >= row.saved.lastPlayedAt) continue;
    result = { ...result, progressByEpisode: { ...result.progressByEpisode, [key]: row.saved } };
  }
  return result;
}

export function withLocalPlayback(
  remote: CinemaContinueItem[], posters: CinemaPosterEntry[], rows: readonly LocalPlayback[] = [], now = Date.now(),
): CinemaContinueItem[] {
  if (!rows.length) return remote;
  const winnerSavedByTitle = new Map<string, LocalPlayback>();
  for (const row of rows) {
    if (now - row.at >= PLAYBACK_LOCAL_LIFETIME_MS || !row.saved) continue;
    const key = titleKey(row.mediaType, row.tmdbId);
    const prev = winnerSavedByTitle.get(key);
    if (!prev?.saved || row.saved.lastPlayedAt > prev.saved.lastPlayedAt) {
      winnerSavedByTitle.set(key, row);
    }
  }
  const result = [...remote];
  for (const row of [...rows].reverse()) {
    if (now - row.at >= PLAYBACK_LOCAL_LIFETIME_MS) continue;
    const matches = (entry: CinemaContinueItem | CinemaPosterEntry) => sameTitle(row, entry.type, entry.tmdbId);
    const entry = posters.find(matches);
    if (!entry || !isCinemaEntryPlayable(entry)) continue;
    const index = result.findIndex(matches);
    const existing = index >= 0 ? result[index] : undefined;
    const { saved, seasonNumber, episodeNumber } = row;
    const isActiveShortcut = row.shortcutAt !== undefined && now - row.shortcutAt < PLAYBACK_LOCAL_LIFETIME_MS;
    if (isActiveShortcut) {
      if (entry.lastPlayedAt && saved?.lastPlayedAt && entry.lastPlayedAt > saved.lastPlayedAt) continue;
      if (entry.chooseEpisode || (existing && !existing.localStart)) continue;
      if (index >= 0) result.splice(index, 1);
      const { type, title, tmdbId, backdropPath, posterPath } = entry;
      result.unshift({ type, title, tmdbId, backdropPath, posterPath, seasonNumber, episodeNumber,
        subtitle: type === "movie" ? title : `${title} · 第 ${seasonNumber} 季第 ${episodeNumber} 集`,
        progressPercent: 0, remainingLabel: formatRemainingLabel(), localStart: true });
      continue;
    }
    if (saved && winnerSavedByTitle.get(titleKey(row.mediaType, row.tmdbId)) !== row) continue;
    // Server-side resolution knows the exact available files and adjacent
    // episodes. Let it take over once it has observed this write.
    if (saved && entry.lastPlayedAt && entry.lastPlayedAt >= saved.lastPlayedAt) continue;
    if (!saved && (entry.chooseEpisode || (existing && !existing.localStart))) continue;
    if (index >= 0) result.splice(index, 1);
    if (saved && !hasPlaybackResume(saved)) continue;
    const { type, title, tmdbId, backdropPath, posterPath } = entry;
    result.unshift({ type, title, tmdbId, backdropPath, posterPath, seasonNumber, episodeNumber,
      subtitle: type === "movie" ? title : `${title} · 第 ${seasonNumber} 季第 ${episodeNumber} 集`,
      progressPercent: saved?.progressPercent ?? 0, remainingLabel: formatRemainingLabel(saved), localStart: !saved });
  }
  return result.slice(0, 15);
}
