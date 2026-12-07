import { describe, expect, it } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import {
  assignSeasonDirectoryFiles,
  inferSeasonFileEpisodeCode,
  runReplaceRequestV2AndPersist,
  runType3MonitoringV2AndPersist,
} from "../src/runner-v2.js";
import { FakeStorageExecutor } from "../src/fakes.js";
import { InMemoryWorkflowRepository } from "../src/repository.js";
import { createEpisodeStates, type MediaTitle, type ResourceSnapshot, type TrackedSeason } from "../src/domain.js";
import type { AcquisitionDriveContext, ResourceProvider } from "../src/ports.js";

const USAGE = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
} as const;

describe("inferSeasonFileEpisodeCode — attribution-only reading of a file name", () => {
  it.each([
    // Real names from 伟大的长征 on UC / Quark that used to read as nothing.
    ["38~4K.mp4", "S01E38"],
    ["50~4K.mkv", "S01E50"],
    ["52 4K.mkv", "S01E52"],
    ["CZZLZDWS-45.mkv", "S01E45"],
    // Already handled before.
    ["28.mkv", "S01E28"],
    ["EP03.mkv", "S01E03"],
    ["伟大的长征.S01E34.第34集.2160p.WEB-DL.H265.DDP 5.1 2Audios.mkv", "S01E34"],
    ["Show.2160p.H265.DDP5.1-07.mkv", "S01E07"],
    // Nothing, or more than one number left: no guess.
    ["高清版.mkv", null],
    ["伟大的长征 2026 4K.mkv", null],
    ["三体2 38.mkv", null],
    // A dotted title number is not an audio layout: still two numbers, no guess.
    ["三体2.38.mkv", null],
    // Malformed season+episode patterns (`SE01.18`, `S01.E05`, `S01-05`, `1x05`)
    ["天蝎.H265.1080P.SE01.18.mkv", "S01E18"],
    ["Show.S01.E05.1080p.mkv", "S01E05"],
    ["Show.S01.EP05.1080p.mkv", "S01E05"],
    ["Show.S01-05.mkv", "S01E05"],
    ["Show.1x05.1080p.mkv", "S01E05"],
    ["Show.SE02.18.mkv", null],
    ["Show.2x05.1080p.mkv", null],
    ["Show.S01.2023.mkv", null],
    ["Show.16x9.mkv", null],
    ["Show AAC2.0 12.mkv", "S01E12"],
    // Documentary / miniseries part, Roman numeral, X-of-Y, dotted EP, Chinese counters, HDR10/AV1
    ["28.Up.Part1.1984.1080p.BluRay.x265.10bit.FLAC.2.0.mkv", "S01E01"],
    ["42.Up.Part2.1998.1080p.BluRay.x265.10bit.FLAC.2.0.mkv", "S01E02"],
    ["49.up.Part.2.2005.1080p.BluRay.x264.FLAC.2.0-SONYHD.mkv", "S01E02"],
    ["56.up.Part3.2012.1080p.BluRay.x264.FLAC.2.0-SONYHD.mkv", "S01E03"],
    ["Doc.Pt.III.2020.1080p.mkv", "S01E03"],
    ["Doc.Episode.2.1080p.mkv", "S01E02"],
    ["BBC.Doc.2of6.1080p.mkv", "S01E02"],
    ["Show.EP.03.1080p.mkv", "S01E03"],
    ["Anime.第03话.1080p.mkv", "S01E03"],
    ["Variety.第05期.2160p.mkv", "S01E05"],
    ["Doc.第2部分.1080p.mkv", "S01E02"],
    ["42.up.I.1998.1080p.BluRay.x264.FLAC.2.0-SONYHD.mkv", "S01E01"],
    ["28.up.II.1984.1080p.BluRay.x265.10bit.FLAC.2.0-SONYHD.mkv", "S01E02"],
    ["World.War.II.S01E05.1999.1080p.mkv", "S01E05"],
    ["Show.05.2160p.HDR10.AV1.mkv", "S01E05"],
    // False-positive guards: release years, lowercase Roman language tags, English pronoun `and I`
    ["Wall-E 2008.1080p.mkv", null],
    ["Show.vi.2023.1080p.mkv", null],
    ["The.King.and.I.1956.1080p.mkv", null],
    ["Best.of.2020.1080p.mkv", null],
    ["Seven.Up.1964.1080p.BluRay.x264.FLAC.2.0-SONYHD.mkv", null],
  ])("%s → %s", (name, expected) => {
    expect(inferSeasonFileEpisodeCode(name, 1, null)).toBe(expected);
  });

  it.each([
    // In the Season 02 directory: a season-less 第N集 is this season's episode…
    ["第3集.mkv", null, "S02E03"],
    ["第3集.mkv", "S01E03", "S02E03"],
    ["Show.S02E07.mkv", "S02E07", "S02E07"],
    // …a name that says another season is misfiled: no attribution.
    ["Show.S01E03.mkv", "S01E03", null],
    // No name to show the executor's code was season-less: nothing.
    [undefined, "S01E03", null],
  ] as const)("in Season 02: %s (executor read %s) → %s", (name, explicit, expected) => {
    expect(inferSeasonFileEpisodeCode(name, 2, explicit)).toBe(expected);
  });
});

