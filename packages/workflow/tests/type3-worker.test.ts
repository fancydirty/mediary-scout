import { describe, expect, it, vi } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import { attachStagingKeptUnmoved, attachStagingLeaks } from "../src/acquisition-v2/directory-lifecycle.js";
import { attachTransferAttemptedOnThrow } from "../src/acquisition-v2/orchestrator.js";
import { FREE_LLM_PRESET } from "../src/agent-model.js";
import {
  createEpisodeStates,
  FakeResourceProvider,
  FakeStorageExecutor,
  InMemoryWorkflowRepository,
  prepareTrackingTarget,
  reconcileVerifiedFiles,
  reserveMovie,
  runScheduledType3Monitoring,
  TmdbMetadataProvider,
  type JevJudge,
  type JevJudgeInput,
  type MediaTitle,
  type TrackedSeason,
  type VerifiedFile,
} from "../src/index.js";

const fixedNow = () => "2026-06-12T00:00:00.000Z";

const USAGE = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
} as const;

/** Searches once, honestly reports no coverage. */
function noCoverageModel() {
  let i = 0;
  const tool = (name: string, input: unknown) => ({
    content: [{ type: "tool-call" as const, toolCallId: `c${i}`, toolName: name, input: JSON.stringify(input) }],
    finishReason: { unified: "tool-calls" as const, raw: "tool-calls" as const },
    usage: USAGE,
    warnings: [],
  });
  return new MockLanguageModelV3({
    doGenerate: async () => {
      i += 1;
      if (i === 1) return tool("searchResources", { keyword: "show" });
      if (i === 2) return tool("reportNoCoverage", { reason: "no candidates" });
      return { content: [{ type: "text" as const, text: "done" }], finishReason: { unified: "stop" as const, raw: "stop" as const }, usage: USAGE, warnings: [] };
    },
  });
}

/** Throws on any call — a model whose API is down, and a guard the no-op path
 *  must never invoke. */
function throwingModel() {
  return new MockLanguageModelV3({
    doGenerate: async () => {
      throw new Error("agent model unavailable");
    },
  });
}

function emptyProvider() {
  return new FakeResourceProvider({ keywordResults: {} });
}

function trackedFixture(suffix = "show") {
  const title: MediaTitle = {
    id: `title_${suffix}`,
    tmdbId: 1,
    type: "tv",
    title: `Show ${suffix}`,
    originalTitle: `Show ${suffix}`,
    year: 2026,
    aliases: [],
  };
  const season: TrackedSeason = {
    id: `season_${suffix}_1`,
    mediaTitleId: title.id,
    seasonNumber: 1,
    status: "active",
    qualityPreference: "4K",
    storageDirectoryId: `dir_${suffix}_s1`,
    totalEpisodes: 2,
    latestAiredEpisode: 2,
    latestAiredSource: "metadata",
  };
  return { title, season };
}

function verifiedFile(directoryId: string, id: string, code: string): VerifiedFile {
  return {
    id,
    storageDirectoryId: directoryId,
    name: `Show.${code}.mkv`,
    sizeBytes: 1_000_000_000,
    episodeCode: code,
    providerFileId: `provider_${id}`,
  };
}

async function seedTrackedSeason(input: {
  repository: InMemoryWorkflowRepository;
  title: MediaTitle;
  season: TrackedSeason;
  obtainedCodes: string[];
  accountId?: string;
}) {
  const files = input.obtainedCodes.map((code, index) =>
    verifiedFile(input.season.storageDirectoryId, `seed_${index}`, code),
  );
  const episodes = reconcileVerifiedFiles({
    season: input.season,
    episodes: createEpisodeStates({
      trackedSeasonId: input.season.id,
      seasonNumber: input.season.seasonNumber,
      totalEpisodes: input.season.totalEpisodes,
      latestAiredEpisode: input.season.latestAiredEpisode,
    }),
    files,
  });
  await input.repository.saveWorkflowRunSnapshot({
    ...(input.accountId ? { accountId: input.accountId } : {}),
    title: input.title,
    season: input.season,
    workflowRun: {
      id: `seed_${input.season.id}`,
      kind: "type2_init",
      status: "succeeded",
      trackedSeasonId: input.season.id,
      startedAt: fixedNow(),
      finishedAt: fixedNow(),
      auditEvents: [],
    },
    episodes,
    resourceSnapshots: [],
    decisions: [],
    transferAttempts: [],
    notifications: [],
  });
}

/**
 * Pre-create the canonical V2 directory tree (`Title (Year)/Season NN`) under
 * the category parent and seed the season directory with the files a previous
 * run already landed — the V2 workflow verify-or-creates this same tree and
 * syncs against it, ignoring the tracked season's stored storageDirectoryId.
 */
async function seedV2Season(
  storage: FakeStorageExecutor,
  title: MediaTitle,
  season: TrackedSeason,
  presentCodes: string[],
): Promise<string> {
  const showDir = await storage.createDirectory({ name: `${title.title} (${title.year})`, parentId: "library_root" });
  const seasonDir = await storage.createDirectory({
    name: `Season ${String(season.seasonNumber).padStart(2, "0")}`,
    parentId: showDir,
  });
  storage.seedDirectoryFiles(
    seasonDir,
    presentCodes.map((code, index) => verifiedFile(seasonDir, `present_${code}_${index}`, code)),
  );
  return seasonDir;
}

