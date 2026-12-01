import { describe, expect, it, vi } from "vitest";
import {
  executeLibraryCleanup,
  planLibraryCleanup,
  protectedDirectoryIdsFor,
  type LibraryCleanupDrive,
  type LibraryCleanupTarget,
} from "../src/library-cleanup.js";
import type { StorageExecutor } from "../src/ports.js";

/**
 * Class-based fake executor whose methods genuinely access `this` so any
 * detached method invocation (`const fn = executor.listChildDirectories; fn(...)`)
 * fails immediately in tests (see docs/claude-memory/fakes-must-exercise-this-binding.md).
 */
class BoundCleanupExecutor implements Pick<StorageExecutor, "listChildDirectories" | "removeDirectory"> {
  readonly listCalls: string[] = [];
  readonly removeCalls: string[] = [];
  private readonly tree: Map<string, Array<{ id: string; name: string }>>;
  private readonly listErrors: Map<string, Error>;
  private readonly removeErrors: Map<string, Error>;

  constructor(opts: {
    tree?: Record<string, Array<{ id: string; name: string }>>;
    listErrors?: Record<string, Error>;
    removeErrors?: Record<string, Error>;
  } = {}) {
    this.tree = new Map(Object.entries(opts.tree ?? {}));
    this.listErrors = new Map(Object.entries(opts.listErrors ?? {}));
    this.removeErrors = new Map(Object.entries(opts.removeErrors ?? {}));
  }

  async listChildDirectories(directoryId: string): Promise<Array<{ id: string; name: string }>> {
    this.listCalls.push(directoryId);
    const err = this.listErrors.get(directoryId);
    if (err) throw err;
    return this.tree.get(directoryId) ?? [];
  }

  async removeDirectory(directoryId: string): Promise<{ removed: boolean }> {
    this.removeCalls.push(directoryId);
    const err = this.removeErrors.get(directoryId);
    if (err) throw err;
    return { removed: true };
  }
}

function makeDrive(overrides: Partial<LibraryCleanupDrive> = {}): LibraryCleanupDrive {
  return {
    storageId: "cs_115",
    provider: "pan115",
    driveLabel: "115",
    status: "active",
    rootCid: "1001",
    moviesCid: "2001",
    tvCid: "2002",
    animeCid: "2003",
    provisionRootId: "0",
    ...overrides,
  };
}

