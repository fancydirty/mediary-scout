import type { PlaybackProgress } from "./domain.js";
import type { WorkflowRepository } from "./repository.js";
import {
  computeResumeFloorSeconds, hasReachedWatchedThreshold, hasReachedWatchedThresholdTicks,
  PLAYBACK_MIN_TRACKED_DURATION_SECONDS, PLAYBACK_TICKS_PER_SECOND as TICKS,
} from "./playback-thresholds.js";

type Title = Pick<PlaybackProgress, "accountId" | "tmdbId" | "mediaType">;
type Item = Title & Pick<PlaybackProgress, "seasonNumber" | "episodeNumber">;
/** Local persistence receipt. It says nothing about a peer's sync status. */
export type PlaybackReceipt = Omit<PlaybackProgress, "accountId" | "resetAt"> & {
  clientSessionId: string;
  clientTimestampMs: number;
  progressPercent: number;
  remainingMinutes: number;
};
export type PlaybackReportEvent = "timeupdate" | "pause" | "seek" | "close" | "ended" | "stopped" | "mark";
export type PlaybackReportSource = "web" | "emby";
export type PlaybackReportWriteInput = {
  item: Item;
  source: PlaybackReportSource;
  event: PlaybackReportEvent;
  positionSeconds: number;
  durationSeconds: number;
  played?: boolean | undefined;
  session?: string | undefined;
  order?: number | undefined;
  now: string;
};
type Report = Omit<PlaybackReportWriteInput, "now"> & {
  now?: string;
  signal?: AbortSignal | undefined;
};
export type PlaybackWriterRecord = {
  accountId: string;
  mediaNamespace: "movie" | "tv";
  tmdbId: number;
  seasonNumber: number;
  episodeNumber: number;
  source: PlaybackReportSource;
  sessionId: string;
  generation: number;
  lastOrder: number | null;
  terminal: boolean;
  resumed: boolean;
  lastReceiptJson: string | null;
  updatedAt: string;
};
export type PlaybackWriterSessionRecord = {
  accountId: string;
  mediaNamespace: "movie" | "tv";
  tmdbId: number;
  seasonNumber: number;
  episodeNumber: number;
  source: PlaybackReportSource;
  sessionId: string;
  generation: number;
  lastOrder: number | null;
  terminal: boolean;
  resumed: boolean;
  retired: boolean;
  updatedAt: string;
};
export type PlaybackReportResult = {
  row: PlaybackProgress | null;
  ignored?: "stale" | "below_floor";
  wake: boolean;
};
export type PlaybackReportDecision = {
  result: PlaybackReportResult;
  upsertRow?: PlaybackProgress;
  nextWriter?: PlaybackWriterRecord;
  nextSession?: PlaybackWriterSessionRecord;
  retirePreviousSession?: boolean;
  /** Retire unclaimed generation=0 candidate sessions registered before this takeover. */
  retirePendingSessions?: boolean;
};

export function playbackWriterKeyString(item: {
  accountId: string;
  mediaNamespace: "movie" | "tv";
  tmdbId: number;
  seasonNumber: number;
  episodeNumber: number;
}): string {
  return JSON.stringify([
    item.accountId,
    item.mediaNamespace,
    Math.trunc(item.tmdbId),
    Math.trunc(item.seasonNumber),
    Math.trunc(item.episodeNumber),
  ]);
}

export function normalizePlaybackWriterKey(item: Item): {
  accountId: string;
  mediaNamespace: "movie" | "tv";
  tmdbId: number;
  seasonNumber: number;
  episodeNumber: number;
} {
  const movie = item.mediaType === "movie";
  return {
    accountId: item.accountId,
    mediaNamespace: movie ? "movie" : "tv",
    tmdbId: Math.trunc(item.tmdbId),
    seasonNumber: movie ? 1 : Math.trunc(item.seasonNumber),
    episodeNumber: movie ? 1 : Math.trunc(item.episodeNumber),
  };
}

