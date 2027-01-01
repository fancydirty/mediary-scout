import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEpisodeStates, DEFAULT_ACCOUNT_ID as accountId, SYNC_LOCAL_CONFIG_KEY as configKey,
  type WorkflowRepository, type NotificationEvent, type WorkflowRun } from "@media-track/workflow";
import {
  EnvelopeReplicaAdapter, openSyncRecord, MOBILE_ACTIVE_RUNS_SETTING_KEY, MOBILE_FEED_DIGEST_SETTING_KEY,
  MOBILE_SYNCED_LLM_SETTING_KEY, parseMobileActiveRuns, parseMobileFeedDigest, parseMobileSyncedLlm, runSyncCycle,
} from "@media-track/workflow/sync";
import { createMemoryReplicaStore } from "../../../../packages/workflow/src/mobile-testing/index.js";
import { managedFixture, windowsTestProtectedFiles, type ManagedFixture } from "./test-worker";
import { setLlmEndpointTestHooksForTests } from "../llm-endpoint-guard";
import { managedAction } from "./v2-actions";
import { MOUNT_KEY } from "./v2";
import { deviceSummary } from "./device-summary";
import { staleSyncSuccess } from "../../components/settings/sync-dialogs";

const time = "2026-03-11T12:00:00.000Z";
let test: ManagedFixture;
let active: WorkflowRepository;
vi.mock("server-only", () => ({}));
vi.mock("./v2-runtime", async original => ({ ...await original<typeof import("./v2-runtime")>(), createProfile: () => active }));

afterEach(async () => {
  await test?.close();
  setLlmEndpointTestHooksForTests(null);
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function setup() {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  vi.setSystemTime(Date.parse(time) - 60000);
  vi.stubEnv("MEDIA_TRACK_SQLITE_PATH", ":memory:");
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  vi.stubEnv("MEDIA_TRACK_STORAGE_ADAPTER", "115");
  test = await managedFixture();
  const home = test.device();
  active = home.repo;
  let drive: (url: URL, init?: RequestInit) => Promise<Response> = async () => { throw new Error("unexpected external request"); };
  let after: ((url: URL) => Promise<void>) | undefined;
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => drive(new URL(url), init));
  test.transport.mockImplementation(async (url, init) => {
    const result = await test.f.transport(url, init);
    await after?.(new URL(String(url)));
    return result;
  });
  const guard = await import("../llm-endpoint-guard");
  guard.setLlmEndpointTestHooksForTests({ lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }] });
  const service = await import("./index");
  const runtime = await import("../workflow-runtime");
  return { service, runtime, home, repo: active, test,
    driveFetch: (handler: typeof drive) => { drive = handler; },
    afterSyncFetch: (hook: typeof after) => { after = hook; } };
}

