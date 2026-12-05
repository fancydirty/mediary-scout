import { describe, expect, it, vi } from "vitest";
import {
  backfillVirtualEmbyCopies,
  countUnindexedVirtualEmbySeasons,
  createSqliteWorkflowRepository,
  InMemoryWorkflowRepository,
  loadVirtualEmbyPlayableCounts,
  Pan115AuthError,
  type ConnectedStorage,
  type StorageExecutor,
  type VerifiedFile,
  type WorkflowRepository,
} from "../src/index.js";

function makeStorage(overrides: Partial<ConnectedStorage> & { id: string; provider: string }): ConnectedStorage {
  return {
    accountId: "acct_default",
    providerUid: `uid_${overrides.id}`,
    label: overrides.provider,
    payload: { cookie: "k=v" },
    rootCid: "root_1",
    moviesCid: "mov_1",
    tvCid: "tv_1",
    animeCid: "ani_1",
    status: "active",
    frozenReason: null,
    frozenAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeFile(
  id: string,
  name: string,
  sizeBytes: number,
  storageDirectoryId: string,
  episodeCode: string | null,
): VerifiedFile {
  return { id, providerFileId: id, name, sizeBytes, storageDirectoryId, episodeCode };
}

function makeFakeExecutor(filesByDir: Record<string, VerifiedFile[] | Error>): StorageExecutor {
  return {
    listVideoFiles: vi.fn(async (directoryId: string) => {
      const hit = filesByDir[directoryId];
      if (hit instanceof Error) throw hit;
      return hit ?? [];
    }),
  } as unknown as StorageExecutor;
}

describe("Virtual Emby historical library backfill", () => {
  it("counts and backfills legacy movies and TV seasons without resurrecting tombstoned copies", async () => {
    const repo = createSqliteWorkflowRepository({ path: ":memory:" });
    const s115 = makeStorage({ id: "cs_115", provider: "pan115", label: "115网盘" });
    const s123 = makeStorage({ id: "cs_123", provider: "pan123", label: "123云盘" });
    const sFrozen = makeStorage({
      id: "cs_frozen",
      provider: "guangya",
      status: "frozen",
      frozenReason: "token expired",
    });
    await repo.upsertConnectedStorage(s115);
    await repo.upsertConnectedStorage(s123);
    await repo.upsertConnectedStorage(sFrozen);
    await repo.setConnectedStorageStatus("cs_frozen", "frozen", "token expired", "2026-01-03T00:00:00.000Z");

    // 1. Legacy movie on 115 (obtained=true, empty verifiedFileIds, no episode_copies)
    await repo.saveWorkflowRunSnapshot({
      accountId: "acct_default",
      connectedStorageId: "cs_115",
      title: {
        id: "mt_interstellar",
        tmdbId: 157336,
        type: "movie",
        title: "星际穿越",
        originalTitle: "Interstellar",
        year: 2014,
        aliases: [],
        releaseDate: "2014-11-05",
        posterPath: "/poster.jpg",
        backdropPath: "/bg.jpg",
      },
      season: {
        id: "ts_interstellar",
        mediaTitleId: "mt_interstellar",
        seasonNumber: 1,
        totalEpisodes: 1,
        latestAiredEpisode: 1,
        latestAiredSource: "metadata",
        status: "completed",
        qualityPreference: "4K",
        storageDirectoryId: "dir_interstellar",
      },
      workflowRun: {
        id: "run_1",
        kind: "type2_init",
        status: "succeeded",
        trackedSeasonId: "ts_interstellar",
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:01:00.000Z",
        auditEvents: [],
      },
      episodes: [
        {
          trackedSeasonId: "ts_interstellar",
          episodeCode: "S01E01",
          airStatus: "aired",
          obtained: true,
          verifiedFileIds: [],
          metadataStatus: "confirmed",
          title: "星际穿越",
          airDate: "2014-11-05",
        },
      ],
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });

    // 2. Legacy TV season on 123: E01 already tombstoned missing_on_drive (must NOT be resurrected!),
    //    E02 & E03 have no episode_copies yet (must be indexed!).
    await repo.saveWorkflowRunSnapshot({
      accountId: "acct_default",
      connectedStorageId: "cs_123",
      title: {
        id: "mt_lurk",
        tmdbId: 21712,
        type: "tv",
        title: "潜伏",
        originalTitle: "Lurk",
        year: 2009,
        aliases: [],
        posterPath: "/lurk.jpg",
      },
      season: {
        id: "ts_lurk_s1",
        mediaTitleId: "mt_lurk",
        seasonNumber: 1,
        totalEpisodes: 3,
        latestAiredEpisode: 3,
        latestAiredSource: "metadata",
        status: "completed",
        qualityPreference: "4K",
        storageDirectoryId: "dir_lurk_s1",
      },
      workflowRun: {
        id: "run_2",
        kind: "type2_init",
        status: "succeeded",
        trackedSeasonId: "ts_lurk_s1",
        startedAt: "2026-01-02T00:00:00.000Z",
        finishedAt: "2026-01-02T00:01:00.000Z",
        auditEvents: [],
      },
      episodes: [
        {
          trackedSeasonId: "ts_lurk_s1",
          episodeCode: "S01E01",
          airStatus: "aired",
          obtained: true,
          verifiedFileIds: [],
          metadataStatus: "confirmed",
          title: "第1集",
          airDate: "2009-04-01",
        },
        {
          trackedSeasonId: "ts_lurk_s1",
          episodeCode: "S01E02",
          airStatus: "aired",
          obtained: true,
          verifiedFileIds: [],
          metadataStatus: "confirmed",
          title: "第2集",
          airDate: "2009-04-02",
        },
        {
          trackedSeasonId: "ts_lurk_s1",
          episodeCode: "S01E03",
          airStatus: "aired",
          obtained: true,
          verifiedFileIds: [],
          metadataStatus: "confirmed",
          title: "第3集",
          airDate: "2009-04-03",
        },
        {
          trackedSeasonId: "ts_lurk_s1",
          episodeCode: "S01E04",
          airStatus: "aired",
          obtained: false,
          verifiedFileIds: [],
          metadataStatus: "confirmed",
          title: "第4集",
          airDate: "2009-04-04",
        },
      ],
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });
    // Tombstone E01 as user-deleted on drive
    await repo.upsertEpisodeCopies([
      {
        trackedSeasonId: "ts_lurk_s1",
        episodeCode: "S01E01",
        storageId: "cs_123",
        fileIds: ["old_deleted_e01"],
        sizeBytes: 5_000_000_000,
        quality: "4K",
        runId: "old_run",
        recordedAt: "2026-01-02T00:00:00.000Z",
        fileStatus: "missing_on_drive",
        verifiedAt: "2026-01-05T00:00:00.000Z",
      },
    ]);

    // 3. Frozen drive season — should NOT be counted or scanned
    await repo.saveWorkflowRunSnapshot({
      accountId: "acct_default",
      connectedStorageId: "cs_frozen",
      title: {
        id: "mt_frozen",
        tmdbId: 999999,
        type: "movie",
        title: "Frozen Movie",
        originalTitle: "Frozen Movie",
        year: 2026,
        aliases: [],
      },
      season: {
        id: "ts_frozen",
        mediaTitleId: "mt_frozen",
        seasonNumber: 1,
        totalEpisodes: 1,
        latestAiredEpisode: 1,
        latestAiredSource: "metadata",
        status: "completed",
        qualityPreference: "1080p",
        storageDirectoryId: "dir_frozen",
      },
      workflowRun: {
        id: "run_3",
        kind: "type2_init",
        status: "succeeded",
        trackedSeasonId: "ts_frozen",
        startedAt: "2026-01-03T00:00:00.000Z",
        finishedAt: "2026-01-03T00:01:00.000Z",
        auditEvents: [],
      },
      episodes: [
        {
          trackedSeasonId: "ts_frozen",
          episodeCode: "S01E01",
          airStatus: "aired",
          obtained: true,
          verifiedFileIds: [],
          metadataStatus: "confirmed",
          title: "Frozen Movie",
          airDate: "2026-01-01",
        },
      ],
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });

    // Before backfill: 0 playable items, 2 unindexed seasons (1 movie + 1 series season)
    const beforePlayable = await loadVirtualEmbyPlayableCounts(repo, "acct_default");
    expect(beforePlayable).toEqual({ movies: 0, series: 0, episodes: 0 });
    const beforeUnindexed = await countUnindexedVirtualEmbySeasons(repo, "acct_default");
    expect(beforeUnindexed).toEqual({
      unindexedSeasons: 2,
      unindexedMovies: 1,
      unindexedSeriesSeasons: 1,
    });

    const exec115 = makeFakeExecutor({
      dir_interstellar: [
        // Even an oversized trailer/featurette file must be skipped in favor of the feature film
        makeFile("fid_trailer_huge", "Interstellar.Official.Trailer.4K.mkv", 200_000_000_000, "dir_interstellar", null),
        makeFile("fid_interstellar_4k", "Interstellar.2014.2160p.REMUX.mkv", 114_000_000_000, "dir_interstellar", null),
      ],
    });
    const exec123 = makeFakeExecutor({
      dir_lurk_s1: [
        // Even if an E01 file appeared in listing, tombstoned E01 must stay untouched
        makeFile("fid_lurk_e01_reappeared", "Lurk.S01E01.2160p.mkv", 6_000_000_000, "dir_lurk_s1", "S01E01"),
        makeFile("fid_lurk_e02", "Lurk.S01E02.2160p.mkv", 6_100_000_000, "dir_lurk_s1", "S01E02"),
        makeFile("fid_lurk_e02_sample", "Lurk.S01E02.sample.mkv", 5_000_000, "dir_lurk_s1", "S01E02"),
        makeFile("fid_lurk_e03", "Lurk.EP03.4K.mkv", 6_200_000_000, "dir_lurk_s1", null),
        // Stray unverified file for obtained=false episode S01E04 must NOT be indexed
        makeFile("fid_lurk_e04_stray", "Lurk.S01E04.2160p.mkv", 6_300_000_000, "dir_lurk_s1", "S01E04"),
      ],
    });

    const progressUpdates: number[] = [];
    const result = await backfillVirtualEmbyCopies({
      repository: repo,
      accountId: "acct_default",
      perDriveDelayMs: 0,
      now: () => new Date("2026-11-29T00:00:00.000Z"),
      createExecutor: (storage) => (storage.id === "cs_115" ? exec115 : exec123),
      onProgress: (p) => progressUpdates.push(p.scannedSeasons),
    });

    expect(result.totalSeasons).toBe(2);
    expect(result.scannedSeasons).toBe(2);
    expect(result.indexedSeasons).toBe(2);
    expect(result.indexedEpisodes).toBe(3); // 1 movie + E02 + E03 (NOT E01!)
    expect(result.failedSeasons).toBe(0);
    expect(progressUpdates.at(-1)).toBe(2);

    // Movie picked the 114 GB main file, NOT the 15 MB trailer
    const movieCopies = await repo.listEpisodeCopies("ts_interstellar");
    expect(movieCopies).toHaveLength(1);
    expect(movieCopies[0]?.fileIds).toEqual(["fid_interstellar_4k"]);
    expect(movieCopies[0]?.sizeBytes).toBe(114_000_000_000);
    expect(movieCopies[0]?.fileStatus ?? "present").toBe("present");

    // TV preserved E01 tombstone, filtered out 5 MB sample on E02, and inferred EP03 -> S01E03
    const tvCopies = await repo.listEpisodeCopies("ts_lurk_s1");
    const byCode = new Map(tvCopies.map((c) => [c.episodeCode, c]));
    expect(byCode.get("S01E01")?.fileStatus).toBe("missing_on_drive");
    expect(byCode.get("S01E01")?.fileIds).toEqual(["old_deleted_e01"]);
    expect(byCode.get("S01E02")?.fileIds).toEqual(["fid_lurk_e02"]);
    expect(byCode.get("S01E03")?.fileIds).toEqual(["fid_lurk_e03"]);
    expect(byCode.has("S01E04")).toBe(false);

    // After backfill: Virtual Emby now sees 1 movie, 1 series, 2 playable episodes; 0 unindexed!
    const afterPlayable = await loadVirtualEmbyPlayableCounts(repo, "acct_default");
    expect(afterPlayable).toEqual({ movies: 1, series: 1, episodes: 2 });
    const afterUnindexed = await countUnindexedVirtualEmbySeasons(repo, "acct_default");
    expect(afterUnindexed.unindexedSeasons).toBe(0);

    // Concurrent tombstone written after discovery must win over atomic insertEpisodeCopiesIfAbsent
    await repo.setEpisodeCopyFileStatus({
      trackedSeasonId: "ts_lurk_s1",
      episodeCode: "S01E02",
      storageId: "cs_123",
      fileStatus: "missing_on_drive",
      verifiedAt: "2026-11-29T01:00:00.000Z",
    });
    const raceInserted = await repo.insertEpisodeCopiesIfAbsent([
      {
        trackedSeasonId: "ts_lurk_s1",
        episodeCode: "S01E02",
        storageId: "cs_123",
        fileIds: ["fid_lurk_e02_race"],
        sizeBytes: 6_100_000_000,
        quality: "4K",
        runId: "virtual_emby_backfill",
        recordedAt: "2026-11-29T01:00:01.000Z",
        fileStatus: "present",
        verifiedAt: "2026-11-29T01:00:01.000Z",
      },
    ]);
    expect(raceInserted).toBe(0);
    const postRaceCopies = await repo.listEpisodeCopies("ts_lurk_s1");
    expect(postRaceCopies.find((c) => c.episodeCode === "S01E02")?.fileStatus).toBe("missing_on_drive");
  });

  it("stops scanning a drive immediately on auth failure without blocking sibling drives", async () => {
    const repo = createSqliteWorkflowRepository({ path: ":memory:" });
    await repo.upsertConnectedStorage(makeStorage({ id: "cs_115", provider: "pan115" }));
    await repo.upsertConnectedStorage(makeStorage({ id: "cs_123", provider: "pan123" }));

    for (const [id, tmdbId, storageId, dir] of [
      ["ts_m1", 101, "cs_115", "dir_1"],
      ["ts_m2", 102, "cs_115", "dir_2"],
      ["ts_m3", 103, "cs_123", "dir_3"],
    ] as const) {
      await repo.saveWorkflowRunSnapshot({
        accountId: "acct_default",
        connectedStorageId: storageId,
        title: {
          id: `mt_${tmdbId}`,
          tmdbId,
          type: "movie",
          title: `Movie ${tmdbId}`,
          originalTitle: `Movie ${tmdbId}`,
          year: 2026,
          aliases: [],
        },
        season: {
          id,
          mediaTitleId: `mt_${tmdbId}`,
          seasonNumber: 1,
          totalEpisodes: 1,
          latestAiredEpisode: 1,
          latestAiredSource: "metadata",
          status: "completed",
          qualityPreference: "4K",
          storageDirectoryId: dir,
        },
        workflowRun: {
          id: `run_${tmdbId}`,
          kind: "type2_init",
          status: "succeeded",
          trackedSeasonId: id,
          startedAt: "2026-01-01T00:00:00.000Z",
          finishedAt: "2026-01-01T00:01:00.000Z",
          auditEvents: [],
        },
        episodes: [
          {
            trackedSeasonId: id,
            episodeCode: "S01E01",
            airStatus: "aired",
            obtained: true,
            verifiedFileIds: [],
            metadataStatus: "confirmed",
            title: `Movie ${tmdbId}`,
            airDate: "2026-01-01",
          },
        ],
        resourceSnapshots: [],
        decisions: [],
        transferAttempts: [],
        notifications: [],
      });
    }

    const exec115 = makeFakeExecutor({
      dir_1: new Pan115AuthError("cookie expired"),
      dir_2: [makeFile("should_not_reach", "x.mkv", 1_000_000, "dir_2", null)],
    });
    const exec123 = makeFakeExecutor({
      dir_3: [makeFile("fid_m3", "m3.mkv", 2_000_000_000, "dir_3", null)],
    });

    const result = await backfillVirtualEmbyCopies({
      repository: repo,
      accountId: "acct_default",
      perDriveDelayMs: 0,
      createExecutor: (s) => (s.id === "cs_115" ? exec115 : exec123),
    });

    expect(result.totalSeasons).toBe(3);
    expect(result.scannedSeasons).toBe(3);
    expect(result.indexedSeasons).toBe(1);
    expect(result.failedSeasons).toBe(2);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(/登录凭证已失效/);
    // Stopped 115 after first auth error instead of calling dir_2
    expect(result.cancelled).toBe(false);
    expect(exec115.listVideoFiles).toHaveBeenCalledTimes(1);
    expect(exec123.listVideoFiles).toHaveBeenCalledTimes(1);
  });

  it("accounts for remaining directories and reports cancelled=true when aborted mid-scan", async () => {
    const repo = createSqliteWorkflowRepository({ path: ":memory:" });
    await repo.upsertConnectedStorage(makeStorage({ id: "cs_115", provider: "pan115" }));
    for (const [id, tmdbId, dir] of [
      ["ts_c1", 201, "dir_c1"],
      ["ts_c2", 202, "dir_c2"],
    ] as const) {
      await repo.saveWorkflowRunSnapshot({
        accountId: "acct_default",
        connectedStorageId: "cs_115",
        title: {
          id: `mt_${tmdbId}`,
          tmdbId,
          type: "movie",
          title: `Movie ${tmdbId}`,
          originalTitle: `Movie ${tmdbId}`,
          year: 2026,
          aliases: [],
        },
        season: {
          id,
          mediaTitleId: `mt_${tmdbId}`,
          seasonNumber: 1,
          totalEpisodes: 1,
          latestAiredEpisode: 1,
          latestAiredSource: "metadata",
          status: "completed",
          qualityPreference: "4K",
          storageDirectoryId: dir,
        },
        workflowRun: {
          id: `run_${tmdbId}`,
          kind: "type2_init",
          status: "succeeded",
          trackedSeasonId: id,
          startedAt: "2026-01-01T00:00:00.000Z",
          finishedAt: "2026-01-01T00:01:00.000Z",
          auditEvents: [],
        },
        episodes: [
          {
            trackedSeasonId: id,
            episodeCode: "S01E01",
            airStatus: "aired",
            obtained: true,
            verifiedFileIds: [],
            metadataStatus: "confirmed",
            title: `Movie ${tmdbId}`,
            airDate: "2026-01-01",
          },
        ],
        resourceSnapshots: [],
        decisions: [],
        transferAttempts: [],
        notifications: [],
      });
    }

    const abortController = new AbortController();
    const exec115 = {
      listVideoFiles: vi.fn(async (dir: string) => {
        abortController.abort();
        return [makeFile(`fid_${dir}`, `Movie.${dir}.mkv`, 5_000_000_000, dir, null)];
      }),
    } as unknown as StorageExecutor;

    const result = await backfillVirtualEmbyCopies({
      repository: repo,
      accountId: "acct_default",
      perDriveDelayMs: 0,
      signal: abortController.signal,
      createExecutor: () => exec115,
    });

    expect(result.cancelled).toBe(true);
    expect(result.totalSeasons).toBe(2);
    expect(result.scannedSeasons).toBe(2);
    expect(result.indexedSeasons).toBe(1);
    expect(result.failedSeasons).toBe(1);
    expect(result.errors[0]).toMatch(/已取消/);
  });

  it("enforces identical insertEpisodeCopiesIfAbsent and compareAndSetAccountSetting semantics across InMemory and SQLite repositories", async () => {
    const engines: Array<{ name: string; create: () => WorkflowRepository }> = [
      { name: "in-memory", create: () => new InMemoryWorkflowRepository() },
      { name: "sqlite", create: () => createSqliteWorkflowRepository({ path: ":memory:" }) },
    ];

    for (const engine of engines) {
      const repo = engine.create();
      // 1. insertEpisodeCopiesIfAbsent: present row, tombstone row, null verifiedAt, duplicate, and `::` delimiter collision check
      const firstCount = await repo.insertEpisodeCopiesIfAbsent!([
        {
          trackedSeasonId: "a::b",
          episodeCode: "S01E01",
          storageId: "c",
          fileIds: ["f1"],
          sizeBytes: 1234.9,
          quality: "4K",
          runId: "r1",
          recordedAt: "2026-01-01T00:00:00.000Z",
          fileStatus: "present",
          verifiedAt: null,
        },
        {
          trackedSeasonId: "a",
          episodeCode: "b::S01E01",
          storageId: "c",
          fileIds: ["f2"],
          sizeBytes: 5678,
          quality: null,
          runId: "r1",
          recordedAt: "2026-01-01T00:00:00.000Z",
          fileStatus: "missing_on_drive",
          verifiedAt: "2026-01-02T00:00:00.000Z",
        },
      ]);
      expect(firstCount, `${engine.name} initial insert count`).toBe(2);

      // Re-inserting existing keys (present or tombstone) must insert 0 and preserve existing rows
      const dupCount = await repo.insertEpisodeCopiesIfAbsent!([
        {
          trackedSeasonId: "a::b",
          episodeCode: "S01E01",
          storageId: "c",
          fileIds: ["f1_dup"],
          sizeBytes: 9999,
          quality: "1080p",
          runId: "r2",
          recordedAt: "2026-01-03T00:00:00.000Z",
          fileStatus: "missing_on_drive",
          verifiedAt: "2026-01-03T00:00:00.000Z",
        },
        {
          trackedSeasonId: "a",
          episodeCode: "b::S01E01",
          storageId: "c",
          fileIds: ["f2_dup"],
          sizeBytes: 9999,
          quality: "4K",
          runId: "r2",
          recordedAt: "2026-01-03T00:00:00.000Z",
          fileStatus: "present",
          verifiedAt: "2026-01-03T00:00:00.000Z",
        },
      ]);
      expect(dupCount, `${engine.name} duplicate insert count`).toBe(0);

      const copiesA = await repo.listEpisodeCopies!("a::b");
      const copiesB = await repo.listEpisodeCopies!("a");
      expect(copiesA, `${engine.name} present row`).toEqual([
        {
          trackedSeasonId: "a::b",
          episodeCode: "S01E01",
          storageId: "c",
          fileIds: ["f1"],
          sizeBytes: 1234,
          quality: "4K",
          runId: "r1",
          recordedAt: "2026-01-01T00:00:00.000Z",
        },
      ]);
      expect(copiesB, `${engine.name} tombstone row`).toEqual([
        {
          trackedSeasonId: "a",
          episodeCode: "b::S01E01",
          storageId: "c",
          fileIds: ["f2"],
          sizeBytes: 5678,
          quality: null,
          runId: "r1",
          recordedAt: "2026-01-01T00:00:00.000Z",
          fileStatus: "missing_on_drive",
          verifiedAt: "2026-01-02T00:00:00.000Z",
        },
      ]);

      // 1b. Existing `present` row with empty `fileIds: []` CAN be repaired,
      // while an empty `missing_on_drive` tombstone must NEVER be resurrected.
      expect(
        await repo.insertEpisodeCopiesIfAbsent!([
          {
            trackedSeasonId: "empty_repair",
            episodeCode: "S01E01",
            storageId: "c",
            fileIds: [],
            sizeBytes: 1000,
            quality: null,
            runId: "r_empty",
            recordedAt: "2026-01-01T00:00:00.000Z",
            fileStatus: "present",
            verifiedAt: null,
          },
          {
            trackedSeasonId: "empty_tombstone",
            episodeCode: "S01E01",
            storageId: "c",
            fileIds: [],
            sizeBytes: 1000,
            quality: null,
            runId: "r_tomb",
            recordedAt: "2026-01-01T00:00:00.000Z",
            fileStatus: "missing_on_drive",
            verifiedAt: "2026-01-02T00:00:00.000Z",
          },
        ]),
        `${engine.name} seed empty rows`,
      ).toBe(2);

      expect(
        await repo.insertEpisodeCopiesIfAbsent!([
          {
            trackedSeasonId: "empty_repair",
            episodeCode: "S01E01",
            storageId: "c",
            fileIds: ["repaired_f1"],
            sizeBytes: 2048,
            quality: "1080p",
            runId: "virtual_emby_backfill",
            recordedAt: "2026-01-04T00:00:00.000Z",
            fileStatus: "present",
            verifiedAt: "2026-01-04T00:00:00.000Z",
          },
          {
            trackedSeasonId: "empty_tombstone",
            episodeCode: "S01E01",
            storageId: "c",
            fileIds: ["should_not_resurrect"],
            sizeBytes: 2048,
            quality: "1080p",
            runId: "virtual_emby_backfill",
            recordedAt: "2026-01-04T00:00:00.000Z",
            fileStatus: "present",
            verifiedAt: "2026-01-04T00:00:00.000Z",
          },
        ]),
        `${engine.name} repair empty present row only`,
      ).toBe(1);

      expect((await repo.listEpisodeCopies!("empty_repair"))[0]?.fileIds, `${engine.name} repaired fileIds`).toEqual([
        "repaired_f1",
      ]);
      expect((await repo.listEpisodeCopies!("empty_tombstone"))[0]?.fileIds, `${engine.name} tombstone intact`).toEqual(
        [],
      );

      // 2. compareAndSetAccountSetting: initial claim, competing claim fails, same-value CAS fails, valid transition succeeds
      expect(await repo.compareAndSetAccountSetting("acct_1", "lease_key", null, "v1")).toBe(true);
      expect(await repo.compareAndSetAccountSetting("acct_1", "lease_key", null, "v2")).toBe(false);
      expect(await repo.compareAndSetAccountSetting("acct_1", "lease_key", "v1", "v1")).toBe(false);
      expect(await repo.compareAndSetAccountSetting("acct_1", "lease_key", "wrong", "v2")).toBe(false);
      expect(await repo.compareAndSetAccountSetting("acct_1", "lease_key", "v1", "v2")).toBe(true);
      expect(await repo.getAccountSetting("acct_1", "lease_key")).toBe("v2");
    }
  });
});
