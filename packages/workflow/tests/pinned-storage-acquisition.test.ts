import { describe, expect, it } from "vitest";
import { InMemoryWorkflowRepository } from "../src/repository.js";
import { queueMovieAcquisition, queueSeriesInitialization, queueTrackingInitialization } from "../src/commands.js";
import type { MediaTitle, TrackedSeason } from "../src/domain.js";

const movieTitle: MediaTitle = {
  id: "tmdb_movie_986056",
  tmdbId: 986056,
  type: "movie",
  title: "雷霆特攻队*",
  originalTitle: "Thunderbolts*",
  year: 2025,
  aliases: ["Thunderbolts*"],
};

const tvTitle: MediaTitle = {
  id: "tmdb_tv_100",
  tmdbId: 100,
  type: "tv",
  title: "测试剧集",
  originalTitle: "Test Show",
  year: 2026,
  aliases: [],
};

describe("pinnedStorage acquisition audit stamping", () => {
  it("stamps pinnedStorageId only when explicitly pinned, keeping unpinned runs in unified multi-drive mode", async () => {
    const repo = new InMemoryWorkflowRepository();

    const unpinned = await queueMovieAcquisition({
      title: movieTitle,
      keyword: movieTitle.title,
      repository: repo,
      accountId: "acct_1",
      connectedStorageId: "cs_pan115",
    });
    expect(unpinned.status).toBe("queued");
    const unpinnedSnap = await repo.getWorkflowRunSnapshot(unpinned.workflowRunId!, "acct_1");
    expect(unpinnedSnap?.workflowRun.auditEvents[0]?.data?.pinnedStorageId).toBeUndefined();

    const pinnedQuark = await queueMovieAcquisition({
      title: movieTitle,
      keyword: movieTitle.title,
      repository: repo,
      accountId: "acct_1",
      connectedStorageId: "cs_quark",
      pinnedStorage: true,
    });
    expect(pinnedQuark.status).toBe("queued");
    const pinnedSnap = await repo.getWorkflowRunSnapshot(pinnedQuark.workflowRunId!, "acct_1");
    expect(pinnedSnap?.workflowRun.auditEvents[0]?.data?.pinnedStorageId).toBe("cs_quark");

    const season: TrackedSeason = {
      id: "tmdb_tv_100_s1",
      mediaTitleId: tvTitle.id,
      seasonNumber: 1,
      status: "active",
      qualityPreference: "4K",
      storageDirectoryId: "",
      totalEpisodes: 8,
      latestAiredEpisode: 4,
      latestAiredSource: "metadata",
    };

    const pinnedSeason = await queueTrackingInitialization({
      title: tvTitle,
      season,
      keyword: tvTitle.title,
      repository: repo,
      accountId: "acct_1",
      connectedStorageId: "cs_uc",
      pinnedStorage: true,
    });
    expect(pinnedSeason.status).toBe("queued");
    const seasonSnap = await repo.getWorkflowRunSnapshot(pinnedSeason.workflowRunId!, "acct_1");
    expect(
      seasonSnap?.workflowRun.auditEvents.find((e) => e.type === "tracking_request_queued")?.data?.pinnedStorageId,
    ).toBe("cs_uc");

    const pinnedSeries = await queueSeriesInitialization({
      title: { ...tvTitle, id: "tmdb_tv_101", tmdbId: 101 },
      seasons: [{ seasonNumber: 1, totalEpisodes: 6, latestAiredEpisode: 6 }],
      keyword: tvTitle.title,
      repository: repo,
      accountId: "acct_1",
      connectedStorageId: "cs_tianyi",
      pinnedStorage: true,
    });
    expect(pinnedSeries.status).toBe("queued");
    const seriesSnap = await repo.getWorkflowRunSnapshot(pinnedSeries.workflowRunId!, "acct_1");
    expect(seriesSnap?.workflowRun.auditEvents[0]?.data?.pinnedStorageId).toBe("cs_tianyi");
  });
});