describe("managed Sync service", { timeout: 15000 }, () => {
  it.each(["pan123", "quark"])("P4.5 freezes a host's %s only on a provider login rejection and publishes the reminder", async provider => {
    const { home, repo, driveFetch } = await setup();
    const { resolveCachedDriveDownloadLink } = await import("../virtual-emby-proxy");
    await repo.upsertConnectedStorage({ accountId, id: "p45", provider, providerUid: "test", createdAt: time,
      payload: provider === "pan123" ? { token: "expired" } : { cookie: "__uid=test" } });
    await home.start();
    const drive = async () => (await repo.listConnectedStorages(accountId))[0]!;
    const storage = await drive();
    const play = () => resolveCachedDriveDownloadLink({ repository: repo, storage, fileId: "123" });
    const wake = vi.spyOn(home.s, "wakeProgressSync");
    for (const status of [403, 404, 429, 0]) {
      driveFetch(async () => {
        if (!status) throw new DOMException("timeout", "TimeoutError");
        return Response.json({ code: status, message: "请求受限" }, { status });
      });
      await expect(play()).rejects.toThrow();
      expect((await drive()).status).toBe("active");
    }
    expect(wake).not.toHaveBeenCalled();
    driveFetch(async () => Response.json({ code: provider === "pan123" ? 20101 : 31001, message: "未登录" }));
    await expect(play()).rejects.toMatchObject({ name: provider === "pan123" ? "Pan123AuthError" : "QuarkAuthError" });
    expect(await drive()).toMatchObject({ status: "frozen", frozenReason: "网盘登录已失效" });
    expect(wake).toHaveBeenCalledWith(accountId);
    await home.s.action({ op: "sync" });
    const digest = await repo.getSyncStateRecord!({ accountId, coll: "setting", logicalKey: MOBILE_FEED_DIGEST_SETTING_KEY });
    expect(parseMobileFeedDigest(JSON.parse(digest!.envelopeJson).payload.value)?.attention[0]?.kind).toBe("drive_frozen");
  });

  it("P4.5 keeps a newer login active if the original playback request fails after re-login", async () => {
    const { repo, driveFetch } = await setup();
    const { resolveCachedDriveDownloadLink } = await import("../virtual-emby-proxy");
    await repo.upsertConnectedStorage({ accountId, id: "drive", provider: "pan123", providerUid: "test",
      payload: { token: "old", meta: { credentialEpoch: 1 } }, createdAt: time });
    const drive = async () => (await repo.listConnectedStorages(accountId))[0]!;
    const storage = await drive();
    driveFetch(async () => {
      await repo.upsertConnectedStorage({ ...storage, payload: { token: "new", meta: { credentialEpoch: 2 } } });
      return Response.json({ code: 20101, message: "未登录" });
    });
    await expect(resolveCachedDriveDownloadLink({ repository: repo, storage, fileId: "123" })).rejects.toMatchObject({ name: "Pan123AuthError" });
    expect(await drive()).toMatchObject({ status: "active", payload: { token: "new" } });
  });

  it("P4.5 protects a viewer's shared login, then freezes only the independent local login", async () => {
    const { home, repo, test, driveFetch } = await setup();
    const host = test.device("nas");
    await host.local.upsertConnectedStorage({ accountId, id: "p45", provider: "pan123", providerUid: "test",
      payload: { token: "shared" }, createdAt: time });
    await host.start();
    await home.joinCinema();
    driveFetch(async () => Response.json({ code: 20101, message: "未登录" }));
    const { resolveCachedDriveDownloadLink } = await import("../virtual-emby-proxy");
    const drive = async () => (await repo.listConnectedStorages(accountId))[0]!;
    const shared = await drive();
    const play = async () => resolveCachedDriveDownloadLink({ repository: repo, storage: await drive(), fileId: "123" });
    await expect(play()).rejects.toMatchObject({ name: "Pan123AuthError" });
    expect((await drive()).status).toBe("active");
    await home.s.action({ op: "drive", storageId: shared.id, mode: "local_override" });
    await home.s.registerLogin({ ...shared, payload: { token: "local" } });
    await expect(play()).rejects.toMatchObject({ name: "Pan123AuthError" });
    expect((await drive()).status).toBe("frozen");
    await home.s.action({ op: "sync" });
    await host.s.action({ op: "sync" });
    expect((await host.repo.listConnectedStorages(accountId))[0]?.status).toBe("active");
  });

  it("publishes host-only mobile snapshots through the encrypted v2 mailbox and keeps idle cycles read-only", async () => {
    const { service, runtime, repo, home, test } = await setup();
    const now = Date.parse(time);
    const iso = (delta: number) => new Date(now + delta).toISOString();
    await repo.setAccountSetting(accountId, "llm_base_url", "https://token-plan-sgp.xiaomimimo.com/v1/");
    await repo.setAccountSetting(accountId, "llm_model_id", "mimo-v2.6-pro");
    await repo.setAccountSetting(accountId, "llm_api_key", "fake-mimo-key");
    const storage = { accountId, provider: "pan123", id: "drive-one", providerUid: "home-drive", label: "家里云盘", payload: { token: "fake" }, createdAt: iso(-2 * 86_400_000) };
    await repo.upsertConnectedStorage(storage);
    await home.start();
    storage.id = (await repo.listConnectedStorages(accountId))[0]!.id;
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

    const phone = await test.f.app("mobile");
    const grant = await phone.client.redeem((await home.s.action({ op: "quick" })).quick!.ticket);
    expect(grant.account).toMatchObject({ surface: "mobile", rights: { mayBill: false, mayRequestOwnDeletion: true } });
    await expect(phone.client.me(grant.account!)).resolves.toMatchObject({ email: test.address });
    const keys = grant.keys, client = phone.client.data(grant);
    const store = createMemoryReplicaStore();
    const deviceId = client.managedDevice;
    const mobile = new EnvelopeReplicaAdapter({ store, deviceId });
    const syncMobile = () => runSyncCycle({ client, keys, deviceId, adapter: mobile });
    const remote = async (key: string) => (await mobile.getLocalRecord("setting", key))?.envelope.payload;
    const mobileLlm = async () => parseMobileSyncedLlm(await remote(MOBILE_SYNCED_LLM_SETTING_KEY));
    const mobileRuns = async () => parseMobileActiveRuns(await remote(MOBILE_ACTIVE_RUNS_SETTING_KEY));
    const sync = () => service.runMediarySyncNow(accountId);
    expect(await sync()).toMatchObject({ ok: true });
    expect(await syncMobile()).toMatchObject({ pushed: 0 });
    expect(await mobileLlm()).toMatchObject({ v: 1, mode: "kilo_free", fallbackReason: "sharing_disabled", displayLabel: "Kilo 免费池（请先在模型中心保存连接）" });
    expect(JSON.stringify(await remote(MOBILE_SYNCED_LLM_SETTING_KEY))).not.toContain("fake-mimo-key");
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
    expect(test.f.routes.every(path => path.includes(" /v2/"))).toBe(true);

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


    // Device data and control grants are independently fenced on handoff.
    const next = test.device();
    await next.joinCinema();
    expect((await home.s.summary()).needsEmail).toBe(false);
    await next.promote("takeover");
    await repo.setAccountSetting(accountId, "llm_api_key", "follower-only");
    await sync();
    expect(home.s.role).toBe("viewer");
    expect((await home.s.summary()).needsEmail).toBe(true);
    expect(await service.runMediarySyncNow(accountId, { primaryOnly: true })).toMatchObject({ ok: false });
    expect(await repo.getAccountSetting(accountId, "llm_api_key")).toBe("follower-only");
    const records = [...test.f.box.records.values()];
    expect(records.length).toBeGreaterThan(0);
    expect(records.some(r => r.ct.includes("follower-only"))).toBe(false);
    const opened = await Promise.all(records.map(r => openSyncRecord(keys, r)));
    expect(JSON.stringify(opened).includes("follower-only")).toBe(false);
  });

  it("restores an empty desktop before queue admission and never lets it run patrol", async () => {
    const { service, runtime, home, test } = await setup();
    const peer = test.device("nas");
    await peer.local.upsertConnectedStorage({ accountId, id: "cs_peer", provider: "pan123", providerUid: "abc", label: "my drive",
      payload: { token: "fake-token" }, createdAt: time });
    await peer.start();
    expect(await home.repo.hasAnyConnectedStorage()).toBe(false);
    expect(await home.joinCinema()).toMatchObject({ role: "viewer", enabled: true });
    expect(await runtime.runScheduledType3()).toEqual({ skipped: "not_primary", outcomes: [] });
    expect(await runtime.runScheduledType3({ force: true })).toEqual({ skipped: "not_primary", outcomes: [] });
    expect(await runtime.startManualPatrolInBackground()).toEqual({ started: false, reason: "not_primary" });
    expect(await runtime.recoverOrphanedRuns()).toBe(0);
    const { drainQueueOnce } = await import("../background-worker");
    const runNext = vi.fn(async () => ({ status: "idle" }));
    await drainQueueOnce({ runNext, runScheduled: runtime.runScheduledType3, sync: service.runMediarySyncTickIfDue,
      isDriveConfigured: runtime.workerHasConfiguredDrive });
    expect(runNext).not.toHaveBeenCalled(); // The desktop restores its drive but remains a viewer.
    expect(await home.repo.hasAnyConnectedStorage()).toBe(true);
    const status = await service.getSyncStatusSnapshot(accountId);
    expect(status).toMatchObject({ enabled: true, role: "follower", drives: [expect.objectContaining({ provider: "pan123", singleSessionSensitive: true })] });
    expect(JSON.stringify(status)).not.toMatch(/MS1-|masterKey|serverUrl|fake-token/);
    expect(test.f.routes.every(r => r.includes(" /v2/"))).toBe(true);
  });

  it("bounds idle traffic across three-second worker polls without extending the host ticket locally", async () => {
    const { home, service, runtime, test } = await setup();
    await home.start();
    await home.repo.setSetting(runtime.DAILY_SWEEP_TIMES_SETTING_KEY, '["23:59"]');
    const tick = async () => {
      await service.runMediarySyncTickIfDue();
      expect(await runtime.runScheduledType3()).toMatchObject({ skipped: "before_scheduled_time" });
    };
    await tick(); // publish the schedule, finish initial replication
    const initial = home.s.writeDeadline!;
    test.transport.mockClear();
    for (let i = 1; i <= 60; i++) {
      test.f.advance(3_000);
      await tick();
      expect(home.s.writeDeadline).toBeGreaterThan(Date.now());
      if (i * 3_000 < service.PATROL_LEASE_TTL_MS / 2) expect(home.s.writeDeadline).toBe(initial);
    }
    const paths = test.transport.mock.calls.map(([url]) => new URL(String(url)).pathname);
    const proofs = test.transport.mock.calls.flatMap(([, init]) => new Headers(init?.headers).get("X-Mediary-Challenge") ?? []);
    expect(new Set(proofs).size).toBe(proofs.length);
    expect(paths.filter(p => p === "/v2/devices/challenge")).toHaveLength(proofs.length);
    expect({
      refresh: paths.filter(p => p === "/v2/devices/refresh").length,
      changes: paths.filter(p => p === "/v2/changes").length,
      status: paths.filter(p => p === "/v2/status").length,
      leases: paths.filter(p => p.startsWith("/v2/records/lease/")).length,
      challenges: proofs.length, total: paths.length,
    }).toEqual({ refresh: 0, changes: 6, status: 3, leases: 3, challenges: 12, total: 24 });
    expect(home.s.writeDeadline).toBeGreaterThan(initial);
    test.f.refund();
    expect(await runtime.runScheduledType3({ force: true })).toEqual({ skipped: "not_primary", outcomes: [] });
  });

  it("flushes a burst of progress wakes immediately without rotating the bearer or querying the roster", async () => {
    const { home, test } = await setup();
    await home.start();
    test.transport.mockClear();
    for (let i = 0; i < 10; ++i) home.s.wakeProgressSync(accountId);
    await vi.advanceTimersByTimeAsync(100);
    await home.s["pending"];
    expect(test.transport.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      "/v2/devices/challenge", "/v2/changes",
    ]);
  });

  it("publishes a changed schedule immediately and rechecks authority when its slot becomes due", async () => {
    const { home, runtime, test } = await setup();
    await home.start();
    const times = runtime.DAILY_SWEEP_TIMES_SETTING_KEY;
    await home.repo.setSetting(times, '["23:59"]');
    expect(await runtime.runScheduledType3()).toMatchObject({ scheduledFor: "23:59" });
    await home.repo.setSetting(times, '["20:01"]');
    expect(await runtime.runScheduledType3()).toMatchObject({ scheduledFor: "20:01" });
    expect(home.s.publishedPatrolSchedule?.times).toEqual(["20:01"]);
    test.f.advance(60_000);
    test.f.refund();
    test.transport.mockClear();
    expect(await runtime.runScheduledType3()).toEqual({ skipped: "not_primary", outcomes: [] });
    expect(test.transport.mock.calls.some(([url]) => String(url).endsWith("/v2/status"))).toBe(true);
  });

  it("keeps the active viewer cadence and runs explicit sync immediately between ticks", async () => {
    const { home, service, test } = await setup();
    await home.start();
    await test.device().joinCinema();
    await service.runMediarySyncTickIfDue();
    test.transport.mockClear();
    test.f.advance(12_000);
    await service.runMediarySyncTickIfDue();
    expect(test.transport).not.toHaveBeenCalled();
    test.f.advance(3_000);
    await service.runMediarySyncTickIfDue();
    expect((await service.runMediarySyncNow(accountId)).ok).toBe(true);
    expect(test.transport.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      "/v2/devices/challenge", "/v2/changes", "/v2/devices/challenge", "/v2/changes",
    ]);
  });

  it("uses one signed pull per Cue reply poll, while explicit account checks still refresh the seat", async () => {
    const { home, service, test } = await setup();
    await test.device("nas").start();
    await home.joinCinema();
    test.transport.mockClear();
    expect((await service.runMediarySyncNow(accountId, { replicaOnly: true })).ok).toBe(true);
    const paths = () => test.transport.mock.calls.map(([url]) => new URL(String(url)).pathname);
    expect(paths()).toEqual(["/v2/devices/challenge", "/v2/changes"]);
    await home.s.action({ op: "check" });
    expect(paths()).toContain("/v2/devices/refresh");
    expect(paths()).toContain("/v2/devices");
  });

  it("renews a healthy signed device session periodically and retries a rejected bearer just once", async () => {
    const { home, test } = await setup();
    await home.start();
    const sync = () => home.s.action({ op: "sync", useSession: true });
    test.transport.mockClear();
    test.f.advance(3_600_000);
    expect(await sync()).toMatchObject({ online: true, mayRunCinemaJobs: true });
    const refreshes = () => test.transport.mock.calls.filter(([url]) => String(url).endsWith("/v2/devices/refresh")).length;
    expect(refreshes()).toBe(1);
    let denied = 0;
    test.transport.mockImplementation(async (url, init) => {
      if (String(url).includes("/v2/changes?") && ++denied === 1) return Response.json({ error: "unauthorized" }, { status: 401 });
      return test.f.transport(url, init);
    });
    expect(await sync()).toMatchObject({ online: true, mayRunCinemaJobs: true });
    expect(denied).toBe(2);
    expect(refreshes()).toBe(2);
    test.transport.mockImplementation(async (url, init) => String(url).includes("/v2/changes?")
      ? Response.json({ error: "unauthorized" }, { status: 401 }) : test.f.transport(url, init));
    await expect(sync()).rejects.toMatchObject({ status: 401 });
    expect(refreshes()).toBe(3);
    expect(await home.s.summary()).toMatchObject({ online: false, mayRunCinemaJobs: false });
  });

  it.each([
    { role: "viewer", status: 402, error: "payment_required", cause: "expired" },
    { role: "viewer", status: 409, error: "assignment_changed", cause: "needs-host" },
    { role: "host", status: 403, error: "needs_host", cause: "needs-host" },
  ] as const)("locks a $role on $error before an offline refresh and across restart", async ({ role, status, error, cause }) => {
    const { home, test } = await setup();
    if (role === "viewer") {
      await test.device("nas").start();
      await home.joinCinema();
    } else await home.start();
    expect((await home.s.decision()).access).toMatchObject({ view: "cinema", role });
    const locked = { view: "locked", cause };
    const atRefresh: unknown[] = [];
    test.transport.mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === "/v2/changes") return Response.json({ error }, { status });
      if (path === "/v2/devices/refresh") {
        atRefresh.push((await home.s.decision()).access);
        throw new Error("offline");
      }
      return test.f.transport(url, init);
    });
    const result = await home.s.action({ op: "sync", useSession: true });
    if (error !== "assignment_changed") expect(atRefresh).toEqual([locked]);
    expect(result).toMatchObject({ access: locked, online: false, mayRunCinemaJobs: false, mayDispatch: false });
    expect(home.s.writeDeadline).toBeUndefined();
    await home.s.close();
    const restored = home.open();
    expect(await restored.decision()).toMatchObject({ access: locked, mayWriteLocalDrive: false });
    await expect(restored.currentRepository()).rejects.toMatchObject({ code: "recheck" });
    test.transport.mockImplementation(test.f.transport);
    // A status-only refresh reports the pass end without issuing a new assignment.
    test.f.refund();
    expect(await restored.action({ op: "check" })).toMatchObject({ online: true, access: locked });
    test.f.pay();
    expect(await restored.action({ op: "sync" })).toMatchObject({ online: true, access: { view: "cinema", role } });
  });

  it("validates a reused grant before advancing the local clock or uploading pending edits", async () => {
    const { home, service, test } = await setup();
    await home.start();
    await home.repo.upsertPlaybackProgress!({ accountId, mediaType: "movie", tmdbId: 123, seasonNumber: 0, episodeNumber: 0,
      positionTicks: 100, durationTicks: 1000, played: false, playCount: 0, lastPlayedAt: time });
    const before = await home.repo.getAccountSetting(accountId, configKey);
    test.transport.mockClear();
    test.transport.mockImplementation(async (url, init) => String(url).includes("/v2/changes?")
      ? Response.json({ error: "client_upgrade_required" }, { status: 426 }) : test.f.transport(url, init));
    await service.runMediarySyncTickIfDue();
    expect(await home.s.summary()).toMatchObject({ upgradeRequired: true, mayRunCinemaJobs: false });
    expect(await home.repo.getAccountSetting(accountId, configKey)).toBe(before);
    expect(test.transport.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      "/v2/devices/challenge", "/v2/changes",
    ]);
  });

  it("coalesces simultaneous cycles and never runs a host job offline or after the write deadline", async () => {
    const { home, service, test } = await setup();
    await home.start();
    test.transport.mockClear();
    const results = await Promise.all(Array.from({ length: 12 }, () => service.runMediarySyncNow(accountId)));
    expect(results.every(r => r.ok)).toBe(true);
    expect(test.transport.mock.calls.filter(([u]) => String(u).includes("/v2/changes?"))).toHaveLength(1);
    expect(test.transport.mock.calls.filter(([u]) => String(u).endsWith("/v2/devices/refresh"))).toHaveLength(0);
    const allowed = await service.canCurrentDeviceRunScheduledPatrol();
    expect(allowed).toMatchObject({ allowed: true, leaseDeadlineMs: Date.now() + service.PATROL_LEASE_TTL_MS });
    home.faults.offline = true;
    home.faults.offset = 3600000;
    expect(await service.canCurrentDeviceRunScheduledPatrol()).toMatchObject({ allowed: false });
    test.f.advance(service.PATROL_LEASE_TTL_MS);
    expect(await service.canCurrentDeviceRunScheduledPatrol()).toMatchObject({ allowed: false });
    home.faults.offline = false;
    expect(await home.s.action({ op: "sync" })).toMatchObject({ mayRunCinemaJobs: true });
    test.f.refund();
    await home.s.action({ op: "check" });
    expect(await service.canCurrentDeviceRunScheduledPatrol()).toEqual({ allowed: true });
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
    const { home, runtime, repo, service } = await setup();
    await home.start();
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
      vi.setSystemTime(home.s.writeDeadline!);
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

  it("P4.5 renews the host write ticket during a slow patrol with no acquisition progress to wake sync", async () => {
    const { home, service, test } = await setup();
    await home.start();
    const schedule = await home.s.schedule(["06:00"]);
    const original = home.s.writeDeadline!;
    test.f.advance(service.PATROL_LEASE_TTL_MS / 2);
    expect((await service.canCurrentDeviceRunScheduledPatrol()).allowed).toBe(true);
    expect(home.s.writeDeadline!).toBeGreaterThan(original);
    test.f.advance(service.PATROL_LEASE_TTL_MS / 2 + 1);
    expect(await home.s.completeSchedule(schedule!, "2026-03-11", ["06:00"])).toBe(true);
  });

  it("heartbeats during forced patrol and stops when its deadline passes before renewal completes", async () => {
    const { home, service, runtime, repo, afterSyncFetch } = await setup();
    const { inFlightCount } = await import("../update-hold");
    await home.start();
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
      vi.setSystemTime(home.s.writeDeadline!);
      continueWalk();
      expect(await patrol).toEqual({ skipped: "not_primary", outcomes: [] });
      expect(inFlightCount()).toBe(1); // the blocked renewal has not written its result yet
    } finally {
      continueWalk();
      continueRenew();
      afterSyncFetch(undefined);
      await vi.waitFor(() => expect(inFlightCount()).toBe(0));
    }
    expect(inFlightCount()).toBe(0);
  });


  it.each(["start", "merge"] as const)("requires the current drive set before %s with no default permission", async way => {
    const { test, home } = await setup();
    const peer = test.device();
    if (way === "merge") await peer.start();
    await home.local.upsertConnectedStorage({ id: "cs_private", accountId, provider: "pan123", providerUid: "private",
      payload: { token: "not-for-peers" }, createdAt: time });
    await home.login();
    if (way === "start") test.f.pay();
    const pending = way === "merge" ? (await home.s.action({ op: "preview" })).preview : null;
    const attempt = (modes: Record<string, "local_override">) => home.s.action(pending
      ? { op: "join", choice: "merge", revision: pending.revision, driveModes: modes } : { op: "start", driveModes: modes });
    await expect(attempt({})).rejects.toMatchObject({ code: "drive_consent_required" });
    expect(await attempt({ cs_private: "local_override" })).toMatchObject({ enabled: true });
    await home.s.action({ op: "sync" });
    if (way === "start") await peer.joinCinema();
    else await peer.s.action({ op: "sync" });
    const remote = await peer.repo.findConnectedStorageByUid("pan123", "private");
    expect(JSON.stringify(remote)).not.toContain("not-for-peers");
    expect(await home.local.findConnectedStorageByUid("pan123", "private")).toMatchObject({ payload: { token: "not-for-peers" } });
  });

  it("returns a preview seat when the candidate cancels after an intervening local drive change", async () => {
    const { test, home } = await setup();
    await test.device().start();
    await home.login();
    await home.local.upsertConnectedStorage({ id: "cs", accountId, provider: "uc", providerUid: "a", payload: { cookie: "c" }, createdAt: time });
    const preview = (await home.s.action({ op: "preview" })).preview!;
    await home.local.upsertConnectedStorage({ id: "new", accountId, provider: "uc", providerUid: "b", payload: { cookie: "d" }, createdAt: time });
    await expect(home.s.action({ op: "join", choice: "merge", revision: preview.revision, driveModes: { cs: "synced" } }))
      .rejects.toMatchObject({ code: "preview_changed" });
    await home.s.action({ op: "cancel" });
    expect(test.f.devices.size).toBe(1);
    expect(await home.local.listConnectedStorages(accountId)).toHaveLength(2);
  });

  it.each(["sync", "quick", "checkout", "leave"] as const)("rejects an obsolete %s operation after a change of identity", async op => {
    const { home, test } = await setup();
    const original = (await home.start()).scope;
    await home.s.action({ op: "leave" });
    const prior = test.f.routes.length;
    await expect(home.s.action({ op }, original)).rejects.toMatchObject({ code: "partition_changed" });
    expect(test.f.routes).toHaveLength(prior);
    expect((await home.s.summary()).enabled).toBe(false);
  });

  it.each(["http://sync.example", "https://127.0.0.1", "https://169.254.169.254", "https://[fe80::1]", "https://other.example"])
    ("rejects a supplied origin %s even if an earlier build allowed it", async endpoint => {
      const { test, home } = await setup();
      vi.stubEnv("MEDIARY_SYNC_ALLOW_PRIVATE_ENDPOINTS", "1");
      for (const op of ["send", "verify", "start", "preview", "join", "redeem", "checkout", "sync"]) {
        expect(managedAction.safeParse({ op, serverUrl: endpoint }).success).toBe(false);
      }
      expect(test.f.routes).toHaveLength(0);
      await home.login();
      expect(test.transport.mock.calls.every(([url]) => String(url).startsWith("https://sync-test.mediaryscout.app/v2/"))).toBe(true);
    });

  it("reports oversize data as incomplete and preserves the last successful timestamp", async () => {
    const { home, test } = await setup();
    const prior = await home.start();
    test.f.advance(2000);
    await home.repo.setAccountSetting(accountId, "patrol_paused_tv_ids", "3".repeat(265000));
    await expect(home.s.action({ op: "sync" })).rejects.toMatchObject({ code: "incomplete_snapshot" });
    expect((await home.s.summary()).lastSuccessAt).toBe(prior.lastSuccessAt);
    expect(await home.repo.getSyncStateRecord!({ accountId, coll: "setting", logicalKey: "patrol_paused_tv_ids" })).toMatchObject({ pushedHash: null, remoteRev: 0 });
  });

  it("keeps the development library locally and refuses replacement until explicit retirement", async () => {
    const { home, test } = await setup();
    const old = JSON.stringify({ enabled: true, deviceId: "former", role: "primary" });
    await home.local.setAccountSetting(accountId, configKey, old);
    await home.local.setAccountSetting(accountId, "quality_preference", "medium");
    expect((await home.s.summary()).legacy).toBe(true);
    await expect(home.login()).rejects.toMatchObject({ code: "legacy_library" });
    expect(test.f.routes).toHaveLength(0);
    expect(await home.local.getAccountSetting(accountId, configKey)).toBe(old);
    expect(await home.s.gate()).toBe(false);
    await home.s.action({ op: "retain-local", confirm: true });
    expect(await home.local.getAccountSetting(accountId, "quality_preference")).toBe("medium");
    await home.start();
    expect(await home.repo.getAccountSetting(accountId, "quality_preference")).toBe("medium");
  });

  it("does not treat a corrupt local configuration as an independent account", async () => {
    const { home } = await setup();
    await home.local.setAccountSetting(accountId, configKey, "{");
    await expect(home.s.summary()).rejects.toMatchObject({ code: "unreadable_config" });
  });

  it("rejects a stale writer after a concurrent change to the mount", async () => {
    const { home, test } = await setup();
    await home.start();
    const prior = (await home.s.summary()).scope;
    const saved = await home.local.getAccountSetting(accountId, MOUNT_KEY);
    test.transport.mockImplementationOnce(async (url, init) => {
      await home.local.setAccountSetting(accountId, MOUNT_KEY, '{"phase":"removed"}');
      return test.f.transport(url, init);
    });
    await expect(home.s.action({ op: "sync" }, prior)).rejects.toThrow();
    expect(await home.local.getAccountSetting(accountId, MOUNT_KEY)).not.toBe(saved);
    expect(await home.local.getAccountSetting(accountId, MOUNT_KEY)).toBe('{"phase":"removed"}');
    await expect(home.s.summary()).rejects.toThrow();
  });

  it.each(["wipe_cinema", "delete_account"] as const)("requires fresh verification and a separate final decision for %s", async purpose => {
    const { home, test } = await setup();
    await home.start();
    const op = purpose === "wipe_cinema" ? "wipe" : "delete-account";
    const cancelled = await home.proof(purpose);
    await home.s.action({ op: "discard-intent", proof: cancelled });
    await expect(home.s.action({ op, proof: cancelled, confirm: true })).rejects.toMatchObject({ code: "challenge_required" });
    expect(test.f.devices.size).toBe(1);
    const proof = await home.proof(purpose);
    expect(test.f.devices.size).toBe(1);
    const reply = await home.s.action({ op, proof, confirm: true });
    expect(reply.enabled).toBe(false);
    expect(JSON.stringify(reply)).not.toMatch(/receipt"|@|sessionToken|masterKey/);
    test.f.flush();
    expect(test.f.hasCinema).toBe(false);
    expect(test.f.accounts.size).toBe(purpose === "wipe_cinema" ? 1 : 0);
    if (op === "delete-account") {
      expect(reply.deletion).toBe("queued");
      await home.s.close();
      const resumed = home.open();
      expect((await resumed.action({ op: "deletion-status" })).deletion).toBe("done");
    }
  });

  it.each(["wipe_cinema", "delete_account"] as const)("preserves new work on the current host without copying remote credentials on %s", async purpose => {
    const { home, test } = await setup();
    const first = test.device();
    await first.local.upsertConnectedStorage({ id: "other", accountId, provider: "uc", providerUid: "remote",
      payload: { cookie: "__uid=remote; __kps=never-migrate" }, createdAt: time });
    await first.start();
    await home.joinCinema();
    await home.promote();
    const movie = { accountId, mediaType: "movie" as const, tmdbId: 532, seasonNumber: 1, episodeNumber: 1,
      positionTicks: 20_000_000, durationTicks: 500_000_000, played: false, playCount: 0, lastPlayedAt: time };
    await home.repo.upsertPlaybackProgress!(movie);
    expect(await home.local.getPlaybackProgress!(movie)).toBeNull();
    await home.login();
    const proof = await home.proof(purpose);
    await home.s.action({ op: purpose === "wipe_cinema" ? "wipe" : "delete-account", proof, confirm: true });
    expect(await home.local.getPlaybackProgress!(movie)).toMatchObject({ positionTicks: movie.positionTicks });
    expect(JSON.stringify(await home.local.listConnectedStorages(accountId))).not.toContain("never-migrate");
    expect((await home.s.summary()).enabled).toBe(false);
  });

  it("uses the independent receipt exactly once after a lost acceptance response", async () => {
    const { home, test } = await setup();
    await home.start();
    const proof = await home.proof("delete_account");
    let deletes = 0;
    test.transport.mockImplementation(async (url, init) => {
      const response = await test.f.transport(url, init);
      if (init?.method === "DELETE" && String(url).endsWith("/v2/account")) {
        deletes++;
        test.f.flush();
        throw new Error("test connection reset");
      }
      return response;
    });
    const reply = await home.s.action({ op: "delete-account", confirm: true, proof });
    expect(reply).toMatchObject({ deletion: "queued", enabled: false });
    expect((await home.s.action({ op: "deletion-status" })).deletion).toBe("done");
    await expect(home.s.action({ op: "deletion-status" })).rejects.toMatchObject({ code: "receipt_unavailable" });
    expect(deletes).toBe(1);
  });

  it("does not assert acceptance while both the response and the independent receipt are unavailable", async () => {
    const { home, test } = await setup();
    await home.start();
    const proof = await home.proof("delete_account");
    test.transport.mockImplementation(async (url, init) => {
      if (String(url).endsWith("/v2/account/deletion")) throw new Error("test offline");
      const response = await test.f.transport(url, init);
      if (init?.method === "DELETE") throw new Error("lost reply");
      return response;
    });
    await expect(home.s.action({ op: "delete-account", confirm: true, proof })).rejects.toThrow();
    const snapshot = await home.s.accountView();
    expect(snapshot.deletionPending).toBe(true);
    expect(snapshot.deletion).toBeUndefined();
    test.transport.mockImplementation(test.f.transport);
    test.f.flush();
    expect(await home.s.action({ op: "deletion-status" })).toMatchObject({ deletion: "done", enabled: false });
    expect(test.f.routes.filter(r => r === "DELETE /v2/account")).toHaveLength(1);
  });

  it("does not treat a rejected deletion as accepted or keep an unusable receipt", async () => {
    const { home, test } = await setup();
    await home.start();
    const proof = await home.proof("delete_account");
    test.f.advance(301000);
    await expect(home.s.action({ op: "delete-account", confirm: true, proof })).rejects.toMatchObject({ code: "intent_expired" });
    expect(await home.s.summary()).toMatchObject({ deletionPending: false, enabled: true });
    expect(test.f.accounts.size).toBe(1);
    expect(test.f.devices.size).toBe(1);
  });

  it("refuses a new credential rotation once leave starts, even before the partition is purged", async () => {
    const { home } = await setup();
    await home.start();
    let release!: () => void;
    const block = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const original = home.s["client"].bind(home.s);
    vi.spyOn(home.s as unknown as { client(): ReturnType<typeof original> }, "client").mockImplementation(async () => {
      entered();
      await block;
      return original();
    });
    const signal = home.s.signal;
    const leaving = home.s.action({ op: "leave" });
    await started;
    const exchange = vi.fn(async () => true);
    try {
      await expect(home.s.duringCredentialRotation(exchange, signal)).rejects.toMatchObject({ code: "busy" });
      expect(exchange).not.toHaveBeenCalled();
    } finally {
      release();
      await leaving;
    }
  });

  it("shares a single GuangYa grant across simultaneous 401s in the same and different executors", async () => {
    const { repo, runtime, driveFetch } = await setup();
    await repo.upsertConnectedStorage({ id: "cs_gy_play", accountId, provider: "guangya", providerUid: "gy-play",
      label: "drive", rootCid: "r", moviesCid: "m", tvCid: "t", animeCid: "a", createdAt: time,
      payload: { accessToken: "expired", refreshToken: "single-use", deviceId: "pinned" } });
    const drive = (await repo.listConnectedStorages(accountId))[0]!;
    let rotations = 0;
    driveFetch(async (url, init) => {
      if (url.pathname === "/v1/auth/token") {
        rotations++;
        return rotations === 1 ? Response.json({ access_token: "fresh", refresh_token: "rotated" })
          : Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      if (new Headers(init?.headers).get("authorization") !== "Bearer fresh") return Response.json({}, { status: 401 });
      expect((await repo.listConnectedStorages(accountId))[0]?.payload).toMatchObject({
        accessToken: "fresh", refreshToken: "rotated", deviceId: "pinned", meta: { credentialEpoch: 2 },
      });
      return Response.json({ data: { signedURL: "https://cdn.guangyapan.com/movie.mkv" } });
    });
    const a = runtime.createPlaybackExecutorForStorage(drive);
    const b = runtime.createScanExecutorForStorage(drive);
    const late = runtime.createPlaybackExecutorForStorage(drive);
    const results = await Promise.allSettled([a, a, b].map((executor, i) => executor.getDownloadUrl!({ fileId: String(i + 1) })));
    expect(rotations).toBe(1);
    expect(results.map(result => result.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
    await expect(late.getDownloadUrl!({ fileId: "4" })).resolves.toMatchObject({ url: "https://cdn.guangyapan.com/movie.mkv" });
    expect(rotations).toBe(1);
  });

  it("tries a late peer pair first and rotates its grant once when that pair has also expired", async () => {
    const { repo, runtime, driveFetch } = await setup();
    const row = { id: "cs_late", accountId, provider: "guangya", providerUid: "late", label: "drive",
      rootCid: "r", moviesCid: "m", tvCid: "t", animeCid: "a", createdAt: time,
      payload: { accessToken: "a1", refreshToken: "r1", deviceId: "pinned", meta: { credentialEpoch: 1 } } };
    await repo.upsertConnectedStorage(row);
    const storage = runtime.createPlaybackExecutorForStorage((await repo.listConnectedStorages(accountId))[0]!);
    await repo.upsertConnectedStorage({ ...row,
      payload: { ...row.payload, accessToken: "a2", refreshToken: "r2", meta: { credentialEpoch: 2 } } });
    const requests: string[] = [];
    driveFetch(async (url, init) => {
      if (url.pathname === "/v1/auth/token") {
        requests.push(JSON.parse(String(init?.body)).refresh_token);
        return Response.json({ access_token: "a3", refresh_token: "r3" });
      }
      const bearer = new Headers(init?.headers).get("authorization")!;
      requests.push(bearer);
      return bearer === "Bearer a3" ? Response.json({ data: { signedURL: "https://cdn.guangyapan.com/movie.mkv" } })
        : Response.json({}, { status: 401 });
    });
    await storage.getDownloadUrl!({ fileId: "1" });
    expect(requests).toEqual(["Bearer a1", "Bearer a2", "r2", "Bearer a3"]);
    expect((await repo.listConnectedStorages(accountId))[0]?.payload).toMatchObject({
      accessToken: "a3", refreshToken: "r3", meta: { credentialEpoch: 3 },
    });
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
    const { home, runtime, repo, test, driveFetch } = await setup();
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
    const peer = test.device();
    await peer.local.upsertConnectedStorage({ ...(await repo.findConnectedStorageByUid("guangya", "uid"))! });
    await peer.start();
    await home.joinCinema();
    const id = (await repo.findConnectedStorageByUid("guangya", "uid"))!.id;
    const old = (await peer.repo.findConnectedStorageByUid("guangya", "uid"))!;
    await peer.repo.upsertConnectedStorage({ ...old, payload: { accessToken: "peer-access", refreshToken: "peer-refresh", deviceId: "pinned", meta: { credentialEpoch: 3 } } });
    await peer.s.action({ op: "sync" });
    const probes: string[] = [];
    driveFetch(async (url, init) => {
      const bearer = new Headers(init?.headers).get("Authorization");
      if (url.pathname === "/v1/user/me") {
        probes.push(bearer!);
        if (peerTokenValid && bearer === "Bearer peer-access") return Response.json({ sub: "uid" });
      }
      return Response.json({ error: "invalid_grant" }, { status: 401 });
    });
    const result = await runtime.testConnection(accountId, id);
    expect(probes).toEqual(["Bearer refreshed-access", "Bearer peer-access"]);
    expect(result).toMatchObject({ ok: peerTokenValid, status: "active" });
    if (!peerTokenValid) expect(result.message).toContain("主机");
    if (peerTokenValid) expect(result.message).toContain("并验证连接正常");
    expect(await repo.findConnectedStorageByUid("guangya", "uid")).toMatchObject({ status: result.status,
      frozenAt: null, payload: { refreshToken: "peer-refresh", meta: { credentialEpoch: 3 } } });
  });

  it.each(["evicted", "wiping"] as const)("preserves explicit %s accountState while local lease and passEnd are still unexpired", async state => {
    const { home, test } = await setup();
    await home.start();
    const initial = await home.s.summary();
    expect(initial.access.view).toBe("cinema");
    expect(initial.passEnd).toBeGreaterThan(initial.serverNow);
    await home.s.action({ op: "send", email: (await home.s.accountView()).email! });
    const baseTransport = test.f.transport;
    test.transport.mockImplementation(async (url, init) => {
      const response = await baseTransport(url, init);
      if (String(url).endsWith("/v2/otp/verify") && response.ok) {
        const body = await response.json();
        return Response.json({ ...body, accountState: state });
      }
      return response;
    });
    const { fixtureCode } = await import("../../../../packages/workflow/tests/fixtures/cinema.js");
    await home.s.action({ op: "verify", code: fixtureCode(test.f) });
    const next = await home.s.summary();
    expect(next.access.view).toBe("cinema");
    expect(next.passEnd).toBeGreaterThan(next.serverNow);
    expect(next.accountState).toBe(state);
    if (state === "evicted") {
      expect(staleSyncSuccess("done", deviceSummary(next))).toBe(true);
    }
  });
});

describe("windowsTestProtectedFiles contract", () => {
  it("enforces create / get / destroy / duplicate create / invalid id invariants", async () => {
    const baseDir = mkdtempSync(join(tmpdir(), "mediary-win-keys-"));
    const root = join(baseDir, "keys");
    const keys = windowsTestProtectedFiles(root);
    const id = "0123456789abcdef0123456789abcdef";

    try {
      // Idempotent destroy before root directory even exists
      const emptyBefore = await keys("destroy", id);
      expect(Buffer.isBuffer(emptyBefore)).toBe(true);
      expect(emptyBefore.length).toBe(0);

      // Invalid IDs rejected across all operations
      for (const badId of ["", "too-short", "0123456789ABCDEF0123456789ABCDEF", "../0123456789abcdef0123456789abcd", id + "0"]) {
        for (const op of ["create", "get", "destroy"] as const) {
          await expect(keys(op, badId)).rejects.toThrow("Protected Sync storage is unavailable");
        }
      }

      // create writes 32-byte key exclusively and get returns exact match
      const created = await keys("create", id);
      expect(Buffer.isBuffer(created)).toBe(true);
      expect(created.length).toBe(32);
      expect(readFileSync(join(root, id))).toEqual(created);
      await expect(keys("get", id)).resolves.toEqual(created);

      // Duplicate create fails with EEXIST and preserves original key
      await expect(keys("create", id)).rejects.toMatchObject({ code: "EEXIST" });
      await expect(keys("get", id)).resolves.toEqual(created);

      // destroy deletes the key file and returns empty Buffer; second destroy is idempotent
      const destroyed = await keys("destroy", id);
      expect(Buffer.isBuffer(destroyed)).toBe(true);
      expect(destroyed.length).toBe(0);
      await expect(keys("get", id)).rejects.toMatchObject({ code: "ENOENT" });
      const destroyedAgain = await keys("destroy", id);
      expect(Buffer.isBuffer(destroyedAgain)).toBe(true);
      expect(destroyedAgain.length).toBe(0);

      // Corrupted non-32-byte file is rejected on get
      const corruptId = "fedcba9876543210fedcba9876543210";
      writeFileSync(join(root, corruptId), Buffer.alloc(16));
      await expect(keys("get", corruptId)).rejects.toThrow("Protected Sync storage is unavailable");
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it("uses windowsTestProtectedFiles in managedFixture when process.platform is win32", async () => {
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      const fixture = await managedFixture();
      try {
        const dev = fixture.device();
        const started = await dev.start();
        expect(started.access.view).toBe("cinema");
      } finally {
        await fixture.close();
      }
    } finally {
      platformSpy.mockRestore();
    }
  });
});