describe("runScheduledType3Monitoring (V2 engine)", () => {
  it("keeps 5/5 current across a long hiatus and acquires E06 when TMDB adds it", async () => {
    const repository = new InMemoryWorkflowRepository();
    let count = 5;
    let now = "2026-06-12T01:00:00Z";
    const metadataProvider = new TmdbMetadataProvider({
      readToken: "test",
      fetchJson: async url => url.includes("/season/") ? {
        season_number: 1, episodes: Array.from({ length: count }, (_, i) => ({
          episode_number: i + 1, air_date: i < 5 ? "2026-06-12" : "2026-08-05",
        })),
      } : {
        id: 42, name: "Show", original_name: "Show", first_air_date: "2026-06-12", status: "Returning Series",
        seasons: [{ season_number: 1, episode_count: count }],
        last_episode_to_air: { season_number: 1, episode_number: count },
      },
    });
    const syncSeasonMetadata = vi.fn(async () => {
      const target = await prepareTrackingTarget({ metadataProvider, tmdbId: 42, mediaType: "tv",
        seasonNumber: 1, now: new Date(now), qualityPreference: "4K", includeAirDates: true });
      return { ...target.season, airDates: target.airDates! };
    });
    const title = { ...trackedFixture().title, id: "tmdb_tv_42", tmdbId: 42, title: "Show" };
    const season = { ...trackedFixture().season, id: title.id + "_s1", mediaTitleId: title.id,
      totalEpisodes: 5, latestAiredEpisode: 5 };
    const held = ["S01E01", "S01E02", "S01E03", "S01E04", "S01E05"];
    await seedTrackedSeason({ repository, title, season, obtainedCodes: held });
    const storage = new FakeStorageExecutor({ transferOutcomes: {
      snapshot_1_candidate_1: { status: "succeeded", providerMessage: "ok", files: [verifiedFile("staging", "six", "S01E06")] },
    } });
    await seedV2Season(storage, title, season, held);
    const resourceProvider = new FakeResourceProvider({ keywordResults: {
      Show: [{ title: "Show S01E06", providerPayload: { url: "magnet:?xt=urn:btih:" + "a".repeat(40) } }],
    } });
    const patrol = (id: string, model: MockLanguageModelV3) => runScheduledType3Monitoring({
      repository, storage, resourceProvider, model, storageParentDirectoryId: "library_root",
      syncSeasonMetadata, now: () => now, createWorkflowRunId: () => id,
    });
    await patrol("caught_up", throwingModel());
    const first = await repository.getWorkflowRunSnapshot("caught_up");
    expect.soft(first?.season.status).toBe("active");
    expect.soft(first?.notifications).toMatchObject([{ kind: "already_current", report: { status: "airing", realMissing: [] } }]);
    now = "2026-08-04T16:00:00Z"; // Shanghai midnight, 54 days later.
    count = 6;
    const steps = [
      ["transferCandidate", { snapshotId: "s1", candidateId: "s1-1" }],
      ["moveToSeason", { moves: [{ season: 1, fileIds: ["six"] }] }],
      ["markObtained", { episodes: [{ code: "S01E06", videoFileIds: ["six"] }] }],
      ["finish", {}],
    ] as const;
    let i = 0;
    const model = new MockLanguageModelV3({ doGenerate: async () => {
      const step = steps[i++];
      return step ? {
        content: [{ type: "tool-call", toolCallId: "step" + i, toolName: step[0], input: JSON.stringify(step[1]) }],
        finishReason: { unified: "tool-calls", raw: "tool-calls" }, usage: USAGE, warnings: [],
      } : { content: [{ type: "text", text: "done" }], finishReason: { unified: "stop", raw: "stop" }, usage: USAGE, warnings: [] };
    } });
    expect(await patrol("resumed", model)).toMatchObject([{ status: "ran", workflowStatus: "succeeded" }]);
    expect(syncSeasonMetadata).toHaveBeenCalledTimes(2);
    const second = await repository.getWorkflowRunSnapshot("resumed");
    expect(second?.season).toMatchObject({ totalEpisodes: 6, latestAiredEpisode: 6, status: "active" });
    expect(second?.episodes[5]).toMatchObject({ episodeCode: "S01E06", obtained: true });
    expect(second?.notifications).toMatchObject([{ kind: "episodes_restored", report: { status: "airing", newlyObtained: ["E06"] } }]);
  });

  it("rechecks legacy completion sparingly, reopens across drives and preserves local bindings offline", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture("legacy");
    Object.assign(season, { id: title.id + "_s1", status: "completed" });
    await seedTrackedSeason({ repository, title, season, obtainedCodes: ["S01E01"] });
    const seed = (await repository.getWorkflowRunSnapshot("seed_" + season.id))!;
    await repository.saveWorkflowRunSnapshot({ ...seed, connectedStorageId: "other", season: { ...season, storageDirectoryId: "two" },
      workflowRun: { ...seed.workflowRun, id: "second_drive" },
      episodes: seed.episodes.map((ep, i) => ({ ...ep, obtained: i === 1, verifiedFileIds: i === 1 ? ["second"] : [] })),
    });
    let now = "2026-06-12T12:00:00Z";
    const syncSeasonMetadata = vi.fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ totalEpisodes: 2, latestAiredEpisode: 2, broadcastStatus: "ongoing" })
      .mockResolvedValue(null);
    const patrol = (id: string, paused = false) => runScheduledType3Monitoring({
      repository, resourceProvider: emptyProvider(), storage: new FakeStorageExecutor(), model: throwingModel(),
      storageParentDirectoryId: "library_root", now: () => now, createWorkflowRunId: () => id, syncSeasonMetadata,
      isPatrolPaused: () => paused,
    });
    expect(await patrol("paused", true)).toEqual([]);
    expect(syncSeasonMetadata).not.toHaveBeenCalled();
    expect(await patrol("offline")).toEqual([]);
    expect(await patrol("repeat")).toEqual([]);
    expect(syncSeasonMetadata).toHaveBeenCalledTimes(1);
    expect(await repository.listNotifications()).toEqual([]);
    now = "2026-06-20T12:00:00Z";
    expect(await patrol("recovered")).toMatchObject([{ status: "ran", workflowStatus: "succeeded" }]);
    now = "2026-06-20T14:00:00Z";
    expect(await patrol("offline_again")).toMatchObject([{ status: "ran", workflowStatus: "succeeded" }]);
    expect(syncSeasonMetadata).toHaveBeenCalledTimes(3);
    const drives = await repository.listAllTrackedSeasonStates();
    expect(drives).toHaveLength(2);
    for (const row of drives) {
      expect(row.season).toMatchObject({ status: "active", broadcastStatus: "ongoing" });
      expect(row.episodes.map(ep => ep.verifiedFileIds)).toEqual(row.connectedStorageId ? [[], ["second"]] : [["seed_0"], []]);
    }
    expect(await repository.listNotifications()).toMatchObject([{ kind: "already_current" }]);
  });

  it("only probes the last legacy season, skips confirmed endings and caps probes per day", async () => {
    const repository = new InMemoryWorkflowRepository();
    for (let i = 1; i <= 14; i++) {
      const { title, season } = trackedFixture(String(i));
      title.tmdbId = i;
      for (const n of [1, 2]) {
        const tracked: TrackedSeason = { ...season, id: title.id + "_s" + n, status: "completed", seasonNumber: n,
          ...(i === 1 && { broadcastStatus: "ended" }) };
        await seedTrackedSeason({ repository, title, season: tracked, obtainedCodes: [`S0${n}E01`, `S0${n}E02`] });
      }
    }
    const syncSeasonMetadata = vi.fn(async (_: { tmdbId: number; seasonNumber: number }) =>
      ({ totalEpisodes: 2, latestAiredEpisode: 2, broadcastStatus: "ended" as const }));
    const patrol = (now: string) => runScheduledType3Monitoring({
      repository, resourceProvider: emptyProvider(), storage: new FakeStorageExecutor(), model: throwingModel(),
      storageParentDirectoryId: "library_root", now: () => now, syncSeasonMetadata,
    });
    expect(await patrol("2026-06-12T15:59:00Z")).toEqual([]);
    const calls = syncSeasonMetadata.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThanOrEqual(6);
    expect(await patrol("2026-06-12T15:59:59Z")).toEqual([]);
    expect(syncSeasonMetadata).toHaveBeenCalledTimes(calls);
    expect(await patrol("2026-06-12T16:00:00Z")).toEqual([]);
    const ids = syncSeasonMetadata.mock.calls.map(([input]) => input.tmdbId);
    expect(new Set(ids).size).toBeGreaterThan(calls);
    expect(ids).not.toContain(1);
    expect(syncSeasonMetadata.mock.calls.every(([input]) => input.seasonNumber === 2)).toBe(true);
    expect(await repository.listNotifications()).toEqual([]);
  });

  it.each([["ongoing", 3], ["ended", 2]] as const)("respects a pause made during a legacy %s probe", async (broadcastStatus, count) => {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture("pause");
    season.status = "completed";
    await seedTrackedSeason({ repository, title, season, obtainedCodes: ["S01E01", "S01E02"] });
    let paused = false;
    const result = await runScheduledType3Monitoring({
      repository, resourceProvider: emptyProvider(), storage: new FakeStorageExecutor(), model: throwingModel(),
      storageParentDirectoryId: "library_root", now: fixedNow,
      isPatrolPaused: () => paused,
      syncSeasonMetadata: async () => {
        paused = true;
        return { totalEpisodes: count, latestAiredEpisode: count, broadcastStatus };
      },
    });
    expect(paused).toBe(true);
    expect(result).toEqual([]);
    expect((await repository.listAllTrackedSeasonStates())[0]?.season).toEqual(season);
  });

  it("skips fresh cached endings but probes an announced S2, stale data and expanded schedules", async () => {
    const repository = new InMemoryWorkflowRepository();
    for (const id of [1, 2, 3, 4]) {
      const { title, season } = trackedFixture("cached_" + id);
      title.tmdbId = id;
      Object.assign(season, { id: title.id + "_s1", status: "completed" });
      await seedTrackedSeason({ repository, title, season, obtainedCodes: ["S01E01", "S01E02"] });
      await repository.upsertTmdbEnrichment!({ tmdbKind: "tv", tmdbId: id, seasonNumber: 0,
        fetchedAt: id === 3 ? "2025-01-01T00:00:00Z" : fixedNow(),
        titleData: { status: id === 2 ? "Returning Series" : "Ended", people: [], genres: [], studios: [],
          seasonSummaries: [{ seasonNumber: 1, totalEpisodes: id === 4 ? 3 : 2, latestAiredEpisode: 2 },
            ...(id === 2 ? [{ seasonNumber: 2, totalEpisodes: 1, latestAiredEpisode: 0 }] : [])] },
      });
    }
    const syncSeasonMetadata = vi.fn(async ({ tmdbId }: { tmdbId: number }) => ({
      totalEpisodes: tmdbId === 4 ? 3 : 2, latestAiredEpisode: 2,
      broadcastStatus: tmdbId === 2 ? "ongoing" as const : "ended" as const,
    }));
    const outcomes = await runScheduledType3Monitoring({
      repository, resourceProvider: emptyProvider(), storage: new FakeStorageExecutor(), model: throwingModel(),
      storageParentDirectoryId: "library_root", now: () => "2026-06-12T01:00:00Z", syncSeasonMetadata,
    });
    expect(syncSeasonMetadata.mock.calls.map(([s]) => s.tmdbId).sort()).toEqual([2, 3, 4]);
    expect(outcomes).toMatchObject([
      { trackedSeasonId: "title_cached_2_s1", status: "ran" },
      { trackedSeasonId: "title_cached_4_s1", status: "ran" },
    ]);
    expect((await repository.getTrackedSeasonState("title_cached_2_s1"))?.season)
      .toMatchObject({ status: "active", broadcastStatus: "ongoing" });
    expect((await repository.listNotifications())[0]?.kind).toBe("already_current");
  });

  it.each([["ongoing", 3], ["ended", 2]] as const)("respects untracking during a legacy %s probe", async (broadcastStatus, count) => {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture("removed");
    season.status = "completed";
    await seedTrackedSeason({ repository, title, season, obtainedCodes: ["S01E01", "S01E02"] });
    const result = await runScheduledType3Monitoring({
      repository, resourceProvider: emptyProvider(), storage: new FakeStorageExecutor(), model: throwingModel(),
      storageParentDirectoryId: "library_root", now: fixedNow,
      syncSeasonMetadata: async () => {
        await repository.untrackTitle(title.tmdbId, { accountId: "acct_default", connectedStorageId: null }, "tv");
        return { totalEpisodes: count, latestAiredEpisode: count, broadcastStatus };
      },
    });
    expect(result).toMatchObject(broadcastStatus === "ongoing" ? [{ status: "skipped_untracked" }] : []);
    expect(await repository.listAllTrackedSeasonStates()).toEqual([]);
  });

  it("returns an empty outcome list when nothing is tracked", async () => {
    const outcomes = await runScheduledType3Monitoring({
      repository: new InMemoryWorkflowRepository(),
      resourceProvider: emptyProvider(),
      storage: new FakeStorageExecutor(),
      model: throwingModel(),
      storageParentDirectoryId: "library_root",
      now: fixedNow,
    });

    expect(outcomes).toEqual([]);
  });

  it("detects a real gap, runs the agent over the sandbox, and persists a type3_monitor run", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture();
    await seedTrackedSeason({ repository, title, season, obtainedCodes: ["S01E01", "S01E02"] });
    const storage = new FakeStorageExecutor();
    await seedV2Season(storage, title, season, ["S01E01"]); // external mutation: E02 gone

    const outcomes = await runScheduledType3Monitoring({
      repository,
      resourceProvider: emptyProvider(),
      storage,
      model: noCoverageModel(),
      storageParentDirectoryId: "library_root",
      now: fixedNow,
      createWorkflowRunId: () => "run_sched_type3",
    });

    expect(outcomes[0]).toMatchObject({ trackedSeasonId: season.id, status: "ran", workflowRunId: "run_sched_type3" });
    const saved = await repository.getWorkflowRunSnapshot("run_sched_type3");
    expect(saved?.workflowRun.kind).toBe("type3_monitor");
  });

  it("keeps a first zero-delta completion notice when the optional history lookup is unavailable", async () => {
    const repository = new InMemoryWorkflowRepository();
    Object.assign(repository, { hasSeasonCompletionNotification: undefined });
    const { title, season } = trackedFixture("first-completion");
    await seedTrackedSeason({ repository, title, season, obtainedCodes: ["S01E01", "S01E02"] });
    const storage = new FakeStorageExecutor();
    await seedV2Season(storage, title, season, ["S01E01", "S01E02"]);

    const outcomes = await runScheduledType3Monitoring({
      repository,
      resourceProvider: emptyProvider(),
      storage,
      model: throwingModel(),
      storageParentDirectoryId: "library_root",
      now: fixedNow,
      createWorkflowRunId: () => "run_first_completion",
    });

    expect(outcomes).toHaveLength(1);
    const saved = await repository.getWorkflowRunSnapshot("run_first_completion");
    expect(saved?.season.status).toBe("completed");
    expect(saved?.notifications.map((notification) => notification.kind)).toEqual(["tracking_completed"]);
  });

  it("reserves nothing once mayStartRun says no, even if it said yes when the sweep began", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture();
    await seedTrackedSeason({ repository, title, season, obtainedCodes: ["S01E01", "S01E02"] });
    const storage = new FakeStorageExecutor();
    await seedV2Season(storage, title, season, ["S01E01"]);
    // The hold is taken while the sweep is still setting up: only the check right
    // before the reservation sees it.
    let calls = 0;
    const outcomes = await runScheduledType3Monitoring({
      repository,
      resourceProvider: emptyProvider(),
      storage,
      model: noCoverageModel(),
      storageParentDirectoryId: "library_root",
      now: fixedNow,
      createWorkflowRunId: () => "run_held_patrol",
      mayStartRun: () => {
        calls += 1;
        return false;
      },
    });

    expect(calls).toBeGreaterThan(0);
    expect(outcomes).toEqual([{ trackedSeasonId: season.id, status: "skipped_active" }]);
    expect(await repository.getWorkflowRunSnapshot("run_held_patrol")).toBeNull();
  });

  it("persists staging_leaked on the FAILED type3 run when the agent dies and the staging dir survives cleanup", async () => {
    // The patrol's inline catch builds the failed run's audit events by hand; a
    // leak carried on the error must land there too (Copilot #260 r1).
    class SilentNoopDeleteExecutor extends FakeStorageExecutor {
      override async removeDirectory(): Promise<{ removed: boolean }> {
        return { removed: true };
      }
    }
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture();
    // 实有 = the DB marks: E01 only → E02 is a real gap → the agent runs → it throws.
    await seedTrackedSeason({ repository, title, season, obtainedCodes: ["S01E01"] });
    const storage = new SilentNoopDeleteExecutor();
    await seedV2Season(storage, title, season, ["S01E01"]);

    const outcomes = await runScheduledType3Monitoring({
      repository,
      resourceProvider: emptyProvider(),
      storage,
      model: throwingModel(),
      storageParentDirectoryId: "library_root",
      now: fixedNow,
      createWorkflowRunId: () => "run_leak_type3",
    });

    expect(outcomes[0]).toMatchObject({ status: "failed", workflowRunId: "run_leak_type3" });
    const saved = await repository.getWorkflowRunSnapshot("run_leak_type3");
    expect(saved?.workflowRun.status).toBe("failed");
    const leak = saved?.workflowRun.auditEvents.find((event) => event.type === "staging_leaked");
    expect(leak).toBeDefined();
    expect(String(leak?.data?.stagingDirectoryId)).toContain("staging-run_leak_type3");
    expect(leak?.data?.showDirectoryId).toBeTruthy(); // same shape as the success path
  });

  it("syncs against fresh TMDB metadata so episodes that aired after tracking began become the need", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { title } = trackedFixture("airing");
    const season: TrackedSeason = { ...trackedFixture("airing").season, totalEpisodes: 4, latestAiredEpisode: 2 };
    const accountId = "acct_season_owner";
    await seedTrackedSeason({ repository, title, season, accountId, obtainedCodes: ["S01E01", "S01E02"] });
    const storage = new FakeStorageExecutor();
    await seedV2Season(storage, title, season, ["S01E01", "S01E02"]);

    // TMDB now reports episode 4 as the latest aired.
    const syncSeasonMetadata = vi.fn(async () => ({ latestAiredEpisode: 4, totalEpisodes: 4 }));
    const outcomes = await runScheduledType3Monitoring({
      repository,
      resourceProvider: emptyProvider(),
      storage,
      model: noCoverageModel(),
      storageParentDirectoryId: "library_root",
      now: fixedNow,
      createWorkflowRunId: () => "run_sync_type3",
      syncSeasonMetadata,
    });

    expect(syncSeasonMetadata).toHaveBeenCalledExactlyOnceWith({ tmdbId: title.tmdbId, seasonNumber: season.seasonNumber, accountId });
    expect(outcomes[0]).toMatchObject({ trackedSeasonId: season.id, status: "ran" });
    const saved = await repository.getWorkflowRunSnapshot("run_sync_type3", accountId);
    // The sync refreshed the season's aired cursor so E03/E04 became the need.
    expect(saved?.season.latestAiredEpisode).toBe(4);
  });

  it("heals an inflated season before patrol and never invokes the agent", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { title } = trackedFixture("inflated");
    const season: TrackedSeason = {
      ...trackedFixture("inflated").season,
      id: `${title.id}_s1`,
      mediaTitleId: title.id,
      totalEpisodes: 14,
      latestAiredEpisode: 14,
    };
    await seedTrackedSeason({ repository, title, season, obtainedCodes: ["S01E01"] });
    const storage = new FakeStorageExecutor();
    await seedV2Season(storage, title, season, ["S01E01"]);

    const outcomes = await runScheduledType3Monitoring({
      repository,
      resourceProvider: emptyProvider(),
      storage,
      model: throwingModel(),
      storageParentDirectoryId: "library_root",
      now: () => "2026-06-12T00:00:01.000Z",
      createWorkflowRunId: () => "run_heal_type3",
      syncSeasonMetadata: async () => ({ latestAiredEpisode: 1, totalEpisodes: 14 }),
    });

    expect(outcomes).toEqual([
      { trackedSeasonId: season.id, status: "ran", workflowRunId: "run_heal_type3", workflowStatus: "succeeded" },
    ]);
    const saved = await repository.getWorkflowRunSnapshot("run_heal_type3");
    expect(saved?.season.latestAiredEpisode).toBe(1);
    const persisted = (await repository.listAllTrackedSeasonStates()).find((state) => state.season.id === season.id);
    expect(persisted?.season.latestAiredEpisode).toBe(1);
    expect(persisted?.episodes.find((episode) => episode.episodeCode === "S01E02")).toMatchObject({
      airStatus: "unaired",
      obtained: false,
    });
    const patrol = (await repository.listNotifications()).find(
      (notification) => notification.workflowRunId === "run_heal_type3",
    );
    expect(patrol?.kind).toBe("already_current");
  });

  it("warns when metadata sync fails and continues with the stored counts", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { title } = trackedFixture("sync-error");
    const season: TrackedSeason = {
      ...trackedFixture("sync-error").season,
      totalEpisodes: 4,
      latestAiredEpisode: 2,
    };
    await seedTrackedSeason({ repository, title, season, obtainedCodes: ["S01E01", "S01E02"] });
    const storage = new FakeStorageExecutor();
    await seedV2Season(storage, title, season, ["S01E01", "S01E02"]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const outcomes = await runScheduledType3Monitoring({
        repository,
        resourceProvider: emptyProvider(),
        storage,
        model: throwingModel(),
        storageParentDirectoryId: "library_root",
        now: fixedNow,
        createWorkflowRunId: () => "run_sync_error_type3",
        syncSeasonMetadata: async () => {
          throw new Error("TMDB metadata unavailable");
        },
      });

      expect(outcomes[0]).toMatchObject({ status: "ran", workflowRunId: "run_sync_error_type3" });
      const saved = await repository.getWorkflowRunSnapshot("run_sync_error_type3");
      expect(saved?.season).toMatchObject({ totalEpisodes: 4, latestAiredEpisode: 2 });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("tmdbId=1"));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("season=1"));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("TMDB metadata unavailable"));
    } finally {
      warn.mockRestore();
    }
  });

  it("records a no-op run when a tracked season is already current — the agent model is never invoked", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture();
    await seedTrackedSeason({ repository, title, season, obtainedCodes: ["S01E01", "S01E02"] });
    const storage = new FakeStorageExecutor();
    await seedV2Season(storage, title, season, ["S01E01", "S01E02"]); // all aired present

    const outcomes = await runScheduledType3Monitoring({
      repository,
      resourceProvider: emptyProvider(),
      storage,
      model: throwingModel(), // must NOT be invoked on a no-op
      storageParentDirectoryId: "library_root",
      now: fixedNow,
      createWorkflowRunId: () => "run_noop_type3",
    });

    expect(outcomes).toEqual([
      { trackedSeasonId: season.id, status: "ran", workflowRunId: "run_noop_type3", workflowStatus: "succeeded" },
    ]);
  });

  it.each([true, false])("prefers a fresh postponement and recovers missing schedule rows offline (live=%s)", async live => {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture("postponed");
    Object.assign(season, { id: title.id + "_s1", totalEpisodes: live ? 3 : 2, latestAiredEpisode: live ? 3 : 1 });
    await seedTrackedSeason({ repository, title, season, obtainedCodes: ["S01E01", "S01E02"] });
    const initial = (await repository.getWorkflowRunSnapshot("seed_" + season.id))!;
    initial.episodes[1]!.airDate = "bogus";
    if (live) initial.episodes[2]!.airDate = "2026-06-10";
    await repository.saveWorkflowRunSnapshot(initial);
    await repository.upsertTmdbEnrichment!({ tmdbKind: "tv", tmdbId: title.tmdbId, seasonNumber: 1, fetchedAt: fixedNow(),
      seasonData: { seasonNumber: 1, name: "S1", overview: "", airDate: null, posterPath: null,
        episodes: [2, 3].map(episodeNumber => ({ episodeNumber, name: "", overview: "", airDate: "2026-06-10",
          runtimeMinutes: null, stillPath: null, voteAverage: null })) } });
    const storage = new FakeStorageExecutor();
    await seedV2Season(storage, title, season, ["S01E01", "S01E02"]);
    await runScheduledType3Monitoring({
      repository, resourceProvider: emptyProvider(), storage, model: live ? throwingModel() : noCoverageModel(),
      storageParentDirectoryId: "library_root", now: fixedNow, createWorkflowRunId: () => "postpone",
      syncSeasonMetadata: async () => live ? { latestAiredEpisode: 2, totalEpisodes: 3, airDates: new Map([[3, "2026-07-01"]]) } : null,
    });
    const saved = await repository.getWorkflowRunSnapshot("postpone");
    expect(saved?.season).toMatchObject({ totalEpisodes: 3, latestAiredEpisode: live ? 2 : 3 });
    if (!live) expect(saved?.episodes[1]?.airDate).toBe("2026-06-10");
    if (live) {
      expect(saved?.episodes[2]?.airDate).toBe("2026-07-01");
      await runScheduledType3Monitoring({ repository, resourceProvider: emptyProvider(), storage, model: throwingModel(),
        storageParentDirectoryId: "library_root", now: fixedNow, createWorkflowRunId: () => "offline" });
      expect((await repository.getWorkflowRunSnapshot("offline"))?.season.latestAiredEpisode).toBe(2);
    }
  });

  it.each([false, true])("does not acquire or announce a postponed gap when the following episode aired (sparse=%s)", async sparse => {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture("gap");
    Object.assign(season, { id: title.id + "_s1", totalEpisodes: 4, latestAiredEpisode: 3 });
    await seedTrackedSeason({ repository, title, season, obtainedCodes: ["S01E01", "S01E03"] });
    const initial = (await repository.getWorkflowRunSnapshot("seed_" + season.id))!;
    initial.episodes[1]!.airDate = "2026-07-01";
    initial.episodes[2]!.airDate = "2026-06-10";
    if (sparse) initial.episodes.splice(1, 1);
    await repository.saveWorkflowRunSnapshot(initial);
    const storage = new FakeStorageExecutor();
    await seedV2Season(storage, title, season, ["S01E01", "S01E03"]);
    const result = await runScheduledType3Monitoring({ repository, resourceProvider: emptyProvider(), storage,
      syncSeasonMetadata: async () => sparse ? { latestAiredEpisode: 3, totalEpisodes: 4, airDates: new Map([[2, "2026-07-01"]]) } : null,
      model: throwingModel(), storageParentDirectoryId: "library_root", now: fixedNow, createWorkflowRunId: () => "gap" });
    expect(result).toMatchObject([{ status: "ran", workflowStatus: "succeeded" }]);
    expect((await repository.listNotifications())[0]).toMatchObject({ kind: "already_current", report: { realMissing: [] } });
  });

  it("does not turn a sparse dated E03 into an undated E02 acquisition on the next patrol", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture("sparse");
    Object.assign(season, { id: title.id + "_s1", totalEpisodes: 4, latestAiredEpisode: 1 });
    const held = ["S01E01", "S01E03"];
    await seedTrackedSeason({ repository, title, season, obtainedCodes: held });
    const initial = (await repository.getWorkflowRunSnapshot("seed_" + season.id))!;
    initial.episodes[2]!.airDate = "2026-06-10";
    await repository.saveWorkflowRunSnapshot(initial);
    const storage = new FakeStorageExecutor();
    await seedV2Season(storage, title, season, held);
    for (const id of ["one", "two"]) {
      const result = await runScheduledType3Monitoring({ repository, resourceProvider: emptyProvider(), storage,
        model: throwingModel(), storageParentDirectoryId: "library_root",
        now: () => id === "one" ? "2026-06-12T00:01:00Z" : "2026-06-12T00:02:00Z", createWorkflowRunId: () => id });
      expect(result).toMatchObject([{ status: "ran", workflowStatus: "succeeded" }]);
      const snapshot = await repository.getWorkflowRunSnapshot(id);
      expect(snapshot?.season.latestAiredEpisode).toBe(3);
      expect(snapshot?.episodes[1]?.airStatus).toBe("unaired");
    }
    expect(await repository.listNotifications()).toHaveLength(1);
  });

  it("keeps a live advance over older enrichment when the next patrol is offline", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture("earlier");
    Object.assign(season, { id: title.id + "_s1", totalEpisodes: 3, latestAiredEpisode: 1 });
    const held = ["S01E01", "S01E02"];
    await seedTrackedSeason({ repository, title, season, obtainedCodes: held });
    await repository.upsertTmdbEnrichment!({ tmdbKind: "tv", tmdbId: title.tmdbId, seasonNumber: 1, fetchedAt: "2026-06-01T00:00:00Z",
      seasonData: { seasonNumber: 1, name: "S1", overview: "", airDate: null, posterPath: null, episodes: [
        { episodeNumber: 2, name: "", overview: "", airDate: "2026-07-01", runtimeMinutes: null, stillPath: null, voteAverage: null },
      ] } });
    const storage = new FakeStorageExecutor();
    await seedV2Season(storage, title, season, held);
    for (const id of ["online", "offline"]) {
      await runScheduledType3Monitoring({ repository, resourceProvider: emptyProvider(), storage, model: throwingModel(),
        storageParentDirectoryId: "library_root",
        now: () => id === "online" ? "2026-06-12T00:01:00Z" : "2026-06-12T00:02:00Z", createWorkflowRunId: () => id,
        syncSeasonMetadata: async () => id === "online" ? { latestAiredEpisode: 2, totalEpisodes: 3, airDates: new Map([[2, "2026-06-10"]]) } : null });
      const saved = await repository.getWorkflowRunSnapshot(id);
      expect(saved?.episodes[1]).toMatchObject({ airDate: "2026-06-10", airStatus: "aired" });
    }
  });

  it("keeps a known air date when a live summary falls without a new date", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture("lag");
    Object.assign(season, { id: title.id + "_s1", totalEpisodes: 3, latestAiredEpisode: 2 });
    const held = ["S01E01", "S01E02"];
    await seedTrackedSeason({ repository, title, season, obtainedCodes: held });
    const initial = (await repository.getWorkflowRunSnapshot("seed_" + season.id))!;
    initial.episodes[1]!.airDate = "2026-06-10";
    await repository.saveWorkflowRunSnapshot(initial);
    const storage = new FakeStorageExecutor();
    await seedV2Season(storage, title, season, held);
    for (const id of ["one", "two"]) {
      await runScheduledType3Monitoring({ repository, resourceProvider: emptyProvider(), storage, model: throwingModel(),
        storageParentDirectoryId: "library_root", createWorkflowRunId: () => id,
        now: () => id === "one" ? "2026-06-12T00:01:00Z" : "2026-06-12T00:02:00Z",
        syncSeasonMetadata: async () => ({ latestAiredEpisode: 1, totalEpisodes: 3 }) });
      const saved = await repository.getWorkflowRunSnapshot(id);
      expect(saved?.episodes[1]).toMatchObject({ airDate: "2026-06-10", airStatus: "aired" });
      expect(saved?.season).toMatchObject({ latestAiredEpisode: 2, summaryAiredEpisode: 1 });
    }
    expect(await repository.listNotifications()).toHaveLength(1);
  });

  it("keeps one receipt across three unchanged 心诉 patrols and publishes a changed broadcast", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture("xinsu");
    Object.assign(title, { tmdbId: 279405, title: "心诉" });
    Object.assign(season, { id: title.id + "_s1", totalEpisodes: 30, latestAiredEpisode: 20 });
    const held = Array.from({ length: 23 }, (_, i) => "S01E" + String(i + 1).padStart(2, "0"));
    await seedTrackedSeason({ repository, title, season, obtainedCodes: held });
    const initial = (await repository.getWorkflowRunSnapshot("seed_" + season.id))!;
    initial.episodes[20]!.airDate = "2026-12-27";
    initial.episodes[21]!.airDate = "2026-12-28";
    initial.episodes[22]!.airDate = "2026-12-29";
    await repository.saveWorkflowRunSnapshot(initial);
    const storage = new FakeStorageExecutor();
    await seedV2Season(storage, title, season, held);
    const patrol = (time: string) => runScheduledType3Monitoring({
      repository, resourceProvider: emptyProvider(), storage, model: throwingModel(),
      storageParentDirectoryId: "library_root", now: () => time, createWorkflowRunId: () => "run_" + time,
    });
    for (const minute of [2, 4, 5]) {
      const time = "2026-12-27T22:0" + minute + ":00Z";
      expect(await patrol(time)).toMatchObject([{ status: "ran" }]);
      const saved = await repository.getWorkflowRunSnapshot("run_" + time);
      expect(saved?.season.latestAiredEpisode).toBe(22);
      expect(saved?.episodes[21]).toMatchObject({ airDate: "2026-12-28", airStatus: "aired", metadataStatus: "confirmed" });
      expect(saved?.episodes[22]).toMatchObject({ airDate: "2026-12-29", metadataStatus: "provider_ahead" });
    }
    const notices = await repository.listNotifications();
    expect(notices).toHaveLength(1);
    expect(notices[0]?.body).toContain("资源超前");
    await patrol("2026-12-28T16:00:00Z");
    const updated = await repository.listNotifications();
    expect(updated).toHaveLength(2);
    expect(updated[0]?.body).toContain("最新第 23 集");
    expect(updated[0]?.body).not.toContain("资源超前");
  });

  it("does not repeat identical already_current rows for five titles on retries", async () => {
    const repository = new InMemoryWorkflowRepository();
    const storage = new FakeStorageExecutor();
    for (let i = 0; i < 5; i++) {
      const { title, season } = trackedFixture("retry" + i);
      title.tmdbId = 279405 + i;
      Object.assign(season, { id: title.id + "_s1", totalEpisodes: 3 });
      await seedTrackedSeason({ repository, title, season, obtainedCodes: ["S01E01", "S01E02"] });
      await seedV2Season(storage, title, season, ["S01E01", "S01E02"]);
    }
    for (let i = 0; i < 3; i++) {
      const results = await runScheduledType3Monitoring({
        repository, resourceProvider: emptyProvider(), storage, model: throwingModel(),
        storageParentDirectoryId: "library_root", now: fixedNow,
      });
      expect(results).toHaveLength(5);
      expect(results.every(r => r.status === "ran")).toBe(true);
    }
    expect((await repository.listNotifications()).filter(n => n.kind === "already_current")).toHaveLength(5);
  });

  it("no-op patrol of a still-airing season persists an already_current notification (routine, folds in UI)", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture();
    // Still airing: 2 of 3 episodes aired, both already obtained — nothing to do.
    season.totalEpisodes = 3;
    season.latestAiredEpisode = 2;
    await seedTrackedSeason({ repository, title, season, obtainedCodes: ["S01E01", "S01E02"] });
    const storage = new FakeStorageExecutor();
    await seedV2Season(storage, title, season, ["S01E01", "S01E02"]);

    await runScheduledType3Monitoring({
      repository,
      resourceProvider: emptyProvider(),
      storage,
      model: throwingModel(), // no gap → the agent must never be invoked
      storageParentDirectoryId: "library_root",
      now: fixedNow,
      createWorkflowRunId: () => "run_airing_noop",
    });

    const notifications = await repository.listNotifications();
    const patrol = notifications.filter((notification) => notification.workflowRunId === "run_airing_noop");
    expect(patrol).toHaveLength(1);
    expect(patrol[0]!.kind).toBe("already_current");
    expect(patrol[0]!.trigger).toBe("scheduled");
    expect(patrol[0]!.report?.status).toBe("airing");
  });

  it("skips a season that already has an active workflow run", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture();
    await seedTrackedSeason({ repository, title, season, obtainedCodes: [] });
    await repository.saveWorkflowRunSnapshot({
      title,
      season,
      workflowRun: {
        id: "active_run",
        kind: "type3_monitor",
        status: "running",
        trackedSeasonId: season.id,
        startedAt: fixedNow(),
        finishedAt: null,
        auditEvents: [],
      },
      episodes: createEpisodeStates({
        trackedSeasonId: season.id,
        seasonNumber: season.seasonNumber,
        totalEpisodes: season.totalEpisodes,
        latestAiredEpisode: season.latestAiredEpisode,
      }),
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });

    const outcomes = await runScheduledType3Monitoring({
      repository,
      resourceProvider: emptyProvider(),
      storage: new FakeStorageExecutor(),
      model: throwingModel(),
      storageParentDirectoryId: "library_root",
      now: fixedNow,
    });

    expect(outcomes).toEqual([{ trackedSeasonId: season.id, status: "skipped_active" }]);
  });

  it("patrols a tracked-but-unobtained movie by dispatching the movie agent (by title.type)", async () => {
    const repository = new InMemoryWorkflowRepository();
    const movie: MediaTitle = {
      id: "tmdb_movie_872585",
      tmdbId: 872585,
      type: "movie",
      title: "奥本海默",
      originalTitle: "Oppenheimer",
      year: 2023,
      aliases: ["Oppenheimer"],
    };
    // A movie tracked via 获取 that found no resource (已上映无源): one unobtained
    // anchor episode, season status completed (movie convention).
    await repository.saveWorkflowRunSnapshot({
      title: movie,
      season: {
        id: `${movie.id}_movie`,
        mediaTitleId: movie.id,
        seasonNumber: 1,
        status: "completed",
        qualityPreference: "4K",
        storageDirectoryId: "",
        totalEpisodes: 1,
        latestAiredEpisode: 1,
        latestAiredSource: "manual",
      },
      workflowRun: {
        id: "seed_movie",
        kind: "movie_init",
        status: "no_coverage",
        trackedSeasonId: `${movie.id}_movie`,
        startedAt: fixedNow(),
        finishedAt: fixedNow(),
        auditEvents: [],
      },
      episodes: createEpisodeStates({ trackedSeasonId: `${movie.id}_movie`, seasonNumber: 1, totalEpisodes: 1, latestAiredEpisode: 1 }),
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });

    const outcomes = await runScheduledType3Monitoring({
      repository,
      resourceProvider: emptyProvider(),
      storage: new FakeStorageExecutor(),
      model: noCoverageModel(),
      storageParentDirectoryId: "tv_root",
      moviesParentDirectoryId: "movies_root",
      now: fixedNow,
      createWorkflowRunId: () => "run_movie_patrol",
    });

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ trackedSeasonId: `${movie.id}_movie`, status: "ran", workflowRunId: "run_movie_patrol" });
    const saved = await repository.getWorkflowRunSnapshot("run_movie_patrol");
    expect(saved?.workflowRun.kind).toBe("movie_init");
    // Like the shows it patrols, the film reports into the daily digest instead of
    // pushing on its own every sweep, and still reads as not found (not 已是最新).
    expect(saved?.notifications.map((notification) => [notification.kind, notification.trigger])).toEqual([
      ["no_coverage", "scheduled"],
    ]);

    const held = await runScheduledType3Monitoring({
      repository,
      resourceProvider: emptyProvider(),
      storage: new FakeStorageExecutor(),
      model: noCoverageModel(),
      storageParentDirectoryId: "tv_root",
      moviesParentDirectoryId: "movies_root",
      now: fixedNow,
      createWorkflowRunId: () => "run_movie_held",
      mayStartRun: () => false,
    });
    expect(held).toEqual([{ trackedSeasonId: `${movie.id}_movie`, status: "skipped_active" }]);
    expect(await repository.getWorkflowRunSnapshot("run_movie_held")).toBeNull();
  });

  it("a movie patrol is skipped_active when a replace_request for the film is reserved after the sweep's filter", async () => {
    const repository = new InMemoryWorkflowRepository();
    const movie: MediaTitle = {
      id: "tmdb_movie_872585", tmdbId: 872585, type: "movie", title: "奥本海默", originalTitle: "Oppenheimer", year: 2023, aliases: [],
    };
    const season = {
      id: `${movie.id}_movie`, mediaTitleId: movie.id, seasonNumber: 1, status: "completed" as const, qualityPreference: "4K" as const,
      storageDirectoryId: "", totalEpisodes: 1, latestAiredEpisode: 1, latestAiredSource: "manual" as const,
    };
    const episodes = createEpisodeStates({ trackedSeasonId: season.id, seasonNumber: 1, totalEpisodes: 1, latestAiredEpisode: 1 });
    const empty = { resourceSnapshots: [], decisions: [], transferAttempts: [], notifications: [] };
    await repository.saveWorkflowRunSnapshot({
      title: movie, season, episodes, ...empty,
      workflowRun: { id: "seed_movie", kind: "movie_init", status: "no_coverage", trackedSeasonId: season.id, startedAt: fixedNow(), finishedAt: fixedNow(), auditEvents: [] },
    });
    const reserve = repository.reserveWorkflowRun.bind(repository);
    repository.reserveWorkflowRun = async (input) => {
      if (input.workflowRun.kind === "movie_init") {
        await reserve({
          title: movie, season, episodes, ...empty, blockIfTitleHasActiveRun: true,
          workflowRun: { id: "run_replace_late", kind: "replace_request", status: "queued", trackedSeasonId: season.id, startedAt: fixedNow(), finishedAt: null, auditEvents: [] },
        });
      }
      return reserve(input);
    };

    const outcomes = await runScheduledType3Monitoring({
      repository,
      resourceProvider: emptyProvider(),
      storage: new FakeStorageExecutor(),
      model: noCoverageModel(),
      storageParentDirectoryId: "tv_root",
      moviesParentDirectoryId: "movies_root",
      now: fixedNow,
      createWorkflowRunId: () => "run_movie_patrol",
    });

    expect(outcomes).toEqual([{ trackedSeasonId: season.id, status: "skipped_active" }]);
    expect(await repository.getWorkflowRunSnapshot("run_movie_patrol")).toBeNull();
  });

  it("a movie patrol is skipped_active when a staging_recovery for the film is reserved after the sweep's filter", async () => {
    const repository = new InMemoryWorkflowRepository();
    const movie: MediaTitle = {
      id: "tmdb_movie_872585", tmdbId: 872585, type: "movie", title: "奥本海默", originalTitle: "Oppenheimer", year: 2023, aliases: [],
    };
    const season = {
      id: `${movie.id}_movie`, mediaTitleId: movie.id, seasonNumber: 1, status: "completed" as const, qualityPreference: "4K" as const,
      storageDirectoryId: "", totalEpisodes: 1, latestAiredEpisode: 1, latestAiredSource: "manual" as const,
    };
    const episodes = createEpisodeStates({ trackedSeasonId: season.id, seasonNumber: 1, totalEpisodes: 1, latestAiredEpisode: 1 });
    const empty = { resourceSnapshots: [], decisions: [], transferAttempts: [], notifications: [] };
    await repository.saveWorkflowRunSnapshot({
      title: movie, season, episodes, ...empty,
      workflowRun: { id: "seed_movie", kind: "movie_init", status: "no_coverage", trackedSeasonId: season.id, startedAt: fixedNow(), finishedAt: fixedNow(), auditEvents: [] },
    });
    const reserve = repository.reserveWorkflowRun.bind(repository);
    repository.reserveWorkflowRun = async (input) => {
      if (input.workflowRun.kind === "movie_init") {
        await reserve({
          title: movie, season, episodes, ...empty,
          workflowRun: {
            id: "run_recovery_late",
            kind: "staging_recovery",
            status: "queued",
            trackedSeasonId: season.id,
            startedAt: fixedNow(),
            finishedAt: null,
            auditEvents: [
              {
                type: "staging_recovery_queued",
                message: "queued",
                data: { stagingDirectoryId: "stg-film", showDirectoryId: "film-dir", seasonNumbers: [1] },
              },
            ],
          },
        });
      }
      return reserve(input);
    };

    const outcomes = await runScheduledType3Monitoring({
      repository,
      resourceProvider: emptyProvider(),
      storage: new FakeStorageExecutor(),
      model: noCoverageModel(),
      storageParentDirectoryId: "tv_root",
      moviesParentDirectoryId: "movies_root",
      now: fixedNow,
      createWorkflowRunId: () => "run_movie_patrol",
    });

    expect(outcomes).toEqual([{ trackedSeasonId: season.id, status: "skipped_active" }]);
    expect(await repository.getWorkflowRunSnapshot("run_movie_patrol")).toBeNull();
    expect((await repository.listActiveWorkflowRuns()).map((run) => run.workflowRun.id)).toEqual(["run_recovery_late"]);
  });

  it("a show untracked after the sweep read it (before its patrol reservation) stays untracked: the patrol skips it", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture();
    // E02 is a real gap, so the patrol would run the agent.
    await seedTrackedSeason({ repository, title, season, obtainedCodes: ["S01E01"] });
    const untracked: unknown[] = [];
    const reserve = repository.reserveWorkflowRun.bind(repository);
    repository.reserveWorkflowRun = async (input) => {
      if (input.workflowRun.kind === "type3_monitor") {
        // The user untracks it while the sweep resolves the drive and syncs TMDB.
        untracked.push(await repository.untrackTitle(title.tmdbId, { accountId: "acct_default", connectedStorageId: null }, "tv"));
      }
      return reserve(input);
    };

    const outcomes = await runScheduledType3Monitoring({
      repository,
      resourceProvider: emptyProvider(),
      storage: new FakeStorageExecutor(),
      model: throwingModel(),
      storageParentDirectoryId: "library_root",
      now: fixedNow,
      createWorkflowRunId: () => "run_patrol_untracked",
    });

    expect(untracked).toEqual([{ status: "untracked", removedSeasons: 1 }]);
    expect(outcomes).toEqual([{ trackedSeasonId: season.id, status: "skipped_untracked" }]);
    expect(await repository.listAllTrackedSeasonStates()).toEqual([]);
    expect(await repository.getWorkflowRunSnapshot("run_patrol_untracked")).toBeNull();
  });

  it("a film untracked after the sweep read it (before its patrol reservation) stays untracked: the patrol skips it", async () => {
    const repository = new InMemoryWorkflowRepository();
    const movie: MediaTitle = {
      id: "tmdb_movie_872585", tmdbId: 872585, type: "movie", title: "奥本海默", originalTitle: "Oppenheimer", year: 2023, aliases: [],
    };
    const season = {
      id: `${movie.id}_movie`, mediaTitleId: movie.id, seasonNumber: 1, status: "completed" as const, qualityPreference: "4K" as const,
      storageDirectoryId: "", totalEpisodes: 1, latestAiredEpisode: 1, latestAiredSource: "manual" as const,
    };
    await repository.saveWorkflowRunSnapshot({
      title: movie,
      season,
      episodes: createEpisodeStates({ trackedSeasonId: season.id, seasonNumber: 1, totalEpisodes: 1, latestAiredEpisode: 1 }),
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
      workflowRun: { id: "seed_movie", kind: "movie_init", status: "no_coverage", trackedSeasonId: season.id, startedAt: fixedNow(), finishedAt: fixedNow(), auditEvents: [] },
    });
    const untracked: unknown[] = [];
    const reserve = repository.reserveWorkflowRun.bind(repository);
    repository.reserveWorkflowRun = async (input) => {
      if (input.workflowRun.kind === "movie_init") {
        untracked.push(await repository.untrackTitle(movie.tmdbId, { accountId: "acct_default", connectedStorageId: null }, "movie"));
      }
      return reserve(input);
    };

    const outcomes = await runScheduledType3Monitoring({
      repository,
      resourceProvider: emptyProvider(),
      storage: new FakeStorageExecutor(),
      model: throwingModel(),
      storageParentDirectoryId: "tv_root",
      moviesParentDirectoryId: "movies_root",
      now: fixedNow,
      createWorkflowRunId: () => "run_movie_patrol_untracked",
    });

    expect(untracked).toEqual([{ status: "untracked", removedSeasons: 1 }]);
    expect(outcomes).toEqual([{ trackedSeasonId: season.id, status: "skipped_untracked" }]);
    expect(await repository.listAllTrackedSeasonStates()).toEqual([]);
    expect(await repository.getWorkflowRunSnapshot("run_movie_patrol_untracked")).toBeNull();
  });

  it("does NOT patrol a reserved film whose release date is still in the future (air-time gate)", async () => {
    const repository = new InMemoryWorkflowRepository();
    await reserveMovie({
      title: {
        id: "tmdb_movie_999",
        tmdbId: 999,
        type: "movie",
        title: "未上映大片",
        originalTitle: "Future Blockbuster",
        year: 2026,
        releaseDate: "2026-12-25", // after fixedNow (2026-06-12) → unreleased
        aliases: [],
      },
      repository,
      createWorkflowRunId: () => "run_reserved",
      now: fixedNow,
    });

    const outcomes = await runScheduledType3Monitoring({
      repository,
      resourceProvider: emptyProvider(),
      storage: new FakeStorageExecutor(),
      model: noCoverageModel(),
      storageParentDirectoryId: "tv_root",
      moviesParentDirectoryId: "movies_root",
      now: fixedNow,
      createWorkflowRunId: () => "run_should_not_exist",
    });

    expect(outcomes).toEqual([]); // skipped — the agent never runs before release
    expect(await repository.getWorkflowRunSnapshot("run_should_not_exist")).toBeNull();
  });

  it("patrols a reserved film ONCE its release date has arrived (auto-collect at release)", async () => {
    const repository = new InMemoryWorkflowRepository();
    await reserveMovie({
      title: {
        id: "tmdb_movie_998",
        tmdbId: 998,
        type: "movie",
        title: "刚上映",
        originalTitle: "Just Released",
        year: 2026,
        releaseDate: "2026-01-01", // before fixedNow (2026-06-12) → released, collect it
        aliases: [],
      },
      repository,
      createWorkflowRunId: () => "run_reserved",
      now: fixedNow,
    });

    const outcomes = await runScheduledType3Monitoring({
      repository,
      resourceProvider: emptyProvider(),
      storage: new FakeStorageExecutor(),
      model: noCoverageModel(),
      storageParentDirectoryId: "tv_root",
      moviesParentDirectoryId: "movies_root",
      now: fixedNow,
      createWorkflowRunId: () => "run_release_patrol",
    });

    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ status: "ran", workflowRunId: "run_release_patrol" });
  });

  it("does not patrol an already-obtained movie", async () => {
    const repository = new InMemoryWorkflowRepository();
    const movie: MediaTitle = {
      id: "tmdb_movie_1",
      tmdbId: 1,
      type: "movie",
      title: "Done Movie",
      originalTitle: "Done Movie",
      year: 2020,
      aliases: [],
    };
    const obtainedEpisode = createEpisodeStates({ trackedSeasonId: `${movie.id}_movie`, seasonNumber: 1, totalEpisodes: 1, latestAiredEpisode: 1 }).map(
      (episode) => ({ ...episode, obtained: true }),
    );
    await repository.saveWorkflowRunSnapshot({
      title: movie,
      season: {
        id: `${movie.id}_movie`,
        mediaTitleId: movie.id,
        seasonNumber: 1,
        status: "completed",
        qualityPreference: "4K",
        storageDirectoryId: "movies_root_done",
        totalEpisodes: 1,
        latestAiredEpisode: 1,
        latestAiredSource: "manual",
      },
      workflowRun: {
        id: "seed_done_movie",
        kind: "movie_init",
        status: "succeeded",
        trackedSeasonId: `${movie.id}_movie`,
        startedAt: fixedNow(),
        finishedAt: fixedNow(),
        auditEvents: [],
      },
      episodes: obtainedEpisode,
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });

    const outcomes = await runScheduledType3Monitoring({
      repository,
      resourceProvider: emptyProvider(),
      storage: new FakeStorageExecutor(),
      model: throwingModel(), // must not run for an already-obtained movie
      storageParentDirectoryId: "tv_root",
      moviesParentDirectoryId: "movies_root",
      now: fixedNow,
    });

    expect(outcomes).toEqual([]);
  });

  it("isolates one season's failure and continues with the next", async () => {
    const repository = new InMemoryWorkflowRepository();
    const broken = trackedFixture("broken");
    const healthy = trackedFixture("healthy");
    await seedTrackedSeason({ repository, title: broken.title, season: broken.season, obtainedCodes: ["S01E01"] });
    // Healthy season's DB marks cover all aired (实有 = aired) → a true no-op, the
    // agent is never invoked. (实有 is the DB marks now, not a 115 scan.)
    await seedTrackedSeason({ repository, title: healthy.title, season: healthy.season, obtainedCodes: ["S01E01", "S01E02"] });
    const storage = new FakeStorageExecutor();
    await seedV2Season(storage, broken.title, broken.season, []); // gap → agent runs → model dies
    await seedV2Season(storage, healthy.title, healthy.season, ["S01E01", "S01E02"]); // current → no-op
    let counter = 0;

    const outcomes = await runScheduledType3Monitoring({
      repository,
      resourceProvider: emptyProvider(),
      storage,
      model: throwingModel(),
      storageParentDirectoryId: "library_root",
      now: fixedNow,
      createWorkflowRunId: () => `run_multi_${(counter += 1)}`,
    });

    expect(outcomes).toHaveLength(2);
    expect(outcomes[0]).toMatchObject({
      trackedSeasonId: broken.season.id,
      status: "failed",
      errorMessage: "agent model unavailable",
    });
    expect(outcomes[1]).toMatchObject({ trackedSeasonId: healthy.season.id, status: "ran", workflowStatus: "succeeded" });
    const failed = await repository.getWorkflowRunSnapshot("run_multi_1");
    expect(failed?.workflowRun.status).toBe("failed");
  });
});

