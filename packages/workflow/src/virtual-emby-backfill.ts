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
 *  1. Read-only against cloud drives (`executor.listTree` only — never mutates
 *     drive files or folders).
 *  2. Respects Intent/Inventory decoupling: NEVER overwrites existing `episode_copies`
 *     rows and NEVER resurrects `file_status = "missing_on_drive"` tombstones.
 *  3. Parallel across distinct drives, strictly sequential within each drive with
 *     gentle pacing so cloud drive rate limits are respected.
 *  4. Fast-stops a single drive on auth errors (`isStorageAuthError`) without
 *     aborting sibling drives.
 */

import type { ConnectedStorage } from "./account-credentials.js";
import type { EpisodeCopy, MediaType, PackageTreeFile } from "./domain.js";
import type { StorageExecutor } from "./ports.js";
import type { TrackedSeasonState, WorkflowRepository } from "./repository.js";
import {
  explicitSeasonEpisodeCode,
  getSubtitleFormatSpec,
  inferVideoContainerFromPath,
  isExtraOrTrailerPath,
  isSiblingOrSubtitleSubdir,
  MAX_VIRTUAL_EMBY_SUBTITLE_BYTES,
  videoStemMatchSuffix,
} from "./virtual-emby-subtitles.js";
import { verifyPlaybackIndexMappings, type PlaybackIndexDirectoryMapper, type PlaybackIndexDirectoryFile, type PlaybackIndexMapperInput } from "./playback-index-mapper.js";
import { isBrandStorageAuthError } from "./storage-auth-error.js";

const DEFAULT_PER_DRIVE_DELAY_MS = 150;
const MAX_CONCURRENT_MAPPER_CALLS = 2;
const MAX_MAPPER_CALLS = 120;
const MAIN_VIDEO_THRESHOLD_BYTES = 100 * 1024 * 1024;
const SAMPLE_FILTER_BYTES = 20 * 1024 * 1024;
const BACKFILL_RUN_ID = "virtual_emby_backfill";
const EXTRA_OR_TRAILER_RE =
  /(?:^|[\s._\-[\]()])(?:trailer|teaser|sample|featurette|behind[\s._-]*the[\s._-]*scenes|making[\s._-]*of|deleted[\s._-]*scenes?|bonus|extras?|preview|promo|ncop|nced)(?:$|[\s._\-[\]()])|(?:预告片?|花絮|片花|特辑|幕后|删减片段|彩蛋)/i;

function isExtraOrTrailerFileName(name: string | undefined): boolean {
  if (!name) return false;
  const stem = name.replace(/\.[A-Za-z0-9]+$/, "");
  return EXTRA_OR_TRAILER_RE.test(stem);
}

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
  failures: VirtualEmbyBackfillFailure[];
}

export interface VirtualEmbyBackfillFailure {
  title: string;
  seasonNumber: number | null;
  driveLabel: string;
  reasonCode: "auth_expired" | "directory_missing" | "naming_needs_model" | "mapper_limit" | "mapper_failed" | "list_failed" | "cancelled";
  reason: string;
}

export interface VirtualEmbyBackfillScope { tmdbId: number; mediaType: MediaType }

export interface VirtualEmbyBackfillResult extends VirtualEmbyBackfillProgress {
  cancelled: boolean;
  durationMs: number;
}

interface CandidateSeason {
  state: TrackedSeasonState;
  storage: ConnectedStorage;
  /** Episode codes that already have ANY `episode_copies` row (present OR missing_on_drive)
   *  on `(state.season.id, storage.id)`. Never overwritten or resurrected. */
  existingCodes: Set<string>;
  existingCopies: EpisodeCopy[];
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

  // Existing tombstones are excluded from candidates forever; present empty rows remain healable.
  const existingCodesBySeasonStorage = new Map<string, Set<string>>();
  for (const copy of existingCopies) {
    const key = `${copy.trackedSeasonId}::${copy.storageId}`;
    let set = existingCodesBySeasonStorage.get(key);
    if (!set) {
      set = new Set<string>();
      existingCodesBySeasonStorage.set(key, set);
    }
    if (copy.fileStatus === "missing_on_drive" || copy.fileIds.length > 0) set.add(copy.episodeCode);
  }

