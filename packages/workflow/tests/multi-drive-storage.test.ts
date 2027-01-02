import { describe, expect, it, vi } from "vitest";
import { CandidateRegistry } from "../src/acquisition-v2/candidate-registry.js";
import { classifyTransferBlock } from "../src/acquisition-v2/transfer-block.js";
import { RealStorageV2 } from "../src/acquisition-v2/real-storage-adapter.js";
import { FakeStorageExecutor } from "../src/fakes.js";
import {
  FakeResourceProviderV2,
  MULTI_DRIVE_MOVIE_HANDLE,
  MULTI_DRIVE_STAGING_HANDLE,
  MultiDriveStorageV2,
  multiDriveSeasonHandle,
  Storage115Simulator,
  TaskSandbox,
  type AcquisitionDriveContext,
  type StorageExecutor,
} from "../src/index.js";

function makeDrive(options: {
  storageId: string;
  provider: string;
  label: string;
  sim: Storage115Simulator;
  space?: { totalBytes: number; usedBytes: number } | null;
  createdDirs?: string[];
  removedDirs?: string[];
}): AcquisitionDriveContext {
  const createdDirs = options.createdDirs ?? [];
  const removedDirs = options.removedDirs ?? [];
  const executor: StorageExecutor = {
    createDirectory: async (input) => {
      createdDirs.push(`${options.storageId}:${input.name}`);
      return options.sim.createDirectory(input);
    },
    listChildDirectories: async () => [],
    listVideoFiles: async () => [],
    listUnparsedVideoFiles: async () => [],
    renameFile: async (input) => options.sim.renameFile(input),
    transfer: async () => ({
      id: "t1",
      workflowRunId: "r1",
      candidateId: "c1",
      status: "succeeded",
      providerMessage: "",
      materializedFileIds: [],
    }),
    flattenDirectory: async () => ({ moved: [], removed: [] }),
    deleteFiles: async (input) => options.sim.deleteFiles(input),
    removeDirectory: async (directoryId) => {
      removedDirs.push(`${options.storageId}:${directoryId}`);
      await options.sim.removeDirectory({ directoryId });
      return { removed: true };
    },
    listTree: async () => [],
    listSubdirectories: async () => [],
    moveFiles: async (input) => options.sim.moveFiles(input),
  };
  return {
    storageId: options.storageId,
    provider: options.provider,
    label: options.label,
    storage: executor,
    parents: { tv: "root", anime: "root", movies: "root" },
    space: options.space ?? { totalBytes: 20 * 1024 ** 4, usedBytes: 1 * 1024 ** 4 },
  };
}

