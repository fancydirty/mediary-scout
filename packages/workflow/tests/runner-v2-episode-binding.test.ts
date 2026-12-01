import { describe, expect, it } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import {
  FakeResourceProvider,
  FakeStorageExecutor,
  InMemoryWorkflowRepository,
  createEpisodeStates,
  runMovieAcquisitionV2AndPersist,
  runSeriesInitializationV2AndPersist,
  runType3MonitoringV2AndPersist,
  type AcquisitionDriveContext,
  type MediaTitle,
  type TrackedSeason,
  type VerifiedFile,
} from "../src/index.js";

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
        quality: null,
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
});