  const candidates: CandidateSeason[] = [];
  for (const { state, storage } of eligible) {
    const existingCodes =
      existingCodesBySeasonStorage.get(`${state.season.id}::${storage.id}`) ?? new Set<string>();
    if (state.title.type === "movie") {
      // A present empty movie row is healable; non-empty or tombstone rows stay authoritative.
      const movieCopies = existingCopies.filter((copy) => copy.trackedSeasonId === state.season.id && copy.storageId === storage.id);
      if (!movieCopies.some((copy) => copy.episodeCode === "S01E01" && (copy.fileStatus === "missing_on_drive" || copy.fileIds.length > 0))) {
        candidates.push({ state, storage, existingCodes, existingCopies: movieCopies });
      }
      continue;
    }
    const hasUnindexedObtained = state.episodes.some(
      (ep) => ep.obtained && !existingCodes.has(ep.episodeCode),
    );
    if (hasUnindexedObtained) {
      candidates.push({ state, storage, existingCodes, existingCopies: existingCopies.filter((copy) => copy.trackedSeasonId === state.season.id && copy.storageId === storage.id) });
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
  scope?: VirtualEmbyBackfillScope,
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
            st.season.storageDirectoryId.trim().length > 0 &&
            (!scope || (st.title.tmdbId === scope.tmdbId && st.title.type === scope.mediaType)),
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

  const selected = selectCandidateSeasons(allStates, storages, existingCopies);
  return scope ? selected.filter((candidate) => candidate.state.title.tmdbId === scope.tmdbId && candidate.state.title.type === scope.mediaType) : selected;
}

/** Fast DB-only count of legacy tracked seasons with a known `storageDirectoryId` on an active
 *  drive that have obtained episodes lacking `episode_copies` rows. */
export async function countUnindexedVirtualEmbySeasons(
  repository: WorkflowRepository,
  accountId: string,
  scope?: VirtualEmbyBackfillScope,
): Promise<VirtualEmbyUnindexedCounts> {
  const candidates = await loadCandidateSeasons(repository, accountId, scope);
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

function sortVideosDesc<T extends { id: string; sizeBytes: number }>(files: readonly T[]): T[] {
  return [...files].sort((a, b) => {
    const diff = (b.sizeBytes || 0) - (a.sizeBytes || 0);
    if (diff !== 0) return diff;
    return a.id.localeCompare(b.id);
  });
}

function filterOutTinySamples<T extends { id: string; sizeBytes: number }>(sortedDesc: readonly T[]): T[] {
  if (sortedDesc.length <= 1) return [...sortedDesc];
  const largestSize = sortedDesc[0]?.sizeBytes ?? 0;
  if (largestSize < MAIN_VIDEO_THRESHOLD_BYTES) {
    return [...sortedDesc];
  }
  const kept = sortedDesc.filter((f) => (f.sizeBytes || 0) >= SAMPLE_FILTER_BYTES);
  return kept.length > 0 ? kept : [sortedDesc[0]!];
}

function baseNameOfPath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function parentDirOfPath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/").replace(/^\/+/, "");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(0, idx) : "";
}

function stripExt(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return dot > 0 ? fileName.slice(0, dot) : fileName;
}

function addBoundFileIds(target: Set<string>, copies: readonly EpisodeCopy[]): void {
  for (const copy of copies) {
    for (const id of copy.fileIds) target.add(id);
    for (const subtitle of copy.subtitleFiles ?? []) target.add(subtitle.fileId);
  }
}

function buildCopiesFromDirectoryListing(
  candidate: CandidateSeason,
  videoFiles: readonly { id: string; name?: string; path?: string; sizeBytes: number; episodeCode: string | null }[],
  nowIso: string,
  subtitleFiles: readonly PackageTreeFile[],
  boundFileIds: ReadonlySet<string>,
): EpisodeCopy[] {
  if (videoFiles.length === 0) return [];
  const { state, storage, existingCodes } = candidate;
  const quality = state.season.qualityPreference?.trim() || null;

  if (state.title.type === "movie") {
    if (existingCodes.size > 0) return [];
    const featureCandidates = videoFiles.filter(
      (vf) => Boolean(vf.id) && !boundFileIds.has(vf.id) && Boolean(vf.name?.trim()) && !isExtraOrTrailerFileName(vf.name),
    );
    if (featureCandidates.length === 0) return [];
    const filtered = filterOutTinySamples(sortVideosDesc(featureCandidates));
    const primary = filtered[0];
    if (!primary?.id) return [];
    const primaryParent = parentDirOfPath(primary.path ?? primary.name ?? "");
    const boundSubtitles =
      featureCandidates.length === 1
        ? subtitleFiles
            .filter((file) => {
              const spec = getSubtitleFormatSpec(file.path);
              return (
                Boolean(spec && spec.isText) &&
                !boundFileIds.has(file.providerFileId) &&
                file.sizeBytes <= MAX_VIRTUAL_EMBY_SUBTITLE_BYTES &&
                !isExtraOrTrailerPath(file.path) &&
                isSiblingOrSubtitleSubdir(parentDirOfPath(file.path), primaryParent)
              );
            })
            .map((file) => ({
              fileId: file.providerFileId,
              name: baseNameOfPath(file.path),
              sizeBytes: file.sizeBytes,
            }))
        : [];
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
        ...(boundSubtitles.length > 0 ? { subtitleFiles: boundSubtitles } : {}),
        bindingSource: "explicit_name",
      },
    ];
  }

