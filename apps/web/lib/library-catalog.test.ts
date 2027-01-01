import { beforeEach, describe, expect, it, vi } from "vitest";
import { seasonBroadcastCounts } from "./episode-airing";
import {
  createEpisodeStates,
  encodeEmbyMediaSourceId,
  InMemoryWorkflowRepository,
  queueReplaceRequest,
  type MediaTitle,
  type TrackedSeason,
  type WorkflowKind,
  type WorkflowStatus,
} from "@media-track/workflow";

// tmdb-cache (imported by title-hub) marks itself server-only; plain Node has no such package.
// @ts-expect-error Vitest's runtime supports virtual mocks, but its v4 typings omit the option.
vi.mock("server-only", () => ({}), { virtual: true });

const NOW = "2026-09-27T08:00:00.000Z";
const scope = { accountId: "acct_1", connectedStorageId: "cs_primary" };

const title = (tmdbId: number, name: string): MediaTitle => ({
  id: `tmdb_tv_${tmdbId}`,
  tmdbId,
  type: "tv",
  title: name,
  originalTitle: name,
  year: 2026,
  aliases: [],
  // A stored poster: no TMDB lookup in the test.
  posterPath: `/p${tmdbId}.jpg`,
});

function season(t: MediaTitle, seasonNumber: number): TrackedSeason {
  return {
    id: `${t.id}_s${seasonNumber}`,
    mediaTitleId: t.id,
    seasonNumber,
    status: "completed",
    qualityPreference: "4K",
    storageDirectoryId: `dir_${t.id}_s${seasonNumber}`,
    totalEpisodes: 2,
    latestAiredEpisode: 2,
    latestAiredSource: "metadata",
  };
}

async function saveRun(repo: InMemoryWorkflowRepository, t: MediaTitle, s: TrackedSeason, run: { id: string; kind: WorkflowKind; status: WorkflowStatus; obtained: boolean; verifiedFileIds?: string[] }) {
  await repo.saveWorkflowRunSnapshot({
    ...scope,
    title: t,
    season: s,
    workflowRun: {
      id: run.id,
      kind: run.kind,
      status: run.status,
      trackedSeasonId: s.id,
      startedAt: NOW,
      finishedAt: run.status === "succeeded" ? NOW : null,
      auditEvents: [],
    },
    episodes: createEpisodeStates({ trackedSeasonId: s.id, seasonNumber: s.seasonNumber, totalEpisodes: 2, latestAiredEpisode: 2 }).map((e, index) => ({
      ...e, obtained: run.obtained, verifiedFileIds: index === 0 ? run.verifiedFileIds ?? [] : [],
    })),
    resourceSnapshots: [],
    decisions: [],
    transferAttempts: [],
    notifications: [],
  });
}

