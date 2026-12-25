import fc from "fast-check";
import { expect, it } from "vitest";
import type { CinemaContinueItem, CinemaPosterEntry } from "./cinema-library";
import {
  desktopPlaybackUpdate,
  formatRemainingLabel,
  isPlaybackCutoffForView,
  nextLocalPlaybackExpiry,
  observePlayback,
  PLAYBACK_CUTOFF_EVENT,
  PLAYBACK_LOCAL_LIFETIME_MS,
  pruneExpiredPlayback,
  withLocalPlayback,
  withSavedProgress,
} from "./playback-updates";
import type { MediaSheetResponse } from "../app/api/media/[tmdbId]/route";

const clock = { tmdbId: 7, mediaType: "anime", seasonNumber: 1, episodeNumber: 2, clientSessionId: "mpv-1" } as const;
const started = { kind: "clock", clock, positionSeconds: 0.25, durationSeconds: 1440 } as const;
const poster = { tmdbId: 7, type: "anime", title: "Anime", obtainedEpisodes: 2,
  state: "complete", backdropPath: null, posterPath: null } as CinemaPosterEntry;
const receipt = { ...clock, clientTimestampMs: 100, positionTicks: 3200000000, durationTicks: 14400000000, played: false,
  playCount: 0, lastPlayedAt: "2026-12-25T08:00:00Z", progressPercent: 22, remainingMinutes: 19 };

it("projects the first native clock immediately, never metadata or an unplayable title, and preserves E01 over a short E02", () => {
  expect(desktopPlaybackUpdate({ type: "started", ...clock })).toBeNull();
  expect(desktopPlaybackUpdate({ type: "ended", ...clock })).toBeNull();
  expect(observePlayback([], { ...started, positionSeconds: 0 }, 1)).toEqual([]);
  expect(observePlayback([], { ...started, durationSeconds: 60 }, 1)).toEqual([]);
  const update = desktopPlaybackUpdate({ type: "progress", ...clock, positionSeconds: 0.25, durationSeconds: 1440 })!;
  const rows = observePlayback([], update, 1);
  expect(withLocalPlayback([], [poster], rows, 2)).toMatchObject([{
    tmdbId: 7, localStart: true, episodeNumber: 2, remainingLabel: "刚刚开始", progressPercent: 0,
  }]);
  expect(withLocalPlayback([], [{ ...poster, obtainedEpisodes: 0 }], rows, 2)).toEqual([]);
  const prior: CinemaContinueItem[] = [{ ...poster, lastPlayedAt: null, subtitle: "E01", remainingLabel: "剩 19 分钟",
    episodeNumber: 1, progressPercent: 22 }];
  expect(withLocalPlayback(prior, [poster], rows, 2)).toEqual(prior);
  expect(withLocalPlayback([], [poster], rows, 86400001)).toEqual([]);
  expect(observePlayback(rows, update, 9)).toBe(rows);
});

it("never regresses the rail or open sheet on a late acknowledgement and hands control back to a fresher server view", () => {
  const saved = desktopPlaybackUpdate({ type: "progress-saved", receipt, reason: "pause" })!;
  const rows = observePlayback(observePlayback([], started, 1), saved, 2);
  expect(rows[0]?.refresh).toBe(true);
  fc.assert(fc.property(fc.integer({ min: 1, max: 100 }), clientTimestampMs => {
    expect(observePlayback(rows, { kind: "saved", event: "close",
      receipt: { ...receipt, clientTimestampMs, positionTicks: 750000000 } }, 3)).toBe(rows);
  }));
  const open = { view: { kind: "tv", tmdbId: 7 }, progressByEpisode: {} } as MediaSheetResponse;
  expect(withSavedProgress(open, rows)?.progressByEpisode["1:2"]).toMatchObject({ positionTicks: 3200000000, played: false });
  const other = { view: { kind: "movie", tmdbId: 7 }, progressByEpisode: {} } as MediaSheetResponse;
  expect(withSavedProgress(other, rows)).toBe(other);
  const resume = withLocalPlayback([], [poster], rows, 3);
  expect(resume).toMatchObject([{ seasonNumber: 1, episodeNumber: 2, progressPercent: 22, remainingLabel: "剩 19 分钟" }]);
  const watched = observePlayback(rows, { kind: "saved", event: "ended",
    receipt: { ...receipt, clientTimestampMs: 101, played: true, positionTicks: 0, progressPercent: 100 } }, 4);
  expect(withLocalPlayback(resume, [poster], watched, 5)).toEqual([]);
  const next = [{ ...resume[0]!, isUpNext: true, episodeNumber: 3 }];
  expect(withLocalPlayback(next, [{ ...poster, lastPlayedAt: receipt.lastPlayedAt }], watched, 5)).toEqual(next);
});