describe("runScheduledType3Monitoring — maxConcurrentRuns", () => {
  /** Three gapped shows: two on drive A, one on drive B. The model holds every call
   *  until the test counts who is in flight, so overlap is observed, not inferred. */
  async function threeShowsOnTwoDrives(drives: Array<string | null> = ["drive_A", "drive_A", "drive_B"]) {
    const repository = new InMemoryWorkflowRepository();
    const storage = new FakeStorageExecutor();
    const shows = [
      { ...trackedFixture("a1"), drive: drives[0]! },
      { ...trackedFixture("a2"), drive: drives[1]! },
      { ...trackedFixture("b1"), drive: drives[2]! },
    ];
    for (const show of shows) {
      await repository.saveWorkflowRunSnapshot({
        ...(show.drive === null ? {} : { connectedStorageId: show.drive }),
        title: show.title,
        season: show.season,
        workflowRun: {
          id: `seed_${show.season.id}`,
          kind: "type2_init",
          status: "succeeded",
          trackedSeasonId: show.season.id,
          startedAt: fixedNow(),
          finishedAt: fixedNow(),
          auditEvents: [],
        },
        episodes: createEpisodeStates({ trackedSeasonId: show.season.id, seasonNumber: 1, totalEpisodes: 2, latestAiredEpisode: 2 }),
        resourceSnapshots: [],
        decisions: [],
        transferAttempts: [],
        notifications: [],
      });
      await seedV2Season(storage, show.title, show.season, []);
    }
    return { repository, storage, shows };
  }

  /** Every call fails after a short wait; records the peak number of calls in flight
   *  and which titles overlapped. */
  function slowFailingModel() {
    let inFlight = 0;
    const seen = { peak: 0, pairs: new Set<string>() };
    const active = new Set<string>();
    const model = new MockLanguageModelV3({
      doGenerate: async (options) => {
        const prompt = JSON.stringify(options.prompt);
        const title = /Show (a1|a2|b1)/.exec(prompt)?.[1] ?? "?";
        inFlight += 1;
        active.add(title);
        seen.peak = Math.max(seen.peak, inFlight);
        for (const other of active) if (other !== title) seen.pairs.add([title, other].sort().join("+"));
        await new Promise((resolve) => setTimeout(resolve, 20));
        active.delete(title);
        inFlight -= 1;
        throw new Error("agent model unavailable");
      },
    });
    return { model, seen };
  }

  it("runs different drives side by side but keeps one drive's shows one after another", async () => {
    const { repository, storage } = await threeShowsOnTwoDrives();
    const { model, seen } = slowFailingModel();
    let counter = 0;
    const outcomes = await runScheduledType3Monitoring({
      repository, resourceProvider: emptyProvider(), storage, model,
      storageParentDirectoryId: "library_root", now: fixedNow,
      createWorkflowRunId: () => `run_par_${(counter += 1)}`,
      maxConcurrentRuns: 3,
    });
    expect(outcomes.map((o) => o.status)).toEqual(["failed", "failed", "failed"]);
    // Limit 3, but a1 and a2 share drive A: at most two shows at once, and a1/a2 never together.
    expect(seen.peak).toBe(2);
    expect(seen.pairs.has("a1+a2")).toBe(false);
    expect([...seen.pairs].some((pair) => pair.includes("b1"))).toBe(true);
  });

  it("an unbound show shares its account's default drive with shows bound to that drive", async () => {
    // a1 has no drive and lands on the account default (drive_A) — it must not run
    // beside a2, which is bound to drive_A explicitly.
    const { repository, storage } = await threeShowsOnTwoDrives([null, "drive_A", "drive_B"]);
    const { model, seen } = slowFailingModel();
    let counter = 0;
    await runScheduledType3Monitoring({
      repository, resourceProvider: emptyProvider(), storage, model,
      storageParentDirectoryId: "library_root", now: fixedNow,
      createWorkflowRunId: () => `run_def_${(counter += 1)}`,
      maxConcurrentRuns: 3,
      resolveDriveId: async () => "drive_A",
    });
    expect(seen.pairs.has("a1+a2")).toBe(false);
    expect([...seen.pairs].some((pair) => pair.includes("b1"))).toBe(true);
  });

  it("accounts with no drive at all share the one fallback drive", async () => {
    const { repository, storage, shows } = await threeShowsOnTwoDrives([null, null, "drive_B"]);
    // Move a2 to a second account; both a1 and a2 have no drive anywhere.
    const listAll = repository.listAllTrackedSeasonStates.bind(repository);
    repository.listAllTrackedSeasonStates = async () =>
      (await listAll()).map((state) => (state.title.id === shows[1]!.title.id ? { ...state, accountId: "acct_other" } : state));
    const { model, seen } = slowFailingModel();
    let counter = 0;
    await runScheduledType3Monitoring({
      repository, resourceProvider: emptyProvider(), storage, model,
      storageParentDirectoryId: "library_root", now: fixedNow,
      createWorkflowRunId: () => `run_nod_${(counter += 1)}`,
      maxConcurrentRuns: 3,
      resolveDriveId: async () => null,
    });
    expect(seen.pairs.has("a1+a2")).toBe(false);
  });

  it("defaults to one show at a time", async () => {
    const { repository, storage } = await threeShowsOnTwoDrives();
    const { model, seen } = slowFailingModel();
    let counter = 0;
    await runScheduledType3Monitoring({
      repository, resourceProvider: emptyProvider(), storage, model,
      storageParentDirectoryId: "library_root", now: fixedNow,
      createWorkflowRunId: () => `run_ser_${(counter += 1)}`,
    });
    expect(seen.peak).toBe(1);
  });
});