const tvTitle = { id: "tmdb_tv_297253", tmdbId: 297253, type: "tv", title: "伟大的长征", year: 2026, aliases: [] } as unknown as MediaTitle;
const season: TrackedSeason = {
  id: "tmdb_tv_297253_s1",
  mediaTitleId: "tmdb_tv_297253",
  seasonNumber: 1,
  status: "active",
  qualityPreference: "4K",
  storageDirectoryId: "",
  totalEpisodes: 60,
  latestAiredEpisode: 53,
  latestAiredSource: "metadata",
};

function emptyProvider(): ResourceProvider {
  return {
    search: async ({ keyword }): Promise<ResourceSnapshot> => ({ id: "snap_empty", provider: "pansou", keyword, candidates: [], createdAt: "2026-11-08T22:00:00.000Z" }),
  };
}

/** Three drives, each already holding the show's Season 01 dir with the given file names
 *  (`null`: the drive has no folder for the show at all). */
async function threeDrives(filesByDrive: Record<"cs_115" | "cs_uc" | "cs_quark", string[] | null>): Promise<AcquisitionDriveContext[]> {
  const meta = {
    cs_115: { provider: "pan115", label: "115 网盘", root: "115_tv" },
    cs_uc: { provider: "uc", label: "UC网盘", root: "uc_tv" },
    cs_quark: { provider: "quark", label: "夸克网盘", root: "qk_tv" },
  } as const;
  const drives: AcquisitionDriveContext[] = [];
  for (const id of ["cs_115", "cs_uc", "cs_quark"] as const) {
    const exec = new FakeStorageExecutor();
    const names = filesByDrive[id];
    if (names === null) {
      exec.listVideoFiles = async () => [];
      drives.push({
        storageId: id, provider: meta[id].provider, label: meta[id].label, storage: exec,
        parents: { tv: meta[id].root, anime: `${meta[id].root}_anime`, movies: `${meta[id].root}_movies` },
        space: { totalBytes: 10 * 1024 ** 4, usedBytes: 1 * 1024 ** 4 },
      });
      continue;
    }
    const show = await exec.createDirectory({ name: "伟大的长征 (2026) {tmdb-297253}", parentId: meta[id].root });
    const dir = await exec.createDirectory({ name: "Season 01", parentId: show });
    const files = names.map((name, i) => ({ id: `${id}_f${i}`, storageDirectoryId: dir, name, sizeBytes: 1_000, episodeCode: null, providerFileId: `${id}_f${i}` }));
    exec.listVideoFiles = async (dirId: string) => (dirId === dir ? files : []);
    drives.push({
      storageId: id,
      provider: meta[id].provider,
      label: meta[id].label,
      storage: exec,
      parents: { tv: meta[id].root, anime: `${meta[id].root}_anime`, movies: `${meta[id].root}_movies` },
      space: { totalBytes: 10 * 1024 ** 4, usedBytes: 1 * 1024 ** 4 },
    });
  }
  return drives;
}

function inspectThenMark(codes: string[]) {
  let step = 0;
  const tool = (name: string, input: unknown) => ({
    content: [{ type: "tool-call" as const, toolCallId: `call_${step}`, toolName: name, input: JSON.stringify(input) }],
    finishReason: { unified: "tool-calls" as const, raw: "tool-calls" as const },
    usage: USAGE,
    warnings: [],
  });
  return new MockLanguageModelV3({
    doGenerate: async () => {
      step += 1;
      if (step === 1) return tool("inspectTargetDir", { season: 1 });
      if (step === 2 && codes.length > 0) return tool("markObtained", { codes });
      if (step <= 3) return tool("finish", {});
      return { content: [{ type: "text" as const, text: "done" }], finishReason: { unified: "stop" as const, raw: "stop" as const }, usage: USAGE, warnings: [] };
    },
  });
}

async function seed115(repository: InMemoryWorkflowRepository): Promise<void> {
  const episodes = createEpisodeStates({ trackedSeasonId: season.id, seasonNumber: 1, totalEpisodes: 60, latestAiredEpisode: 53 }).map((ep) =>
    ep.episodeCode === "S01E01" ? { ...ep, obtained: true, verifiedFileIds: ["cs_115_f0"] } : ep,
  );
  await repository.saveWorkflowRunSnapshot({
    accountId: "acct_default",
    connectedStorageId: "cs_115",
    title: tvTitle,
    season,
    workflowRun: { id: "run_seed", kind: "type2_init", status: "partial", trackedSeasonId: season.id, startedAt: "2026-11-01T00:00:00.000Z", finishedAt: "2026-11-01T00:00:00.000Z", auditEvents: [] },
    episodes,
    resourceSnapshots: [],
    decisions: [],
    transferAttempts: [],
    notifications: [],
  });
}

