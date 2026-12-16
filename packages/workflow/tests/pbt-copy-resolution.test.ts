import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import {
  FakeResourceProvider,
  FakeStorageExecutor,
  InMemoryWorkflowRepository,
  createEpisodeStates,
  runMovieAcquisitionV2AndPersist,
  runSeriesInitializationV2AndPersist,
  runType2InitializationV2AndPersist,
  runType3MonitoringV2AndPersist,
  type AcquisitionDriveContext,
  type EpisodeCopy,
  type MediaTitle,
  type PackageTreeFile,
  type ResourceProvider,
  type ResourceSnapshot,
  type TrackedSeason,
  type VerifiedFile,
} from "../src/index.js";
import type { ConnectedStorage } from "../src/account-credentials.js";
import type { TrackedSeasonState } from "../src/repository.js";
import {
  resolveCopyQualityFromVideos,
  resolveVideoResolutionLabel,
  sameFileIdSet,
  type CopyResolutionLabel,
  type LandedVideoEvidence,
} from "../src/copy-resolution.js";
import { planLibraryCalibration, type CalibrationReader } from "../src/library-calibration.js";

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

const NOW = "2026-12-15T12:00:00.000Z";
const OLD = "2026-10-01T00:00:00.000Z";

function makeDrive(id: string): ConnectedStorage {
  return {
    id,
    accountId: "acct_default",
    provider: "pan115",
    providerUid: id,
    label: id,
    createdAt: OLD,
    status: "active",
    rootCid: "root",
    moviesCid: "movies",
    tvCid: "tv",
    animeCid: "anime",
    frozenAt: null,
    frozenReason: null,
    payload: {},
  };
}

function makeCalibrationState(storageId: string, episodeCount: number, qualityPreference = "4K"): TrackedSeasonState {
  const title: MediaTitle = {
    id: "tmdb_tv_700",
    tmdbId: 700,
    type: "tv",
    title: "清源测试剧",
    originalTitle: "Clear Source",
    year: 2026,
    aliases: [],
  };
  const season: TrackedSeason = {
    id: "tmdb_tv_700_s1",
    mediaTitleId: title.id,
    seasonNumber: 1,
    storageDirectoryId: "real_season_dir",
    totalEpisodes: episodeCount,
    latestAiredEpisode: episodeCount,
    latestAiredSource: "metadata",
    qualityPreference,
    status: "active",
  };
  const episodes = createEpisodeStates({ ...season, trackedSeasonId: season.id }).map((ep) => ({
    ...ep,
    obtained: true,
  }));
  return { accountId: "acct_default", connectedStorageId: storageId, season, title, episodes };
}

function makeCalibrationReader(
  files: PackageTreeFile[],
  probe: CalibrationReader["probeInventoryFile"] = async () => "present",
): CalibrationReader {
  return {
    listChildDirectories: async (id) =>
      id === "tv"
        ? [{ name: "清源测试剧 (2026) {tmdb-700}", id: "show_dir" }]
        : id === "show_dir"
          ? [{ name: "Season 01", id: "real_season_dir" }]
          : [],
    listTree: async () => files,
    probeInventoryFile: probe,
  };
}