it("replaces an older local shortcut with a newer below-floor episode start without overriding real resume entries", () => {
  const e1Clock = { ...clock, episodeNumber: 1, clientSessionId: "mpv-e1" };
  const e2Clock = { ...clock, episodeNumber: 2, clientSessionId: "mpv-e2" };
  let rows = observePlayback([], { kind: "clock", clock: e1Clock, positionSeconds: 2, durationSeconds: 1440 }, 10);
  rows = observePlayback(rows, { kind: "clock", clock: e2Clock, positionSeconds: 2, durationSeconds: 1440 }, 20);
  expect(withLocalPlayback([], [poster], rows, 21)).toMatchObject([{
    tmdbId: 7, episodeNumber: 2, localStart: true, remainingLabel: "刚刚开始",
  }]);

  // A saved resume card for E01 still blocks a below-floor E02 clock.
  const e1Saved = observePlayback([], {
    kind: "saved", event: "pause",
    receipt: { ...e1Clock, clientTimestampMs: 100, positionTicks: 3200000000, durationTicks: 14400000000,
      played: false, playCount: 0, lastPlayedAt: "2026-12-25T08:00:00Z", progressPercent: 22, remainingMinutes: 19 },
  }, 15);
  const withE2Peek = observePlayback(e1Saved, { kind: "clock", clock: e2Clock, positionSeconds: 2, durationSeconds: 1440 }, 25);
  expect(withLocalPlayback([], [poster], withE2Peek, 26)).toMatchObject([{
    tmdbId: 7, episodeNumber: 1, localStart: false, progressPercent: 22,
  }]);
});

it("allows an instant local rewatch shortcut after completion while preserving meaningful saved progress", () => {
  const movieClock = { tmdbId: 9, mediaType: "movie" as const, seasonNumber: 1, episodeNumber: 1, clientSessionId: "s1" };
  const moviePoster = { tmdbId: 9, type: "movie", title: "Movie", obtainedEpisodes: 1,
    state: "acquired", backdropPath: null, posterPath: null, lastPlayedAt: "2026-12-25T08:00:00Z" } as unknown as CinemaPosterEntry;
  const completed = { ...movieClock, clientTimestampMs: 200, positionTicks: 0, durationTicks: 72000000000,
    played: true, playCount: 1, lastPlayedAt: "2026-12-25T08:00:00Z", progressPercent: 100, remainingMinutes: 0 };
  const afterComplete = observePlayback([], { kind: "saved", event: "ended", receipt: completed }, 100);
  expect(withLocalPlayback([], [moviePoster], afterComplete, 101)).toEqual([]);

  const rewatch = { kind: "clock" as const, clock: { ...movieClock, clientSessionId: "s2" }, positionSeconds: 1, durationSeconds: 7200 };
  const restarted = observePlayback(afterComplete, rewatch, 200);
  // Same session duplicate clock is ignored.
  expect(observePlayback(restarted, rewatch, 205)).toBe(restarted);
  // Detail sheet retains the saved watched receipt.
  const sheet = { view: { kind: "movie", tmdbId: 9 }, progressByEpisode: {} } as MediaSheetResponse;
  expect(withSavedProgress(sheet, restarted)?.progressByEpisode["1:1"]).toMatchObject({ played: true, playCount: 1 });
  // Rail shows an instant local restart shortcut immediately.
  expect(withLocalPlayback([], [moviePoster], restarted, 201)).toMatchObject([{
    tmdbId: 9, type: "movie", localStart: true, progressPercent: 0, remainingLabel: "刚刚开始",
  }]);
  // A newer server completion supersedes the old rewatch shortcut.
  expect(withLocalPlayback([], [{ ...moviePoster, lastPlayedAt: "2026-12-25T09:00:00Z" }], restarted, 201)).toEqual([]);

  // An active unwatched resume point must NOT be overwritten by a new session's first clock.
  const partial = { ...completed, played: false, playCount: 0, positionTicks: 18000000000, progressPercent: 25, remainingMinutes: 90 };
  const resumed = observePlayback([], { kind: "saved", event: "pause", receipt: partial }, 100);
  expect(observePlayback(resumed, rewatch, 200)).toBe(resumed);
});

