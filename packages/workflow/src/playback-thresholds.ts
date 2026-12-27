/**
 * Single source of truth for playback progress, resume floor, startup tail-reset,
 * and watched thresholds shared across Virtual Emby, Web Player, `/api/playback/progress`,
 * Library Continue Watching, Media Detail Sheet, and Electron `mpv` IPC.
 *
 * Tuned from Jellyfin (`MinResumePct = 5%`, `MaxResumePct = 90%`) and Filmly (`shouldResetResumeOnStartup`
 * tail window = 5s) with a practical 15s–30s resume floor so 24-minute anime episodes and 2-hour movies
 * behave naturally without accidental 3-second opens or <60s trailers getting stuck in "继续观看".
 */

export const PLAYBACK_TICKS_PER_SECOND = 10_000_000;
export const PLAYBACK_RESUME_MIN_SECONDS = 15;
export const PLAYBACK_RESUME_MAX_FLOOR_SECONDS = 30;
export const PLAYBACK_RESUME_MIN_PCT = 0.05;
export const PLAYBACK_WATCHED_PCT = 0.9;
export const PLAYBACK_MIN_TRACKED_DURATION_SECONDS = 60;
export const PLAYBACK_STARTUP_TAIL_RESET_SECONDS = 5;

/** Minimum position (in seconds) required before creating a Continue Watching resume point. */
export function computeResumeFloorSeconds(durationSeconds: number): number {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return PLAYBACK_RESUME_MIN_SECONDS;
  }
  const pctFloor = durationSeconds * PLAYBACK_RESUME_MIN_PCT;
  return Math.max(
    PLAYBACK_RESUME_MIN_SECONDS,
    Math.min(PLAYBACK_RESUME_MAX_FLOOR_SECONDS, Math.floor(pctFloor)),
  );
}

/** Integer tick equivalent of the >=90% completion threshold (zero floating-point error). */
export function hasReachedWatchedThresholdTicks(positionTicks: bigint, durationTicks: bigint): boolean {
  if (durationTicks <= BigInt(PLAYBACK_MIN_TRACKED_DURATION_SECONDS) * BigInt(PLAYBACK_TICKS_PER_SECOND)) {
    return false;
  }
  if (positionTicks < 0n) return false;
  return positionTicks * 10n >= durationTicks * 9n;
}

/** True when a watched ratio crosses the >=90% completion threshold (ignoring tiny <=60s clips). */
export function hasReachedWatchedThreshold(positionSeconds: number, durationSeconds: number): boolean {
  if (!Number.isFinite(positionSeconds) || !Number.isFinite(durationSeconds)) return false;
  if (positionSeconds < 0 || durationSeconds <= PLAYBACK_MIN_TRACKED_DURATION_SECONDS) return false;
  const posTicks = Math.round(positionSeconds * PLAYBACK_TICKS_PER_SECOND);
  const durTicks = Math.round(durationSeconds * PLAYBACK_TICKS_PER_SECOND);
  if (Number.isSafeInteger(posTicks) && Number.isSafeInteger(durTicks)) {
    return hasReachedWatchedThresholdTicks(BigInt(posTicks), BigInt(durTicks));
  }
  return positionSeconds / durationSeconds >= PLAYBACK_WATCHED_PCT;
}

/**
 * Filmly-inspired startup guard (`PlaybackSettingManager.shouldResetResumeOnStartup`):
 * if a saved resume point sits within 5 seconds of EOF (or >= totalDuration), start from 0s
 * instead of immediately firing `ended` on launch.
 */
export function shouldResetResumeOnStartup(resumeSeconds: number, durationSeconds: number): boolean {
  if (!Number.isFinite(resumeSeconds) || resumeSeconds <= 0) return false;
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) return false;
  return (
    resumeSeconds >= durationSeconds ||
    durationSeconds - resumeSeconds <= PLAYBACK_STARTUP_TAIL_RESET_SECONDS
  );
}

/** True when a title has enough meaningful progress to appear in "继续观看" / resume prompt. */
export function isMeaningfulResumePosition(positionSeconds: number, durationSeconds: number): boolean {
  if (!Number.isFinite(positionSeconds) || positionSeconds <= 0) return false;
  if (Number.isFinite(durationSeconds) && durationSeconds > 0) {
    // Clips <= 60s never cross `hasReachedWatchedThreshold`, so never trap them in Continue Watching.
    if (durationSeconds <= PLAYBACK_MIN_TRACKED_DURATION_SECONDS) {
      return false;
    }
    if (hasReachedWatchedThreshold(positionSeconds, durationSeconds)) {
      return false;
    }
    if (shouldResetResumeOnStartup(positionSeconds, durationSeconds)) {
      return false;
    }
    return positionSeconds >= computeResumeFloorSeconds(durationSeconds);
  }
  return positionSeconds >= PLAYBACK_RESUME_MIN_SECONDS;
}

/** True when an unwatched title has a meaningful resume checkpoint above the
 * unified floor. Natural rewatches use the exact same floor as ordinary viewing. */
export function hasPlaybackResume(row: {
  played: boolean; positionTicks: number; durationTicks: number; playCount?: number;
}): boolean {
  const at = row.positionTicks / PLAYBACK_TICKS_PER_SECOND;
  const duration = row.durationTicks / PLAYBACK_TICKS_PER_SECOND;
  if (row.played) return false;
  return isMeaningfulResumePosition(at, duration);
}