describe("C1-3 library-cleanup — deterministic structural verification + safe deletion", () => {
  it("plans 1-step movie deletion for {tmdb-N} folder match (both with recorded ID and with empty recorded ID)", async () => {
    const movieDirId = "900719925474099311"; // 18-digit int64 > MAX_SAFE_INTEGER
    const exec = new BoundCleanupExecutor({
      tree: {
        "2001": [{ id: movieDirId, name: "奥本海默 (2023) {tmdb-872585}" }],
      },
    });
    const target: LibraryCleanupTarget = {
      drive: makeDrive(),
      title: { tmdbId: 872585, type: "movie", title: "奥本海默", year: 2023 },
      seasons: [{ seasonNumber: 1, storageDirectoryId: movieDirId }],
      wholeTitle: true,
    };

    const plan = await planLibraryCleanup(target, exec);
    expect(plan).toEqual({
      storageId: "cs_115",
      ok: true,
      steps: [{ kind: "remove_movie_directory", directoryId: movieDirId }],
      skippedSeasons: [],
    });
    expect(exec.removeCalls).toHaveLength(0);

    // Empty recorded ID with unique {tmdb-N} match is also accepted
    const planEmptyId = await planLibraryCleanup(
      { ...target, seasons: [{ seasonNumber: 1, storageDirectoryId: "" }] },
      exec,
    );
    expect(planEmptyId.ok).toBe(true);
    if (planEmptyId.ok) {
      expect(planEmptyId.steps[0]?.directoryId).toBe(movieDirId);
      expect(typeof planEmptyId.steps[0]?.directoryId).toBe("string");
    }
  });

  it("allows legacy movie folder ONLY when storageDirectoryId matches, and returns skipped_no_directory when unrecorded", async () => {
    const exec = new BoundCleanupExecutor({
      tree: {
        "2001": [{ id: "dir_legacy_movie", name: "奥本海默 (2023)" }],
      },
    });
    const baseTarget: LibraryCleanupTarget = {
      drive: makeDrive(),
      title: { tmdbId: 872585, type: "movie", title: "奥本海默", year: 2023 },
      seasons: [{ seasonNumber: 1, storageDirectoryId: "dir_legacy_movie" }],
      wholeTitle: true,
    };

    const okPlan = await planLibraryCleanup(baseTarget, exec);
    expect(okPlan).toEqual({
      storageId: "cs_115",
      ok: true,
      steps: [{ kind: "remove_movie_directory", directoryId: "dir_legacy_movie" }],
      skippedSeasons: [],
    });

    const skipPlan = await planLibraryCleanup(
      { ...baseTarget, seasons: [{ seasonNumber: 1, storageDirectoryId: "" }] },
      exec,
    );
    expect(skipPlan).toMatchObject({
      storageId: "cs_115",
      ok: false,
      outcome: "skipped_no_directory",
    });
  });

  it("refuses with skipped_unverified and ZERO calls when storageDirectoryId points to root or category dir", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const drive = makeDrive({ provisionRootId: "-11" });
    const protectedSet = protectedDirectoryIdsFor(drive);
    expect(protectedSet.has("0")).toBe(true);
    expect(protectedSet.has("-11")).toBe(true);
    expect(protectedSet.has("")).toBe(true);
    expect(protectedSet.has("1001")).toBe(true);
    expect(protectedSet.has("2001")).toBe(true);
    expect(protectedSet.has("2002")).toBe(true);
    expect(protectedSet.has("2003")).toBe(true);

    for (const badId of ["0", "-11", "1001", "2001", "2002", "2003"]) {
      const exec = new BoundCleanupExecutor();
      const plan = await planLibraryCleanup(
        {
          drive,
          title: { tmdbId: 100, type: "movie", title: "Bad", year: 2025 },
          seasons: [{ seasonNumber: 1, storageDirectoryId: badId }],
          wholeTitle: true,
        },
        exec,
      );
      expect(plan).toMatchObject({ ok: false, outcome: "skipped_unverified" });
      expect(exec.listCalls).toHaveLength(0);
      expect(exec.removeCalls).toHaveLength(0);
    }
    errSpy.mockRestore();
  });

  it("skips frozen drives immediately with skipped_offline and zero network calls", async () => {
    const exec = new BoundCleanupExecutor();
    const plan = await planLibraryCleanup(
      {
        drive: makeDrive({ status: "frozen", driveLabel: "夸克" }),
        title: { tmdbId: 1, type: "movie", title: "X", year: 2024 },
        seasons: [{ seasonNumber: 1, storageDirectoryId: "dir_1" }],
        wholeTitle: true,
      },
      exec,
    );
    expect(plan).toEqual({
      storageId: "cs_115",
      ok: false,
      outcome: "skipped_offline",
      reason: "夸克当前离线（需重新扫码），远端文件未删除",
    });
    expect(exec.listCalls).toHaveLength(0);
  });

  it("collapses whole-title TV cleanup into single remove_show_directory when subdirs are only verified seasons + staging-*", async () => {
    const showId = "900719925474099400";
    const s1Id = "900719925474099401";
    const s2Id = "900719925474099402";
    const exec = new BoundCleanupExecutor({
      tree: {
        "2003": [{ id: showId, name: "机动战士高达00 (2007) {tmdb-14345}" }],
        [showId]: [
          { id: s1Id, name: "Season 01" },
          { id: s2Id, name: "Season 02" },
          { id: "900719925474099499", name: "staging-run_abc" },
        ],
      },
    });

    const plan = await planLibraryCleanup(
      {
        drive: makeDrive(),
        title: { tmdbId: 14345, type: "anime", title: "机动战士高达00", year: 2007 },
        seasons: [
          { seasonNumber: 1, storageDirectoryId: s1Id },
          { seasonNumber: 2, storageDirectoryId: s2Id },
        ],
        wholeTitle: true,
      },
      exec,
    );

    expect(plan).toEqual({
      storageId: "cs_115",
      ok: true,
      steps: [{ kind: "remove_show_directory", directoryId: showId, coversSeasons: [1, 2] }],
      skippedSeasons: [],
    });

    if (plan.ok) {
      const res = await executeLibraryCleanup(plan, { storageId: "cs_115", driveLabel: "115" }, exec);
      expect(res).toMatchObject({
        storageId: "cs_115",
        driveLabel: "115",
        outcome: "deleted",
        removedDirectories: 1,
      });
      expect(exec.removeCalls).toEqual([showId]);
      expect(typeof exec.removeCalls[0]).toBe("string");
    }
  });

  it("falls back to per-season deletion and preserves show directory when untracked Season 05 exists inside show folder", async () => {
    const exec = new BoundCleanupExecutor({
      tree: {
        "2002": [{ id: "show_1", name: "Show (2024) {tmdb-50}" }],
        show_1: [
          { id: "s1_id", name: "Season 01" },
          { id: "s2_id", name: "Season 02" },
          { id: "s5_id", name: "Season 05" },
        ],
      },
    });

    const plan = await planLibraryCleanup(
      {
        drive: makeDrive(),
        title: { tmdbId: 50, type: "tv", title: "Show", year: 2024 },
        seasons: [
          { seasonNumber: 1, storageDirectoryId: "s1_id" },
          { seasonNumber: 2, storageDirectoryId: "s2_id" },
        ],
        wholeTitle: true,
      },
      exec,
    );

    expect(plan).toEqual({
      storageId: "cs_115",
      ok: true,
      steps: [
        { kind: "remove_season_directory", directoryId: "s1_id", seasonNumber: 1 },
        { kind: "remove_season_directory", directoryId: "s2_id", seasonNumber: 2 },
      ],
      skippedSeasons: [],
      preservedShowDirectory: true,
    });
  });

  it("skips a season renamed to 'S1' while still deleting verified 'Season 02'", async () => {
    const exec = new BoundCleanupExecutor({
      tree: {
        "2002": [{ id: "show_1", name: "Show (2024) {tmdb-60}" }],
        show_1: [
          { id: "s1_id", name: "S1" },
          { id: "s2_id", name: "Season 02" },
        ],
      },
    });

    const plan = await planLibraryCleanup(
      {
        drive: makeDrive(),
        title: { tmdbId: 60, type: "tv", title: "Show", year: 2024 },
        seasons: [
          { seasonNumber: 1, storageDirectoryId: "s1_id" },
          { seasonNumber: 2, storageDirectoryId: "s2_id" },
        ],
        wholeTitle: true,
      },
      exec,
    );

    expect(plan.ok).toBe(true);
    if (plan.ok) {
      expect(plan.steps).toEqual([
        { kind: "remove_season_directory", directoryId: "s2_id", seasonNumber: 2 },
      ]);
      expect(plan.skippedSeasons).toEqual([
        { seasonNumber: 1, reason: "网盘目录结构已变化，为安全起见未删除第 1 季" },
      ]);

      const res = await executeLibraryCleanup(plan, { storageId: "cs_115", driveLabel: "115" }, exec);
      expect(res.outcome).toBe("partial");
      expect(res.removedDirectories).toBe(1);
      expect(exec.removeCalls).toEqual(["s2_id"]);
    }
  });

  it("falls back from tvCid to animeCid when an early show was filed under the sibling shelf", async () => {
    const exec = new BoundCleanupExecutor({
      tree: {
        "2002": [],
        "2003": [{ id: "show_anime_shelf", name: "Show (2024) {tmdb-77}" }],
        show_anime_shelf: [{ id: "s1_id", name: "Season 01" }],
      },
    });

    const plan = await planLibraryCleanup(
      {
        drive: makeDrive(),
        title: { tmdbId: 77, type: "tv", title: "Show", year: 2024 },
        seasons: [{ seasonNumber: 1, storageDirectoryId: "s1_id" }],
        wholeTitle: true,
      },
      exec,
    );

    expect(exec.listCalls).toEqual(["2002", "2003", "show_anime_shelf"]);
    expect(plan).toEqual({
      storageId: "cs_115",
      ok: true,
      steps: [{ kind: "remove_show_directory", directoryId: "show_anime_shelf", coversSeasons: [1] }],
      skippedSeasons: [],
    });
  });

  it("maps 401 / 20101 / 31001 listing failures to failed with login-expired wording", async () => {
    for (const [provider, label, errMsg] of [
      ["pan123", "123", "PAN123_LIST_FAILED: code=20101 未登录"],
      ["quark", "夸克", "QUARK_HTTP_401: Unauthorized"],
      ["uc", "UC", "UC_LIST_FAILED: code=31001"],
    ] as const) {
      const exec = new BoundCleanupExecutor({
        listErrors: {
          "2001": new Error(errMsg),
        },
      });
      const plan = await planLibraryCleanup(
        {
          drive: makeDrive({ provider, driveLabel: label }),
          title: { tmdbId: 1, type: "movie", title: "M", year: 2025 },
          seasons: [{ seasonNumber: 1, storageDirectoryId: "m1" }],
          wholeTitle: true,
        },
        exec,
      );
      expect(plan).toEqual({
        storageId: "cs_115",
        ok: false,
        outcome: "failed",
        reason: `${label}登录已失效，远端文件未删除`,
      });
    }
  });

  it("continues subsequent removeDirectory steps when an earlier step throws SAFETY_VIOLATION or PAN123_TRASH_NOOP, reporting outcome:partial", async () => {
    const exec = new BoundCleanupExecutor({
      removeErrors: {
        s1_id: new Error("PAN123_TRASH_NOOP: InfoList echo missing"),
        s2_id: new Error("SAFETY_VIOLATION: out of write scope"),
      },
    });

    const result = await executeLibraryCleanup(
      {
        storageId: "cs_123",
        ok: true,
        steps: [
          { kind: "remove_season_directory", directoryId: "s1_id", seasonNumber: 1 },
          { kind: "remove_season_directory", directoryId: "s2_id", seasonNumber: 2 },
          { kind: "remove_season_directory", directoryId: "s3_id", seasonNumber: 3 },
        ],
        skippedSeasons: [],
      },
      { storageId: "cs_123", driveLabel: "123", provider: "pan123" },
      exec,
    );

    expect(exec.removeCalls).toEqual(["s1_id", "s2_id", "s3_id"]);
    expect(result.outcome).toBe("partial");
    expect(result.removedDirectories).toBe(1);
    expect(result.deletedSeasons).toEqual([3]);
  });
});
