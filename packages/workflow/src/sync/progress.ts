import {
  computeResumeFloorSeconds, hasReachedWatchedThresholdTicks, PLAYBACK_MIN_TRACKED_DURATION_SECONDS,
  PLAYBACK_TICKS_PER_SECOND,
} from "../playback-thresholds.js";
import { progressLogicalKey, toMediaNamespace, type Hlc, type SyncMediaType } from "./identity.js";
import { cinemaProgressKey } from "./cinema-records.js";
import type { ProgressPayload } from "./merge.js";
import { authorReplicaRecord, type ReplicaRow, type ReplicaStore } from "./replica.js";

export {
  PLAYBACK_TICKS_PER_SECOND, PLAYBACK_RESUME_MIN_SECONDS, PLAYBACK_RESUME_MAX_FLOOR_SECONDS,
  PLAYBACK_RESUME_MIN_PCT, PLAYBACK_WATCHED_PCT, PLAYBACK_MIN_TRACKED_DURATION_SECONDS,
  PLAYBACK_STARTUP_TAIL_RESET_SECONDS, computeResumeFloorSeconds, hasReachedWatchedThreshold,
  hasReachedWatchedThresholdTicks, shouldResetResumeOnStartup, isMeaningfulResumePosition,
} from "../playback-thresholds.js";

const MAX_TICKS = 9_223_372_036_854_775_807n; // signed int64 on both SQL backends

export type ProgressIntent = "checkpoint" | "ended" | "restart" | "rewind";
interface ProgressIdentity {
  mediaType: SyncMediaType;
  tmdbId: number;
  seasonNumber: number;
  episodeNumber: number;
}
export interface PlaybackProgressInput extends ProgressIdentity {
  positionSeconds: number;
  durationSeconds: number;
  intent: ProgressIntent;
  lastPlayedAt?: string;
}
export interface PlaybackProgressPayload extends ProgressPayload, ProgressIdentity {
  lastPlayedAt: string;
  resetAt: Hlc | null;
}

function progressIdentity({ mediaType, tmdbId, seasonNumber, episodeNumber }: ProgressIdentity): ProgressIdentity {
  if (!Number.isSafeInteger(tmdbId) || tmdbId < 1) throw new RangeError("Invalid playback identity");
  if (mediaType === "movie") return { mediaType, tmdbId, seasonNumber: 1, episodeNumber: 1 };
  if ((mediaType !== "tv" && mediaType !== "anime") || !Number.isSafeInteger(seasonNumber) || seasonNumber < 0 ||
      !Number.isSafeInteger(episodeNumber) || episodeNumber < 1) throw new RangeError("Invalid playback identity");
  return { mediaType, tmdbId, seasonNumber, episodeNumber };
}

function assertTickBounds(ticks: bigint): bigint {
  if (ticks < 0n || ticks > MAX_TICKS) throw new RangeError("Invalid playback ticks");
  return ticks;
}
function secondsToTicks(seconds: number): bigint {
  if (!Number.isFinite(seconds) || seconds < 0) throw new RangeError("Invalid playback seconds");
  const rounded = Math.round(seconds * PLAYBACK_TICKS_PER_SECOND);
  if (!Number.isFinite(rounded)) throw new RangeError("Invalid playback ticks");
  return assertTickBounds(BigInt(rounded));
}
function readTicks(ticks: string): bigint {
  if (typeof ticks !== "string" || !/^\d{1,19}$/.test(ticks)) throw new RangeError("Invalid playback ticks");
  return assertTickBounds(BigInt(ticks));
}

function normalizeLastPlayedAt(raw: string | undefined, nowMs: number): string {
  if (typeof raw === "string" && raw.length > 0) {
    const trimmed = raw.trim();
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) {
      return trimmed.length <= 35 ? trimmed : new Date(parsed).toISOString();
    }
  }
  return new Date(nowMs).toISOString();
}

