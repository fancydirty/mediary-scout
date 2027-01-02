import { describe, expect, it } from "vitest";
import { TaskSandbox } from "../src/acquisition-v2/sandbox.js";
import { FakeResourceProviderV2 } from "../src/acquisition-v2/fake-provider.js";
import { Storage115Simulator } from "../src/acquisition-v2/storage-115-simulator.js";
import { PikPakApiError } from "../src/pikpak-client.js";
import { DirectoryCleanupUnavailableError } from "../src/ports.js";

describe("PikPak destructive-route outage", () => {
  const unavailable = () => new DirectoryCleanupUnavailableError("PikPak HTTP 503");

  it("keeps verified root bindings and reports the remaining wrapper when trash is unavailable", async () => {
    const provider = new FakeResourceProviderV2({ results: { film: [{ id: "c", title: "Film" }] } });
    const storage = Object.assign(new Storage115Simulator({
      packs: { c: { files: [{ path: "Pack/Film.mp4", sizeBytes: 100 }, { path: "Pack/Film.en.srt", sizeBytes: 7 },
        { path: "Pack/cover.jpg", sizeBytes: 1 }] } },
    }), { moveResultNeedsReadback: true });
    const root = await storage.createDirectory({ name: "Film", parentId: "root" });
    const sandbox = new TaskSandbox({ provider, storage, stagingDirectoryId: root, targetMovieDirectoryId: root, need: ["MOVIE"] });
    const search = await sandbox.searchResources("film");
    await sandbox.transferCandidate({ snapshotId: search.snapshot!.id, candidateId: "c" });
    storage.removeDirectory = async () => { throw unavailable(); };
    const result = await sandbox.flattenMovie();
    expect(result).toMatchObject({ notice: expect.stringContaining("503") });
    expect(result.movie.map(f => f.path).sort()).toEqual(["Film.en.srt", "Film.mp4", "Pack/cover.jpg"]);
    expect(await sandbox.inspectStagingDirs()).toHaveLength(1);
    expect(sandbox.auditTrail()).toContainEqual(expect.objectContaining({ type: "movie_wrapper_cleanup_failed" }));
    const video = result.movie.find(f => f.isVideo)!;
    const sub = result.movie.find(f => f.isSubtitle)!;
    expect((await sandbox.markObtained({ episodes: [
      { code: "MOVIE", videoFileIds: [video.id], subtitleFileIds: [sub.id] },
    ] })).bound).toEqual(["MOVIE"]);
  });

  it("never declares a refused staging deletion done or downgrades other errors", async () => {
    const storage = new Storage115Simulator({ packs: {} });
    const staging = await storage.createDirectory({ name: "staging", parentId: "root" });
    const sandbox = new TaskSandbox({ provider: new FakeResourceProviderV2({ results: {} }), storage,
      stagingDirectoryId: staging, targetSeasonDirectoryIds: { 1: "season" }, need: ["S01E01"] });
    storage.removeDirectory = async () => { throw unavailable(); };
    await expect(sandbox.discardStaging()).resolves.toMatchObject({ removed: [], notice: expect.stringContaining("503") });
    expect(sandbox.stagingDiscarded()).toBe(false);
    for (const error of [new Error("WRITE_SCOPE_VIOLATION"), new PikPakApiError(403, "permission_denied", "", new Headers())]) {
      storage.removeDirectory = async () => { throw error; };
      await expect(sandbox.discardStaging()).rejects.toBe(error);
    }
  });
});

