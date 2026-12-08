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
  type WorkflowRepository,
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

async function saveLegacySeason(
  repo: WorkflowRepository,
  tmdbId: number,
  storageId: string,
  totalEpisodes: number,
  title = `Show ${tmdbId}`,
) {
  const trackedSeasonId = `season-${tmdbId}`;
  const directoryId = `dir-${tmdbId}`;
  const episodes = createEpisodeStates({ trackedSeasonId, seasonNumber: 1, totalEpisodes, latestAiredEpisode: totalEpisodes })
    .map((ep) => ({ ...ep, obtained: true, verifiedFileIds: [] }));
  await repo.saveWorkflowRunSnapshot({
    accountId: "acct_default",
    connectedStorageId: storageId,
    title: { id: `title-${tmdbId}`, tmdbId, type: "tv", title, originalTitle: title, year: 2025, aliases: [] },
    season: {
      id: trackedSeasonId, mediaTitleId: `title-${tmdbId}`, seasonNumber: 1, storageDirectoryId: directoryId,
      totalEpisodes, latestAiredEpisode: totalEpisodes, latestAiredSource: "metadata", status: "completed", qualityPreference: "1080p",
    },
    workflowRun: {
      id: `run-${tmdbId}`, kind: "type1_package_init", status: "succeeded", trackedSeasonId,
      startedAt: "2026-11-01T00:00:00.000Z", finishedAt: "2026-11-01T00:01:00.000Z", auditEvents: [],
    },
    episodes,
    resourceSnapshots: [], decisions: [], transferAttempts: [], notifications: [],
  });
  return { trackedSeasonId, directoryId, episodeCodes: episodes.map((ep) => ep.episodeCode) };
}

const driveIds = ["cs_115", "cs_123", "cs_uc"] as const;
async function seedThreeDrives(repo: InMemoryWorkflowRepository) {
  for (const [index, provider] of ["pan115", "pan123", "uc"].entries()) {
    await repo.upsertConnectedStorage(makeStorage(driveIds[index]!, provider, provider));
  }
}

const pendingVideo = (id: string): PackageTreeFile => ({ path: "Show-01.mkv", providerFileId: id, sizeBytes: 500_000_000 });

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((pass, fail) => { resolve = pass; reject = fail; });
  return { promise, resolve, reject };
}

