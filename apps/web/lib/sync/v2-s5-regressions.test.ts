import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ACCOUNT_ID as profile,
  SYNC_LOCAL_CONFIG_KEY,
  createSqliteWorkflowRepository,
  type WorkflowRepository,
} from "@media-track/workflow";
import {
  CUE_QUERY_TTL,
  MOBILE_ACTIVE_RUNS_SETTING_KEY,
  MOBILE_FEED_DIGEST_SETTING_KEY,
  advanceHlcLocal,
  authorReplicaRecord,
  cinemaRequestKey,
  cueQueryKey,
  EnvelopeReplicaAdapter,
  installationNonce,
  runSyncCycle,
  SyncHttpError,
} from "@media-track/workflow/sync";
import { createMemoryReplicaStore } from "../../../../packages/workflow/src/mobile-testing/index.js";
import { ManagedCinema, MOUNT_KEY } from "./v2";
import { protectedFiles } from "./v2-protection";
import { acceptRequests, readHostTicket } from "./v2-host";
import { changeMode } from "./v2-profile";
import { canRefreshCinemaDrive, readCinemaModel } from "./access";
import { receiptStatus } from "./v2-deletion";
import { readViewerActivity } from "./viewer-activity";
import { RepositorySyncAdapter } from "./repository-adapter";
import { DRIVE_MODES_KEY } from "./drive-policy";
import { CONFIG_KEY } from "./projection";
import { managedSession } from "./v2-access";
import type { OrderRuntime } from "./acquisition-router";

vi.mock("server-only", () => ({}));

interface CinemaFixture {
  transport: typeof fetch;
  publicKeys: Record<string, string>;
  clock: { now: number };
  advance(ms?: number): void;
  pay(ref?: string): void;
  count(table: string): number;
  close(): Promise<void>;
}
const { cinemaFixture, fixtureCode } = await vi.importActual<{
  cinemaFixture(): Promise<CinemaFixture>;
  fixtureCode(f: CinemaFixture): string;
}>("../../../../workers/mediary-sync/src/cinema-fixture.ts");
const { address } = await vi.importActual<{ address: string }>(
  "../../../../workers/mediary-sync/src/billing-fixture.ts",
);

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function makeTempDir(prefix = "mediary-s5-reg-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function makeHost(overrides?: { transport?: typeof fetch; f?: CinemaFixture; dir?: string }) {
  const f = overrides?.f ?? await cinemaFixture();
  const dir = overrides?.dir ?? await makeTempDir();
  if (!overrides?.f) cleanups.push(() => f.close());
  const local = createSqliteWorkflowRepository({ path: join(dir, "local.sqlite") });
  const keys = protectedFiles(join(dir, "keys"));
  const transport = overrides?.transport ?? f.transport;
  const service = new ManagedCinema({
    local,
    profile,
    dataDir: dir,
    keys,
    surface: "desktop",
    audience: "sync-test",
    publicKeys: f.publicKeys,
    transport,
    clock: () => ({ boot: "b1", clock: "c", elapsed: f.clock.now, wall: f.clock.now, includesSleep: true }),
  });
  cleanups.push(() => local.close(), () => service.close());
  return { f, dir, local, keys, service };
}

async function startHost(service: ManagedCinema, f: CinemaFixture, driveModes: Record<string, "synced" | "local_override"> = {}) {
  await service.action({ op: "send", email: address });
  await service.action({ op: "verify", code: fixtureCode(f) });
  f.pay();
  await service.action({ op: "start", driveModes });
}