/**
 * Chain guard (2026-09-20). The live A/B ran with the prefilter ON and still
 * persisted `prefilter: null`: worker.ts spreads `jevJudge` into runner-v2's
 * persist input, whose type never declared it — TypeScript does not
 * excess-property-check spread expressions, so the judge was silently dropped
 * one hop below the worker. These tests therefore enter at the WORKER entry
 * point (not at runAcquisitionV2Workflow) so every hop is covered.
 */
describe("runScheduledType3Monitoring — the Jev prefilter reaches the engine", () => {
  it("runs the per-account judge over the patrol's candidates (worker → runner-v2 → run-tv-v2 → workflow)", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture();
    // A REAL need (E02 aired, never obtained) — a patrol with nothing to fetch
    // short-circuits before the engine searches, and would never reach a judge.
    await seedTrackedSeason({ repository, title, season, obtainedCodes: ["S01E01"] });
    const storage = new FakeStorageExecutor();
    await seedV2Season(storage, title, season, ["S01E01"]);

    const seen: JevJudgeInput[] = [];
    const jevJudge: JevJudge = {
      judgeCandidates: async (input) => {
        seen.push(input);
        return { scores: {}, model: "m" };
      },
    };

    await runScheduledType3Monitoring({
      repository,
      // Keyed on the bare title: that is the keyword the engine pre-warms with.
      resourceProvider: new FakeResourceProvider({
        keywordResults: { [title.title]: [{ title: `${title.title} S01 2160p WEB-DL` }] },
      }),
      storage,
      model: noCoverageModel(),
      storageParentDirectoryId: "library_root",
      now: fixedNow,
      createWorkflowRunId: () => "run_jev_type3",
      resolveAccountContext: async () => ({ jevJudge }),
    });

    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]!.target.kind).toBe("tv");
  });
});