export function evaluatePlaybackReportDecision(input: {
  report: PlaybackReportWriteInput;
  existing: PlaybackProgress | null;
  writer: PlaybackWriterRecord | null;
  sessionState: PlaybackWriterSessionRecord | null;
}): PlaybackReportDecision {
  const { report, existing, writer, sessionState } = input;
  const { source, event, session, order, now } = report;
  const item = report.item;
  const wkey = normalizePlaybackWriterKey(item);
  const effectiveSession = session?.trim() ? session.trim() : undefined;
  const isClosingEvent = event === "close" || event === "stopped";
  const isStopped = source === "emby" && event === "stopped";
  const isManualMark = event === "mark";

  const durationTicks = Math.round(report.durationSeconds * TICKS) || existing?.durationTicks || 0;
  const duration = durationTicks / TICKS;
  const position = duration > 0 ? Math.min(report.positionSeconds, duration) : report.positionSeconds;
  const positionTicksCandidate = Number.isFinite(position) && position >= 0 ? Math.round(position * TICKS) : NaN;
  const reachedEnd =
    event === "ended" ||
    (durationTicks > 0 && Number.isSafeInteger(positionTicksCandidate) && Number.isSafeInteger(durationTicks)
      ? hasReachedWatchedThresholdTicks(BigInt(positionTicksCandidate), BigInt(durationTicks))
      : hasReachedWatchedThreshold(position, duration));
  const played = report.played ?? reachedEnd;
  const shortClip = duration > 0 && duration <= PLAYBACK_MIN_TRACKED_DURATION_SECONDS;
  // Unified floor across first viewing and natural rewatch (no 15s playCount>0 exception).
  const floor = computeResumeFloorSeconds(duration);
  const restart = source === "web" && event === "seek" && !existing?.played && !!existing?.positionTicks && position < floor;
  const belowFloor =
    !isManualMark &&
    report.played === undefined &&
    !reachedEnd &&
    !restart &&
    (shortClip || position < floor || (Boolean(existing?.played) && isClosingEvent));
  const isTerminalEvent = isStopped || (source === "emby" && event === "ended");

  const stale = (): PlaybackReportDecision => ({
    result: { row: existing, ignored: "stale", wake: false },
  });

  if (isManualMark) {
    const generation = (writer?.generation ?? 0) + 1;
    const row: PlaybackProgress = {
      ...item,
      seasonNumber: wkey.seasonNumber,
      episodeNumber: wkey.episodeNumber,
      durationTicks,
      played: Boolean(played),
      positionTicks: 0,
      playCount: (existing?.playCount ?? 0) + Number(Boolean(played) && !existing?.played),
      lastPlayedAt: now,
    };
    return {
      result: { row, wake: true },
      upsertRow: row,
      retirePreviousSession: Boolean(writer?.sessionId),
      retirePendingSessions: true,
      nextWriter: {
        ...wkey,
        source,
        sessionId: "",
        generation,
        lastOrder: null,
        terminal: true,
        resumed: false,
        lastReceiptJson: JSON.stringify({
          played: row.played,
          positionTicks: row.positionTicks,
          durationTicks: row.durationTicks,
          playCount: row.playCount,
          lastPlayedAt: row.lastPlayedAt,
          event,
        }),
        updatedAt: now,
      },
    };
  }

  if (effectiveSession) {
    if (sessionState?.retired) return stale();
    const isCurrentWriter = Boolean(writer && writer.source === source && writer.sessionId === effectiveSession);
    // M2: Replay the persisted receipt idempotently for an exact duplicate retry of the current writer.
    if (
      isCurrentWriter &&
      order !== undefined &&
      sessionState?.lastOrder !== null &&
      sessionState?.lastOrder !== undefined &&
      order === sessionState.lastOrder &&
      Boolean(sessionState.terminal) === isTerminalEvent &&
      writer?.lastReceiptJson &&
      existing
    ) {
      let saved: {
        played?: boolean;
        positionTicks?: number;
        durationTicks?: number;
        event?: PlaybackReportEvent;
      } | null = null;
      try {
        saved = JSON.parse(writer.lastReceiptJson) as {
          played?: boolean;
          positionTicks?: number;
          durationTicks?: number;
          event?: PlaybackReportEvent;
        };
      } catch {
        saved = null;
      }
      const incomingPosTicks = played || restart ? 0 : Math.round(position * TICKS);
      if (
        saved &&
        (saved.event === undefined || saved.event === event) &&
        saved.played === Boolean(played) &&
        saved.positionTicks === incomingPosTicks &&
        saved.durationTicks === durationTicks &&
        existing.played === Boolean(played) &&
        existing.positionTicks === incomingPosTicks &&
        existing.durationTicks === durationTicks
      ) {
        return { result: { row: existing, wake: false } };
      }
    }
    if (sessionState?.terminal) return stale();
    if (order !== undefined && sessionState?.lastOrder !== null && sessionState?.lastOrder !== undefined && order <= sessionState.lastOrder) {
      return stale();
    }
    if (sessionState && sessionState.generation > 0 && writer && !isCurrentWriter) {
      return stale();
    }
    if (writer && !isCurrentWriter) {
      // An unregistered or non-owning close beacon must never alter an active, marked, or invalidated item.
      if (event === "close") return stale();
      // An unregistered/non-owning no-sequence Emby Stopped packet that would rewind or unwatch a protected writer is stale.
      if (
        isStopped &&
        order === undefined &&
        existing &&
        ((!reachedEnd && position * TICKS < existing.positionTicks) || existing.played)
      ) {
        return stale();
      }
    }

    if (belowFloor) {
      const isEmptyPlaceholder = Boolean(
        existing && !existing.lastPlayedAt && !existing.played && existing.positionTicks === 0 && existing.durationTicks === 0,
      );
      const placeholderRow =
        source === "emby" && durationTicks > 0 && (!existing || isEmptyPlaceholder)
          ? {
              ...item,
              seasonNumber: wkey.seasonNumber,
              episodeNumber: wkey.episodeNumber,
              positionTicks: 0,
              durationTicks,
              played: false,
              playCount: 0,
              lastPlayedAt: "",
            }
          : undefined;
      // Always register a below-floor candidate session (generation=0) so a subsequent writer takeover
      // retires it and prevents a late pause/close sample from hijacking progress later.
      const nextSession: PlaybackWriterSessionRecord = {
        ...wkey,
        source,
        sessionId: effectiveSession,
        generation: sessionState?.generation ?? 0,
        lastOrder: order ?? sessionState?.lastOrder ?? null,
        terminal: Boolean(sessionState?.terminal || isStopped),
        resumed: sessionState?.resumed ?? false,
        retired: false,
        updatedAt: now,
      };
      const nextWriter: PlaybackWriterRecord | undefined = isCurrentWriter && writer
        ? {
            ...writer,
            lastOrder: order ?? writer.lastOrder,
            terminal: Boolean(writer.terminal || isStopped),
            updatedAt: now,
          }
        : undefined;
      return {
        result: { row: existing, ignored: "below_floor", wake: false },
        ...(placeholderRow ? { upsertRow: placeholderRow } : {}),
        nextSession,
        ...(nextWriter ? { nextWriter } : {}),
      };
    }

    const row: PlaybackProgress = {
      ...item,
      seasonNumber: wkey.seasonNumber,
      episodeNumber: wkey.episodeNumber,
      durationTicks,
      played,
      positionTicks: played || restart ? 0 : Math.round(position * TICKS),
      playCount: (existing?.playCount ?? 0) + Number(played && !existing?.played),
      lastPlayedAt: now,
    };
    const isTakingOver = !writer || !isCurrentWriter;
    const generation = isTakingOver ? (writer?.generation ?? 0) + 1 : writer.generation;
    const resumed = !row.played && row.positionTicks > 0;
    const terminal = isTerminalEvent;
    const firstResume = resumed && (!existing?.positionTicks || existing.played || !sessionState?.resumed);
    const nextOrder = order ?? sessionState?.lastOrder ?? null;
    return {
      result: { row, wake: firstResume || event !== "timeupdate" || Boolean(existing?.played) !== played },
      upsertRow: row,
      retirePreviousSession: Boolean(isTakingOver && writer?.sessionId),
      retirePendingSessions: isTakingOver,
      nextSession: {
        ...wkey,
        source,
        sessionId: effectiveSession,
        generation,
        lastOrder: nextOrder,
        terminal,
        resumed,
        retired: false,
        updatedAt: now,
      },
      nextWriter: {
        ...wkey,
        source,
        sessionId: effectiveSession,
        generation,
        lastOrder: nextOrder,
        terminal,
        resumed,
        lastReceiptJson: JSON.stringify({
          played: row.played,
          positionTicks: row.positionTicks,
          durationTicks: row.durationTicks,
          playCount: row.playCount,
          lastPlayedAt: row.lastPlayedAt,
          event,
        }),
        updatedAt: now,
      },
    };
  }

  // Unsessioned legacy client (no PlaySessionId / clientSessionId).
  // Enforce monotonic order when the previous writer was also unsessioned and supplied order.
  if (
    writer &&
    writer.sessionId === "" &&
    order !== undefined &&
    writer.lastOrder !== null &&
    order <= writer.lastOrder
  ) {
    return stale();
  }
  // B2: Never allow a sequence-less, unsessioned terminal packet (close/stopped/ended)
  // to overwrite progress or retire a protected writer (active session or explicit mark).
  if (
    order === undefined &&
    writer &&
    writer.generation > 0 &&
    (writer.sessionId !== "" || writer.terminal) &&
    (isClosingEvent || event === "ended")
  ) {
    return stale();
  }
  // Protect an active writer against sequence-less regressing legacy packets.
  if (writer && writer.sessionId !== "" && !writer.terminal && order === undefined && existing) {
    const wouldRewind = !reachedEnd && position * TICKS < existing.positionTicks;
    const wouldUnwatch = existing.played && !played;
    if ((!isClosingEvent && wouldUnwatch && !belowFloor && !restart)) {
      return stale();
    }
    if (!isClosingEvent && !belowFloor && wouldRewind && !restart && !existing.played) {
      return stale();
    }
  }

  if (belowFloor) {
    const isEmptyPlaceholder = Boolean(
      existing && !existing.lastPlayedAt && !existing.played && existing.positionTicks === 0 && existing.durationTicks === 0,
    );
    const placeholderRow =
      source === "emby" && durationTicks > 0 && (!existing || isEmptyPlaceholder)
        ? {
            ...item,
            seasonNumber: wkey.seasonNumber,
            episodeNumber: wkey.episodeNumber,
            positionTicks: 0,
            durationTicks,
            played: false,
            playCount: 0,
            lastPlayedAt: "",
          }
        : undefined;
    return {
      result: { row: existing, ignored: "below_floor", wake: false },
      ...(placeholderRow ? { upsertRow: placeholderRow } : {}),
    };
  }

  const row: PlaybackProgress = {
    ...item,
    seasonNumber: wkey.seasonNumber,
    episodeNumber: wkey.episodeNumber,
    durationTicks,
    played,
    positionTicks: played || restart ? 0 : Math.round(position * TICKS),
    playCount: (existing?.playCount ?? 0) + Number(played && !existing?.played),
    lastPlayedAt: now,
  };
  const generation = (writer?.generation ?? 0) + 1;
  const resumed = !row.played && row.positionTicks > 0;
  const terminal = isTerminalEvent;
  const firstResume = resumed && (!existing?.positionTicks || existing.played);
  return {
    result: { row, wake: firstResume || event !== "timeupdate" || Boolean(existing?.played) !== played },
    upsertRow: row,
    retirePreviousSession: Boolean(writer?.sessionId),
    retirePendingSessions: true,
    nextWriter: {
      ...wkey,
      source,
      sessionId: "",
      generation,
      lastOrder: order ?? null,
      terminal,
      resumed,
      lastReceiptJson: JSON.stringify({
        played: row.played,
        positionTicks: row.positionTicks,
        durationTicks: row.durationTicks,
        playCount: row.playCount,
        lastPlayedAt: row.lastPlayedAt,
        event,
      }),
      updatedAt: now,
    },
  };
}