async function seedConcurrentBackfill(repo: InMemoryWorkflowRepository, holdListings?: Promise<void>) {
  await seedThreeDrives(repo);
  const trees: Record<string, PackageTreeFile[]> = {};
  for (const [index, storageId] of driveIds.entries()) {
    const { directoryId } = await saveLegacySeason(repo, 1000 + index, storageId, 1);
    trees[directoryId] = [pendingVideo(`video-${index}`)];
  }
  const executor = new TreeExecutor(trees);
  const originalListTree = executor.listTree.bind(executor);
  const listTree = vi.spyOn(executor, "listTree").mockImplementation(async (input) => {
    await holdListings;
    return originalListTree(input);
  });
  return { createExecutor: () => executor as unknown as StorageExecutor, listTree };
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
        subtitleFiles: [
          { fileId: "g00_s1_sc", name: "old-sc-name.ass", sizeBytes: 84_000 },
          { fileId: "g00_s1_vanished", name: "vanished.ass", sizeBytes: 2_000 },
        ],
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
        { path: "[DBD-Raws][机动战士高达00][03][1080P].mkv", providerFileId: "deleted_e03", sizeBytes: 1_260_000_000 },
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
      expect(input.files.map((file) => file.id)).not.toContain("deleted_e03");
      expect(input.files.map((file) => file.id)).not.toContain("g00_s1_sc");
      return [
        { episodeCode: "S01E01", videoFileIds: ["g00_v1"], subtitleFileIds: ["g00_s1_tc"] },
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
      subtitleFiles: expect.arrayContaining([
        { fileId: "g00_s1_sc", name: "[DBD-Raws][机动战士高达00][01][1080P].sc.ass", sizeBytes: 85_000 },
        { fileId: "g00_s1_tc", name: "[DBD-Raws][机动战士高达00][01][1080P].tc.ass", sizeBytes: 87_000 },
      ]),
    });
    expect(g00Copies.get("S01E01")?.subtitleFiles).toHaveLength(2);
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

  it.each([
    { title: "琅琊榜", total: 54, alreadyIndexed: 0, unbound: [31] },
    { title: "甄嬛传", total: 76, alreadyIndexed: 50, unbound: Array.from({ length: 26 }, (_, i) => i + 51) },
  ])("only passes the unbound videos and subtitles for $title to the mapper", async ({ title, total, alreadyIndexed, unbound }) => {
    const repo = new InMemoryWorkflowRepository();
    const storageId = "cs_uc";
    await repo.upsertConnectedStorage(makeStorage(storageId, "uc"));
    const { trackedSeasonId, directoryId, episodeCodes } = await saveLegacySeason(repo, 100, storageId, total, title);
    const tree = episodeCodes.flatMap((code, i) => {
      const episode = i + 1;
      const stem = alreadyIndexed > 0 || unbound.includes(episode) ? `${title}_${episode}` : `${title}.${code}`;
      return [
        { path: `${stem}.mp4`, providerFileId: `video-${episode}`, sizeBytes: 500_000_000 },
        { path: `${stem}.chs.srt`, providerFileId: `sub-${episode}`, sizeBytes: 20_000 },
      ];
    });
    await repo.upsertEpisodeCopies(episodeCodes.slice(0, alreadyIndexed).map((episodeCode, i) => ({
      trackedSeasonId, storageId, episodeCode, fileIds: [`video-${i + 1}`], sizeBytes: 500_000_000,
      quality: null, runId: "prior-run", recordedAt: "2026-11-01T00:01:00.000Z", fileStatus: "present",
      subtitleFiles: [{ fileId: `sub-${i + 1}`, name: `${title}_${i + 1}.chs.srt`, sizeBytes: 20_000 }],
    })));
    const mapper = vi.fn<PlaybackIndexDirectoryMapper>(async () => unbound.map((episode) => ({
      episodeCode: episodeCodes[episode - 1]!, videoFileIds: [`video-${episode}`], subtitleFileIds: [`sub-${episode}`],
    })));
    const result = await backfillVirtualEmbyCopies({
      repository: repo,
      accountId: "acct_default",
      mapper,
      createExecutor: () => new TreeExecutor({ [directoryId]: tree }) as unknown as StorageExecutor,
    });
    expect(mapper).toHaveBeenCalledTimes(1);
    const prompt = mapper.mock.calls[0]![0];
    expect(prompt.targetEpisodeCodes).toEqual(unbound.map((episode) => episodeCodes[episode - 1]));
    expect(prompt.files.filter((file) => file.kind === "video").map((file) => file.id).sort()).toEqual(unbound.map((ep) => `video-${ep}`).sort());
    expect(prompt.files.filter((file) => file.kind === "subtitle").map((file) => file.id).sort()).toEqual(unbound.map((ep) => `sub-${ep}`).sort());
    expect(result.indexedEpisodes).toBe(total - alreadyIndexed);
    expect(result.failures).toEqual([]);
    const copies = await repo.listEpisodeCopies(trackedSeasonId);
    expect(copies).toHaveLength(total);
    expect(copies.filter((copy) => copy.runId === "prior-run")).toHaveLength(alreadyIndexed);
  });

  it.each(["present", "missing_on_drive"] as const)("does not rebind explicit files belonging to a %s copy", async (fileStatus) => {
    const repo = new InMemoryWorkflowRepository();
    const storageId = "cs_115";
    await repo.upsertConnectedStorage(makeStorage(storageId));
    const { trackedSeasonId, directoryId } = await saveLegacySeason(repo, 100, storageId, 3);
    await repo.upsertEpisodeCopies([{
      trackedSeasonId, storageId, episodeCode: "S01E01", fileIds: ["bound-video"], sizeBytes: 500_000_000,
      quality: null, runId: "prior-run", recordedAt: "2026-11-01T00:01:00.000Z", fileStatus,
      subtitleFiles: [{ fileId: "bound-sub", name: "old-name.chs.srt", sizeBytes: 10_000 }],
    }]);
    const [before] = await repo.listEpisodeCopies(trackedSeasonId);
    expect(before?.fileStatus ?? "present").toBe(fileStatus);
    const executor = new TreeExecutor({ [directoryId]: [
      { path: "Show.S01E02.mkv", providerFileId: "bound-video", sizeBytes: 500_000_000 },
      { path: "Show.S01E03.mkv", providerFileId: "unbound-video", sizeBytes: 500_000_000 },
      { path: "Show.S01E03.chs.srt", providerFileId: "bound-sub", sizeBytes: 10_000 },
    ] });
    const result = await backfillVirtualEmbyCopies({
      repository: repo,
      accountId: "acct_default",
      createExecutor: () => executor as unknown as StorageExecutor,
    });
    expect(result.indexedEpisodes).toBe(1);
    const copies = new Map((await repo.listEpisodeCopies(trackedSeasonId)).map((copy) => [copy.episodeCode, copy]));
    expect(copies.get("S01E01")).toEqual(before);
    expect(copies.has("S01E02")).toBe(false);
    expect(copies.get("S01E03")?.fileIds).toEqual(["unbound-video"]);
    expect(copies.get("S01E03")?.subtitleFiles ?? []).toEqual([]);
  });

  it("does not invoke the mapper when every listed video is already bound", async () => {
    const repo = new InMemoryWorkflowRepository();
    const storageId = "cs_115";
    await repo.upsertConnectedStorage(makeStorage(storageId));
    const { trackedSeasonId, directoryId } = await saveLegacySeason(repo, 100, storageId, 2);
    await repo.upsertEpisodeCopies([{
      trackedSeasonId, storageId, episodeCode: "S01E01", fileIds: ["bound"], sizeBytes: 500_000_000,
      quality: null, runId: "prior-run", recordedAt: "2026-11-01T00:01:00.000Z",
    }]);
    const mapper = vi.fn<PlaybackIndexDirectoryMapper>(async () => []);
    const result = await backfillVirtualEmbyCopies({
      repository: repo,
      accountId: "acct_default",
      mapper,
      createExecutor: () => new TreeExecutor({ [directoryId]: [pendingVideo("bound")] }) as unknown as StorageExecutor,
    });
    expect(mapper).not.toHaveBeenCalled();
    expect(result).toMatchObject({ indexedEpisodes: 0, skippedEmptySeasons: 1, failedSeasons: 0 });
  });

  it("keeps videos visible to the mapper even when subtitle names would fill all 400 slots", async () => {
    const repo = new InMemoryWorkflowRepository();
    const storageId = "cs_115";
    await repo.upsertConnectedStorage(makeStorage(storageId));
    const { directoryId } = await saveLegacySeason(repo, 100, storageId, 1);
    const tree = [
      ...Array.from({ length: 400 }, (_, i) => ({ path: `A-${i}.chs.srt`, providerFileId: `sub-${i}`, sizeBytes: 100 })),
      { ...pendingVideo("video"), path: "Z-01.mkv" },
    ];
    const mapper = vi.fn<PlaybackIndexDirectoryMapper>(async () => [
      { episodeCode: "S01E01", videoFileIds: ["video"], subtitleFileIds: [] },
    ]);
    const result = await backfillVirtualEmbyCopies({
      repository: repo, accountId: "acct_default", mapper,
      createExecutor: () => new TreeExecutor({ [directoryId]: tree }) as unknown as StorageExecutor,
    });
    expect(mapper.mock.calls[0]?.[0].files).toHaveLength(400);
    expect(mapper.mock.calls[0]?.[0].files.filter((file) => file.kind === "video").map((file) => file.id)).toEqual(["video"]);
    expect(result.indexedEpisodes).toBe(1);
  });

  it("keeps three drive listings parallel while only two mapper calls run, releasing a slot on rejection", async () => {
    const repo = new InMemoryWorkflowRepository();
    const listings = deferred();
    const { createExecutor, listTree } = await seedConcurrentBackfill(repo, listings.promise);
    const gate = deferred();
    const first = deferred();
    const mapper = vi.fn<PlaybackIndexDirectoryMapper>(async (mapperInput) => {
      if (mapper.mock.calls.length === 1) await first.promise;
      else await gate.promise;
      return [{ episodeCode: "S01E01", videoFileIds: [mapperInput.files[0]!.id], subtitleFileIds: [] }];
    });
    const controller = new AbortController();
    const run = backfillVirtualEmbyCopies({ repository: repo, accountId: "acct_default", createExecutor, mapper, signal: controller.signal });
    try {
      await vi.waitFor(() => expect(listTree).toHaveBeenCalledTimes(3));
      expect(mapper).not.toHaveBeenCalled();
      listings.resolve();
      await vi.waitFor(() => expect(mapper).toHaveBeenCalledTimes(2));
      first.reject(new Error("provider throttled"));
      await vi.waitFor(() => expect(mapper).toHaveBeenCalledTimes(3));
    } catch (error) {
      controller.abort();
      throw error;
    } finally {
      listings.resolve();
      first.resolve();
      gate.resolve();
      await run;
    }
    expect(await run).toMatchObject({ indexedEpisodes: 2, failedSeasons: 1, failures: [{ reasonCode: "mapper_failed" }] });
  });

  it("cancels a mapper waiting for a slot without starting another model request", async () => {
    const repo = new InMemoryWorkflowRepository();
    const { createExecutor, listTree } = await seedConcurrentBackfill(repo);
    const controller = new AbortController();
    const holdActive = deferred();
    const saveCopies = vi.spyOn(repo, "upsertIndexedEpisodeCopies");
    const mapper = vi.fn<PlaybackIndexDirectoryMapper>(async (mapperInput) => {
      await holdActive.promise;
      return [{ episodeCode: "S01E01", videoFileIds: [mapperInput.files[0]!.id], subtitleFileIds: [] }];
    });
    let scanned = 0;
    const run = backfillVirtualEmbyCopies({
      repository: repo, accountId: "acct_default", createExecutor, mapper, signal: controller.signal,
      onProgress: (progress) => { scanned = progress.scannedSeasons; },
    });
    try {
      await vi.waitFor(() => expect(listTree).toHaveBeenCalledTimes(3));
      expect(mapper).toHaveBeenCalledTimes(2);
      controller.abort();
      // The queued drive must cancel even while the active mappers still hold both permits.
      await vi.waitFor(() => expect(scanned).toBe(1));
    } finally {
      controller.abort();
      holdActive.resolve();
      await run;
    }
    expect(mapper).toHaveBeenCalledTimes(2);
    expect(await run).toMatchObject({ cancelled: true, scannedSeasons: 3, failedSeasons: 3, indexedEpisodes: 0 });
    expect((await run).failures.map((entry) => entry.reasonCode)).toEqual(["cancelled", "cancelled", "cancelled"]);
    expect(saveCopies).not.toHaveBeenCalled();
  });

  it("caps actual mapper invocations at 120 per backfill job across drives", async () => {
    const repo = new InMemoryWorkflowRepository();
    await seedThreeDrives(repo);
    await repo.upsertConnectedStorage(makeStorage("cs_quark", "quark", "夸克"));
    const trees: Record<string, PackageTreeFile[]> = {};
    const laterDriveDirs = new Set<string>();
    for (let i = 0; i < 122; i += 1) {
      const storageId = i < 119 ? driveIds[0] : [driveIds[1], driveIds[2], "cs_quark"][i - 119]!;
      const { directoryId } = await saveLegacySeason(repo, 8000 + i, storageId, 1);
      trees[directoryId] = [pendingVideo(`vid_${i}`)];
      if (i >= 119) laterDriveDirs.add(directoryId);
    }
    const listings = deferred();
    const call118 = deferred();
    const call119 = deferred();
    const executor = new TreeExecutor(trees);
    const listTree = executor.listTree.bind(executor);
    vi.spyOn(executor, "listTree").mockImplementation(async (input) => {
      if (laterDriveDirs.has(input.directoryId)) await listings.promise;
      return listTree(input);
    });
    const mapper = vi.fn<PlaybackIndexDirectoryMapper>(async (input) => {
      if (mapper.mock.calls.length === 118) await call118.promise;
      else if (mapper.mock.calls.length === 119) await call119.promise;
      return [{ episodeCode: "S01E01", videoFileIds: [input.files[0]!.id], subtitleFileIds: [] }];
    });

    const controller = new AbortController();
    const run = backfillVirtualEmbyCopies({
      repository: repo, accountId: "acct_default", mapper, perDriveDelayMs: 0, signal: controller.signal,
      createExecutor: () => executor as unknown as StorageExecutor,
    });
    try {
      await vi.waitFor(() => expect(mapper).toHaveBeenCalledTimes(118));
      listings.resolve(); // call 119 occupies slot two; two more drives are already queued
      await vi.waitFor(() => expect(mapper).toHaveBeenCalledTimes(119));
      call118.resolve(); // one waiter can call the model, the other must see budget exhaustion
      await vi.waitFor(() => expect(mapper).toHaveBeenCalledTimes(120));
    } catch (error) {
      controller.abort();
      throw error;
    } finally {
      listings.resolve();
      call118.resolve();
      call119.resolve();
      await run;
    }
    const res = await run;
    expect(mapper).toHaveBeenCalledTimes(120);
    expect(res.indexedSeasons).toBe(120);
    expect(res.failedSeasons).toBe(2);
    expect(res.failures.filter((f) => f.reasonCode === "mapper_limit")).toHaveLength(2);
  });
});