describe("MultiDriveStorageV2 — rereads after failover (#431)", () => {
  const message = "PAN115_RATE_LIMIT: circuit breaker open before listItems";
  const input = { candidateId: "share", intoDirectoryId: MULTI_DRIVE_STAGING_HANDLE };
  function setup(guangya = false) {
    const registry = new CandidateRegistry();
    const url = guangya ? "https://www.guangyapan.com/s/Share_4" : "https://115.com/s/abc";
    registry.record({
      id: "share", snapshotId: "s1", index: 0, title: "Show", type: guangya ? "guangya" : "115", source: "pansou", providerPayload: { url },
    });
    const makeStorage = () => new FakeStorageExecutor({
      transferOutcomes: { share: { status: "succeeded", providerMessage: "ok", files: [{
        id: "ep", providerFileId: "ep", storageDirectoryId: "root", name: "Show.S01E01.mkv", sizeBytes: 1000, episodeCode: "S01E01",
      }] } },
    });
    const primary = makeStorage();
    const backup = makeStorage();
    const coordinator = new MultiDriveStorageV2({
      drives: Object.entries({ primary, backup }).map(([storageId, storage]) => ({
        storageId, storage, provider: guangya ? "guangya" : "pan115", label: storageId, parents: { tv: "root", movies: "root", anime: "root" }, space: null,
      })),
      target: { kind: "tv", categoryKey: "tv", title: "Show", year: 2026, tmdbId: 1, seasons: [1], workflowRunId: "tv" },
      buildDriveAdapter: drive => new RealStorageV2({ executor: drive.storage, registry, workflowRunId: "tv" }),
      resolveCandidate: () => ({ url }),
    });
    return { primary, backup, coordinator };
  }

  it.each([["C09", "prepare"], ["C10", "execute"]])("%s allows a second drive after GuangYa %s fails even when primary reread remains revoked", async (_, phase) => {
    const { primary, coordinator } = setup(true);
    const expired = "GUANGYA_REFRESH_FAILED: invalid_grant";
    const fail = async () => { throw new Error(expired); };
    if (phase === "prepare") primary.createDirectory = fail;
    else primary.transfer = fail;
    primary.listTree = fail;
    primary.listSubdirectories = fail;
    await expect(coordinator.transferCandidate(input)).rejects.toThrow(expired);
    expect(coordinator.attempts()).toHaveLength(1);
    expect(classifyTransferBlock(coordinator.attempts())).toMatchObject({ driveBlocked: true, reason: expect.stringContaining("光鸭") });
    await expect(coordinator.transferCandidate({ ...input, storageId: "backup" })).resolves.toMatchObject({ materializedFileIds: ["backup::ep"] });
    expect(classifyTransferBlock(coordinator.attempts())).toBeNull();
    const staging = { directoryId: MULTI_DRIVE_STAGING_HANDLE };
    expect((await coordinator.listTree(staging)).map(f => f.id)).toEqual(["backup::ep"]);
    expect(await coordinator.listSubdirectories(staging)).toEqual([]);
  });

  it.each(["exception", "no_target_change"])("keeps a possible copy visible after %s and a later definite refusal", async outcome => {
    const { primary, coordinator } = setup();
    const copy = primary.transfer.bind(primary);
    primary.transfer = async request => {
      const attempt = await copy(request);
      if (outcome === "exception") throw new Error(message);
      return { ...attempt, status: "no_target_change", materializedFileIds: [] };
    };
    const first = coordinator.transferCandidate(input);
    if (outcome === "exception") await expect(first).rejects.toThrow(message);
    else await expect(first).resolves.toMatchObject({ noTargetChange: true });
    primary.transfer = async () => ({
      id: "refused", workflowRunId: "tv", candidateId: "share", status: "failed", providerMessage: message, materializedFileIds: [],
    });
    await coordinator.transferCandidate(input);
    await coordinator.transferCandidate({ ...input, storageId: "backup" });
    expect(coordinator.attempts().map(a => a.materializedFileIds)).toEqual([[], [], ["backup::ep"]]);
    const staging = { directoryId: MULTI_DRIVE_STAGING_HANDLE };
    expect((await coordinator.listTree(staging)).map(f => f.id)).toEqual(["primary::ep", "backup::ep"]);
    primary.listSubdirectories = async () => [{ id: "wrap", path: "wrapper" }];
    expect(await coordinator.listSubdirectories(staging)).toEqual([{ id: "primary::wrap", path: "wrapper" }]);
  });

  it.each(["prepare", "refused"])("isolates a cached season after a definite %s failure but cleans every staging", async failure => {
    const { primary, backup, coordinator } = setup();
    const show = await primary.createDirectory({ parentId: "root", name: "Show (2026) {tmdb-1}" });
    await primary.createDirectory({ parentId: show, name: "Season 01" });
    const season = { directoryId: multiDriveSeasonHandle(1) };
    const read = vi.spyOn(primary, "listTree");
    expect(await coordinator.listTree(season)).toEqual([]);
    expect(read).toHaveBeenCalledOnce();
    read.mockRejectedValue(new Error(message));
    if (failure === "prepare") {
      primary.createDirectory = async () => { throw new Error(message); };
      await expect(coordinator.transferCandidate(input)).rejects.toThrow(message);
    } else {
      primary.transfer = async () => ({
        id: "refused", workflowRunId: "tv", candidateId: "share", status: "failed", providerMessage: message, materializedFileIds: [],
      });
      await expect(coordinator.transferCandidate(input)).resolves.toMatchObject({ status: "failed" });
    }
    const landed = await coordinator.transferCandidate({ ...input, storageId: "backup" });
    // Discovery before the move must not reintroduce the blocked cached season.
    expect(await coordinator.listTree(season)).toEqual([]);
    await coordinator.moveFiles({ fileIds: landed.materializedFileIds, targetDirectoryId: season.directoryId });
    expect(await coordinator.listTree(season)).toMatchObject([{ id: "backup::ep" }]);
    expect(read).toHaveBeenCalledOnce();
    const removePrimary = vi.spyOn(primary, "removeDirectory");
    const removeBackup = vi.spyOn(backup, "removeDirectory");
    await coordinator.cleanupMaterializedStagings({
      unmovedFileIds: new Set(), onLeak: vi.fn(), onCleanupUnverified: vi.fn(), onKept: vi.fn(),
    });
    expect(removePrimary).toHaveBeenCalledTimes(failure === "prepare" ? 0 : 1);
    expect(removeBackup).toHaveBeenCalledOnce();
  });
});

