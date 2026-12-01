import type { LibraryCleanupDriveResult } from "@media-track/workflow";

export interface UntrackFileCleanupSummaryLike {
  drives: LibraryCleanupDriveResult[];
  localSubtitlesRemoved: number;
}

function formatFromDriveList(labels: string[]): string {
  const joined = labels.join("、");
  const fromPart = /^[A-Za-z0-9]/.test(joined) ? `从 ${joined}` : `从${joined}`;
  const afterPart = /[A-Za-z0-9]$/.test(joined) ? " " : "";
  return `${fromPart}${afterPart}`;
}

function formatSingleDriveDeleted(label: string, count: number): string {
  const sep = /[A-Za-z0-9]$/.test(label) ? " " : "";
  return `${label}${sep}已删除 ${count} 个文件夹`;
}

/**
 * Render a concise, honest Chinese summary of an untrack operation (with or
 * without optional cloud-drive directory & local external subtitle cleanup).
 */
export function formatUntrackMessage(input: {
  status: "untracked" | "not_found" | "in_flight";
  deleteDriveFiles: boolean;
  fileCleanup?: UntrackFileCleanupSummaryLike;
}): string {
  if (input.status === "not_found") {
    return "该剧未在当前网盘追踪。";
  }
  if (input.status === "in_flight") {
    return input.deleteDriveFiles
      ? "获取或整理正在进行，请等待完成或在「空间 → 片源巡检」取消后再操作（未删除任何文件）。"
      : "获取进行中，请等待完成或在「空间 → 片源巡检」取消后再取消追踪。";
  }

  if (!input.deleteDriveFiles || !input.fileCleanup) {
    return "已取消追踪（网盘文件已保留）。";
  }

  const { drives, localSubtitlesRemoved } = input.fileCleanup;
  const subTail =
    localSubtitlesRemoved > 0 ? `已同时移除 ${localSubtitlesRemoved} 份本地外挂字幕。` : "";

  if (drives.length === 0 || drives.every((d) => d.outcome === "skipped_no_directory")) {
    return `已取消追踪（网盘中尚无已创建的影片目录）。${subTail}`;
  }

  // Single-drive partial season skip (e.g. S1 & S2 deleted, S3 folder renamed so skipped).
  if (
    drives.length === 1 &&
    drives[0]!.outcome === "partial" &&
    (drives[0]!.deletedSeasons?.length ?? 0) > 0 &&
    (drives[0]!.skippedSeasons?.length ?? 0) > 0 &&
    !(drives[0]!.failedStepCount ?? 0)
  ) {
    const deleted = [...drives[0]!.deletedSeasons!].sort((a, b) => a - b).join("、");
    const skipped = drives[0]!
      .skippedSeasons!.map((s) => s.seasonNumber)
      .sort((a, b) => a - b)
      .join("、");
    return `已取消追踪并删除第 ${deleted} 季；第 ${skipped} 季目录结构已变化，未删除。${subTail}`;
  }

  // All targeted drives cleanly deleted (or skipped_no_directory on secondary drives while >=1 deleted).
  const activeResults = drives.filter((d) => d.outcome !== "skipped_no_directory");
  const allDeleted =
    activeResults.length > 0 && activeResults.every((d) => d.outcome === "deleted");
  if (allDeleted) {
    const totalRemoved = activeResults.reduce((sum, d) => sum + d.removedDirectories, 0);
    const uniqueLabels = Array.from(new Set(activeResults.map((d) => d.driveLabel)));
    const preservedNote = activeResults.some((d) => d.preservedShowDirectory)
      ? "文件夹内还有其它内容，已保留作品文件夹。"
      : "";
    return `已取消追踪，并已${formatFromDriveList(uniqueLabels)}删除 ${totalRemoved} 个文件夹（已移入网盘回收站）。${preservedNote}${subTail}`;
  }

  // Mixed / offline / unverified / failed outcomes — report each drive honestly.
  const clauses: string[] = ["已取消追踪"];
  for (const d of drives) {
    switch (d.outcome) {
      case "deleted":
        clauses.push(
          d.preservedShowDirectory
            ? `${formatSingleDriveDeleted(d.driveLabel, d.removedDirectories)}（文件夹内还有其它内容，已保留作品文件夹）`
            : formatSingleDriveDeleted(d.driveLabel, d.removedDirectories),
        );
        break;
      case "skipped_offline":
        clauses.push(d.reason || `${d.driveLabel}当前离线，远端文件未删除`);
        break;
      case "skipped_unverified":
        clauses.push(
          d.reason || `${d.driveLabel}的目录结构与记录不一致，为安全起见未删除远端文件`,
        );
        break;
      case "skipped_no_directory":
        break;
      case "partial":
      case "failed":
        if (d.removedDirectories > 0 && d.reason) {
          clauses.push(`${formatSingleDriveDeleted(d.driveLabel, d.removedDirectories)}（${d.reason}）`);
        } else {
          clauses.push(
            d.reason || `${d.driveLabel}远端文件未删除，可在网盘中手动删除`,
          );
        }
        break;
    }
  }

  return `${clauses.join("；")}。${subTail}`;
}