  // TV / Anime: map only strongly explicit names before asking the optional semantic mapper,
  // restricted strictly to episodes marked `obtained` so stray/unverified files are never exposed.
  const obtainedCodes = new Set(
    state.episodes.filter((ep) => ep.obtained).map((ep) => ep.episodeCode),
  );
  const filesByCode = new Map<string, Array<{ id: string; name: string; path: string; sizeBytes: number }>>();
  for (const vf of videoFiles) {
    if (!vf.id || boundFileIds.has(vf.id) || !vf.name?.trim() || isExtraOrTrailerFileName(vf.name)) continue;
    const code = explicitSeasonEpisodeCode(vf.name, state.season.seasonNumber);
    if (!code) continue;
    if (!obtainedCodes.has(code) || existingCodes.has(code)) continue;
    let bucket = filesByCode.get(code);
    if (!bucket) {
      bucket = [];
      filesByCode.set(code, bucket);
    }
    bucket.push({ id: vf.id, name: vf.name, path: vf.path ?? vf.name, sizeBytes: vf.sizeBytes });
  }

  const allVideoEntries = videoFiles
    .filter((vf): vf is { id: string; name: string; path?: string; sizeBytes: number; episodeCode: string | null } => Boolean(vf.id && vf.name?.trim()))
    .map((vf) => ({ id: vf.id, name: vf.name, parent: parentDirOfPath(vf.path ?? vf.name) }));