// Per-partition serialization queue for async ordering inside a single process.
// Durable writer authority lives in the repository (`playback_writers` + `playback_writer_sessions`).
type PlaybackPartitions = WeakMap<object, { pending: Map<string, Promise<unknown>> }>;
const registry = Symbol.for("mediary.playback.reports");
const server = globalThis as typeof globalThis & { [registry]?: PlaybackPartitions };
const partitions: PlaybackPartitions = server[registry] ??= new WeakMap();
function partition(owner: object) {
  let state = partitions.get(owner);
  if (!state) {
    state = { pending: new Map() };
    partitions.set(owner, state);
  }
  return state;
}

export async function withPlaybackTitle<T>(owner: object, title: Title, write: () => Promise<T>): Promise<T> {
  const { pending } = partition(owner);
  const key = JSON.stringify([title.accountId, title.mediaType === "movie" ? "movie" : "tv", title.tmdbId]);
  const task = (pending.get(key) ?? Promise.resolve()).then(write, write);
  pending.set(key, task);
  try { return await task; }
  finally { if (pending.get(key) === task) pending.delete(key); }
}

// Lightweight fallback for minimal test doubles that omit `commitPlaybackReport`.
const fallbackState = new WeakMap<WorkflowRepository, {
  writers: Map<string, PlaybackWriterRecord>;
  sessions: Map<string, PlaybackWriterSessionRecord>;
}>();

