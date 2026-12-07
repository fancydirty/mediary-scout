/**
 * Historical library backfill for Virtual Emby (`episode_copies`).
 *
 * Mediary Scout introduced per-copy inventory rows (`episode_copies`) after many
 * users already had dozens or hundreds of movies/seasons stored across their
 * connected drives (`tracked_seasons.storageDirectoryId` + `episode_states.obtained`).
 * Virtual Emby reads playable file IDs from `episode_copies` (with `verifiedFileIds`
 * fallback), so legacy tracked seasons with empty `verifiedFileIds` stay invisible
 * until their existing `storageDirectoryId` folders are indexed once.
 *
 * Invariants:
 *  1. Read-only against cloud drives (`executor.listVideoFiles` only — never mutates
 *     drive files or folders).
 *  2. Respects Intent/Inventory decoupling: NEVER overwrites existing `episode_copies`
 *     rows and NEVER resurrects `file_status = "missing_on_drive"` tombstones.
 *  3. Parallel across distinct drives, strictly sequential within each drive with
 *     gentle pacing so cloud drive rate limits are respected.
 *  4. Fast-stops a single drive on auth errors (`isStorageAuthError`) without
 *     aborting sibling drives.
 */

import type { ConnectedStorage } from "./account-credentials.js";
import type { EpisodeCopy } from "./domain.js";
import type { StorageExecutor } from "./ports.js";
import type { TrackedSeasonState, WorkflowRepository } from "./repository.js";
import {
  assignSeasonDirectoryFiles,
  filterOutTinySamples,
  isExtraOrTrailerFileName,
  sortVideosDesc,
} from "./runner-v2.js";
import { isBrandStorageAuthError } from "./storage-auth-error.js";

const DEFAULT_PER_DRIVE_DELAY_MS = 150;
const BACKFILL_RUN_ID = "virtual_emby_backfill";

export interface VirtualEmbyUnindexedCounts {
  unindexedSeasons: number;
  unindexedMovies: number;
  unindexedSeriesSeasons: number;
}

export interface VirtualEmbyBackfillProgress {
  totalSeasons: number;
  scannedSeasons: number;
  indexedSeasons: number;
  indexedEpisodes: number;
  skippedEmptySeasons: number;
  failedSeasons: number;
  errors: string[];
}

export interface VirtualEmbyBackfillResult extends VirtualEmbyBackfillProgress {
  cancelled: boolean;
  durationMs: number;
}

interface CandidateSeason {
  state: TrackedSeasonState;
  storage: ConnectedStorage;
  /** Episode codes that already have ANY valid `present` copy OR `missing_on_drive` tombstone
   *  on `(state.season.id, storage.id)`. Never overwritten or resurrected. */
  existingCodes: Set<string>;
  /** Existing valid `present` file IDs per episode code so already-indexed files are never
   *  reused by season-level fallback, and drifted directories disable fallback safely. */
  existingPresentCopies: Array<{ episodeCode: string; fileIds: string[] }>;
  /** True when this `(season, storage)` has any `missing_on_drive` tombstone; disables
   *  unmapped positional fallback so a re-uploaded opaque file never resurrects a tombstone. */
  hasMissingOnDriveTombstone: boolean;
}