describe("copy-resolution pure rules & PBT invariants", () => {
  it("recognizes explicit mechanical resolution markers across common release names and .ts containers", () => {
    const cases: Array<[string, CopyResolutionLabel]> = [
      ["Oppenheimer.2023.2160p.REMUX.mkv", "4K"],
      ["Dune.Part.Two.2024.4K.HDR10.DV.mkv", "4K"],
      ["38~4K.mp4", "4K"],
      ["52 4K.mp4", "4K"],
      ["黑神话4K中字.mkv", "4K"],
      ["Show.S01E01.3840x2160.HDR.mkv", "4K"],
      ["Show.S01E01.4096×2160.mkv", "4K"],
      ["Movie.2024.2160p60fps.mkv", "4K"],
      ["Movie.2024.4K60fps.mp4", "4K"],
      ["www.example.com.Movie.2024.4K.mkv", "4K"],
      ["The.Godfather.1972.4K.Remastered.2160p.UHD.BluRay.mkv", "4K"],
      ["[DBD-Raws][机动战士高达00 10周年完整版BOX][01][1080P][BDRip].mkv", "1080P"],
      ["Dune.2021.1080p.UHD.BluRay.x265.mkv", "1080P"],
      ["Movie.2024.1080p.DTS-HD.MA.5.1.mkv", "1080P"],
      ["[TSDM][Show][01][1080P].mkv", "1080P"],
      ["GITS.S01E01.1080p.mkv", "1080P"],
      ["Show.S01E01.1920x1080.x265.mkv", "1080P"],
      ["剧场版.咒术回战0.2021.1080p.mkv", "1080P"],
      ["Show.S01E01.1080p.ts", "1080P"],
      ["Show.S01E01.2160p.m2ts", "4K"],
      ["Show.S01E01.720p.HDTV.x264.mkv", "720P"],
      ["Show.S01E01.1280x720.mp4", "720P"],
      ["【720P】普通剧集.第01集.mp4", "720P"],
    ];
    for (const [path, expected] of cases) {
      expect(resolveVideoResolutionLabel({ path }), path).toBe(expected);
    }
  });

  it("keeps ambiguous, vague, non-target, watermark, cam/pre-release, and conflicting basenames unknown (null)", () => {
    const unknownCases = [
      // No resolution / vague / source-only / marketing
      "Movie.2024.mkv",
      "1.mp4",
      "Blade.Runner.2049.mkv",
      "720.mkv",
      "1080.mkv",
      "2160.mkv",
      "Movie.2024.BluRay.REMUX.mkv",
      "Movie.2024.UHD.BluRay.mkv",
      "Movie.2024.WEB-DL.HDR10.mkv",
      "Movie.2024.HD.mp4",
      "Movie.2024.FHD.mp4",
      "电影.高清.mp4",
      "电影.超清.mp4",
      "电影.蓝光.mp4",
      // Master / restoration / watermark without explicit output resolution
      "花样年华.2000.4K修复.mkv",
      "The.Matrix.1999.4K.Remastered.mkv",
      "Movie.1999.Mastered.in.4K.mkv",
      "Movie.1999.4K.Restoration.mkv",
      "Movie.1999.4K.Scan.mkv",
      "4K影院-电影.mp4",
      "[4K影视]电影.mp4",
      "www.4k.com_电影.mp4",
      "电影.4k.tv.mp4",
      // Embedded tokens inside alphanumerics
      "24K.Magic.2016.mkv",
      "14k.mkv",
      "4kb.mkv",
      "x1080p.mkv",
      "21080p.mkv",
      "1080px.mkv",
      "1080part1.mkv",
      // Non-target / interlaced / portrait dimensions
      "Movie.2024.480p.mkv",
      "Movie.2024.576p.mkv",
      "Movie.2024.1440p.mkv",
      "Movie.2024.8K.mkv",
      "Movie.2024.4320p.mkv",
      "Movie.2024.2K.mkv",
      "Movie.2024.1080i.mkv",
      "Movie.2024.720i.mkv",
      "Movie.2024.720x480.mkv",
      "Movie.2024.2560x1440.mkv",
      "Movie.2024.1080x1920.mkv",
      // Cam / telesync / telecine / screener / pre-release / upscale / fake
      "奥德赛.2026.1080P.HDTS.mkv",
      "奥德赛.2026.1080p.TS.mp4",
      "奥德赛.2026.1080p.TS.ts",
      "奥德赛.2026.2160p.TS中字.mp4",
      "奥德赛.2026.1080p.TC.mp4",
      "奥德赛.2026.1080p.HDTC.mkv",
      "奥德赛.2026.1080p.TC清晰版.mp4",
      "Movie.2026.1080p.CAM.mp4",
      "Movie.2026.1080p.HDCAM.mp4",
      "Movie.2026.1080p.CAMRip.mp4",
      "Movie.2026.1080p.HDTS1080P.mp4",
      "Movie.2026.1080p.1080pTS.mp4",
      "Movie.2026.1080p.TELESYNC.mp4",
      "Movie.2026.1080p.TELECINE.mp4",
      "Movie.2026.1080p.DVDSCR.mkv",
      "Movie.2026.1080p.SCREENER.mkv",
      "Movie.2026.1080p.WORKPRINT.mkv",
      "Movie.2026.1080p.PreDVD.mkv",
      "电影.2026.1080p.枪版.mp4",
      "电影.2026.4K.抢先版.mp4",
      "电影.2026.1080P.抢鲜版.mp4",
      "电影.2026.1080P.尝鲜版.mp4",
      "电影.2026.1080p.偷拍.mp4",
      "电影.2026.1080p.盗摄.mp4",
      "电影.2026.1080p.屏摄.mp4",
      "电影.2026.1080p.录屏.mp4",
      "电影.2026.1080p.影院版.mp4",
      "电影.2026.2160p.伪4K.mkv",
      "电影.2026.2160p.AI超分.mkv",
      "电影.2026.1080p.非4K.mkv",
      "Movie.2024.2160p.AI.Upscale.mkv",
      "Movie.2024.4K.AI.mkv",
      "Movie.2024.1080p.Sample.mkv",
      "Movie.2024.1080p.Trailer.mkv",
      "电影.2024.1080p.预告片.mp4",
      "电影.2024.1080p.标清.mp4",
      // Conflicting / mixed labels
      "Movie.2024.1080p.720p.mkv",
      "Movie.2024.2160p.1080p.mkv",
      "Movie.2024.4K.1080p.mkv",
      "Movie.2024.4K.720p.mkv",
      "Movie.2024.4K.Remastered.1080p.BluRay.mkv",
      "花样年华.4K修复.1080p.mkv",
      "4K影院.电影.1080p.mkv",
      "www.4k.com-Movie.1080p.mkv",
      "Movie.2024.1080p.480p.mkv",
      "Movie.2024.4K.8K.mkv",
      "Movie.2024.1080p.1080i.mkv",
      "Movie.2024.1080p.1280x720.mkv",
      "Movie.2024.4K.1920x1080.mkv",
      "Movie.2024.1080p.DVDRip.mkv",
      "Movie.2024.1080p.2K.mkv",
      "Movie.2024.4K.1440p.mkv",
      "Movie.2024.1080p.720x480.mkv",
      // Non-videos / directories
      "4K/Season 01/Movie.mkv",
      "2160p\\S01E01.mkv",
      "Movie.2024.2160p.ass",
      "Movie.2024.2160p.srt",
      "Movie.2024.2160p.mkv.srt",
      "Movie.2024.2160p.iso",
      "Movie.2024.2160p",
      "4K/",
      "",
    ];
    for (const path of unknownCases) {
      expect(resolveVideoResolutionLabel({ path }), path).toBeNull();
    }
  });

  it("PBT: directory segments never influence resolution; non-video extensions always yield null", () => {
    const dirSegmentArb = fc.constantFrom("4K", "2160p", "1080p", "720p", "HDTS", "枪版", "Season 01", "Movies");
    const sepArb = fc.constantFrom("/", "\\");
    const baseArb = fc.constantFrom(
      "Show.S01E01.mkv",
      "Show.S01E01.1080p.mkv",
      "Show.S01E01.2160p.mp4",
      "Show.S01E01.720p.ts",
      "Show.S01E01.1080p.HDTS.mp4",
    );
    fc.assert(
      fc.property(fc.array(dirSegmentArb, { minLength: 1, maxLength: 4 }), sepArb, baseArb, (dirs, sep, base) => {
        const prefixed = [...dirs, base].join(sep);
        expect(resolveVideoResolutionLabel({ path: prefixed })).toBe(resolveVideoResolutionLabel({ path: base }));
      }),
      { numRuns: 120 },
    );

    const nonVideoExtArb = fc.constantFrom(".srt", ".ass", ".ssa", ".vtt", ".sup", ".nfo", ".txt", ".iso", ".jpg", ".mkv.srt", "");
    const tagArb = fc.constantFrom("2160p", "4K", "1080p", "720p", "1920x1080", "3840x2160");
    fc.assert(
      fc.property(tagArb, nonVideoExtArb, (tag, ext) => {
        expect(resolveVideoResolutionLabel({ path: `Movie.2024.${tag}${ext}` })).toBeNull();
      }),
      { numRuns: 80 },
    );
  });

  it("PBT: cam/pre-release/upscale markers and resolution conflicts always dominate to null", () => {
    const targetTagArb = fc.constantFrom(
      { tag: "2160p", label: "4K" as const },
      { tag: "4K", label: "4K" as const },
      { tag: "3840x2160", label: "4K" as const },
      { tag: "1080p", label: "1080P" as const },
      { tag: "1920x1080", label: "1080P" as const },
      { tag: "720p", label: "720P" as const },
      { tag: "1280x720", label: "720P" as const },
    );
    const excludeArb = fc.constantFrom(
      "HDTS", "TS", "TC", "HDTC", "CAM", "HDCAM", "CAMRip", "TELESYNC", "TELECINE",
      "DVDSCR", "SCREENER", "WORKPRINT", "PreDVD", "Upscale", "Sample", "Trailer",
      "枪版", "抢先版", "抢鲜版", "尝鲜版", "偷拍", "盗摄", "屏摄", "录屏", "影院版", "伪4K", "AI超分", "标清",
    );
    const extArb = fc.constantFrom(".mkv", ".mp4", ".ts");
    const sepArb = fc.constantFrom(".", " ", "_", "-");

    fc.assert(
      fc.property(targetTagArb, excludeArb, sepArb, extArb, fc.boolean(), ({ tag }, bad, sep, ext, badFirst) => {
        const stem = badFirst ? `Movie${sep}${bad}${sep}${tag}` : `Movie${sep}${tag}${sep}${bad}`;
        expect(resolveVideoResolutionLabel({ path: `${stem}${ext}` })).toBeNull();
      }),
      { numRuns: 150 },
    );

    const otherTagArb = fc.constantFrom("480p", "576p", "1440p", "4320p", "8K", "2K", "1080i", "DVDRip", "720x480");
    fc.assert(
      fc.property(targetTagArb, targetTagArb, sepArb, extArb, (a, b, sep, ext) => {
        const got = resolveVideoResolutionLabel({ path: `Movie${sep}${a.tag}${sep}${b.tag}${ext}` });
        expect(got).toBe(a.label === b.label ? a.label : null);
      }),
      { numRuns: 120 },
    );

    fc.assert(
      fc.property(targetTagArb, otherTagArb, sepArb, extArb, fc.boolean(), ({ tag }, other, sep, ext, otherFirst) => {
        const stem = otherFirst ? `Movie${sep}${other}${sep}${tag}` : `Movie${sep}${tag}${sep}${other}`;
        expect(resolveVideoResolutionLabel({ path: `${stem}${ext}` })).toBeNull();
      }),
      { numRuns: 120 },
    );
  });

  it("PBT: multi-file aggregation never spreads labels and is permutation-invariant", () => {
    const itemArb: fc.Arbitrary<LandedVideoEvidence> = fc.constantFrom(
      { path: "Ep.2160p.mkv" },
      { path: "Ep.1080p.mkv" },
      { path: "Ep.720p.mkv" },
      { path: "Ep.mkv" },
      { path: "Ep.1080p.HDTS.mp4" },
      { path: "Ep.2160p.ass" },
      { path: undefined },
    );
    fc.assert(
      fc.property(fc.array(itemArb, { minLength: 0, maxLength: 6 }), (items) => {
        const result = resolveCopyQualityFromVideos(items);
        const reversed = resolveCopyQualityFromVideos([...items].reverse());
        expect(result).toBe(reversed);

        const singles = items.map((item) => resolveVideoResolutionLabel(item));
        const allNonNullAndSame =
          singles.length > 0 && singles.every((label) => label !== null && label === singles[0]);
        expect(result).toBe(allNonNullAndSame ? singles[0] : null);
      }),
      { numRuns: 150 },
    );
  });

});