describe("TaskSandbox.discardStaging — harnessed wholesale staging wipe (TV/anime)", () => {
  it("wipes the whole staging dir after the agent distributed what it needs; the season dir survives", async () => {
    const provider = new FakeResourceProviderV2({
      results: { show: [{ id: "cand", title: "Show" }] },
    });
    const storage = new Storage115Simulator({
      packs: { cand: { files: [{ path: "Show - 01.mkv", sizeBytes: 9 }, { path: "Show - 02.mkv", sizeBytes: 9 }] } },
    });
    const staging = await storage.createDirectory({ name: "staging", parentId: "root" });
    const season = await storage.createDirectory({ name: "Season 1", parentId: "root" });
    const sandbox = new TaskSandbox({
      provider,
      storage,
      stagingDirectoryId: staging,
      targetSeasonDirectoryIds: { 1: season },
      need: ["S01E01"],
    });
    const search = await sandbox.searchResources("show");
    const transfer = await sandbox.transferCandidate({ snapshotId: search.snapshot!.id, candidateId: "cand" });
    const ep01 = transfer.staging.find((f) => f.path.includes("01"))!;
    await sandbox.moveToSeason({ moves: [{ season: 1, fileIds: [ep01.id] }] });

    // Show - 02 is left behind in staging; discardStaging wipes the WHOLE staging
    // wholesale (no classification, no isolation), keeping only what was moved.
    const result = await sandbox.discardStaging();

    expect(result.removed.length).toBeGreaterThan(0);
    await expect(sandbox.inspectStaging()).rejects.toThrow(/SIM_DIR_NOT_FOUND/);
    expect((await sandbox.inspectTargetDir({ season: 1 })).map((f) => f.path)).toEqual(["Show - 01.mkv"]);
  });

  it("refuses to discard when staging IS a target dir (movie: staging === movie dir)", async () => {
    const provider = new FakeResourceProviderV2({ results: {} });
    const storage = new Storage115Simulator({ packs: {} });
    const movieDir = await storage.createDirectory({ name: "Inception (2010)", parentId: "root" });
    const sandbox = new TaskSandbox({
      provider,
      storage,
      stagingDirectoryId: movieDir,
      targetMovieDirectoryId: movieDir,
      need: ["MOVIE"],
    });
    await expect(sandbox.discardStaging()).rejects.toThrow(/STAGING_IS_TARGET/);
  });
});