function selectCandidateSeasons(
  allStates: readonly TrackedSeasonState[],
  storages: readonly ConnectedStorage[],
  existingCopies: readonly EpisodeCopy[],
): CandidateSeason[] {
  const activeStorageById = new Map<string, ConnectedStorage>();
  for (const s of storages) {
    if (s.status === "active") {
      activeStorageById.set(s.id, s);
    }
  }

  const eligible: Array<{ state: TrackedSeasonState; storage: ConnectedStorage }> = [];
  for (const state of allStates) {
    if (!state.connectedStorageId) continue;
    const storage = activeStorageById.get(state.connectedStorageId);
    if (!storage) continue;
    if (!state.season.storageDirectoryId.trim()) continue;
    const hasObtained =
      state.episodes.some((ep) => ep.obtained) ||
      (state.title.type === "movie" && state.season.status === "completed");
    if (!hasObtained) continue;
    eligible.push({ state, storage });
  }
  if (eligible.length === 0) return [];

  // Index existing copies by (trackedSeasonId, storageId) -> Set<episodeCode>
  // Note: includes valid `present` rows and ALL `missing_on_drive` tombstones (so tombstones
  // are never resurrected), while treating `present` rows with empty `fileIds` (`[]`) as
  // unindexed so backfill can automatically repair them.
  const existingCodesBySeasonStorage = new Map<string, Set<string>>();
  const existingPresentBySeasonStorage = new Map<string, Array<{ episodeCode: string; fileIds: string[] }>>();
  const tombstoneKeys = new Set<string>();
  for (const copy of existingCopies) {
    if (copy.fileStatus !== "missing_on_drive" && copy.fileIds.length === 0) {
      continue;
    }
    const key = `${copy.trackedSeasonId}::${copy.storageId}`;
    let set = existingCodesBySeasonStorage.get(key);
    if (!set) {
      set = new Set<string>();
      existingCodesBySeasonStorage.set(key, set);
    }
    set.add(copy.episodeCode);
    if (copy.fileStatus === "missing_on_drive") {
      tombstoneKeys.add(key);
    } else {
      let list = existingPresentBySeasonStorage.get(key);
      if (!list) {
        list = [];
        existingPresentBySeasonStorage.set(key, list);
      }
      list.push({ episodeCode: copy.episodeCode, fileIds: [...copy.fileIds] });
    }
  }

  const candidates: CandidateSeason[] = [];
  for (const { state, storage } of eligible) {
    const key = `${state.season.id}::${storage.id}`;
    const existingCodes = existingCodesBySeasonStorage.get(key) ?? new Set<string>();
    const existingPresentCopies = existingPresentBySeasonStorage.get(key) ?? [];
    const hasMissingOnDriveTombstone = tombstoneKeys.has(key);
    if (state.title.type === "movie") {
      // Movie needs backfill only when this (season, storage) has NO episode_copies row at all.
      if (existingCodes.size === 0) {
        candidates.push({ state, storage, existingCodes, existingPresentCopies, hasMissingOnDriveTombstone });
      }
      continue;
    }
    const hasUnindexedObtained = state.episodes.some(
      (ep) => ep.obtained && !existingCodes.has(ep.episodeCode),
    );
    if (hasUnindexedObtained) {
      candidates.push({ state, storage, existingCodes, existingPresentCopies, hasMissingOnDriveTombstone });
    }
  }
  return candidates;
}

/** Pure in-memory count of unindexed legacy seasons from already-loaded catalog data
 *  (zero extra DB queries when computed alongside `loadVirtualEmbyPlayableCounts`). */
export function countUnindexedSeasonsFromLoadedData(
  allStates: readonly TrackedSeasonState[],
  storages: readonly ConnectedStorage[],
  existingCopies: readonly EpisodeCopy[],
): VirtualEmbyUnindexedCounts {
  const candidates = selectCandidateSeasons(allStates, storages, existingCopies);
  let unindexedMovies = 0;
  let unindexedSeriesSeasons = 0;
  for (const c of candidates) {
    if (c.state.title.type === "movie") {
      unindexedMovies += 1;
    } else {
      unindexedSeriesSeasons += 1;
    }
  }
  return {
    unindexedSeasons: candidates.length,
    unindexedMovies,
    unindexedSeriesSeasons,
  };
}

async function loadCandidateSeasons(
  repository: WorkflowRepository,
  accountId: string,
): Promise<CandidateSeason[]> {
  const [allStates, storages] = await Promise.all([
    repository.listTrackedSeasonStates({ accountId, connectedStorageId: null }),
    repository.listConnectedStorages(accountId),
  ]);
  const activeStorageIds = new Set(storages.filter((s) => s.status === "active").map((s) => s.id));
  const distinctSeasonIds = [
    ...new Set(
      allStates
        .filter(
          (st) =>
            Boolean(st.connectedStorageId && activeStorageIds.has(st.connectedStorageId)) &&
            st.season.storageDirectoryId.trim().length > 0,
        )
        .map((st) => st.season.id),
    ),
  ];
  if (distinctSeasonIds.length === 0) return [];

  const existingCopies: EpisodeCopy[] = repository.listEpisodeCopiesForSeasons
    ? await repository.listEpisodeCopiesForSeasons(distinctSeasonIds)
    : repository.listEpisodeCopies
      ? (await Promise.all(distinctSeasonIds.map((id) => repository.listEpisodeCopies!(id)))).flat()
      : [];

  return selectCandidateSeasons(allStates, storages, existingCopies);
}

/** Fast DB-only count of legacy tracked seasons with a known `storageDirectoryId` on an active
 *  drive that have obtained episodes lacking `episode_copies` rows. */