describe("MultiDriveStorageV2 — lazy per-drive staging, brand/storageId routing, and hard space gate (C4)", () => {
  it("routes magnet candidates to PikPak with unlimited space, respecting an explicit drive", async () => {
    const sim = new Storage115Simulator({ packs: { magnet: { files: [{ path: "Show.S01E01.mkv", sizeBytes: 1000 }] } } });
    const createdDirs: string[] = [];
    const drives = [makeDrive({ storageId: "uc", provider: "uc", label: "UC", sim }),
      makeDrive({ storageId: "pp", provider: "pikpak", label: "PikPak", sim, createdDirs, space: { totalBytes: -1, usedBytes: 100 } }),
      makeDrive({ storageId: "115", provider: "pan115", label: "115", sim })];
    const coordinator = new MultiDriveStorageV2({ drives, buildDriveAdapter: () => sim,
      resolveCandidate: id => id === "direct" ? { type: "manual", url: "https://cdn.example.org/video.mp4" }
        : ({ url: id === "share" ? "https://mypikpak.com/s/example" : "magnet:?xt=urn:btih:" + "a".repeat(40) }),
      target: { kind: "tv", categoryKey: "tv", title: "Show", year: 2024, tmdbId: 1, seasons: [1], workflowRunId: "pp" } });
    expect(coordinator.resolveDriveForCandidate("direct").drive.storageId).toBe("pp");
    expect(() => coordinator.resolveDriveForCandidate("direct", "115")).toThrow(/CROSS_BRAND/);
    expect(coordinator.resolveDriveForCandidate("magnet").drive.storageId).toBe("pp");
    expect(coordinator.resolveDriveForCandidate("magnet", "115").drive.storageId).toBe("115");
    expect(() => coordinator.resolveDriveForCandidate("share", "uc")).toThrow(/CROSS_BRAND/);
    expect((await coordinator.transferCandidate({ candidateId: "magnet", intoDirectoryId: MULTI_DRIVE_STAGING_HANDLE })).status).toBe("succeeded");
    expect(createdDirs).toContain("pp:staging-pp");
  });

  it("lazily creates staging and season directories only on the drive that actually receives transfers", async () => {
    const sim115 = new Storage115Simulator({
      packs: { c115: { files: [{ path: "Show.S01E01.mkv", sizeBytes: 1000 }] } },
    });
    const sim123 = new Storage115Simulator({
      packs: { c123: { files: [{ path: "Show.S01E02.mkv", sizeBytes: 1000 }] } },
    });
    const simUc = new Storage115Simulator({ packs: {} });

    const created115: string[] = [];
    const created123: string[] = [];
    const createdUc: string[] = [];

    const drive115 = makeDrive({ storageId: "cs_115", provider: "pan115", label: "115 网盘", sim: sim115, createdDirs: created115 });
    const drive123 = makeDrive({ storageId: "cs_123", provider: "pan123", label: "123网盘", sim: sim123, createdDirs: created123 });
    const driveUc = makeDrive({ storageId: "cs_uc", provider: "uc", label: "UC网盘", sim: simUc, createdDirs: createdUc });

    const coordinator = new MultiDriveStorageV2({
      drives: [drive115, drive123, driveUc],
      target: {
        kind: "tv",
        categoryKey: "tv",
        title: "琅琊榜",
        year: 2015,
        tmdbId: 65756,
        seasons: [1],
        workflowRunId: "run_lazy",
      },
      buildDriveAdapter: (drive) => {
        if (drive.storageId === "cs_115") return sim115;
        if (drive.storageId === "cs_123") return sim123;
        return simUc;
      },
      resolveCandidate: (id) => {
        if (id === "c115") return { url: "https://115.com/s/sw3abcd1234" };
        if (id === "c123") return { url: "https://www.123pan.com/s/Ab-cD_12" };
        return undefined;
      },
    });

    // Before any transfer: ZERO directories created on any drive.
    expect(created115).toEqual([]);
    expect(created123).toEqual([]);
    expect(createdUc).toEqual([]);

    // Transfer 115 candidate → only 115 creates show + staging; Season 01 not created yet!
    const t1 = await coordinator.transferCandidate({
      candidateId: "c115",
      intoDirectoryId: MULTI_DRIVE_STAGING_HANDLE,
    });
    expect(t1.status).toBe("succeeded");
    expect(created115).toEqual([
      "cs_115:琅琊榜 (2015) {tmdb-65756}",
      "cs_115:staging-run_lazy",
    ]);
    expect(created123).toEqual([]);
    expect(createdUc).toEqual([]);

    // Transfer 123 candidate → 123 lazily creates show + staging; UC still untouched!
    const t2 = await coordinator.transferCandidate({
      candidateId: "c123",
      intoDirectoryId: MULTI_DRIVE_STAGING_HANDLE,
    });
    expect(t2.status).toBe("succeeded");
    expect(created123).toEqual([
      "cs_123:琅琊榜 (2015) {tmdb-65756}",
      "cs_123:staging-run_lazy",
    ]);
    expect(createdUc).toEqual([]);

    // inspectStaging via MULTI_DRIVE_STAGING_HANDLE returns scoped file IDs and clean relative paths.
    const stagingTree = await coordinator.listTree({ directoryId: MULTI_DRIVE_STAGING_HANDLE });
    expect(stagingTree.map((f) => ({ id: f.id, path: f.path }))).toEqual([
      { id: "cs_115::file_3", path: "Show.S01E01.mkv" },
      { id: "cs_123::file_3", path: "Show.S01E02.mkv" },
    ]);

    // Move files to Season 01 → each file moves into its own drive's lazily-created Season 01 dir.
    const moved = await coordinator.moveFiles({
      fileIds: [...t1.materializedFileIds, ...t2.materializedFileIds],
      targetDirectoryId: multiDriveSeasonHandle(1),
    });
    expect(moved.moved.length).toBe(2);
    expect(created115).toContain("cs_115:Season 01");
    expect(created123).toContain("cs_123:Season 01");
    expect(createdUc).toEqual([]);
  });

  it("enforces the hard space gate: refuses over-quota drives (negative remaining) and oversized candidates", async () => {
    const simQuark = new Storage115Simulator({
      packs: { cQuark: { files: [{ path: "Ep01.mkv", sizeBytes: 1000 }] } },
    });
    const sim115Small = new Storage115Simulator({
      packs: { cBig115: { files: [{ path: "Remux.mkv", sizeBytes: 50 * 1024 ** 3 }] } },
    });
    const sim115Large = new Storage115Simulator({
      packs: { cBig115: { files: [{ path: "Remux.mkv", sizeBytes: 50 * 1024 ** 3 }] } },
    });

    const createdQuark: string[] = [];
    // Quark over-quota (-1368 GB), like production.
    const driveQuark = makeDrive({
      storageId: "cs_quark",
      provider: "quark",
      label: "夸克网盘",
      sim: simQuark,
      createdDirs: createdQuark,
      space: { totalBytes: 10 * 1024 ** 3, usedBytes: 1378 * 1024 ** 3 },
    });
    // First 115 drive has only 5 GB left; second 115 drive has 20 TB left.
    const drive115Small = makeDrive({
      storageId: "cs_115_small",
      provider: "pan115",
      label: "115 网盘（小号）",
      sim: sim115Small,
      space: { totalBytes: 15 * 1024 ** 3, usedBytes: 10 * 1024 ** 3 },
    });
    const drive115Large = makeDrive({
      storageId: "cs_115_large",
      provider: "pan115",
      label: "115 网盘（大号）",
      sim: sim115Large,
      space: { totalBytes: 40 * 1024 ** 4, usedBytes: 20 * 1024 ** 4 },
    });

    const coordinator = new MultiDriveStorageV2({
      drives: [driveQuark, drive115Small, drive115Large],
      target: {
        kind: "tv",
        categoryKey: "tv",
        title: "三体",
        year: 2023,
        tmdbId: 12345,
        seasons: [1],
        workflowRunId: "run_space",
      },
      buildDriveAdapter: (drive) => {
        if (drive.storageId === "cs_quark") return simQuark;
        if (drive.storageId === "cs_115_small") return sim115Small;
        return sim115Large;
      },
      resolveCandidate: (id) => {
        if (id === "cQuark") return { url: "https://pan.quark.cn/s/1a2B3c4D" };
        if (id === "cBig115") return { url: "https://115.com/s/sw3abcd1234", sizeBytes: 50 * 1024 ** 3 };
        return undefined;
      },
    });

    // Quark is over-quota → hard rejection before any directory is created!
    await expect(
      coordinator.transferCandidate({
        candidateId: "cQuark",
        intoDirectoryId: MULTI_DRIVE_STAGING_HANDLE,
      }),
    ).rejects.toThrow(/SANDBOX_DRIVE_OUT_OF_SPACE.*夸克网盘/);
    expect(createdQuark).toEqual([]);

    // Explicit transfer of 50 GB pack onto the 5 GB 115 drive → hard rejection!
    await expect(
      coordinator.transferCandidate({
        candidateId: "cBig115",
        intoDirectoryId: MULTI_DRIVE_STAGING_HANDLE,
        storageId: "cs_115_small",
      }),
    ).rejects.toThrow(/SANDBOX_DRIVE_OUT_OF_SPACE.*115 网盘（小号）/);
    expect(coordinator.attempts()).toMatchObject([
      { candidateId: "cQuark", status: "failed", providerMessage: expect.stringContaining("SANDBOX_DRIVE_OUT_OF_SPACE") },
      { candidateId: "cBig115", status: "failed", providerMessage: expect.stringContaining("SANDBOX_DRIVE_OUT_OF_SPACE") },
    ]);

    // Auto-routed transfer of 50 GB pack skips the 5 GB 115 drive and lands on the 20 TB 115 drive!
    const landed = await coordinator.transferCandidate({
      candidateId: "cBig115",
      intoDirectoryId: MULTI_DRIVE_STAGING_HANDLE,
    });
    expect(landed.status).toBe("succeeded");
    expect(coordinator.driveOfFile(landed.materializedFileIds[0]!)).toBe("cs_115_large");
  });

  it("records TV directory preparation failures only, without blocking another drive", async () => {
    const sim = new Storage115Simulator({ packs: { good: { files: [{ path: "S01E01.mkv", sizeBytes: 1000 }] } } });
    const bad = makeDrive({ storageId: "bad", provider: "pan115", label: "115", sim });
    const good = makeDrive({ storageId: "good", provider: "quark", label: "夸克", sim });
    bad.storage.listChildDirectories = async () => { throw new Error("PAN115_LIST_TOO_LARGE: count=1239; limit=1000"); };
    const coordinator = new MultiDriveStorageV2({
      drives: [bad, good], buildDriveAdapter: () => sim,
      target: { kind: "tv", categoryKey: "tv", title: "Show", year: 2026, tmdbId: 1, seasons: [1], workflowRunId: "tv" },
      resolveCandidate: id => ({ url: id === "bad" ? "https://115.com/s/abc" : "https://pan.quark.cn/s/xyz" }),
    });
    const input = { candidateId: "bad", intoDirectoryId: MULTI_DRIVE_STAGING_HANDLE };
    await expect(coordinator.transferCandidate({ ...input, storageId: "good" })).rejects.toThrow("CROSS_BRAND");
    await expect(coordinator.transferCandidate(input)).rejects.toThrow("PAN115_LIST_TOO_LARGE");
    expect(coordinator.attempts()).toMatchObject([{
      workflowRunId: "tv", candidateId: "bad", status: "failed", materializedFileIds: [],
      providerMessage: expect.stringContaining("PAN115_LIST_TOO_LARGE"),
    }]);
    await expect(coordinator.transferCandidate({ ...input, candidateId: "good" })).resolves.toMatchObject({ status: "succeeded" });
  });

  it("protects unmovedFileIds per drive during cleanupMaterializedStagings", async () => {
    const sim115 = new Storage115Simulator({
      packs: { c115: { files: [{ path: "Ep01.mkv", sizeBytes: 1000 }] } },
    });
    const sim123 = new Storage115Simulator({
      packs: { c123: { files: [{ path: "Ep02.mkv", sizeBytes: 1000 }] } },
    });
    const removed115: string[] = [];
    const removed123: string[] = [];

    const drive115 = makeDrive({ storageId: "cs_115", provider: "pan115", label: "115", sim: sim115, removedDirs: removed115 });
    const drive123 = makeDrive({ storageId: "cs_123", provider: "pan123", label: "123", sim: sim123, removedDirs: removed123 });

    const coordinator = new MultiDriveStorageV2({
      drives: [drive115, drive123],
      target: {
        kind: "tv",
        categoryKey: "tv",
        title: "狂飙",
        year: 2023,
        tmdbId: 999,
        seasons: [1],
        workflowRunId: "run_cleanup",
      },
      buildDriveAdapter: (d) => (d.storageId === "cs_115" ? sim115 : sim123),
      resolveCandidate: (id) =>
        id === "c115"
          ? { url: "https://115.com/s/sw3abcd1234" }
          : { url: "https://www.123pan.com/s/Ab-cD_12" },
    });

    const t1 = await coordinator.transferCandidate({
      candidateId: "c115",
      intoDirectoryId: MULTI_DRIVE_STAGING_HANDLE,
    });
    const t2 = await coordinator.transferCandidate({
      candidateId: "c123",
      intoDirectoryId: MULTI_DRIVE_STAGING_HANDLE,
    });

    // Suppose 115's file failed to move (in unmovedFileIds), while 123's file moved cleanly.
    const keptEvents: Array<{ stagingDirectoryId: string; fileCount: number }> = [];
    await coordinator.cleanupMaterializedStagings({
      unmovedFileIds: new Set(t1.materializedFileIds),
      onLeak: () => {},
      onCleanupUnverified: () => {},
      onKept: (e) => keptEvents.push(e),
    });

    // 115 staging was KEPT (not removed) because it holds an unmoved file; 123 staging was removed!
    expect(removed115).toEqual([]);
    expect(removed123.length).toBe(1);
    expect(keptEvents.length).toBe(1);
    expect(keptEvents[0]!.fileCount).toBe(1);
    expect(t2.materializedFileIds.length).toBe(1);
  });

  it("deduplicates concurrent directory creation on the same drive and disambiguates transferAttempt IDs across drives", async () => {
    const sim115 = new Storage115Simulator({
      packs: {
        c115_a: { files: [{ path: "Show.S01E01.mkv", sizeBytes: 1000 }] },
        c115_b: { files: [{ path: "Show.S01E02.mkv", sizeBytes: 1000 }] },
      },
    });
    const sim123 = new Storage115Simulator({
      packs: {
        c123_a: { files: [{ path: "Show.S01E03.mkv", sizeBytes: 1000 }] },
        c123_b: { files: [{ path: "Show.S01E04.mkv", sizeBytes: 1000 }] },
      },
    });
    const created123: string[] = [];
    const drive115 = makeDrive({ storageId: "cs_115", provider: "pan115", label: "115", sim: sim115 });
    const drive123 = makeDrive({ storageId: "cs_123", provider: "pan123", label: "123", sim: sim123, createdDirs: created123 });

    const attempts115 = [
      { id: "run_dup_transfer_1", workflowRunId: "run_dup", candidateId: "c115_a", status: "succeeded" as const, providerMessage: "", materializedFileIds: ["f1"] },
    ];
    const attempts123 = [
      { id: "run_dup_transfer_1", workflowRunId: "run_dup", candidateId: "c123_a", status: "succeeded" as const, providerMessage: "", materializedFileIds: ["f3"] },
    ];

    const coordinator = new MultiDriveStorageV2({
      drives: [drive115, drive123],
      target: {
        kind: "tv",
        categoryKey: "tv",
        title: "幻视任务",
        year: 2026,
        tmdbId: 213375,
        seasons: [1],
        workflowRunId: "run_dup",
      },
      buildDriveAdapter: (d) => {
        const base = d.storageId === "cs_115" ? sim115 : sim123;
        return {
          createDirectory: (i) => base.createDirectory(i),
          transferCandidate: (i) => base.transferCandidate(i),
          listTree: (i) => base.listTree(i),
          listSubdirectories: (i) => base.listSubdirectories(i),
          moveFiles: (i) => base.moveFiles(i),
          renameFile: (i) => base.renameFile(i),
          deleteFiles: (i) => base.deleteFiles(i),
          removeDirectory: (i) => base.removeDirectory(i),
          candidateLinkKind: (c) => base.candidateLinkKind(c),
          attempts: () => (d.storageId === "cs_115" ? attempts115 : attempts123),
        };
      },
      resolveCandidate: (id) =>
        id.startsWith("c115")
          ? { url: `https://115.com/s/sw3abcd${id}` }
          : { url: `https://www.123pan.com/s/Ab-cD_${id}` },
    });

    // Fire two concurrent transfers onto drive 123 (simulating parallel tool calls in one LLM turn)
    await Promise.all([
      coordinator.transferCandidate({ candidateId: "c123_a", intoDirectoryId: MULTI_DRIVE_STAGING_HANDLE, storageId: "cs_123" }),
      coordinator.transferCandidate({ candidateId: "c123_b", intoDirectoryId: MULTI_DRIVE_STAGING_HANDLE, storageId: "cs_123" }),
    ]);

    // Show directory and staging directory on 123 must each be created ONLY ONCE (no 5060 duplicate folder race)
    expect(created123).toEqual([
      "cs_123:幻视任务 (2026) {tmdb-213375}",
      "cs_123:staging-run_dup",
    ]);

    // TransferAttempt IDs from both drives must be globally unique (no transfer_attempts_pkey collision)
    const allAttempts = coordinator.attempts();
    expect(allAttempts.map((a) => a.id)).toEqual([
      "run_dup_transfer_cs_115_1",
      "run_dup_transfer_cs_123_1",
    ]);
  });

  it("discovers pre-existing season files on a secondary drive when primaryStorageId has none (issue #359: Tianyi primary + Quark already holds S01E01-E04)", async () => {
    const simTianyi = new Storage115Simulator({ packs: {} });
    const simQuark = new Storage115Simulator({
      packs: {
        preseed: {
          files: [
            { path: "S01E01.mp4", sizeBytes: 1400 },
            { path: "S01E02.mp4", sizeBytes: 1400 },
            { path: "S01E03.mp4", sizeBytes: 1400 },
            { path: "S01E04.mp4", sizeBytes: 1400 },
          ],
        },
      },
    });

    // Pre-seed Quark with 731部队 (2026) {tmdb-999999}/Season 01 holding S01E01-S01E04
    const quarkShowDir = await simQuark.createDirectory({
      name: "731部队 (2026) {tmdb-999999}",
      parentId: "root",
    });
    const quarkSeasonDir = await simQuark.createDirectory({
      name: "Season 01",
      parentId: quarkShowDir,
    });
    await simQuark.transferCandidate({ candidateId: "preseed", intoDirectoryId: quarkSeasonDir });

    const driveTianyi = makeDrive({ storageId: "cs_tianyi", provider: "tianyi", label: "天翼云盘", sim: simTianyi });
    const driveQuark = makeDrive({ storageId: "cs_quark", provider: "quark", label: "夸克网盘", sim: simQuark });
    // Wire listChildDirectories on Quark so findExistingSeasonDirReadOnly can see the pre-existing folders
    driveQuark.storage.listChildDirectories = async (parentId) => {
      if (parentId === "root") return [{ id: quarkShowDir, name: "731部队 (2026) {tmdb-999999}" }];
      if (parentId === quarkShowDir) return [{ id: quarkSeasonDir, name: "Season 01" }];
      return [];
    };

    const coordinator = new MultiDriveStorageV2({
      drives: [driveTianyi, driveQuark],
      primaryStorageId: "cs_tianyi",
      target: {
        kind: "tv",
        categoryKey: "tv",
        title: "731部队",
        year: 2026,
        tmdbId: 999999,
        seasons: [1],
        workflowRunId: "run_731",
      },
      buildDriveAdapter: (d) => (d.storageId === "cs_tianyi" ? simTianyi : simQuark),
      resolveCandidate: () => undefined,
    });

    const files = await coordinator.listTree({ directoryId: multiDriveSeasonHandle(1) });
    expect(files.map((f) => f.path)).toEqual([
      "S01E01.mp4",
      "S01E02.mp4",
      "S01E03.mp4",
      "S01E04.mp4",
    ]);
    expect(files.every((f) => f.id.startsWith("cs_quark::"))).toBe(true);
  });

  it("removes newly transferred movie wrapper shells after read-only captureProtectedFiles while preserving pre-existing empty and same-name cross-drive subdirs, and blocks MULTI_DRIVE_STAGING_HANDLE removal in movie mode (issue #377)", async () => {
    const sim115 = new Storage115Simulator({
      packs: {
        old_film: { files: [{ path: "SharedWrapper/old.mkv", sizeBytes: 1_000 }] },
        new_115: {
          files: [
            { path: "FreshWrapper/feature_4k.mkv", sizeBytes: 8_000 },
            { path: "FreshWrapper/feature_4k.chs.ass", sizeBytes: 50 },
            { path: "FreshWrapper/poster.jpg", sizeBytes: 10 },
          ],
        },
      },
    });
    const simQuark = new Storage115Simulator({
      packs: {
        new_quark: {
          files: [
            { path: "SharedWrapper/new_quark_4k.mkv", sizeBytes: 9_000 },
            { path: "SharedWrapper/readme.nfo", sizeBytes: 5 },
          ],
        },
      },
    });

    // Pre-seed 115 with movie dir containing an EMPTY user subdir ("KeepEmpty") and a protected wrapper ("SharedWrapper/old.mkv")
    const dir115 = await sim115.createDirectory({ name: "沙丘2 (2024) {tmdb-693134}", parentId: "root" });
    await sim115.createDirectory({ name: "KeepEmpty", parentId: dir115 });
    await sim115.transferCandidate({ candidateId: "old_film", intoDirectoryId: dir115 });

    const drive115 = makeDrive({ storageId: "cs_115", provider: "pan115", label: "115网盘", sim: sim115 });
    const driveQuark = makeDrive({ storageId: "cs_quark", provider: "quark", label: "夸克网盘", sim: simQuark });
    drive115.storage.listChildDirectories = async (parentId) =>
      parentId === "root" ? [{ id: dir115, name: "沙丘2 (2024) {tmdb-693134}" }] : [];

    const coordinator = new MultiDriveStorageV2({
      drives: [drive115, driveQuark],
      primaryStorageId: "cs_115",
      target: {
        kind: "movie",
        categoryKey: "movies",
        title: "沙丘2",
        year: 2024,
        tmdbId: 693134,
        seasons: [],
        workflowRunId: "run_377",
      },
      buildDriveAdapter: (d) => (d.storageId === "cs_115" ? sim115 : simQuark),
      resolveCandidate: (id) =>
        id === "new_115"
          ? { url: "https://115.com/s/sw3abcd377" }
          : id === "new_quark"
            ? { url: "https://pan.quark.cn/s/377quark" }
            : undefined,
    });

    // Safety guard: removeDirectory must refuse MULTI_DRIVE_STAGING_HANDLE in movie mode!
    await expect(coordinator.removeDirectory({ directoryId: MULTI_DRIVE_STAGING_HANDLE })).rejects.toThrow(
      /SAFETY_VIOLATION/,
    );

    const provider = new FakeResourceProviderV2({
      results: {
        dune: [
          { id: "new_115", title: "沙丘2 115 4K" },
          { id: "new_quark", title: "沙丘2 Quark 4K" },
        ],
      },
    });
    const sandbox = new TaskSandbox({
      provider,
      storage: coordinator,
      stagingDirectoryId: MULTI_DRIVE_MOVIE_HANDLE,
      targetMovieDirectoryId: MULTI_DRIVE_MOVIE_HANDLE,
      need: ["MOVIE"],
      protectExistingFiles: true,
    });

    // Step 1: captureProtectedFiles runs read-only listTree + listSubdirectories BEFORE any transfer
    await sandbox.captureProtectedFiles();

    // Step 2: Transfer new_115 onto 115 (same drive that was probed read-only) AND new_quark onto Quark (same wrapper name "SharedWrapper" as 115's protected dir)
    const search = await sandbox.searchResources("dune");
    await sandbox.transferCandidate({ snapshotId: search.snapshot!.id, candidateId: "new_115", storageId: "cs_115" });
    await sandbox.transferCandidate({ snapshotId: search.snapshot!.id, candidateId: "new_quark", storageId: "cs_quark" });

    // Step 3: flattenMovie lifts videos + subtitles and cleans up ONLY the newly created wrapper shells!
    await sandbox.flattenMovie();

    const subdirs115 = await sim115.listSubdirectories({ directoryId: dir115 });
    // KeepEmpty (pre-existing empty subdir) and SharedWrapper (holding protected old.mkv) on 115 BOTH survived, while FreshWrapper was deleted!
    expect(subdirs115.map((s) => s.path).sort()).toEqual(["KeepEmpty", "SharedWrapper"]);

    const touchedQuark = coordinator.touchedTargetDrives().find((d) => d.storageId === "cs_quark")!;
    const subdirsQuark = await simQuark.listSubdirectories({ directoryId: touchedQuark.directoryIds[0]! });
    // Quark's newly created "SharedWrapper" shell was NOT blocked by 115's protected "SharedWrapper"!
    expect(subdirsQuark).toEqual([]);

    // Single-drive coordinator: driveOfFile resolves unscoped subdirectory IDs via dirToDrive
    const singleCoordinator = new MultiDriveStorageV2({
      drives: [drive115],
      primaryStorageId: "cs_115",
      target: {
        kind: "movie",
        categoryKey: "movies",
        title: "沙丘2",
        year: 2024,
        tmdbId: 693134,
        seasons: [],
        workflowRunId: "run_377_single",
      },
      buildDriveAdapter: () => sim115,
      resolveCandidate: () => undefined,
    });
    const singleSubs = await singleCoordinator.listSubdirectories({ directoryId: MULTI_DRIVE_MOVIE_HANDLE });
    expect(singleSubs.length).toBeGreaterThan(0);
    expect(singleCoordinator.driveOfFile(singleSubs[0]!.id)).toBe("cs_115");
  });
});