describe("TaskSandbox.flattenMovie — automatic video+subtitle extraction (movie)", () => {
  it("extracts ALL video and subtitle files to the movie dir root and removes the wrapper", async () => {
    const provider = new FakeResourceProviderV2({
      results: { x: [{ id: "film", title: "Inception" }] },
    });
    const storage = new Storage115Simulator({
      packs: {
        film: {
          files: [
            { path: "Inception.2010.1080p/Inception.mkv", sizeBytes: 100 },
            { path: "Inception.2010.1080p/Inception.zh.ass", sizeBytes: 3 },
            { path: "Inception.2010.1080p/cover.jpg", sizeBytes: 1 },
          ],
        },
      },
    });
    const movieDir = await storage.createDirectory({ name: "Inception (2010)", parentId: "root" });
    const sandbox = new TaskSandbox({
      provider,
      storage,
      stagingDirectoryId: movieDir,
      targetMovieDirectoryId: movieDir,
      need: ["MOVIE"],
    });
    const search = await sandbox.searchResources("x");
    await sandbox.transferCandidate({ snapshotId: search.snapshot!.id, candidateId: "film" });

    const result = await sandbox.flattenMovie();

    // video + subtitle extracted FLAT to the movie dir root (subtitle kept!);
    // cover.jpg (non-media) is discarded with the wrapper.
    expect(result.movie.map((f) => f.path).sort()).toEqual(["Inception.mkv", "Inception.zh.ass"]);
    expect(await sandbox.inspectStagingDirs()).toEqual([]); // wrapper removed
  });

  it("removes only the top-level wrapper when subdirectories are listed parents-first and a missing dir throws", async () => {
    const provider = new FakeResourceProviderV2({ results: { x: [{ id: "film", title: "Film" }] } });
    const storage = new Storage115Simulator({
      packs: {
        film: {
          files: [
            { path: "Release/film.mkv", sizeBytes: 100 },
            { path: "Release/Subs/film.srt", sizeBytes: 3 },
          ],
        },
      },
    });
    const movieDir = await storage.createDirectory({ name: "Film (2026)", parentId: "root" });
    const sandbox = new TaskSandbox({
      provider,
      storage,
      stagingDirectoryId: movieDir,
      targetMovieDirectoryId: movieDir,
      need: ["MOVIE"],
    });
    const search = await sandbox.searchResources("x");
    await sandbox.transferCandidate({ snapshotId: search.snapshot!.id, candidateId: "film" });

    const listed = await storage.listSubdirectories({ directoryId: movieDir });
    expect(listed.map((dir) => dir.path)).toEqual(["Release", "Release/Subs"]);
    const releaseId = listed.find((dir) => dir.path === "Release")!.id;
    const remove = storage.removeDirectory.bind(storage);
    const removed: string[] = [];
    storage.removeDirectory = async (input) => {
      if (!removed.includes(input.directoryId) && removed.length > 0) {
        // The parent removal already deleted this dir: 115's getDirectoryInfo
        // returns {"state":false} and the executor throws instead of no-op.
        throw new Error(`WRITE_SCOPE_VIOLATION: unable to verify remove directory target cid=${input.directoryId}`);
      }
      removed.push(input.directoryId);
      return remove(input);
    };

    const result = await sandbox.flattenMovie();

    expect(result.movie.map((file) => file.path).sort()).toEqual(["film.mkv", "film.srt"]);
    expect(removed).toEqual([releaseId]);
    expect(await sandbox.inspectStagingDirs()).toEqual([]);
  });

  it("verifies root-level readback when moveResultNeedsReadback is set and preserves wrappers on lagging or failed readback", async () => {
    const provider = new FakeResourceProviderV2({ results: { x: [{ id: "film", title: "Film" }] } });
    const sim = new Storage115Simulator({
      packs: {
        film: {
          files: [
            { path: "Wrapper/Film.mkv", sizeBytes: 100 },
            { path: "Wrapper/cover.jpg", sizeBytes: 1 },
          ],
        },
      },
    });
    const movieDir = await sim.createDirectory({ name: "Film (2026)", parentId: "root" });
    const realListTree = sim.listTree.bind(sim);
    const realMoveFiles = sim.moveFiles.bind(sim);
    const realRemoveDir = sim.removeDirectory.bind(sim);
    const removedDirs: string[] = [];
    let mode: "fail_readback" | "lagging_nested" | "normal" = "fail_readback";
    let inPostMoveReadback = false;

    const storage = Object.assign(sim, {
      moveResultNeedsReadback: true as const,
      moveFiles: async (req: { fileIds: string[]; targetDirectoryId: string }) => {
        if (mode === "normal") {
          return realMoveFiles(req);
        }
        inPostMoveReadback = true;
        // Acknowledge move without actually lifting the file yet (simulating lagging/partial move).
        return { moved: [...req.fileIds] };
      },
      listTree: async (input: { directoryId: string; maxDepth?: number }) => {
        if (inPostMoveReadback) {
          inPostMoveReadback = false;
          if (mode === "fail_readback") {
            throw new Error("transient readback timeout");
          }
        }
        return realListTree(input);
      },
      removeDirectory: async (input: { directoryId: string }) => {
        removedDirs.push(input.directoryId);
        return realRemoveDir(input);
      },
    });

    const sandbox = new TaskSandbox({
      provider,
      storage,
      stagingDirectoryId: movieDir,
      targetMovieDirectoryId: movieDir,
      need: ["MOVIE"],
    });
    const search = await sandbox.searchResources("x");
    await sandbox.transferCandidate({ snapshotId: search.snapshot!.id, candidateId: "film" });

    // 1. Readback throws -> 0 wrapper removals, wrapper and nested video preserved.
    await expect(sandbox.flattenMovie()).rejects.toThrow(/FLATTEN_NOT_DONE: post-move readback failed/);
    expect(removedDirs).toEqual([]);
    expect((await sim.listTree({ directoryId: movieDir })).map((f) => f.path)).toContain("Wrapper/Film.mkv");

    // 2. Move acknowledged, but readback still shows Wrapper/Film.mkv nested -> wrapper preserved.
    mode = "lagging_nested";
    await expect(sandbox.flattenMovie()).rejects.toThrow(/FLATTEN_NOT_DONE: 1 file\(s\) did not move out of their wrapper/);
    expect(removedDirs).toEqual([]);
    expect((await sim.listTree({ directoryId: movieDir })).map((f) => f.path)).toContain("Wrapper/Film.mkv");

    // 3. Subsequent retry moves to root and readback confirms root-level path -> wrapper removed cleanly.
    mode = "normal";
    const result = await sandbox.flattenMovie();
    expect(result.movie.map((f) => f.path)).toEqual(["Film.mkv"]);
    expect(removedDirs).toHaveLength(1);
    expect(await sandbox.inspectStagingDirs()).toEqual([]);
  });
});