/** The library's 获取中 placeholders: non-clickable cards for titles still being fetched. */
describe("getInProgressTitles", () => {
  let repo: InMemoryWorkflowRepository;
  let hub: typeof import("./library-catalog");

  beforeEach(async () => {
    repo = new InMemoryWorkflowRepository();
    vi.resetModules();
    vi.doMock("./workflow-runtime", async () => {
      const actual = await vi.importActual<typeof import("./workflow-runtime")>("./workflow-runtime");
      return { ...actual, getWorkflowRepository: () => repo, getActiveWorkspaceScope: async () => scope };
    });
    hub = await import("./library-catalog");
  }, 30_000);

  it("keeps caught-up ongoing seasons tracking on the wall, hub and episode sheet", async () => {
    const show = title(888, "Weekly");
    await saveRun(repo, show, { ...season(show, 1), status: "active", broadcastStatus: "ongoing" },
      { id: "weekly", kind: "type3_monitor", status: "succeeded", obtained: true });
    expect(await hub.getLibraryWall()).toMatchObject([{ obtainedEpisodes: 2, state: "tracking", airing: true }]);
    const view = await hub.getTitleHubView(888);
    expect(view).toMatchObject({ aggregate: "tracking", airing: true, seasons: [{ status: "active" }] });
    expect(seasonBroadcastCounts(view!.seasons[0]!, "2026-09-27").coverage.status).toBe("active");
  });

  it("keeps the broadcast status when previewing a series before tracking it", async ({ onTestFinished }) => {
    vi.stubEnv("MEDIA_TRACK_SEARCH_PROVIDER", "tmdb");
    vi.stubEnv("MEDIA_TRACK_SQLITE_PATH", ":memory:");
    const { InMemoryJsonCache } = await import("./tmdb-cache");
    const read = vi.spyOn(InMemoryJsonCache.prototype, "getJson").mockResolvedValueOnce({
      title: title(889, "Weekly"), keyword: "Weekly",
      seasons: [{ seasonNumber: 1, totalEpisodes: 5, latestAiredEpisode: 5, broadcastStatus: "ongoing" }],
    });
    onTestFinished(() => { read.mockRestore(); vi.unstubAllEnvs(); });
    expect(await hub.getTitleHubView(889)).toMatchObject({
      aggregate: "untracked",
      seasons: [{ tracked: false, status: null, broadcastStatus: "ongoing", latestAiredEpisode: 5 }],
    });
  });

  it("keeps a movie and series with the same numeric TMDB id separate in the library and queue", async () => {
    const show = title(40, "同名剧");
    const film = { ...title(40, "同名电影"), id: "tmdb_movie_40", type: "movie" as const };
    await saveRun(repo, show, season(show, 2), { id: "show", kind: "type2_init", status: "running", obtained: true });
    await saveRun(repo, film, season(film, 1), { id: "film", kind: "movie_init", status: "queued", obtained: false });
    expect((await hub.getLibraryWall()).map(t => [t.type, t.seasonCount, t.obtainedEpisodes]).sort()).toEqual([
      ["movie", 1, 0], ["tv", 1, 2],
    ]);
    expect((await hub.getInProgressTitles()).map(t => [t.type, t.status]).sort()).toEqual([
      ["movie", "queued"], ["tv", "running"],
    ]);
    expect(await hub.getDetailView(40, undefined, "tv")).toMatchObject({ acquiring: true, acquisitionStatus: "running" });
    expect(await hub.getDetailView(40, undefined, "movie")).toMatchObject({ acquiring: true, acquisitionStatus: "queued" });
  });

  it("a title whose only active run is a replace request stays a normal, clickable library card", async () => {
    // In the library already; the user's message queued a replace run (they queue last
    // and pile up after each sweep). The card must still open the page, to edit or
    // withdraw the message.
    const owned = title(42, "Owned");
    await saveRun(repo, owned, season(owned, 1), { id: "seed_42", kind: "type2_init", status: "succeeded", obtained: true });
    const work = { accountId: scope.accountId, drive: scope.connectedStorageId, titleKey: owned.id };
    await repo.createUserMessage({ ...work, body: "第 1 集发蓝", episodeTags: ["S01E01"], now: NOW });
    expect((await queueReplaceRequest({ repository: repo, work })).status).toBe("queued");
    expect((await repo.listActiveWorkflowRuns(scope)).map((r) => r.workflowRun.kind)).toEqual(["replace_request"]);

    expect(await hub.getInProgressTitles()).toEqual([]);
  });

  it("a staging recovery is not a 获取中 card and does not mark the show page acquiring", async () => {
    const owned = title(42, "Owned");
    await saveRun(repo, owned, season(owned, 1), { id: "seed_42", kind: "type2_init", status: "succeeded", obtained: true });
    await saveRun(repo, owned, season(owned, 1), { id: "rec_42", kind: "staging_recovery", status: "running", obtained: true });

    expect(await hub.getInProgressTitles()).toEqual([]);
    const view = await hub.getTitleHubView(42);
    expect(view?.acquiring).toBe(false);
  });

  it("keeps copies from other connected drives on the scoped title while enforcing stream eligibility", async () => {
    const owned = title(42, "Owned");
    const tracked = season(owned, 1);
    await saveRun(repo, owned, tracked, { id: "seed_42", kind: "type2_init", status: "succeeded", obtained: true });
    await repo.upsertConnectedStorage({
      id: scope.connectedStorageId, accountId: scope.accountId, provider: "pan115", providerUid: "115-42",
      label: "115 (private)", payload: {}, createdAt: NOW,
    });
    await repo.upsertConnectedStorage({
      id: "cs_quark", accountId: scope.accountId, provider: "quark", providerUid: "quark-42", payload: {}, createdAt: NOW,
    });
    await repo.upsertEpisodeCopies([
      {
        trackedSeasonId: tracked.id, episodeCode: "S01E01", storageId: scope.connectedStorageId,
        fileIds: ["primary"], sizeBytes: 10, quality: "1080p", runId: "seed_42", recordedAt: NOW,
      },
      {
        trackedSeasonId: tracked.id, episodeCode: "S01E01", storageId: "cs_quark",
        fileIds: ["quark"], sizeBytes: 20, quality: "4K", runId: "seed_42", recordedAt: NOW,
      },
    ]);
    await repo.setAccountSetting(scope.accountId, "drive_order", '["cs_quark","cs_primary"]');
    const lan = await hub.getTitleHubView(42, scope.connectedStorageId);
    expect(lan?.seasons[0]?.episodes[0]?.driveBadges?.map((badge) => badge.storageId)).toEqual(["cs_quark", "cs_primary"]);
    expect(lan?.seasons[0]?.episodes[0]?.driveBadges?.some(b => b.privateNetworkRequired)).toBe(false);
    const view = await hub.getTitleHubView(42, scope.connectedStorageId, { allowProxyStreams: false });
    expect(view?.seasons[0]?.episodes[0]).toMatchObject({
      episodeCode: "S01E01",
      embyItemId: expect.any(String),
      driveBadges: [
        { brandLabel: "夸克", mediaSourceId: encodeEmbyMediaSourceId("cs_quark", "quark"), playable: false, privateNetworkRequired: true },
        { brandLabel: "115", mediaSourceId: encodeEmbyMediaSourceId(scope.connectedStorageId, "primary"), playable: true },
      ],
    });
  });

  it("merges every unique explicit and verified file on a drive, but never resurrects a tombstone", async () => {
    const owned = title(43, "Owned");
    const tracked = season(owned, 1);
    await saveRun(repo, owned, tracked, { id: "r43", kind: "type2_init", status: "succeeded", obtained: true,
      verifiedFileIds: ["same", "legacy"] });
    await repo.upsertConnectedStorage({ id: scope.connectedStorageId, accountId: scope.accountId, provider: "pan115",
      providerUid: "115-43", payload: {}, createdAt: NOW });
    const row = { trackedSeasonId: tracked.id, episodeCode: "S01E01", storageId: scope.connectedStorageId,
      fileIds: [], sizeBytes: 50, quality: "4K", runId: "r43", recordedAt: NOW };
    const episode = async () => (await hub.getTitleHubView(43))?.seasons[0]?.episodes[0];
    await repo.upsertEpisodeCopies([row]);
    expect((await episode())?.driveBadges?.map((badge) => [badge.fileId, badge.playable])).toEqual([
      ["same", true], ["legacy", true],
    ]);
    await repo.upsertEpisodeCopies([{ ...row, fileIds: ["", "same", "alternate", "same"] }]);
    expect((await episode())?.driveBadges?.map((badge) => [badge.fileId, badge.playable])).toEqual([
      ["same", true], ["alternate", true], ["legacy", true],
    ]);
    // Only a verified inventory supersedes the other historic IDs.
    await repo.upsertEpisodeCopies([{ ...row, fileIds: ["same", "alternate"], verifiedAt: NOW }]);
    expect((await episode())?.driveBadges?.map(badge => badge.fileId)).toEqual(["same", "alternate"]);
    await repo.upsertEpisodeCopies([{ ...row, fileStatus: "missing_on_drive" }]);
    const missing = await episode();
    expect(missing?.embyItemId).toBeUndefined();
    expect(missing?.allMissingOnDrive).toBe(true);
    expect((await hub.getLibraryWall()).find(t=>t.tmdbId===43)).toMatchObject({
      obtainedEpisodes: 1, missingAiredCount: 1, state:"partial", airing:false,
    });
    expect((await hub.getTitleHubView(43))?.seasons[0]).toMatchObject({
      obtainedCount:1, missingAiredCount:1,
    });
    expect((await repo.getTrackedSeasonState(tracked.id,scope))?.episodes[0]?.obtained).toBe(true);
    expect(missing?.driveBadges?.map((badge) => [badge.fileId, badge.playable, badge.fileStatus])).toEqual([
      ["same", false, "missing_on_drive"], ["alternate", false, "missing_on_drive"],
    ]);
  });

  it("recognizes a copies-only movie with a noncanonical episode code", async () => {
    const movie: MediaTitle = { ...title(44, "A movie"), id: "tmdb_movie_44", type: "movie" };
    const tracked = season(movie, 1);
    await saveRun(repo, movie, tracked, { id: "r44", kind: "type2_init", status: "succeeded", obtained: false });
    await repo.upsertConnectedStorage({ id: scope.connectedStorageId, accountId: scope.accountId, provider: "pan115",
      providerUid: "115-44", payload: {}, createdAt: NOW });
    const copy = { trackedSeasonId: tracked.id, episodeCode: "S01E03", storageId: scope.connectedStorageId,
      fileIds: ["movie"], sizeBytes: 50, quality: "4K", runId: "r44", recordedAt: NOW };
    await repo.upsertEpisodeCopies([copy]);
    expect(await hub.getDetailView(44)).toMatchObject({ kind: "movie", obtained: true, state: "acquired", embyItemId: expect.any(String),
      driveBadges: [expect.objectContaining({ fileId: "movie", playable: true })] });
    await repo.upsertEpisodeCopies([{ ...copy, fileStatus: "missing_on_drive" }]);
    const missing = await hub.getDetailView(44);
    expect(missing).toMatchObject({ kind: "movie", obtained: true, allMissingOnDrive: true });
    expect(missing).not.toHaveProperty("embyItemId");
  });

  it("a title still being fetched is 获取中 — also when a replace run of it is queued too", async () => {
    const fresh = title(7, "Fresh");
    await saveRun(repo, fresh, season(fresh, 1), { id: "run_7", kind: "type2_init", status: "queued", obtained: false });
    const both = title(9, "Both");
    await saveRun(repo, both, season(both, 1), { id: "seed_9", kind: "type2_init", status: "succeeded", obtained: true });
    await saveRun(repo, both, season(both, 2), { id: "run_9_s2", kind: "type2_init", status: "running", obtained: false });
    await saveRun(repo, both, season(both, 1), { id: "run_9_swap", kind: "replace_request", status: "queued", obtained: true });

    const inProgress = await hub.getInProgressTitles();

    expect(inProgress.map((t) => t.tmdbId).sort()).toEqual([7, 9]);
    expect(inProgress.find((t) => t.tmdbId === 7)).toMatchObject({ title: "Fresh", posterPath: "/p7.jpg" });
  });
});