describe("runScheduledType3Monitoring — agent memory reaches the engine", () => {
  it("injects the show's title memory under tmdb_tv_<id> (worker → runner-v2 → run-tv-v2 → workflow)", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture();
    await seedTrackedSeason({ repository, title, season, obtainedCodes: ["S01E01"] });
    await repository.upsertAgentMemory({
      accountId: "acct_default",
      titleKey: `tmdb_tv_${title.tmdbId}`,
      entry: { scope: "title", name: "prior-lesson", description: "上次的经验", kind: "search", body: "TV-MEMORY-SENTINEL" },
      now: fixedNow(),
    });
    const storage = new FakeStorageExecutor();
    await seedV2Season(storage, title, season, ["S01E01"]);
    const systems: string[] = [];
    const inner = noCoverageModel();
    const model = new MockLanguageModelV3({
      doGenerate: async (options) => {
        systems.push(JSON.stringify(options.prompt.find((m) => m.role === "system") ?? ""));
        return inner.doGenerate(options);
      },
    });
    await runScheduledType3Monitoring({
      repository,
      resourceProvider: new FakeResourceProvider({ keywordResults: { [title.title]: [{ title: `${title.title} S01 2160p WEB-DL` }] } }),
      storage,
      model,
      storageParentDirectoryId: "library_root",
      now: fixedNow,
      createWorkflowRunId: () => "run_mem_type3",
    });
    expect(systems[0]).toContain("TV-MEMORY-SENTINEL");
  });
});