/** Plan an edit against the last merged payload; null means no revision. */
export function planProgress(input: PlaybackProgressInput & { nowMs: number }, hlc: Hlc, prev: ProgressPayload | null): PlaybackProgressPayload | null {
  const identity = progressIdentity(input);
  const prevPosTicks = readTicks(prev?.positionTicks ?? "0");
  const prevDurTicks = readTicks(prev?.durationTicks ?? "0");
  const incomingPos = secondsToTicks(input.positionSeconds);
  const incomingDur = secondsToTicks(input.durationSeconds);
  const duration = incomingDur > prevDurTicks ? incomingDur : prevDurTicks;
  const position = duration > 0n && incomingPos > duration ? duration : incomingPos;
  const durSec = Number(duration) / PLAYBACK_TICKS_PER_SECOND;
  // Use the sample before tick rounding for the startup/threshold decisions, as Web does.
  const posSec = duration > 0n ? Math.min(input.positionSeconds, durSec) : input.positionSeconds;
  const playCount = prev?.playCount ?? 0;
  const emit = (pos: bigint, played: boolean, count: number, resetAt: Hlc | null): PlaybackProgressPayload => {
    if (prev && (pos < prevPosTicks || (prev.played && !played)) && resetAt !== hlc) {
      throw new Error("Playback reset must carry its authoring clock");
    }
    return { ...identity, positionTicks: assertTickBounds(pos).toString(), durationTicks: assertTickBounds(duration).toString(),
      played, playCount: count, lastPlayedAt: normalizeLastPlayedAt(input.lastPlayedAt, input.nowMs), resetAt };
  };

  if (input.intent === "restart") {
    return prev?.positionTicks === "0" ? null : emit(0n, Boolean(prev?.played), playCount, hlc);
  }
  if (input.intent === "ended" || (input.intent === "checkpoint" && hasReachedWatchedThresholdTicks(position, duration))) {
    if (prev?.played && prev.positionTicks === "0" && duration === prevDurTicks) return null;
    return emit(0n, true, prev?.played ? playCount : playCount + 1, hlc);
  }
  const floor = computeResumeFloorSeconds(durSec);
  const shortClip = durSec > 0 && durSec <= PLAYBACK_MIN_TRACKED_DURATION_SECONDS;
  if (prev?.played) {
    // Ignore opening noise and short clips; a natural rewatch must reach the same resume floor.
    return shortClip || posSec < floor ? null : emit(position, false, playCount, hlc);
  }
  if (input.intent === "rewind" && prev) {
    const stored = posSec < floor ? 0n : position;
    if (stored < prevPosTicks) return emit(stored, false, playCount, hlc);
    if (stored === prevPosTicks && duration === prevDurTicks) return null;
  }
  if (shortClip || posSec < floor || (prev && position <= prevPosTicks && duration === prevDurTicks)) return null;
  // A checkpoint may add duration metadata but must never rewind the high-water position.
  // If the first known duration ends before an old resume point, wait for a seek/reset.
  const highWater = position < prevPosTicks ? prevPosTicks : position;
  if (duration > 0n && highWater > duration) return null;
  return emit(highWater, false, playCount, prev?.resetAt ?? null);
}

/** Atomically author a player sample and its clock. Sampling cadence belongs to the player. */
export async function authorPlaybackProgress({ store, deviceId, nowMs = Date.now(), personal = false, ...input }: PlaybackProgressInput & {
  store: ReplicaStore; deviceId: string; nowMs?: number; personal?: boolean;
}): Promise<ReplicaRow<"progress"> | null> {
  const { mediaType, tmdbId, seasonNumber, episodeNumber } = progressIdentity(input);
  return authorReplicaRecord({ store, deviceId, nowMs, coll: "progress",
    logicalKey: personal ? cinemaProgressKey(deviceId, { mediaType, tmdbId, seasonNumber, episodeNumber })
      : progressLogicalKey(toMediaNamespace(mediaType), tmdbId, seasonNumber, episodeNumber),
    payload: (hlc, previous) => planProgress({ ...input, nowMs }, hlc, previous?.envelope.payload ?? null),
  });
}