it("resolves out-of-order saved receipts per title by lastPlayedAt while keeping per-episode sheet receipts", () => {
  const e2 = { ...receipt, episodeNumber: 2, clientSessionId: "s2", lastPlayedAt: "2026-12-25T08:05:00Z", progressPercent: 40, remainingMinutes: 14 };
  const e1Late = { ...receipt, episodeNumber: 1, clientSessionId: "s1", lastPlayedAt: "2026-12-25T08:00:00Z", progressPercent: 95, remainingMinutes: 1, played: true };
  let rows = observePlayback([], { kind: "saved", event: "pause", receipt: e2 }, 100);
  rows = observePlayback(rows, { kind: "saved", event: "close", receipt: e1Late }, 200);

  expect(withLocalPlayback([], [poster], rows, 201)).toMatchObject([{
    tmdbId: 7, episodeNumber: 2, progressPercent: 40, remainingLabel: "剩 14 分钟", localStart: false,
  }]);
  const sheet = { view: { kind: "tv", tmdbId: 7 }, progressByEpisode: {} } as MediaSheetResponse;
  const merged = withSavedProgress(sheet, rows);
  expect(merged?.progressByEpisode["1:1"]).toMatchObject({ played: true, lastPlayedAt: e1Late.lastPlayedAt });
  expect(merged?.progressByEpisode["1:2"]).toMatchObject({ played: false, lastPlayedAt: e2.lastPlayedAt });
});

it("formats remaining labels, expiry schedules, and scoped cutoff checks cleanly", () => {
  expect(formatRemainingLabel()).toBe("刚刚开始");
  expect(formatRemainingLabel({ ...receipt, remainingMinutes: 0 })).toBe("继续观看");
  expect(formatRemainingLabel({ ...receipt, remainingMinutes: 12 })).toBe("剩 12 分钟");
  expect(formatRemainingLabel({ ...receipt, remainingMinutes: 60 })).toBe("剩 1 小时");
  expect(formatRemainingLabel({ ...receipt, remainingMinutes: 135 })).toBe("剩 2 小时 15 分钟");

  const rows = observePlayback([], started, 1000);
  expect(nextLocalPlaybackExpiry(rows, 1000)).toBe(1000 + PLAYBACK_LOCAL_LIFETIME_MS);
  expect(nextLocalPlaybackExpiry(rows, 1000 + PLAYBACK_LOCAL_LIFETIME_MS)).toBeNull();
  expect(pruneExpiredPlayback(rows, 1000 + PLAYBACK_LOCAL_LIFETIME_MS - 1)).toBe(rows);
  expect(pruneExpiredPlayback(rows, 1000 + PLAYBACK_LOCAL_LIFETIME_MS)).toEqual([]);

  expect(isPlaybackCutoffForView(new Event(PLAYBACK_CUTOFF_EVENT), "A", 1)).toBe(true);
  expect(isPlaybackCutoffForView(new CustomEvent(PLAYBACK_CUTOFF_EVENT, { detail: { viewScope: "A", viewGeneration: 1 } }), "B", 2)).toBe(false);
  expect(isPlaybackCutoffForView(new CustomEvent(PLAYBACK_CUTOFF_EVENT, { detail: { viewScope: "A", viewGeneration: 1 } }), "A", 3)).toBe(false);
  expect(isPlaybackCutoffForView(new CustomEvent(PLAYBACK_CUTOFF_EVENT, { detail: { viewScope: "A", viewGeneration: 1 } }), "A", 1)).toBe(true);
  expect(isPlaybackCutoffForView(new CustomEvent(PLAYBACK_CUTOFF_EVENT, { detail: { viewScope: "A" } }), "B")).toBe(false);
});
