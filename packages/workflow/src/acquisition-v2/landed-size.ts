import type { VerifiedFile } from "../domain.js";
import type { StorageExecutor } from "../ports.js";

export interface LandedSize {
  fileCount: number;
  totalBytes: number;
  newlyFileCount?: number;
  newlyBytes?: number;
}

export interface NewlyLandedMatch {
  episodeCodes?: Iterable<string>;
  fileIds?: Iterable<string>;
}

function stripDrivePrefix(id: string): string {
  const sep = id.indexOf("::");
  return sep === -1 ? id : id.slice(sep + 2);
}

export interface LandedVideosScan {
  fileCount: number;
  totalBytes: number;
  filesByDir: Record<string, VerifiedFile[]>;
}

const landedVideosCache = new WeakMap<
  Pick<StorageExecutor, "listVideoFiles">,
  Map<string, VerifiedFile[] | null>
>();

export function clearCachedLandedVideos(
  executor: Pick<StorageExecutor, "listVideoFiles">,
  directoryIds?: readonly string[],
): void {
  const map = landedVideosCache.get(executor);
  if (!map) return;
  if (!directoryIds) {
    landedVideosCache.delete(executor);
    return;
  }
  for (const id of directoryIds) {
    if (id) map.delete(id);
  }
}

export function getCachedLandedVideos(
  executor: Pick<StorageExecutor, "listVideoFiles">,
  directoryId: string,
): VerifiedFile[] | null | undefined {
  if (!directoryId) return undefined;
  return landedVideosCache.get(executor)?.get(directoryId);
}

/**
 * Best-effort single-pass video file scan across the given storage dirs.
 * Distinguishes read failure (`undefined`) from an explicit 0-video directory
 * (`{ fileCount: 0, totalBytes: 0, filesByDir }`) while executing at most one
 * `listVideoFiles` call per non-empty `directoryId` and caching the listing so
 * `runner-v2` can reuse it with zero extra storage API calls.
 */
export async function readLandedVideos(
  executor: Pick<StorageExecutor, "listVideoFiles">,
  directoryIds: string[],
): Promise<LandedVideosScan | undefined> {
  let map = landedVideosCache.get(executor);
  if (!map) {
    map = new Map<string, VerifiedFile[] | null>();
    landedVideosCache.set(executor, map);
  }
  try {
    let fileCount = 0;
    let totalBytes = 0;
    const filesByDir: Record<string, VerifiedFile[]> = {};
    for (const directoryId of directoryIds) {
      if (!directoryId) {
        continue;
      }
      try {
        const files = await executor.listVideoFiles(directoryId);
        const validFiles = files.filter((f) => f.sizeBytes > 0);
        map.set(directoryId, validFiles);
        filesByDir[directoryId] = validFiles;
        for (const file of validFiles) {
          fileCount += 1;
          totalBytes += file.sizeBytes;
        }
      } catch (err) {
        map.set(directoryId, null);
        throw err;
      }
    }
    return { fileCount, totalBytes, filesByDir };
  } catch {
    return undefined;
  }
}

/**
 * Best-effort sum of the landed video files across the given storage dirs, so a
 * notification can show the TRUE per-episode size (总字节 / 文件数) instead of a
 * claimed quality tag. When `newlyMatch` is supplied, also tracks the exact size
 * of files newly obtained in this run in the same single listing pass.
 *
 * Returns undefined on ANY read failure — most importantly the per-run 115 call
 * budget being exhausted on a heavy run (`Pan115RiskControlError`): the
 * size is a notification nicety read AFTER the acquisition already succeeded, so
 * it must never throw and fail an otherwise-good run. Also undefined when no
 * videos are found (omit the line rather than report 0 bytes).
 */
export function summarizeLandedSize(
  scan: LandedVideosScan | undefined,
  newlyMatch?: NewlyLandedMatch,
): LandedSize | undefined {
  if (!scan || scan.fileCount <= 0) {
    return undefined;
  }
  const episodeSet = new Set(newlyMatch?.episodeCodes ?? []);
  const fileIdSet = new Set<string>();
  for (const rawId of newlyMatch?.fileIds ?? []) {
    if (rawId) {
      fileIdSet.add(rawId);
      fileIdSet.add(stripDrivePrefix(rawId));
    }
  }
  if (episodeSet.size === 0 && fileIdSet.size === 0) {
    return { fileCount: scan.fileCount, totalBytes: scan.totalBytes };
  }

  let byEpCount = 0;
  let byEpBytes = 0;
  let byIdCount = 0;
  let byIdBytes = 0;
  for (const files of Object.values(scan.filesByDir)) {
    for (const file of files) {
      if (episodeSet.size > 0 && file.episodeCode && episodeSet.has(file.episodeCode)) {
        byEpCount += 1;
        byEpBytes += file.sizeBytes;
      }
      if (
        fileIdSet.size > 0 &&
        (fileIdSet.has(file.id) ||
          fileIdSet.has(stripDrivePrefix(file.id)) ||
          fileIdSet.has(file.providerFileId) ||
          fileIdSet.has(stripDrivePrefix(file.providerFileId)))
      ) {
        byIdCount += 1;
        byIdBytes += file.sizeBytes;
      }
    }
  }
  const newlyFileCount = byEpCount > 0 ? byEpCount : byIdCount;
  const newlyBytes = byEpCount > 0 ? byEpBytes : byIdBytes;
  return {
    fileCount: scan.fileCount,
    totalBytes: scan.totalBytes,
    ...(newlyFileCount > 0 && newlyBytes > 0 ? { newlyFileCount, newlyBytes } : {}),
  };
}

export async function readLandedSize(
  executor: Pick<StorageExecutor, "listVideoFiles">,
  directoryIds: string[],
  newlyMatch?: NewlyLandedMatch,
): Promise<LandedSize | undefined> {
  const scan = await readLandedVideos(executor, directoryIds);
  return summarizeLandedSize(scan, newlyMatch);
}
