import { describe, expect, it, vi } from "vitest";
import {
  InMemoryWorkflowRepository,
  backfillVirtualEmbyCopies,
  countUnindexedVirtualEmbySeasons,
  createEpisodeStates,
  createSqliteWorkflowRepository,
  type PackageTreeFile,
  type PlaybackIndexDirectoryMapper,
  type StorageExecutor,
  type UpsertConnectedStorageInput,
} from "../src/index.js";

function makeStorage(id: string, provider = "pan115", label = "115网盘"): UpsertConnectedStorageInput {
  return {
    id,
    accountId: "acct_default",
    provider,
    providerUid: `uid_${id}`,
    label,
    payload: { cookie: "UID=1" },
    rootCid: "root",
    moviesCid: "movies",
    tvCid: "tv",
    animeCid: "anime",
    createdAt: "2026-12-01T00:00:00.000Z",
  };
}

class TreeExecutor {
  private readonly trees: Record<string, PackageTreeFile[]>;
  constructor(trees: Record<string, PackageTreeFile[]>) {
    this.trees = trees;
  }
  async listTree(input: { directoryId: string }) {
    return this.trees[input.directoryId] ?? [];
  }
}

describe("virtual-emby-backfill — empty-present healing, explicit fast-path, LLM mapper & cap (§2.6)", () => {
  it("heals empty present rows (Gundam 00), uses explicit SxxEyy fast-path without calling mapper, calls mapper once for [01] anime naming, honors scope, and never resurrects tombstones", async () => {
    const repo = createSqliteWorkflowRepository({ path: ":memory:" });
    await repo.upsertConnectedStorage(makeStorage("cs_115"));

    // 1. Gundam 00: S01E01 & S01E02 have empty `present` rows (`fileIds: []`), S01E03 is tombstoned!
    await repo.saveWorkflowRunSnapshot({
      accountId: "acct_default",
      connectedStorageId: "cs_115",
      title: {
        id: "tmdb_anime_14223",
        tmdbId: 14223,
        type: "anime",
        title: "机动战士高达00",
        originalTitle: "機動戦士ガンダム00",
        year: 2007,
        aliases: [],
      },
      season: {
        id: "tmdb_anime_14223_s1",
        mediaTitleId: "tmdb_anime_14223",
        seasonNumber: 1,
        status: "completed",
        qualityPreference: "1080p",
        storageDirectoryId: "dir_g00_s1",
        totalEpisodes: 3,
        latestAiredEpisode: 3,
        latestAiredSource: "metadata",
      },
      workflowRun: {
        id: "r_g00",
        kind: "type1_package_init",
        status: "succeeded",
        trackedSeasonId: "tmdb_anime_14223_s1",
        startedAt: "2026-11-20T00:00:00.000Z",
        finishedAt: "2026-11-20T00:01:00.000Z",
        auditEvents: [],
      },
      episodes: createEpisodeStates({
        trackedSeasonId: "tmdb_anime_14223_s1",
        seasonNumber: 1,
        totalEpisodes: 3,
        latestAiredEpisode: 3,
      }).map((ep) => ({ ...ep, obtained: true, verifiedFileIds: [] })),
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });
    await repo.upsertEpisodeCopies([
      {
        trackedSeasonId: "tmdb_anime_14223_s1",
        episodeCode: "S01E01",
        storageId: "cs_115",
        fileIds: [],
        sizeBytes: null,
        quality: "1080p",
        runId: "r_g00",
        recordedAt: "2026-11-20T00:01:00.000Z",
        bindingSource: "legacy",
      },
      {
        trackedSeasonId: "tmdb_anime_14223_s1",
        episodeCode: "S01E02",
        storageId: "cs_115",
        fileIds: [],
        sizeBytes: null,
        quality: "1080p",
        runId: "r_g00",
        recordedAt: "2026-11-20T00:01:00.000Z",
        bindingSource: "legacy",
      },
      {
        trackedSeasonId: "tmdb_anime_14223_s1",
        episodeCode: "S01E03",
        storageId: "cs_115",
        fileIds: ["deleted_e03"],
        sizeBytes: 1_200_000_000,
        quality: "1080p",
        runId: "r_g00",
        recordedAt: "2026-11-20T00:01:00.000Z",
        fileStatus: "missing_on_drive",
        verifiedAt: "2026-11-25T00:00:00.000Z",
      },
    ]);

    // 2. Explicit SxxEyy TV show (must take fast-path and NOT invoke mapper!)
    await repo.saveWorkflowRunSnapshot({
      accountId: "acct_default",
      connectedStorageId: "cs_115",
      title: {
        id: "tmdb_tv_1396",
        tmdbId: 1396,
        type: "tv",
        title: "绝命毒师",
        originalTitle: "Breaking Bad",
        year: 2008,
        aliases: [],
      },
      season: {
        id: "tmdb_tv_1396_s1",
        mediaTitleId: "tmdb_tv_1396",
        seasonNumber: 1,
        status: "completed",
        qualityPreference: "4K",
        storageDirectoryId: "dir_bb_s1",
        totalEpisodes: 1,
        latestAiredEpisode: 1,
        latestAiredSource: "metadata",
      },
      workflowRun: {
        id: "r_bb",
        kind: "type2_init",
        status: "succeeded",
        trackedSeasonId: "tmdb_tv_1396_s1",
        startedAt: "2026-11-20T00:00:00.000Z",
        finishedAt: "2026-11-20T00:01:00.000Z",
        auditEvents: [],
      },
      episodes: [
        {
          trackedSeasonId: "tmdb_tv_1396_s1",
          episodeCode: "S01E01",
          title: "Pilot",
          airDate: "2008-01-20",
          airStatus: "aired",
          obtained: true,
          metadataStatus: "confirmed",
          verifiedFileIds: [],
        },
      ],
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });

    const executor = new TreeExecutor({
      dir_g00_s1: [
        { path: "[DBD-Raws][机动战士高达00][01][1080P].mkv", providerFileId: "g00_v1", sizeBytes: 1_200_000_000 },
        { path: "[DBD-Raws][机动战士高达00][01][1080P].sc.ass", providerFileId: "g00_s1_sc", sizeBytes: 85_000 },
        { path: "[DBD-Raws][机动战士高达00][01][1080P].tc.ass", providerFileId: "g00_s1_tc", sizeBytes: 87_000 },
        { path: "[DBD-Raws][机动战士高达00][02][1080P].mkv", providerFileId: "g00_v2", sizeBytes: 1_250_000_000 },
        { path: "[DBD-Raws][机动战士高达00][03][1080P].mkv", providerFileId: "g00_v3_tombstoned", sizeBytes: 1_260_000_000 },
      ],
      dir_bb_s1: [
        { path: "Breaking.Bad.S01E01.2160p.mkv", providerFileId: "bb_v1", sizeBytes: 5_000_000_000 },
        { path: "Breaking.Bad.S01E01.2160p.chs.srt", providerFileId: "bb_s1", sizeBytes: 60_000 },
      ],
    }) as unknown as StorageExecutor;

    // Both seasons are detected as unindexed (including Gundam 00's empty `present` rows!)
    expect(await countUnindexedVirtualEmbySeasons(repo, "acct_default")).toEqual({
      unindexedSeasons: 2,
      unindexedMovies: 0,
      unindexedSeriesSeasons: 2,
    });
    expect(
      await countUnindexedVirtualEmbySeasons(repo, "acct_default", { tmdbId: 14223, mediaType: "anime" }),
    ).toEqual({
      unindexedSeasons: 1,
      unindexedMovies: 0,
      unindexedSeriesSeasons: 1,
    });

    // Without mapper -> Gundam 00 fails with `naming_needs_model` when scoped to 14223, Breaking Bad untouched!
    const noModelRes = await backfillVirtualEmbyCopies({
      repository: repo,
      accountId: "acct_default",
      scope: { tmdbId: 14223, mediaType: "anime" },
      mapper: null,
      perDriveDelayMs: 0,
      createExecutor: () => executor,
    });
    expect(noModelRes.totalSeasons).toBe(1);
    expect(noModelRes.indexedEpisodes).toBe(0);
    expect(noModelRes.failedSeasons).toBe(1);
    expect(noModelRes.failures).toEqual([
      expect.objectContaining({
        title: "机动战士高达00",
        seasonNumber: 1,
        reasonCode: "naming_needs_model",
      }),
    ]);
    // Breaking Bad was out of scope -> still unindexed
    expect(await repo.listEpisodeCopies("tmdb_tv_1396_s1")).toEqual([]);

    // Full backfill WITH mapper -> mapper called ONLY ONCE (for Gundam 00, NOT for Breaking Bad's explicit S01E01!)
    const mapper = vi.fn<PlaybackIndexDirectoryMapper>(async (input) => {
      expect(input.targetEpisodeCodes).toEqual(["S01E01", "S01E02"]); // Tombstoned S01E03 excluded!
      return [
        { episodeCode: "S01E01", videoFileIds: ["g00_v1"], subtitleFileIds: ["g00_s1_sc", "g00_s1_tc"] },
        { episodeCode: "S01E02", videoFileIds: ["g00_v2"], subtitleFileIds: [] },
      ];
    });

    const fullRes = await backfillVirtualEmbyCopies({
      repository: repo,
      accountId: "acct_default",
      mapper,
      perDriveDelayMs: 0,
      createExecutor: () => executor,
    });

    expect(mapper).toHaveBeenCalledTimes(1);
    expect(fullRes.indexedSeasons).toBe(2);
    expect(fullRes.indexedEpisodes).toBe(3); // G00 E01+E02 + BB E01
    expect(fullRes.failures).toEqual([]);

    const g00Copies = new Map((await repo.listEpisodeCopies("tmdb_anime_14223_s1")).map((c) => [c.episodeCode, c]));
    expect(g00Copies.get("S01E01")).toMatchObject({
      fileIds: ["g00_v1"],
      sizeBytes: 1_200_000_000,
      bindingSource: "directory_mapper",
      subtitleFiles: [
        { fileId: "g00_s1_sc", name: "[DBD-Raws][机动战士高达00][01][1080P].sc.ass", sizeBytes: 85_000 },
        { fileId: "g00_s1_tc", name: "[DBD-Raws][机动战士高达00][01][1080P].tc.ass", sizeBytes: 87_000 },
      ],
    });
    expect(g00Copies.get("S01E02")?.fileIds).toEqual(["g00_v2"]);
    // Tombstone untouched!
    expect(g00Copies.get("S01E03")?.fileStatus).toBe("missing_on_drive");
    expect(g00Copies.get("S01E03")?.fileIds).toEqual(["deleted_e03"]);

    // Breaking Bad fast-path attached stem-matched subtitle with bindingSource="explicit_name"
    const bbCopies = await repo.listEpisodeCopies("tmdb_tv_1396_s1");
    expect(bbCopies).toEqual([
      expect.objectContaining({
        episodeCode: "S01E01",
        fileIds: ["bb_v1"],
        bindingSource: "explicit_name",
        subtitleFiles: [{ fileId: "bb_s1", name: "Breaking.Bad.S01E01.2160p.chs.srt", sizeBytes: 60_000 }],
      }),
    ]);

    expect((await countUnindexedVirtualEmbySeasons(repo, "acct_default")).unindexedSeasons).toBe(0);
  });

  it("caps directory mapper invocations at 30 per backfill job and records mapper_limit for remaining seasons", async () => {
    const repo = new InMemoryWorkflowRepository();
    await repo.upsertConnectedStorage(makeStorage("cs_115"));
    const trees: Record<string, PackageTreeFile[]> = {};

    for (let i = 1; i <= 32; i += 1) {
      const dir = `dir_anime_${i}`;
      trees[dir] = [{ path: `[Sub][Anime ${i}][01].mkv`, providerFileId: `vid_${i}`, sizeBytes: 500_000_000 }];
      await repo.saveWorkflowRunSnapshot({
        accountId: "acct_default",
        connectedStorageId: "cs_115",
        title: {
          id: `tmdb_anime_${8000 + i}`,
          tmdbId: 8000 + i,
          type: "anime",
          title: `番剧 ${i}`,
          originalTitle: `Anime ${i}`,
          year: 2025,
          aliases: [],
        },
        season: {
          id: `tmdb_anime_${8000 + i}_s1`,
          mediaTitleId: `tmdb_anime_${8000 + i}`,
          seasonNumber: 1,
          status: "completed",
          qualityPreference: "1080p",
          storageDirectoryId: dir,
          totalEpisodes: 1,
          latestAiredEpisode: 1,
          latestAiredSource: "metadata",
        },
        workflowRun: {
          id: `r_${i}`,
          kind: "type1_package_init",
          status: "succeeded",
          trackedSeasonId: `tmdb_anime_${8000 + i}_s1`,
          startedAt: "2026-11-01T00:00:00.000Z",
          finishedAt: "2026-11-01T00:01:00.000Z",
          auditEvents: [],
        },
        episodes: [
          {
            trackedSeasonId: `tmdb_anime_${8000 + i}_s1`,
            episodeCode: "S01E01",
            title: "第1集",
            airDate: "2025-01-01",
            airStatus: "aired",
            obtained: true,
            metadataStatus: "confirmed",
            verifiedFileIds: [],
          },
        ],
        resourceSnapshots: [],
        decisions: [],
        transferAttempts: [],
        notifications: [],
      });
    }

    const mapper = vi.fn<PlaybackIndexDirectoryMapper>(async (input) => [
      { episodeCode: "S01E01", videoFileIds: [input.files[0]!.id], subtitleFileIds: [] },
    ]);

    const res = await backfillVirtualEmbyCopies({
      repository: repo,
      accountId: "acct_default",
      mapper,
      perDriveDelayMs: 0,
      createExecutor: () => new TreeExecutor(trees) as unknown as StorageExecutor,
    });

    expect(mapper).toHaveBeenCalledTimes(30);
    expect(res.indexedSeasons).toBe(30);
    expect(res.failedSeasons).toBe(2);
    expect(res.failures.filter((f) => f.reasonCode === "mapper_limit")).toHaveLength(2);
  });
});
