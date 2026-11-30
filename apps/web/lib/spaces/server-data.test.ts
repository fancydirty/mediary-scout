import { beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRepository } from "@media-track/workflow";
import type { CinemaLibraryData } from "../cinema-library";

vi.mock("server-only", () => ({}));

let repo: InMemoryWorkflowRepository;
let mockLib: CinemaLibraryData;
let mockQualityPreference: "high" | "medium" | undefined = "high";
let mockDailySweepTimes: string[] = ["06:00", "20:00"];

vi.mock("../demo-mode", () => ({
  isDemoMode: () => false,
}));

vi.mock("../cinema-library", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../cinema-library")>();
  return {
    ...actual,
    getCinemaLibraryData: async () => mockLib,
  };
});

vi.mock("../workflow-runtime", () => ({
  getCurrentAccountId: async () => "acct_default",
  getWorkflowRepository: () => repo,
  getAccountScopedSettings: () => repo,
  getQualityPreference: async () => mockQualityPreference,
  getSelectionPreference: async () => undefined,
  getPausedAutoChaseIds: async () => [],
  getDailySweepTimes: async () => mockDailySweepTimes,
}));

import { computeSpacesLiveFingerprint, getSpacesPageData } from "./server-data";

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
    expect(data.scheduleSettings).toEqual({
      qualityPreference: "high",
      dailySweepTimes: ["06:00", "20:00"],
      hasCustomSelectionPreference: false,
      customSelectionPreview: null,
      pausedChaseKeys: [],
    });
    expect(data.stateFingerprint).toMatch(/^[a-f0-9]{16}$/);
  });

  it("keeps routine no_coverage/partial out of hasSpaceAttention & actionableNotices while computing live fingerprints sensitive to Emby progress and frozen drives", async () => {
    const nowIso = new Date().toISOString();
    mockQualityPreference = "medium";
    mockDailySweepTimes = ["08:30"];
    mockLib = {
      heroItems: [],
      continueWatching: [],
      inProgress: [],
      libraryCount: 1,
      hasSpaceAttention: false,
      posterEntries: [],
      rawProgressRows: [],
      rawStorages: [
        {
          id: "cs_1",
          accountId: "acct_default",
          provider: "pan115",
          providerUid: "u1",
          label: "115主力盘",
          payload: {},
          rootCid: null,
          moviesCid: null,
          tvCid: null,
          animeCid: null,
          status: "active",
          frozenReason: null,
          frozenAt: null,
          createdAt: nowIso,
        },
      ],
      rawTrackedStates: [],
      rawNotifications: [
        {
          id: "nocov_1",
          workflowRunId: "run_nc_1",
          kind: "no_coverage",
          title: "冷门老片",
          body: "暂未找到可用片源",
          createdAt: nowIso,
        },
      ],
    };

    const data1 = await getSpacesPageData();
    expect(data1.hasSpaceAttention).toBe(false);
    expect(data1.actionableNotices).toHaveLength(0);
    expect(data1.recentNotices[0]?.tone).toBe("muted");
    expect(data1.scheduleSettings).toEqual({
      qualityPreference: "medium",
      dailySweepTimes: ["08:30"],
      hasCustomSelectionPreference: false,
      customSelectionPreview: null,
      pausedChaseKeys: [],
    });

    // Fingerprint changes immediately when Emby marks an episode played or a drive freezes
    const fpBase = computeSpacesLiveFingerprint({
      trackedStates: [],
      progressRows: [],
      storages: mockLib.rawStorages,
      notifications: mockLib.rawNotifications,
      spaces: [],
      scheduleSettings: data1.scheduleSettings,
    });
    const fpAfterEmby = computeSpacesLiveFingerprint({
      trackedStates: [],
      progressRows: [
        {
          accountId: "acct_default",
          tmdbId: 101,
          mediaType: "tv",
          seasonNumber: 1,
          episodeNumber: 3,
          positionTicks: 0,
          durationTicks: 2400_0000000,
          played: true,
          playCount: 1,
          lastPlayedAt: nowIso,
        },
      ],
      storages: mockLib.rawStorages,
      notifications: mockLib.rawNotifications,
      spaces: [],
      scheduleSettings: data1.scheduleSettings,
    });
    const fpAfterFreeze = computeSpacesLiveFingerprint({
      trackedStates: [],
      progressRows: [],
      storages: [{ ...mockLib.rawStorages[0]!, status: "frozen", frozenReason: "登录失效" }],
      notifications: mockLib.rawNotifications,
      spaces: [],
      scheduleSettings: data1.scheduleSettings,
    });
    expect(fpAfterEmby).not.toBe(fpBase);
    expect(fpAfterFreeze).not.toBe(fpBase);
  });
});
