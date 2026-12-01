import { drivePacer, type DrivePace } from "./drive-pacer.js";
import {
  legacyMediaLibraryFolderName,
  tmdbIdFromMediaLibraryFolderName,
} from "./media-library-folder.js";
import type { StorageExecutor } from "./ports.js";
import { isBrandStorageAuthError } from "./storage-auth-error.js";
import { getStorageBrand, isRegisteredStorageProvider } from "./storage-brands.js";

export interface LibraryCleanupDrive {
  storageId: string;
  /** pan115 | quark | uc | guangya | tianyi | pan123 */
  provider: string;
  /** Human-readable drive label (short brand label or custom user label). */
  driveLabel: string;
  status: "active" | "frozen";
  rootCid: string | null;
  moviesCid: string | null;
  tvCid: string | null;
  animeCid: string | null;
  /** Brand provisionRootId ("0" / "" / "-11" …), injected from storage-brands. */
  provisionRootId: string;
}

export interface LibraryCleanupTarget {
  drive: LibraryCleanupDrive;
  title: {
    tmdbId: number;
    type: "movie" | "tv" | "anime";
    title: string;
    year: number | string | null;
  };
  /** Seasons being untracked on this drive (for a movie, single element). */
  seasons: Array<{ seasonNumber: number; storageDirectoryId: string }>;
  /** True when all tracked seasons of this title on this drive are in scope. */
  wholeTitle: boolean;
}

export type LibraryCleanupStep =
  | { kind: "remove_show_directory"; directoryId: string; coversSeasons: number[] }
  | { kind: "remove_season_directory"; directoryId: string; seasonNumber: number }
  | { kind: "remove_movie_directory"; directoryId: string };

export type LibraryCleanupOutcome =
  | "deleted"
  | "partial"
  | "skipped_offline"
  | "skipped_unverified"
  | "skipped_no_directory"
  | "failed";

export type LibraryCleanupPlan =
  | {
      storageId: string;
      ok: true;
      steps: LibraryCleanupStep[];
      skippedSeasons: Array<{ seasonNumber: number; reason: string }>;
      preservedShowDirectory?: boolean;
    }
  | {
      storageId: string;
      ok: false;
      outcome: Exclude<LibraryCleanupOutcome, "deleted" | "partial">;
      reason: string;
    };

export interface LibraryCleanupDriveResult {
  storageId: string;
  driveLabel: string;
  outcome: LibraryCleanupOutcome;
  removedDirectories: number;
  reason?: string;
  deletedSeasons?: number[];
  skippedSeasons?: Array<{ seasonNumber: number; reason: string }>;
  preservedShowDirectory?: boolean;
  failedStepCount?: number;
}

/** Directories that must NEVER be deleted: account root, brand root, category roots, empty/"0"/"-11". */
export function protectedDirectoryIdsFor(drive: LibraryCleanupDrive): ReadonlySet<string> {
  const ids = new Set<string>(["", "0", "-11"]);
  for (const candidate of [
    drive.provisionRootId,
    drive.rootCid,
    drive.moviesCid,
    drive.tvCid,
    drive.animeCid,
  ]) {
    if (typeof candidate === "string") {
      ids.add(candidate);
      ids.add(candidate.trim());
    }
  }
  return ids;
}

function isCleanupAuthFailure(error: unknown, provider: string): boolean {
  if (isBrandStorageAuthError(error)) return true;
  if (isRegisteredStorageProvider(provider) && getStorageBrand(provider).isAuthError(error)) {
    return true;
  }
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return /\b(?:401|20101|31001)\b|未登录|登录.*(?:失效|过期|超时)|鉴权失败|unauthorized/i.test(msg);
}

function formatReadFailureReason(error: unknown, provider: string, label: string): string {
  if (isCleanupAuthFailure(error, provider)) {
    return `${label}登录已失效，远端文件未删除`;
  }
  return `读取${label}目录失败，远端文件未删除`;
}

function formatWriteFailureReason(error: unknown, provider: string, label: string): string {
  if (isCleanupAuthFailure(error, provider)) {
    return `${label}登录已失效，远端文件未删除`;
  }
  return `${label}部分或全部目录未能删除，可在网盘中手动清理`;
}

/**
 * Read-only structural verification: lists category / show directories and
 * builds a deterministic deletion plan. NEVER invokes any write method.
 */
