import { beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRepository } from "@media-track/workflow";
import type { CinemaLibraryData } from "../cinema-library";

let repo: InMemoryWorkflowRepository;
let mockLib: CinemaLibraryData;

vi.mock("../demo-mode", () => ({
  isDemoMode: () => false,
}));

vi.mock("../cinema-library", () => ({
  getCinemaLibraryData: async () => mockLib,
}));

vi.mock("../workflow-runtime", () => ({
  getCurrentAccountId: async () => "acct_default",
  getWorkflowRepository: () => repo,
}));

import { getSpacesPageData } from "./server-data";

describe("M3 Spaces server-data (run snapshots, attention parity, series watched semantics)", () => {
  beforeEach(() => {
    repo = new InMemoryWorkflowRepository();
  });

  it("preserves workflowRunId/mediaType/canRetry/isForeignWork, keeps attention consistent across top-30 notices, and does not mark a 24-ep series watched after only 1 episode", async () => {
    // Seed a failed retriable workflow run for notice #15 (beyond top 12, inside top 30!)
    const failedRunId = "run_failed_15";
    vi.spyOn(repo, "getWorkflowRunSnapshot").mockImplementation(async (runId) => {
      if (runId === failedRunId) {
        return {
          title: { type: "tv" },
          workflowRun: { status: "failed", kind: "type1_package_init" },
        } as unknown as Awaited<ReturnType<InMemoryWorkflowRepository["getWorkflowRunSnapshot"]>>;
      }
      return null;
    });

    const okNotices = Array.from({ length: 14 }, (_, i) => ({
      id: `ok_${i}`,
      workflowRunId: `run_ok_${i}`,
      kind: "season_updated" as const,
      title: `正常更新 ${i}`,
      body: "已入库",
      createdAt: `2026-11-30T10:${String(59 - i).padStart(2, "0")}:00.000Z`,
    }));

    mockLib = {
      heroItems: [],
      continueWatching: [],
      inProgress: [],
      libraryCount: 2,
      hasSpaceAttention: true,
      posterEntries: [
        {
          tmdbId: 101,
          title: "24集长番",
          year: 2026,
          type: "anime",
          posterPath: null,
          backdropPath: null,
          overview: "",
          state: "complete",
          airing: false,
          seasonCount: 1,
          obtainedEpisodes: 24,
          totalAiredEpisodes: 24,
          totalEpisodes: 24,
          releaseDate: null,
        },
        {
          tmdbId: 202,
          title: "单部电影",
          year: 2025,
          type: "movie",
          posterPath: null,
          backdropPath: null,
          overview: "",
          state: "complete",
          airing: false,
          seasonCount: 1,
          obtainedEpisodes: 1,
          totalAiredEpisodes: 1,
          totalEpisodes: 1,
          releaseDate: "2025-01-01",
        },
      ],
      rawProgressRows: [
        // Only episode 1 of 24 watched -> series MUST NOT be marked completely watched!
        {
          accountId: "acct_default",
          tmdbId: 101,
          mediaType: "anime",
          seasonNumber: 1,
          episodeNumber: 1,
          positionTicks: 0,
          durationTicks: 1000,
          played: true,
          playCount: 1,
          lastPlayedAt: "2026-11-30T09:00:00.000Z",
        },
        // Movie played -> MUST be marked watched!
        {
          accountId: "acct_default",
          tmdbId: 202,
          mediaType: "movie",
          seasonNumber: 1,
          episodeNumber: 1,
          positionTicks: 0,
          durationTicks: 1000,
          played: true,
          playCount: 1,
          lastPlayedAt: "2026-11-30T09:00:00.000Z",
        },
      ],
      rawStorages: [],
      rawTrackedStates: [],
      rawNotifications: [
        ...okNotices,
        {
          id: "warn_15",
          workflowRunId: failedRunId,
          kind: "transfer_failed" as const,
          title: "黑镜",
          body: "转存失败",
          createdAt: "2026-11-30T08:00:00.000Z",
          report: {
            titleName: "黑镜",
            seasonLabel: "第 1 季",
            status: "failed" as const,
            lines: ["片源转存失败"],
            newlyObtained: [],
            realMissing: ["E01"],
            tmdbId: 42009,
          },
        },
        {
          id: "foreign_16",
          workflowRunId: "run_foreign_16",
          kind: "foreign_work_detected" as const,
          title: "异片核对",
          body: "需要确认片名",
          createdAt: "2026-11-30T07:59:00.000Z",
        },
      ],
    };

    const data = await getSpacesPageData();
    // Series with only 1/24 episodes played is NOT in playedKeys; movie IS in playedKeys!
    expect(data.playedKeys).toEqual(["movie:202"]);

    // Notice #15 & #16 inside top-30 window MUST surface in actionableNotices so hasSpaceAttention never lies!
    expect(data.actionableNotices).toHaveLength(2);
    const failed = data.actionableNotices.find((n) => n.id === "warn_15");
    expect(failed).toMatchObject({
      workflowRunId: failedRunId,
      mediaType: "tv",
      canRetry: true,
      isForeignWork: false,
      tone: "warn",
    });
    const foreign = data.actionableNotices.find((n) => n.id === "foreign_16");
    expect(foreign).toMatchObject({
      workflowRunId: "run_foreign_16",
      isForeignWork: true,
      tone: "warn",
    });
  });
});