describe("real-path episode_copies.quality evidence (runner-v2 & library-calibration)", () => {
  it("records mechanical resolution tags per episode on agent-bound TV runs while rejecting dir/subtitle/cam/conflict/mixed multi-file claims", async () => {
    const repository = new InMemoryWorkflowRepository();
    const packFiles: VerifiedFile[] = [
      { id: "v1", providerFileId: "v1", storageDirectoryId: "", name: "Show.S01E01.2160p.WEB-DL.mkv", sizeBytes: 4_000_000_000, episodeCode: null },
      { id: "v2", providerFileId: "v2", storageDirectoryId: "", name: "[Sub][Show][02][1080P][BDRip].mkv", sizeBytes: 1_500_000_000, episodeCode: null },
      { id: "v3", providerFileId: "v3", storageDirectoryId: "", name: "Show.S01E03.720p.HDTV.mp4", sizeBytes: 700_000_000, episodeCode: null },
      { id: "v4", providerFileId: "v4", storageDirectoryId: "", name: "Show.S01E04.1080p.HDTS.抢先版.mp4", sizeBytes: 1_200_000_000, episodeCode: null },
      { id: "v5", providerFileId: "v5", storageDirectoryId: "", name: "Show.S01E05.4K.1080p.mkv", sizeBytes: 2_000_000_000, episodeCode: null },
      // Unlabeled video paired with a 2160p subtitle -> MUST stay null (never trust subtitle!)
      { id: "v6", providerFileId: "v6", storageDirectoryId: "", name: "Show.S01E06.mkv", sizeBytes: 1_100_000_000, episodeCode: null },
      { id: "s6", providerFileId: "s6", storageDirectoryId: "", name: "Show.S01E06.2160p.sc.ass", sizeBytes: 80_000, episodeCode: null },
      // Multi-file episode: one 2160p + one unlabeled -> MUST stay null (never spread label!)
      { id: "v7a", providerFileId: "v7a", storageDirectoryId: "", name: "Show.S01E07.part1.2160p.mkv", sizeBytes: 2_000_000_000, episodeCode: null },
      { id: "v7b", providerFileId: "v7b", storageDirectoryId: "", name: "Show.S01E07.part2.mkv", sizeBytes: 2_000_000_000, episodeCode: null },
      // Multi-file episode: both agree on 1080P -> "1080P"
      { id: "v8a", providerFileId: "v8a", storageDirectoryId: "", name: "Show.S01E08.CD1.1080p.mkv", sizeBytes: 1_000_000_000, episodeCode: null },
      { id: "v8b", providerFileId: "v8b", storageDirectoryId: "", name: "Show.S01E08.CD2.1080p.mkv", sizeBytes: 1_000_000_000, episodeCode: null },
    ];
    const executor = new FakeStorageExecutor({
      transferOutcomes: {
        snapshot_1_candidate_1: { status: "succeeded", providerMessage: "ok", files: packFiles },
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
        清源测试剧: [{ title: "清源测试剧 4K REMUX 全集" }],
      },
    });
    let step = 0;
    const model = new MockLanguageModelV3({
      doGenerate: async () => {
        step += 1;
        if (step === 1) return toolCallResponse("c1", "viewResourceSnapshot", {});
        if (step === 2) return toolCallResponse("c2", "transferCandidate", { snapshotId: "raw", candidateId: "s1-1" });
        if (step === 3) return toolCallResponse("c3", "moveToSeason", { moves: [{ season: 1, fileIds: packFiles.map((f) => f.id) }] });
        if (step === 4) {
          return toolCallResponse("c4", "markObtained", {
            episodes: [
              { code: "S01E01", videoFileIds: ["v1"] },
              { code: "S01E02", videoFileIds: ["v2"] },
              { code: "S01E03", videoFileIds: ["v3"] },
              { code: "S01E04", videoFileIds: ["v4"] },
              { code: "S01E05", videoFileIds: ["v5"] },
              { code: "S01E06", videoFileIds: ["v6"], subtitleFileIds: ["s6"] },
              { code: "S01E07", videoFileIds: ["v7a", "v7b"] },
              { code: "S01E08", videoFileIds: ["v8a", "v8b"] },
            ],
          });
        }
        if (step === 5) return toolCallResponse("c5", "discardStaging", {});
        if (step === 6) return toolCallResponse("c6", "finish", {});
        return stopResponse();
      },
    });

    const title: MediaTitle = {
      id: "tmdb_tv_701",
      tmdbId: 701,
      type: "tv",
      title: "清源测试剧",
      originalTitle: "Clear Source",
      year: 2026,
      aliases: [],
    };
    const out = await runSeriesInitializationV2AndPersist({
      title,
      seasons: [{ seasonNumber: 1, totalEpisodes: 8, latestAiredEpisode: 8 }],
      seasonQualityRecord: "4K",
      categoryParentId: "115_tv",
      resourceProvider: provider,
      storage: executor,
      model,
      repository,
      accountId: "acct_default",
      connectedStorageId: "cs_115",
      workflowRun: { id: "run_bound_tv", startedAt: NOW, finishedAt: null },
      now: () => NOW,
    });

    expect(out.status).toBe("succeeded");
    expect(listVideoFilesCalls).toBe(0);
    const byCode = new Map((await repository.listEpisodeCopies("tmdb_tv_701_s1")).map((c) => [c.episodeCode, c]));
    expect(byCode.get("S01E01")?.quality).toBe("4K");
    expect(byCode.get("S01E02")?.quality).toBe("1080P");
    expect(byCode.get("S01E03")?.quality).toBe("720P");
    expect(byCode.get("S01E04")?.quality).toBeNull();
    expect(byCode.get("S01E05")?.quality).toBeNull();
    expect(byCode.get("S01E06")?.quality).toBeNull();
    expect(byCode.get("S01E07")?.quality).toBeNull();
    expect(byCode.get("S01E08")?.quality).toBe("1080P");
  });

  it("records resolution on multi-drive unbound legacy TV scan per matched episode file without spreading across opaque or multi-version files", async () => {
    const repository = new InMemoryWorkflowRepository();
    const landedFiles: VerifiedFile[] = [
      { id: "u1", providerFileId: "u1", storageDirectoryId: "dir_s1", name: "Show.S01E01.2160p.mkv", sizeBytes: 4_000_000_000, episodeCode: "S01E01" },
      { id: "u2", providerFileId: "u2", storageDirectoryId: "dir_s1", name: "Show.S01E02.720p.mkv", sizeBytes: 800_000_000, episodeCode: "S01E02" },
      { id: "u3", providerFileId: "u3", storageDirectoryId: "dir_s1", name: "Show.S01E03.1080p.枪版.mp4", sizeBytes: 900_000_000, episodeCode: "S01E03" },
      // Multi-file same episode (2160p + unlabeled) -> MUST stay null
      { id: "u4a", providerFileId: "u4a", storageDirectoryId: "dir_s1", name: "Show.S01E04.2160p.mkv", sizeBytes: 3_000_000_000, episodeCode: "S01E04" },
      { id: "u4b", providerFileId: "u4b", storageDirectoryId: "dir_s1", name: "Show.S01E04.mkv", sizeBytes: 1_000_000_000, episodeCode: "S01E04" },
      // Opaque file -> cannot attribute to S01E05 cleanly -> MUST stay null
      { id: "u5", providerFileId: "u5", storageDirectoryId: "dir_s1", name: "mystery_clip.mkv", sizeBytes: 950_000_000, episodeCode: null },
    ];
    const storage = new FakeStorageExecutor({
      transferOutcomes: {
        cand_1: { status: "succeeded", providerMessage: "ok", files: landedFiles },
      },
    });

    const drives: AcquisitionDriveContext[] = [
      {
        storageId: "cs_115",
        provider: "pan115",
        label: "115网盘",
        storage,
        parents: { tv: "115_tv", anime: "115_anime", movies: "115_movies" },
        space: { totalBytes: 10 * 1024 ** 4, usedBytes: 1 * 1024 ** 4 },
      },
    ];
    const provider: ResourceProvider = {
      search: async ({ keyword }): Promise<ResourceSnapshot> => ({
        id: "snap_legacy",
        provider: "pansou",
        keyword,
        createdAt: NOW,
        candidates: [
          {
            id: "cand_1",
            snapshotId: "snap_legacy",
            index: 0,
            title: "老路径剧 4K 全集",
            type: "magnet",
            source: "pansou",
            providerPayload: { url: `magnet:?xt=urn:btih:${"b".repeat(40)}` },
          },
        ],
      }),
    };
    let step = 0;
    const model = new MockLanguageModelV3({
      doGenerate: async () => {
        step += 1;
        if (step === 1) return toolCallResponse("c1", "viewResourceSnapshot", {});
        if (step === 2) return toolCallResponse("c2", "transferCandidate", { snapshotId: "raw", candidateId: "s1-1", storageId: "cs_115" });
        if (step === 3) {
          return toolCallResponse("c3", "moveToSeason", {
            moves: [{ season: 1, fileIds: landedFiles.map((f) => f.id) }],
          });
        }
        if (step === 4) return toolCallResponse("c4", "markObtained", { codes: ["S01E01", "S01E02", "S01E03", "S01E04", "S01E05"] });
        if (step === 5) return toolCallResponse("c5", "discardStaging", {});
        if (step === 6) return toolCallResponse("c6", "finish", {});
        return stopResponse();
      },
    });

    const title: MediaTitle = {
      id: "tmdb_tv_702",
      tmdbId: 702,
      type: "tv",
      title: "老路径剧",
      originalTitle: "Legacy Show",
      year: 2026,
      aliases: [],
    };
    const season: TrackedSeason = {
      id: "tmdb_tv_702_s1",
      mediaTitleId: title.id,
      seasonNumber: 1,
      status: "active",
      qualityPreference: "4K",
      storageDirectoryId: "",
      totalEpisodes: 5,
      latestAiredEpisode: 5,
      latestAiredSource: "metadata",
    };

    const out = await runType2InitializationV2AndPersist({
      title,
      season,
      categoryParentId: "115_tv",
      resourceProvider: provider,
      storage,
      drives,
      model,
      repository,
      accountId: "acct_default",
      connectedStorageId: "cs_115",
      workflowRun: { id: "run_legacy_tv", startedAt: NOW, finishedAt: null },
      now: () => NOW,
    });
    expect(out.status).toBe("succeeded");
    expect(out.touchedTargetDrives?.length).toBe(1);
    const byCode = new Map((await repository.listEpisodeCopies(season.id)).map((c) => [c.episodeCode, c]));
    expect(byCode.get("S01E01")?.quality).toBe("4K");
    expect(byCode.get("S01E02")?.quality).toBe("720P");
    expect(byCode.get("S01E03")?.quality).toBeNull();
    expect(byCode.get("S01E04")?.quality).toBeNull();
    expect(byCode.get("S01E05")?.quality).toBeNull();
  });

  it("leaves single-drive unbound legacy TV quality null without adding any extra storage scan", async () => {
    const repository = new InMemoryWorkflowRepository();
    const landed: VerifiedFile = {
      id: "s_e1",
      providerFileId: "s_e1",
      storageDirectoryId: "dir_s1",
      name: "Show.S01E01.2160p.mkv",
      sizeBytes: 4_000_000_000,
      episodeCode: "S01E01",
    };
    const storage = new FakeStorageExecutor({
      transferOutcomes: {
        cand_single: { status: "succeeded", providerMessage: "ok", files: [landed] },
      },
    });
    let listVideoFilesCalls = 0;
    const origListVideoFiles = storage.listVideoFiles.bind(storage);
    storage.listVideoFiles = async (dirId: string) => {
      listVideoFilesCalls += 1;
      return origListVideoFiles(dirId);
    };
    const provider: ResourceProvider = {
      search: async ({ keyword }): Promise<ResourceSnapshot> => ({
        id: "snap_single",
        provider: "pansou",
        keyword,
        createdAt: NOW,
        candidates: [
          {
            id: "cand_single",
            snapshotId: "snap_single",
            index: 0,
            title: "单盘老路径 4K",
            type: "magnet",
            source: "pansou",
            providerPayload: { url: `magnet:?xt=urn:btih:${"c".repeat(40)}` },
          },
        ],
      }),
    };
    let step = 0;
    const model = new MockLanguageModelV3({
      doGenerate: async () => {
        step += 1;
        if (step === 1) return toolCallResponse("c1", "viewResourceSnapshot", {});
        if (step === 2) return toolCallResponse("c2", "transferCandidate", { snapshotId: "raw", candidateId: "s1-1" });
        if (step === 3) return toolCallResponse("c3", "moveToSeason", { moves: [{ season: 1, fileIds: [landed.id] }] });
        if (step === 4) return toolCallResponse("c4", "markObtained", { codes: ["S01E01"] });
        if (step === 5) return toolCallResponse("c5", "discardStaging", {});
        if (step === 6) return toolCallResponse("c6", "finish", {});
        return stopResponse();
      },
    });
    const title: MediaTitle = {
      id: "tmdb_tv_705",
      tmdbId: 705,
      type: "tv",
      title: "单盘老路径",
      originalTitle: "Single Drive Legacy",
      year: 2026,
      aliases: [],
    };
    const season: TrackedSeason = {
      id: "tmdb_tv_705_s1",
      mediaTitleId: title.id,
      seasonNumber: 1,
      status: "active",
      qualityPreference: "4K",
      storageDirectoryId: "",
      totalEpisodes: 1,
      latestAiredEpisode: 1,
      latestAiredSource: "metadata",
    };

    const out = await runType2InitializationV2AndPersist({
      title,
      season,
      categoryParentId: "115_tv",
      resourceProvider: provider,
      storage,
      model,
      repository,
      accountId: "acct_default",
      connectedStorageId: "cs_115",
      workflowRun: { id: "run_single_legacy", startedAt: NOW, finishedAt: null },
      now: () => NOW,
    });
    expect(out.status).toBe("succeeded");
    expect(out.transferAttempts.some((a) => a.status === "succeeded")).toBe(true);
    // Only the existing post-run readLandedSize scan ran; runner-v2 added zero new listVideoFiles calls.
    expect(listVideoFilesCalls).toBe(1);
    const copies = await repository.listEpisodeCopies(season.id);
    expect(copies[0]?.quality).toBeNull();
  });

  it("preserves existing quality on unchanged files during patrol re-binding, while supplementing null quality", async () => {
    const repository = new InMemoryWorkflowRepository();
    const title: MediaTitle = {
      id: "tmdb_tv_703",
      tmdbId: 703,
      type: "tv",
      title: "不覆盖测试",
      originalTitle: "No Clobber",
      year: 2026,
      aliases: [],
    };
    const season: TrackedSeason = {
      id: "tmdb_tv_703_s1",
      mediaTitleId: title.id,
      seasonNumber: 1,
      status: "active",
      qualityPreference: "4K",
      storageDirectoryId: "",
      totalEpisodes: 3,
      latestAiredEpisode: 3,
      latestAiredSource: "metadata",
    };
    const exec = new FakeStorageExecutor({
      transferOutcomes: {
        snapshot_1_candidate_1: {
          status: "succeeded",
          providerMessage: "ok",
          files: [
            { id: "f_e03", providerFileId: "f_e03", storageDirectoryId: "", name: "Show.S01E03.1080p.mkv", sizeBytes: 1_200_000_000, episodeCode: "S01E03" },
          ],
        },
      },
    });
    const showDir = await exec.createDirectory({ name: "不覆盖测试 (2026) {tmdb-703}", parentId: "115_tv" });
    const seasonDir = await exec.createDirectory({ name: "Season 01", parentId: showDir });
    exec.seedDirectoryFiles(seasonDir, [
      // Existing unchanged file whose DB quality is already "4K" (more trusted), even though filename says 1080p
      { id: "f_e01", providerFileId: "f_e01", storageDirectoryId: seasonDir, name: "Show.S01E01.1080p.mkv", sizeBytes: 2_000_000_000, episodeCode: "S01E01" },
      // Existing unchanged file whose DB quality is null -> may be supplemented to "720P"
      { id: "f_e02", providerFileId: "f_e02", storageDirectoryId: seasonDir, name: "Show.S01E02.720p.mkv", sizeBytes: 900_000_000, episodeCode: "S01E02" },
    ]);

    const seedEpisodes = createEpisodeStates({ trackedSeasonId: season.id, seasonNumber: 1, totalEpisodes: 3, latestAiredEpisode: 3 }).map((ep) =>
      ep.episodeCode === "S01E01"
        ? { ...ep, obtained: true, verifiedFileIds: ["f_e01"] }
        : ep.episodeCode === "S01E02"
          ? { ...ep, obtained: true, verifiedFileIds: ["f_e02"] }
          : ep,
    );
    await repository.saveWorkflowRunSnapshot({
      accountId: "acct_default",
      connectedStorageId: "cs_115",
      title,
      season: { ...season, storageDirectoryId: seasonDir },
      workflowRun: { id: "run_seed", kind: "type2_init", status: "partial", trackedSeasonId: season.id, startedAt: OLD, finishedAt: OLD, auditEvents: [] },
      episodes: seedEpisodes,
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });
    await repository.upsertEpisodeCopies([
      { trackedSeasonId: season.id, episodeCode: "S01E01", storageId: "cs_115", fileIds: ["f_e01"], sizeBytes: 2_000_000_000, quality: "4K", runId: "run_seed", recordedAt: OLD, bindingSource: "agent" },
      { trackedSeasonId: season.id, episodeCode: "S01E02", storageId: "cs_115", fileIds: ["f_e02"], sizeBytes: 900_000_000, quality: null, runId: "run_seed", recordedAt: OLD, bindingSource: "agent" },
    ]);

    const provider = new FakeResourceProvider({
      keywordResults: { 不覆盖测试: [{ title: "不覆盖测试 S01E03 1080p" }] },
    });
    let step = 0;
    const model = new MockLanguageModelV3({
      doGenerate: async () => {
        step += 1;
        if (step === 1) return toolCallResponse("p1", "inspectTargetDir", { season: 1 });
        if (step === 2) return toolCallResponse("p2", "viewResourceSnapshot", {});
        if (step === 3) return toolCallResponse("p3", "transferCandidate", { snapshotId: "raw", candidateId: "s1-1" });
        if (step === 4) return toolCallResponse("p4", "moveToSeason", { moves: [{ season: 1, fileIds: ["f_e03"] }] });
        if (step === 5) {
          return toolCallResponse("p5", "markObtained", {
            episodes: [
              { code: "S01E01", videoFileIds: ["f_e01"] },
              { code: "S01E02", videoFileIds: ["f_e02"] },
              { code: "S01E03", videoFileIds: ["f_e03"] },
            ],
          });
        }
        if (step === 6) return toolCallResponse("p6", "discardStaging", {});
        if (step === 7) return toolCallResponse("p7", "finish", {});
        return stopResponse();
      },
    });

    await runType3MonitoringV2AndPersist({
      title,
      season: { ...season, storageDirectoryId: seasonDir },
      episodes: seedEpisodes,
      categoryParentId: "115_tv",
      resourceProvider: provider,
      storage: exec,
      model,
      repository,
      accountId: "acct_default",
      connectedStorageId: "cs_115",
      workflowRun: { id: "run_patrol_preserve", startedAt: NOW, finishedAt: null },
      now: () => NOW,
    });

    const byCode = new Map((await repository.listEpisodeCopies(season.id)).map((c) => [c.episodeCode, c]));
    expect(byCode.get("S01E01")?.quality).toBe("4K");
    expect(byCode.get("S01E02")?.quality).toBe("720P");
    expect(byCode.get("S01E03")?.quality).toBe("1080P");
  });

  it("records movie resolution from bound feature video only, excluding subtitle/candidate/cam claims, and avoids spreading on multi-file legacy movie scans", async () => {
    const runBoundMovie = async (files: VerifiedFile[], candidateTitle: string, bindVideoIds: string[], bindSubIds: string[] = []) => {
      const repository = new InMemoryWorkflowRepository();
      const executor = new FakeStorageExecutor({
        transferOutcomes: { snapshot_1_candidate_1: { status: "succeeded", providerMessage: "ok", files } },
      });
      const provider = new FakeResourceProvider({ keywordResults: { 奥德赛: [{ title: candidateTitle }] } });
      let step = 0;
      const model = new MockLanguageModelV3({
        doGenerate: async () => {
          step += 1;
          if (step === 1) return toolCallResponse("m1", "viewResourceSnapshot", {});
          if (step === 2) return toolCallResponse("m2", "transferCandidate", { snapshotId: "raw", candidateId: "s1-1" });
          if (step === 3) {
            return toolCallResponse("m3", "markObtained", {
              episodes: [{ code: "MOVIE", videoFileIds: bindVideoIds, subtitleFileIds: bindSubIds }],
            });
          }
          if (step === 4) return toolCallResponse("m4", "finish", {});
          return stopResponse();
        },
      });
      const title: MediaTitle = {
        id: "tmdb_movie_704",
        tmdbId: 704,
        type: "movie",
        title: "奥德赛",
        originalTitle: "The Odyssey",
        year: 2026,
        aliases: [],
        releaseDate: "2026-07-17",
      };
      await runMovieAcquisitionV2AndPersist({
        title,
        qualityPreference: "high",
        categoryParentId: "115_movies",
        resourceProvider: provider,
        storage: executor,
        model,
        repository,
        accountId: "acct_default",
        connectedStorageId: "cs_115",
        workflowRun: { id: "run_movie", startedAt: NOW, finishedAt: null },
        now: () => NOW,
      });
      return (await repository.listEpisodeCopies("tmdb_movie_704_movie"))[0]!;
    };

    const clear4k = await runBoundMovie(
      [
        { id: "feat", providerFileId: "feat", storageDirectoryId: "", name: "The.Odyssey.2026.2160p.WEB-DL.mkv", sizeBytes: 18_000_000_000, episodeCode: null },
        { id: "extra", providerFileId: "extra", storageDirectoryId: "", name: "Featurette.720p.mkv", sizeBytes: 500_000_000, episodeCode: null },
      ],
      "奥德赛 720p",
      ["feat"],
    );
    expect(clear4k.quality).toBe("4K");

    const subtitleCannotPoison = await runBoundMovie(
      [
        { id: "feat", providerFileId: "feat", storageDirectoryId: "", name: "The.Odyssey.2026.mkv", sizeBytes: 18_000_000_000, episodeCode: null },
        { id: "sub", providerFileId: "sub", storageDirectoryId: "", name: "The.Odyssey.2026.2160p.chs.ass", sizeBytes: 100_000, episodeCode: null },
      ],
      "奥德赛 4K REMUX 2160p",
      ["feat"],
      ["sub"],
    );
    expect(subtitleCannotPoison.quality).toBeNull();

    const camRejected = await runBoundMovie(
      [
        { id: "feat", providerFileId: "feat", storageDirectoryId: "", name: "The.Odyssey.2026.1080p.HDTS.抢先版.mp4", sizeBytes: 3_000_000_000, episodeCode: null },
      ],
      "奥德赛 1080p 高清",
      ["feat"],
    );
    expect(camRejected.quality).toBeNull();

    // Unbound legacy multi-drive movie scan: single 1080p -> "1080P"; mixed 2160p + unlabeled extra -> null
    const runLegacyMultiDriveMovie = async (files: VerifiedFile[]) => {
      const repository = new InMemoryWorkflowRepository();
      const storage = new FakeStorageExecutor({
        transferOutcomes: { snapshot_1_candidate_1: { status: "succeeded", providerMessage: "ok", files } },
      });
      const drives: AcquisitionDriveContext[] = [
        {
          storageId: "cs_115",
          provider: "pan115",
          label: "115网盘",
          storage,
          parents: { tv: "115_tv", anime: "115_anime", movies: "115_movies" },
          space: { totalBytes: 10 * 1024 ** 4, usedBytes: 1 * 1024 ** 4 },
        },
      ];
      const provider = new FakeResourceProvider({ keywordResults: { 沙丘: [{ title: "沙丘 4K" }] } });
      let step = 0;
      const model = new MockLanguageModelV3({
        doGenerate: async () => {
          step += 1;
          if (step === 1) return toolCallResponse("lm1", "viewResourceSnapshot", {});
          if (step === 2) return toolCallResponse("lm2", "transferCandidate", { snapshotId: "raw", candidateId: "s1-1", storageId: "cs_115" });
          if (step === 3) return toolCallResponse("lm3", "markObtained", { codes: ["MOVIE"] });
          if (step === 4) return toolCallResponse("lm4", "finish", {});
          return stopResponse();
        },
      });
      const title: MediaTitle = {
        id: "tmdb_movie_706",
        tmdbId: 706,
        type: "movie",
        title: "沙丘",
        originalTitle: "Dune",
        year: 2021,
        aliases: [],
        releaseDate: "2021-10-22",
      };
      await runMovieAcquisitionV2AndPersist({
        title,
        categoryParentId: "115_movies",
        resourceProvider: provider,
        storage,
        drives,
        model,
        repository,
        accountId: "acct_default",
        connectedStorageId: "cs_115",
        workflowRun: { id: "run_legacy_movie", startedAt: NOW, finishedAt: null },
        now: () => NOW,
      });
      return (await repository.listEpisodeCopies("tmdb_movie_706_movie"))[0]!;
    };

    const singleLegacy = await runLegacyMultiDriveMovie([
      { id: "d1", providerFileId: "d1", storageDirectoryId: "", name: "Dune.2021.1080p.BluRay.mkv", sizeBytes: 14_000_000_000, episodeCode: null },
    ]);
    expect(singleLegacy.quality).toBe("1080P");

    const multiLegacy = await runLegacyMultiDriveMovie([
      { id: "d1", providerFileId: "d1", storageDirectoryId: "", name: "Dune.2021.2160p.BluRay.mkv", sizeBytes: 40_000_000_000, episodeCode: null },
      { id: "d2", providerFileId: "d2", storageDirectoryId: "", name: "Behind_The_Scenes.mkv", sizeBytes: 2_000_000_000, episodeCode: null },
    ]);
    expect(multiLegacy.quality).toBeNull();
  });

  it("replaces the old backfill's desired resolution only with evidence for this exact file", async () => {
    await fc.assert(fc.asyncProperty(fc.constantFrom("1080p", "2160p", "WEB"), async tag => {
      const copy = { trackedSeasonId: "tmdb_tv_700_s1", storageId: "a", episodeCode: "S01E01", fileIds: ["f1"],
        sizeBytes: 2_000_000_000, quality: "4K", runId: "virtual_emby_backfill", recordedAt: OLD };
      const result = await planLibraryCalibration({
        accountId: "acct_default", now: NOW, delayMs: 0, states: [makeCalibrationState("a", 1, "4K")],
        storages: [makeDrive("a")], copies: [copy],
        createReader: () => makeCalibrationReader([{ providerFileId: "f1", path: `Clear.S01E01.${tag}.mkv`, sizeBytes: copy.sizeBytes }]),
      });
      const row = result.updates.flatMap(update => update.copies)[0];
      expect(row).toMatchObject({ fileIds: copy.fileIds, quality: tag === "2160p" ? "4K" : tag === "1080p" ? "1080P" : null });
      expect(row?.runId).not.toBe(copy.runId);
    }), { numRuns: 10 });
  });

  it("calibration derives quality strictly from matched video basenames, supplements null idempotently, preserves unchanged trusted quality, and handles split/prune/restore/replace cleanly", async () => {
    const files: PackageTreeFile[] = [
      // S01E01: newly indexed 1080P
      { providerFileId: "f1", path: "Clear.S01E01.1080p.WEB-DL.mkv", sizeBytes: 1_500_000_000 },
      // S01E02: directory says 4K + subtitle says 2160p, video basename has no tag -> null
      { providerFileId: "f2", path: "4K/Clear.S01E02.mkv", sizeBytes: 1_600_000_000 },
      { providerFileId: "f2_sub", path: "4K/Clear.S01E02.2160p.ass", sizeBytes: 60_000 },
      // S01E03: unchanged copy with existing quality "4K", filename says 1080p -> MUST NOT overwrite or emit update
      { providerFileId: "f3", path: "Clear.S01E03.1080p.mkv", sizeBytes: 1_700_000_000 },
      // S01E04: unchanged copy with quality null, filename says 720p -> MAY supplement to "720P"
      { providerFileId: "f4", path: "Clear.S01E04.720p.mkv", sizeBytes: 700_000_000 },
      // S01E05: replacement for missing_on_drive copy -> MUST use replacement's 4K (not deleted copy's 720P)
      { providerFileId: "f5_new", path: "Clear.S01E05.2160p.mkv", sizeBytes: 4_500_000_000 },
      // S01E06: replacement for missing_on_drive copy with cam tag -> MUST clear to null (not keep deleted 4K)
      { providerFileId: "f6_cam", path: "Clear.S01E06.1080p.TC清晰版.mp4", sizeBytes: 1_100_000_000 },
      // S01E07: unchanged multi-file copy with null quality where only 1 of 2 videos has a tag -> MUST NOT supplement
      { providerFileId: "f7a", path: "Clear.S01E07.part1.2160p.mkv", sizeBytes: 2_000_000_000 },
      { providerFileId: "f7b", path: "Clear.S01E07.part2.mkv", sizeBytes: 2_000_000_000 },
      // S01E08: restored tombstone (same file ID) with existing quality "4K" on unlabeled file -> preserve "4K"
      { providerFileId: "f8", path: "Clear.S01E08.mkv", sizeBytes: 3_000_000_000 },
      // S01E09: restored tombstone (same file ID) with quality null on 1080p file -> supplement "1080P"
      { providerFileId: "f9", path: "Clear.S01E09.1080p.mkv", sizeBytes: 1_400_000_000 },
    ];
    const existingCopies: EpisodeCopy[] = [
      { trackedSeasonId: "tmdb_tv_700_s1", storageId: "a", episodeCode: "S01E03", fileIds: ["f3"], sizeBytes: 1_700_000_000, quality: "4K", runId: "prior", recordedAt: OLD },
      { trackedSeasonId: "tmdb_tv_700_s1", storageId: "a", episodeCode: "S01E04", fileIds: ["f4"], sizeBytes: 700_000_000, quality: null, runId: "prior", recordedAt: OLD },
      { trackedSeasonId: "tmdb_tv_700_s1", storageId: "a", episodeCode: "S01E05", fileIds: ["f5_old"], sizeBytes: 600_000_000, quality: "720P", runId: "prior", recordedAt: OLD, fileStatus: "missing_on_drive", verifiedAt: OLD },
      { trackedSeasonId: "tmdb_tv_700_s1", storageId: "a", episodeCode: "S01E06", fileIds: ["f6_old"], sizeBytes: 4_000_000_000, quality: "4K", runId: "prior", recordedAt: OLD, fileStatus: "missing_on_drive", verifiedAt: OLD },
      { trackedSeasonId: "tmdb_tv_700_s1", storageId: "a", episodeCode: "S01E07", fileIds: ["f7a", "f7b"], sizeBytes: 4_000_000_000, quality: null, runId: "prior", recordedAt: OLD },
      { trackedSeasonId: "tmdb_tv_700_s1", storageId: "a", episodeCode: "S01E08", fileIds: ["f8"], sizeBytes: 3_000_000_000, quality: "4K", runId: "prior", recordedAt: OLD, fileStatus: "missing_on_drive", verifiedAt: OLD },
      { trackedSeasonId: "tmdb_tv_700_s1", storageId: "a", episodeCode: "S01E09", fileIds: ["f9"], sizeBytes: 1_400_000_000, quality: null, runId: "prior", recordedAt: OLD, fileStatus: "missing_on_drive", verifiedAt: OLD },
    ];

    const plan = await planLibraryCalibration({
      accountId: "acct_default",
      now: NOW,
      delayMs: 0,
      states: [makeCalibrationState("a", 9, "4K")],
      storages: [makeDrive("a")],
      copies: existingCopies,
      createReader: () => makeCalibrationReader(files),
    });

    const updatedByCode = new Map(plan.updates.flatMap((u) => u.copies).map((c) => [c.episodeCode, c]));
    expect(updatedByCode.get("S01E01")?.quality).toBe("1080P");
    expect(updatedByCode.get("S01E02")?.quality).toBeNull();
    expect(updatedByCode.has("S01E03")).toBe(false);
    expect(updatedByCode.get("S01E04")?.quality).toBe("720P");
    expect(updatedByCode.get("S01E05")?.quality).toBe("4K");
    expect(updatedByCode.get("S01E06")?.quality).toBeNull();
    expect(updatedByCode.has("S01E07")).toBe(false);
    expect(updatedByCode.get("S01E08")?.quality).toBe("4K");
    expect(updatedByCode.get("S01E09")?.quality).toBe("1080P");

    // Re-running calibration over the applied result is idempotent (0 further updates)
    const nextCopiesMap = new Map(existingCopies.map((c) => [c.episodeCode, c]));
    for (const [code, updated] of updatedByCode) nextCopiesMap.set(code, updated);
    const secondPlan = await planLibraryCalibration({
      accountId: "acct_default",
      now: NOW,
      delayMs: 0,
      states: [makeCalibrationState("a", 9, "4K")],
      storages: [makeDrive("a")],
      copies: [...nextCopiesMap.values()],
      createReader: () => makeCalibrationReader(files),
    });
    expect(secondPlan.updates).toEqual([]);

    // Split a legacy multi-file copy and prune a missing file: each survivor gets strictly its own resolution
    const splitFiles: PackageTreeFile[] = [
      { providerFileId: "orig", path: "Clear.S01E01.720p.mkv", sizeBytes: 800_000_000 },
      { providerFileId: "other", path: "Clear.S02E01.2160p.mkv", sizeBytes: 4_000_000_000 },
      { providerFileId: "stay", path: "Clear.S01E03.1080p.mkv", sizeBytes: 1_500_000_000 },
    ];
    const splitPlan = await planLibraryCalibration({
      accountId: "acct_default",
      now: NOW,
      delayMs: 0,
      states: [makeCalibrationState("a", 3, "4K")],
      storages: [makeDrive("a")],
      copies: [
        { trackedSeasonId: "tmdb_tv_700_s1", storageId: "a", episodeCode: "S01E01", fileIds: ["orig", "other"], sizeBytes: 4_800_000_000, quality: "4K", runId: "prior", recordedAt: OLD },
        { trackedSeasonId: "tmdb_tv_700_s1", storageId: "a", episodeCode: "S01E03", fileIds: ["gone", "stay"], sizeBytes: 3_000_000_000, quality: "4K", runId: "prior", recordedAt: OLD },
      ],
      aliases: async () => new Map([["S02E01", "S01E02"]]),
      createReader: () =>
        makeCalibrationReader(splitFiles, async ({ fileId }) => (fileId === "gone" ? "missing" : "present")),
    });
    const splitByCode = new Map(splitPlan.updates.flatMap((u) => u.copies).map((c) => [c.episodeCode, c]));
    expect(splitByCode.get("S01E01")).toMatchObject({ fileIds: ["orig"], quality: "720P" });
    expect(splitByCode.get("S01E02")).toMatchObject({ fileIds: ["other"], quality: "4K" });
    expect(splitByCode.get("S01E03")).toMatchObject({ fileIds: ["stay"], quality: "1080P" });
  });
});