export async function countUnindexedVirtualEmbySeasons(
  repository: WorkflowRepository,
  accountId: string,
): Promise<VirtualEmbyUnindexedCounts> {
  const candidates = await loadCandidateSeasons(repository, accountId);
  let unindexedMovies = 0;
  let unindexedSeriesSeasons = 0;
  for (const c of candidates) {
    if (c.state.title.type === "movie") {
      unindexedMovies += 1;
    } else {
      unindexedSeriesSeasons += 1;
    }
  }
  return {
    unindexedSeasons: candidates.length,
    unindexedMovies,
    unindexedSeriesSeasons,
  };
}

function buildCopiesFromDirectoryListing(
  candidate: CandidateSeason,
  videoFiles: readonly { id: string; name?: string; sizeBytes: number; episodeCode: string | null }[],
  nowIso: string,
): EpisodeCopy[] {
  if (videoFiles.length === 0) return [];
  const { state, storage, existingCodes, existingPresentCopies, hasMissingOnDriveTombstone } = candidate;
  const quality = state.season.qualityPreference?.trim() || null;

  if (state.title.type === "movie") {
    if (existingCodes.size > 0) return [];
    const featureCandidates = videoFiles.filter(
      (vf) => Boolean(vf.id) && Boolean(vf.name?.trim()) && !isExtraOrTrailerFileName(vf.name),
    );
    if (featureCandidates.length === 0) return [];
    const filtered = filterOutTinySamples(sortVideosDesc(featureCandidates));
    const primary = filtered[0];
    if (!primary?.id) return [];
    return [
      {
        trackedSeasonId: state.season.id,
        episodeCode: "S01E01",
        storageId: storage.id,
        fileIds: [primary.id],
        sizeBytes: Number.isFinite(primary.sizeBytes) && primary.sizeBytes > 0 ? primary.sizeBytes : null,
        quality,
        runId: BACKFILL_RUN_ID,
        recordedAt: nowIso,
        fileStatus: "present",
        verifiedAt: nowIso,
      },
    ];
  }

  // TV / Anime: map video files into episode codes using the canonical season-directory
  // resolver shared with live V2 landing, restricted strictly to obtained episodes lacking
  // valid existing copies so stray/unverified files and tombstones are never touched.
  const targetCodes = state.episodes
    .filter((ep) => ep.obtained && !existingCodes.has(ep.episodeCode))
    .map((ep) => ep.episodeCode);
  const knownSeasonCodes = new Set(state.episodes.map((ep) => ep.episodeCode));
  const listedIds = new Set(videoFiles.map((vf) => vf.id).filter(Boolean));
  const existingFileIds = new Set<string>();
  let allExistingPresentOnDrive = true;
  for (const copy of existingPresentCopies) {
    let anyFound = false;
    for (const fid of copy.fileIds) {
      existingFileIds.add(fid);
      if (listedIds.has(fid)) anyFound = true;
    }
    if (!anyFound) allExistingPresentOnDrive = false;
  }

  const filesByCode = assignSeasonDirectoryFiles({
    videoFiles,
    seasonNumber: state.season.seasonNumber,
    targetCodes,
    knownSeasonCodes,
    existingFileIds,
    allowFallback: !hasMissingOnDriveTombstone && allExistingPresentOnDrive,
    requireFileName: true,
  });

  const out: EpisodeCopy[] = [];
  for (const [episodeCode, files] of filesByCode.entries()) {
    const dedupIds = files.map((f) => f.id);
    if (dedupIds.length === 0) continue;
    let totalSize = 0;
    for (const f of files) {
      if (Number.isFinite(f.sizeBytes) && f.sizeBytes > 0) {
        totalSize += f.sizeBytes;
      }
    }
    out.push({
      trackedSeasonId: state.season.id,
      episodeCode,
      storageId: storage.id,
      fileIds: dedupIds,
      sizeBytes: totalSize > 0 ? totalSize : null,
      quality,
      runId: BACKFILL_RUN_ID,
      recordedAt: nowIso,
      fileStatus: "present",
      verifiedAt: nowIso,
    });
  }
  return out;
}

function delayWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Backfill `episode_copies` for legacy tracked seasons by listing each season's
 *  existing `storageDirectoryId` across active connected drives. */
