import { describe, expect, it } from "vitest";
import { TaskSandbox } from "../src/acquisition-v2/sandbox.js";
import {
  Storage115Simulator,
  type SimTreeFile,
  type StorageV2,
} from "../src/acquisition-v2/storage-115-simulator.js";
import { FakeResourceProviderV2 } from "../src/acquisition-v2/fake-provider.js";
import { MAX_VIRTUAL_EMBY_SUBTITLE_BYTES } from "../src/virtual-emby-subtitles.js";

describe("TaskSandbox — episode & subtitle file bindings (§2.1, §2.9)", () => {
  it("verifies TV, MOVIE, multi-part movie, and provider-ahead bindings and sorts finish().bindings numerically", async () => {
    const storage = new Storage115Simulator({
      packs: {
        tv_pack: {
          files: [
            { path: "[DBD-Raws][高达00][02][1080P].mkv", sizeBytes: 1_200_000_000 },
            { path: "[DBD-Raws][高达00][10][1080P].mkv", sizeBytes: 1_300_000_000 },
            { path: "[DBD-Raws][高达00][02][1080P].sc.ass", sizeBytes: 85_000 },
            { path: "Subs/[DBD-Raws][高达00][02][1080P].tc.ass", sizeBytes: 87_000 },
            { path: "[DBD-Raws][高达00][13][1080P].mkv", sizeBytes: 1_250_000_000 },
          ],
        },
        s2_pack: {
          files: [{ path: "[DBD-Raws][高达00 S2][01][1080P].mkv", sizeBytes: 1_400_000_000 }],
        },
      },
    });
    const staging = await storage.createDirectory({ name: "staging", parentId: "root" });
    const s1 = await storage.createDirectory({ name: "Season 01", parentId: "root" });
    const s2 = await storage.createDirectory({ name: "Season 02", parentId: "root" });

    await storage.transferCandidate({ candidateId: "tv_pack", intoDirectoryId: s1 });
    await storage.transferCandidate({ candidateId: "s2_pack", intoDirectoryId: s2 });

    const s1Tree = await storage.listTree({ directoryId: s1 });
    const s2Tree = await storage.listTree({ directoryId: s2 });
    const idBySubstr = (tree: SimTreeFile[], needle: string) =>
      tree.find((f) => f.path.includes(needle))!.id;

    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2(),
      storage,
      stagingDirectoryId: staging,
      targetSeasonDirectoryIds: { 1: s1, 2: s2 },
      need: ["S01E02", "S01E10", "S02E01"],
    });

    // Submit out-of-order + provider-ahead S01E13 in one call
    const res = await sandbox.markObtained({
      episodes: [
        { code: "S02E01", videoFileIds: [idBySubstr(s2Tree, "[01]")] },
        { code: "S01E10", videoFileIds: [idBySubstr(s1Tree, "[10]")] },
        {
          code: "S01E02",
          videoFileIds: [idBySubstr(s1Tree, "[02][1080P].mkv")],
          subtitleFileIds: [
            idBySubstr(s1Tree, ".sc.ass"),
            idBySubstr(s1Tree, ".tc.ass"),
          ],
        },
        { code: "S01E13", videoFileIds: [idBySubstr(s1Tree, "[13]")] },
      ],
    });

    expect(res.bound).toEqual(["S02E01", "S01E10", "S01E02", "S01E13"]);
    expect(res.unbound).toEqual([]);
    expect(res.droppedSubtitleIds).toBeUndefined();
    expect(res.notice).toBeUndefined();

    const finished = await sandbox.finish();
    expect(finished.coverageMet).toBe(true);
    // Numerical sort: S01E02 -> S01E10 -> S01E13 -> S02E01 (not lexicographical S01E10 < S01E02!)
    expect(finished.bindings.map((b) => b.code)).toEqual(["S01E02", "S01E10", "S01E13", "S02E01"]);
    expect(finished.bindings[0]).toMatchObject({
      code: "S01E02",
      season: 1,
      multiEpisodeFile: false,
      files: [
        expect.objectContaining({ role: "video", sizeBytes: 1_200_000_000 }),
        expect.objectContaining({ role: "subtitle", sizeBytes: 85_000 }),
        expect.objectContaining({ role: "subtitle", sizeBytes: 87_000 }),
      ],
    });

    // Multi-part MOVIE (CD1 + CD2)
    const movieStorage = new Storage115Simulator({
      packs: {
        film_cd: {
          files: [
            { path: "Seven.Samurai.CD1.mkv", sizeBytes: 8_000_000_000 },
            { path: "Seven.Samurai.CD2.mkv", sizeBytes: 7_500_000_000 },
            { path: "Seven.Samurai.chs.srt", sizeBytes: 90_000 },
          ],
        },
      },
    });
    const movieDir = await movieStorage.createDirectory({ name: "Seven Samurai", parentId: "root" });
    await movieStorage.transferCandidate({ candidateId: "film_cd", intoDirectoryId: movieDir });
    const movieTree = await movieStorage.listTree({ directoryId: movieDir });
    const movieSandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2(),
      storage: movieStorage,
      stagingDirectoryId: movieDir,
      targetMovieDirectoryId: movieDir,
      need: ["MOVIE"],
    });
    await movieSandbox.markObtained({
      episodes: [
        {
          code: "MOVIE",
          videoFileIds: [
            idBySubstr(movieTree, "CD1"),
            idBySubstr(movieTree, "CD2"),
          ],
          subtitleFileIds: [idBySubstr(movieTree, ".chs.srt")],
        },
      ],
    });
    const movieFinished = await movieSandbox.finish();
    expect(movieFinished.coverageMet).toBe(true);
    expect(movieFinished.bindings).toHaveLength(1);
    expect(movieFinished.bindings[0]?.season).toBeNull();
    expect(movieFinished.bindings[0]?.files.filter((f) => f.role === "video")).toHaveLength(2);
    expect(movieFinished.bindings[0]?.files.filter((f) => f.role === "subtitle")).toHaveLength(1);
  });

  it("enforces all hard video rules atomically without mutating obtained or bindings on failure", async () => {
    const storage = new Storage115Simulator({
      packs: {
        seed: {
          files: [
            { path: "ep01.mkv", sizeBytes: 500_000_000 },
            { path: "ep02_empty.mkv", sizeBytes: 0 },
            { path: "notes.nfo", sizeBytes: 1_200 },
            { path: "ep01_02_merged.mkv", sizeBytes: 900_000_000 },
          ],
        },
        staging_only: {
          files: [{ path: "still_in_staging.mkv", sizeBytes: 600_000_000 }],
        },
      },
    });
    const staging = await storage.createDirectory({ name: "staging", parentId: "root" });
    const s1 = await storage.createDirectory({ name: "Season 01", parentId: "root" });
    await storage.transferCandidate({ candidateId: "seed", intoDirectoryId: s1 });
    await storage.transferCandidate({ candidateId: "staging_only", intoDirectoryId: staging });

    const s1Tree = await storage.listTree({ directoryId: s1 });
    const stTree = await storage.listTree({ directoryId: staging });
    const vid1 = s1Tree.find((f) => f.path === "ep01.mkv")!.id;
    const emptyVid = s1Tree.find((f) => f.path === "ep02_empty.mkv")!.id;
    const nfoFile = s1Tree.find((f) => f.path === "notes.nfo")!.id;
    const mergedVid = s1Tree.find((f) => f.path === "ep01_02_merged.mkv")!.id;
    const stagingVid = stTree[0]!.id;

    // Wrap storage so moveFiles reports `stagingVid` as unmoved on demand
    let failMove = false;
    const wrappedStorage: StorageV2 = {
      createDirectory: (p) => storage.createDirectory(p),
      transferCandidate: (p) => storage.transferCandidate(p),
      candidateLinkKind: (id) => storage.candidateLinkKind(id),
      listTree: (p) => storage.listTree(p),
      listSubdirectories: (p) => storage.listSubdirectories(p),
      renameFile: (p) => storage.renameFile(p),
      removeDirectory: (p) => storage.removeDirectory(p),
      deleteFiles: (p) => storage.deleteFiles(p),
      moveFiles: async (p) => {
        if (failMove) {
          return { moved: [] };
        }
        return storage.moveFiles(p);
      },
    };

    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2(),
      storage: wrappedStorage,
      stagingDirectoryId: staging,
      targetSeasonDirectoryIds: { 1: s1 },
      need: ["S01E01", "S01E02", "S01E03"],
    });

    // 1. SANDBOX_MARK_EMPTY
    await expect(sandbox.markObtained({})).rejects.toThrow(/SANDBOX_MARK_EMPTY/);
    await expect(sandbox.markObtained({ codes: [], episodes: [] })).rejects.toThrow(/SANDBOX_MARK_EMPTY/);

    // 1b. SANDBOX_EPISODE_OUT_OF_SCOPE on malformed / MOVIE token in TV run
    await expect(
      sandbox.markObtained({
        codes: ["S01E01"],
        episodes: [{ code: "garbage", videoFileIds: [vid1] }],
      }),
    ).rejects.toThrow(/SANDBOX_EPISODE_OUT_OF_SCOPE/);

    // 2. SANDBOX_BINDING_DUPLICATE_CODE (atomic: nothing recorded)
    await expect(
      sandbox.markObtained({
        episodes: [
          { code: "S01E01", videoFileIds: [vid1] },
          { code: "S01E01", videoFileIds: [vid1] },
        ],
      }),
    ).rejects.toThrow(/SANDBOX_BINDING_DUPLICATE_CODE/);

    // 3. SANDBOX_NO_SEASON_DIR (Season 2 is not configured)
    await expect(
      sandbox.markObtained({
        codes: ["S01E01"],
        episodes: [{ code: "S02E01", videoFileIds: [vid1] }],
      }),
    ).rejects.toThrow(/SANDBOX_NO_SEASON_DIR/);
    expect((await sandbox.finish()).obtained).toEqual([]);

    // 4. SANDBOX_BINDING_FILE_NOT_IN_TARGET (normal + unmoved staging explicit hint)
    await expect(
      sandbox.markObtained({
        codes: ["S01E01"],
        episodes: [{ code: "S01E02", videoFileIds: [stagingVid] }],
      }),
    ).rejects.toThrow(/SANDBOX_BINDING_FILE_NOT_IN_TARGET.*still in staging\? moveToSeason first/);

    failMove = true;
    await expect(sandbox.moveToSeason({ moves: [{ season: 1, fileIds: [stagingVid] }] })).rejects.toThrow(
      /MOVE_NOT_DONE/,
    );
    failMove = false;
    await expect(
      sandbox.markObtained({
        episodes: [{ code: "S01E02", videoFileIds: [stagingVid] }],
      }),
    ).rejects.toThrow(/SANDBOX_BINDING_FILE_NOT_IN_TARGET.*still in staging; moveToSeason first/);

    // 5. SANDBOX_BINDING_NOT_VIDEO
    await expect(
      sandbox.markObtained({
        codes: ["S01E01"],
        episodes: [{ code: "S01E02", videoFileIds: [nfoFile] }],
      }),
    ).rejects.toThrow(/SANDBOX_BINDING_NOT_VIDEO/);

    // 6. SANDBOX_BINDING_EMPTY_FILE
    await expect(
      sandbox.markObtained({
        codes: ["S01E01"],
        episodes: [{ code: "S01E02", videoFileIds: [emptyVid] }],
      }),
    ).rejects.toThrow(/SANDBOX_BINDING_EMPTY_FILE/);

    // Atomicity check: none of the failed calls above recorded S01E01!
    expect((await sandbox.finish()).obtained).toEqual([]);

    // 7. SANDBOX_BINDING_FILE_REUSED: one-sided multiEpisodeFile is rejected; both-sided allowed!
    await expect(
      sandbox.markObtained({
        episodes: [
          { code: "S01E01", videoFileIds: [mergedVid], multiEpisodeFile: true },
          { code: "S01E02", videoFileIds: [mergedVid] },
        ],
      }),
    ).rejects.toThrow(/SANDBOX_BINDING_FILE_REUSED/);
    expect((await sandbox.finish()).obtained).toEqual([]);

    const mergedOk = await sandbox.markObtained({
      episodes: [
        { code: "S01E01", videoFileIds: [mergedVid], multiEpisodeFile: true },
        { code: "S01E02", videoFileIds: [mergedVid], multiEpisodeFile: true },
      ],
    });
    expect(mergedOk.bound).toEqual(["S01E01", "S01E02"]);

    // 8. Re-marking S01E01 + S01E02 replaces old bindings and releases `mergedVid` so S01E03 can claim it!
    await sandbox.markObtained({
      episodes: [{ code: "S01E01", videoFileIds: [vid1] }],
    });
    // Still claimed by S01E02 without multiEpisodeFile on S01E03 -> rejected
    await expect(
      sandbox.markObtained({
        episodes: [{ code: "S01E03", videoFileIds: [mergedVid] }],
      }),
    ).rejects.toThrow(/SANDBOX_BINDING_FILE_REUSED/);
  });

  it("soft-drops invalid, bitmap (.sup), oversized (>20 MiB), cross-drive, and already-claimed subtitles without rejecting video binding", async () => {
    const storage = new Storage115Simulator({
      packs: {
        pack: {
          files: [
            { path: "ep01.mkv", sizeBytes: 1_000_000_000 },
            { path: "ep02.mkv", sizeBytes: 1_000_000_000 },
            { path: "ep01.sc.ass", sizeBytes: 50_000 },
            { path: "ep01.pgs.sup", sizeBytes: 2_000_000 },
            { path: "ep01.huge.ass", sizeBytes: MAX_VIRTUAL_EMBY_SUBTITLE_BYTES + 10 },
            { path: "cover.jpg", sizeBytes: 40_000 },
            { path: "cross_drive.srt", sizeBytes: 30_000 },
          ],
        },
      },
    });
    const staging = await storage.createDirectory({ name: "staging", parentId: "root" });
    const s1 = await storage.createDirectory({ name: "Season 01", parentId: "root" });
    await storage.transferCandidate({ candidateId: "pack", intoDirectoryId: s1 });
    const tree = await storage.listTree({ directoryId: s1 });
    const idOf = (name: string) => tree.find((f) => f.path === name)!.id;

    const crossSubId = idOf("cross_drive.srt");
    const multiDriveAwareStorage: StorageV2 = {
      createDirectory: (p) => storage.createDirectory(p),
      transferCandidate: (p) => storage.transferCandidate(p),
      candidateLinkKind: (id) => storage.candidateLinkKind(id),
      listTree: (p) => storage.listTree(p),
      listSubdirectories: (p) => storage.listSubdirectories(p),
      renameFile: (p) => storage.renameFile(p),
      removeDirectory: (p) => storage.removeDirectory(p),
      moveFiles: (p) => storage.moveFiles(p),
      deleteFiles: (p) => storage.deleteFiles(p),
      driveOfFile: (id) => (id === crossSubId ? "cs_quark" : "cs_115"),
    };

    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2(),
      storage: multiDriveAwareStorage,
      stagingDirectoryId: staging,
      targetSeasonDirectoryIds: { 1: s1 },
      need: ["S01E01", "S01E02"],
    });

    const res = await sandbox.markObtained({
      episodes: [
        {
          code: "S01E01",
          videoFileIds: [idOf("ep01.mkv")],
          subtitleFileIds: [
            idOf("ep01.sc.ass"),
            "missing_sub_id",
            idOf("cover.jpg"),
            idOf("ep01.pgs.sup"),
            idOf("ep01.huge.ass"),
            crossSubId,
          ],
        },
        {
          code: "S01E02",
          videoFileIds: [idOf("ep02.mkv")],
          subtitleFileIds: [idOf("ep01.sc.ass")],
        },
      ],
    });

    expect(res.bound).toEqual(["S01E01", "S01E02"]);
    expect(res.droppedSubtitleIds).toEqual([
      { fileId: "missing_sub_id", code: "S01E01", reason: "not_in_target" },
      { fileId: idOf("cover.jpg"), code: "S01E01", reason: "not_subtitle" },
      { fileId: idOf("ep01.pgs.sup"), code: "S01E01", reason: "bitmap_subtitle" },
      { fileId: idOf("ep01.huge.ass"), code: "S01E01", reason: "too_large" },
      { fileId: crossSubId, code: "S01E01", reason: "cross_drive" },
      { fileId: idOf("ep01.sc.ass"), code: "S01E02", reason: "already_claimed" },
    ]);

    const finished = await sandbox.finish();
    expect(finished.bindings.find((b) => b.code === "S01E01")?.files).toEqual([
      expect.objectContaining({ fileId: idOf("ep01.mkv"), role: "video" }),
      expect.objectContaining({ fileId: idOf("ep01.sc.ass"), role: "subtitle" }),
    ]);
    expect(finished.bindings.find((b) => b.code === "S01E02")?.files).toEqual([
      expect.objectContaining({ fileId: idOf("ep02.mkv"), role: "video" }),
    ]);
  });

  it("verifies target video presence on bare codes with a soft TV notice, and revokes bound/unbound obtained marks when deleteFiles removes their backing videos", async () => {
    const storage = new Storage115Simulator({
      packs: {
        pack: {
          files: [
            { path: "ep01.mkv", sizeBytes: 500_000_000 },
            { path: "ep02.mkv", sizeBytes: 510_000_000 },
          ],
        },
      },
    });
    const staging = await storage.createDirectory({ name: "staging", parentId: "root" });
    const s1 = await storage.createDirectory({ name: "Season 01", parentId: "root" });
    await storage.transferCandidate({ candidateId: "pack", intoDirectoryId: s1 });
    const tree = await storage.listTree({ directoryId: s1 });
    const vid1 = tree.find((f) => f.path === "ep01.mkv")!.id;
    const vid2 = tree.find((f) => f.path === "ep02.mkv")!.id;

    let listCalls = 0;
    const countingStorage: StorageV2 = {
      createDirectory: (p) => storage.createDirectory(p),
      transferCandidate: (p) => storage.transferCandidate(p),
      candidateLinkKind: (id) => storage.candidateLinkKind(id),
      listTree: (p) => {
        listCalls += 1;
        return storage.listTree(p);
      },
      listSubdirectories: (p) => storage.listSubdirectories(p),
      renameFile: (p) => storage.renameFile(p),
      removeDirectory: (p) => storage.removeDirectory(p),
      moveFiles: (p) => storage.moveFiles(p),
      deleteFiles: (p) => storage.deleteFiles(p),
    };

    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2(),
      storage: countingStorage,
      stagingDirectoryId: staging,
      targetSeasonDirectoryIds: { 1: s1 },
      need: ["S01E01", "S01E02"],
    });

    // Bare `codes` -> 1 storage read to verify at least 1 video exists in target + soft Chinese notice
    const bareRes = await sandbox.markObtained({ codes: ["S01E02"] });
    expect(listCalls).toBe(1);
    expect(bareRes.unbound).toEqual(["S01E02"]);
    expect(bareRes.notice).toContain("episodes");

    // Bind S01E01 then delete vid1 -> S01E01 binding pruned & obtained revoked, while S01E02 stays (vid2 remains)
    await sandbox.markObtained({ episodes: [{ code: "S01E01", videoFileIds: [vid1] }] });
    expect(listCalls).toBe(2);
    await sandbox.deleteFiles({ directory: "season", season: 1, fileIds: [vid1] });

    const finished = await sandbox.finish();
    expect(finished.obtained).toEqual(["S01E02"]);
    expect(finished.bindings).toEqual([]);
    const prunedEvent = sandbox.auditTrail().find((e) => e.type === "episode_binding_pruned");
    expect(prunedEvent).toBeDefined();
    expect(prunedEvent?.message).toContain("revoked obtained mark for S01E01");

    // Deleting vid2 leaves 0 usable videos in Season 01 -> unbound S01E02 is revoked too
    await sandbox.deleteFiles({ directory: "season", season: 1, fileIds: [vid2] });
    expect((await sandbox.finish()).obtained).toEqual([]);
  });

  it("rejects empty videoFileIds (SANDBOX_BINDING_VIDEO_REQUIRED) and 0-video target directories (SANDBOX_MARK_NO_VIDEO_IN_TARGET)", async () => {
    const storage = new Storage115Simulator({
      packs: {
        archive_only: {
          files: [
            { path: "movie.rar", sizeBytes: 4_000_000_000 },
            { path: "empty.mkv", sizeBytes: 0 },
          ],
        },
      },
    });
    const movieDir = await storage.createDirectory({ name: "Movie (2026)", parentId: "root" });
    await storage.transferCandidate({ candidateId: "archive_only", intoDirectoryId: movieDir });

    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2(),
      storage,
      stagingDirectoryId: movieDir,
      targetMovieDirectoryId: movieDir,
      need: ["MOVIE"],
    });

    await expect(
      sandbox.markObtained({ episodes: [{ code: "MOVIE", videoFileIds: [] }] }),
    ).rejects.toThrow(/SANDBOX_BINDING_VIDEO_REQUIRED/);

    await expect(
      sandbox.markObtained({ episodes: [{ code: "MOVIE", videoFileIds: ["   "] }] }),
    ).rejects.toThrow(/SANDBOX_BINDING_VIDEO_REQUIRED/);

    await expect(sandbox.markObtained({ codes: ["MOVIE"] })).rejects.toThrow(
      /SANDBOX_MARK_NO_VIDEO_IN_TARGET/,
    );
    expect((await sandbox.finish()).obtained).toEqual([]);
  });

  it("revokes unbound bare-code obtained marks when deleteFiles removes the last usable video in that target directory", async () => {
    // 1. Multi-season TV: deleting Season 1's last video revokes S01E01 while preserving Season 2's S02E01
    const tvStorage = new Storage115Simulator({
      packs: {
        s1_pack: { files: [{ path: "s1e01.mkv", sizeBytes: 500_000_000 }, { path: "s1e01.srt", sizeBytes: 20_000 }] },
        s2_pack: { files: [{ path: "s2e01.mkv", sizeBytes: 600_000_000 }] },
      },
    });
    const staging = await tvStorage.createDirectory({ name: "staging", parentId: "root" });
    const s1 = await tvStorage.createDirectory({ name: "Season 01", parentId: "root" });
    const s2 = await tvStorage.createDirectory({ name: "Season 02", parentId: "root" });
    await tvStorage.transferCandidate({ candidateId: "s1_pack", intoDirectoryId: s1 });
    await tvStorage.transferCandidate({ candidateId: "s2_pack", intoDirectoryId: s2 });
    const s1VideoId = (await tvStorage.listTree({ directoryId: s1 })).find((f) => f.isVideo)!.id;

    const tvSandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2(),
      storage: tvStorage,
      stagingDirectoryId: staging,
      targetSeasonDirectoryIds: { 1: s1, 2: s2 },
      need: ["S01E01", "S02E01"],
    });
    await tvSandbox.markObtained({ codes: ["S01E01", "S02E01"] });
    expect((await tvSandbox.finish()).obtained).toEqual(["S01E01", "S02E01"]);

    await tvSandbox.deleteFiles({ directory: "season", season: 1, fileIds: [s1VideoId] });
    const tvAfter = await tvSandbox.finish();
    expect(tvAfter.obtained).toEqual(["S02E01"]);
    expect(tvAfter.coverageMet).toBe(false);

    // 2. Movie: deleting the last usable video from movieDir revokes bare MOVIE mark
    const movStorage = new Storage115Simulator({
      packs: {
        film: { files: [{ path: "feature.mkv", sizeBytes: 2_000_000_000 }, { path: "zero.mkv", sizeBytes: 0 }] },
      },
    });
    const movieDir = await movStorage.createDirectory({ name: "Film (2026)", parentId: "root" });
    await movStorage.transferCandidate({ candidateId: "film", intoDirectoryId: movieDir });
    const featureId = (await movStorage.listTree({ directoryId: movieDir })).find((f) => f.sizeBytes > 0)!.id;

    const movSandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2(),
      storage: movStorage,
      stagingDirectoryId: movieDir,
      targetMovieDirectoryId: movieDir,
      need: ["MOVIE"],
    });
    await movSandbox.markObtained({ codes: ["MOVIE"] });
    expect((await movSandbox.finish()).coverageMet).toBe(true);

    await movSandbox.deleteFiles({ directory: "staging", fileIds: [featureId] });
    const movAfter = await movSandbox.finish();
    expect(movAfter.obtained).toEqual([]);
    expect(movAfter.coverageMet).toBe(false);
  });

  it("enforces SANDBOX_BINDING_OLD_FILE on replace runs and filters finish().bindings by countsAsObtained", async () => {
    const storage = new Storage115Simulator({
      packs: {
        old_pack: { files: [{ path: "old_e01.mkv", sizeBytes: 600_000_000 }] },
        new_pack: {
          files: [
            { path: "new_e01.mkv", sizeBytes: 900_000_000 },
            { path: "new_e02.mkv", sizeBytes: 950_000_000 },
          ],
        },
      },
    });
    const staging = await storage.createDirectory({ name: "staging", parentId: "root" });
    const s1 = await storage.createDirectory({ name: "Season 01", parentId: "root" });
    await storage.transferCandidate({ candidateId: "old_pack", intoDirectoryId: s1 });
    const oldFileId = (await storage.listTree({ directoryId: s1 }))[0]!.id;

    const sandbox = new TaskSandbox({
      provider: new FakeResourceProviderV2({
        results: { Show: [{ id: "new_pack", title: "Show 1080p" }] },
      }),
      storage,
      stagingDirectoryId: staging,
      targetSeasonDirectoryIds: { 1: s1 },
      need: [],
      replace: {
        requestedEpisodes: ["S01E01", "S01E02"],
        hasMessages: true,
        untaggedMessages: 0,
        onReject: async () => undefined,
        onReport: async () => undefined,
      },
    });
    await sandbox.captureProtectedFiles();
    await sandbox.rejectCurrentSource({
      rejections: [
        { episode: "S01E01", fileIds: [oldFileId] },
        { episode: "S01E02", fileIds: [] },
      ],
      reason: "画质差",
    });

    await sandbox.primeRawSnapshot("Show");
    await sandbox.transferCandidate({ snapshotId: "raw", candidateId: "new_pack" });
    const stFiles = await storage.listTree({ directoryId: staging });
    await sandbox.moveToSeason({
      moves: [{ season: 1, fileIds: stFiles.map((f) => f.id) }],
    });
    const s1Now = await storage.listTree({ directoryId: s1 });
    const newE01 = s1Now.find((f) => f.path.includes("new_e01"))!.id;
    const newE02 = s1Now.find((f) => f.path.includes("new_e02"))!.id;

    // Binding the protected old file on requested S01E01 must throw SANDBOX_BINDING_OLD_FILE
    await expect(
      sandbox.markObtained({
        episodes: [{ code: "S01E01", videoFileIds: [oldFileId] }],
      }),
    ).rejects.toThrow(/SANDBOX_BINDING_OLD_FILE/);

    await sandbox.markObtained({
      episodes: [
        { code: "S01E01", videoFileIds: [newE01] },
        { code: "S01E02", videoFileIds: [newE02] },
      ],
    });

    // Report S01E01 as replaced, but S01E02 as not_found -> finish().bindings must ONLY include S01E01!
    await sandbox.reportReplacement({
      results: [
        { episode: "S01E01", outcome: "replaced", candidateId: "new_pack", fileIds: [newE01], note: "已换新版" },
        { episode: "S01E02", outcome: "not_found", note: "无满意源" },
      ],
    });

    const finished = await sandbox.finish();
    expect(finished.obtained).toEqual(["S01E01"]);
    expect(finished.bindings.map((b) => b.code)).toEqual(["S01E01"]);
  });
});
