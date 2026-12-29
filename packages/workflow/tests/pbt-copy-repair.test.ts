import { expect, it, vi } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import {
  createEpisodeStates, DEFAULT_ACCOUNT_ID as accountId, FakeResourceProvider, FakeStorageExecutor,
  InMemoryWorkflowRepository, movieAnchorSeason, queueCopyRepair, recheckEpisodeCopy, runQueuedMovieAcquisition,
  runQueuedSeriesInitialization, type MediaTitle, type WorkflowRepository,
} from "../src/index.js";

const now = () => "2026-12-29T00:00:00.000Z";
const old = "2026-11-28T00:00:00.000Z";
const movie: MediaTitle = { id: "tmdb_movie_299534", type: "movie", tmdbId: 299534, title: "复联4",
  originalTitle: "Endgame", year: 2019, aliases: [] };
const target = { mediaType: movie.type, tmdbId: movie.tmdbId };
const progress = { accountId, ...target, seasonNumber: 1, episodeNumber: 1, played: false, playCount: 4,
  positionTicks: 12340000000, durationTicks: 108600000000, lastPlayedAt: old };
const drive = { accountId, id: "a", provider: "pan115", providerUid: "one", createdAt: old, payload: { cookie: "ok" } };
const stub = (calls: [string, unknown][]) => new MockLanguageModelV3({
  doGenerate: async () => {
    const next = calls.shift();
    return {
      content: next ? [{ type: "tool-call", toolName: next[0], toolCallId: "t" + calls.length, input: JSON.stringify(next[1]) }]
        : [{ type: "text", text: "结束" }],
      finishReason: { unified: next ? "tool-calls" : "stop", raw: "end" }, warnings: [],
      usage: { inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: undefined, text: undefined, reasoning: undefined } },
    };
  },
});

async function seed(repo: WorkflowRepository, title = movie, sn = 1, driveId = "a") {
  await repo.upsertConnectedStorage({ ...drive, id: driveId, providerUid: driveId });
  const base = movieAnchorSeason({ titleId: title.id, qualityPreference: "4K", storageDirectoryId: "original" });
  const season = title.type === "movie" ? base : { ...base, id: title.id + "_s" + sn, seasonNumber: sn,
    latestAiredEpisode: 2, totalEpisodes: 3 };
  const episodes = createEpisodeStates({ ...season, trackedSeasonId: season.id }).map((ep, i) => ({
    ...ep, obtained: i < 2, verifiedFileIds: i < 2 ? ["old" + i] : [],
  }));
  await repo.saveWorkflowRunSnapshot({ accountId, connectedStorageId: driveId, title, season, episodes,
    workflowRun: { id: "first_" + sn + driveId, trackedSeasonId: season.id, auditEvents: [],
      kind: title.type === "movie" ? "movie_init" : "type1_package_init", status: "succeeded", startedAt: old, finishedAt: old },
    transferAttempts: [], decisions: [], notifications: [], resourceSnapshots: [] });
  const copy = { trackedSeasonId: season.id, episodeCode: episodes[0]!.episodeCode, storageId: driveId,
    fileIds: ["old0"], fileStatus: "missing_on_drive" as const, quality: "4K", sizeBytes: 2000000000,
    subtitleFiles: [{ fileId: "sub1", name: "原字幕.srt", sizeBytes: 123 }], runId: "first", recordedAt: old, verifiedAt: old };
  await repo.upsertEpisodeCopies!([copy]);
  await repo.upsertPlaybackProgress!(progress);
  return { season, copy, episodes };
}