export async function backfillVirtualEmbyCopies(input: {
  repository: WorkflowRepository;
  accountId: string;
  createExecutor: (storage: ConnectedStorage) => StorageExecutor;
  now?: () => Date;
  perDriveDelayMs?: number;
  onProgress?: (progress: VirtualEmbyBackfillProgress) => void;
  signal?: AbortSignal;
}): Promise<VirtualEmbyBackfillResult> {
  const startedMs = Date.now();
  const nowFn = input.now ?? (() => new Date());
  const perDriveDelayMs = input.perDriveDelayMs ?? DEFAULT_PER_DRIVE_DELAY_MS;
  const candidates = await loadCandidateSeasons(input.repository, input.accountId);

  const progress: VirtualEmbyBackfillProgress = {
    totalSeasons: candidates.length,
    scannedSeasons: 0,
    indexedSeasons: 0,
    indexedEpisodes: 0,
    skippedEmptySeasons: 0,
    failedSeasons: 0,
    errors: [],
  };
  const emitProgress = () => {
    input.onProgress?.({ ...progress, errors: [...progress.errors] });
  };
  emitProgress();

  if (candidates.length === 0) {
    return { ...progress, cancelled: Boolean(input.signal?.aborted), durationMs: Date.now() - startedMs };
  }

  let cancelled = false;
  // Group candidates by storageId so different drives scan in parallel while each
  // single drive lists directories strictly one by one.
  const byDrive = new Map<string, { storage: ConnectedStorage; items: CandidateSeason[] }>();
  for (const c of candidates) {
    let group = byDrive.get(c.storage.id);
    if (!group) {
      group = { storage: c.storage, items: [] };
      byDrive.set(c.storage.id, group);
    }
    group.items.push(c);
  }

  await Promise.all(
    [...byDrive.values()].map(async ({ storage, items }) => {
      const recordCancelledRemainder = (startIndex: number) => {
        cancelled = true;
        const remaining = items.length - startIndex;
        if (remaining > 0) {
          progress.failedSeasons += remaining;
          progress.scannedSeasons += remaining;
          progress.errors.push(
            `${storage.label || storage.provider}: 索引已取消，剩余 ${remaining} 个目录未处理`,
          );
          emitProgress();
        }
      };

      if (input.signal?.aborted) {
        recordCancelledRemainder(0);
        return;
      }

      let executor: StorageExecutor;
      try {
        executor = input.createExecutor(storage);
      } catch (error) {
        const msg = `${storage.label || storage.provider}: 无法初始化网盘客户端 (${error instanceof Error ? error.message : String(error)})`;
        progress.errors.push(msg);
        progress.failedSeasons += items.length;
        progress.scannedSeasons += items.length;
        emitProgress();
        return;
      }

      for (let i = 0; i < items.length; i += 1) {
        if (input.signal?.aborted) {
          recordCancelledRemainder(i);
          break;
        }
        const candidate = items[i]!;
        if (i > 0 && perDriveDelayMs > 0) {
          await delayWithAbort(perDriveDelayMs, input.signal);
          if (input.signal?.aborted) {
            recordCancelledRemainder(i);
            break;
          }
        }
        try {
          const videoFiles = await executor.listVideoFiles(candidate.state.season.storageDirectoryId);
          const nowIso = nowFn().toISOString();
          const newCopies = buildCopiesFromDirectoryListing(candidate, videoFiles, nowIso);
          if (newCopies.length > 0) {
            const inserted = await input.repository.insertEpisodeCopiesIfAbsent(newCopies);
            if (inserted > 0) {
              progress.indexedSeasons += 1;
              progress.indexedEpisodes += inserted;
            }
            // If inserted === 0 on a non-empty listing, another concurrent writer already
            // persisted those rows — do NOT misclassify as an empty directory.
          } else {
            progress.skippedEmptySeasons += 1;
          }
          progress.scannedSeasons += 1;
          emitProgress();
        } catch (error) {
          if (isBrandStorageAuthError(error)) {
            const remaining = items.length - i;
            progress.errors.push(
              `${storage.label || storage.provider}: 登录凭证已失效，已跳过剩余 ${remaining} 个目录`,
            );
            progress.failedSeasons += remaining;
            progress.scannedSeasons += remaining;
            emitProgress();
            break;
          }
          progress.failedSeasons += 1;
          progress.scannedSeasons += 1;
          if (progress.errors.length < 10) {
            progress.errors.push(
              `${candidate.state.title.title} (${storage.provider}): ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          emitProgress();
        }
      }
    }),
  );

  return {
    ...progress,
    cancelled,
    errors: [...progress.errors],
    durationMs: Date.now() - startedMs,
  };
}