export function writePlaybackReport(repo: WorkflowRepository, report: Report): Promise<PlaybackReportResult> {
  const { item, signal } = report;
  const owner = signal ?? repo;
  return withPlaybackTitle(owner, item, async () => {
    signal?.throwIfAborted();
    const fullReport: PlaybackReportWriteInput = {
      item,
      source: report.source,
      event: report.event,
      positionSeconds: report.positionSeconds,
      durationSeconds: report.durationSeconds,
      played: report.played,
      session: report.session,
      order: report.order,
      now: report.now ?? new Date().toISOString(),
    };
    if (repo.commitPlaybackReport) {
      const result = await repo.commitPlaybackReport(fullReport);
      signal?.throwIfAborted();
      return result;
    }
    let state = fallbackState.get(repo);
    if (!state) {
      state = { writers: new Map(), sessions: new Map() };
      fallbackState.set(repo, state);
    }
    const wkey = normalizePlaybackWriterKey(item);
    const writerKey = JSON.stringify([wkey.accountId, wkey.mediaNamespace, wkey.tmdbId, wkey.seasonNumber, wkey.episodeNumber]);
    const session = fullReport.session?.trim() ? fullReport.session.trim() : undefined;
    const sessionKey = session ? JSON.stringify([writerKey, fullReport.source, session]) : null;
    const existing = repo.getPlaybackProgress ? await repo.getPlaybackProgress(item)
      : (await repo.listPlaybackProgress?.(item.accountId, { tmdbId: item.tmdbId, mediaType: item.mediaType }))?.find(row =>
        row.seasonNumber === item.seasonNumber && row.episodeNumber === item.episodeNumber) ?? null;
    signal?.throwIfAborted();
    const writer = state.writers.get(writerKey) ?? null;
    const sessionState = sessionKey ? state.sessions.get(sessionKey) ?? null : null;
    const decision = evaluatePlaybackReportDecision({ report: fullReport, existing, writer, sessionState });
    if (decision.upsertRow) {
      await repo.upsertPlaybackProgress!(decision.upsertRow);
    }
    signal?.throwIfAborted();
    if (decision.retirePreviousSession && writer?.sessionId) {
      const prevKey = JSON.stringify([writerKey, writer.source, writer.sessionId]);
      const prev = state.sessions.get(prevKey);
      if (prev) state.sessions.set(prevKey, { ...prev, retired: true, updatedAt: fullReport.now });
    }
    if (decision.retirePendingSessions) {
      const incomingSource = decision.nextWriter?.source ?? fullReport.source;
      const incomingSessionId = decision.nextWriter?.sessionId ?? "";
      for (const [k, s] of state.sessions) {
        if (
          s.accountId === wkey.accountId &&
          s.mediaNamespace === wkey.mediaNamespace &&
          s.tmdbId === wkey.tmdbId &&
          s.seasonNumber === wkey.seasonNumber &&
          s.episodeNumber === wkey.episodeNumber &&
          !s.retired &&
          s.generation === 0 &&
          !(s.source === incomingSource && s.sessionId === incomingSessionId)
        ) {
          state.sessions.set(k, { ...s, retired: true, updatedAt: fullReport.now });
        }
      }
    }
    if (decision.nextSession && sessionKey) state.sessions.set(sessionKey, decision.nextSession);
    if (decision.nextWriter) state.writers.set(writerKey, decision.nextWriter);
    return decision.result;
  });
}