async function patrol(repository: InMemoryWorkflowRepository, drives: AcquisitionDriveContext[], codes: string[], runId: string) {
  const local = (await repository.getTrackedSeasonState(season.id, { accountId: "acct_default", connectedStorageId: "cs_115" }))!.episodes;
  const union = (await repository.obtainedEpisodesForSeason(season.id, "acct_default")).filter((c) => c.obtained).map((c) => c.episodeCode);
  return runType3MonitoringV2AndPersist({
    title: tvTitle,
    season,
    episodes: local,
    crossDriveObtained: union,
    categoryParentId: "115_tv",
    resourceProvider: emptyProvider(),
    storage: drives[0]!.storage,
    model: inspectThenMark(codes),
    repository,
    accountId: "acct_default",
    connectedStorageId: "cs_115",
    drives,
    workflowRun: { id: runId, startedAt: "2026-11-08T22:00:00.000Z", finishedAt: null },
    now: () => "2026-11-08T22:02:00.000Z",
  });
}

async function obtainedOn(repository: InMemoryWorkflowRepository, drive: string): Promise<string[] | undefined> {
  return (await repository.getTrackedSeasonState(season.id, { accountId: "acct_default", connectedStorageId: drive }))?.episodes
    .filter((e) => e.obtained)
    .map((e) => e.episodeCode);
}