const offer = { title: "复联4 2019 4K", providerPayload: { url: "magnet:?xt=urn:btih:" + "a".repeat(40) } };
const storageFor = (...ids: string[]) => new FakeStorageExecutor({ transferOutcomes: {
  snapshot_1_candidate_1: { status: "succeeded", providerMessage: "ok", files: ids.map(id => ({ id, episodeCode: null,
    name: id + ".mkv", storageDirectoryId: "", sizeBytes: 2222222222, providerFileId: id })) },
} });
const transfer: [string, unknown][] = [["viewResourceSnapshot", {}], ["transferCandidate", { snapshotId: "raw", candidateId: "s1-1" }]];
const queue = (repository: WorkflowRepository, id = "fill") =>
  queueCopyRepair({ repository, accountId, ...target, now, workflowRunId: id });

it.each(["old0", "new-file", "bare"])("repairs instead of acknowledging the old movie receipt (%s)", async id => {
  const repository = new InMemoryWorkflowRepository();
  const { season, copy } = await seed(repository);
  await repository.recordDeadLink({ key: "magnet:" + "a".repeat(40), kind: "magnet", permanent: false, reason: "无种", now: now() });
  const resourceProvider = new FakeResourceProvider({ keywordResults: { 复联4: [offer] } });
  const search = vi.spyOn(resourceProvider, "search");
  const storage = storageFor(id);
  const save = vi.spyOn(storage, "transfer");
  expect(await queue(repository)).toMatchObject({ status: "queued" });
  expect(await queue(repository, "another")).toMatchObject({ status: "already_running" });
  const result = await runQueuedMovieAcquisition({ repository, resourceProvider, moviesParentDirectoryId: "movies",
    storage, now, resolveAccountContext: async () => ({ agentMemory: false }),
    model: stub([...transfer, ["markObtained", id === "bare" ? { codes: ["MOVIE"] }
      : { episodes: [{ code: "MOVIE", videoFileIds: [id] }] }], ["finish", {}]]) });
  expect(search).toHaveBeenCalled();
  expect(save).toHaveBeenCalledTimes(1);
  const saved = await repository.getWorkflowRunSnapshot("fill");
  const [next] = await repository.listEpisodeCopies(season.id);
  if (id === "new-file") {
    expect(result).toMatchObject({ workflowStatus: "succeeded" });
    expect(next).toMatchObject({ fileIds: [id], subtitleFiles: copy.subtitleFiles, runId: "fill" });
    expect(next!.fileStatus).not.toBe("missing_on_drive");
    expect(await queue(repository, "no-repeat")).toMatchObject({ status: "already_completed" });
  } else {
    expect(["no_coverage", "failed"]).toContain(saved?.workflowRun.status);
    expect(saved?.notifications[0]?.report?.status).not.toBe("acquired");
    expect(next).toMatchObject({ fileStatus: "missing_on_drive", fileIds: copy.fileIds });
    expect(saved?.episodes[0]?.obtained).toBe(true);
  }
  expect(await repository.getPlaybackProgress(progress)).toMatchObject(progress);
  expect(await repository.listDeadLinkKeys({ now: now() })).toContain("magnet:" + "a".repeat(40));
});

it("does not let unshared drive metadata count as a playable movie", async () => {
  const repository = new InMemoryWorkflowRepository();
  const { copy } = await seed(repository);
  await repository.upsertConnectedStorage({ ...drive, id: "no-credential", providerUid: "other", payload: {} });
  await repository.upsertEpisodeCopies([{ ...copy, storageId: "no-credential", fileIds: ["not-shared"], fileStatus: "present" }]);
  expect((await queue(repository)).status).toBe("queued");
});

