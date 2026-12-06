import { describe, expect, it } from "vitest";
import { formatUntrackMessage } from "./untrack-summary";

describe("formatUntrackMessage (§3.3.6 table coverage)", () => {
  it("unchecked -> preserves existing message verbatim", () => {
    expect(
      formatUntrackMessage({
        status: "untracked",
        deleteDriveFiles: false,
      }),
    ).toBe("已取消追踪（网盘文件已保留）。");
  });

  it("all drives deleted -> lists drive labels, folder count, and recycle-bin note", () => {
    expect(
      formatUntrackMessage({
        status: "untracked",
        deleteDriveFiles: true,
        fileCleanup: {
          drives: [
            { storageId: "a", driveLabel: "115", outcome: "deleted", removedDirectories: 1 },
            { storageId: "b", driveLabel: "夸克", outcome: "deleted", removedDirectories: 1 },
          ],
          localSubtitlesRemoved: 0,
        },
      }),
    ).toBe("已取消追踪，并已从 115、夸克删除 2 个文件夹（已移入网盘回收站）。");
  });

  it("one drive deleted + one drive offline -> reports each drive honestly", () => {
    expect(
      formatUntrackMessage({
        status: "untracked",
        deleteDriveFiles: true,
        fileCleanup: {
          drives: [
            { storageId: "a", driveLabel: "115", outcome: "deleted", removedDirectories: 1 },
            {
              storageId: "b",
              driveLabel: "夸克",
              outcome: "skipped_offline",
              removedDirectories: 0,
              reason: "夸克当前离线，远端文件未删除",
            },
          ],
          localSubtitlesRemoved: 0,
        },
      }),
    ).toBe("已取消追踪；115 已删除 1 个文件夹；夸克当前离线，远端文件未删除。");
  });

  it("drive structural verification failed -> explains safety skip", () => {
    expect(
      formatUntrackMessage({
        status: "untracked",
        deleteDriveFiles: true,
        fileCleanup: {
          drives: [
            {
              storageId: "t",
              driveLabel: "天翼",
              outcome: "skipped_unverified",
              removedDirectories: 0,
              reason: "天翼的目录结构与记录不一致，为安全起见未删除远端文件",
            },
          ],
          localSubtitlesRemoved: 0,
        },
      }),
    ).toBe("已取消追踪；天翼的目录结构与记录不一致，为安全起见未删除远端文件。");
  });

  it("partial season skip -> names deleted seasons and skipped seasons", () => {
    expect(
      formatUntrackMessage({
        status: "untracked",
        deleteDriveFiles: true,
        fileCleanup: {
          drives: [
            {
              storageId: "a",
              driveLabel: "115",
              outcome: "partial",
              removedDirectories: 2,
              deletedSeasons: [1, 2],
              skippedSeasons: [{ seasonNumber: 3, reason: "网盘目录结构已变化，为安全起见未删除第 3 季" }],
            },
          ],
          localSubtitlesRemoved: 0,
        },
      }),
    ).toBe("已取消追踪并删除第 1、2 季；第 3 季目录结构已变化，未删除。");
  });

  it("asks the user to wait for in-flight work and confirms no files were deleted if requested", () => {
    expect(
      formatUntrackMessage({
        status: "in_flight",
        deleteDriveFiles: true,
      }),
    ).toBe("获取或整理正在进行，请等待当前任务完成后再取消追踪（未删除任何文件）。");

    expect(
      formatUntrackMessage({
        status: "in_flight",
        deleteDriveFiles: false,
      }),
    ).toBe("获取或整理正在进行，请等待当前任务完成后再取消追踪。");
  });

  it("appends local external subtitle removal count when localSubtitlesRemoved > 0", () => {
    expect(
      formatUntrackMessage({
        status: "untracked",
        deleteDriveFiles: true,
        fileCleanup: {
          drives: [{ storageId: "a", driveLabel: "115", outcome: "deleted", removedDirectories: 1 }],
          localSubtitlesRemoved: 3,
        },
      }),
    ).toBe("已取消追踪，并已从 115 删除 1 个文件夹（已移入网盘回收站）。已同时移除 3 份本地外挂字幕。");
  });

  it("handles not_found and preservedShowDirectory note", () => {
    expect(formatUntrackMessage({ status: "not_found", deleteDriveFiles: true })).toBe(
      "该剧未在当前网盘追踪。",
    );
    expect(
      formatUntrackMessage({
        status: "untracked",
        deleteDriveFiles: true,
        fileCleanup: {
          drives: [
            {
              storageId: "a",
              driveLabel: "115",
              outcome: "deleted",
              removedDirectories: 2,
              preservedShowDirectory: true,
            },
          ],
          localSubtitlesRemoved: 0,
        },
      }),
    ).toContain("文件夹内还有其它内容，已保留作品文件夹。");
  });
});
