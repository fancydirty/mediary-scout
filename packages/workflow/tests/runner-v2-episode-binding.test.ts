import { describe, expect, it } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import {
  FakeResourceProvider,
  FakeStorageExecutor,
  InMemoryWorkflowRepository,
  createEpisodeStates,
  movieAnchorSeason,
  runMovieAcquisitionV2AndPersist,
  runSeriesInitializationV2AndPersist,
  runType3MonitoringV2AndPersist,
  type AcquisitionDriveContext,
  type MediaTitle,
  type TrackedSeason,
  type VerifiedFile,
} from "../src/index.js";
import { runType2InitializationV2AndPersist } from "../src/runner-v2.js";

const USAGE = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
} as const;

function toolCallResponse(id: string, toolName: string, input: unknown) {
  return {
    content: [{ type: "tool-call" as const, toolCallId: id, toolName, input: JSON.stringify(input) }],
    finishReason: { unified: "tool-calls" as const, raw: "tool-calls" as const },
    usage: USAGE,
    warnings: [],
  };
}

function stopResponse() {
  return {
    content: [{ type: "text" as const, text: "done" }],
    finishReason: { unified: "stop" as const, raw: "stop" as const },
    usage: USAGE,
    warnings: [],
  };
}

describe("runner-v2 & movie-workflow-v2 — Agent episode & subtitle bindings (§2.3, §2.10)", () => {
  it("persists 50 Gundam-00-style episodes + .sc.ass/.tc.ass subtitles with bindingSource='agent' and 0 listVideoFiles calls", async () => {
    const repository = new InMemoryWorkflowRepository();
    const packFiles: VerifiedFile[] = [];
    for (let ep = 1; ep <= 50; ep += 1) {
      const nn = String(ep).padStart(2, "0");
      const baseId = String(180000000000000000n + BigInt(ep * 10));
      packFiles.push({
        id: `${baseId}1`,
        providerFileId: `${baseId}1`,
        storageDirectoryId: "",
        name: `[DBD-Raws][机动战士高达00 10周年完整版BOX][${nn}][1080P][BDRip].mkv`,
        sizeBytes: 1_100_000_000 + ep * 1_000_000,
        episodeCode: null,
      });
      packFiles.push({
        id: `${baseId}2`,
        providerFileId: `${baseId}2`,
        storageDirectoryId: "",
        name: `[DBD-Raws][机动战士高达00 10周年完整版BOX][${nn}][1080P][BDRip].sc.ass`,
        sizeBytes: 80_000 + ep,
        episodeCode: null,
      });
      packFiles.push({
        id: `${baseId}3`,
        providerFileId: `${baseId}3`,
        storageDirectoryId: "",
        name: `[DBD-Raws][机动战士高达00 10周年完整版BOX][${nn}][1080P][BDRip].tc.ass`,
        sizeBytes: 82_000 + ep,
        episodeCode: null,
      });
    }

    const executor = new FakeStorageExecutor({
      transferOutcomes: {
        snapshot_1_candidate_1: {
          status: "succeeded",
          providerMessage: "ok",
          files: packFiles,
        },
      },
    });
    let listVideoFilesCalls = 0;
    const origListVideoFiles = executor.listVideoFiles.bind(executor);
    executor.listVideoFiles = async (dirId: string) => {
      listVideoFilesCalls += 1;
      return origListVideoFiles(dirId);
    };

    const provider = new FakeResourceProvider({
      keywordResults: {
        机动战士高达00: [{ title: "[DBD-Raws] 机动战士高达00 第一季+第二季 10周年BOX" }],
      },
    });

    let step = 0;
    const model = new MockLanguageModelV3({
      doGenerate: async () => {
        step += 1;
        if (step === 1) return toolCallResponse("c1", "viewResourceSnapshot", {});
        if (step === 2) {
          return toolCallResponse("c2", "transferCandidate", {
            snapshotId: "raw",
            candidateId: "s1-1",
          });
        }
        if (step === 3) {
          return toolCallResponse("c3", "moveToSeason", {
            moves: [{ season: 1, fileIds: packFiles.map((f) => f.id) }],
          });
        }
        if (step === 4) {
          const episodes = Array.from({ length: 50 }, (_, idx) => {
            const ep = idx + 1;
            const code = `S01E${String(ep).padStart(2, "0")}`;
            const baseId = String(180000000000000000n + BigInt(ep * 10));
            return {
              code,
              videoFileIds: [`${baseId}1`],
              subtitleFileIds: [`${baseId}2`, `${baseId}3`],
            };
          });
          return toolCallResponse("c4", "markObtained", { episodes });
        }
        if (step === 5) return toolCallResponse("c5", "discardStaging", {});
        if (step === 6) return toolCallResponse("c6", "finish", {});
        return stopResponse();
      },
    });

    const title: MediaTitle = {
      id: "tmdb_anime_14223",
      tmdbId: 14223,
      type: "anime",
      title: "机动战士高达00",
      originalTitle: "機動戦士ガンダム00",
      year: 2007,
      aliases: [],
    };

    const out = await runSeriesInitializationV2AndPersist({
      title,
      seasons: [{ seasonNumber: 1, totalEpisodes: 50, latestAiredEpisode: 50 }],
      seasonQualityRecord: "1080p",
      categoryParentId: "115_anime",
      resourceProvider: provider,
      storage: executor,
      model,
      repository,
      accountId: "acct_default",
      connectedStorageId: "cs_115",
      workflowRun: { id: "run_gundam00", startedAt: "2026-12-02T00:00:00.000Z", finishedAt: null },
      now: () => "2026-12-02T00:00:00.000Z",
    });

    expect(out.status).toBe("succeeded");
    expect(listVideoFilesCalls).toBe(0);

    const copies = await repository.listEpisodeCopies("tmdb_anime_14223_s1");
    expect(copies).toHaveLength(50);
    for (let ep = 1; ep <= 50; ep += 1) {
      const code = `S01E${String(ep).padStart(2, "0")}`;
      const baseId = String(180000000000000000n + BigInt(ep * 10));
      const row = copies.find((c) => c.episodeCode === code)!;
      expect(row.fileIds).toEqual([`${baseId}1`]);
      expect(row.sizeBytes).toBe(1_100_000_000 + ep * 1_000_000);
      expect(row.bindingSource).toBe("agent");
      expect(row.subtitleFiles).toEqual([
        {
          fileId: `${baseId}2`,
          name: `[DBD-Raws][机动战士高达00 10周年完整版BOX][${String(ep).padStart(2, "0")}][1080P][BDRip].sc.ass`,
          sizeBytes: 80_000 + ep,
        },
        {
          fileId: `${baseId}3`,
          name: `[DBD-Raws][机动战士高达00 10周年完整版BOX][${String(ep).padStart(2, "0")}][1080P][BDRip].tc.ass`,
          sizeBytes: 82_000 + ep,
        },
      ]);
    }
  });

  it("splits multi-drive bindings across primary & secondary drives and heals prior episodes with empty file_ids", async () => {
    const repository = new InMemoryWorkflowRepository();
    const title: MediaTitle = {
      id: "tmdb_tv_9900",
      tmdbId: 9900,
      type: "tv",
      title: "多盘追番测试",
      originalTitle: "Multi Drive Show",
      year: 2026,
      aliases: [],
    };
    const season: TrackedSeason = {
      id: "tmdb_tv_9900_s1",
      mediaTitleId: title.id,
      seasonNumber: 1,
      status: "active",
      qualityPreference: "1080p",
      storageDirectoryId: "",
      totalEpisodes: 2,
      latestAiredEpisode: 2,
      latestAiredSource: "metadata",
    };

    const exec115 = new FakeStorageExecutor();
    const show115 = await exec115.createDirectory({
      name: "多盘追番测试 (2026) {tmdb-9900}",
      parentId: "115_tv",
    });
    const dir115 = await exec115.createDirectory({ name: "Season 01", parentId: show115 });
    exec115.seedDirectoryFiles(dir115, [
      {
        id: "115_raw_e01",
        providerFileId: "115_raw_e01",
        storageDirectoryId: dir115,
        name: "[Sub][Show][01][1080P].mkv",
        sizeBytes: 900_000_000,
        episodeCode: null,
      },
      {
        id: "115_raw_e01_sub",
        providerFileId: "115_raw_e01_sub",
        storageDirectoryId: dir115,
        name: "[Sub][Show][01][1080P].sc.ass",
        sizeBytes: 75_000,
        episodeCode: null,
      },
    ]);

    const execQuark = new FakeStorageExecutor({
      transferOutcomes: {
        snapshot_1_candidate_1: {
          status: "succeeded",
          providerMessage: "ok",
          files: [
            {
              id: "qk_raw_e02",
              providerFileId: "qk_raw_e02",
              storageDirectoryId: "",
              name: "[Sub][Show][02][1080P].mkv",
              sizeBytes: 950_000_000,
              episodeCode: null,
            },
          ],
        },
      },
    });

    // Seed S01E01 as already obtained with an empty legacy copy (`fileIds: []`) -> must be healed!
    const seedEpisodes = createEpisodeStates({
      trackedSeasonId: season.id,
      seasonNumber: 1,
      totalEpisodes: 2,
      latestAiredEpisode: 2,
    }).map((ep) =>
      ep.episodeCode === "S01E01" ? { ...ep, obtained: true, verifiedFileIds: [] } : ep,
    );
    await repository.saveWorkflowRunSnapshot({
      accountId: "acct_default",
      connectedStorageId: "cs_115",
      title,
      season: { ...season, storageDirectoryId: dir115 },
      workflowRun: {
        id: "run_seed",
        kind: "type2_init",
        status: "partial",
        trackedSeasonId: season.id,
        startedAt: "2026-12-01T00:00:00.000Z",
        finishedAt: "2026-12-01T00:01:00.000Z",
        auditEvents: [],
      },
      episodes: seedEpisodes,
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });
    await repository.upsertEpisodeCopies([
      {
        trackedSeasonId: season.id,
        episodeCode: "S01E01",
        storageId: "cs_115",
        fileIds: [],
        sizeBytes: null,
        quality: "1080p",
        runId: "run_seed",
        recordedAt: "2026-12-01T00:01:00.000Z",
        bindingSource: "legacy",
      },
    ]);

    const drives: AcquisitionDriveContext[] = [
      {
        storageId: "cs_115",
        provider: "pan115",
        label: "115网盘",
        storage: exec115,
        parents: { tv: "115_tv", anime: "115_anime", movies: "115_movies" },
        space: { totalBytes: 10 * 1024 ** 4, usedBytes: 1 * 1024 ** 4 },
      },
      {
        storageId: "cs_quark",
        provider: "quark",
        label: "夸克网盘",
        storage: execQuark,
        parents: { tv: "qk_tv", anime: "qk_anime", movies: "qk_movies" },
        space: { totalBytes: 6 * 1024 ** 4, usedBytes: 1 * 1024 ** 4 },
      },
    ];

    const provider = new FakeResourceProvider({
      keywordResults: {
        多盘追番测试: [
          {
            title: "多盘追番测试 E02 夸克",
            providerPayload: { url: "https://pan.quark.cn/s/abcdef123456" },
          },
        ],
      },
    });
    // Override candidate type to "quark" via wrapper so MultiDriveStorageV2 routes to `cs_quark`
    const multiProvider = {
      search: async (input: { keyword: string; workflowRunId?: string }) => {
        const snap = await provider.search(input);
        return {
          ...snap,
          candidates: snap.candidates.map((c) => ({ ...c, type: "quark" as const })),
        };
      },
    };

    let step = 0;
    const model = new MockLanguageModelV3({
      doGenerate: async () => {
        step += 1;
        if (step === 1) return toolCallResponse("m1", "inspectTargetDir", { season: 1 });
        if (step === 2) return toolCallResponse("m2", "viewResourceSnapshot", {});
        if (step === 3) {
          return toolCallResponse("m3", "transferCandidate", {
            snapshotId: "raw",
            candidateId: "s1-1",
          });
        }
        if (step === 4) {
          return toolCallResponse("m4", "moveToSeason", {
            moves: [{ season: 1, fileIds: ["cs_quark::qk_raw_e02"] }],
          });
        }
        if (step === 5) {
          return toolCallResponse("m5", "markObtained", {
            episodes: [
              {
                code: "S01E01",
                videoFileIds: ["cs_115::115_raw_e01"],
                subtitleFileIds: ["cs_115::115_raw_e01_sub"],
              },
              {
                code: "S01E02",
                videoFileIds: ["cs_quark::qk_raw_e02"],
              },
            ],
          });
        }
        if (step === 6) return toolCallResponse("m6", "discardStaging", {});
        if (step === 7) return toolCallResponse("m7", "finish", {});
        return stopResponse();
      },
    });

    const bridged = await runType3MonitoringV2AndPersist({
      title,
      season: { ...season, storageDirectoryId: dir115 },
      episodes: seedEpisodes,
      categoryParentId: "115_tv",
      resourceProvider: multiProvider,
      storage: exec115,
      model,
      repository,
      accountId: "acct_default",
      connectedStorageId: "cs_115",
      drives,
      workflowRun: { id: "run_multidrive", startedAt: "2026-12-02T01:00:00.000Z", finishedAt: null },
      now: () => "2026-12-02T01:00:00.000Z",
    });

    expect(bridged.episodeBindings).toHaveLength(2);

    const copies = await repository.listEpisodeCopies(season.id);
    const e01Copy = copies.find((c) => c.episodeCode === "S01E01" && c.storageId === "cs_115")!;
    const e02Copy = copies.find((c) => c.episodeCode === "S01E02" && c.storageId === "cs_quark")!;

    expect(e01Copy).toMatchObject({
      fileIds: ["115_raw_e01"],
      sizeBytes: 900_000_000,
      bindingSource: "agent",
      subtitleFiles: [{ fileId: "115_raw_e01_sub", name: "[Sub][Show][01][1080P].sc.ass", sizeBytes: 75_000 }],
    });
    expect(e02Copy).toMatchObject({
      fileIds: ["qk_raw_e02"],
      sizeBytes: 950_000_000,
      bindingSource: "agent",
    });

    // Secondary drive snapshot was also persisted with unprefixed raw ID
    const quarkState = await repository.getTrackedSeasonState(season.id, {
      accountId: "acct_default",
      connectedStorageId: "cs_quark",
    });
    expect(quarkState?.episodes.find((e) => e.episodeCode === "S01E02")).toMatchObject({
      obtained: true,
      verifiedFileIds: ["qk_raw_e02"],
    });
  });

  it("persists MOVIE binding with only bound feature video + subtitles (excluding bundled extras) and 0 listVideoFiles calls", async () => {
    const repository = new InMemoryWorkflowRepository();
    const executor = new FakeStorageExecutor({
      transferOutcomes: {
        snapshot_1_candidate_1: {
          status: "succeeded",
          providerMessage: "ok",
          files: [
            {
              id: "mov_feature_4k",
              providerFileId: "mov_feature_4k",
              storageDirectoryId: "",
              name: "Oppenheimer.2023.2160p.REMUX.mkv",
              sizeBytes: 65_000_000_000,
              episodeCode: null,
            },
            {
              id: "mov_making_of",
              providerFileId: "mov_making_of",
              storageDirectoryId: "",
              name: "Behind_The_Scenes_Documentary.mkv",
              sizeBytes: 4_000_000_000,
              episodeCode: null,
            },
            {
              id: "mov_chs_ass",
              providerFileId: "mov_chs_ass",
              storageDirectoryId: "",
              name: "Oppenheimer.2023.2160p.chs&eng.ass",
              sizeBytes: 120_000,
              episodeCode: null,
            },
          ],
        },
      },
    });
    let listVideoFilesCalls = 0;
    const origList = executor.listVideoFiles.bind(executor);
    executor.listVideoFiles = async (dirId: string) => {
      listVideoFilesCalls += 1;
      return origList(dirId);
    };

    const provider = new FakeResourceProvider({
      keywordResults: {
        奥本海默: [{ title: "奥本海默 Oppenheimer 2023 4K REMUX" }],
      },
    });

    let step = 0;
    const model = new MockLanguageModelV3({
      doGenerate: async () => {
        step += 1;
        if (step === 1) return toolCallResponse("f1", "viewResourceSnapshot", {});
        if (step === 2) {
          return toolCallResponse("f2", "transferCandidate", {
            snapshotId: "raw",
            candidateId: "s1-1",
          });
        }
        if (step === 3) {
          return toolCallResponse("f3", "markObtained", {
            episodes: [
              {
                code: "MOVIE",
                videoFileIds: ["mov_feature_4k"],
                subtitleFileIds: ["mov_chs_ass"],
              },
            ],
          });
        }
        if (step === 4) return toolCallResponse("f4", "finish", {});
        return stopResponse();
      },
    });

    const movieTitle: MediaTitle = {
      id: "tmdb_movie_872585",
      tmdbId: 872585,
      type: "movie",
      title: "奥本海默",
      originalTitle: "Oppenheimer",
      year: 2023,
      aliases: [],
      releaseDate: "2023-07-21",
    };

    const out = await runMovieAcquisitionV2AndPersist({
      title: movieTitle,
      qualityPreference: "high",
      categoryParentId: "115_movies",
      resourceProvider: provider,
      storage: executor,
      model,
      repository,
      accountId: "acct_default",
      connectedStorageId: "cs_115",
      workflowRun: { id: "run_oppenheimer", startedAt: "2026-12-02T02:00:00.000Z", finishedAt: null },
      now: () => "2026-12-02T02:00:00.000Z",
    });

    expect(out.status).toBe("succeeded");
    expect(listVideoFilesCalls).toBe(0);

    const copies = await repository.listEpisodeCopies("tmdb_movie_872585_movie");
    expect(copies).toEqual([
      {
        trackedSeasonId: "tmdb_movie_872585_movie",
        episodeCode: "S01E01",
        storageId: "cs_115",
        fileIds: ["mov_feature_4k"],
        sizeBytes: 65_000_000_000,
        quality: "4K",
        runId: "run_oppenheimer",
        recordedAt: "2026-12-02T02:00:00.000Z",
        bindingSource: "agent",
        subtitleFiles: [
          {
            fileId: "mov_chs_ass",
            name: "Oppenheimer.2023.2160p.chs&eng.ass",
            sizeBytes: 120_000,
          },
        ],
      },
    ]);
  });

  it("backfills non-empty fileIds and verifiedFileIds on single-drive bare-code Movie and TV runs without extra listVideoFiles calls (issue #405)", async () => {
    // 1. Single-drive Movie with bare `codes: ["MOVIE"]` -> reuses movie-workflow's 1 listVideoFiles scan
    const movieRepo = new InMemoryWorkflowRepository();
    const movieExec = new FakeStorageExecutor({
      transferOutcomes: {
        snapshot_1_candidate_1: {
          status: "succeeded",
          providerMessage: "ok",
          files: [
            {
              id: "mov_single_legacy",
              providerFileId: "mov_single_legacy",
              storageDirectoryId: "",
              name: "Interstellar.2014.1080p.BluRay.mkv",
              sizeBytes: 15_000_000_000,
              episodeCode: null,
            },
          ],
        },
      },
    });
    let movieListCalls = 0;
    const origMovieList = movieExec.listVideoFiles.bind(movieExec);
    movieExec.listVideoFiles = async (dirId: string) => {
      movieListCalls += 1;
      return origMovieList(dirId);
    };
    const movieProvider = new FakeResourceProvider({
      keywordResults: { 星际穿越: [{ title: "星际穿越 1080p" }] },
    });
    let mStep = 0;
    const movieModel = new MockLanguageModelV3({
      doGenerate: async () => {
        mStep += 1;
        if (mStep === 1) return toolCallResponse("mc1", "viewResourceSnapshot", {});
        if (mStep === 2) return toolCallResponse("mc2", "transferCandidate", { snapshotId: "raw", candidateId: "s1-1" });
        if (mStep === 3) return toolCallResponse("mc3", "markObtained", { codes: ["MOVIE"] });
        if (mStep === 4) return toolCallResponse("mc4", "finish", {});
        return stopResponse();
      },
    });
    const interstellar: MediaTitle = {
      id: "tmdb_movie_157336",
      tmdbId: 157336,
      type: "movie",
      title: "星际穿越",
      originalTitle: "Interstellar",
      year: 2014,
      aliases: [],
      releaseDate: "2014-11-07",
    };

    const movieOut = await runMovieAcquisitionV2AndPersist({
      title: interstellar,
      categoryParentId: "115_movies",
      resourceProvider: movieProvider,
      storage: movieExec,
      model: movieModel,
      repository: movieRepo,
      accountId: "acct_default",
      connectedStorageId: "cs_115",
      workflowRun: { id: "run_single_legacy_mov", startedAt: "2026-12-03T00:00:00.000Z", finishedAt: null },
      now: () => "2026-12-03T00:00:00.000Z",
    });

    expect(movieOut.status).toBe("succeeded");
    expect(movieListCalls).toBe(1);
    const movieCopies = await movieRepo.listEpisodeCopies("tmdb_movie_157336_movie");
    expect(movieCopies).toEqual([
      expect.objectContaining({
        episodeCode: "S01E01",
        storageId: "cs_115",
        fileIds: ["mov_single_legacy"],
        sizeBytes: 15_000_000_000,
        quality: "1080P",
        bindingSource: "legacy",
      }),
    ]);
    const movieState = await movieRepo.getTrackedSeasonState("tmdb_movie_157336_movie", {
      accountId: "acct_default",
      connectedStorageId: "cs_115",
    });
    expect(movieState?.episodes[0]?.verifiedFileIds).toEqual(["mov_single_legacy"]);

    // 2. Single-drive TV with bare `codes: ["S01E01", "S01E02"]` -> reuses workflow-v2's 1 listVideoFiles scan
    const tvRepo = new InMemoryWorkflowRepository();
    const tvExec = new FakeStorageExecutor({
      transferOutcomes: {
        snapshot_1_candidate_1: {
          status: "succeeded",
          providerMessage: "ok",
          files: [
            { id: "tv_f1", providerFileId: "tv_f1", storageDirectoryId: "", name: "Show.S01E01.mkv", sizeBytes: 1_100_000_000, episodeCode: "S01E01" },
            { id: "tv_f2", providerFileId: "tv_f2", storageDirectoryId: "", name: "Show.S01E02.mkv", sizeBytes: 1_200_000_000, episodeCode: "S01E02" },
          ],
        },
      },
    });
    let tvListCalls = 0;
    const origTvList = tvExec.listVideoFiles.bind(tvExec);
    tvExec.listVideoFiles = async (dirId: string) => {
      tvListCalls += 1;
      return origTvList(dirId);
    };
    const tvProvider = new FakeResourceProvider({
      keywordResults: { 双集剧: [{ title: "双集剧 S01" }] },
    });
    let tStep = 0;
    const tvModel = new MockLanguageModelV3({
      doGenerate: async () => {
        tStep += 1;
        if (tStep === 1) return toolCallResponse("tc1", "viewResourceSnapshot", {});
        if (tStep === 2) return toolCallResponse("tc2", "transferCandidate", { snapshotId: "raw", candidateId: "s1-1" });
        if (tStep === 3) return toolCallResponse("tc3", "moveToSeason", { moves: [{ season: 1, fileIds: ["tv_f1", "tv_f2"] }] });
        if (tStep === 4) return toolCallResponse("tc4", "markObtained", { codes: ["S01E01", "S01E02"] });
        if (tStep === 5) return toolCallResponse("tc5", "discardStaging", {});
        if (tStep === 6) return toolCallResponse("tc6", "finish", {});
        return stopResponse();
      },
    });
    const tvShow: MediaTitle = {
      id: "tmdb_tv_9090",
      tmdbId: 9090,
      type: "tv",
      title: "双集剧",
      originalTitle: "Two Ep Show",
      year: 2026,
      aliases: [],
    };
    const tvSeason: TrackedSeason = {
      id: "tmdb_tv_9090_s1",
      mediaTitleId: tvShow.id,
      seasonNumber: 1,
      status: "active",
      qualityPreference: "1080p",
      storageDirectoryId: "",
      totalEpisodes: 2,
      latestAiredEpisode: 2,
      latestAiredSource: "metadata",
    };

    const tvOut = await runType2InitializationV2AndPersist({
      title: tvShow,
      season: tvSeason,
      categoryParentId: "115_tv",
      resourceProvider: tvProvider,
      storage: tvExec,
      model: tvModel,
      repository: tvRepo,
      accountId: "acct_default",
      connectedStorageId: "cs_115",
      workflowRun: { id: "run_single_legacy_tv2", startedAt: "2026-12-03T00:00:00.000Z", finishedAt: null },
      now: () => "2026-12-03T00:00:00.000Z",
    });

    expect(tvOut.status).toBe("succeeded");
    expect(tvListCalls).toBe(1);
    const tvCopies = await tvRepo.listEpisodeCopies(tvSeason.id);
    expect(tvCopies.map((c) => ({ code: c.episodeCode, fileIds: c.fileIds, quality: c.quality }))).toEqual([
      { code: "S01E01", fileIds: ["tv_f1"], quality: null },
      { code: "S01E02", fileIds: ["tv_f2"], quality: null },
    ]);
    const tvState = await tvRepo.getTrackedSeasonState(tvSeason.id, {
      accountId: "acct_default",
      connectedStorageId: "cs_115",
    });
    expect(tvState?.episodes.map((e) => e.verifiedFileIds)).toEqual([["tv_f1"], ["tv_f2"]]);
  });

  it("prevents filename inference from double-claiming a video explicitly bound to a different episode, and never writes empty fileIds onto an unscanned primary drive", async () => {
    // 1. Copilot R1 #5: Agent binds misnamed `Show.S01E01.mkv` to S01E02 and marks S01E01 + S01E03 via bare codes
    const repo1 = new InMemoryWorkflowRepository();
    const exec1 = new FakeStorageExecutor({
      transferOutcomes: {
        snapshot_1_candidate_1: {
          status: "succeeded",
          providerMessage: "ok",
          files: [
            { id: "f_misnamed_e1", providerFileId: "f_misnamed_e1", storageDirectoryId: "", name: "Show.S01E01.mkv", sizeBytes: 1_000_000_000, episodeCode: "S01E01" },
            { id: "f_real_e3", providerFileId: "f_real_e3", storageDirectoryId: "", name: "Show.S01E03.mkv", sizeBytes: 1_100_000_000, episodeCode: "S01E03" },
          ],
        },
      },
    });
    const provider1 = new FakeResourceProvider({
      keywordResults: { 错名剧: [{ title: "错名剧 S01" }] },
    });
    let step1 = 0;
    const model1 = new MockLanguageModelV3({
      doGenerate: async () => {
        step1 += 1;
        if (step1 === 1) return toolCallResponse("b1", "viewResourceSnapshot", {});
        if (step1 === 2) return toolCallResponse("b2", "transferCandidate", { snapshotId: "raw", candidateId: "s1-1" });
        if (step1 === 3) return toolCallResponse("b3", "moveToSeason", { moves: [{ season: 1, fileIds: ["f_misnamed_e1", "f_real_e3"] }] });
        if (step1 === 4) {
          return toolCallResponse("b4", "markObtained", {
            episodes: [{ code: "S01E02", videoFileIds: ["f_misnamed_e1"] }],
            codes: ["S01E01", "S01E03"],
          });
        }
        if (step1 === 5) return toolCallResponse("b5", "discardStaging", {});
        if (step1 === 6) return toolCallResponse("b6", "finish", {});
        return stopResponse();
      },
    });
    const show1: MediaTitle = {
      id: "tmdb_tv_9191",
      tmdbId: 9191,
      type: "tv",
      title: "错名剧",
      originalTitle: "Misnamed Show",
      year: 2026,
      aliases: [],
    };
    const season1: TrackedSeason = {
      id: "tmdb_tv_9191_s1",
      mediaTitleId: show1.id,
      seasonNumber: 1,
      status: "active",
      qualityPreference: "1080p",
      storageDirectoryId: "",
      totalEpisodes: 3,
      latestAiredEpisode: 3,
      latestAiredSource: "metadata",
    };

    await runType2InitializationV2AndPersist({
      title: show1,
      season: season1,
      categoryParentId: "115_tv",
      resourceProvider: provider1,
      storage: exec1,
      model: model1,
      repository: repo1,
      accountId: "acct_default",
      connectedStorageId: "cs_115",
      workflowRun: { id: "run_no_hijack", startedAt: "2026-12-03T00:00:00.000Z", finishedAt: null },
      now: () => "2026-12-03T00:00:00.000Z",
    });

    const copies1 = await repo1.listEpisodeCopies(season1.id);
    // S01E02 owns f_misnamed_e1; S01E03 legitimately backfills f_real_e3; S01E01 must NOT hijack f_misnamed_e1 or write empty fileIds!
    expect(copies1.map((c) => ({ code: c.episodeCode, fileIds: c.fileIds, source: c.bindingSource }))).toEqual([
      { code: "S01E02", fileIds: ["f_misnamed_e1"], source: "agent" },
      { code: "S01E03", fileIds: ["f_real_e3"], source: "legacy" },
    ]);
    const state1 = await repo1.getTrackedSeasonState(season1.id, {
      accountId: "acct_default",
      connectedStorageId: "cs_115",
    });
    expect(state1?.episodes.find((e) => e.episodeCode === "S01E01")?.verifiedFileIds).toEqual([]);
    expect(state1?.episodes.find((e) => e.episodeCode === "S01E02")?.verifiedFileIds).toEqual(["f_misnamed_e1"]);
    expect(state1?.episodes.find((e) => e.episodeCode === "S01E03")?.verifiedFileIds).toEqual(["f_real_e3"]);

    // 2. Copilot R1 #6: Unscanned primary drive with two secondary sibling drives holding unrelated videos writes NO empty fileIds copy
    const repo2 = new InMemoryWorkflowRepository();
    const show2: MediaTitle = {
      id: "tmdb_tv_9292",
      tmdbId: 9292,
      type: "tv",
      title: "多盘兜底剧",
      originalTitle: "Multi Sibling Fallback",
      year: 2026,
      aliases: [],
    };
    const season2: TrackedSeason = {
      id: "tmdb_tv_9292_s1",
      mediaTitleId: show2.id,
      seasonNumber: 1,
      status: "active",
      qualityPreference: "4K",
      storageDirectoryId: "",
      totalEpisodes: 5,
      latestAiredEpisode: 5,
      latestAiredSource: "metadata",
    };
    const exec115 = new FakeStorageExecutor();
    const execUc = new FakeStorageExecutor();
    const ucShow = await execUc.createDirectory({ name: "多盘兜底剧 (2026) {tmdb-9292}", parentId: "uc_tv" });
    const ucS1 = await execUc.createDirectory({ name: "Season 01", parentId: ucShow });
    execUc.seedDirectoryFiles(ucS1, [
      { id: "uc_e02", providerFileId: "uc_e02", storageDirectoryId: ucS1, name: "Show.S01E02.mkv", sizeBytes: 900_000_000, episodeCode: "S01E02" },
    ]);
    const execQuark = new FakeStorageExecutor();
    const qkShow = await execQuark.createDirectory({ name: "多盘兜底剧 (2026) {tmdb-9292}", parentId: "qk_tv" });
    const qkS1 = await execQuark.createDirectory({ name: "Season 01", parentId: qkShow });
    execQuark.seedDirectoryFiles(qkS1, [
      { id: "qk_e05", providerFileId: "qk_e05", storageDirectoryId: qkS1, name: "Show.S01E05.mkv", sizeBytes: 950_000_000, episodeCode: "S01E05" },
    ]);
    const drives: AcquisitionDriveContext[] = [
      { storageId: "cs_115", provider: "pan115", label: "115网盘", storage: exec115, parents: { tv: "115_tv", anime: "115_an", movies: "115_mv" }, space: null },
      { storageId: "cs_uc", provider: "uc", label: "UC网盘", storage: execUc, parents: { tv: "uc_tv", anime: "uc_an", movies: "uc_mv" }, space: null },
      { storageId: "cs_quark", provider: "quark", label: "夸克网盘", storage: execQuark, parents: { tv: "qk_tv", anime: "qk_an", movies: "qk_mv" }, space: null },
    ];
    let step2 = 0;
    const model2 = new MockLanguageModelV3({
      doGenerate: async () => {
        step2 += 1;
        if (step2 === 1) return toolCallResponse("u1", "inspectTargetDir", { season: 1 });
        if (step2 === 2) return toolCallResponse("u2", "markObtained", { codes: ["S01E02", "S01E03"] });
        if (step2 === 3) return toolCallResponse("u3", "finish", {});
        return stopResponse();
      },
    });
    const seedEps = createEpisodeStates({ trackedSeasonId: season2.id, seasonNumber: 1, totalEpisodes: 5, latestAiredEpisode: 5 }).map((ep) =>
      ep.episodeCode === "S01E01" ? { ...ep, obtained: true, verifiedFileIds: ["f115_e1"] } : ep,
    );
    await repo2.saveWorkflowRunSnapshot({
      accountId: "acct_default",
      connectedStorageId: "cs_115",
      title: show2,
      season: season2,
      workflowRun: { id: "run_seed_9292", kind: "type2_init", status: "partial", trackedSeasonId: season2.id, startedAt: "2026-12-01T00:00:00.000Z", finishedAt: "2026-12-01T00:00:00.000Z", auditEvents: [] },
      episodes: seedEps,
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });

    await runType3MonitoringV2AndPersist({
      title: show2,
      season: season2,
      episodes: seedEps,
      categoryParentId: "115_tv",
      resourceProvider: new FakeResourceProvider({ keywordResults: {} }),
      storage: exec115,
      drives,
      model: model2,
      repository: repo2,
      accountId: "acct_default",
      connectedStorageId: "cs_115",
      workflowRun: { id: "run_patrol_9292", startedAt: "2026-12-03T00:00:00.000Z", finishedAt: null },
      now: () => "2026-12-03T00:00:00.000Z",
    });

    const copies2 = await repo2.listEpisodeCopies(season2.id);
    expect(copies2.every((c) => c.fileIds.length > 0)).toBe(true);
    expect(copies2.map((c) => [c.episodeCode, c.storageId, c.fileIds])).toEqual([
      ["S01E02", "cs_uc", ["uc_e02"]],
    ]);
  });

  it("excludes protected old movie files from verifiedFileIds and episode_copies on bare-code movie replacements (single-drive & same-drive multi-drive)", async () => {
    // 1. Single-drive movie protected replacement with bare `codes: ["MOVIE"]`
    const singleRepo = new InMemoryWorkflowRepository();
    const movieTitle: MediaTitle = {
      id: "tmdb_movie_693134",
      tmdbId: 693134,
      type: "movie",
      title: "沙丘2",
      originalTitle: "Dune: Part Two",
      year: 2024,
      aliases: ["Dune 2"],
      releaseDate: "2024-03-01",
    };
    const singleExec = new FakeStorageExecutor({
      transferOutcomes: {
        snapshot_1_candidate_1: {
          status: "succeeded",
          providerMessage: "ok",
          files: [
            {
              id: "new-vid",
              providerFileId: "new-vid",
              storageDirectoryId: "",
              name: "Dune.Part.Two.2024.2160p.UHD.BluRay.x265.mkv",
              sizeBytes: 12_000_000_000,
              episodeCode: null,
            },
          ],
        },
      },
    });
    const movieDir = await singleExec.createDirectory({
      name: "沙丘2 (2024) {tmdb-693134}",
      parentId: "115_movies",
    });
    singleExec.seedDirectoryFiles(movieDir, [
      {
        id: "old-vid",
        providerFileId: "old-vid",
        storageDirectoryId: movieDir,
        name: "Dune.Part.Two.2024.720p.HC.CAM.mp4",
        sizeBytes: 4_000_000_000,
        episodeCode: null,
      },
    ]);
    const anchorSeason = movieAnchorSeason({
      titleId: movieTitle.id,
      qualityPreference: "4K",
      storageDirectoryId: movieDir,
    });
    await singleRepo.saveWorkflowRunSnapshot({
      accountId: "acct_default",
      connectedStorageId: "cs_115",
      title: movieTitle,
      season: anchorSeason,
      workflowRun: {
        id: "run_dune2_seed",
        kind: "movie_init",
        status: "succeeded",
        trackedSeasonId: anchorSeason.id,
        startedAt: "2026-12-01T00:00:00.000Z",
        finishedAt: "2026-12-01T00:00:00.000Z",
        auditEvents: [],
      },
      episodes: createEpisodeStates({
        trackedSeasonId: anchorSeason.id,
        seasonNumber: 1,
        totalEpisodes: 1,
        latestAiredEpisode: 1,
      }).map((ep) => ({ ...ep, obtained: true, verifiedFileIds: ["old-vid"] })),
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });
    await singleRepo.upsertEpisodeCopies([
      {
        trackedSeasonId: anchorSeason.id,
        episodeCode: "S01E01",
        storageId: "cs_115",
        fileIds: ["old-vid"],
        sizeBytes: 4_000_000_000,
        quality: "720P",
        runId: "run_dune2_seed",
        recordedAt: "2026-12-01T00:00:00.000Z",
        bindingSource: "legacy",
      },
    ]);

    const singleProvider = new FakeResourceProvider({
      keywordResults: { 沙丘2: [{ title: "沙丘2 2024 2160p 4K 中字" }] },
    });
    let sStep = 0;
    const singleReplaceModel = new MockLanguageModelV3({
      doGenerate: async () => {
        sStep += 1;
        if (sStep === 1) {
          return toolCallResponse("sr1", "rejectCurrentSource", {
            rejections: [{ fileIds: ["old-vid"] }],
            reason: "枪版画质差",
          });
        }
        if (sStep === 2) return toolCallResponse("sr2", "searchResources", { keyword: "沙丘2" });
        if (sStep === 3) return toolCallResponse("sr3", "transferCandidate", { snapshotId: "s1", candidateId: "s1-1" });
        if (sStep === 4) return toolCallResponse("sr4", "markObtained", { codes: ["MOVIE"] });
        if (sStep === 5) {
          return toolCallResponse("sr5", "reportReplacement", {
            results: [
              {
                episode: "MOVIE",
                outcome: "replaced",
                candidateId: "s1-1",
                fileIds: ["new-vid"],
                note: "已换4K正式版",
              },
            ],
          });
        }
        if (sStep === 6) return toolCallResponse("sr6", "finish", {});
        return stopResponse();
      },
    });

    const singleOut = await runMovieAcquisitionV2AndPersist({
      title: movieTitle,
      categoryParentId: "115_movies",
      resourceProvider: singleProvider,
      storage: singleExec,
      storageProvider: "pan115",
      agentMemory: false,
      model: singleReplaceModel,
      repository: singleRepo,
      accountId: "acct_default",
      connectedStorageId: "cs_115",
      priorObtained: true,
      userRequest: {
        requestedEpisodes: ["MOVIE"],
        prompt: {
          messages: [{ body: "枪版换4K", episodeTags: ["MOVIE"], createdAt: "2026-12-04T00:00:00.000Z" }],
          rejected: [],
          pending: [],
        },
        rejectedStore: { list: async () => [], add: async () => undefined },
      },
      workflowRun: { id: "run_dune2_replace", startedAt: "2026-12-04T00:01:00.000Z", finishedAt: null },
      now: () => "2026-12-04T00:01:00.000Z",
    });

    expect(singleOut.status).toBe("succeeded");
    expect(singleOut.replacement?.results).toEqual([
      expect.objectContaining({
        episode: "MOVIE",
        outcome: "replaced",
        fileIds: ["new-vid"],
        sizeBytes: 12_000_000_000,
      }),
    ]);
    // Both protected old-vid and landed new-vid remain on disk in movieDir
    const diskFileIds = (await singleExec.listTree({ directoryId: movieDir })).map((f) => f.providerFileId);
    expect(diskFileIds).toEqual(expect.arrayContaining(["old-vid", "new-vid"]));

    // Playback state & episode_copies must ONLY reference ["new-vid"] and its 12 GB size (never old-vid or 4+12=16 GB)
    const singleState = await singleRepo.getTrackedSeasonState(anchorSeason.id, {
      accountId: "acct_default",
      connectedStorageId: "cs_115",
    });
    expect(singleState?.episodes[0]?.obtained).toBe(true);
    expect(singleState?.episodes[0]?.verifiedFileIds).toEqual(["new-vid"]);

    const singleCopies = await singleRepo.listEpisodeCopies(anchorSeason.id);
    expect(singleCopies).toEqual([
      expect.objectContaining({
        trackedSeasonId: anchorSeason.id,
        episodeCode: "S01E01",
        storageId: "cs_115",
        fileIds: ["new-vid"],
        sizeBytes: 12_000_000_000,
        quality: "4K",
      }),
    ]);

    // Follow-up unsuccessful (not_found) replace run must NOT backfill whole directory either
    let nfStep = 0;
    const notFoundModel = new MockLanguageModelV3({
      doGenerate: async () => {
        nfStep += 1;
        if (nfStep === 1) {
          return toolCallResponse("nf1", "rejectCurrentSource", {
            rejections: [{ fileIds: ["new-vid"] }],
            reason: "想换原盘REMUX",
          });
        }
        if (nfStep === 2) {
          return toolCallResponse("nf2", "reportReplacement", {
            results: [{ episode: "MOVIE", outcome: "not_found", note: "暂无REMUX" }],
          });
        }
        if (nfStep === 3) return toolCallResponse("nf3", "finish", {});
        return stopResponse();
      },
    });
    await runMovieAcquisitionV2AndPersist({
      title: movieTitle,
      categoryParentId: "115_movies",
      resourceProvider: new FakeResourceProvider({ keywordResults: {} }),
      storage: singleExec,
      storageProvider: "pan115",
      agentMemory: false,
      model: notFoundModel,
      repository: singleRepo,
      accountId: "acct_default",
      connectedStorageId: "cs_115",
      priorObtained: true,
      userRequest: {
        requestedEpisodes: ["MOVIE"],
        prompt: {
          messages: [{ body: "换REMUX", episodeTags: ["MOVIE"], createdAt: "2026-12-05T00:00:00.000Z" }],
          rejected: [],
          pending: [],
        },
        rejectedStore: { list: async () => [], add: async () => undefined },
      },
      workflowRun: { id: "run_dune2_nf", startedAt: "2026-12-05T00:01:00.000Z", finishedAt: null },
      now: () => "2026-12-05T00:01:00.000Z",
    });
    const afterNfState = await singleRepo.getTrackedSeasonState(anchorSeason.id, {
      accountId: "acct_default",
      connectedStorageId: "cs_115",
    });
    expect(afterNfState?.episodes[0]?.verifiedFileIds).toEqual(["new-vid"]);
    expect((await singleRepo.listEpisodeCopies(anchorSeason.id))[0]?.fileIds).toEqual(["new-vid"]);

    // 2. Multi-drive same-drive movie replacement with bare `codes: ["MOVIE"]` (old-115 & new-115 on cs_115)
    const multiRepo = new InMemoryWorkflowRepository();
    const exec115 = new FakeStorageExecutor({
      transferOutcomes: {
        snapshot_1_candidate_1: {
          status: "succeeded",
          providerMessage: "ok",
          files: [
            {
              id: "new-115",
              providerFileId: "new-115",
              storageDirectoryId: "",
              name: "Dune.Part.Two.2024.2160p.DV.mkv",
              sizeBytes: 18_000_000_000,
              episodeCode: null,
            },
          ],
        },
      },
    });
    const execQuark = new FakeStorageExecutor();
    const dir115 = await exec115.createDirectory({
      name: "沙丘2 (2024) {tmdb-693134}",
      parentId: "115_mv",
    });
    exec115.seedDirectoryFiles(dir115, [
      {
        id: "old-115",
        providerFileId: "old-115",
        storageDirectoryId: dir115,
        name: "Dune.Part.Two.2024.1080p.WEBRip.mp4",
        sizeBytes: 3_500_000_000,
        episodeCode: null,
      },
    ]);
    const multiDrives: AcquisitionDriveContext[] = [
      { storageId: "cs_115", provider: "pan115", label: "115网盘", storage: exec115, parents: { tv: "115_tv", anime: "115_an", movies: "115_mv" }, space: null },
      { storageId: "cs_quark", provider: "quark", label: "夸克网盘", storage: execQuark, parents: { tv: "qk_tv", anime: "qk_an", movies: "qk_mv" }, space: null },
    ];
    let mdStep = 0;
    const multiReplaceModel = new MockLanguageModelV3({
      doGenerate: async () => {
        mdStep += 1;
        if (mdStep === 1) {
          return toolCallResponse("mr1", "rejectCurrentSource", {
            rejections: [{ fileIds: ["cs_115::old-115"] }],
            reason: "换4K杜比视界",
          });
        }
        if (mdStep === 2) return toolCallResponse("mr2", "searchResources", { keyword: "沙丘2" });
        if (mdStep === 3) return toolCallResponse("mr3", "transferCandidate", { snapshotId: "s1", candidateId: "s1-1" });
        if (mdStep === 4) return toolCallResponse("mr4", "markObtained", { codes: ["MOVIE"] });
        if (mdStep === 5) {
          return toolCallResponse("mr5", "reportReplacement", {
            results: [
              {
                episode: "MOVIE",
                outcome: "replaced",
                candidateId: "s1-1",
                fileIds: ["cs_115::new-115"],
                note: "已换4K杜比视界",
              },
            ],
          });
        }
        if (mdStep === 6) return toolCallResponse("mr6", "finish", {});
        return stopResponse();
      },
    });
    const multiOut = await runMovieAcquisitionV2AndPersist({
      title: movieTitle,
      categoryParentId: "115_mv",
      resourceProvider: new FakeResourceProvider({
        keywordResults: {
          沙丘2: [{ title: "沙丘2 2024 4K DV", providerPayload: { url: `magnet:?xt=urn:btih:${"d".repeat(40)}` } }],
        },
      }),
      storage: exec115,
      drives: multiDrives,
      agentMemory: false,
      model: multiReplaceModel,
      repository: multiRepo,
      accountId: "acct_default",
      connectedStorageId: "cs_115",
      priorObtained: true,
      userRequest: {
        requestedEpisodes: ["MOVIE"],
        prompt: {
          messages: [{ body: "换4K杜比视界", episodeTags: ["MOVIE"], createdAt: "2026-12-06T00:00:00.000Z" }],
          rejected: [],
          pending: [],
        },
        rejectedStore: { list: async () => [], add: async () => undefined },
      },
      workflowRun: { id: "run_dune2_multi_same_drive", startedAt: "2026-12-06T00:01:00.000Z", finishedAt: null },
      now: () => "2026-12-06T00:01:00.000Z",
    });

    expect(multiOut.replacement?.results).toEqual([
      expect.objectContaining({
        episode: "MOVIE",
        outcome: "replaced",
        driveId: "cs_115",
        fileIds: ["new-115"],
        sizeBytes: 18_000_000_000,
      }),
    ]);
    const multiState = await multiRepo.getTrackedSeasonState(anchorSeason.id, {
      accountId: "acct_default",
      connectedStorageId: "cs_115",
    });
    expect(multiState?.episodes[0]?.verifiedFileIds).toEqual(["new-115"]);
    const multiCopies = await multiRepo.listEpisodeCopies(anchorSeason.id);
    expect(multiCopies).toEqual([
      expect.objectContaining({
        storageId: "cs_115",
        fileIds: ["new-115"],
        sizeBytes: 18_000_000_000,
        quality: "4K",
      }),
    ]);
  });
});