it("uses one request for the missing aired episodes across seasons without replacing healthy files", async () => {
  const repository = new InMemoryWorkflowRepository();
  const show = { ...movie, type: "anime" as const, id: "tmdb_tv_42", tmdbId: 42, title: "星海" };
  const first = await seed(repository, show), second = await seed(repository, show, 2);
  const resourceProvider = new FakeResourceProvider({ keywordResults: { 星海: [{ title: "星海 两季合辑" }] } });
  const storage = storageFor("part1", "part2");
  const save = vi.spyOn(storage, "transfer");
  const job = await queueCopyRepair({ repository, accountId, tmdbId: 42, mediaType: "anime", now, workflowRunId: "repair-tv" });
  expect(job.status).toBe("queued");
  const result = await runQueuedSeriesInitialization({ repository, resourceProvider, storageParentDirectoryId: "tv", storage, now,
    resolveAccountContext: async () => ({ agentMemory: false }),
    model: stub([...transfer, ["moveToSeason", { moves: [{ season: 1, fileIds: ["part1"] }, { season: 2, fileIds: ["part2"] }] }],
      ["markObtained", { episodes: [{ code: "S01E01", videoFileIds: ["part1"] }, { code: "S02E01", videoFileIds: ["part2"] }] }],
      ["discardStaging", {}], ["finish", {}]]) });
  expect(result).toMatchObject({ workflowStatus: "succeeded" });
  expect(save).toHaveBeenCalledTimes(1);
  for (const { season } of [first, second]) {
    const episodes = await repository.listEpisodeStates(season.id, accountId);
    expect(episodes.map(ep => ep.verifiedFileIds)).toEqual([["part" + season.seasonNumber], ["old1"], []]);
  }
});

it("rechecks only the recorded IDs and requires every part for explicit multipart bindings, never a global scan or a stale verdict", async () => {
  const repository = new InMemoryWorkflowRepository();
  const { copy } = await seed(repository);
  const split = { ...copy, bindingSource: "agent" as const, fileIds: ["old0", "part2"] };
  await repository.upsertEpisodeCopies([split]);
  const probeInventoryFile = vi.fn(async ({ fileId }: { fileId: string }) => fileId === "part2" ? "unknown" as const : "present" as const);
  const storage = { probeInventoryFile, listVideoFiles: vi.fn(async () => []) };
  const check = () => recheckEpisodeCopy({ repository, copy: split, storage, now });
  expect(await check()).toBe("unknown");
  expect(probeInventoryFile).toHaveBeenCalledTimes(2);
  expect(storage.listVideoFiles).not.toHaveBeenCalled();
  probeInventoryFile.mockResolvedValue("present");
  expect(await check()).toBe("restored");
  expect((await repository.listEpisodeCopies(copy.trackedSeasonId))[0]).toMatchObject({ fileIds: split.fileIds, subtitleFiles: copy.subtitleFiles, recordedAt: old });
  await repository.upsertEpisodeCopies([{ ...split, fileIds: ["replacement"], fileStatus: "present", runId: "later" }]);
  expect(await check()).toBe("stale");
  expect((await repository.listEpisodeCopies(copy.trackedSeasonId))[0]?.fileIds).toEqual(["replacement"]);
});

it("keeps surviving file IDs for legacy non-multipart candidate lists when one file is missing", async () => {
  const repository = new InMemoryWorkflowRepository();
  const { copy } = await seed(repository);
  const legacy = { ...copy, fileStatus: "present" as const, fileIds: ["dead-cand", "alive-cand"] };
  await repository.upsertEpisodeCopies([legacy]);
  const storage = {
    probeInventoryFile: vi.fn(async ({ fileId }: { fileId: string }) => fileId === "dead-cand" ? "missing" as const : "present" as const),
  };
  expect(await recheckEpisodeCopy({ repository, copy: legacy, storage, now })).toBe("present");
  const updatedLegacy = (await repository.listEpisodeCopies(copy.trackedSeasonId))[0]!;
  expect(updatedLegacy.fileStatus).not.toBe("missing_on_drive");
  expect(updatedLegacy.fileIds).toEqual(["alive-cand"]);
});