  const out: EpisodeCopy[] = [];
  for (const [episodeCode, rawFiles] of filesByCode.entries()) {
    const filtered = filterOutTinySamples(sortVideosDesc(rawFiles));
    const dedupFiles: Array<{ id: string; name: string; path: string; sizeBytes: number }> = [];
    const seen = new Set<string>();
    let totalSize = 0;
    for (const f of filtered) {
      if (seen.has(f.id)) continue;
      seen.add(f.id);
      dedupFiles.push(f);
      if (Number.isFinite(f.sizeBytes) && f.sizeBytes > 0) {
        totalSize += f.sizeBytes;
      }
    }
    if (dedupFiles.length === 0) continue;

    const matchedSubs: Array<{ fileId: string; name: string; sizeBytes: number }> = [];
    const seenSubIds = new Set<string>();
    for (const sub of subtitleFiles) {
      if (!sub.providerFileId || boundFileIds.has(sub.providerFileId) || seenSubIds.has(sub.providerFileId)) continue;
      const spec = getSubtitleFormatSpec(sub.path);
      if (!spec || !spec.isText) continue;
      if (sub.sizeBytes > MAX_VIRTUAL_EMBY_SUBTITLE_BYTES || isExtraOrTrailerPath(sub.path)) continue;
      const subName = baseNameOfPath(sub.path);
      const subParent = parentDirOfPath(sub.path);
      const owningVideo = dedupFiles.find((vid) => {
        const vidParent = parentDirOfPath(vid.path);
        if (!isSiblingOrSubtitleSubdir(subParent, vidParent)) return false;
        const suffix = videoStemMatchSuffix(subName, vid.name);
        if (suffix === null) return false;
        if (suffix && isExtraOrTrailerFileName(suffix)) return false;
        const vidStemLen = stripExt(vid.name).trim().length;
        const claimedByLongerSibling = allVideoEntries.some(
          (other) =>
            other.id !== vid.id &&
            other.parent === vidParent &&
            videoStemMatchSuffix(subName, other.name) !== null &&
            stripExt(other.name).trim().length > vidStemLen,
        );
        return !claimedByLongerSibling;
      });
      if (owningVideo) {
        seenSubIds.add(sub.providerFileId);
        matchedSubs.push({ fileId: sub.providerFileId, name: subName, sizeBytes: sub.sizeBytes });
      }
    }

    out.push({
      trackedSeasonId: state.season.id,
      episodeCode,
      storageId: storage.id,
      fileIds: dedupFiles.map((f) => f.id),
      sizeBytes: totalSize > 0 ? totalSize : null,
      quality,
      runId: BACKFILL_RUN_ID,
      recordedAt: nowIso,
      fileStatus: "present",
      verifiedAt: nowIso,
      ...(matchedSubs.length > 0 ? { subtitleFiles: matchedSubs } : {}),
      bindingSource: "explicit_name",
    });
  }
  return out;
}

/** Healing an empty video row must not drop that episode's own still-present subtitles,
 *  even though we withheld those IDs from both filename matching and the mapper. */
