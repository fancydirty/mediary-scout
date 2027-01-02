import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ACCOUNT_ID,
  InMemoryWorkflowRepository,
  buildTitleIntentNoteSettingKey,
  createEpisodeStates,
  ingestUploadedSubtitlePayload,
  type ConnectedStorage,
  type MediaTitle,
  type PersistWorkflowRunSnapshotInput,
  type StorageExecutor,
  type TrackedSeason,
  type WorkflowKind,
  type WorkflowStatus,
} from "@media-track/workflow";

class BoundTrackingCleanupExecutor implements Pick<StorageExecutor, "listChildDirectories" | "removeDirectory"> {
  readonly timeline: string[];
  private readonly storageId: string;
  private readonly tree: Map<string, Array<{ id: string; name: string }>>;

  constructor(
    storageId: string,
    timeline: string[],
    tree: Record<string, Array<{ id: string; name: string }>>,
  ) {
    this.storageId = storageId;
    this.timeline = timeline;
    this.tree = new Map(Object.entries(tree));
  }

  async listChildDirectories(directoryId: string): Promise<Array<{ id: string; name: string }>> {
    this.timeline.push(`list:${this.storageId}:${directoryId}`);
    return this.tree.get(directoryId) ?? [];
  }

  async removeDirectory(directoryId: string): Promise<{ removed: boolean }> {
    this.timeline.push(`remove:${this.storageId}:${directoryId}`);
    return { removed: true };
  }
}

function makeSeasonSnapshot(opts: {
  tmdbId: number;
  seasonNumber: number;
  storageId: string;
  storageDirectoryId: string;
  status?: WorkflowStatus;
  kind?: WorkflowKind;
}): PersistWorkflowRunSnapshotInput {
  const {
    tmdbId,
    seasonNumber,
    storageId,
    storageDirectoryId,
    status = "succeeded",
    kind = "type2_init",
  } = opts;
  const titleId = `tmdb_tv_${tmdbId}`;
  const seasonId = `${titleId}_s${seasonNumber}`;
  const title: MediaTitle = {
    id: titleId,
    tmdbId,
    type: "tv",
    title: `Show ${tmdbId}`,
    originalTitle: `Show ${tmdbId}`,
    year: 2025,
    aliases: [],
  };
  const season: TrackedSeason = {
    id: seasonId,
    mediaTitleId: titleId,
    seasonNumber,
    status: status === "succeeded" ? "completed" : "active",
    qualityPreference: "4K",
    storageDirectoryId,
    totalEpisodes: 2,
    latestAiredEpisode: 2,
    latestAiredSource: "metadata",
  };
  const terminal = status !== "queued" && status !== "running";
  return {
    accountId: DEFAULT_ACCOUNT_ID,
    connectedStorageId: storageId,
    title,
    season,
    workflowRun: {
      id: `run_${seasonId}_${storageId}_${kind}_${status}`,
      kind,
      status,
      trackedSeasonId: seasonId,
      startedAt: "2026-12-01T00:00:00.000Z",
      finishedAt: terminal ? "2026-12-01T00:05:00.000Z" : null,
      auditEvents: [],
    },
    episodes: createEpisodeStates({
      trackedSeasonId: seasonId,
      seasonNumber,
      totalEpisodes: 2,
      latestAiredEpisode: 2,
    }).map((ep) => ({ ...ep, obtained: status === "succeeded" })),
    resourceSnapshots: [],
    decisions: [],
    transferAttempts: [],
    notifications: [],
  };
}

async function bindDrive(
  repo: InMemoryWorkflowRepository,
  opts: { id: string; provider: string; label: string; status?: "active" | "frozen" },
): Promise<void> {
  await repo.upsertConnectedStorage({
    id: opts.id,
    accountId: DEFAULT_ACCOUNT_ID,
    provider: opts.provider,
    providerUid: `uid_${opts.id}`,
    label: opts.label,
    payload: opts.provider === "pikpak" ? { accessToken: "test", refreshToken: "refresh" } : { cookie: `UID=uid_${opts.id};` },
    rootCid: "root_1",
    moviesCid: "movies_1",
    tvCid: "tv_1",
    animeCid: "anime_1",
    createdAt: "2026-12-01T00:00:00.000Z",
  });
  if (opts.status === "frozen") {
    await repo.setConnectedStorageStatus(
      opts.id,
      "frozen",
      "cookie expired",
      "2026-12-01T00:01:00.000Z",
    );
  }
}