describe("Stage S5 regressions", () => {
  it("C-H1: Worker allows tombstone on viewer cueQueryKey while keeping expired live write 403", async () => {
    const { f, service } = await makeHost();
    await startHost(service, f);
    const viewer = await makeHost({ f });
    const qr = await service.action({ op: "quick" });
    const grant = await (async () => {
      const { createInstallationProof, MediarySyncV2Client } = await import("@media-track/workflow/sync");
      const client = new MediarySyncV2Client({
        installation: await createInstallationProof(),
        audience: "sync-test",
        publicKeys: f.publicKeys,
        surface: "desktop",
        transport: f.transport,
        clock: () => ({ boot: "v1", clock: "c", elapsed: f.clock.now, wall: f.clock.now, includesSleep: true }),
      });
      const redeemed = await client.redeem(qr.quick!.ticket);
      return { client, grant: redeemed };
    })();
    void viewer;
    const hostId = (await service.summary()).devices!.find(d => d.self)!.slot;
    const deviceId = grant.grant.deviceId;
    const store = createMemoryReplicaStore();
    const adapter = new EnvelopeReplicaAdapter({ store, deviceId });
    const dataClient = grant.client.data(grant.grant);
    const sync = () => runSyncCycle({ client: dataClient, keys: grant.grant.keys, deviceId, adapter });
    await sync();

    // Expired non-delete live write MUST still be rejected with 403
    await authorReplicaRecord({
      store,
      deviceId,
      coll: "setting",
      logicalKey: cueQueryKey(deviceId),
      payload: {
        value: JSON.stringify({
          tmdbId: 100, mediaType: "tv", seasonNumber: 1, episodeNumber: 1, hostId,
          sentAt: f.clock.now - CUE_QUERY_TTL - 10_000, requestId: "stale-live-1",
        }),
      },
    });
    await expect(sync()).rejects.toMatchObject({ status: 403 });

    // Tombstone on own cueQueryKey MUST be accepted (200)
    await authorReplicaRecord({
      store,
      deviceId,
      coll: "setting",
      logicalKey: cueQueryKey(deviceId),
      deleted: true,
      payload: null,
    });
    await expect(sync()).resolves.toMatchObject({ remainingConflicts: 0 });
  });

  it("C-H1: RepositorySyncAdapter.listDirtyRecords skips expired, future >5s, malformed, and wrong-hostId cueQueryKey", async () => {
    const dir = await makeTempDir();
    const repo = createSqliteWorkflowRepository({ path: join(dir, "adapter.sqlite") });
    cleanups.push(() => repo.close());
    const viewerId = "viewer_slot_1";
    const hostId = "host_slot_1";
    const now = 1_750_000_000_000;
    await repo.setAccountSetting(profile, CONFIG_KEY, JSON.stringify({
      enabled: true,
      managed: true,
      deviceId: viewerId,
      configGeneration: 1,
      vaultId: "v1",
      cinema: { hostId, standbyIds: [], times: [], rev: 1 },
    }));
    const adapter = new RepositorySyncAdapter(repo, profile, viewerId, {
      rootDir: dir,
      vaultId: "v1",
      configGeneration: 1,
      managed: { role: "viewer", now: () => now },
    });
    const seedAsk = async (value: string, deleted = false) => {
      await repo.upsertSyncStateRecord!({
        accountId: profile,
        coll: "setting",
        logicalKey: cueQueryKey(viewerId),
        remoteRev: 0,
        localHash: "local_dirty",
        pushedHash: null,
        envelopeJson: JSON.stringify({
          logicalKey: cueQueryKey(viewerId),
          deviceId: viewerId,
          hlc: advanceHlcLocal(null, now, viewerId),
          deleted,
          payload: deleted ? null : { value },
        }),
        updatedAt: new Date(now).toISOString(),
      });
      await adapter.loadCheckpoint();
      return adapter.listDirtyRecords();
    };

    // Expired
    expect(await seedAsk(JSON.stringify({ tmdbId: 1, mediaType: "tv", seasonNumber: 1, hostId, sentAt: now - CUE_QUERY_TTL - 1, requestId: "req_expired" }))).toEqual([]);
    // Future > 5s
    expect(await seedAsk(JSON.stringify({ tmdbId: 1, mediaType: "tv", seasonNumber: 1, hostId, sentAt: now + 6000, requestId: "req_future1" }))).toEqual([]);
    // Wrong hostId
    expect(await seedAsk(JSON.stringify({ tmdbId: 1, mediaType: "tv", seasonNumber: 1, hostId: "old_host", sentAt: now, requestId: "req_wrong_h" }))).toEqual([]);
    // Malformed JSON
    expect(await seedAsk("{broken")).toEqual([]);
    // Valid ask passes
    expect(await seedAsk(JSON.stringify({ tmdbId: 1, mediaType: "tv", seasonNumber: 1, hostId, sentAt: now, requestId: "req_valid_1" }))).toHaveLength(1);
    // Tombstone passes
    expect(await seedAsk("", true)).toHaveLength(1);
  });

  it("B-H1: wipe failure does not write dirty local DB", async () => {
    const f = await cinemaFixture();
    cleanups.push(() => f.close());
    let failWipe = false;
    const transport: typeof fetch = async (url, init) => {
      if (failWipe && init?.method === "DELETE" && String(url).endsWith("/v2/cinema/data")) {
        return Response.json({ error: "server_error" }, { status: 500 });
      }
      return f.transport(url, init);
    };
    const { local, service } = await makeHost({ f, transport });
    await startHost(service, f);
    const movie = {
      accountId: profile, mediaType: "movie" as const, tmdbId: 777, seasonNumber: 1, episodeNumber: 1,
      positionTicks: 12_345_678, durationTicks: 100_000_000, played: false, playCount: 0,
      lastPlayedAt: "2026-10-10T00:00:00.000Z",
    };
    await service.repository.upsertPlaybackProgress!(movie);
    expect(await local.getPlaybackProgress!(movie)).toBeNull();

    // Failed wipe must NOT copy mounted partition work into local DB
    f.advance(61_000);
    const otp1 = await service.action({ op: "challenge", purpose: "wipe_cinema" });
    expect(otp1).toBeTruthy();
    const wipeProof = (await service.action({ op: "verify-intent", purpose: "wipe_cinema", code: fixtureCode(f) })).proof!;
    failWipe = true;
    await expect(service.action({ op: "wipe", proof: wipeProof, confirm: true })).rejects.toThrow();
    expect(await local.getPlaybackProgress!(movie)).toBeNull();
    expect((await service.summary()).enabled).toBe(true);
  });

  it("B-H1: delete-account transient error + 401 receipt clears deletionPending cleanly without dirtying local DB", async () => {
    const f = await cinemaFixture();
    cleanups.push(() => f.close());
    let failDeleteTransient = false;
    let receipt401 = false;
    const transport: typeof fetch = async (url, init) => {
      const target = String(url);
      if (failDeleteTransient && init?.method === "DELETE" && target.endsWith("/v2/account")) {
        throw new Error("connection reset before arrival");
      }
      if (receipt401 && target.endsWith("/v2/account/deletion")) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      return f.transport(url, init);
    };
    const { local, service } = await makeHost({ f, transport });
    await startHost(service, f);
    const movie = {
      accountId: profile, mediaType: "movie" as const, tmdbId: 778, seasonNumber: 1, episodeNumber: 1,
      positionTicks: 12_345_678, durationTicks: 100_000_000, played: false, playCount: 0,
      lastPlayedAt: "2026-10-10T00:00:00.000Z",
    };
    await service.repository.upsertPlaybackProgress!(movie);
    expect(await local.getPlaybackProgress!(movie)).toBeNull();

    f.advance(61_000);
    await service.action({ op: "challenge", purpose: "delete_account" });
    const delProof = (await service.action({ op: "verify-intent", purpose: "delete_account", code: fixtureCode(f) })).proof!;
    failDeleteTransient = true;
    receipt401 = true;
    await expect(service.action({ op: "delete-account", proof: delProof, confirm: true })).rejects.toMatchObject({
      code: "receipt_unavailable",
      status: 404,
    });
    expect(await local.getPlaybackProgress!(movie)).toBeNull();
    expect(await service.summary()).toMatchObject({ deletionPending: false, enabled: true });
    expect(f.count("sync_accounts")).toBe(1);
  });

  it("B-H2: host leave() preserves remoteReleasePending even when logout succeeds online", async () => {
    const { f, service } = await makeHost();
    await startHost(service, f);
    const left = await service.action({ op: "leave" });
    expect(left.enabled).toBe(false);
    expect(left.remoteReleasePending).toBe(true);
    expect((await service.summary()).remoteReleasePending).toBe(true);
  });

  it("B-H3: start pre-checks local subtitles before reserving owner_slot and supports re-entry from preparing", async () => {
    const f = await cinemaFixture();
    cleanups.push(() => f.close());
    let startCalls = 0;
    const transport: typeof fetch = async (url, init) => {
      if (String(url).endsWith("/v2/cinema/start")) startCalls++;
      return f.transport(url, init);
    };
    const { local, service } = await makeHost({ f, transport });
    // Seed a title + subtitle row whose file does not exist on disk
    await local.saveWorkflowRunSnapshot({
      accountId: profile,
      connectedStorageId: null,
      title: { id: "tmdb_movie_888", tmdbId: 888, type: "movie", title: "缺失字幕片", originalTitle: "Missing", year: 2026, aliases: [] },
      season: {
        id: "tmdb_movie_888_s1", mediaTitleId: "tmdb_movie_888", seasonNumber: 1,
        status: "active", totalEpisodes: 1, latestAiredEpisode: 1, latestAiredSource: "metadata",
        storageDirectoryId: "", qualityPreference: "4K",
      },
      episodes: [{
        trackedSeasonId: "tmdb_movie_888_s1",
        episodeCode: "MOVIE", title: "正片", airDate: "2026-10-01", airStatus: "aired",
        obtained: true, metadataStatus: "confirmed", verifiedFileIds: ["f1"],
      }],
      workflowRun: {
        id: "run_missing_sub", kind: "movie_init", status: "succeeded", trackedSeasonId: "tmdb_movie_888_s1",
        startedAt: "2026-10-10T00:00:00.000Z", finishedAt: "2026-10-10T00:01:00.000Z", auditEvents: [],
      },
      notifications: [], decisions: [], resourceSnapshots: [], transferAttempts: [],
    });
    await local.upsertLocalSubtitle!({
      id: "sub_missing",
      accountId: profile,
      mediaType: "movie",
      tmdbId: 888,
      seasonNumber: 1,
      episodeCode: "MOVIE",
      fileName: "missing.srt",
      ext: "srt",
      codec: "subrip",
      language: "zh",
      title: "中文字幕",
      isForced: false,
      isHearingImpaired: false,
      source: "upload",
      storageKey: "nonexistent/missing.srt",
      sha256: "a".repeat(64),
      sizeBytes: 12,
      createdAt: "2026-10-10T00:00:00.000Z",
    });

    await service.action({ op: "send", email: address });
    await service.action({ op: "verify", code: fixtureCode(f) });
    f.pay();
    await expect(service.action({ op: "start", driveModes: {} })).rejects.toMatchObject({ code: "missing_subtitle" });
    expect(startCalls).toBe(0);
    expect(f.count("v2_members")).toBe(0);
  });

  it("B-H3: re-entering start while preparing finishes import and mounts host without already_exists", async () => {
    const f = await cinemaFixture();
    cleanups.push(() => f.close());
    let startCalls = 0;
    let failReady = true;
    const transport: typeof fetch = async (url, init) => {
      const target = String(url);
      if (target.endsWith("/v2/cinema/start")) startCalls++;
      if (failReady && target.endsWith("/v2/cinema/ready")) {
        failReady = false;
        return Response.json({ error: "temporary" }, { status: 500 });
      }
      return f.transport(url, init);
    };
    const { service } = await makeHost({ f, transport });
    await service.action({ op: "send", email: address });
    await service.action({ op: "verify", code: fixtureCode(f) });
    f.pay();

    await expect(service.action({ op: "start", driveModes: {} })).rejects.toThrow();
    expect((await service.summary()).phase).toBe("preparing");
    expect(startCalls).toBe(1);

    await service.action({ op: "start", driveModes: {} });
    expect(startCalls).toBe(1);
    expect((await service.summary()).phase).toBe("mounted");
  });

  it("B-M3: acceptRequests ignores unconfirmed requests and writes receipt on permanent drive_not_on_primary", async () => {
    const dir = await makeTempDir();
    const repo = createSqliteWorkflowRepository({ path: join(dir, "bm3.sqlite") });
    cleanups.push(() => repo.close());
    const requester = installationNonce();
    const unconfId = installationNonce();
    const permId = installationNonce();
    const unconfKey = cinemaRequestKey(requester, unconfId);
    const permKey = cinemaRequestKey(requester, permId);
    const now = 1_750_000_000_000;
    const makeReq = (id: string, key: string, driveKey: string) => ({
      logicalKey: key,
      deviceId: requester,
      hlc: advanceHlcLocal(null, now, requester),
      deleted: false,
      payload: {
        v: 1, kind: "request", requestId: id, requestedBy: requester, hostEpoch: 1,
        order: { op: "track_movie", driveKey, mediaType: "movie", tmdbId: 99, title: "Test Movie" },
      },
    });
    await repo.upsertSyncStateRecord!({
      accountId: profile, coll: "lease", logicalKey: unconfKey,
      remoteRev: 0, localHash: "u1", pushedHash: null,
      envelopeJson: JSON.stringify(makeReq(unconfId, unconfKey, "115:missing")),
      updatedAt: new Date(now).toISOString(),
    });
    await repo.upsertSyncStateRecord!({
      accountId: profile, coll: "lease", logicalKey: permKey,
      remoteRev: 1, localHash: "p1", pushedHash: "p1",
      envelopeJson: JSON.stringify(makeReq(permId, permKey, "115:missing")),
      updatedAt: new Date(now).toISOString(),
    });
    const runtime = {
      repo, accountId: profile, deviceId: "host", deviceLabel: "host", hostEpoch: 1,
      roster: [{
        v: 1, slot: "host", deviceId: "host", label: "host", role: "primary", platformKind: "server",
        acquireTargets: [{ driveKey: "115:other", channels: ["pan115"] }],
        routingProtocol: 1, joinedAt: now, online: true, presence: "online", lastSeenAt: now, holdsPatrol: true,
      }],
      connection: { deviceId: "host", keys: {} as never, client: { status: async () => ({ serverTime: now, incarnation: "i" }) } as never },
      status: async () => ({ serverTime: now, incarnation: "i" }),
      execute: async () => ({ status: "already_tracked", workflowRunId: null }),
      held: async () => ({}), saveHeld: async () => {}, forgetHeld: async () => {}, remember: async () => {},
    } as unknown as OrderRuntime;

    await acceptRequests(runtime);
    const receipts = (await repo.listSyncStateRecords!(profile)).filter(r => r.coll === "request_receipt").map(r => r.logicalKey);
    expect(receipts).not.toContain(unconfKey);
    expect(receipts).toContain(permKey);
  });

  it("B-M4: changeMode back to synced resets cursor without wiping connected_storages payload", async () => {
    const dir = await makeTempDir();
    const repo = createSqliteWorkflowRepository({ path: join(dir, "bm4.sqlite") });
    cleanups.push(() => repo.close());
    await repo.setAccountSetting(profile, CONFIG_KEY, JSON.stringify({ enabled: true, cursor: 42 }));
    await repo.setAccountSetting(profile, DRIVE_MODES_KEY, JSON.stringify({ "115:u1": "local_override" }));
    await repo.upsertConnectedStorage({
      id: "d1", accountId: profile, provider: "pan115", providerUid: "u1",
      payload: { cookie: "UID=u1; SEID=keep-me" }, createdAt: "2026-10-10T00:00:00.000Z",
    });
    await changeMode(repo, profile, "dev1", "d1", "synced");
    expect(JSON.parse((await repo.getAccountSetting(profile, CONFIG_KEY))!).cursor).toBe(0);
    expect((await repo.findConnectedStorageByUid("pan115", "u1"))?.payload).toMatchObject({ cookie: "UID=u1; SEID=keep-me" });
  });

  it("B-M5: readViewerActivity dedupes completed runs against digest receipts using startedAt", async () => {
    const dir = await makeTempDir();
    const repo = createSqliteWorkflowRepository({ path: join(dir, "bm5.sqlite") });
    cleanups.push(() => repo.close());
    const viewerId = "viewer";
    const hostId = "host";
    const startedAt = "2026-12-20T10:00:00.000Z";
    const noticeAt = "2026-12-20T10:01:00.000Z";
    const finishedAt = "2026-12-20T10:02:00.000Z";
    await repo.setAccountSetting(profile, SYNC_LOCAL_CONFIG_KEY, JSON.stringify({
      enabled: true, managed: true, deviceId: viewerId, role: "follower", cinema: { hostId, standbyIds: [] },
    }));
    await repo.upsertSyncStateRecord!({
      accountId: profile, coll: "setting", logicalKey: MOBILE_ACTIVE_RUNS_SETTING_KEY,
      remoteRev: 1, localHash: "r1", pushedHash: "r1", updatedAt: finishedAt,
      envelopeJson: JSON.stringify({
        logicalKey: MOBILE_ACTIVE_RUNS_SETTING_KEY, deviceId: hostId, deleted: false,
        payload: {
          value: JSON.stringify({
            v: 1, updatedAt: finishedAt,
            runs: [{
              runId: "run_1", titleKey: "movie:32", tmdbId: 32, mediaType: "movie", title: "海街日记",
              posterPath: null, seasonNumber: null, driveKey: "115:u1", driveLabel: "115",
              kind: "acquire", status: "succeeded", phase: "completed", phaseLabel: "已处理",
              percent: 100, startedAt, updatedAt: finishedAt,
            }],
          }),
        },
      }),
    });
    await repo.upsertSyncStateRecord!({
      accountId: profile, coll: "setting", logicalKey: MOBILE_FEED_DIGEST_SETTING_KEY,
      remoteRev: 1, localHash: "d1", pushedHash: "d1", updatedAt: noticeAt,
      envelopeJson: JSON.stringify({
        logicalKey: MOBILE_FEED_DIGEST_SETTING_KEY, deviceId: hostId, deleted: false,
        payload: {
          value: JSON.stringify({
            v: 1, generatedAt: noticeAt, patrol: null, scheduled: [], attention: [],
            landed: [{
              id: "n1", titleKey: "movie:32", tmdbId: 32, mediaType: "movie", title: "海街日记",
              posterPath: null, backdropPath: null, seasonNumber: null, dateIso: "2026-12-20",
              addedBadge: null, summary: "已入库", driveLabels: ["115"], sizeLabel: null, createdAt: noticeAt,
            }],
          }),
        },
      }),
    });
    const view = await readViewerActivity(repo, profile);
    expect(view?.recentCompleted).toHaveLength(1);
    expect(view?.recentCompleted[0]?.status).toBe("acquired");
  });

  it("B-M6: failure() preserves expired status and corrupt JSON fails closed", async () => {
    const { f, local, keys, service } = await makeHost();
    await startHost(service, f);
    // Test failure() preserving expired status via private access
    const internal = service as unknown as { auth: { status?: string }; failure(err: unknown): Promise<void> };
    internal.auth.status = "expired";
    await internal.failure(new SyncHttpError(403, "forbidden", "forbidden"));
    expect(internal.auth.status).toBe("expired");

    // Corrupt JSON fails closed in readHostTicket, canRefreshCinemaDrive, readCinemaModel, receiptStatus, restore()
    const dir = await makeTempDir();
    const repo = createSqliteWorkflowRepository({ path: join(dir, "corrupt.sqlite") });
    cleanups.push(() => repo.close());
    await repo.upsertSyncStateRecord!({
      accountId: profile, coll: "lease", logicalKey: "patrol",
      remoteRev: 1, localHash: "h", pushedHash: "h", envelopeJson: "{corrupt", updatedAt: "2026-10-10T00:00:00.000Z",
    });
    expect(await readHostTicket(repo, profile)).toMatchObject({ ticket: null });

    await repo.setAccountSetting(profile, SYNC_LOCAL_CONFIG_KEY, "{corrupt");
    const fakeManaged = {
      start: async () => {},
      attached: true,
      role: "viewer" as const,
      decision: async () => ({
        access: { view: "cinema" as const, role: "viewer" as const, epoch: 1, until: Date.now() + 60_000 },
        mayRunCinemaJobs: false, mayWriteLocalDrive: false, mayDispatch: true, mayBill: false, mayRequestOwnDeletion: false,
      }),
    };
    expect(await readCinemaModel(profile, Object.assign(repo, { [managedSession]: fakeManaged }) as unknown as WorkflowRepository)).toBeNull();

    await repo.setAccountSetting(profile, DRIVE_MODES_KEY, JSON.stringify({ "115:u1": "local_override" }));
    await repo.upsertConnectedStorage({
      id: "d_bad", accountId: profile, provider: "pan115", providerUid: "u1", payload: {}, createdAt: "2026-10-10T00:00:00.000Z",
    });
    await repo.upsertSyncStateRecord!({
      accountId: profile, coll: "drive", logicalKey: "115:u1",
      remoteRev: 1, localHash: "h", pushedHash: "h", envelopeJson: "{corrupt", updatedAt: "2026-10-10T00:00:00.000Z",
    });
    expect(await canRefreshCinemaDrive(profile, "d_bad", repo)).toBe(false);

    await local.setAccountSetting(profile, "sync:v2:deletion", "{corrupt");
    await expect(receiptStatus({ local, profile, keys, publicKeys: f.publicKeys, audience: "sync-test", surface: "desktop" }))
      .rejects.toMatchObject({ code: "receipt_unavailable" });

    const dir2 = await makeTempDir();
    const corruptLocal = createSqliteWorkflowRepository({ path: join(dir2, "mount.sqlite") });
    cleanups.push(() => corruptLocal.close());
    await corruptLocal.setAccountSetting(profile, MOUNT_KEY, "{corrupt");
    const broken = new ManagedCinema({
      local: corruptLocal, profile, dataDir: dir2, keys: protectedFiles(join(dir2, "keys")),
      surface: "desktop", audience: "sync-test", publicKeys: f.publicKeys, transport: f.transport,
      clock: () => ({ boot: "b1", clock: "c", elapsed: f.clock.now, wall: f.clock.now, includesSleep: true }),
    });
    cleanups.push(() => broken.close());
    await expect(broken.start()).rejects.toMatchObject({ code: "recheck", status: 403 });
  });

  it("upgrades quick-login Desktop seat to owner_verified=1 upon verifying owner email so host drain succeeds", async () => {
    const { f, service: host } = await makeHost();
    await startHost(host, f);
    const { service: desktop } = await makeHost({ f });
    const qr = await host.action({ op: "quick" });
    await desktop.action({ op: "redeem", ticket: qr.quick!.ticket });
    expect((await desktop.summary()).role).toBe("viewer");

    // Verify owner email on the quick-joined Desktop without leaving/rejoining.
    f.advance(61_000);
    await desktop.action({ op: "send", email: address });
    await desktop.action({ op: "verify", code: fixtureCode(f) });

    // Host refreshes roster and immediately initiates drain toward that Desktop.
    await host.action({ op: "roster" });
    const desktopSeat = (await host.summary()).devices!.find(d => !d.self);
    expect(desktopSeat?.ownerVerified).toBe(true);
    await expect(host.action({ op: "drain", target: desktopSeat!.slot })).resolves.toMatchObject({ draining: true });
  });
});
