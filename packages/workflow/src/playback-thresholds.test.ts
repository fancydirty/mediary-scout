import { describe, expect, it } from "vitest";
import {
  computeResumeFloorSeconds,
  hasReachedWatchedThreshold,
  hasReachedWatchedThresholdTicks,
  isMeaningfulResumePosition,
  PLAYBACK_TICKS_PER_SECOND,
  shouldResetResumeOnStartup,
} from "./playback-thresholds.js";
import { planProgress } from "./sync/progress.js";

describe("playback-thresholds", () => {
  it("computes bounded 15s-30s resume floors across episodes and movies", () => {
    expect(computeResumeFloorSeconds(0)).toBe(15);
    expect(computeResumeFloorSeconds(120)).toBe(15);
    expect(computeResumeFloorSeconds(400)).toBe(20);
    expect(computeResumeFloorSeconds(1440)).toBe(30);
    expect(computeResumeFloorSeconds(7200)).toBe(30);
  });

  it("evaluates >=90% watched threshold via exact integer ticks and ignores <=60s micro-clips", () => {
    expect(hasReachedWatchedThreshold(55, 60)).toBe(false);
    expect(hasReachedWatchedThreshold(5400, 6000)).toBe(true);
    expect(hasReachedWatchedThreshold(5399, 6000)).toBe(false);
    // Exact 90% floating-point boundary (937.8 / 1042 === 0.8999999999999999 in IEEE 754)
    expect(hasReachedWatchedThreshold(937.8, 1042)).toBe(true);
    expect(hasReachedWatchedThresholdTicks(9_377_999_999n, 10_420_000_000n)).toBe(false);
    expect(hasReachedWatchedThresholdTicks(9_378_000_000n, 10_420_000_000n)).toBe(true);
    expect(hasReachedWatchedThresholdTicks(9_378_000_001n, 10_420_000_000n)).toBe(true);
    expect(hasReachedWatchedThresholdTicks(55n * BigInt(PLAYBACK_TICKS_PER_SECOND), 60n * BigInt(PLAYBACK_TICKS_PER_SECOND))).toBe(false);

    const hlc = "2026-12-26T00:00:00.000Z-0001-a";
    expect(planProgress({
      mediaType: "movie", tmdbId: 1001, seasonNumber: 1, episodeNumber: 1,
      positionSeconds: 937.8, durationSeconds: 1042, intent: "checkpoint",
      nowMs: Date.parse("2026-12-26T00:00:00.000Z"),
    }, hlc, null)).toMatchObject({ played: true, positionTicks: "0", playCount: 1 });

    // Unified rewatch floor: 400s -> 20s (19.99 ignored, 20 accepted); 45s/60s short clips ignored.
    const watched400 = { positionTicks: "0", durationTicks: String(400 * PLAYBACK_TICKS_PER_SECOND), played: true, playCount: 1, lastPlayedAt: "2026-12-25T00:00:00.000Z", resetAt: null };
    expect(planProgress({
      mediaType: "tv", tmdbId: 1002, seasonNumber: 1, episodeNumber: 1,
      positionSeconds: 19.99, durationSeconds: 400, intent: "checkpoint",
      nowMs: Date.parse("2026-12-26T00:00:00.000Z"),
    }, hlc, watched400)).toBeNull();
    expect(planProgress({
      mediaType: "tv", tmdbId: 1002, seasonNumber: 1, episodeNumber: 1,
      positionSeconds: 20, durationSeconds: 400, intent: "checkpoint",
      nowMs: Date.parse("2026-12-26T00:00:00.000Z"),
    }, hlc, watched400)).toMatchObject({ played: false, positionTicks: String(20 * PLAYBACK_TICKS_PER_SECOND) });
    expect(planProgress({
      mediaType: "tv", tmdbId: 1003, seasonNumber: 1, episodeNumber: 1,
      positionSeconds: 50, durationSeconds: 60, intent: "checkpoint",
      nowMs: Date.parse("2026-12-26T00:00:00.000Z"),
    }, hlc, null)).toBeNull();
    expect(planProgress({
      mediaType: "tv", tmdbId: 1003, seasonNumber: 1, episodeNumber: 1,
      positionSeconds: 40, durationSeconds: 45, intent: "checkpoint",
      nowMs: Date.parse("2026-12-26T00:00:00.000Z"),
    }, hlc, null)).toBeNull();
  });

  it("prevents <=60s clips from being trapped in Continue Watching", () => {
    expect(isMeaningfulResumePosition(16, 20)).toBe(false);
    expect(isMeaningfulResumePosition(45, 60)).toBe(false);
    expect(isMeaningfulResumePosition(10, 1440)).toBe(false);
    expect(isMeaningfulResumePosition(120, 1440)).toBe(true);
    expect(isMeaningfulResumePosition(1350, 1440)).toBe(false); // >= 90%
    expect(isMeaningfulResumePosition(20, 0)).toBe(true);
    expect(isMeaningfulResumePosition(10, 0)).toBe(false);
  });

  it("resets resume point on startup when within 5s of EOF (Filmly parity)", () => {
    expect(shouldResetResumeOnStartup(1436, 1440)).toBe(true);
    expect(shouldResetResumeOnStartup(1440, 1440)).toBe(true);
    expect(shouldResetResumeOnStartup(1430, 1440)).toBe(false);
    expect(shouldResetResumeOnStartup(0, 1440)).toBe(false);
  });
});