export async function planLibraryCleanup(
  target: LibraryCleanupTarget,
  executor: Pick<StorageExecutor, "listChildDirectories">,
  options?: { pace?: DrivePace },
): Promise<LibraryCleanupPlan> {
  const { drive, title } = target;
  const label = drive.driveLabel.trim() || drive.provider;

  // 1. Frozen drive → skip immediately without making any network requests.
  if (drive.status === "frozen") {
    return {
      storageId: drive.storageId,
      ok: false,
      outcome: "skipped_offline",
      reason: `${label}当前离线（需重新扫码），远端文件未删除`,
    };
  }

  const protectedIds = protectedDirectoryIdsFor(drive);

  // Pre-check: any non-empty recorded directory id that points at a protected
  // root/category directory is a hard unverified refusal with zero network/write calls.
  for (const season of target.seasons) {
    const rawId = season.storageDirectoryId;
    const trimmed = rawId.trim();
    if (trimmed !== "" && protectedIds.has(trimmed)) {
      console.error(
        `[library-cleanup] SAFETY_REFUSAL: recorded storageDirectoryId="${rawId}" is protected on storage=${drive.storageId}`,
      );
      return {
        storageId: drive.storageId,
        ok: false,
        outcome: "skipped_unverified",
        reason: `${label}的目录结构与记录不一致，为安全起见未删除远端文件`,
      };
    }
  }

  if (target.seasons.length === 0) {
    return {
      storageId: drive.storageId,
      ok: false,
      outcome: "skipped_no_directory",
      reason: `${label}未找到已记录的影片目录`,
    };
  }

  // 2. Category shelf resolution.
  const shelves: string[] = [];
  if (title.type === "movie") {
    const moviesCid = drive.moviesCid?.trim() ?? "";
    if (!moviesCid) {
      return {
        storageId: drive.storageId,
        ok: false,
        outcome: "skipped_unverified",
        reason: `${label}的目录结构与记录不一致，为安全起见未删除远端文件`,
      };
    }
    shelves.push(moviesCid);
  } else {
    const primary = (title.type === "anime" ? drive.animeCid : drive.tvCid)?.trim() ?? "";
    const secondary = (title.type === "anime" ? drive.tvCid : drive.animeCid)?.trim() ?? "";
    for (const cid of [primary, secondary]) {
      if (cid && !shelves.includes(cid)) {
        shelves.push(cid);
      }
    }
    if (shelves.length === 0) {
      return {
        storageId: drive.storageId,
        ok: false,
        outcome: "skipped_unverified",
        reason: `${label}的目录结构与记录不一致，为安全起见未删除远端文件`,
      };
    }
  }

  const pace = options?.pace ?? drivePacer(drive.provider);
  const legacyName = legacyMediaLibraryFolderName({ title: title.title, year: title.year });
  const matchesTitleFolder = (name: string): boolean =>
    tmdbIdFromMediaLibraryFolderName(name) === title.tmdbId || name === legacyName;

  try {
    // 3. Locate candidate title directories under category shelf (with tv<->anime fallback).
    let matchedDirs: Array<{ id: string; name: string }> = [];
    for (const shelfId of shelves) {
      const children = await pace(() => executor.listChildDirectories(shelfId));
      const hits = children.filter((child) => matchesTitleFolder(child.name));
      if (hits.length > 0) {
        matchedDirs = hits;
        break;
      }
    }

    // 4. Movie verification.
    if (title.type === "movie") {
      const recordedId = target.seasons[0]!.storageDirectoryId;
      const recordedTrimmed = recordedId.trim();
      let chosenMovieDirId: string | null = null;

      if (recordedTrimmed !== "") {
        const matched = matchedDirs.find((dir) => dir.id === recordedId || dir.id === recordedTrimmed);
        if (!matched) {
          return {
            storageId: drive.storageId,
            ok: false,
            outcome: "skipped_unverified",
            reason: `${label}的目录结构与记录不一致，为安全起见未删除远端文件`,
          };
        }
        chosenMovieDirId = matched.id;
      } else {
        const tmdbTagged = matchedDirs.filter(
          (dir) => tmdbIdFromMediaLibraryFolderName(dir.name) === title.tmdbId,
        );
        if (tmdbTagged.length === 1) {
          chosenMovieDirId = tmdbTagged[0]!.id;
        } else if (tmdbTagged.length > 1) {
          return {
            storageId: drive.storageId,
            ok: false,
            outcome: "skipped_unverified",
            reason: `${label}存在多个同名影片目录，为安全起见未删除远端文件`,
          };
        } else {
          return {
            storageId: drive.storageId,
            ok: false,
            outcome: "skipped_no_directory",
            reason: `${label}未找到可确认归属的影片目录，远端文件未删除`,
          };
        }
      }

      if (!chosenMovieDirId.trim() || protectedIds.has(chosenMovieDirId.trim())) {
        console.error(
          `[library-cleanup] SAFETY_ASSERTION: refused movie directoryId="${chosenMovieDirId}" on storage=${drive.storageId}`,
        );
        return {
          storageId: drive.storageId,
          ok: false,
          outcome: "skipped_unverified",
          reason: `${label}的目录结构与记录不一致，为安全起见未删除远端文件`,
        };
      }

      return {
        storageId: drive.storageId,
        ok: true,
        steps: [{ kind: "remove_movie_directory", directoryId: chosenMovieDirId }],
        skippedSeasons: [],
      };
    }

    // 5. TV / Anime verification.
    if (matchedDirs.length === 0) {
      if (target.seasons.every((s) => s.storageDirectoryId.trim() === "")) {
        return {
          storageId: drive.storageId,
          ok: false,
          outcome: "skipped_no_directory",
          reason: `${label}尚未创建本剧目录`,
        };
      }
      return {
        storageId: drive.storageId,
        ok: false,
        outcome: "skipped_unverified",
        reason: `${label}的目录结构与记录不一致，为安全起见未删除远端文件`,
      };
    }

    const showTrees: Array<{
      showDir: { id: string; name: string };
      subdirs: Array<{ id: string; name: string }>;
    }> = [];
    for (const showDir of matchedDirs) {
      const subdirs = await pace(() => executor.listChildDirectories(showDir.id));
      showTrees.push({ showDir, subdirs });
    }

    const verified: Array<{ seasonNumber: number; directoryId: string; showDirId: string }> = [];
    const skippedSeasons: Array<{ seasonNumber: number; reason: string }> = [];

    for (const season of target.seasons) {
      const recRaw = season.storageDirectoryId;
      const recTrimmed = recRaw.trim();
      const expectedName = `Season ${String(season.seasonNumber).padStart(2, "0")}`;
      let found: { directoryId: string; showDirId: string } | null = null;

      if (recTrimmed !== "") {
        for (const tree of showTrees) {
          const hit = tree.subdirs.find(
            (sub) => (sub.id === recRaw || sub.id === recTrimmed) && sub.name === expectedName,
          );
          if (hit) {
            found = { directoryId: hit.id, showDirId: tree.showDir.id };
            break;
          }
        }
      }

      if (found) {
        verified.push({
          seasonNumber: season.seasonNumber,
          directoryId: found.directoryId,
          showDirId: found.showDirId,
        });
      } else {
        skippedSeasons.push({
          seasonNumber: season.seasonNumber,
          reason: `网盘目录结构已变化，为安全起见未删除第 ${season.seasonNumber} 季`,
        });
      }
    }

    if (verified.length === 0) {
      if (target.seasons.every((s) => s.storageDirectoryId.trim() === "")) {
        return {
          storageId: drive.storageId,
          ok: false,
          outcome: "skipped_no_directory",
          reason: `${label}尚未创建对应的季目录`,
        };
      }
      return {
        storageId: drive.storageId,
        ok: false,
        outcome: "skipped_unverified",
        reason: `${label}的目录结构与记录不一致，为安全起见未删除远端文件`,
      };
    }

    // 6. Whole-title collapse into a single `remove_show_directory` when every
    // child of the show directory is either a verified season in scope or `staging-*`.
    const steps: LibraryCleanupStep[] = [];
    let preservedShowDirectory = false;

    for (const tree of showTrees) {
      const verifiedForShow = verified.filter((v) => v.showDirId === tree.showDir.id);
      if (verifiedForShow.length === 0) continue;

      const verifiedIdsForShow = new Set(verifiedForShow.map((v) => v.directoryId));
      const allSubdirsCovered = tree.subdirs.every(
        (sub) => verifiedIdsForShow.has(sub.id) || sub.name.startsWith("staging-"),
      );

      if (
        target.wholeTitle &&
        skippedSeasons.length === 0 &&
        verifiedForShow.length === verified.length &&
        allSubdirsCovered
      ) {
        steps.push({
          kind: "remove_show_directory",
          directoryId: tree.showDir.id,
          coversSeasons: verifiedForShow.map((v) => v.seasonNumber),
        });
      } else {
        if (target.wholeTitle && skippedSeasons.length === 0 && !allSubdirsCovered) {
          preservedShowDirectory = true;
        }
        for (const item of verifiedForShow) {
          steps.push({
            kind: "remove_season_directory",
            directoryId: item.directoryId,
            seasonNumber: item.seasonNumber,
          });
        }
      }
    }

    // 7. Final invariant assertion against protected directory IDs.
    for (const step of steps) {
      const trimmed = step.directoryId.trim();
      if (!trimmed || protectedIds.has(trimmed)) {
        console.error(
          `[library-cleanup] SAFETY_ASSERTION: refused planned directoryId="${step.directoryId}" on storage=${drive.storageId}`,
        );
        return {
          storageId: drive.storageId,
          ok: false,
          outcome: "skipped_unverified",
          reason: `${label}的目录结构与记录不一致，为安全起见未删除远端文件`,
        };
      }
    }

    return {
      storageId: drive.storageId,
      ok: true,
      steps,
      skippedSeasons,
      ...(preservedShowDirectory ? { preservedShowDirectory: true } : {}),
    };
  } catch (error) {
    return {
      storageId: drive.storageId,
      ok: false,
      outcome: "failed",
      reason: formatReadFailureReason(error, drive.provider, label),
    };
  }
}