it("returns terminal status on replay of an existing repair workflowRunId instead of already_running", async () => {
  const repository = new InMemoryWorkflowRepository();
  await seed(repository);
  expect((await queue(repository, "done-run")).status).toBe("queued");
  const snap = (await repository.getWorkflowRunSnapshot("done-run", accountId))!;
  await repository.saveWorkflowRunSnapshot({ ...snap, keepCurrentEpisodes: true, workflowRun: {
    ...snap.workflowRun, status: "succeeded", finishedAt: now(),
  } });
  expect(await queue(repository, "done-run")).toEqual({ status: "already_completed", workflowRunId: "done-run" });
  expect((await queue(repository, "failed-run")).status).toBe("queued");
  const failSnap = (await repository.getWorkflowRunSnapshot("failed-run", accountId))!;
  await repository.saveWorkflowRunSnapshot({ ...failSnap, keepCurrentEpisodes: true, workflowRun: {
    ...failSnap.workflowRun, status: "failed", finishedAt: now(),
  } });
  expect(await queue(repository, "failed-run")).toEqual({ status: "not_retriable", workflowRunId: "failed-run" });
});

async function durableRepair(repository: WorkflowRepository, multi: boolean) {
  const { season, copy } = await seed(repository);
  const store = storageFor("replacement");
  const other = storageFor("replacement");
  if (multi) await repository.upsertConnectedStorage({ ...drive, id: "b", providerUid: "b" });
  const primaryAttempt = vi.spyOn(store, "transfer");
  const backupAttempt = vi.spyOn(other, "transfer");
  const drives = (multi ? [store, other] : [store]).map((storage, index) => ({
    storageId: index ? "b" : "a", label: "115", provider: "pan115", storage, parents: { movies: "movies", tv: "tv", anime: "anime" },
    space: { totalBytes: 1e12, usedBytes: multi && !index ? 1e12 : 0 },
  }));
  const queueId = "explicit-repair";
  expect((await queue(repository, "cancelled")).status).toBe("queued");
  expect(await repository.cancelQueuedWorkflowRun("cancelled", accountId)).toMatchObject({ status: "cancelled" });
  expect((await repository.listEpisodeCopies!(season.id))[0]).toMatchObject({ fileIds: copy.fileIds });
  expect((await queue(repository, queueId)).status).toBe("queued");
  const provider = new FakeResourceProvider({ keywordResults: { 复联4: [offer] } });
  const run = await runQueuedMovieAcquisition({ repository, storage: store, moviesParentDirectoryId: "movies", now,
    resolveAccountContext: async () => ({ agentMemory: false, drives }), resourceProvider: provider, model: stub([
      ...transfer, ["markObtained", { episodes: [{ code: "MOVIE", videoFileIds: [multi ? "b::replacement" : "replacement"] }] }],
      ["finish", {}],
    ]) });
  expect(run).toMatchObject({ workflowStatus: "succeeded" });
  expect(primaryAttempt).toHaveBeenCalledTimes(multi ? 0 : 1);
  expect(backupAttempt).toHaveBeenCalledTimes(multi ? 1 : 0);
  const copies = await repository.listEpisodeCopies!(season.id);
  const current = copies.find(c => c.storageId === (multi ? "b" : "a"))!;
  expect(current.fileIds).toEqual(["replacement"]);
  expect(current.fileStatus).not.toBe("missing_on_drive");
  expect(await repository.verifyCopyStatus!(copy, "present", now())).toBe(multi);
  expect(await repository.verifyCopyStatus!(current, "missing_on_drive", now())).toBe(true);
  expect(await repository.getPlaybackProgress!(progress)).toMatchObject(progress);
  expect((await repository.getWorkflowRunSnapshot(queueId, accountId))?.notifications[0]?.report?.status).toBe("acquired");
}

