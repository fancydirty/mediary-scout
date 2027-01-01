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
export type PlaybackReportEvent = "start" | "timeupdate" | "pause" | "seek" | "close" | "ended" | "stopped" | "mark";
export type PlaybackReportSource = "web" | "emby";
export type PlaybackEpisodeMark = Title & {
  mediaType: "tv" | "anime";
  targets: ReadonlyArray<Pick<Item, "seasonNumber" | "episodeNumber">>;
  signal?: AbortSignal | undefined;
  source: PlaybackReportSource;
  played: boolean;
  now: string;
};

/** One generation change per episode, even if a catalog lists several copies. */
export function distinctPlaybackEpisodes(targets: PlaybackEpisodeMark["targets"]) {
  const episodes = new Map<string, { seasonNumber: number; episodeNumber: number }>();
  for (const { seasonNumber, episodeNumber } of targets) {
    if (!Number.isSafeInteger(seasonNumber) || seasonNumber < 0 ||
        !Number.isSafeInteger(episodeNumber) || episodeNumber < 1) {
      throw new Error("Invalid playback episode");
    }
    episodes.set(`${seasonNumber}:${episodeNumber}`, { seasonNumber, episodeNumber });
  }
  return [...episodes.values()];
}

export type PlaybackReportWriteInput = {
  item: Item;
  source: PlaybackReportSource;
  event: PlaybackReportEvent;
  positionSeconds: number;
  durationSeconds: number;
  played?: boolean | undefined;
  paused?: boolean | undefined;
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
  runtimeUpdated?: true;
  wake: boolean;
};
export type PlaybackReportDecision = {
  result: PlaybackReportResult;
  upsertRow?: PlaybackProgress;
  nextWriter?: PlaybackWriterRecord;
  nextSession?: PlaybackWriterSessionRecord;
  retiredSession?: PlaybackWriterSessionRecord;
  /** Retire all generation-zero candidates before upserting nextSession.
   * A mark has no successor, even when the previous probe was anonymous. */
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

/** Empty is the anonymous Emby stream, distinct from an untracked Web
 * beacon. The session table already scopes it by account, item and source. */
export function playbackReportSessionId(report: PlaybackReportWriteInput): string | undefined {
  return report.session?.trim() || (report.source === "emby" ? "" : undefined);
}

type SavedPlayback = Pick<PlaybackProgress, "played" | "positionTicks" | "durationTicks" | "lastPlayedAt"> & {
  event?: PlaybackReportEvent;
  order?: number | null;
  restartFromTicks?: number;
  restartTargetTicks?: number;
};

function savedPlayback(writer: PlaybackWriterRecord): SavedPlayback | null {
  if (!writer.lastReceiptJson) return null;
  try { return JSON.parse(writer.lastReceiptJson) as SavedPlayback; }
  catch { return null; }
}

// Anonymous writers created before session persistence do not have a row
// to update. Record their retirement in the same transaction as the takeover.
function retireWriter(writer: PlaybackWriterRecord, now: string): PlaybackWriterSessionRecord {
  const { lastReceiptJson: _receipt, ...session } = writer;
  return { ...session, retired: true, updatedAt: now };
}

export function evaluatePlaybackReportDecision(input: {
  report: PlaybackReportWriteInput;
  existing: PlaybackProgress | null;
  writer: PlaybackWriterRecord | null;
  sessionState: PlaybackWriterSessionRecord | null;
}): PlaybackReportDecision {
  const { report, existing, writer } = input;
  const { source, event, order, now } = report;
  const item = report.item;
  const wkey = normalizePlaybackWriterKey(item);
  const session = playbackReportSessionId(report);
  const isClosingEvent = event === "close" || event === "stopped";
  const isStopped = source === "emby" && event === "stopped";
  const isManualMark = event === "mark";

  const durationTicks = Math.round(report.durationSeconds * TICKS) || existing?.durationTicks || 0;
  const duration = durationTicks / TICKS;
  const position = duration > 0 ? Math.min(report.positionSeconds, duration) : report.positionSeconds;
  const positionTicksCandidate = Number.isFinite(position) && position >= 0 ? Math.round(position * TICKS) : NaN;
  const reachedThreshold =
    durationTicks > 0 && Number.isSafeInteger(positionTicksCandidate) && Number.isSafeInteger(durationTicks)
      ? hasReachedWatchedThresholdTicks(BigInt(positionTicksCandidate), BigInt(durationTicks))
      : hasReachedWatchedThreshold(position, duration);
  const reachedEnd = event === "ended" || reachedThreshold;
  const played = report.played ?? reachedEnd;
  const shortClip = duration > 0 && duration <= PLAYBACK_MIN_TRACKED_DURATION_SECONDS;
  // Unified floor across first viewing and natural rewatch (no 15s playCount>0 exception).
  const floor = computeResumeFloorSeconds(duration);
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
      ...(writer?.sessionId ? { retiredSession: retireWriter(writer, now) } : {}),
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

  const emby = source === "emby";
  const anonymous = emby && session === "";
  const sessionId = session ?? "";
  const sameSlot = writer?.source === source && writer.sessionId === sessionId;
  const previous = input.sessionState;
  const start = emby && event === "start";
  const replaced = previous && (previous.retired || (previous.generation > 0 &&
    (!sameSlot || previous.generation !== writer.generation)));
  // Anonymous clients reuse a slot. A new Playing can register a candidate
  // there. A named retired id can never return.
  // A manual mark can supersede a formerly active anonymous stream. Its
  // next unnumbered running clock must start below the floor. A retired
  // candidate, by contrast, always needs a new Playing.
  const newClock = sameSlot && !previous?.retired && event === "timeupdate" && order === undefined &&
    position > 0 && position < floor && !shortClip;
  if (replaced && !(anonymous && (start || newClock))) return stale();
  const sessionState = replaced ? null : previous;
  // Before anonymous sessions were persisted, completed streams and manual
  // marks shared a slot. Match the receipt even if Progress itself crossed
  // the watched threshold, preserving whether that stream was still live.
  const clearedResume = writer?.source === "emby" && writer.resumed && existing?.positionTicks === 0 && !existing.played;
  const saved = clearedResume || (sameSlot && (order !== undefined || (anonymous && !previous))) ? savedPlayback(writer) : null;
  const legacyWatched = saved?.played && existing?.played && saved.lastPlayedAt === writer?.updatedAt &&
    saved.lastPlayedAt === existing.lastPlayedAt && saved.positionTicks === existing.positionTicks &&
    (saved.durationTicks === existing.durationTicks || (saved.durationTicks === 0 && existing.durationTicks > 0)) &&
    saved.event && saved.event !== "mark";
  const legacy = anonymous && sameSlot && !previous && (writer.resumed || writer.lastOrder !== null || legacyWatched)
    ? writer : null;
  const stream = sessionState ?? legacy;
  const isCurrentWriter = sameSlot && (!anonymous || stream?.generation === writer.generation);
  const competing = !!writer && writer.generation > 0 && !isCurrentWriter;
  const active = isCurrentWriter && writer.generation > 0 && !writer.terminal;
  // Clearing the public checkpoint must not turn delayed reports into
  // forward progress. Only the owner's running clock starts from zero.
  const comparisonTicks = clearedResume && !(isCurrentWriter && event === "timeupdate")
    ? saved?.restartFromTicks ?? 0 : existing?.positionTicks ?? 0;
  const echoesRestart = clearedResume && comparisonTicks > 0 && positionTicksCandidate === comparisonTicks;
  const rewind = positionTicksCandidate < comparisonTicks || echoesRestart;
  // An explicit seek by a live Emby writer clears the checkpoint just
  // like Web. A reused stopped id or an unconfirmed probe cannot clear it.
  const restart = event === "seek" && (!emby || (active && !shortClip)) && !existing?.played &&
    !!existing?.positionTicks && report.positionSeconds >= 0 && report.positionSeconds < floor;
  const belowFloor =
    report.played === undefined &&
    !reachedEnd &&
    !restart &&
    (shortClip || position < floor || (Boolean(existing?.played) && isClosingEvent));
  if (isCurrentWriter && session && order !== undefined && order === sessionState?.lastOrder &&
      sessionState.terminal === isTerminalEvent && saved && existing) {
    // A retry has the original seek target, but the saved row is already zero.
    const incomingPosTicks = played || restart || saved.restartTargetTicks !== undefined ? 0 : positionTicksCandidate;
    if (
      // Legacy receipts omitted the field. New unnumbered receipts store null.
      (saved.order === order || saved.order === undefined) &&
      (saved.event === undefined || saved.event === event) &&
      (saved.restartTargetTicks === undefined || saved.restartTargetTicks === positionTicksCandidate) &&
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
  const freshAnonymousStart = anonymous && start && stream?.terminal;
  const lastOrder = freshAnonymousStart ? null : stream?.lastOrder ?? (isCurrentWriter ? writer.lastOrder : null);
  if (order !== undefined && lastOrder !== null && order <= lastOrder) return stale();
  if (session && writer && !isCurrentWriter && event === "close") return stale();
  // At generation zero, resumed records evidence of playback (Playing
  // or a moving clock). A zero tick records order only, never a stop.
  const pendingAnonymous = anonymous && sessionState?.generation === 0 && sessionState.resumed && !sessionState.terminal;
  const protectedMark = anonymous && isTerminalEvent && sameSlot && writer.terminal &&
    !isCurrentWriter && !pendingAnonymous;

  // A legacy beacon cannot take another writer's checkpoint. For Emby,
  // persist rejected probes in the session table so takeover retires them.
  const forwardCandidate = pendingAnonymous && !existing?.played && !belowFloor &&
    positionTicksCandidate > comparisonTicks;
  // An Emby sequence orders packets inside its own stream only. It cannot
  // grant an anonymous sender authority over a named writer.
  const unbound = !session && (emby || order === undefined);
  const blockedClose = unbound && writer && writer.generation > 0 && !forwardCandidate &&
    (isClosingEvent || event === "ended") && (!sameSlot || writer.terminal) &&
    !(anonymous && sameSlot && stream);
  const anonymousRewatch = pendingAnonymous && existing?.played && event === "timeupdate" && !played;
  // A sessionless, unordered Web seek to zero is not the owning writer's
  // explicit restart. It must not erase a named writer's checkpoint.
  // Sync invalidation can leave an empty terminal writer instead of no row.
  const importedResume = !!existing?.positionTicks &&
    (!writer || (!writer.sessionId && writer.terminal && !writer.resumed));
  // A watched mark or synced row can occupy the empty slot without a
  // live player. Only an armed clock may rewatch it anonymously.
  const protectedWatch = !!existing?.played && (!isCurrentWriter || (!emby && writer.terminal));
  const foreignCheckpoint = importedResume || protectedWatch || (writer && !sameSlot && (!writer.terminal || writer.resumed));
  const blockedRewind = unbound && foreignCheckpoint && existing &&
    !anonymousRewatch && !start && !isClosingEvent && !belowFloor &&
    (restart || (existing.played && !played) ||
      (comparisonTicks > 0 && ((!emby && event === "seek" && played) ||
        (!reachedEnd && rewind))));
  if (!emby && (blockedClose || blockedRewind)) return stale();

  const running = event === "timeupdate";
  const advances = emby && !start && !belowFloor && !existing?.played &&
    positionTicksCandidate > comparisonTicks;
  const newer = isCurrentWriter && order !== undefined && lastOrder !== null;
  const closedResume = emby && isCurrentWriter && writer.terminal && writer.resumed;
  const regressingStop = isStopped && !newer && rewind && (!belowFloor || (active && positionTicksCandidate > 0));
  // A reopened but unconfirmed writer keeps its old checkpoint on a
  // sub-floor seek. Only its first qualified tick may rewind.
  // An explicit later seek on the closed writer can replace a missing
  // Playing. An unordered packet still needs a live session.
  const orderedSeek = closedResume && newer && event === "seek" && !shortClip && !played && stream?.resumed;
  const openResume = emby && isCurrentWriter && writer.resumed && (!stream?.terminal || orderedSeek);
  const afterSeek = openResume && sessionState?.resumed === false;
  const closingSeek = afterSeek && isStopped && rewind && !echoesRestart;
  const regressingTick = emby && isCurrentWriter && !newer && !belowFloor &&
    ((running && !afterSeek) || event === "pause") && rewind;
  // A stop after an unconfirmed restart closes that probe, even if it
  // cannot replace the checkpoint. Only active writers ignore late stops.
  const closeProbe = closedResume && !stream?.terminal && isStopped;
  if (isCurrentWriter && order === undefined && !closingSeek && !closeProbe && (regressingStop || regressingTick)) return stale();

  // A stopped stream can advance without Playing. A watched one first
  // needs a running clock or explicit start, then a qualified running tick.
  const arm = start || orderedSeek || (emby && isCurrentWriter && !!existing?.played && running &&
    !shortClip && position > 0 && position < floor);
  // A live player may report explicit EOF without a position. A closed
  // checkpoint requires a forward clock or actual threshold evidence.
  const confirmedEnd = newer && !existing?.played && (running || isTerminalEvent) && reachedThreshold &&
    positionTicksCandidate === existing?.positionTicks && (!existing.durationTicks || existing.durationTicks === durationTicks);
  // A short first trial may leave a terminal candidate but no checkpoint.
  // No writer can be displaced in this case.
  const unclaimed = !writer && !existing?.positionTicks && !existing?.played;
  const continuation = (isCurrentWriter || unclaimed) && advances && (running || isTerminalEvent);
  const keepTerminal = emby && stream?.terminal && !arm && !continuation && !confirmedEnd;
  const movingProbe = running && belowFloor && position > 0 && !shortClip;
  const learnedRuntime = durationTicks > 0 && !existing?.durationTicks && movingProbe;
  if (keepTerminal && order === undefined && !learnedRuntime) return stale();
  // A delayed clock still in the credits must not grant seek authority.
  const rejectedRewatch = emby && existing?.played &&
    (event === "pause" || (!active && played) || (!played && !running && !(active && event === "seek")));
  const rejectedPause = emby && event === "pause" && !active &&
    (stream?.terminal || competing || existing?.played || comparisonTicks);
  const protectedResume = competing || importedResume;
  const movingSeek = openResume && report.paused === false && advances;
  const rejectedSeek = emby && event === "seek" &&
    (protectedResume || (!active && (existing?.played || (played && !movingSeek))));
  const qualifiesAfterSeek = afterSeek && !belowFloor && (running || (isStopped && position > 0));
  const awaitingResume = closedResume && !qualifiesAfterSeek && (running || isTerminalEvent) && !advances && !confirmedEnd;
  const afterStopOrReset = writer?.terminal && (writer.resumed || (!existing?.positionTicks && !existing?.played));
  const registeredAfterStop = !!session && sessionState?.generation === 0 && sessionState.resumed &&
    !sessionState.terminal && afterStopOrReset;
  const conflictingEnd = emby && event === "ended" && protectedResume && !advances && !registeredAfterStop;
  const recordStopOnly = isStopped && !advances && !closingSeek && (!isCurrentWriter || regressingStop);

  if (start || belowFloor || keepTerminal || protectedMark || rejectedRewatch || rejectedPause || rejectedSeek ||
      awaitingResume || conflictingEnd || recordStopOnly || regressingTick || blockedClose || blockedRewind) {
    // Register candidates but keep the checkpoint and its recency intact.
    // A newly supplied runtime is useful even before the first running tick.
    let upsertRow: PlaybackProgress | undefined;
    if (emby && durationTicks > 0 && !existing?.durationTicks) {
      if (!existing) {
        upsertRow = { ...item, seasonNumber: wkey.seasonNumber, episodeNumber: wkey.episodeNumber,
          positionTicks: 0, durationTicks, played: false, playCount: 0, lastPlayedAt: "" };
      } else if ((!existing.lastPlayedAt || start || movingProbe) && existing.positionTicks <= durationTicks) {
        upsertRow = { ...existing, durationTicks };
      }
    }
    const nextOrder = order ?? lastOrder;
    const staleStop = isCurrentWriter && !closingSeek && !closeProbe && regressingStop;
    const clockProbe = movingProbe && !stream?.terminal;
    const terminal = !!keepTerminal || (isTerminalEvent && !staleStop);
    let resumed = stream?.resumed ?? false;
    if (emby && !isCurrentWriter) {
      // A named candidate receives EOF authority only at registration after
      // an unfinished stop or reset. A later stop cannot promote an old probe.
      const registered = start ? anonymous || afterStopOrReset
        : sessionState?.resumed && !sessionState.terminal;
      resumed = !terminal && (!!registered || (anonymous && clockProbe));
    }
    // Closing a probe denies unordered seeks. Keep eligibility for a newer
    // ordered seek to the unfinished item, independent of retry receipts.
    if (terminal && isCurrentWriter) {
      // A pause can supply missing duration evidence about the saved
      // position. Its own (possibly delayed) position is not that evidence.
      const atEnd = event === "pause" && !existing?.durationTicks && !!existing?.positionTicks &&
        hasReachedWatchedThreshold(existing.positionTicks / TICKS, duration);
      resumed = writer.resumed && !atEnd && (isTerminalEvent || resumed);
    }
    if (start && stream?.terminal && isCurrentWriter) resumed = writer.resumed;
    if (openResume && event === "seek" && !shortClip && belowFloor) resumed = false;
    const nextSession: PlaybackWriterSessionRecord | undefined = session === undefined ? undefined : {
      ...wkey, source, sessionId, generation: stream?.generation ?? 0,
      lastOrder: nextOrder, terminal, resumed, retired: false, updatedAt: now,
    };
    let nextWriter: PlaybackWriterRecord | undefined;
    if (isCurrentWriter && nextSession) {
      // Keep writer authority separate from retry deduplication. An ignored
      // pause can move the watermark but cannot revoke an active seek.
      const closed = writer.terminal || terminal || (arm && !!existing?.played);
      if (closed !== writer.terminal || nextOrder !== writer.lastOrder || upsertRow) {
        nextWriter = { ...writer, lastOrder: nextOrder, terminal: closed,
          lastReceiptJson: clearedResume ? writer.lastReceiptJson : null, updatedAt: now };
      }
    }
    return {
      result: { row: existing, ignored: belowFloor ? "below_floor" : "stale", wake: false,
        ...(upsertRow ? { runtimeUpdated: true } : {}) },
      ...(upsertRow ? { upsertRow } : {}),
      ...(nextSession ? { nextSession } : {}),
      ...(nextWriter ? { nextWriter } : {}),
    };
  }

  const row: PlaybackProgress = {
    ...item, seasonNumber: wkey.seasonNumber, episodeNumber: wkey.episodeNumber,
    durationTicks, played, positionTicks: played || restart ? 0 : positionTicksCandidate,
    playCount: (existing?.playCount ?? 0) + Number(played && !existing?.played),
    lastPlayedAt: now,
  };
  const takeover = !isCurrentWriter || session === undefined;
  const generation = takeover ? (writer?.generation ?? 0) + 1 : writer.generation;
  const resumed = !row.played && row.positionTicks > 0;
  const firstResume = resumed && (!existing?.positionTicks || existing.played ||
    (session !== undefined && (takeover || !stream?.resumed || stream.terminal || (emby && isCurrentWriter && writer.terminal))));
  const checkpoint = {
    ...wkey, source, sessionId, generation, lastOrder: order ?? (session === undefined ? null : lastOrder),
    terminal: isTerminalEvent, resumed, updatedAt: now,
  };
  return {
    result: { row, wake: firstResume || (advances && order === undefined) || event !== "timeupdate" || Boolean(existing?.played) !== played },
    upsertRow: row,
    ...(takeover && writer && !sameSlot && (writer.sessionId ||
      (writer.source === "emby" && savedPlayback(writer)?.event !== "mark"))
      ? { retiredSession: retireWriter(writer, now) } : {}),
    retirePendingSessions: takeover || !!closedResume,
    ...(session !== undefined ? { nextSession: { ...checkpoint, retired: false } } : {}),
    nextWriter: {
      ...checkpoint,
      // The writer still owns an unfinished stream. Its session waits for
      // the next qualifying clock rather than carrying a resume position.
      resumed: resumed || (emby && restart),
      lastReceiptJson: JSON.stringify({
        played: row.played, positionTicks: row.positionTicks, durationTicks: row.durationTicks,
        playCount: row.playCount, lastPlayedAt: row.lastPlayedAt, event, order: order ?? null,
        ...(restart ? { restartFromTicks: existing.positionTicks, restartTargetTicks: positionTicksCandidate } : {}),
      }),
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
      paused: report.paused,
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
    const session = playbackReportSessionId(fullReport);
    const sessionKey = session === undefined ? null : JSON.stringify([writerKey, fullReport.source, session]);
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
    if (decision.retirePendingSessions) {
      for (const [k, s] of state.sessions) {
        if (
          s.accountId === wkey.accountId &&
          s.mediaNamespace === wkey.mediaNamespace &&
          s.tmdbId === wkey.tmdbId &&
          s.seasonNumber === wkey.seasonNumber &&
          s.episodeNumber === wkey.episodeNumber &&
          !s.retired &&
          s.generation === 0
        ) {
          state.sessions.set(k, { ...s, retired: true, updatedAt: fullReport.now });
        }
      }
    }
    for (const s of [decision.retiredSession, decision.nextSession]) {
      if (s) state.sessions.set(JSON.stringify([writerKey, s.source, s.sessionId]), { ...s });
    }
    if (decision.nextWriter) state.writers.set(writerKey, decision.nextWriter);
    return decision.result;
  });
}