describe("runScheduledType3Monitoring — user requests", () => {
  // seedTrackedSeason saves under the default account with no bound drive.
  const WORK = { accountId: "acct_default", drive: "", titleKey: "title_show" };

  async function completeShow() {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture();
    await seedTrackedSeason({ repository, title, season, obtainedCodes: ["S01E01", "S01E02"] });
    const storage = new FakeStorageExecutor();
    await seedV2Season(storage, title, season, ["S01E01", "S01E02"]);
    return { repository, storage, season };
  }

  async function patrol(repository: InMemoryWorkflowRepository, storage: FakeStorageExecutor) {
    let n = 0;
    return runScheduledType3Monitoring({
      repository,
      resourceProvider: emptyProvider(),
      storage,
      model: throwingModel(),
      storageParentDirectoryId: "library_root",
      now: fixedNow,
      createWorkflowRunId: () => `run_patrol_${(n += 1)}`,
    });
  }

  it("a pending (non-urgent) message queues a replace_request and skips the work's ordinary patrol", async () => {
    const { repository, storage, season } = await completeShow();
    await repository.createUserMessage({ ...WORK, body: "第 1 集发蓝", episodeTags: ["S01E01"], now: fixedNow() });

    const outcomes = await patrol(repository, storage);

    expect(outcomes.filter((o) => o.trackedSeasonId === season.id)).toEqual([]);
    const active = await repository.listActiveWorkflowRuns();
    expect(active.map((run) => [run.workflowRun.kind, run.workflowRun.status, run.title.id])).toEqual([
      ["replace_request", "queued", "title_show"],
    ]);
    expect(await repository.getWorkflowRunSnapshot("run_patrol_2")).toBeNull();
    // The message itself waits for the run; the patrol does not claim it.
    expect((await repository.listUserMessages(WORK))[0]?.status).toBe("pending");
  });

  it("an episode still 待换 from an earlier run (no message) queues a replace_request too", async () => {
    const { repository, storage, season } = await completeShow();
    await repository.addPendingReplacements({ ...WORK, episodes: ["S01E02"], messageId: "msg_old", now: fixedNow() });

    const outcomes = await patrol(repository, storage);

    expect(outcomes.filter((o) => o.trackedSeasonId === season.id)).toEqual([]);
    expect((await repository.listActiveWorkflowRuns()).map((run) => run.workflowRun.kind)).toEqual(["replace_request"]);
  });

  it("no message and nothing 待换 → the patrol is unchanged (no replace_request)", async () => {
    const { repository, storage, season } = await completeShow();

    const outcomes = await patrol(repository, storage);

    expect(outcomes).toEqual([
      expect.objectContaining({ trackedSeasonId: season.id, status: "ran", workflowRunId: "run_patrol_1" }),
    ]);
    expect((await repository.getWorkflowRunSnapshot("run_patrol_1"))?.workflowRun.kind).toBe("type3_monitor");
    expect(await repository.listActiveWorkflowRuns()).toEqual([]);
  });

  it("a work whose replace run is in flight (messages processing) is not patrolled alongside it", async () => {
    const { repository, storage, season } = await completeShow();
    await repository.createUserMessage({ ...WORK, body: "第 1 集发蓝", episodeTags: ["S01E01"], now: fixedNow() });
    // A replace run already claimed the message and is running right now.
    await repository.claimUserMessages({ ...WORK, runId: "run_replace_live", now: fixedNow() });

    const outcomes = await patrol(repository, storage);

    expect(outcomes.filter((o) => o.trackedSeasonId === season.id)).toEqual([]);
    expect(await repository.getWorkflowRunSnapshot("run_patrol_1")).toBeNull();
  });

  it("a work with a queued replace_request (messages withdrawn meanwhile) is not patrolled alongside it", async () => {
    const { repository, storage, season } = await completeShow();
    const { title } = trackedFixture();
    await repository.reserveWorkflowRun({
      title,
      season,
      workflowRun: { id: "run_replace_queued", kind: "replace_request", status: "queued", trackedSeasonId: season.id, startedAt: fixedNow(), finishedAt: null, auditEvents: [] },
      episodes: (await repository.getTrackedSeasonState(season.id))!.episodes,
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });

    const outcomes = await patrol(repository, storage);

    expect(outcomes.filter((o) => o.trackedSeasonId === season.id)).toEqual([]);
    expect((await repository.listActiveWorkflowRuns()).map((r) => r.workflowRun.id)).toEqual(["run_replace_queued"]);
  });

  it("a replace_request reserved after the patrol's pre-filter still keeps the patrol out (skipped_active)", async () => {
    const { repository, storage, season } = await completeShow();
    const { title } = trackedFixture();
    const reserve = repository.reserveWorkflowRun.bind(repository);
    repository.reserveWorkflowRun = async (input) => {
      if (input.workflowRun.kind === "type3_monitor") {
        // "现在处理" lands between the sweep's busy-work check and this reservation.
        await reserve({
          title,
          season,
          workflowRun: { id: "run_replace_late", kind: "replace_request", status: "queued", trackedSeasonId: season.id, startedAt: fixedNow(), finishedAt: null, auditEvents: [] },
          episodes: (await repository.getTrackedSeasonState(season.id))!.episodes,
          resourceSnapshots: [],
          decisions: [],
          transferAttempts: [],
          notifications: [],
          blockIfTitleHasActiveRun: true,
        });
      }
      return reserve(input);
    };

    const outcomes = await patrol(repository, storage);

    expect(outcomes).toEqual([{ trackedSeasonId: season.id, status: "skipped_active" }]);
    expect((await repository.listActiveWorkflowRuns()).map((r) => r.workflowRun.id)).toEqual(["run_replace_late"]);
  });

  it("a staging_recovery reserved after the patrol's pre-filter still keeps the patrol out (skipped_active)", async () => {
    const { repository, storage, season } = await completeShow();
    const { title } = trackedFixture();
    const reserve = repository.reserveWorkflowRun.bind(repository);
    repository.reserveWorkflowRun = async (input) => {
      if (input.workflowRun.kind === "type3_monitor") {
        await reserve({
          title,
          season,
          workflowRun: {
            id: "run_recovery_late",
            kind: "staging_recovery",
            status: "queued",
            trackedSeasonId: season.id,
            startedAt: fixedNow(),
            finishedAt: null,
            auditEvents: [
              {
                type: "staging_recovery_queued",
                message: "queued",
                data: { stagingDirectoryId: "stg-late", showDirectoryId: "show", seasonNumbers: [1] },
              },
            ],
          },
          episodes: (await repository.getTrackedSeasonState(season.id))!.episodes,
          resourceSnapshots: [],
          decisions: [],
          transferAttempts: [],
          notifications: [],
        });
      }
      return reserve(input);
    };

    const outcomes = await patrol(repository, storage);

    expect(outcomes).toEqual([{ trackedSeasonId: season.id, status: "skipped_active" }]);
    expect((await repository.listActiveWorkflowRuns()).map((r) => r.workflowRun.id)).toEqual(["run_recovery_late"]);
  });

  it("one work whose replace request cannot be queued does not abort the sweep", async () => {
    const { repository, storage } = await completeShow();
    const other = trackedFixture("other");
    await seedTrackedSeason({ repository, title: other.title, season: other.season, obtainedCodes: ["S01E01", "S01E02"] });
    await seedV2Season(storage, other.title, other.season, ["S01E01", "S01E02"]);
    await repository.createUserMessage({ ...WORK, body: "换", episodeTags: [], now: fixedNow() });
    const reserve = repository.reserveWorkflowRun.bind(repository);
    repository.reserveWorkflowRun = async (input) => {
      if (input.workflowRun.kind === "replace_request") throw new Error("db hiccup");
      return reserve(input);
    };

    const outcomes = await patrol(repository, storage);

    expect(outcomes.map((o) => o.trackedSeasonId)).toEqual([other.season.id]);
  });

  it("a work with replaced episodes (old + new copies kept) protects its existing files from the patrol's dedup", async () => {
    const run = async (withSource: boolean) => {
      const repository = new InMemoryWorkflowRepository();
      const { title, season } = trackedFixture();
      // E02 is a real gap, so the patrol runs the agent.
      await seedTrackedSeason({ repository, title, season, obtainedCodes: ["S01E01"] });
      const storage = new FakeStorageExecutor();
      const seasonDir = await seedV2Season(storage, title, season, ["S01E01"]);
      if (withSource) {
        await repository.upsertEpisodeSource({ ...WORK, episode: "S01E01", linkKey: null, label: "new", sizeBytes: null, runId: "run_old", recordedAt: fixedNow() });
      }
      let system = "";
      let deleteResult: unknown;
      let i = 0;
      const model = new MockLanguageModelV3({
        doGenerate: async (options) => {
          i += 1;
          if (i === 1) {
            system = JSON.stringify(options.prompt.find((m) => m.role === "system") ?? "");
            return {
              content: [{ type: "tool-call" as const, toolCallId: "c1", toolName: "deleteFiles", input: JSON.stringify({ directory: "season", season: 1, fileIds: ["present_S01E01_0"] }) }],
              finishReason: { unified: "tool-calls" as const, raw: "tool-calls" as const },
              usage: USAGE,
              warnings: [],
            };
          }
          const messages = options.prompt as Array<{ role: string; content: Array<{ type: string; output?: { value?: unknown } }> }>;
          // Once: the memory reflection turn calls the model again afterwards.
          if (i === 2) deleteResult = messages.filter((m) => m.role === "tool").at(-1)?.content[0]?.output?.value;
          return { content: [{ type: "text" as const, text: "done" }], finishReason: { unified: "stop" as const, raw: "stop" as const }, usage: USAGE, warnings: [] };
        },
      });
      await runScheduledType3Monitoring({ repository, resourceProvider: emptyProvider(), storage, model, storageParentDirectoryId: "library_root", now: fixedNow });
      return { system, deleteResult, left: (await storage.listTree({ directoryId: seasonDir })).map((f) => f.providerFileId) };
    };

    const kept = await run(true);
    expect(kept.system).toContain("S01E01");
    expect(kept.system).toMatch(/intentionally kept duplicates/);
    expect(kept.deleteResult).toEqual({ error: expect.stringContaining("SANDBOX_FILE_PROTECTED") });
    expect(kept.left).toEqual(["present_S01E01_0"]);

    const plain = await run(false);
    expect(plain.system).not.toMatch(/intentionally kept duplicates/);
    expect(plain.deleteResult).not.toHaveProperty("error");
    expect(plain.left).toEqual([]);
  });

  it("a failing episode-source read does not fail the patrol run, and its existing files stay protected (fail closed)", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture();
    // E02 is a real gap, so the patrol runs the agent (and would read episode sources).
    await seedTrackedSeason({ repository, title, season, obtainedCodes: ["S01E01"] });
    const storage = new FakeStorageExecutor();
    const seasonDir = await seedV2Season(storage, title, season, ["S01E01"]);
    repository.listEpisodeSources = async () => {
      throw new Error("episode_sources table missing");
    };
    let system = "";
    let deleteResult: unknown;
    let i = 0;
    const model = new MockLanguageModelV3({
      doGenerate: async (options) => {
        i += 1;
        if (i === 1) {
          system = JSON.stringify(options.prompt.find((m) => m.role === "system") ?? "");
          return {
            content: [{ type: "tool-call" as const, toolCallId: "c1", toolName: "deleteFiles", input: JSON.stringify({ directory: "season", season: 1, fileIds: ["present_S01E01_0"] }) }],
            finishReason: { unified: "tool-calls" as const, raw: "tool-calls" as const },
            usage: USAGE,
            warnings: [],
          };
        }
        const messages = options.prompt as Array<{ role: string; content: Array<{ type: string; output?: { value?: unknown } }> }>;
        if (i === 2) deleteResult = messages.filter((m) => m.role === "tool").at(-1)?.content[0]?.output?.value;
        return { content: [{ type: "text" as const, text: "done" }], finishReason: { unified: "stop" as const, raw: "stop" as const }, usage: USAGE, warnings: [] };
      },
    });

    const outcomes = await runScheduledType3Monitoring({
      repository,
      resourceProvider: emptyProvider(),
      storage,
      model,
      storageParentDirectoryId: "library_root",
      now: fixedNow,
      createWorkflowRunId: () => "run_sources_down",
    });

    expect(outcomes).toEqual([expect.objectContaining({ trackedSeasonId: season.id, status: "ran" })]);
    expect((await repository.getWorkflowRunSnapshot("run_sources_down"))?.workflowRun.status).not.toBe("failed");
    // Protection is on without naming episodes …
    expect(system).toMatch(/files already in the target folders .* are protected this run — do not delete or move them/);
    expect(system).not.toMatch(/intentionally kept duplicates/);
    // … and the old file really survives the agent's delete.
    expect(deleteResult).toEqual({ error: expect.stringContaining("SANDBOX_FILE_PROTECTED") });
    expect((await storage.listTree({ directoryId: seasonDir })).map((f) => f.providerFileId)).toEqual(["present_S01E01_0"]);
  });

  it("only the work with a request is taken out of the sweep; another show is patrolled as before", async () => {
    const { repository, storage, season } = await completeShow();
    const other = trackedFixture("other");
    await seedTrackedSeason({ repository, title: other.title, season: other.season, obtainedCodes: ["S01E01", "S01E02"] });
    await seedV2Season(storage, other.title, other.season, ["S01E01", "S01E02"]);
    await repository.createUserMessage({ ...WORK, body: "换", episodeTags: [], now: fixedNow() });

    const outcomes = await patrol(repository, storage);

    expect(outcomes.map((o) => o.trackedSeasonId)).toEqual([other.season.id]);
    expect(outcomes.map((o) => o.trackedSeasonId)).not.toContain(season.id);
    expect((await repository.listActiveWorkflowRuns()).map((run) => run.title.id)).toEqual(["title_show"]);
  });
});