it("blocks the original dead fileId when repairing with a single active drive in drives[]", async () => {
  const repository = new InMemoryWorkflowRepository();
  const { season, copy } = await seed(repository);
  const store = storageFor("old0");
  const drives = [{
    storageId: "a", label: "115", provider: "pan115", storage: store, parents: { movies: "movies", tv: "tv", anime: "anime" },
    space: { totalBytes: 1e12, usedBytes: 0 },
  }];
  expect((await queue(repository, "single-dead")).status).toBe("queued");
  const provider = new FakeResourceProvider({ keywordResults: { 复联4: [offer] } });
  await runQueuedMovieAcquisition({ repository, storage: store, moviesParentDirectoryId: "movies", now,
    resolveAccountContext: async () => ({ agentMemory: false, drives }), resourceProvider: provider, model: stub([
      ...transfer, ["markObtained", { episodes: [{ code: "MOVIE", videoFileIds: ["old0"] }] }],
      ["finish", {}],
    ]) });
  const saved = await repository.getWorkflowRunSnapshot("single-dead", accountId);
  expect(["no_coverage", "failed"]).toContain(saved?.workflowRun.status);
  expect((await repository.listEpisodeCopies!(season.id))[0]).toMatchObject({ fileStatus: "missing_on_drive", fileIds: copy.fileIds });
});

it("does not let a stale failed repair overwrite a newer run reservation", async () => {
  const { handleWorkflowRunFailure, WorkflowRunReservationLostError } = await import("../src/index.js");
  const repository = new InMemoryWorkflowRepository();
  await seed(repository);
  expect((await queue(repository, "stale-repair")).status).toBe("queued");
  const claimed = (await repository.getWorkflowRunSnapshot("stale-repair", accountId))!;
  const saveSpy = vi.spyOn(repository, "saveWorkflowRunSnapshot").mockRejectedValueOnce(new WorkflowRunReservationLostError());
  const handled = await handleWorkflowRunFailure({
    claimed: { ...claimed, workflowRun: { ...claimed.workflowRun, status: "running" } },
    error: new Error("boom"),
    repository,
    now,
  });
  expect(saveSpy).toHaveBeenCalledWith(expect.objectContaining({ expectedRunning: expect.objectContaining({ id: "stale-repair" }) }));
  expect(handled.status).toBe("failed");
});

it("keeps the complete ordered video binding when a player confirms a missing part", async () => {
  const { createSqliteWorkflowRepository } = await import("../src/index.js");
  const sqlite = createSqliteWorkflowRepository({ path: ":memory:" });
  try {
    for (const repository of [sqlite, new InMemoryWorkflowRepository()]) {
      const { copy } = await seed(repository);
      const parts = { ...copy, bindingSource: "agent" as const, fileStatus: "present" as const, fileIds: ["part1", "part2"] };
      await repository.upsertEpisodeCopies([parts]);
      expect(await repository.markEpisodeCopyFileMissing({ ...parts, fileId: "part2", verifiedAt: now() })).toBe(true);
      expect(await repository.listEpisodeCopies(copy.trackedSeasonId)).toMatchObject([{
        fileStatus: "missing_on_drive", fileIds: parts.fileIds, subtitleFiles: parts.subtitleFiles,
      }]);
    }
  } finally { await sqlite.close(); }
});

it.each([true, false])("preserves state when SQLite repairs with physical drive routing (multi=%s)", async multi => {
  const { createSqliteWorkflowRepository } = await import("../src/index.js");
  const repo = createSqliteWorkflowRepository({ path: ":memory:" });
  try { await durableRepair(repo, multi); }
  finally { await repo.close(); }
});

const admin = process.env.MEDIA_TRACK_TEST_POSTGRES_ADMIN_URL;
it.skipIf(!admin)("checks PostgreSQL locks, stale verdicts and cross-drive repair in an isolated schema", async () => {
  const { default: pg } = await import("pg");
  const { PostgresWorkflowRepository } = await import("../src/index.js");
  const schema = "repair_" + crypto.randomUUID().replaceAll("-", "");
  const pool = new pg.Pool({ connectionString: admin!, options: "-c search_path=" + schema });
  await pool.query("CREATE SCHEMA " + schema);
  try { await durableRepair(new PostgresWorkflowRepository(pool), true); }
  finally {
    await pool.query("DROP SCHEMA " + schema + " CASCADE");
    await pool.end();
  }
});