/**
 * Execute a verified cleanup plan step-by-step. Failure on one step does NOT
 * abort subsequent steps.
 */
export async function executeLibraryCleanup(
  plan: Extract<LibraryCleanupPlan, { ok: true }>,
  drive: Pick<LibraryCleanupDrive, "storageId" | "driveLabel"> & { provider?: string },
  executor: Pick<StorageExecutor, "removeDirectory">,
): Promise<LibraryCleanupDriveResult> {
  const label = drive.driveLabel.trim() || drive.storageId;
  const provider = drive.provider ?? "";
  let removedDirectories = 0;
  let failedStepCount = 0;
  let firstFailureReason: string | undefined;
  const deletedSeasons: number[] = [];

  for (const step of plan.steps) {
    try {
      const res = await executor.removeDirectory(step.directoryId);
      if (res.removed) {
        removedDirectories += 1;
        if (step.kind === "remove_season_directory") {
          deletedSeasons.push(step.seasonNumber);
        } else if (step.kind === "remove_show_directory") {
          deletedSeasons.push(...step.coversSeasons);
        }
      } else {
        failedStepCount += 1;
        firstFailureReason ??= `${label}未能确认目录删除成功`;
      }
    } catch (error) {
      failedStepCount += 1;
      firstFailureReason ??= formatWriteFailureReason(error, provider, label);
    }
  }

  const hasSkippedSeasons = plan.skippedSeasons.length > 0;
  const hasFailures = failedStepCount > 0;

  if (removedDirectories > 0 && !hasSkippedSeasons && !hasFailures) {
    return {
      storageId: drive.storageId,
      driveLabel: label,
      outcome: "deleted",
      removedDirectories,
      ...(deletedSeasons.length > 0 ? { deletedSeasons } : {}),
      ...(plan.preservedShowDirectory
        ? {
            preservedShowDirectory: true,
            reason: "文件夹内还有其它内容，已保留作品文件夹",
          }
        : {}),
    };
  }

  if (removedDirectories > 0) {
    const reasons: string[] = [];
    if (hasSkippedSeasons) {
      const nums = plan.skippedSeasons.map((s) => s.seasonNumber).sort((a, b) => a - b);
      reasons.push(`第 ${nums.join("、")} 季目录结构已变化，未删除`);
    }
    if (firstFailureReason) {
      reasons.push(firstFailureReason);
    }
    return {
      storageId: drive.storageId,
      driveLabel: label,
      outcome: "partial",
      removedDirectories,
      reason: reasons.join("；") || `${label}部分目录未删除`,
      ...(deletedSeasons.length > 0 ? { deletedSeasons } : {}),
      ...(hasSkippedSeasons ? { skippedSeasons: plan.skippedSeasons } : {}),
      ...(failedStepCount > 0 ? { failedStepCount } : {}),
      ...(plan.preservedShowDirectory ? { preservedShowDirectory: true } : {}),
    };
  }

  return {
    storageId: drive.storageId,
    driveLabel: label,
    outcome: hasFailures ? "failed" : "skipped_no_directory",
    removedDirectories: 0,
    reason:
      firstFailureReason ??
      plan.skippedSeasons[0]?.reason ??
      `${label}远端文件未删除，可在网盘中手动删除`,
    ...(hasSkippedSeasons ? { skippedSeasons: plan.skippedSeasons } : {}),
    ...(failedStepCount > 0 ? { failedStepCount } : {}),
  };
}