describe("a mark on an opaquely named file is kept on the drive that has it (伟大的长征 daily repeat)", () => {
  it("places each marked episode on its drive, so the next patrol does not report it as new again", async () => {
    const repository = new InMemoryWorkflowRepository();
    await seed115(repository);
    const drives = await threeDrives({
      cs_115: ["伟大的长征.S01E01.第01集.2160p.mkv"],
      cs_uc: ["38~4K.mp4", "52 4K.mkv"],
      cs_quark: ["CZZLZDWS-45.mkv"],
    });

    await patrol(repository, drives, ["S01E38", "S01E45", "S01E52"], "run_day1");

    expect(await obtainedOn(repository, "cs_115")).toEqual(["S01E01"]);
    expect(await obtainedOn(repository, "cs_uc")).toEqual(["S01E38", "S01E52"]);
    expect(await obtainedOn(repository, "cs_quark")).toEqual(["S01E45"]);
    const copies = await repository.listEpisodeCopies(season.id);
    expect(copies.map((c) => [c.episodeCode, c.storageId, c.fileIds])).toEqual([
      ["S01E38", "cs_uc", ["cs_uc_f0"]],
      ["S01E45", "cs_quark", ["cs_quark_f0"]],
      ["S01E52", "cs_uc", ["cs_uc_f1"]],
    ]);

    // Next day the three are had: not missing, so not reported as 新增 again.
    const day2 = await patrol(repository, drives, [], "run_day2");
    expect((day2.notification.report?.newlyObtained ?? []).filter((code) => ["S01E38", "S01E45", "S01E52"].includes(code))).toEqual([]);
  });

  it("an episode no file name names goes to the drive whose files name nothing, not nowhere", async () => {
    const repository = new InMemoryWorkflowRepository();
    await seed115(repository);
    const drives = await threeDrives({
      cs_115: ["伟大的长征.S01E01.第01集.2160p.mkv"],
      cs_uc: ["38~4K.mp4", "高清版.mkv"],
      cs_quark: [],
    });

    await patrol(repository, drives, ["S01E38", "S01E40"], "run_fallback");

    expect(await obtainedOn(repository, "cs_uc")).toEqual(["S01E38", "S01E40"]);
    expect(await obtainedOn(repository, "cs_115")).toEqual(["S01E01"]);
    const union = (await repository.obtainedEpisodesForSeason(season.id, "acct_default")).filter((c) => c.obtained).map((c) => c.episodeCode);
    expect(union).toEqual(["S01E01", "S01E38", "S01E40"]);
  });

  it("misfiled episodes of another season do not draw the fallback to their drive", async () => {
    const repository = new InMemoryWorkflowRepository();
    await seed115(repository);
    const drives = await threeDrives({
      cs_115: ["伟大的长征.S01E01.第01集.2160p.mkv"],
      cs_uc: ["Show.S02E01.mkv", "Show.S02E02.mkv"],
      cs_quark: ["高清版.mkv"],
    });

    await patrol(repository, drives, ["S01E40"], "run_misfiled");

    expect(await obtainedOn(repository, "cs_quark")).toEqual(["S01E40"]);
    expect((await obtainedOn(repository, "cs_uc")) ?? []).toEqual([]);
  });

  it("an episode no drive's files account for still lands on the primary — state and copy alike", async () => {
    const repository = new InMemoryWorkflowRepository();
    await seed115(repository);
    // 115 has no folder for the show this run; the other two hold only what their names say.
    const drives = await threeDrives({ cs_115: null, cs_uc: ["38~4K.mp4"], cs_quark: ["CZZLZDWS-45.mkv"] });

    await patrol(repository, drives, ["S01E38", "S01E40"], "run_primary_fallback");

    expect(await obtainedOn(repository, "cs_uc")).toEqual(["S01E38"]);
    expect(await obtainedOn(repository, "cs_115")).toEqual(["S01E01", "S01E40"]);
    const copies = await repository.listEpisodeCopies(season.id);
    expect(copies.map((c) => [c.episodeCode, c.storageId])).toEqual([
      ["S01E38", "cs_uc"],
      ["S01E40", "cs_115"],
    ]);
  });

  it("a replace run that lands nothing hands none of the drive's earlier episodes to another drive", async () => {
    const repository = new InMemoryWorkflowRepository();
    const held = createEpisodeStates({ trackedSeasonId: season.id, seasonNumber: 1, totalEpisodes: 60, latestAiredEpisode: 53 }).map((ep) =>
      ["S01E01", "S01E02", "S01E03"].includes(ep.episodeCode) ? { ...ep, obtained: true, verifiedFileIds: [`old_${ep.episodeCode}`] } : ep,
    );
    await repository.saveWorkflowRunSnapshot({
      accountId: "acct_default", connectedStorageId: "cs_115", title: tvTitle, season,
      workflowRun: { id: "run_seed", kind: "type2_init", status: "partial", trackedSeasonId: season.id, startedAt: "2026-11-01T00:00:00.000Z", finishedAt: "2026-11-01T00:00:00.000Z", auditEvents: [] },
      episodes: held, resourceSnapshots: [], decisions: [], transferAttempts: [], notifications: [],
    });
    // Opaque names everywhere; UC has the most files whose names name nothing.
    const drives = await threeDrives({ cs_115: ["a.mkv", "b.mkv", "c.mkv"], cs_uc: ["w.mkv", "x.mkv", "y.mkv", "z.mkv"], cs_quark: null });

    await runReplaceRequestV2AndPersist({
      title: tvTitle,
      seasons: [{ season, episodes: held }],
      categoryParentId: "115_tv",
      resourceProvider: emptyProvider(),
      storage: drives[0]!.storage,
      model: inspectThenMark([]),
      repository,
      accountId: "acct_default",
      connectedStorageId: "cs_115",
      drives,
      workflowRun: { id: "run_replace", startedAt: "2026-11-08T22:00:00.000Z", finishedAt: null },
      now: () => "2026-11-08T22:02:00.000Z",
      lockSeasonNumber: 1,
      lockAuditEvents: [],
      userRequest: {
        requestedEpisodes: ["S01E01"],
        prompt: { messages: [{ body: "E01 换一版", episodeTags: ["S01E01"], createdAt: "2026-11-08T21:00:00.000Z" }], rejected: [], pending: [] },
        rejectedStore: { list: async () => [], add: async () => undefined },
      },
    });

    expect(await obtainedOn(repository, "cs_uc") ?? []).toEqual([]);
    expect(await obtainedOn(repository, "cs_115")).toEqual(["S01E01", "S01E02", "S01E03"]);
    expect((await repository.listEpisodeCopies(season.id)).filter((c) => c.storageId === "cs_uc")).toEqual([]);
  });

  it("malformed cross-season names (SE02 / 2x05) do not draw fallback attribution either", async () => {
    const repository = new InMemoryWorkflowRepository();
    await seed115(repository);
    const drives = await threeDrives({
      cs_115: ["伟大的长征.S01E01.第01集.2160p.mkv"],
      cs_uc: ["Show.SE02.01.mkv", "Show.2x05.1080p.mkv"],
      cs_quark: ["高清版.mkv"],
    });

    await patrol(repository, drives, ["S01E40"], "run_malformed_misfiled");

    expect(await obtainedOn(repository, "cs_quark")).toEqual(["S01E40"]);
    expect((await obtainedOn(repository, "cs_uc")) ?? []).toEqual([]);
    const copy = (await repository.listEpisodeCopies(season.id)).find((c) => c.episodeCode === "S01E40");
    expect(copy?.storageId).toBe("cs_quark");
    expect(copy?.fileIds).toEqual(["cs_quark_f0"]);
  });

  it("binds single-episode documentary title-age files and mixed Part/Roman packs during live landing", async () => {
    const repository = new InMemoryWorkflowRepository();
    const docTitle = { id: "tmdb_tv_32350", tmdbId: 32350, type: "tv", title: "人生七年", year: 1964, aliases: [] } as unknown as MediaTitle;
    const s2: TrackedSeason = {
      id: "tmdb_tv_32350_s2",
      mediaTitleId: "tmdb_tv_32350",
      seasonNumber: 2,
      status: "active",
      qualityPreference: "1080p",
      storageDirectoryId: "",
      totalEpisodes: 1,
      latestAiredEpisode: 1,
      latestAiredSource: "metadata",
    };
    const eps = createEpisodeStates({ trackedSeasonId: s2.id, seasonNumber: 2, totalEpisodes: 1, latestAiredEpisode: 1 });
    const exec115 = new FakeStorageExecutor();
    exec115.listVideoFiles = async () => [];
    const execQuark = new FakeStorageExecutor();
    const showDir = await execQuark.createDirectory({ name: "人生七年 (1964) {tmdb-32350}", parentId: "qk_tv" });
    const s2Dir = await execQuark.createDirectory({ name: "Season 02", parentId: showDir });
    execQuark.listVideoFiles = async (d) =>
      d === s2Dir
        ? [
            {
              id: "qk_s2_main",
              providerFileId: "qk_s2_main",
              storageDirectoryId: s2Dir,
              name: "7.Plus.Seven.1970.1080p.BluRay.x264.FLAC.2.0-SONYHD.mkv",
              sizeBytes: 5_004_088_589,
              episodeCode: null,
            },
          ]
        : [];
    const drives: AcquisitionDriveContext[] = [
      {
        storageId: "cs_115",
        provider: "pan115",
        label: "115",
        storage: exec115,
        parents: { tv: "115_tv", anime: "115_ani", movies: "115_mov" },
        space: { totalBytes: 1e12, usedBytes: 1e11 },
      },
      {
        storageId: "cs_quark",
        provider: "quark",
        label: "夸克",
        storage: execQuark,
        parents: { tv: "qk_tv", anime: "qk_ani", movies: "qk_mov" },
        space: { totalBytes: 1e12, usedBytes: 1e11 },
      },
    ];
    let step = 0;
    const model = new MockLanguageModelV3({
      doGenerate: async () => {
        step += 1;
        const call = (toolName: string, input: unknown) => ({
          content: [{ type: "tool-call" as const, toolCallId: `c_${step}`, toolName, input: JSON.stringify(input) }],
          finishReason: { unified: "tool-calls" as const, raw: "tool-calls" as const },
          usage: USAGE,
          warnings: [],
        });
        if (step === 1) return call("inspectTargetDir", { season: 2 });
        if (step === 2) return call("markObtained", { codes: ["S02E01"] });
        if (step === 3) return call("finish", {});
        return { content: [{ type: "text" as const, text: "done" }], finishReason: { unified: "stop" as const, raw: "stop" as const }, usage: USAGE, warnings: [] };
      },
    });
    await runType3MonitoringV2AndPersist({
      title: docTitle,
      season: s2,
      episodes: eps,
      crossDriveObtained: [],
      categoryParentId: "115_tv",
      resourceProvider: emptyProvider(),
      storage: exec115,
      model,
      repository,
      accountId: "acct_default",
      connectedStorageId: "cs_115",
      drives,
      workflowRun: { id: "run_up_s2", startedAt: "2026-12-07T00:00:00.000Z", finishedAt: null },
      now: () => "2026-12-07T00:01:00.000Z",
    });

    const copies = await repository.listEpisodeCopies(s2.id);
    expect(copies).toHaveLength(1);
    expect(copies[0]?.storageId).toBe("cs_quark");
    expect(copies[0]?.fileIds).toEqual(["qk_s2_main"]);
    expect(copies[0]?.sizeBytes).toBe(5_004_088_589);
    const quarkState = await repository.getTrackedSeasonState(s2.id, {
      accountId: "acct_default",
      connectedStorageId: "cs_quark",
    });
    expect(quarkState?.episodes[0]?.verifiedFileIds).toEqual(["qk_s2_main"]);
  });
});

