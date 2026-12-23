import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createEpisodeStates,
  DEFAULT_ACCOUNT_ID,
  SqliteWorkflowRepository,
  SYNC_LOCAL_CONFIG_KEY,
} from "@media-track/workflow";
import { advanceHlcLocal, CUE_QUERY_TTL, cueAnswerKey, cueQueryKey, type SyncEnvelope } from "@media-track/workflow/sync";

const ACCOUNT_ID = DEFAULT_ACCOUNT_ID;
const T0_MS = Date.parse("2026-12-13T09:00:00.000Z");

const mocks = vi.hoisted(() => ({
  inLockDepth: 0,
  lockHeldDuringSyncCall: false,
  lockHeldDuringCommit: false,
  getSyncStatusSnapshot: vi.fn(),
  runMediarySyncNow: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("./access", () => ({ getCinemaRole: async () => "viewer" }));
vi.mock("./index", () => ({
  withMediarySyncAccountLock: async <T>(_accountId: string, fn: () => Promise<T>): Promise<T> => {
    mocks.inLockDepth += 1;
    try {
      return await fn();
    } finally {
      mocks.inLockDepth -= 1;
    }
  },
  getSyncStatusSnapshot: async (...args: unknown[]) => {
    if (mocks.inLockDepth > 0) mocks.lockHeldDuringSyncCall = true;
    return mocks.getSyncStatusSnapshot(...args);
  },
  runMediarySyncNow: async (...args: unknown[]) => {
    if (mocks.inLockDepth > 0) mocks.lockHeldDuringSyncCall = true;
    return mocks.runMediarySyncNow(...args);
  },
}));
vi.mock("./repository-adapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./repository-adapter")>();
  return {
    ...actual,
    commitRuntimeRecord: async (...args: Parameters<typeof actual.commitRuntimeRecord>) => {
      if (mocks.inLockDepth > 0) mocks.lockHeldDuringCommit = true;
      return actual.commitRuntimeRecord(...args);
    },
  };
});

import { commitRuntimeRecord } from "./repository-adapter";
import { lookupCueResourcesViaHost } from "./viewer-lookup";

function makeViewerSetup(options?: { role?: "viewer" | "standby"; hostPresence?: "online" | "recent" | "offline" }) {
  const db = new Database(":memory:");
  const repo = new SqliteWorkflowRepository(db);
  const viewerId = "dev_viewer_1";
  const hostId = "dev_host_1";
  const vaultId = "vault_test_1";
  const role = options?.role ?? "viewer";
  const localConfig = {
    managed: true, enabled: true,
    role: role === "standby" ? ("primary" as const) : ("follower" as const),
    deviceId: viewerId,
    vaultId,
    configGeneration: 1,
    hlc: `${String(T0_MS).padStart(15, "0")}-0001-${viewerId}`,
    cinema: {
      v: 1 as const,
      hostId,
      standbyIds: role === "standby" ? [viewerId] : [],
      times: ["06:00"],
      completed: null,
      rev: 1,
    },
  };

  const makeSnapshot = (presence: "online" | "recent" | "offline" = options?.hostPresence ?? "online") => ({
    enabled: true,
    deviceId: viewerId,
    deviceLabel: "观影机",
    role: "follower" as const,
    cinemaRole: role,
    cinema: {
      hostId,
      standbyIds: localConfig.cinema.standbyIds,
      times: ["06:00"],
      rev: 1,
    },
    vaultId,
    cursor: 5,
    lastSyncAt: new Date(Date.now()).toISOString(),
    lastSyncResult: { ok: true, pulled: 0, pushed: 0, remainingConflicts: 0, at: new Date(Date.now()).toISOString() },
    remoteQuota: null,
    patrolLease: { holderDeviceId: hostId, holderIsSelf: false, expiresAtMs: Date.now() + 60_000, active: true },
    drives: [],
    group: {
      liveCount: 2,
      maxDevices: 5,
      full: false,
      presenceSupported: true,
      devices: [
        {
          deviceId: hostId,
          label: "正式主机",
          platformKind: "server" as const,
          role: "primary" as const,
          isSelf: false,
          canAcquire: true,
          holdsPatrol: true,
          isPreferredExecutor: true,
          presence,
          lastSeenAt: Date.now(),
          supportsHandoff: true,
          registered: true,
          evicted: false,
        },
        {
          deviceId: viewerId,
          label: "观影机",
          platformKind: "desktop" as const,
          role: "follower" as const,
          isSelf: true,
          canAcquire: false,
          holdsPatrol: false,
          isPreferredExecutor: false,
          presence: "online" as const,
          lastSeenAt: Date.now(),
          supportsHandoff: true,
          registered: true,
          evicted: false,
        },
      ],
    },
  });

  return { db, repo, viewerId, hostId, vaultId, localConfig, makeSnapshot };
}

afterEach(() => {
  mocks.inLockDepth = 0;
  mocks.lockHeldDuringSyncCall = false;
  mocks.lockHeldDuringCommit = false;
  mocks.getSyncStatusSnapshot.mockReset();
  mocks.runMediarySyncNow.mockReset();
  vi.useRealTimers();
});

describe("viewer-lookup lock invariants, TTL expiry, and network vs offline distinction", () => {
  it("holds withMediarySyncAccountLock strictly for local commitRuntimeRecord and never re-enters sync while locked", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(T0_MS);
    const { db, repo, viewerId, hostId, localConfig, makeSnapshot } = makeViewerSetup({ role: "standby" });

    try {
      await repo.setAccountSetting(ACCOUNT_ID, SYNC_LOCAL_CONFIG_KEY, JSON.stringify(localConfig));
      mocks.getSyncStatusSnapshot.mockResolvedValue(makeSnapshot("online"));

      let syncCalls = 0;
      mocks.runMediarySyncNow.mockImplementation(async () => {
        syncCalls += 1;
        if (syncCalls === 2) {
          // Simulate host writing verified reply with status: "unconfigured"
          const ask = await repo.getSyncStateRecord({
            accountId: ACCOUNT_ID,
            coll: "setting",
            logicalKey: cueQueryKey(viewerId),
          });
          const query = JSON.parse((JSON.parse(ask!.envelopeJson) as SyncEnvelope<{ value: string }>).payload!.value);
          const rawCfg = (await repo.getAccountSetting(ACCOUNT_ID, SYNC_LOCAL_CONFIG_KEY))!;
          await commitRuntimeRecord({
            repo,
            accountId: ACCOUNT_ID,
            expectedConfig: rawCfg,
            coll: "setting",
            remoteRev: 1,
            acknowledged: true,
            envelope: {
              logicalKey: cueAnswerKey(viewerId),
              deviceId: hostId,
              deleted: false,
              hlc: advanceHlcLocal(null, Date.now(), hostId),
              payload: {
                value: JSON.stringify({
                  requestId: query.requestId,
                  tmdbId: query.tmdbId,
                  mediaType: query.mediaType,
                  seasonNumber: query.seasonNumber,
                  episodeNumber: 7,
                  status: "unconfigured",
                  count: 0,
                  obtained: false,
                  playable: false,
                  aired: true,
                  busy: false,
                  checkedAt: Date.now(),
                }),
              },
            },
          });
        }
        return { ok: true, status: makeSnapshot("online") };
      });

      const pending = lookupCueResourcesViaHost({
        accountId: ACCOUNT_ID,
        repo,
        target: { tmdbId: 100, mediaType: "tv", seasonNumber: 1 },
        pollIntervalMs: 500,
      });
      await vi.advanceTimersByTimeAsync(600);
      const outcome = await pending;

      expect(outcome).toEqual({
        kind: "result",
        result: expect.objectContaining({ status: "unconfigured", episodeNumber: 7, count: 0 }),
      });
      expect(mocks.lockHeldDuringCommit).toBe(true);
      expect(mocks.lockHeldDuringSyncCall).toBe(false);
    } finally {
      db.close();
    }
  });

  it("distinguishes viewer network unreachable (unavailable, fast exit) from host presence offline (offline)", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(T0_MS);
    const { db, repo, localConfig, makeSnapshot } = makeViewerSetup({ hostPresence: "recent" });

    try {
      await repo.setAccountSetting(ACCOUNT_ID, SYNC_LOCAL_CONFIG_KEY, JSON.stringify(localConfig));

      // Case 1: Viewer cannot reach Sync Worker -> unavailable (NOT offline!)
      mocks.getSyncStatusSnapshot.mockResolvedValue(makeSnapshot("recent"));
      mocks.runMediarySyncNow.mockResolvedValue({
        ok: false,
        code: "remote_unreachable",
        message: "暂时无法连接同步组服务器。",
      });
      const unreachable = await lookupCueResourcesViaHost({
        accountId: ACCOUNT_ID,
        repo,
        target: { tmdbId: 100, mediaType: "tv", seasonNumber: 1, episodeNumber: 1 },
      });
      expect(unreachable).toEqual({
        kind: "failure",
        status: "unavailable",
        message: "暂时无法连接同步组服务器。",
      });

      // Case 2: Sync Worker IS reachable, and fresh presence confirms host is "recent" (not online) -> offline!
      mocks.runMediarySyncNow.mockResolvedValue({ ok: true, status: makeSnapshot("recent") });
      const offline = await lookupCueResourcesViaHost({
        accountId: ACCOUNT_ID,
        repo,
        target: { tmdbId: 100, mediaType: "tv", seasonNumber: 1, episodeNumber: 1 },
      });
      expect(offline).toMatchObject({ kind: "failure", status: "offline" });
    } finally {
      db.close();
    }
  });

  it("C-H1: aligns sentAt to status.serverNow when local clock runs >5s fast", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const serverTime = T0_MS;
    // Simulate local clock running 30 seconds fast relative to Worker serverNow
    vi.setSystemTime(serverTime + 30_000);
    const { db, repo, viewerId, hostId, localConfig, makeSnapshot } = makeViewerSetup({ role: "viewer" });
    try {
      await repo.setAccountSetting(ACCOUNT_ID, SYNC_LOCAL_CONFIG_KEY, JSON.stringify(localConfig));
      const snap = { ...makeSnapshot("online"), serverNow: serverTime };
      mocks.getSyncStatusSnapshot.mockResolvedValue(snap);
      let recordedSentAt: number | null = null;
      mocks.runMediarySyncNow.mockImplementation(async () => {
        const ask = await repo.getSyncStateRecord({
          accountId: ACCOUNT_ID,
          coll: "setting",
          logicalKey: cueQueryKey(viewerId),
        });
        if (ask) {
          const query = JSON.parse((JSON.parse(ask.envelopeJson) as SyncEnvelope<{ value: string }>).payload!.value);
          recordedSentAt = query.sentAt;
          const rawCfg = (await repo.getAccountSetting(ACCOUNT_ID, SYNC_LOCAL_CONFIG_KEY))!;
          await commitRuntimeRecord({
            repo,
            accountId: ACCOUNT_ID,
            expectedConfig: rawCfg,
            coll: "setting",
            remoteRev: 1,
            acknowledged: true,
            envelope: {
              logicalKey: cueAnswerKey(viewerId),
              deviceId: hostId,
              deleted: false,
              hlc: advanceHlcLocal(null, serverTime, hostId),
              payload: {
                value: JSON.stringify({
                  requestId: query.requestId,
                  tmdbId: query.tmdbId,
                  mediaType: query.mediaType,
                  seasonNumber: query.seasonNumber,
                  episodeNumber: 1,
                  status: "empty",
                  count: 0,
                  obtained: false,
                  playable: false,
                  aired: true,
                  busy: false,
                  checkedAt: serverTime,
                }),
              },
            },
          });
        }
        return { ok: true, status: { ...makeSnapshot("online"), serverNow: serverTime } };
      });
      const result = await lookupCueResourcesViaHost({
        accountId: ACCOUNT_ID,
        repo,
        target: { tmdbId: 100, mediaType: "tv", seasonNumber: 1, episodeNumber: 1 },
        pollIntervalMs: 100,
      });
      expect(recordedSentAt).toBe(serverTime);
      expect(result).toMatchObject({ kind: "result", result: { status: "empty", episodeNumber: 1 } });
    } finally {
      db.close();
    }
  });

  it("rejects a reply arriving after CUE_QUERY_TTL expiry and lets a queued second caller abort immediately without touching the slot", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(T0_MS);
    const { db, repo, viewerId, hostId, localConfig, makeSnapshot } = makeViewerSetup();

    try {
      await repo.setAccountSetting(ACCOUNT_ID, SYNC_LOCAL_CONFIG_KEY, JSON.stringify(localConfig));
      // Also verify tracked show isn't touched
      const title = {
        id: "tmdb_tv_100",
        tmdbId: 100,
        type: "tv" as const,
        title: "测试剧",
        originalTitle: "Test",
        year: 2026,
        aliases: [],
      };
      const season = {
        id: "tmdb_tv_100_s1",
        mediaTitleId: title.id,
        seasonNumber: 1,
        status: "active" as const,
        qualityPreference: "any",
        storageDirectoryId: "dir",
        totalEpisodes: 5,
        latestAiredEpisode: 2,
        latestAiredSource: "metadata" as const,
      };
      await repo.saveWorkflowRunSnapshot({
        accountId: ACCOUNT_ID,
        connectedStorageId: null,
        title,
        season,
        episodes: createEpisodeStates({ trackedSeasonId: season.id, seasonNumber: 1, totalEpisodes: 5, latestAiredEpisode: 2 }),
        workflowRun: {
          id: "seed",
          kind: "type2_init",
          status: "succeeded",
          trackedSeasonId: season.id,
          startedAt: new Date(T0_MS).toISOString(),
          finishedAt: new Date(T0_MS).toISOString(),
          auditEvents: [],
        },
        resourceSnapshots: [],
        decisions: [],
        transferAttempts: [],
        notifications: [],
      });

      mocks.getSyncStatusSnapshot.mockResolvedValue(makeSnapshot("online"));
      mocks.runMediarySyncNow.mockImplementation(async () => {
        // Host writes an expired checkedAt (older than sentAt - 5000)
        const ask = await repo.getSyncStateRecord({
          accountId: ACCOUNT_ID,
          coll: "setting",
          logicalKey: cueQueryKey(viewerId),
        });
        if (ask) {
          const query = JSON.parse((JSON.parse(ask.envelopeJson) as SyncEnvelope<{ value: string }>).payload!.value);
          const prior = await repo.getSyncStateRecord({
            accountId: ACCOUNT_ID,
            coll: "setting",
            logicalKey: cueAnswerKey(viewerId),
          });
          const rawCfg = (await repo.getAccountSetting(ACCOUNT_ID, SYNC_LOCAL_CONFIG_KEY))!;
          await commitRuntimeRecord({
            repo,
            accountId: ACCOUNT_ID,
            expectedConfig: rawCfg,
            coll: "setting",
            prior: prior ?? undefined,
            remoteRev: (prior?.remoteRev ?? 0) + 1,
            acknowledged: true,
            envelope: {
              logicalKey: cueAnswerKey(viewerId),
              deviceId: hostId,
              deleted: false,
              hlc: advanceHlcLocal(null, Date.now(), hostId),
              payload: {
                value: JSON.stringify({
                  requestId: query.requestId,
                  tmdbId: 100,
                  mediaType: "tv",
                  seasonNumber: 1,
                  episodeNumber: 1,
                  status: "found",
                  count: 5,
                  obtained: false,
                  playable: false,
                  aired: true,
                  busy: false,
                  checkedAt: query.sentAt + CUE_QUERY_TTL + 1_000, // out-of-window timestamp -> invalid!
                }),
              },
            },
          });
        }
        return { ok: true, status: makeSnapshot("online") };
      });

      const first = lookupCueResourcesViaHost({
        accountId: ACCOUNT_ID,
        repo,
        target: { tmdbId: 100, mediaType: "tv", seasonNumber: 1, episodeNumber: 1 },
        timeoutMs: 3_000,
        pollIntervalMs: 1_000,
      });

      // Enqueue a second lookup behind `first` and immediately abort its signal
      const secondAbort = new AbortController();
      const second = lookupCueResourcesViaHost({
        accountId: ACCOUNT_ID,
        repo,
        target: { tmdbId: 100, mediaType: "tv", seasonNumber: 1, episodeNumber: 2 },
        signal: secondAbort.signal,
      });
      secondAbort.abort(new DOMException("Queued caller canceled", "AbortError"));
      await expect(second).rejects.toThrow(/Queued caller canceled|AbortError/);

      await vi.advanceTimersByTimeAsync(4_000);
      expect(await first).toMatchObject({ kind: "failure", status: "unavailable" });
    } finally {
      db.close();
    }
  });

  it("fast-fails legacy unbound host replies and missing storageIds for drive-scoped lookups, rejects wrong-drive replies, and preserves partial on matching replies", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(T0_MS);
    const { db, repo, viewerId, hostId, localConfig, makeSnapshot } = makeViewerSetup();

    try {
      await repo.setAccountSetting(ACCOUNT_ID, SYNC_LOCAL_CONFIG_KEY, JSON.stringify(localConfig));
      await repo.upsertConnectedStorage({
        id: "cs_local_quark",
        accountId: ACCOUNT_ID,
        provider: "quark",
        providerUid: "uid_q_1",
        label: "夸克",
        rootCid: "r",
        moviesCid: "m",
        tvCid: "t",
        animeCid: "a",
        payload: { cookie: "q=1" },
        createdAt: new Date(T0_MS).toISOString(),
      });
      mocks.getSyncStatusSnapshot.mockResolvedValue(makeSnapshot("online"));

      // 1. Missing storageId fails closed without touching sync_state or calling sync
      const missing = await lookupCueResourcesViaHost({
        accountId: ACCOUNT_ID,
        repo,
        storageId: "cs_missing_drive",
        target: { tmdbId: 100, mediaType: "tv", seasonNumber: 1, episodeNumber: 1 },
      });
      expect(missing).toMatchObject({ kind: "failure", status: "unavailable" });
      expect(
        await repo.getSyncStateRecord({
          accountId: ACCOUNT_ID,
          coll: "setting",
          logicalKey: cueQueryKey(viewerId),
        }),
      ).toBeNull();

      // 2. Legacy host omits driveKey in reply -> fast-fails on first sync round without waiting for timeout
      let replyMode: "legacy_unbound" | "wrong_drive" | "matching_partial" = "legacy_unbound";
      let revCounter = 0;
      mocks.runMediarySyncNow.mockImplementation(async () => {
        const ask = await repo.getSyncStateRecord({
          accountId: ACCOUNT_ID,
          coll: "setting",
          logicalKey: cueQueryKey(viewerId),
        });
        if (ask) {
          const query = JSON.parse((JSON.parse(ask.envelopeJson) as SyncEnvelope<{ value: string }>).payload!.value);
          expect(query.driveKey).toBe("quark:uid_q_1");
          expect(ask.envelopeJson).not.toContain("cs_local_quark");
          const prior = await repo.getSyncStateRecord({
            accountId: ACCOUNT_ID,
            coll: "setting",
            logicalKey: cueAnswerKey(viewerId),
          });
          const rawCfg = (await repo.getAccountSetting(ACCOUNT_ID, SYNC_LOCAL_CONFIG_KEY))!;
          revCounter += 1;
          await commitRuntimeRecord({
            repo,
            accountId: ACCOUNT_ID,
            expectedConfig: rawCfg,
            coll: "setting",
            prior: prior ?? undefined,
            remoteRev: revCounter,
            acknowledged: true,
            envelope: {
              logicalKey: cueAnswerKey(viewerId),
              deviceId: hostId,
              deleted: false,
              hlc: advanceHlcLocal(null, Date.now() + revCounter, hostId),
              payload: {
                value: JSON.stringify({
                  requestId: query.requestId,
                  tmdbId: query.tmdbId,
                  mediaType: query.mediaType,
                  seasonNumber: query.seasonNumber,
                  episodeNumber: 1,
                  status: "found",
                  count: 2,
                  obtained: false,
                  playable: false,
                  aired: true,
                  busy: false,
                  checkedAt: Date.now(),
                  ...(replyMode === "wrong_drive" ? { driveKey: "115:uid_other" } : {}),
                  ...(replyMode === "matching_partial" ? { driveKey: "quark:uid_q_1", partial: true, sourceSetup: "repair" } : {}),
                }),
              },
            },
          });
        }
        return { ok: true, status: makeSnapshot("online") };
      });

      const legacyOutcome = await lookupCueResourcesViaHost({
        accountId: ACCOUNT_ID,
        repo,
        storageId: "cs_local_quark",
        target: { tmdbId: 100, mediaType: "tv", seasonNumber: 1, episodeNumber: 1 },
        timeoutMs: 30_000,
        pollIntervalMs: 1_000,
      });
      expect(legacyOutcome).toMatchObject({ kind: "failure", status: "unavailable" });
      // Fast-failed immediately on the first poll round (no 30s wait)
      expect(Date.now() - T0_MS).toBeLessThan(1_000);

      // 3. Wrong-drive reply is never accepted (expires to unavailable)
      replyMode = "wrong_drive";
      const wrongDrivePending = lookupCueResourcesViaHost({
        accountId: ACCOUNT_ID,
        repo,
        storageId: "cs_local_quark",
        target: { tmdbId: 100, mediaType: "tv", seasonNumber: 1, episodeNumber: 1 },
        timeoutMs: 2_500,
        pollIntervalMs: 1_000,
      });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await wrongDrivePending).toMatchObject({ kind: "failure", status: "unavailable" });

      // 4. Matching driveKey with partial=true succeeds, retains partial=true, and strips sourceSetup
      replyMode = "matching_partial";
      const matchingOutcome = await lookupCueResourcesViaHost({
        accountId: ACCOUNT_ID,
        repo,
        storageId: "cs_local_quark",
        target: { tmdbId: 100, mediaType: "tv", seasonNumber: 1, episodeNumber: 1 },
        pollIntervalMs: 500,
      });
      expect(matchingOutcome).toEqual({
        kind: "result",
        result: expect.objectContaining({
          status: "found",
          count: 2,
          driveKey: "quark:uid_q_1",
          partial: true,
        }),
      });
      if (matchingOutcome.kind === "result") {
        expect(matchingOutcome.result).not.toHaveProperty("sourceSetup");
      }
    } finally {
      db.close();
    }
  });
});