function preserveOwnedSubtitles(
  newCopies: readonly EpisodeCopy[], existingCopies: readonly EpisodeCopy[], subtitles: readonly PackageTreeFile[],
): void {
  const healing = existingCopies.filter((copy) => copy.fileStatus !== "missing_on_drive" &&
    copy.fileIds.length === 0 && (copy.subtitleFiles?.length ?? 0) > 0);
  if (healing.length === 0) return;

  const byCode = new Map(newCopies.map((copy) => [copy.episodeCode, copy]));
  const byId = new Map(subtitles.map((file) => [file.providerFileId, file]));
  for (const prior of healing) {
    const updated = byCode.get(prior.episodeCode);
    if (!updated) continue;
    const retained = new Map((updated.subtitleFiles ?? []).map((file) => [file.fileId, file]));
    for (const { fileId } of prior.subtitleFiles ?? []) {
      const file = byId.get(fileId);
      if (file && !isExtraOrTrailerPath(file.path)) {
        retained.set(fileId, { fileId, name: baseNameOfPath(file.path), sizeBytes: file.sizeBytes });
      }
    }
    if (retained.size > 0) updated.subtitleFiles = [...retained.values()];
  }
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

/** Per-backfill semaphore; only model calls wait, not drive listings. A null result
 *  means the job-wide call budget has been exhausted. */
function limitMapper(mapper: PlaybackIndexDirectoryMapper, signal?: AbortSignal) {
  let calls = 0;
  let active = 0;
  const waiting = new Set<() => void>();
  const hasBudget = () => calls < MAX_MAPPER_CALLS;
  const run = async (mapperInput: PlaybackIndexMapperInput) => {
    signal?.throwIfAborted();
    if (!hasBudget()) return null;
    if (active < MAX_CONCURRENT_MAPPER_CALLS) {
      active += 1;
    } else {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          waiting.delete(grant);
          reject(signal?.reason);
        };
        const grant = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        waiting.add(grant);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    try {
      signal?.throwIfAborted();
      if (!hasBudget()) return null;
      calls += 1;
      return await mapper(mapperInput, signal);
    } finally {
      const next = waiting.values().next().value;
      if (next) {
        waiting.delete(next);
        next(); // hand over the slot without creating a window for a newcomer to take it
      } else {
        active -= 1;
      }
    }
  };
  return { hasBudget, run };
}

/** Backfill `episode_copies` for legacy tracked seasons by listing each season's
 *  existing `storageDirectoryId` across active connected drives. */
export async function backfillVirtualEmbyCopies(input: {
  repository: WorkflowRepository;
  accountId: string;
  createExecutor: (storage: ConnectedStorage) => StorageExecutor;
  scope?: VirtualEmbyBackfillScope;
  mapper?: PlaybackIndexDirectoryMapper | null;
  now?: () => Date;
  perDriveDelayMs?: number;
  onProgress?: (progress: VirtualEmbyBackfillProgress) => void;
  signal?: AbortSignal;
}): Promise<VirtualEmbyBackfillResult> {
  const startedMs = Date.now();
  const nowFn = input.now ?? (() => new Date());
  const perDriveDelayMs = input.perDriveDelayMs ?? DEFAULT_PER_DRIVE_DELAY_MS;
  const candidates = await loadCandidateSeasons(input.repository, input.accountId, input.scope);

  const progress: VirtualEmbyBackfillProgress = {
    totalSeasons: candidates.length,
    scannedSeasons: 0,
    indexedSeasons: 0,
    indexedEpisodes: 0,
    skippedEmptySeasons: 0,
    failedSeasons: 0,
    errors: [],
    failures: [],
  };
  const emitProgress = () => {
    input.onProgress?.({ ...progress, errors: [...progress.errors], failures: progress.failures.slice(0, 50) });
  };
  emitProgress();

  if (candidates.length === 0) {
    return { ...progress, cancelled: Boolean(input.signal?.aborted), durationMs: Date.now() - startedMs };
  }

  const mapper = input.mapper ? limitMapper(input.mapper, input.signal) : null;
  const addFailure = (failure: VirtualEmbyBackfillFailure) => { if (progress.failures.length < 50) progress.failures.push(failure); };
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
        const remaining = items.length - startIndex;
        if (remaining > 0) {
          progress.failedSeasons += remaining;
          progress.scannedSeasons += remaining;
          for (let j = startIndex; j < items.length; j += 1) {
            const rem = items[j]!;
            addFailure({
              title: rem.state.title.title,
              seasonNumber: rem.state.title.type === "movie" ? null : rem.state.season.seasonNumber,
              driveLabel: storage.label || storage.provider,
              reasonCode: "cancelled",
              reason: "索引任务已取消",
            });
          }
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
          const tree = await executor.listTree({ directoryId: candidate.state.season.storageDirectoryId, maxDepth: 2 });
          input.signal?.throwIfAborted();
          const videos = tree.filter((file) => inferVideoContainerFromPath(file.path) !== null && !isExtraOrTrailerFileName(file.path));
          const subtitles = tree.filter((file) => {
            const spec = getSubtitleFormatSpec(file.path);
            return spec !== null && spec.isText && file.sizeBytes <= MAX_VIRTUAL_EMBY_SUBTITLE_BYTES;
          });
          const videoFiles = videos.map((file) => ({
            id: file.providerFileId,
            ...(baseNameOfPath(file.path) ? { name: baseNameOfPath(file.path) } : {}),
            path: file.path,
            sizeBytes: file.sizeBytes,
            episodeCode: null,
          }));
          const nowIso = nowFn().toISOString();
          // A renamed file still belongs to its existing copy, including tombstones.
          const boundFileIds = new Set<string>();
          addBoundFileIds(boundFileIds, candidate.existingCopies);
          const newCopies = buildCopiesFromDirectoryListing(candidate, videoFiles, nowIso, subtitles, boundFileIds);
          addBoundFileIds(boundFileIds, newCopies);
          const explicitCodes = new Set(newCopies.map((copy) => copy.episodeCode));
          const targetCodes = candidate.state.episodes
            .filter((episode) => episode.obtained && !candidate.existingCodes.has(episode.episodeCode) && !explicitCodes.has(episode.episodeCode))
            .map((episode) => episode.episodeCode);
          const unboundVideos = videos.filter((file) => !boundFileIds.has(file.providerFileId));
          let mappingFailed = false;
          const recordMappingFailure = (reasonCode: "naming_needs_model" | "mapper_limit" | "mapper_failed", reason: string) => {
            mappingFailed = true;
            addFailure({ title: candidate.state.title.title, seasonNumber: candidate.state.season.seasonNumber,
              driveLabel: storage.label || storage.provider, reasonCode, reason });
            if (progress.errors.length < 50) progress.errors.push(`${candidate.state.title.title}: ${reason}`);
          };
          if (candidate.state.title.type !== "movie" && targetCodes.length > 0 && unboundVideos.some(
            (file) => !explicitSeasonEpisodeCode(baseNameOfPath(file.path), candidate.state.season.seasonNumber),
          )) {
            if (!mapper) {
              recordMappingFailure("naming_needs_model", "文件命名不规范，需要配置 AI 模型才能自动识别集数");
            } else if (!mapper.hasBudget()) {
              recordMappingFailure("mapper_limit", "本次已达自动识别上限，稍后再试");
            } else {
              const unboundSubtitles = subtitles.filter((file) => !boundFileIds.has(file.providerFileId));
              const allFiles: PlaybackIndexDirectoryFile[] = [
                ...unboundVideos.map((file) => ({
                  id: file.providerFileId,
                  name: baseNameOfPath(file.path).slice(0, 160),
                  sizeBytes: file.sizeBytes,
                  kind: "video" as const,
                })),
                ...unboundSubtitles.map((file) => ({
                  id: file.providerFileId,
                  name: baseNameOfPath(file.path).slice(0, 160),
                  sizeBytes: file.sizeBytes,
                  kind: "subtitle" as const,
                })),
              ].sort((a, b) => {
                if (a.kind === b.kind) return a.name.localeCompare(b.name);
                return a.kind === "video" ? -1 : 1;
              });
              const episodeCount =
                candidate.state.episodes.length > 0
                  ? candidate.state.episodes.length
                  : candidate.state.season.totalEpisodes || null;
              const mapperInput: PlaybackIndexMapperInput = {
                title: candidate.state.title.title,
                originalTitle: candidate.state.title.originalTitle,
                mediaType: candidate.state.title.type === "anime" ? "anime" : "tv",
                seasonNumber: candidate.state.season.seasonNumber,
                episodeCount,
                targetEpisodeCodes: targetCodes,
                files: allFiles.slice(0, 400),
              };
              try {
                const rawMappings = await mapper.run(mapperInput);
                input.signal?.throwIfAborted();
                const accepted = rawMappings === null ? null : verifyPlaybackIndexMappings(mapperInput, rawMappings).accepted;
                if (accepted === null) {
                  recordMappingFailure("mapper_limit", "本次已达自动识别上限，稍后再试");
                } else if (accepted.length === 0) {
                  recordMappingFailure("mapper_failed", allFiles.length > 400
                    ? "目录文件超过 400 项（截断时优先保留视频）且 AI 未返回可核验的集数映射"
                    : "AI 未返回可核验的集数映射");
                } else {
                  if (allFiles.length > 400 && accepted.length < targetCodes.length) {
                    const failure: VirtualEmbyBackfillFailure = {
                      title: candidate.state.title.title,
                      seasonNumber: candidate.state.season.seasonNumber,
                      driveLabel: storage.label || storage.provider,
                      reasonCode: "mapper_failed",
                      reason: `目录文件共 ${allFiles.length} 项，已优先保留视频并截断至 400 项，部分集数未能识别`,
                    };
                    addFailure(failure);
                  }
                  const videoById = new Map(unboundVideos.map((file) => [file.providerFileId, file]));
                  const subById = new Map(unboundSubtitles.map((file) => [file.providerFileId, file]));
                  for (const mapping of accepted) {
                    const boundVideos = mapping.videoFileIds
                      .map((id) => videoById.get(id))
                      .filter((file): file is PackageTreeFile => Boolean(file));
                    if (boundVideos.length === 0) continue;
                    const boundSubs = mapping.subtitleFileIds
                      .map((id) => subById.get(id))
                      .filter((file): file is PackageTreeFile => Boolean(file))
                      .map((file) => ({
                        fileId: file.providerFileId,
                        name: baseNameOfPath(file.path),
                        sizeBytes: file.sizeBytes,
                      }));
                    newCopies.push({
                      trackedSeasonId: candidate.state.season.id,
                      episodeCode: mapping.episodeCode,
                      storageId: storage.id,
                      fileIds: boundVideos.map((file) => file.providerFileId),
                      sizeBytes: boundVideos.reduce((sum, file) => sum + file.sizeBytes, 0),
                      quality: candidate.state.season.qualityPreference?.trim() || null,
                      runId: BACKFILL_RUN_ID,
                      recordedAt: nowIso,
                      fileStatus: "present",
                      verifiedAt: nowIso,
                      ...(boundSubs.length > 0 ? { subtitleFiles: boundSubs } : {}),
                      bindingSource: "directory_mapper",
                    });
                  }
                }
              } catch (error) {
                if (input.signal?.aborted) throw error;
                recordMappingFailure("mapper_failed", `AI 自动识别失败：${error instanceof Error ? error.message : String(error)}`);
              }
            }
          }
          if (newCopies.length > 0) {
            preserveOwnedSubtitles(newCopies, candidate.existingCopies, subtitles);
            if (!input.repository.upsertIndexedEpisodeCopies) {
              throw new Error("Repository does not implement upsertIndexedEpisodeCopies");
            }
            const inserted = await input.repository.upsertIndexedEpisodeCopies(newCopies);
            if (inserted > 0) {
              progress.indexedSeasons += 1;
              progress.indexedEpisodes += inserted;
            }
            // If inserted === 0 on a non-empty listing, another concurrent writer already
            // persisted those rows — do NOT misclassify as an empty directory.
          } else if (mappingFailed) {
            progress.failedSeasons += 1;
          } else {
            progress.skippedEmptySeasons += 1;
          }
          progress.scannedSeasons += 1;
          emitProgress();
        } catch (error) {
          if (input.signal?.aborted) {
            recordCancelledRemainder(i);
            break;
          }
          if (isBrandStorageAuthError(error)) {
            const remaining = items.length - i;
            const failure: VirtualEmbyBackfillFailure = {
              title: candidate.state.title.title,
              seasonNumber: candidate.state.title.type === "movie" ? null : candidate.state.season.seasonNumber,
              driveLabel: storage.label || storage.provider,
              reasonCode: "auth_expired",
              reason: "登录凭证已失效，已跳过该盘剩余目录",
            };
            addFailure(failure);
            progress.errors.push(`${storage.label || storage.provider}: 登录凭证已失效，已跳过剩余 ${remaining} 个目录`);
            progress.failedSeasons += remaining;
            progress.scannedSeasons += remaining;
            emitProgress();
            break;
          }
          progress.failedSeasons += 1;
          progress.scannedSeasons += 1;
          const errMsg = error instanceof Error ? error.message : String(error);
          const isMissingDir = /not[\s_-]*found|不存在|已删除|ENOENT|\b404\b/i.test(errMsg);
          const failure: VirtualEmbyBackfillFailure = {
            title: candidate.state.title.title,
            seasonNumber: candidate.state.title.type === "movie" ? null : candidate.state.season.seasonNumber,
            driveLabel: storage.label || storage.provider,
            reasonCode: isMissingDir ? "directory_missing" : "list_failed",
            reason: isMissingDir ? "网盘目录不存在或已被移除" : errMsg,
          };
          addFailure(failure);
          if (progress.errors.length < 10) {
            progress.errors.push(`${candidate.state.title.title} (${storage.provider}): ${errMsg}`);
          }
          emitProgress();
        }
      }
    }),
  );

  return {
    ...progress,
    cancelled: Boolean(input.signal?.aborted),
    errors: [...progress.errors],
    durationMs: Date.now() - startedMs,
  };
}
