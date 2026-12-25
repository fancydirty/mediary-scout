import type { PlaybackProgress } from "./domain.js";
import type { WorkflowRepository } from "./repository.js";
import {
  computeResumeFloorSeconds, hasReachedWatchedThreshold, PLAYBACK_MIN_TRACKED_DURATION_SECONDS,
  PLAYBACK_RESUME_MIN_SECONDS, PLAYBACK_TICKS_PER_SECOND as TICKS,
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
type Report = {
  item: Item;
  source: "web" | "emby";
  event: "timeupdate" | "pause" | "seek" | "close" | "ended" | "stopped" | "mark";
  positionSeconds: number;
  durationSeconds: number;
  played?: boolean | undefined;
  session?: string | undefined;
  order?: number | undefined;
  now?: string;
  signal?: AbortSignal | undefined;
};
type Watermark = { order: number | undefined; terminal: boolean; resumed: boolean };
type Result = {
  row: PlaybackProgress | null;
  ignored?: "stale" | "below_floor";
  wake: boolean;
};

// A mounted partition's signal is unique even after leave/rejoin. Keep clocks
// local to its lifetime and serialize read/modify/write, including title toggles.
type PlaybackPartitions = WeakMap<object, {
  pending: Map<string, Promise<unknown>>;
  clocks: Map<string, Watermark>;
}>;
// Next may bundle the Web and Emby handlers separately in one server.
const registry = Symbol.for("mediary.playback.reports");
const server = globalThis as typeof globalThis & { [registry]?: PlaybackPartitions };
const partitions: PlaybackPartitions = server[registry] ??= new WeakMap();
function partition(owner: object) {
  let state = partitions.get(owner);
  if (!state) {
    state = { pending: new Map(), clocks: new Map() };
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

export function writePlaybackReport(repo: WorkflowRepository, report: Report): Promise<Result> {
  const { item, signal, session, order, source, event } = report;
  const owner = signal ?? repo;
  return withPlaybackTitle(owner, item, async () => {
    signal?.throwIfAborted();
    const { clocks } = partition(owner);
    const { accountId, mediaType, tmdbId, seasonNumber, episodeNumber } = item;
    const key = session && JSON.stringify([source, accountId, mediaType === "movie" ? "movie" : "tv",
      tmdbId, seasonNumber, episodeNumber, session]);
    const last = key ? clocks.get(key) : undefined;
    const existing = repo.getPlaybackProgress ? await repo.getPlaybackProgress(item)
      : (await repo.listPlaybackProgress?.(accountId, { tmdbId, mediaType }))?.find(row =>
        row.seasonNumber === seasonNumber && row.episodeNumber === episodeNumber) ?? null;
    signal?.throwIfAborted();
    if (last?.terminal || (order !== undefined && last?.order !== undefined && order <= last.order)) {
      return { row: existing, ignored: "stale", wake: false };
    }

    // Publish the watermark only after a successful write (or a deliberate
    // no-op). Retrying a failed POST with the same clock must still work.
    const remember = (resumed: boolean, terminal: boolean) => {
      if (!key) return;
      clocks.delete(key);
      clocks.set(key, { order: order ?? last?.order, resumed, terminal });
      if (clocks.size > 1000) clocks.delete(clocks.keys().next().value!);
    };
    const durationTicks = Math.round(report.durationSeconds * TICKS) || existing?.durationTicks || 0;
    const duration = durationTicks / TICKS;
    const position = duration > 0 ? Math.min(report.positionSeconds, duration) : report.positionSeconds;
    // Dividing integer Emby ticks twice can put exact 90% one ULP below
    // the threshold (e.g. 937.8 / 1042). This adjustment is far below a tick.
    const reachedEnd = event === "ended" || hasReachedWatchedThreshold(position + position * Number.EPSILON, duration);
    const played = report.played ?? reachedEnd;
    const shortClip = duration > 0 && duration <= PLAYBACK_MIN_TRACKED_DURATION_SECONDS;
    const inRewatchCycle = Boolean(
      existing && !existing.played && existing.playCount > 0 && existing.positionTicks >= PLAYBACK_RESUME_MIN_SECONDS * TICKS,
    );
    const sameResumedSession = Boolean(key && last?.resumed);
    const rewatch = (existing?.played && event !== "close") ||
      (inRewatchCycle && (sameResumedSession || (source === "web" && event === "seek") || position * TICKS >= existing!.positionTicks));
    const floor = rewatch ? PLAYBACK_RESUME_MIN_SECONDS : computeResumeFloorSeconds(duration);
    const restart = source === "web" && event === "seek" && !existing?.played && !!existing?.positionTicks && position < floor;
    const stopped = source === "emby" && event === "stopped";
    if (report.played === undefined && !reachedEnd && !restart &&
        (shortClip || position < floor || (existing?.played && event === "close"))) {
      // Emby can send the runtime only at startup. Keep that information
      // without manufacturing a viewing date or a household revision.
      const isEmptyPlaceholder = Boolean(
        existing && !existing.lastPlayedAt && !existing.played && existing.positionTicks === 0 && existing.durationTicks === 0,
      );
      if (source === "emby" && durationTicks > 0 && (!existing || isEmptyPlaceholder)) {
        await repo.upsertPlaybackProgress!({ ...item, positionTicks: 0, durationTicks,
          played: false, playCount: 0, lastPlayedAt: "" });
      }
      remember(last?.resumed ?? false, stopped);
      return { row: existing, ignored: "below_floor", wake: false };
    }

    const row: PlaybackProgress = {
      ...item, durationTicks, played, positionTicks: played || restart || event === "mark" ? 0 : Math.round(position * TICKS),
      playCount: (existing?.playCount ?? 0) + Number(played && !existing?.played),
      lastPlayedAt: report.now ?? new Date().toISOString(),
    };
    await repo.upsertPlaybackProgress!(row);
    signal?.throwIfAborted();
    const resumed = !row.played && row.positionTicks > 0;
    const firstResume = resumed && (!existing?.positionTicks || existing.played || (!!key && !last?.resumed));
    remember(resumed, stopped || (source === "emby" && event === "ended"));
    return { row, wake: firstResume || event !== "timeupdate" || (!!existing?.played !== played) };
  });
}
