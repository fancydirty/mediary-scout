import Database from "better-sqlite3";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEpisodeStates, DEFAULT_ACCOUNT_ID, SqliteWorkflowRepository, type NotificationEvent, type WorkflowRun } from "@media-track/workflow";
import { casLeaseRecord, CINEMA_KEY, authorReplicaRecord, deriveVaultKeys, EnvelopeReplicaAdapter, generateMasterSyncKey, formatSyncPairingUri, parseSyncPairingUri, MediarySyncHttpClient,
  MOBILE_ACTIVE_RUNS_SETTING_KEY, MOBILE_FEED_DIGEST_SETTING_KEY, MOBILE_SYNCED_LLM_SETTING_KEY, parseMobileActiveRuns, parseMobileFeedDigest,
  parseMobileSyncedLlm, runSyncCycle, tryAcquireOrRenewLease, releaseLease } from "@media-track/workflow/sync";
import { createMemoryReplicaStore } from "../../../../packages/workflow/src/mobile-testing/index.js";
import { workerFixture } from "./test-worker";

const accountId = DEFAULT_ACCOUNT_ID;
const serverUrl = "http://sync.example:8484";
const configKey = "sync:v1:local_config";
const dnsLookup = vi.hoisted(() => vi.fn());
vi.mock("server-only", () => ({}));
vi.mock("node:dns/promises", async importOriginal => ({ ...await importOriginal<typeof import("node:dns/promises")>(), lookup: dnsLookup }));

const time = "2026-03-11T12:00:00.000Z";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  dnsLookup.mockReset();
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

async function setup(options?: { clockOffsetMs?: number }) {
  vi.resetModules();
  const folder = await mkdtemp(join(tmpdir(), "mediary-sync-service-"));
  cleanups.push(() => rm(folder, { recursive: true, force: true }));
  vi.stubEnv("MEDIA_TRACK_SQLITE_PATH", join(folder, "local.db"));
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  vi.stubEnv("MEDIA_TRACK_STORAGE_ADAPTER", "115");
  vi.stubEnv("MEDIARY_SYNC_URL", "https://sync.mediaryscout.app");
  vi.stubEnv("MEDIARY_SYNC_ALLOW_PRIVATE_ENDPOINTS", "1");
  const worker = workerFixture(() => Date.now() + (options?.clockOffsetMs ?? 0));
  cleanups.push(worker.close);
  let online = true;
  let drive: (url: URL, init?: RequestInit) => Promise<Response> = async url => { throw new Error(`Unexpected drive call: ${url.host}`); };
  let observations = 0;
  let afterSyncFetch: ((url: URL, response: Response) => Promise<void>) | undefined;
  const fetchStub = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname === "127.0.0.1" && url.pathname.startsWith("/custom/v1/")) {
      return worker.transport(new URL(url.pathname.slice("/custom".length) + url.search, serverUrl), init);
    }
    if (url.hostname !== "sync.example") return drive(url, init);
    if (!online) throw new TypeError("offline");
    if (url.pathname.endsWith("/status")) observations++;
    const response = await worker.transport(url, init);
    await afterSyncFetch?.(url, response);
    return response;
  });
  vi.stubGlobal("fetch", fetchStub);
  const service = await import("./index");
  const runtime = await import("../workflow-runtime");
  const { RepositorySyncAdapter } = await import("./repository-adapter");
  const sql = new Database(":memory:");
  cleanups.push(() => { sql.close(); });
  const peer = new SqliteWorkflowRepository(sql);
  const repo = runtime.getWorkflowRepository();
  async function peerSync(master: Uint8Array) {
    const keys = await deriveVaultKeys(master);
    const client = new MediarySyncHttpClient(serverUrl, keys, undefined, { allowInsecureHttp: true });
    return runSyncCycle({ keys, client, deviceId: "peer", adapter: new RepositorySyncAdapter(peer, accountId, "peer", { rootDir: join(folder, "peer") }) });
  }
  return { service, runtime, repo, peer, peerSync, fetchStub, worker, observations: () => observations,
    offline: () => { online = false; }, online: () => { online = true; }, driveFetch: (handler: typeof drive) => { drive = handler; },
    afterSyncFetch: (hook: typeof afterSyncFetch) => { afterSyncFetch = hook; },
    readConfig: async () => JSON.parse((await repo.getAccountSetting(accountId, configKey))!),
  };
}