describe("runScheduledType3Monitoring — transient retry & failure logging", () => {
  const byoLlm = { baseURL: "https://model.example/v1", modelId: "byo-model" };
  const throttled = () => new Error("Failed after 3 attempts. Last error: 您的账户已达到速率限制，请您控制请求频率");
  const overloaded = () => Object.assign(new Error("Service temporarily overloaded"), { statusCode: 503 });

  async function retryPatrol(type: "tv" | "movie" = "tv") {
    const repository = new InMemoryWorkflowRepository();
    const storage = new FakeStorageExecutor();
    const { title, season } = trackedFixture(`retry_${type}`);
    if (type === "movie") {
      await reserveMovie({ title: { ...title, type, releaseDate: "2026-01-01" }, repository, now: fixedNow });
    } else {
      await seedTrackedSeason({ repository, title, season, obtainedCodes: ["S01E01"] });
      await seedV2Season(storage, title, season, ["S01E01"]);
    }
    const reserve = vi.spyOn(repository, "reserveWorkflowRun");
    return {
      repository, storage, reserve, resourceProvider: emptyProvider(), llmConfig: byoLlm,
      storageParentDirectoryId: "library_root", moviesParentDirectoryId: "movies_root",
      now: fixedNow, createWorkflowRunId: () => "run_patrol_retry",
    };
  }

  it.each(["tv", "movie"] as const)("waits both jittered production delays and recovers %s patrol after GLM 429", async (kind) => {
    const patrol = await retryPatrol(kind);
    const generate = vi.fn(noCoverageModel().doGenerate).mockRejectedValueOnce(throttled()).mockRejectedValueOnce(throttled());
    vi.useFakeTimers();
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
    try {
      const pending = runScheduledType3Monitoring({ ...patrol, model: new MockLanguageModelV3({ doGenerate: generate }) });
      await vi.advanceTimersByTimeAsync(8_499);
      expect(generate).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(generate).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(19_999);
      expect(generate).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(generate.mock.calls.length).toBeGreaterThan(2);
      expect(await pending).toEqual([expect.objectContaining({ status: "ran", workflowRunId: "run_patrol_retry" })]);
      expect(patrol.reserve).toHaveBeenCalledOnce();
      expect((await patrol.repository.getWorkflowRunSnapshot("run_patrol_retry"))?.workflowRun.status).not.toBe("failed");
    } finally {
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  it("renews the reservation after backoff before retrying a free-preset 503", async () => {
    const patrol = await retryPatrol();
    const generate = vi.fn(noCoverageModel().doGenerate).mockRejectedValueOnce(overloaded());
    const save = vi.spyOn(patrol.repository, "saveWorkflowRunSnapshot");
    let clock = fixedNow();
    const renewedAt = new Date(Date.now() + 60_000).toISOString();
    const patrolRetryDelay = vi.fn(async () => { clock = renewedAt; });
    const outcomes = await runScheduledType3Monitoring({
      ...patrol, llmConfig: FREE_LLM_PRESET, model: new MockLanguageModelV3({ doGenerate: generate }),
      now: () => clock, patrolRetryDelay,
    });
    expect(outcomes).toEqual([expect.objectContaining({ status: "ran" })]);
    expect(patrolRetryDelay).toHaveBeenCalledOnce();
    expect(save).toHaveBeenNthCalledWith(1, expect.objectContaining({
      expectedRunning: expect.objectContaining({ startedAt: fixedNow() }), keepCurrentEpisodes: true,
      workflowRun: expect.objectContaining({ status: "running", progress: expect.objectContaining({ updatedAt: renewedAt }) }),
    }));
  });

  it("stops after two retries and reports provider-agnostic guidance for the last throttle", async () => {
    const patrol = await retryPatrol();
    const generate = vi.fn().mockRejectedValue(throttled());
    const patrolRetryDelay = vi.fn(async () => {});
    const outcomes = await runScheduledType3Monitoring({
      ...patrol, model: new MockLanguageModelV3({ doGenerate: generate }), patrolRetryDelay,
    });
    expect(generate).toHaveBeenCalledTimes(3);
    expect(patrolRetryDelay).toHaveBeenCalledTimes(2);
    expect(outcomes).toEqual([expect.objectContaining({
      status: "failed", errorMessage: expect.stringContaining("AI 模型请求被限流"),
    })]);
  });

  it.each(["tv", "movie"] as const)("does not replay the %s engine after a transient persistence failure", async (kind) => {
    const patrol = await retryPatrol(kind);
    const save = vi.spyOn(patrol.repository, "saveWorkflowRunSnapshot").mockRejectedValueOnce(new Error("fetch failed during persistence"));
    const patrolRetryDelay = vi.fn(async () => {});
    const outcomes = await runScheduledType3Monitoring({ ...patrol, model: noCoverageModel(), patrolRetryDelay });
    expect(outcomes).toEqual([expect.objectContaining({ status: "failed" })]);
    expect(patrolRetryDelay).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledTimes(2); // one terminal result write, one fenced failure write
  });

  it("does not restart the agent if the patrol loses its lease during backoff", async () => {
    const patrol = await retryPatrol();
    const generate = vi.fn().mockRejectedValue(throttled());
    let mayStart = true;
    const outcomes = await runScheduledType3Monitoring({
      ...patrol, model: new MockLanguageModelV3({ doGenerate: generate }),
      mayStartRun: () => mayStart,
      patrolRetryDelay: async () => { mayStart = false; },
    });
    expect(generate).toHaveBeenCalledOnce();
    expect(outcomes).toEqual([expect.objectContaining({ status: "failed" })]);
  });

  it("does not replay or overwrite an expired reservation reclaimed during backoff", async () => {
    const patrol = await retryPatrol();
    const generate = vi.fn().mockRejectedValue(throttled());
    const outcomes = await runScheduledType3Monitoring({
      ...patrol, model: new MockLanguageModelV3({ doGenerate: generate }),
      patrolRetryDelay: async () => {
        const expired = (await patrol.repository.getWorkflowRunSnapshot("run_patrol_retry"))!;
        const lastLive = Date.parse(expired.workflowRun.progress?.updatedAt ?? expired.workflowRun.startedAt);
        const later = new Date(lastLive + 31 * 60_000).toISOString();
        const replacement = await patrol.repository.reserveWorkflowRun({
          ...expired,
          workflowRun: { ...expired.workflowRun, id: "replacement_owner", startedAt: later },
          staleActiveRunStartedBefore: new Date(lastLive + 60_000).toISOString(), staleFinishedAt: later,
        });
        expect(replacement.status).toBe("reserved");
      },
    });
    expect(generate).toHaveBeenCalledOnce();
    expect(outcomes).toEqual([expect.objectContaining({ status: "skipped_active" })]);
    expect((await patrol.repository.getWorkflowRunSnapshot("replacement_owner"))?.workflowRun.status).toBe("running");
    const expired = await patrol.repository.getWorkflowRunSnapshot("run_patrol_retry");
    expect(expired?.workflowRun.auditEvents).toContainEqual(expect.objectContaining({ type: "workflow_expired" }));
  });

  it.each(["backoff", "liveness renewal", "terminal failure"] as const)("fences a movie reclaimed under the same run id during %s", async (when) => {
    const patrol = await retryPatrol("movie");
    const reclaim = async () => {
      const at = "2026-06-12T00:01:00.000Z";
      expect(await patrol.repository.requeueRunningWorkflowRuns(at)).toBe(1);
      const claimed = await patrol.repository.claimNextQueuedWorkflowRun({ kind: "movie_init", now: at });
      expect(claimed?.workflowRun).toMatchObject({ id: "run_patrol_retry", startedAt: fixedNow(), status: "running" });
    };
    if (when === "liveness renewal") {
      const save = patrol.repository.saveWorkflowRunSnapshot.bind(patrol.repository);
      vi.spyOn(patrol.repository, "saveWorkflowRunSnapshot").mockImplementationOnce(async (snapshot) => {
        await reclaim();
        return save(snapshot);
      });
    }
    const generate = vi.fn(async () => {
      if (when !== "terminal failure") throw throttled();
      await reclaim();
      throw new Error("Terminal error from old owner");
    });
    expect(await runScheduledType3Monitoring({
      ...patrol, model: new MockLanguageModelV3({ doGenerate: generate }),
      patrolRetryDelay: async () => { if (when === "backoff") await reclaim(); },
    })).toEqual([expect.objectContaining({ status: "skipped_active" })]);
    expect(generate).toHaveBeenCalledOnce();
    expect((await patrol.repository.getWorkflowRunSnapshot("run_patrol_retry"))?.workflowRun.status).toBe("running");
  });

  it("logs [workflow] run <id> type3_monitor failed when a patrol run terminally fails", async () => {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture("log_fail");
    await seedTrackedSeason({ repository, title, season, obtainedCodes: ["S01E01"] });
    const storage = new FakeStorageExecutor();
    await seedV2Season(storage, title, season, ["S01E01"]);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      const outcomes = await runScheduledType3Monitoring({
        repository,
        resourceProvider: emptyProvider(),
        storage,
        model: throwingModel(),
        storageParentDirectoryId: "library_root",
        now: fixedNow,
        createWorkflowRunId: () => "run_patrol_log_fail",
      });

      expect(outcomes).toEqual([
        {
          trackedSeasonId: season.id,
          status: "failed",
          workflowRunId: "run_patrol_log_fail",
          errorMessage: "agent model unavailable",
        },
      ]);
      expect(logSpy).toHaveBeenCalledWith(
        expect.stringContaining("[workflow] run run_patrol_log_fail type3_monitor failed"),
      );
    } finally {
      logSpy.mockRestore();
    }
  });

  it.each([
    ["staging_kept_unmoved_files", () => attachStagingKeptUnmoved(overloaded(), [
      { stagingDirectoryId: "stg-1", showDirectoryId: "show-1", fileCount: 2 },
    ])],
    ["staging_leaked", () => attachStagingLeaks(overloaded(), [{ stagingDirectoryId: "stg-1", showDirectoryId: "show-1" }])],
    ["transfer attempted", () => attachTransferAttemptedOnThrow(overloaded(), true)],
  ] as const)("does not replay a transient patrol failure with %s, even on the second attempt", async (guard, finalError) => {
    const patrol = await retryPatrol();
    const generate = vi.fn().mockRejectedValueOnce(overloaded()).mockRejectedValue(finalError());
    const patrolRetryDelay = vi.fn(async () => {});
    const outcomes = await runScheduledType3Monitoring({
      ...patrol, model: new MockLanguageModelV3({ doGenerate: generate }), patrolRetryDelay,
    });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(patrolRetryDelay).toHaveBeenCalledOnce();
    expect(outcomes).toEqual([expect.objectContaining({ status: "failed" })]);
    if (guard !== "transfer attempted") {
      const saved = await patrol.repository.getWorkflowRunSnapshot("run_patrol_retry");
      expect(saved?.workflowRun.auditEvents.some((e) => e.type === guard)).toBe(true);
    }
  });
});


describe("runScheduledType3Monitoring — the user's rejected list applies to ordinary runs", () => {
  const ACCOUNT = "acct_default";
  const OLD_TITLE = "Show show S01E02 [OldGroup] [1.3G]";
  const NEW_TITLE = "Show show S01E02 [NewGroup] [1.1G]";
  const OLD_LINK = `magnet:?xt=urn:btih:${"a".repeat(40)}`;

  function provider() {
    return new FakeResourceProvider({
      keywordResults: {
        "Show show": [
          { title: OLD_TITLE, providerPayload: { url: OLD_LINK } },
          { title: NEW_TITLE, providerPayload: { url: `magnet:?xt=urn:btih:${"b".repeat(40)}` } },
        ],
      },
    });
  }

  function lastToolOutput(prompt: unknown, toolName: string): any {
    const messages = prompt as Array<{ role: string; content: unknown }>;
    for (let m = messages.length - 1; m >= 0; m--) {
      const message = messages[m]!;
      if (message.role !== "tool" || !Array.isArray(message.content)) continue;
      for (const part of message.content as Array<{ type: string; toolName?: string; output?: { value?: unknown } }>) {
        if (part.type === "tool-result" && part.toolName === toolName) return part.output?.value;
      }
    }
    return undefined;
  }

  const step = (name: string, input: unknown, i: number) => ({
    content: [{ type: "tool-call" as const, toolCallId: `c${i}`, toolName: name, input: JSON.stringify(input) }],
    finishReason: { unified: "tool-calls" as const, raw: "tool-calls" as const },
    usage: USAGE,
    warnings: [],
  });
  const done = () => ({ content: [{ type: "text" as const, text: "done" }], finishReason: { unified: "stop" as const, raw: "stop" as const }, usage: USAGE, warnings: [] });

  async function gapShow() {
    const repository = new InMemoryWorkflowRepository();
    const { title, season } = trackedFixture();
    // E02 is a real gap, so the patrol runs the agent.
    await seedTrackedSeason({ repository, title, season, obtainedCodes: ["S01E01"] });
    const storage = new FakeStorageExecutor();
    await seedV2Season(storage, title, season, ["S01E01"]);
    return { repository, storage, title };
  }

  const rejectOld = (repository: InMemoryWorkflowRepository, titleKey: string) =>
    repository.addRejectedResources({
      accountId: ACCOUNT,
      titleKey,
      now: fixedNow(),
      items: [{ episode: "S01E02", linkKey: `magnet:${"a".repeat(40)}`, label: "Something else.mkv", sizeBytes: 1, reason: "假片", messageId: null }],
    });

  it("a stored rejection is filtered out of an ordinary patrol's search", async () => {
    const { repository, storage, title } = await gapShow();
    await rejectOld(repository, title.id);
    let doc = "";
    let i = 0;
    const model = new MockLanguageModelV3({
      doGenerate: async (options) => {
        i += 1;
        if (i === 1) return step("viewResourceSnapshot", {}, i);
        if (i === 2) {
          doc = String(lastToolOutput(options.prompt, "viewResourceSnapshot")?.document);
          return step("reportNoCoverage", { reason: "x" }, i);
        }
        return done();
      },
    });

    await runScheduledType3Monitoring({ repository, resourceProvider: provider(), storage, model, storageParentDirectoryId: "library_root", now: fixedNow });

    expect(doc).toContain("NewGroup");
    expect(doc).not.toContain("OldGroup");
  });

  it("a candidate rejected after the raw pre-search is refused at transfer in an ordinary patrol", async () => {
    const { repository, storage, title } = await gapShow();
    let transferOutput: any;
    let i = 0;
    const model = new MockLanguageModelV3({
      doGenerate: async (options) => {
        i += 1;
        if (i === 1) return step("viewResourceSnapshot", {}, i);
        if (i === 2) {
          // Rejected meanwhile (a replace run of the same work on another drive).
          await rejectOld(repository, title.id);
          const doc = String(lastToolOutput(options.prompt, "viewResourceSnapshot").document);
          const row = /\[(s(\d+)-\d+)\] Show show S01E02 \[OldGroup\]/.exec(doc)!;
          return step("transferCandidate", { snapshotId: `s${row[2]}`, candidateId: row[1] }, i);
        }
        if (i === 3) {
          transferOutput = lastToolOutput(options.prompt, "transferCandidate");
          return step("reportNoCoverage", { reason: "x" }, i);
        }
        return done();
      },
    });

    await runScheduledType3Monitoring({
      repository,
      resourceProvider: provider(),
      storage,
      model,
      storageParentDirectoryId: "library_root",
      now: fixedNow,
      createWorkflowRunId: () => "run_rejected_guard",
    });

    expect(String(transferOutput?.error)).toMatch(/SANDBOX_CANDIDATE_REJECTED/);
    expect((await repository.getWorkflowRunSnapshot("run_rejected_guard"))?.transferAttempts).toEqual([]);
  });

  it("a failing rejected-list read never fails the patrol (fails open)", async () => {
    const { repository, storage } = await gapShow();
    repository.listRejectedResources = async () => {
      throw new Error("rejected_resources table missing");
    };
    let doc = "";
    let i = 0;
    const model = new MockLanguageModelV3({
      doGenerate: async (options) => {
        i += 1;
        if (i === 1) return step("viewResourceSnapshot", {}, i);
        if (i === 2) {
          doc = String(lastToolOutput(options.prompt, "viewResourceSnapshot")?.document);
          return step("reportNoCoverage", { reason: "x" }, i);
        }
        return done();
      },
    });

    const outcomes = await runScheduledType3Monitoring({
      repository,
      resourceProvider: provider(),
      storage,
      model,
      storageParentDirectoryId: "library_root",
      now: fixedNow,
      createWorkflowRunId: () => "run_rejected_down",
    });

    expect(outcomes).toEqual([expect.objectContaining({ status: "ran" })]);
    expect((await repository.getWorkflowRunSnapshot("run_rejected_down"))?.workflowRun.status).not.toBe("failed");
    expect(doc).toContain("OldGroup");
  });
});

/**
 * A frozen drive's login is dead (re-bind to recover): nothing the patrol could do on it
 * would work. 2026-09-30 production: a kicked-off 123 login froze its drive, and the 06:00
 * patrol still reserved a run per show on it — four runs, each failing on the dead login.
 */
describe("runScheduledType3Monitoring — frozen drives", () => {
  async function bindDrive(repository: InMemoryWorkflowRepository, id: string, status: "active" | "frozen") {
    await repository.upsertConnectedStorage({
      id,
      accountId: "acct_default",
      provider: "pan123",
      providerUid: id,
      payload: {},
      createdAt: fixedNow(),
    });
    if (status === "frozen") {
      await repository.setConnectedStorageStatus(id, "frozen", "PAN123_AUTH_FAILED: 未登录", fixedNow());
    }
  }

  /** A show with E02 missing, bound to `drive` (null = unbound: it lands on the account's default drive). */
  async function gappedShow(
    repository: InMemoryWorkflowRepository,
    storage: FakeStorageExecutor,
    suffix: string,
    drive: string | null,
  ) {
    const { title, season } = trackedFixture(suffix);
    await repository.saveWorkflowRunSnapshot({
      ...(drive === null ? {} : { connectedStorageId: drive }),
      title,
      season,
      workflowRun: {
        id: `seed_${season.id}`,
        kind: "type2_init",
        status: "succeeded",
        trackedSeasonId: season.id,
        startedAt: fixedNow(),
        finishedAt: fixedNow(),
        auditEvents: [],
      },
      episodes: createEpisodeStates({ trackedSeasonId: season.id, seasonNumber: 1, totalEpisodes: 2, latestAiredEpisode: 2 }),
      resourceSnapshots: [],
      decisions: [],
      transferAttempts: [],
      notifications: [],
    });
    await seedV2Season(storage, title, season, ["S01E01"]);
    return season;
  }

  it("does not patrol a show whose drive is frozen; a show on a working drive still runs", async () => {
    const repository = new InMemoryWorkflowRepository();
    const storage = new FakeStorageExecutor();
    await bindDrive(repository, "drive_live", "active");
    await bindDrive(repository, "drive_dead", "frozen");
    const live = await gappedShow(repository, storage, "live", "drive_live");
    const dead = await gappedShow(repository, storage, "dead", "drive_dead");
    let reserved = 0;

    const outcomes = await runScheduledType3Monitoring({
      repository, resourceProvider: emptyProvider(), storage, model: noCoverageModel(),
      storageParentDirectoryId: "library_root", now: fixedNow,
      createWorkflowRunId: () => `run_frozen_${(reserved += 1)}`,
    });

    expect(outcomes.map((o) => o.trackedSeasonId)).toEqual([live.id]);
    expect(outcomes.some((o) => o.trackedSeasonId === dead.id)).toBe(false);
    expect(reserved).toBe(1);
  });

  it("does not patrol an unbound show when its account's default drive is frozen", async () => {
    const repository = new InMemoryWorkflowRepository();
    const storage = new FakeStorageExecutor();
    await bindDrive(repository, "drive_dead", "frozen");
    await gappedShow(repository, storage, "unbound", null);
    let reserved = 0;

    const outcomes = await runScheduledType3Monitoring({
      repository, resourceProvider: emptyProvider(), storage, model: throwingModel(),
      storageParentDirectoryId: "library_root", now: fixedNow,
      createWorkflowRunId: () => `run_unbound_${(reserved += 1)}`,
      resolveDriveId: async () => "drive_dead",
    });

    expect(outcomes).toEqual([]);
    expect(reserved).toBe(0);
  });

  it("a message on a frozen drive's show queues nothing: it stays pending until the drive is re-bound", async () => {
    const repository = new InMemoryWorkflowRepository();
    const storage = new FakeStorageExecutor();
    await bindDrive(repository, "drive_dead", "frozen");
    await gappedShow(repository, storage, "msg", "drive_dead");
    const work = { accountId: "acct_default", drive: "drive_dead", titleKey: "title_msg" };
    await repository.createUserMessage({ ...work, body: "第 1 集发蓝", episodeTags: ["S01E01"], now: fixedNow() });

    const outcomes = await runScheduledType3Monitoring({
      repository, resourceProvider: emptyProvider(), storage, model: throwingModel(),
      storageParentDirectoryId: "library_root", now: fixedNow,
    });

    expect(outcomes).toEqual([]);
    expect(await repository.listActiveWorkflowRuns({ accountId: "acct_default", connectedStorageId: "drive_dead" })).toEqual([]);
    expect((await repository.listUserMessages(work))[0]?.status).toBe("pending");
  });

  it("once the drive is re-bound (active again) its shows are patrolled as before", async () => {
    const repository = new InMemoryWorkflowRepository();
    const storage = new FakeStorageExecutor();
    await bindDrive(repository, "drive_back", "frozen");
    await repository.setConnectedStorageStatus("drive_back", "active", null, null);
    const back = await gappedShow(repository, storage, "back", "drive_back");

    const outcomes = await runScheduledType3Monitoring({
      repository, resourceProvider: emptyProvider(), storage, model: noCoverageModel(),
      storageParentDirectoryId: "library_root", now: fixedNow,
      createWorkflowRunId: () => "run_back",
    });

    expect(outcomes).toEqual([expect.objectContaining({ trackedSeasonId: back.id, status: "ran" })]);
  });
});