const VALID_SRT = Buffer.from(
  "1\n00:00:01,000 --> 00:00:03,000\n你好世界\n\n",
  "utf8",
);

describe("C1-3 untrackTrackedTitle with optional cloud-drive & local-subtitle deletion", () => {
  let repo: InMemoryWorkflowRepository;
  let tempSubsDir: string;
  let rt: typeof import("./workflow-runtime");
  const prevSqlite = process.env.MEDIA_TRACK_SQLITE_PATH;
  const prevPg = process.env.MEDIA_TRACK_POSTGRES_URL;

  beforeEach(async () => {
    repo = new InMemoryWorkflowRepository();
    tempSubsDir = await mkdtemp(path.join(os.tmpdir(), "mediary-c1-untrack-subs-"));
    delete process.env.MEDIA_TRACK_SQLITE_PATH;
    process.env.MEDIA_TRACK_POSTGRES_URL = "postgres://in-memory-test/mediary";
    vi.resetModules();
    vi.doMock("@media-track/workflow", async () => {
      const actual = await vi.importActual<typeof import("@media-track/workflow")>(
        "@media-track/workflow",
      );
      return {
        ...actual,
        createPostgresWorkflowRepositorySync: () => repo,
      };
    });
    rt = await import("./workflow-runtime");
  });

  afterEach(async () => {
    vi.doUnmock("@media-track/workflow");
    vi.resetModules();
    if (prevSqlite !== undefined) process.env.MEDIA_TRACK_SQLITE_PATH = prevSqlite;
    else delete process.env.MEDIA_TRACK_SQLITE_PATH;
    if (prevPg !== undefined) process.env.MEDIA_TRACK_POSTGRES_URL = prevPg;
    else delete process.env.MEDIA_TRACK_POSTGRES_URL;
    await rm(tempSubsDir, { recursive: true, force: true });
  });

  it("unchecked (default): zero executor factory calls and local external subtitles stay untouched", async () => {
    await bindDrive(repo, { id: "cs_a", provider: "pan115", label: "115 网盘" });
    await repo.saveWorkflowRunSnapshot(
      makeSeasonSnapshot({ tmdbId: 500, seasonNumber: 1, storageId: "cs_a", storageDirectoryId: "s1_dir" }),
    );
    await ingestUploadedSubtitlePayload({
      repository: repo,
      accountId: DEFAULT_ACCOUNT_ID,
      tmdbId: 500,
      mediaType: "tv",
      fileName: "Show.S01E01.chs.srt",
      data: VALID_SRT,
      targetSeasonNumber: 1,
      targetEpisodeCode: "S01E01",
      rootDir: tempSubsDir,
    });

    const factory = vi.fn();
    const res = await rt.untrackTrackedTitle(500, undefined, "tv", undefined, {
      deleteDriveFiles: false,
      createCleanupExecutor: factory,
      subtitlesRootDir: tempSubsDir,
    });

    expect(res).toEqual({ status: "untracked", removedSeasons: 1 });
    expect(factory).not.toHaveBeenCalled();
    expect(
      await repo.listLocalSubtitles({ accountId: DEFAULT_ACCOUNT_ID, tmdbId: 500, mediaType: "tv" }),
    ).toHaveLength(1);
  });

  it.each([["pan115", "115"], ["pikpak", "PikPak"]])("checked %s enforces plan -> untrackTitle -> removeDirectory and clears title_intent_note", async (provider, label) => {
    await bindDrive(repo, { id: "cs_a", provider, label: label + " 网盘" });
    await repo.saveWorkflowRunSnapshot(
      makeSeasonSnapshot({ tmdbId: 501, seasonNumber: 1, storageId: "cs_a", storageDirectoryId: "s1_dir" }),
    );
    const noteKey = buildTitleIntentNoteSettingKey("tv", 501);
    await repo.setAccountSetting(DEFAULT_ACCOUNT_ID, noteKey, "优选双语");

    const timeline: string[] = [];
    const origUntrack = repo.untrackTitle.bind(repo);
    repo.untrackTitle = async (...args) => {
      timeline.push("db:untrackTitle");
      return origUntrack(...args);
    };

    const executor = new BoundTrackingCleanupExecutor("cs_a", timeline, {
      tv_1: [{ id: "show_501", name: "Show 501 (2025) {tmdb-501}" }],
      show_501: [{ id: "s1_dir", name: "Season 01" }],
    });

    const res = await rt.untrackTrackedTitle(501, undefined, "tv", undefined, {
      deleteDriveFiles: true,
      createCleanupExecutor: () => executor as unknown as StorageExecutor,
      subtitlesRootDir: tempSubsDir,
    });

    expect(res.status).toBe("untracked");
    expect(res.fileCleanup?.drives).toEqual([
      expect.objectContaining({
        storageId: "cs_a",
        driveLabel: label,
        outcome: "deleted",
        removedDirectories: 1,
      }),
    ]);
    // Verify exact ordering: list calls happen BEFORE db:untrackTitle, and remove happens AFTER db:untrackTitle!
    expect(timeline).toEqual([
      "list:cs_a:tv_1",
      "list:cs_a:show_501",
      "db:untrackTitle",
      "remove:cs_a:show_501",
    ]);
    // B2 title_intent_note cleared on whole-title untrack
    expect(await repo.getAccountSetting(DEFAULT_ACCOUNT_ID, noteKey)).toBe("");
  });

  it("aborts with ZERO removeDirectory calls if repo.untrackTitle returns in_flight (race protection)", async () => {
    await bindDrive(repo, { id: "cs_a", provider: "pan115", label: "115 网盘" });
    await repo.saveWorkflowRunSnapshot(
      makeSeasonSnapshot({ tmdbId: 502, seasonNumber: 1, storageId: "cs_a", storageDirectoryId: "s1_dir" }),
    );

    const timeline: string[] = [];
    repo.untrackTitle = async () => {
      timeline.push("db:untrackTitle:in_flight");
      return { status: "in_flight", removedSeasons: 0 };
    };

    const executor = new BoundTrackingCleanupExecutor("cs_a", timeline, {
      tv_1: [{ id: "show_502", name: "Show 502 (2025) {tmdb-502}" }],
      show_502: [{ id: "s1_dir", name: "Season 01" }],
    });

    const res = await rt.untrackTrackedTitle(502, undefined, "tv", undefined, {
      deleteDriveFiles: true,
      createCleanupExecutor: () => executor as unknown as StorageExecutor,
    });

    expect(res).toEqual({ status: "in_flight", removedSeasons: 0 });
    expect(timeline.some((entry) => entry.startsWith("remove:"))).toBe(false);
  });

  it("blocks with in_flight when a hidden staging_recovery run is running or queued and deleteDriveFiles=true", async () => {
    await bindDrive(repo, { id: "cs_a", provider: "pan115", label: "115 网盘" });
    await repo.saveWorkflowRunSnapshot(
      makeSeasonSnapshot({
        tmdbId: 503,
        seasonNumber: 1,
        storageId: "cs_a",
        storageDirectoryId: "s1_dir",
        status: "running",
        kind: "staging_recovery",
      }),
    );

    const factory = vi.fn();
    const res = await rt.untrackTrackedTitle(503, undefined, "tv", undefined, {
      deleteDriveFiles: true,
      createCleanupExecutor: factory,
    });

    expect(res).toEqual({ status: "in_flight", removedSeasons: 0 });
    expect(factory).not.toHaveBeenCalled();
  });

  it("handles multi-drive (one active, one frozen): deletes on active drive, skips frozen drive with zero factory calls for frozen", async () => {
    await bindDrive(repo, { id: "cs_115", provider: "pan115", label: "115 网盘", status: "active" });
    await bindDrive(repo, { id: "cs_quark", provider: "quark", label: "夸克网盘", status: "frozen" });

    await repo.saveWorkflowRunSnapshot(
      makeSeasonSnapshot({ tmdbId: 504, seasonNumber: 1, storageId: "cs_115", storageDirectoryId: "s1_115" }),
    );
    await repo.saveWorkflowRunSnapshot(
      makeSeasonSnapshot({ tmdbId: 504, seasonNumber: 1, storageId: "cs_quark", storageDirectoryId: "s1_quark" }),
    );

    const timeline: string[] = [];
    const createdFor: string[] = [];
    const factory = (storage: ConnectedStorage) => {
      createdFor.push(storage.id);
      return new BoundTrackingCleanupExecutor(storage.id, timeline, {
        tv_1: [{ id: "show_504", name: "Show 504 (2025) {tmdb-504}" }],
        show_504: [{ id: "s1_115", name: "Season 01" }],
      }) as unknown as StorageExecutor;
    };

    const res = await rt.untrackTrackedTitle(504, undefined, "tv", undefined, {
      deleteDriveFiles: true,
      createCleanupExecutor: factory,
    });

    expect(res.status).toBe("untracked");
    expect(createdFor).toEqual(["cs_115"]); // never instantiated for frozen drive
    expect(res.fileCleanup?.drives).toEqual([
      expect.objectContaining({ storageId: "cs_115", driveLabel: "115", outcome: "deleted", removedDirectories: 1 }),
      expect.objectContaining({ storageId: "cs_quark", driveLabel: "夸克", outcome: "skipped_offline", removedDirectories: 0 }),
    ]);
  });

  it("single-season scope deletes ONLY that season's directory and ONLY that season's local subtitles, keeping other seasons intact", async () => {
    await bindDrive(repo, { id: "cs_a", provider: "pan115", label: "115 网盘" });
    await repo.saveWorkflowRunSnapshot(
      makeSeasonSnapshot({ tmdbId: 505, seasonNumber: 1, storageId: "cs_a", storageDirectoryId: "s1_dir" }),
    );
    await repo.saveWorkflowRunSnapshot(
      makeSeasonSnapshot({ tmdbId: 505, seasonNumber: 2, storageId: "cs_a", storageDirectoryId: "s2_dir" }),
    );
    const noteKey = buildTitleIntentNoteSettingKey("tv", 505);
    await repo.setAccountSetting(DEFAULT_ACCOUNT_ID, noteKey, "保留整部备注");

    await ingestUploadedSubtitlePayload({
      repository: repo,
      accountId: DEFAULT_ACCOUNT_ID,
      tmdbId: 505,
      mediaType: "tv",
      fileName: "Show.S01E01.chs.srt",
      data: VALID_SRT,
      targetSeasonNumber: 1,
      targetEpisodeCode: "S01E01",
      rootDir: tempSubsDir,
    });
    await ingestUploadedSubtitlePayload({
      repository: repo,
      accountId: DEFAULT_ACCOUNT_ID,
      tmdbId: 505,
      mediaType: "tv",
      fileName: "Show.S02E01.chs.srt",
      data: Buffer.from("1\n00:00:01,000 --> 00:00:03,000\n第二季字幕\n\n", "utf8"),
      targetSeasonNumber: 2,
      targetEpisodeCode: "S02E01",
      rootDir: tempSubsDir,
    });

    const timeline: string[] = [];
    const executor = new BoundTrackingCleanupExecutor("cs_a", timeline, {
      tv_1: [{ id: "show_505", name: "Show 505 (2025) {tmdb-505}" }],
      show_505: [
        { id: "s1_dir", name: "Season 01" },
        { id: "s2_dir", name: "Season 02" },
      ],
    });

    const res = await rt.untrackTrackedTitle(505, undefined, "tv", 1, {
      deleteDriveFiles: true,
      createCleanupExecutor: () => executor as unknown as StorageExecutor,
      subtitlesRootDir: tempSubsDir,
    });

    expect(res.status).toBe("untracked");
    expect(res.removedSeasons).toBe(1);
    expect(res.fileCleanup?.localSubtitlesRemoved).toBe(1);
    // Removed ONLY Season 01 dir (not show_505, not s2_dir)
    expect(timeline.filter((e) => e.startsWith("remove:"))).toEqual(["remove:cs_a:s1_dir"]);
    // Season 2 subtitle remains
    const remainingSubs = await repo.listLocalSubtitles({
      accountId: DEFAULT_ACCOUNT_ID,
      tmdbId: 505,
      mediaType: "tv",
    });
    expect(remainingSubs.map((s) => s.seasonNumber)).toEqual([2]);
    // Season 2 is still tracked -> title_intent_note preserved
    expect(await repo.getAccountSetting(DEFAULT_ACCOUNT_ID, noteKey)).toBe("保留整部备注");
  });
});