describe("Mediary Sync runtime", () => {
  it("exports Primary-only snapshots through the encrypted Worker and does not write on idle cycles", async () => {
    const { service, runtime, repo, worker, fetchStub, offline, online } = await setup();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const now = Date.parse(time);
    vi.setSystemTime(now);
    const iso = (delta: number) => new Date(now + delta).toISOString();
    await repo.setAccountSetting(accountId, "llm_base_url", "https://token-plan-sgp.xiaomimimo.com/v1/");
    await repo.setAccountSetting(accountId, "llm_model_id", "mimo-v2.6-pro");
    await repo.setAccountSetting(accountId, "llm_api_key", "fake-mimo-key");
    const storage = { accountId, provider: "pan123", id: "drive-one", providerUid: "home-drive", label: "家里云盘", payload: { token: "fake" }, createdAt: iso(-2 * 86_400_000) };
    await repo.upsertConnectedStorage(storage);
    await repo.setConnectedStorageStatus(storage.id, "frozen", "private internal error", iso(-15_000));
    await repo.setSetting(runtime.LAST_SWEEP_COMPLETED_AT_SETTING_KEY, iso(-240_000));

    type FixtureRun = Pick<WorkflowRun, "id" | "status"> & Partial<Pick<WorkflowRun, "kind" | "progress" | "finishedAt">>;
    const save = async (tmdbId: number, titleName: string, run: FixtureRun, notices: NotificationEvent[] = []) => {
      const title = { id: `tmdb_tv_${tmdbId}`, tmdbId, type: "anime" as const, title: titleName, originalTitle: titleName, year: 2026,
        aliases: [], posterPath: "/poster.jpg", ...(tmdbId === 42 ? { backdropPath: "/registered.jpg" } : {}) };
      const season = { id: `${title.id}_s1`, mediaTitleId: title.id, seasonNumber: 1, status: "active" as const, qualityPreference: "any",
        storageDirectoryId: "folder", totalEpisodes: 1, latestAiredEpisode: 1, latestAiredSource: "metadata" as const };
      const episodes = createEpisodeStates({ trackedSeasonId: season.id, seasonNumber: 1, totalEpisodes: 1, latestAiredEpisode: 1 });
      await repo.saveWorkflowRunSnapshot({ title, season, accountId, connectedStorageId: storage.id, episodes,
        workflowRun: { kind: "type2_init", finishedAt: null, trackedSeasonId: season.id, startedAt: run.finishedAt ?? iso(-30_000), auditEvents: [], ...run },
        resourceSnapshots: [], decisions: [], transferAttempts: [], notifications: notices });
    };
    await save(41, "上周的剧", { id: "expired", status: "succeeded", finishedAt: iso(-13 * 86_400_000) }, [{
      id: "expired-receipt", workflowRunId: "expired", kind: "season_updated", title: "上周的剧", body: "新增一集", createdAt: iso(-13 * 86_400_000),
      report: { tmdbId: 41, mediaType: "tv", titleName: "上周的剧", seasonLabel: "第 1 季", status: "airing", lines: [],
        newlyObtained: ["S01E01"], realMissing: [] },
    }]);
    await save(42, "落盘剧", { id: "notice-run", status: "succeeded", finishedAt: iso(-6 * 86_400_000) }, [{
      id: "landed-test", workflowRunId: "notice-run", kind: "season_updated", title: "落盘剧", body: "新增一集", createdAt: iso(-6 * 86_400_000),
      report: { tmdbId: 42, mediaType: "anime", titleName: "落盘剧", seasonLabel: "第 1 季", status: "airing", lines: ["新增 1 集"],
        newlyObtained: ["S01E01"], realMissing: [], fileCount: 1, totalBytes: 2 * 1000 ** 3, driveLabels: ["123"] },
    }]);
    await save(43, "失败剧", { id: "failed-run", status: "failed", finishedAt: iso(-300_000) }, [{
      id: "failed-test", workflowRunId: "failed-run", kind: "transfer_failed", title: "失败剧", body: "转存失败", createdAt: iso(-300_000), trigger: "scheduled",
      report: { tmdbId: 43, mediaType: "tv", titleName: "失败剧", seasonLabel: "第 1 季", status: "failed", lines: ["转存失败"], newlyObtained: [], realMissing: [] },
    }]);
    await save(44, "巡检剧", { id: "check-run", status: "succeeded", finishedAt: iso(-25 * 60_000), kind: "type3_monitor" }, [{
      id: "routine-test", workflowRunId: "check-run", kind: "already_current", title: "巡检剧", body: "已是最新", createdAt: iso(-25 * 60_000), trigger: "scheduled",
      report: { tmdbId: 44, mediaType: "anime", titleName: "巡检剧", seasonLabel: "第 1 季", status: "airing", lines: ["已是最新"], newlyObtained: [], realMissing: [] },
    }]);
    await repo.upsertTmdbEnrichment!({ tmdbKind: "tv", tmdbId: 44, seasonNumber: 1, fetchedAt: time,
      seasonData: { seasonNumber: 1, name: "第一季", overview: "", airDate: null, posterPath: null, episodes: [{
        episodeNumber: 2, name: "回家", overview: "", airDate: "2026-03-14", runtimeMinutes: null, stillPath: null, voteAverage: null,
      }] } });
    const running = { id: "watch-run", status: "running" as const, progress: { activity: "搜索", phase: "search", percent: 17, updatedAt: iso(-1000) } };
    await save(45, "进行剧", running);
    await save(46, "隐身清理", { id: "background-cleanup", kind: "staging_recovery", status: "queued" });

    const enabled = await service.enableMediarySync({ accountId, serverUrl, driveModes: { [storage.id]: "synced" } });
    if (!enabled.ok) throw new Error(enabled.message);
    const keys = await deriveVaultKeys(parseSyncPairingUri(enabled.reveal.pairingUri).masterBytes);
    const client = new MediarySyncHttpClient(serverUrl, keys, worker.transport, { allowInsecureHttp: true });
    const store = createMemoryReplicaStore();
    const deviceId = "mobile";
    const mobile = new EnvelopeReplicaAdapter({ store, deviceId });
    const syncMobile = () => runSyncCycle({ client, keys, deviceId, adapter: mobile });
    const remote = async (key: string) => (await mobile.getLocalRecord("setting", key))?.envelope.payload;
    const mobileLlm = async () => parseMobileSyncedLlm(await remote(MOBILE_SYNCED_LLM_SETTING_KEY));
    const mobileRuns = async () => parseMobileActiveRuns(await remote(MOBILE_ACTIVE_RUNS_SETTING_KEY));
    const sync = () => service.runMediarySyncNow(accountId);
    expect(await sync()).toMatchObject({ ok: true });
    expect(await syncMobile()).toMatchObject({ pushed: 0 });
    expect(await mobileLlm()).toEqual({ v: 1, mode: "synced_primary", baseUrl: "https://token-plan-sgp.xiaomimimo.com/v1",
      apiKey: "fake-mimo-key", model: "mimo-v2.6-pro", displayLabel: "mimo-v2.6-pro" });
    const digest = parseMobileFeedDigest(await remote(MOBILE_FEED_DIGEST_SETTING_KEY));
    expect(digest).toMatchObject({ generatedAt: iso(-15_000), patrol: { checkedCount: 2, lastCheckedAt: iso(-240_000) },
      attention: [{ id: "drive_frozen:123:home-drive", kind: "drive_frozen", driveLabel: "家里云盘" },
        { id: "failed-test", kind: "transfer_failed", titleKey: "tv:43", driveKey: "123:home-drive" }],
      landed: [{ id: "landed-test", titleKey: "tv:42", seasonNumber: 1, episodeNumber: 1, posterPath: "/poster.jpg", backdropPath: "/registered.jpg", driveLabels: ["123"], sizeLabel: expect.stringMatching(/^约 .* GB$/) }],
      // The fixture includes an already_current receipt, yet E01 is aired and absent.
      // It must remain distinct from the upcoming confirmed schedule for E02.
      scheduled: [
        { titleKey: "tv:44", seasonNumber: 1, episodeNumber: 1, dateIso: "2026-03-11", outcome: true, label: "S01E01 · 已播，等待获取", obtained: false },
        { titleKey: "tv:44", seasonNumber: 1, episodeNumber: 2, dateIso: "2026-03-14", label: "更新 S01E02 · 回家", obtained: false },
      ],
    });
    expect((await mobile.getLocalRecord("drive", "123:home-drive"))?.envelope.payload?.frozen).toBe(true);
    expect(await mobileRuns()).toMatchObject({ updatedAt: iso(-1000), runs: [
      { runId: running.id, kind: "acquire", status: "running", phase: "searching", percent: 17 },
      { runId: "failed-run", status: "failed", phase: "failed" }, { runId: "check-run", kind: "patrol", status: "succeeded", phase: "completed", percent: 100 },
    ] });
    const idleSeq = (await client.status()).nextSeq;
    vi.setSystemTime(now + 1000);
    expect(await sync()).toMatchObject({ ok: true, status: { lastSyncResult: { pushed: 0 } } });
    expect((await client.status()).nextSeq).toBe(idleSeq);
    expect(fetchStub.mock.calls.every(([url]) => new URL(String(url)).host === new URL(serverUrl).host)).toBe(true);

    const progressRepo = runtime.withMobileProgressSync(repo);
    const update = (phase: string, percent: number) => progressRepo.updateWorkflowRunProgress(running.id,
      { phase, percent, activity: "工具调用", updatedAt: new Date().toISOString() }, accountId);
    await update("transfer", 40);
    await vi.waitFor(async () => {
      await syncMobile();
      expect((await mobileRuns())?.runs[0]).toMatchObject({ phase: "transferring", percent: 40 });
    });
    const afterFirstProgress = (await client.status()).nextSeq;
    await update("verify", 65);
    await update("verify", 81);
    expect((await client.status()).nextSeq).toBe(afterFirstProgress);
    await vi.advanceTimersByTimeAsync(4000);
    await vi.waitFor(async () => {
      await syncMobile();
      expect((await mobileRuns())?.runs[0]).toMatchObject({ phase: "verifying", percent: 81 });
    });
    expect((await client.status()).nextSeq).toBe(afterFirstProgress + 1);

    await save(45, "进行剧", { id: running.id, status: "succeeded", finishedAt: iso(6000) });
    vi.setSystemTime(now + 6000);
    await sync();
    await syncMobile();
    const completed = await mobileRuns();
    expect(completed?.runs.find(r => r.runId === running.id)).toMatchObject({ phase: "completed", percent: 100 });
    vi.setSystemTime(now + 6 * 60_000);
    expect(await sync()).toMatchObject({ ok: true, status: { lastSyncResult: { pushed: 0 } } });
    await syncMobile();
    expect(await mobileRuns()).toEqual(completed);
    vi.setSystemTime(now + 31 * 60_000);
    expect(await sync()).toMatchObject({ ok: true, status: { lastSyncResult: { pushed: 1 } } });
    await syncMobile();
    expect(await mobileRuns()).toEqual({ v: 1, updatedAt: null, runs: [] });
    expect(await sync()).toMatchObject({ ok: true, status: { lastSyncResult: { pushed: 0 } } });

    await repo.setAccountSetting(accountId, "llm_base_url", "http://192.168.1.5:11434");
    await repo.setAccountSetting(accountId, "llm_api_key", "test-lan-secret");
    await sync();
    await syncMobile();
    const fallback = await mobileLlm();
    expect(fallback).toMatchObject({ mode: "kilo_free", fallbackReason: "private_primary_endpoint" });
    expect(JSON.stringify(await remote(MOBILE_SYNCED_LLM_SETTING_KEY))).not.toMatch(/192\.168\.1\.5|test-lan-secret/);

    // A pending Primary write created before demotion may not leak after it.
    await repo.setAccountSetting(accountId, "llm_base_url", "https://other-model.example.com/v1");
    await repo.setAccountSetting(accountId, "llm_api_key", "follower-only");
    offline();
    expect(await sync()).toMatchObject({ ok: false });
    const staged = await repo.getSyncStateRecord!({ accountId, coll: "setting", logicalKey: MOBILE_SYNCED_LLM_SETTING_KEY });
    expect(staged?.localHash).not.toBe(staged?.pushedHash);
    // A second device recovered the cinema while the old host was asleep.
    const cinema = (await service.getSyncStatusSnapshot(accountId)).cinema!;
    expect(await casLeaseRecord({ client, keys, deviceId, logicalKey: CINEMA_KEY, expectedRev: cinema.rev,
      next: { payload: { v: 1, hostId: "new-host", standbyIds: [], times: cinema.times, completed: null } } })).toMatchObject({ ok: true });
    online();
    for (const key of [MOBILE_SYNCED_LLM_SETTING_KEY, MOBILE_FEED_DIGEST_SETTING_KEY, MOBILE_ACTIVE_RUNS_SETTING_KEY]) {
      await repo.setAccountSetting(accountId, key, "local override attempt");
      await expect(authorReplicaRecord({ coll: "setting", logicalKey: key, payload: { value: "mobile override attempt" }, store, deviceId })).rejects.toThrow(TypeError);
    }
    expect(await sync()).toMatchObject({ ok: true });
    expect(await syncMobile()).toMatchObject({ pushed: 0 });
    expect(await mobileLlm()).toEqual(fallback);
    expect(parseMobileFeedDigest(await remote(MOBILE_FEED_DIGEST_SETTING_KEY))).toEqual(digest);
    expect(await mobileRuns()).toEqual({ v: 1, updatedAt: null, runs: [] });
    expect(await repo.getAccountSetting(accountId, "llm_base_url")).toBe("https://other-model.example.com/v1");
    expect(await repo.getAccountSetting(accountId, "llm_api_key")).toBe("follower-only");
  });

  it("pairs a custom endpoint on a fresh 0-drive follower and pulls before the queue's drive gate", async () => {
    const { service, runtime, repo, peer, peerSync, fetchStub } = await setup();
    const master = generateMasterSyncKey();
    await peer.upsertConnectedStorage({ accountId, id: "cs_peer", provider: "pan123", providerUid: "abc", label: "my drive",
      payload: { token: "fake-token" }, createdAt: time });
    await peerSync(master);
    expect(await repo.hasAnyConnectedStorage()).toBe(false);
    expect(await service.pairMediarySync({ accountId, keyOrUri: formatSyncPairingUri(master, serverUrl) })).toMatchObject({ ok: true, status: { role: "follower", serverUrl } });
    expect(await runtime.runScheduledType3()).toEqual({ skipped: "not_primary", outcomes: [] });
    expect(await runtime.runScheduledType3({ force: true })).toEqual({ skipped: "not_primary", outcomes: [] });
    expect(await runtime.startManualPatrolInBackground()).toEqual({ started: false, reason: "not_primary" });
    expect(await runtime.recoverOrphanedRuns()).toBe(0);
    const { drainQueueOnce } = await import("../background-worker");
    const runNext = vi.fn(async () => ({ status: "idle" }));
    await drainQueueOnce({ runNext, runScheduled: runtime.runScheduledType3, sync: service.runMediarySyncTickIfDue,
      isDriveConfigured: runtime.workerHasConfiguredDrive });
    expect(runNext).toHaveBeenCalledOnce();
    const status = await service.getSyncStatusSnapshot(accountId, { probeRemote: true });
    expect(status).toMatchObject({ enabled: true, role: "follower", isCustomServerUrl: true, remoteQuota: { exists: true },
      drives: [expect.objectContaining({ provider: "pan123", singleSessionSensitive: true })] });
    expect(status.maskedKey).toMatch(/^MS1-.{4}-••••-••••-.{4}$/);
    expect(fetchStub.mock.calls.every(([url]) => String(url).startsWith(serverUrl))).toBe(true);
  });

  it("serializes cycles, denies a second Primary, distinguishes offline denial, and requires explicit handoff for demotion", async () => {
    const { service, offline, online, observations } = await setup();
    const activation = await service.enableMediarySync({ accountId, serverUrl });
    if (!activation.ok) throw new Error(activation.message);
    expect(activation.reveal.qrDataUrl).toMatch(/^data:image\/png;base64,/);
    const parsed = parseSyncPairingUri(activation.reveal.pairingUri);
    expect(parsed.serverUrl).toBe(serverUrl);
    const keys = await deriveVaultKeys(parsed.masterBytes);
    const primary = { client: new MediarySyncHttpClient(serverUrl, keys, undefined, { allowInsecureHttp: true }),
      keys, deviceId: "remote-primary", purpose: "patrol" };
    const lease = await tryAcquireOrRenewLease({ ...primary, ttlMs: 120_000 });
    expect(lease).not.toBeNull();
    expect(await service.canCurrentDeviceRunScheduledPatrol()).toEqual({ allowed: false, reason: "not_primary" });
    offline();
    expect(await service.canCurrentDeviceRunScheduledPatrol()).toEqual({ allowed: false, reason: "not_primary" });
    online();
    expect(await releaseLease(primary, lease!)).toBe(true);
    const before = observations();
    const cycles = await Promise.all([service.runMediarySyncNow(accountId), service.runMediarySyncNow(accountId)]);
    expect(cycles.every(value => value.ok)).toBe(true);
    expect(observations() - before).toBe(1); // The second cycle reuses the healthy grant.
    expect((await service.getSyncStatusSnapshot(accountId)).patrolLease).toMatchObject({ holderIsSelf: true, active: true });
    offline();
    expect(await service.canCurrentDeviceRunScheduledPatrol()).toEqual({ allowed: true, leaseDeadlineMs: expect.any(Number) });
    online();
    expect(await service.updateMediarySyncRole({ accountId, role: "follower" })).toMatchObject({ ok: false, code: "host_required" });
    expect(await tryAcquireOrRenewLease({ ...primary, ttlMs: 120_000 })).toBeNull();
    const rotated = await service.rotateMediarySyncKey({ accountId, wipePreviousRemoteVault: true });
    if (!rotated.ok) throw new Error(rotated.message);
    expect(rotated.reveal.vaultId).not.toBe(activation.reveal.vaultId);
    expect(parseSyncPairingUri(rotated.reveal.pairingUri).serverUrl).toBe(serverUrl);
    expect(await service.revealMediarySyncPairing(accountId)).toMatchObject({ reveal: { formattedKey: rotated.reveal.formattedKey } });
    expect(await service.unlinkMediarySync({ accountId })).toMatchObject({ ok: true, status: { enabled: false, maskedKey: null } });
  });

  it("never starts offline work without a grant or at its deadline, even with server clock skew", async () => {
    const { service, runtime, offline, online, readConfig } = await setup({ clockOffsetMs: 3_600_000 });
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    expect(await service.enableMediarySync({ accountId, serverUrl })).toMatchObject({ ok: true });
    offline();
    expect(await service.canCurrentDeviceRunScheduledPatrol()).toMatchObject({ allowed: false });
    online();
    expect(await service.canCurrentDeviceRunScheduledPatrol()).toEqual({ allowed: true, leaseDeadlineMs: start + service.PATROL_LEASE_TTL_MS });
    const config = await readConfig();
    expect(config.leaseGrant.payload.expiresAt - config.leaseValidUntilLocalMs).toBe(3_600_000);
    offline();
    vi.setSystemTime(config.leaseValidUntilLocalMs - 1);
    expect(await service.canCurrentDeviceRunScheduledPatrol()).toMatchObject({ allowed: true });
    vi.setSystemTime(config.leaseValidUntilLocalMs);
    expect(await runtime.runScheduledType3({ force: true })).toEqual({ skipped: "not_primary", outcomes: [] });
  });

  it("pulls the previous executor's last completion even if the host synced six seconds before reacquiring patrol", async () => {
    const { service, runtime, repo } = await setup();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(time));
    const start = Date.now();
    const enabled = await service.enableMediarySync({ accountId, serverUrl });
    if (!enabled.ok) throw new Error(enabled.message);
    const keys = await deriveVaultKeys(parseSyncPairingUri(enabled.reveal.pairingUri).masterBytes);
    const peer = { client: new MediarySyncHttpClient(serverUrl, keys, undefined, { allowInsecureHttp: true }), keys, deviceId: "prior" };
    expect(await tryAcquireOrRenewLease({ ...peer, purpose: "patrol", ttlMs: 120_000 })).not.toBeNull();
    const active = await service.runMediarySyncNow(accountId);
    if (!active.ok) throw new Error(active.message);
    vi.setSystemTime(start + 115_000);
    expect(await service.reconcileMediarySyncOrdersNow(accountId)).toMatchObject({ ok: true });
    vi.setSystemTime(start + 118_000);
    const finished = await casLeaseRecord({ ...peer, logicalKey: CINEMA_KEY, expectedRev: active.status.cinema!.rev,
      next: { payload: { v: 1, hostId: active.status.deviceId, standbyIds: [], times: ["06:00"],
        completed: { date: "2026-03-11", slots: ["06:00"] } } } });
    expect(finished.ok).toBe(true);
    vi.setSystemTime(start + 121_000);
    const prune = vi.spyOn(repo, "pruneFinishedWorkflowRuns");
    expect(await runtime.runScheduledType3()).toEqual({ skipped: "already_swept_today", outcomes: [] });
    expect(prune).not.toHaveBeenCalled();
    expect((await service.getSyncStatusSnapshot(accountId)).patrolLease.holderIsSelf).toBe(true);
  });

  it("keeps the updater busy during the manual lease gate and rechecks the hold after it", async () => {
    const { runtime, repo } = await setup();
    const { inFlightCount, setUpdateHold, clearUpdateHold } = await import("../update-hold");
    let release!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    const getSetting = repo.getAccountSetting.bind(repo);
    const read = vi.spyOn(repo, "getAccountSetting").mockImplementation(async (id, key) => {
      if (key === configKey) await paused;
      return getSetting(id, key);
    });
    const start = runtime.startManualPatrolInBackground();
    try {
      await vi.waitFor(() => expect(read).toHaveBeenCalledWith(accountId, configKey));
      expect(inFlightCount()).toBe(1);
      setUpdateHold(Date.now());
      release();
      expect(await start).toEqual({ started: false, reason: "update_in_progress" });
      expect(inFlightCount()).toBe(0);
    } finally {
      release();
      try {
        await start;
      } finally {
        clearUpdateHold();
        read.mockRestore();
      }
    }
  });

  it("does not claim a schedule or prune history if its lease expires during the schedule read", async () => {
    const { service, runtime, repo, readConfig } = await setup();
    vi.useFakeTimers({ toFake: ["Date"] });
    expect(await service.enableMediarySync({ accountId, serverUrl })).toMatchObject({ ok: true });
    let releaseSchedule!: () => void;
    const schedule = new Promise<void>((resolve) => { releaseSchedule = resolve; });
    const getSetting = repo.getSetting.bind(repo);
    const read = vi.spyOn(repo, "getSetting").mockImplementation(async (key) => {
      if (key !== runtime.DAILY_SWEEP_TIMES_SETTING_KEY) return getSetting(key);
      await schedule;
      return JSON.stringify(["00:00"]);
    });
    const write = vi.spyOn(repo, "setSetting");
    const prune = vi.spyOn(repo, "pruneFinishedWorkflowRuns");
    const patrol = runtime.runScheduledType3();
    try {
      await vi.waitFor(() => expect(read).toHaveBeenCalledWith(runtime.DAILY_SWEEP_TIMES_SETTING_KEY));
      vi.setSystemTime((await readConfig()).leaseValidUntilLocalMs);
      releaseSchedule();
      expect(await patrol).toEqual({ skipped: "not_primary", outcomes: [] });
      expect(write).not.toHaveBeenCalledWith(runtime.LAST_SWEEP_CLAIMS_SETTING_KEY, expect.any(String));
      expect(prune).not.toHaveBeenCalled();
    } finally {
      releaseSchedule();
      await Promise.allSettled([patrol]);
      read.mockRestore();
      write.mockRestore();
      prune.mockRestore();
    }
  });

  it("heartbeats during forced patrol and stops when its deadline passes before renewal completes", async () => {
    const { service, runtime, repo, afterSyncFetch, readConfig } = await setup();
    const { inFlightCount } = await import("../update-hold");
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    expect(await service.enableMediarySync({ accountId, serverUrl })).toMatchObject({ ok: true });
    let walkStarted!: () => void, continueWalk!: () => void, renewStarted!: () => void, continueRenew!: () => void;
    const walking = new Promise<void>(resolve => { walkStarted = resolve; });
    const walkGate = new Promise<void>(resolve => { continueWalk = resolve; });
    const renewing = new Promise<void>(resolve => { renewStarted = resolve; });
    const renewGate = new Promise<void>(resolve => { continueRenew = resolve; });
    vi.spyOn(repo, "listAllTrackedSeasonStates").mockImplementationOnce(async () => { walkStarted(); await walkGate; return []; });
    const patrol = runtime.runScheduledType3({ force: true });
    await walking;
    afterSyncFetch(async url => {
      if (url.pathname.endsWith("/status")) { renewStarted(); await renewGate; }
    });
    try {
      await vi.advanceTimersByTimeAsync(service.PATROL_LEASE_TTL_MS / 2);
      await renewing;
      vi.setSystemTime((await readConfig()).leaseValidUntilLocalMs);
      continueWalk();
      expect(await patrol).toEqual({ skipped: "not_primary", outcomes: [] });
      expect(inFlightCount()).toBe(1); // the blocked renewal has not written its result yet
    } finally {
      continueWalk();
      continueRenew();
      afterSyncFetch(undefined);
      await service.canCurrentDeviceRunScheduledPatrol(); // drain the account lock before teardown
    }
    expect(inFlightCount()).toBe(0);
  });

  it.each(["enable", "pair"] as const)("applies drive consent before the first %s sync", async action => {
    const { service, repo, peer, peerSync } = await setup();
    const master = generateMasterSyncKey();
    await repo.upsertConnectedStorage({ accountId, id: "cs_private", provider: "pan123", providerUid: "private", label: "Private",
      payload: { token: "not-for-peers", meta: { credentialEpoch: 50 } }, createdAt: time });
    if (action === "pair") {
      await peer.setAccountSetting(accountId, "patrol_paused_tv_ids", "2");
      await peerSync(master);
    }
    const enabled = action === "enable"
      ? await service.enableMediarySync({ accountId, serverUrl, driveModes: { cs_private: "local_override" } })
      : await service.pairMediarySync({ accountId, confirmMerge: true, keyOrUri: formatSyncPairingUri(master, serverUrl), driveModes: { "123:private": "local_override" } });
    expect(enabled).toMatchObject({ ok: true, status: { drives: [{ credentialMode: "local_override", credentialModeExplicit: true }] } });
    expect(JSON.parse((await repo.getAccountSetting(accountId, "sync:v1:drive_modes"))!)).toEqual({ "123:private": "local_override" });
    expect(await service.runMediarySyncNow(accountId)).toMatchObject({ ok: true });
    const state = await repo.getSyncStateRecord!({ accountId, coll: "drive", logicalKey: "123:private" });
    if (action === "enable") expect(state!.envelopeJson).not.toContain("not-for-peers");
    else expect(state).toBeNull(); // A viewer never adds an old standalone drive to the group.
    await peerSync("reveal" in enabled ? parseSyncPairingUri(enabled.reveal.pairingUri).masterBytes : master);
    const mirrored = await peer.findConnectedStorageByUid("pan123", "private");
    if (action === "enable") expect(mirrored).toMatchObject({ label: "Private", payload: {} });
    else expect(mirrored).toBeNull();
    expect(await repo.findConnectedStorageByUid("pan123", "private")).toMatchObject({ payload: { token: "not-for-peers" } });
  });

  it("defaults single-session pan123 drives to synced unless the owner opts out", async () => {
    const { service, repo, peer, peerSync } = await setup();
    await repo.upsertConnectedStorage({ accountId, id: "cs_123", provider: "pan123", providerUid: "u123", label: "123盘",
      payload: { token: "synced-token", meta: { credentialEpoch: 9 } }, createdAt: time });
    expect((await service.getSyncStatusSnapshot(accountId)).drives[0]).toMatchObject({
      credentialMode: "synced", credentialModeExplicit: false, credentialEpoch: 9,
    });
    const enabled = await service.enableMediarySync({ accountId, serverUrl, driveModes: { cs_123: "synced" } });
    if (!enabled.ok) throw new Error(enabled.message);
    expect(enabled.status.drives[0]).toMatchObject({ credentialMode: "synced", credentialModeExplicit: true, credentialEpoch: 9 });
    expect(await service.runMediarySyncNow(accountId)).toMatchObject({ ok: true });
    const { masterBytes } = parseSyncPairingUri(enabled.reveal.pairingUri);
    await peerSync(masterBytes);
    expect(await peer.findConnectedStorageByUid("pan123", "u123")).toMatchObject({ payload: { token: "synced-token", meta: { credentialEpoch: 9 } } });
  });

  it("initializes a fresh assignment when moving an active cinema to an empty relay", async () => {
    const { service, repo, driveFetch } = await setup();
    const destination = workerFixture(undefined, { requireDeviceHeader: true });
    cleanups.push(destination.close);
    const otherUrl = "http://127.0.0.1:8486";
    driveFetch(async (url, init) => {
      expect(url.origin).toBe(otherUrl);
      return destination.transport(url, init);
    });
    const enabled = await service.enableMediarySync({ accountId, serverUrl });
    if (!enabled.ok) throw new Error(enabled.message);
    await service.runMediarySyncNow(accountId);
    await repo.setSetting("daily_sweep_times", '["07:40"]');
    expect(await service.runMediarySyncNow(accountId)).toMatchObject({ ok: true, status: { cinema: { rev: 2 } } });
    expect(await service.updateMediarySyncRole({ accountId, serverUrl: otherUrl })).toMatchObject({ ok: true });
    const current = await service.runMediarySyncNow(accountId);
    expect(current).toMatchObject({ ok: true, status: { cinema: { rev: 1, hostId: enabled.status.deviceId, times: ["07:40"] } } });
    const keys = await deriveVaultKeys(parseSyncPairingUri(enabled.reveal.pairingUri).masterBytes);
    const client = new MediarySyncHttpClient(otherUrl, keys, destination.transport, { allowInsecureHttp: true });
    const page = await client.changes();
    expect(page.changes.filter(c => c.coll === "lease")).toHaveLength(2);
  });

  it.each(["unlink", "rotate", "endpoint reset"] as const)("cannot overwrite a config generation changed by a concurrent %s", async action => {
    const { service, repo, readConfig, afterSyncFetch } = await setup();
    expect(await service.enableMediarySync({ accountId, role: "follower", serverUrl })).toMatchObject({ ok: true });
    await repo.setAccountSetting(accountId, "patrol_paused_tv_ids", "3");
    const before = await readConfig();
    let replacement: string | null = null;
    afterSyncFetch(async url => {
      if (!url.pathname.endsWith("/changes")) return;
      afterSyncFetch(undefined);
      // A separate command process has its own JS mutex, but the same database.
      vi.resetModules();
      const otherService = await import("./index");
      const result = action === "unlink" ? await otherService.unlinkMediarySync({ accountId })
        : action === "rotate" ? await otherService.rotateMediarySyncKey({ accountId })
        : await otherService.updateMediarySyncRole({ accountId, serverUrl: "http://sync.example:8485" });
      expect(result).toMatchObject({ ok: true });
      replacement = await repo.getAccountSetting(accountId, configKey);
    });
    expect(await service.runMediarySyncNow(accountId)).toMatchObject({ ok: false, code: "local_changed" });
    expect(await repo.getAccountSetting(accountId, configKey)).toBe(replacement);
    expect(await readConfig()).toMatchObject({ configGeneration: before.configGeneration + 1, enabled: action !== "unlink", cursor: 0, leaseGrant: null,
      ...(action === "endpoint reset" ? { vaultId: before.vaultId, serverUrl: "http://sync.example:8485" } : {}) });
    expect(await repo.listSyncStateRecords!(accountId)).toEqual([]);
  });

  it("does not commit a stale push receipt into a rotated generation", async () => {
    const { service, repo, afterSyncFetch, readConfig } = await setup();
    expect(await service.enableMediarySync({ accountId, role: "follower", serverUrl })).toMatchObject({ ok: true });
    await repo.setAccountSetting(accountId, "patrol_paused_tv_ids", "3");
    afterSyncFetch(async url => {
      if (!url.pathname.endsWith("/records:batch")) return;
      afterSyncFetch(undefined);
      vi.resetModules();
      expect(await (await import("./index")).rotateMediarySyncKey({ accountId })).toMatchObject({ ok: true });
    });
    expect(await service.runMediarySyncNow(accountId)).toMatchObject({ ok: false, code: "local_changed" });
    expect(await readConfig()).toMatchObject({ configGeneration: 2, enabled: true, lastSyncResult: null, cursor: 0, incarnation: expect.any(String) });
    expect(await repo.listSyncStateRecords!(accountId)).toEqual([]);
  });

  it("does not save an in-flight lease renewal after a concurrent unlink", async () => {
    const { service, repo, readConfig, afterSyncFetch } = await setup();
    expect(await service.enableMediarySync({ accountId, serverUrl })).toMatchObject({ ok: true });
    afterSyncFetch(async url => {
      if (!url.pathname.includes("/records/lease/")) return;
      afterSyncFetch(undefined);
      vi.resetModules();
      expect(await (await import("./index")).unlinkMediarySync({ accountId })).toMatchObject({ ok: true });
    });
    expect(await service.canCurrentDeviceRunScheduledPatrol()).toMatchObject({ allowed: false });
    expect(await readConfig()).toMatchObject({ configGeneration: 2, enabled: false, leaseGrant: null, vaultId: "" });
    expect(await repo.listSyncStateRecords!(accountId)).toEqual([]);
  });

  it("does not freeze a newer credential that arrived during the explicit probe", async () => {
    const { repo, runtime, driveFetch } = await setup();
    const drive = { id: "cs_guangya", accountId, provider: "guangya", providerUid: "retry-race", label: "brand",
      rootCid: "root", moviesCid: "movies", tvCid: "tv", animeCid: "anime", createdAt: time,
      payload: { accessToken: "old-access", refreshToken: "old-refresh", meta: { credentialEpoch: 1 } } };
    await repo.upsertConnectedStorage(drive);
    driveFetch(async (url) => {
      if (url.pathname === "/v1/user/me") await repo.upsertConnectedStorage({ ...drive,
        payload: { accessToken: "raced-access", refreshToken: "raced-refresh", meta: { credentialEpoch: 2 } } });
      return Response.json({ error: "invalid_grant" }, { status: 401 });
    });
    // No Sync is enabled: the newer token is unverified, so it must not be
    // frozen on the old token's 401 or reported as working.
    expect(await runtime.testConnection(accountId, drive.id)).toMatchObject({ ok: false, status: "active" });
    expect(await repo.findConnectedStorageByUid(drive.provider, drive.providerUid)).toMatchObject({ status: "active", payload: { accessToken: "raced-access" } });
  });

  it("gives back a newly claimed slot if a drive appears while joining", async () => {
    const { service, repo, peer, peerSync, afterSyncFetch } = await setup();
    const master = generateMasterSyncKey();
    await peer.setAccountSetting(accountId, "patrol_paused_tv_ids", "[1]");
    await peerSync(master);
    const keys = await deriveVaultKeys(master);
    const client = new MediarySyncHttpClient(serverUrl, keys, undefined, { allowInsecureHttp: true });
    const slots = async () => (await client.listDevices()).devices.filter(d => d.evictedAt == null).map(d => d.slot);
    const original = await slots();
    afterSyncFetch(async url => {
      if (!url.pathname.includes("/devices/")) return;
      afterSyncFetch(undefined);
      await repo.upsertConnectedStorage({ accountId, id: "new_drive", provider: "uc", providerUid: "new", createdAt: time,
        payload: { cookie: "local-fixture" } });
    });
    const result = await service.pairMediarySync({ accountId, keyOrUri: formatSyncPairingUri(master, serverUrl) });
    expect(result).toMatchObject({ ok: false, code: "local_changed" });
    expect(await repo.getAccountSetting(accountId, configKey)).toBeNull();
    expect(await slots()).toEqual(original);
  });

  it("rejects a nonexistent vault without activating or changing consent", async () => {
    const { service, repo } = await setup();
    const keyOrUri = formatSyncPairingUri(generateMasterSyncKey(), serverUrl);
    expect(await service.pairMediarySync({ accountId, keyOrUri, driveModes: { cs_foo: "local_override" } })).toMatchObject({ ok: false, code: "vault_not_found" });
    expect(await repo.getAccountSetting(accountId, configKey)).toBeNull();
    expect(await repo.getAccountSetting(accountId, "sync:v1:drive_modes")).toBeNull();
  });

  it.each(["primary", "follower"] as const)("latches the incarnation and reports a wiped vault without recreating it (%s)", async role => {
    const { service, repo, readConfig } = await setup();
    const enabled = await service.enableMediarySync({ accountId, serverUrl });
    if (!enabled.ok) throw new Error(enabled.message);
    const keys = await deriveVaultKeys(parseSyncPairingUri(enabled.reveal.pairingUri).masterBytes);
    const client = new MediarySyncHttpClient(serverUrl, keys, undefined, { allowInsecureHttp: true });
    // Exercise a v1 follower that hasn't pulled anything yet.
    if (role === "follower") await repo.setAccountSetting(accountId, configKey, JSON.stringify({ ...await readConfig(), role }));
    await repo.setAccountSetting(accountId, "patrol_paused_tv_ids", "3");
    expect(await service.runMediarySyncNow(accountId)).toMatchObject({ ok: true });
    const before = await readConfig();
    expect(before.incarnation).toEqual((await client.status()).incarnation);
    if (role === "follower") expect(before.cursor).toBe(0); // no pulls, only the initial push
    await client.destroyVault();
    expect(await service.runMediarySyncNow(accountId)).toMatchObject({ ok: false, code: "vault_reset" });
    expect(await client.status()).toMatchObject({ exists: false });
    expect(await readConfig()).toMatchObject({ incarnation: before.incarnation, cursor: before.cursor, leaseGrant: null, leaseValidUntilLocalMs: null,
      lastSyncResult: { ok: false, message: expect.stringContaining("请用新邀请码重新加入") } });
  });

  it.each(["http://evil.example", "https://169.254.169.254", "https://127.0.0.1", "https://0.0.0.0", "https://[fe80::1]"])(
    "rejects non-allowlisted endpoints before making a credentialed request: %s", async endpoint => {
      const { service, repo, fetchStub } = await setup();
      vi.stubEnv("MEDIARY_SYNC_ALLOW_PRIVATE_ENDPOINTS", "0");
      expect(await service.enableMediarySync({ accountId, serverUrl: endpoint })).toMatchObject({ ok: false, code: "invalid_endpoint" });
      expect(await service.pairMediarySync({ accountId, keyOrUri: formatSyncPairingUri(generateMasterSyncKey(), endpoint) })).toMatchObject({ ok: false, code: "invalid_endpoint" });
      expect(fetchStub).not.toHaveBeenCalled();
      expect(await repo.getAccountSetting(accountId, configKey)).toBeNull();
    },
  );

  it("reports oversized changes without marking them pushed", async () => {
    const { service, repo, readConfig } = await setup();
    expect(await service.enableMediarySync({ accountId, serverUrl })).toMatchObject({ ok: true });
    await repo.setAccountSetting(accountId, configKey, JSON.stringify({ ...await readConfig(), role: "follower" }));
    await repo.setAccountSetting(accountId, "patrol_paused_tv_ids", "1".repeat(280_000));
    expect(await service.runMediarySyncNow(accountId)).toMatchObject({ ok: true, status: { lastSyncResult: { pushed: 1, skippedOversized: 1 } } });
    expect(await repo.getSyncStateRecord!({ accountId, coll: "setting", logicalKey: "patrol_paused_tv_ids" })).toMatchObject({ pushedHash: null, remoteRev: 0 });
  });

  it("allows an operator origin but still blocks link-local and metadata endpoints", async () => {
    const { service, fetchStub } = await setup();
    vi.stubEnv("MEDIARY_SYNC_ALLOW_PRIVATE_ENDPOINTS", "0");
    vi.stubEnv("MEDIARY_SYNC_URL", "http://127.0.0.1:8484/configured");
    expect(await service.enableMediarySync({ accountId, serverUrl: "http://127.0.0.1:8484/custom" })).toMatchObject({ ok: true });
    expect(await service.unlinkMediarySync({ accountId })).toMatchObject({ ok: true });
    vi.stubEnv("MEDIARY_SYNC_ALLOW_PRIVATE_ENDPOINTS", "1");
    for (const endpoint of ["https://169.254.169.254", "http://0.0.0.0", "https://[fe80::1]"]) {
      vi.stubEnv("MEDIARY_SYNC_URL", endpoint);
      expect(await service.enableMediarySync({ accountId, serverUrl: endpoint })).toMatchObject({ ok: false, code: "invalid_endpoint" });
    }
    expect(fetchStub.mock.calls.every(([url]) => new URL(String(url)).hostname === "127.0.0.1")).toBe(true);
  });

  it("checks DNS on each request and blocks private answers after initial public validation", async () => {
    const { service } = await setup();
    vi.stubEnv("MEDIARY_SYNC_ALLOW_PRIVATE_ENDPOINTS", "0");
    const unpinned = vi.fn();
    vi.stubGlobal("fetch", (...args: unknown[]) => unpinned(...args));
    dnsLookup.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }]);
    dnsLookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }, { address: "127.0.0.1", family: 4 }]);
    const endpoint = "https://public.example";
    expect(await service.enableMediarySync({ accountId, serverUrl: endpoint })).toMatchObject({ ok: false, code: "invalid_endpoint" });
    expect(dnsLookup).toHaveBeenCalledTimes(2);
    expect(unpinned).not.toHaveBeenCalled();
  });

  it("connects to the validated address without resolving the hostname again in the socket", async () => {
    const { service, worker } = await setup();
    for (const env of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) vi.stubEnv(env, "");
    vi.stubGlobal("fetch", async () => { throw new Error("unexpected unpinned transport"); });
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks);
      const response = await worker.transport(`http://${req.headers.host}${req.url}`, { method: req.method!,
        headers: req.headers as Record<string, string>, ...(body.length ? { body: new Uint8Array(body) } : {}) });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    const port = (server.address() as { port: number }).port;
    dnsLookup.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    const endpoint = `http://this-host-does-not-resolve.invalid:${port}`;
    expect(await service.enableMediarySync({ accountId, serverUrl: endpoint })).toMatchObject({ ok: true });
    expect(await service.runMediarySyncNow(accountId)).toMatchObject({ ok: true, status: { patrolLease: { active: true } } });
    expect(dnsLookup).toHaveBeenCalledWith("this-host-does-not-resolve.invalid", expect.objectContaining({ all: true }));
  });

  it.each(["bind", "auto-provision"] as const)("persists GuangYa refresh tokens even when %s directory provisioning fails later", async action => {
    const { runtime, repo, driveFetch } = await setup();
    const id = "cs_guangya_uid";
    if (action === "auto-provision") {
      await repo.upsertConnectedStorage({ accountId, id, provider: "guangya", providerUid: "uid", label: "auto", createdAt: time,
        payload: { accessToken: "initial-access", refreshToken: "initial-refresh", deviceId: "pinned", meta: { credentialEpoch: 1 } } });
    }
    let rotations = 0;
    let directoryFailures = 0;
    const probes: string[] = [];
    driveFetch(async (url, init) => {
      const bearer = new Headers(init?.headers).get("Authorization");
      if (url.pathname === "/v1/user/me") {
        probes.push(bearer!);
        return Response.json({ sub: "uid" });
      }
      if (url.pathname === "/v1/auth/token") {
        rotations++;
        expect(JSON.parse(String(init?.body))).toMatchObject({ refresh_token: "initial-refresh" });
        return Response.json({ access_token: "rotated-access", refresh_token: "rotated-refresh" });
      }
      if (url.pathname.endsWith("/get_file_list")) {
        return bearer === "Bearer initial-access" ? Response.json({}, { status: 401 }) : Response.json({ data: { list: [] } });
      }
      if (url.pathname.endsWith("/create_dir")) {
        directoryFailures++;
        expect(bearer).toBe("Bearer rotated-access");
        return Response.json({ msg: "failed to create" }, { status: 500 });
      }
      return Response.json({ data: {} });
    });
    if (action === "bind") expect(await runtime.connectGuangYa("initial-access", "initial-refresh")).toEqual({ providerUid: "uid" });
    else expect(await runtime.testConnection(accountId, id)).toMatchObject({ ok: true });
    expect(rotations).toBe(1);
    expect(directoryFailures).toBeGreaterThan(0);
    expect(probes).toEqual([action === "bind" ? "Bearer initial-access" : "Bearer rotated-access"]);
    expect(await repo.findConnectedStorageByUid("guangya", "uid")).toMatchObject({ rootCid: null,
      payload: { accessToken: "rotated-access", refreshToken: "rotated-refresh", meta: { credentialEpoch: 2 } } });
  });

  it.each([true, false])("re-probes a synced GuangYa credential before reporting success (peer token valid: %s)", async peerTokenValid => {
    const { service, runtime, repo, peer, peerSync, driveFetch } = await setup();
    await repo.upsertConnectedStorage({ id: "cs_guangya", accountId, provider: "guangya", providerUid: "uid",
      label: "brand", rootCid: "root", moviesCid: "movies", tvCid: "tv", animeCid: "anime", createdAt: time,
      payload: { accessToken: "old-access", refreshToken: "old-refresh", deviceId: "pinned", meta: { credentialEpoch: 1 } } });
    driveFetch(async (url, init) => {
      if (url.pathname === "/v1/user/me") return new Headers(init?.headers).get("Authorization") === "Bearer refreshed-access"
        ? Response.json({ sub: "uid" }) : Response.json({}, { status: 401 });
      expect(url.pathname).toBe("/v1/auth/token");
      expect(JSON.parse(String(init?.body))).toMatchObject({ refresh_token: "single-use" });
      return Response.json({ access_token: "refreshed-access", refresh_token: "refreshed-refresh" });
    });
    await expect(runtime.connectGuangYa("expired-access", "single-use")).resolves.toEqual({ providerUid: "uid" });
    expect(await repo.findConnectedStorageByUid("guangya", "uid")).toMatchObject({ payload: { accessToken: "refreshed-access",
      refreshToken: "refreshed-refresh", deviceId: "pinned", meta: { credentialEpoch: 2 } } });
    const activated = await service.enableMediarySync({ accountId, serverUrl, driveModes: { cs_guangya: "synced" } });
    if (!activated.ok) throw new Error(activated.message);
    expect(await service.runMediarySyncNow(accountId)).toMatchObject({ ok: true });
    const { masterBytes } = parseSyncPairingUri(activated.reveal.pairingUri);
    await peerSync(masterBytes);
    const old = (await peer.findConnectedStorageByUid("guangya", "uid"))!;
    await peer.upsertConnectedStorage({ ...old, payload: { accessToken: "peer-access", refreshToken: "peer-refresh", deviceId: "pinned", meta: { credentialEpoch: 3 } } });
    await peerSync(masterBytes);
    const probes: string[] = [];
    driveFetch(async (url, init) => {
      const bearer = new Headers(init?.headers).get("Authorization");
      if (url.pathname === "/v1/user/me") {
        probes.push(bearer!);
        if (peerTokenValid && bearer === "Bearer peer-access") return Response.json({ sub: "uid" });
      }
      return Response.json({ error: "invalid_grant" }, { status: 401 });
    });
    const result = await runtime.testConnection(accountId, "cs_guangya");
    expect(probes).toEqual(["Bearer refreshed-access", "Bearer peer-access"]);
    expect(result).toMatchObject({ ok: peerTokenValid, status: peerTokenValid ? "active" : "frozen" });
    if (peerTokenValid) expect(result.message).toContain("并验证连接正常");
    expect(await repo.findConnectedStorageByUid("guangya", "uid")).toMatchObject({ status: result.status,
      frozenAt: peerTokenValid ? null : expect.any(String), payload: { refreshToken: "peer-refresh", meta: { credentialEpoch: 3 } } });
  });
});