describe("assignSeasonDirectoryFiles — season-level deterministic fallbacks", () => {
  const vf = (id: string, name: string, sizeBytes = 3_000_000_000) => ({
    id,
    name,
    sizeBytes,
    episodeCode: null,
  });

  it("assigns single-episode seasons with no digits or out-of-range title ages while ignoring trailers and samples", () => {
    const s1 = assignSeasonDirectoryFiles({
      seasonNumber: 1,
      targetCodes: ["S01E01"],
      knownSeasonCodes: new Set(["S01E01"]),
      allowFallback: true,
      videoFiles: [
        vf("f_trailer", "Seven.Up.1964.Trailer.1080p.mkv", 200_000_000),
        vf("f_sample", "clip_small.mkv", 8_000_000),
        vf("f_main", "Seven.Up.1964.1080p.BluRay.x264.FLAC.2.0-SONYHD.mkv", 3_742_492_594),
      ],
    });
    expect(s1.get("S01E01")?.map((f) => f.id)).toEqual(["f_main"]);

    const s3 = assignSeasonDirectoryFiles({
      seasonNumber: 3,
      targetCodes: ["S03E01"],
      knownSeasonCodes: new Set(["S03E01"]),
      allowFallback: true,
      videoFiles: [vf("f_21", "21.up.1977.1080p.BluRay.x264.FLAC.2.0-SONYHD.mkv", 7_774_788_412)],
    });
    expect(s3.get("S03E01")?.map((f) => f.id)).toEqual(["f_21"]);

    const ww2 = assignSeasonDirectoryFiles({
      seasonNumber: 1,
      targetCodes: ["S01E01"],
      knownSeasonCodes: new Set(["S01E01"]),
      allowFallback: true,
      videoFiles: [vf("f_ww2", "World.War.II.1999.1080p.BluRay.mkv", 4_000_000_000)],
    });
    expect(ww2.get("S01E01")?.map((f) => f.id)).toEqual(["f_ww2"]);
  });

  it("never binds a cross-season misfiled file via 1-to-1 fallback", () => {
    const res = assignSeasonDirectoryFiles({
      seasonNumber: 1,
      targetCodes: ["S01E01"],
      knownSeasonCodes: new Set(["S01E01"]),
      allowFallback: true,
      videoFiles: [vf("f_wrong", "Show.S02E01.1080p.mkv")],
    });
    expect(res.size).toBe(0);
  });

  it("strips constant title numbers across multi-file listings (`三体2 01..38`, `9-1-1.01..02`)", () => {
    const res = assignSeasonDirectoryFiles({
      seasonNumber: 1,
      targetCodes: ["S01E01", "S01E02", "S01E38"],
      knownSeasonCodes: new Set(Array.from({ length: 40 }, (_, i) => `S01E${String(i + 1).padStart(2, "0")}`)),
      allowFallback: true,
      videoFiles: [
        vf("f_38", "三体2 38.mkv"),
        vf("f_01", "三体2 01.mkv"),
        vf("f_02", "三体2 02.mkv"),
      ],
    });
    expect(res.get("S01E01")?.map((f) => f.id)).toEqual(["f_01"]);
    expect(res.get("S01E02")?.map((f) => f.id)).toEqual(["f_02"]);
    expect(res.get("S01E38")?.map((f) => f.id)).toEqual(["f_38"]);
  });

  it("handles exact Chinese `上`/`中`/`下` markers, distinct release dates, and competing explicit vs heuristic matches", () => {
    const zh = assignSeasonDirectoryFiles({
      seasonNumber: 1,
      targetCodes: ["S01E01", "S01E02"],
      allowFallback: true,
      videoFiles: [vf("f_b", "河西走廊.下集.1080p.mkv"), vf("f_a", "河西走廊.上集.1080p.mkv")],
    });
    expect(zh.get("S01E01")?.map((f) => f.id)).toEqual(["f_a"]);
    expect(zh.get("S01E02")?.map((f) => f.id)).toEqual(["f_b"]);

    const dated = assignSeasonDirectoryFiles({
      seasonNumber: 1,
      targetCodes: ["S01E01", "S01E02"],
      allowFallback: true,
      videoFiles: [vf("f_d2", "TalkShow.2026-01-12.1080p.mkv"), vf("f_d1", "TalkShow.2026-01-05.1080p.mkv")],
    });
    expect(dated.get("S01E01")?.map((f) => f.id)).toEqual(["f_d1"]);
    expect(dated.get("S01E02")?.map((f) => f.id)).toEqual(["f_d2"]);

    const competing = assignSeasonDirectoryFiles({
      seasonNumber: 1,
      targetCodes: ["S01E01", "S01E02"],
      knownSeasonCodes: new Set(["S01E01", "S01E02"]),
      allowFallback: true,
      videoFiles: [vf("f_e2", "2.Girls.S01E02.1080p.mkv"), vf("f_e1", "2.Girls.Pilot.1080p.mkv")],
    });
    expect(competing.get("S01E01")?.map((f) => f.id)).toEqual(["f_e1"]);
    expect(competing.get("S01E02")?.map((f) => f.id)).toEqual(["f_e2"]);
  });

  it("leaves truly opaque multi-file packs unmapped instead of shuffling episodes alphabetically", () => {
    const res = assignSeasonDirectoryFiles({
      seasonNumber: 1,
      targetCodes: ["S01E01", "S01E02"],
      allowFallback: true,
      videoFiles: [vf("f_p", "Planet.Earth.Poles.mkv"), vf("f_m", "Planet.Earth.Mountains.mkv")],
    });
    expect(res.size).toBe(0);
  });

  it("offset-maps merged-season and split-cour sub-season packs (Season 2, S2, Part 2, Cour 2, S02E01..N)", () => {
    const codes24 = Array.from({ length: 24 }, (_, i) => `S01E${String(i + 1).padStart(2, "0")}`);
    const pad = (n: number) => String(n).padStart(2, "0");

    // 1. Live landing of 《虚构推理》: DBD-Raws S1 [01..12] + UHA-WINGS&VCB-Studio Season 2 [01..12] (with Ma10p)
    const s1Files = Array.from({ length: 12 }, (_, i) =>
      vf(`s1_${i + 1}`, `[DBD-Raws][Kyokou Suiri S1][${pad(i + 1)}][1080P][BDRip][HEVC-10bit][FLAC].mkv`, 500_000_000),
    );
    const s2Files = Array.from({ length: 12 }, (_, i) =>
      vf(
        `s2_${i + 1}`,
        `[UHA-WINGS&VCB-Studio] Kyokou Suiri Season 2 [${pad(i + 1)}][Ma10p_1080p][x265_flac].mkv`,
        620_000_000,
      ),
    );
    const kyokouLive = assignSeasonDirectoryFiles({
      seasonNumber: 1,
      targetCodes: codes24,
      knownSeasonCodes: new Set(codes24),
      allowFallback: true,
      videoFiles: [...s1Files, ...s2Files.slice().reverse()],
    });
    expect(kyokouLive.size).toBe(24);
    expect(kyokouLive.get("S01E01")?.map((f) => f.id)).toEqual(["s1_1"]);
    expect(kyokouLive.get("S01E12")?.map((f) => f.id)).toEqual(["s1_12"]);
    expect(kyokouLive.get("S01E13")?.map((f) => f.id)).toEqual(["s2_1"]);
    expect(kyokouLive.get("S01E24")?.map((f) => f.id)).toEqual(["s2_12"]);

    // 2. Backfill pass: S01E01..E12 already present via existingFileIds, only S01E13..E24 missing
    const kyokouBackfill = assignSeasonDirectoryFiles({
      seasonNumber: 1,
      targetCodes: codes24.slice(12),
      knownSeasonCodes: new Set(codes24),
      existingFileIds: new Set(s1Files.map((f) => f.id)),
      allowFallback: true,
      videoFiles: [...s1Files, ...s2Files],
    });
    expect(kyokouBackfill.size).toBe(12);
    expect(kyokouBackfill.get("S01E13")?.map((f) => f.id)).toEqual(["s2_1"]);
    expect(kyokouBackfill.get("S01E24")?.map((f) => f.id)).toEqual(["s2_12"]);

    // 3. `[Show S2][01..03]`, `Part 1 + Part 2 [01..03]`, `Cour 2 - 01..03`, and explicit `S02E01..03`
    const codes6 = ["S01E01", "S01E02", "S01E03", "S01E04", "S01E05", "S01E06"];
    const s2Bracket = assignSeasonDirectoryFiles({
      seasonNumber: 1,
      targetCodes: codes6,
      allowFallback: true,
      videoFiles: [
        ...[1, 2, 3].map((n) => vf(`a${n}`, `[DBD-Raws][Anime S1][0${n}][1080P].mkv`)),
        ...[1, 2, 3].map((n) => vf(`b${n}`, `[DBD-Raws][Anime S2][0${n}][1080P].mkv`)),
      ],
    });
    expect(s2Bracket.get("S01E01")?.map((f) => f.id)).toEqual(["a1"]);
    expect(s2Bracket.get("S01E04")?.map((f) => f.id)).toEqual(["b1"]);
    expect(s2Bracket.get("S01E06")?.map((f) => f.id)).toEqual(["b3"]);

    const partSplit = assignSeasonDirectoryFiles({
      seasonNumber: 1,
      targetCodes: codes6,
      allowFallback: true,
      videoFiles: [
        ...[1, 2, 3].map((n) => vf(`p1_${n}`, `[Sub] Spy x Family Part 1 [0${n}][1080p].mkv`)),
        ...[1, 2, 3].map((n) => vf(`p2_${n}`, `[Sub] Spy x Family Part 2 [0${n}][1080p].mkv`)),
      ],
    });
    expect(partSplit.get("S01E02")?.map((f) => f.id)).toEqual(["p1_2"]);
    expect(partSplit.get("S01E04")?.map((f) => f.id)).toEqual(["p2_1"]);
    expect(partSplit.get("S01E06")?.map((f) => f.id)).toEqual(["p2_3"]);

    const courAndExplicit = assignSeasonDirectoryFiles({
      seasonNumber: 1,
      targetCodes: codes6,
      allowFallback: true,
      videoFiles: [
        ...[1, 2, 3].map((n) => vf(`c1_${n}`, `Show.S01E0${n}.1080p.mkv`)),
        ...[1, 2, 3].map((n) => vf(`c2_${n}`, `[Sub] Show Cour 2 - 0${n} (1080p).mkv`)),
      ],
    });
    expect(courAndExplicit.get("S01E04")?.map((f) => f.id)).toEqual(["c2_1"]);
    expect(courAndExplicit.get("S01E06")?.map((f) => f.id)).toEqual(["c2_3"]);

    const s02Explicit = assignSeasonDirectoryFiles({
      seasonNumber: 1,
      targetCodes: codes6,
      allowFallback: true,
      videoFiles: [
        ...[1, 2, 3].map((n) => vf(`e1_${n}`, `Show.S01E0${n}.1080p.mkv`)),
        ...[1, 2, 3].map((n) => vf(`e2_${n}`, `Show.S02E0${n}.1080p.mkv`)),
      ],
    });
    expect(s02Explicit.get("S01E04")?.map((f) => f.id)).toEqual(["e2_1"]);
    expect(s02Explicit.get("S01E06")?.map((f) => f.id)).toEqual(["e2_3"]);
  });

  it("refuses sub-season offset mapping when range starts at E01, has gaps, mismatches count, mixes markers, or precedes seasonNumber", () => {
    // Starts at E01 with no prior bound episodes -> never offset-bind S02 into S01E01..E02
    const atStart = assignSeasonDirectoryFiles({
      seasonNumber: 1,
      targetCodes: ["S01E01", "S01E02"],
      allowFallback: true,
      videoFiles: [vf("x1", "Show.S02E01.mkv"), vf("x2", "Show.S02E02.mkv")],
    });
    expect(atStart.size).toBe(0);

    // Non-contiguous local episode numbers (1, 3 instead of 1, 2) -> rejected
    const gapped = assignSeasonDirectoryFiles({
      seasonNumber: 1,
      targetCodes: ["S01E01", "S01E02", "S01E03"],
      allowFallback: true,
      videoFiles: [
        vf("s1", "Show.S01E01.mkv"),
        vf("s2_1", "[Sub] Show Season 2 [01][1080p].mkv"),
        vf("s2_3", "[Sub] Show Season 2 [03][1080p].mkv"),
      ],
    });
    expect([...gapped.keys()]).toEqual(["S01E01"]);

    // Earlier season (Season 1) misfiled inside Season 2 -> never offset-bind backward
    const earlierSeason = assignSeasonDirectoryFiles({
      seasonNumber: 2,
      targetCodes: ["S02E01", "S02E02", "S02E03"],
      allowFallback: true,
      videoFiles: [
        vf("s2_1", "Show.S02E01.mkv"),
        vf("s1_1", "[Sub] Show Season 1 [01][1080p].mkv"),
        vf("s1_2", "[Sub] Show Season 1 [02][1080p].mkv"),
      ],
    });
    expect([...earlierSeason.keys()]).toEqual(["S02E01"]);

    // Stray unrelated unmapped non-extra video present alongside sub-season pack -> rejected
    const withStray = assignSeasonDirectoryFiles({
      seasonNumber: 1,
      targetCodes: ["S01E01", "S01E02", "S01E03"],
      allowFallback: true,
      videoFiles: [
        vf("s1", "Show.S01E01.mkv"),
        vf("s2_1", "[Sub] Show Season 2 [01][1080p].mkv"),
        vf("s2_2", "[Sub] Show Season 2 [02][1080p].mkv"),
        vf("stray", "unknown_video.mkv"),
      ],
    });
    expect([...withStray.keys()]).toEqual(["S01E01"]);

    // Mixed follow-up sub-season markers (Season 2 + Cour 2) -> rejected
    const mixedMarkers = assignSeasonDirectoryFiles({
      seasonNumber: 1,
      targetCodes: ["S01E01", "S01E02", "S01E03"],
      allowFallback: true,
      videoFiles: [
        vf("s1", "Show.S01E01.mkv"),
        vf("s2_1", "[Sub] Show Season 2 [01][1080p].mkv"),
        vf("c2_2", "[Sub] Show Cour 2 [02][1080p].mkv"),
      ],
    });
    expect([...mixedMarkers.keys()]).toEqual(["S01E01"]);

    // Documentary `Part 2` and Chinese variety `第05期` remain direct episode numbers in Season 1
    const doc = assignSeasonDirectoryFiles({
      seasonNumber: 1,
      targetCodes: ["S01E01", "S01E02", "S01E05"],
      allowFallback: true,
      videoFiles: [
        vf("d1", "28.Up.Part.1.1984.1080p.mkv"),
        vf("d2", "28.Up.Part.2.1984.1080p.mkv"),
        vf("v5", "综艺节目.第05期.1080p.mkv"),
      ],
    });
    expect(doc.get("S01E01")?.map((f) => f.id)).toEqual(["d1"]);
    expect(doc.get("S01E02")?.map((f) => f.id)).toEqual(["d2"]);
    expect(doc.get("S01E05")?.map((f) => f.id)).toEqual(["v5"]);
  });
});
