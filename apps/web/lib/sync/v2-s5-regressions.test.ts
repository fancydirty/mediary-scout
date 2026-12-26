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
  deriveCinemaKeys,
  EnvelopeReplicaAdapter,
  installationNonce,
  openSyncRecord,
  runSyncCycle,
  SyncHttpError,
} from "@media-track/workflow/sync";
import { createMemoryReplicaStore } from "../../../../packages/workflow/src/mobile-testing/index.js";
import { ManagedCinema, MOUNT_KEY, resolveLocalDeviceLabel } from "./v2";
import { protectedFiles } from "./v2-protection";
import { acceptRequests, readHostTicket } from "./v2-host";
import { changeMode, changeModes, pendingShareKeys, reconcilePendingShares } from "./v2-profile";
import { canManageCinema, canManageRemoteAccess, canRefreshCinemaDrive, readCinemaModel } from "./access";
import { receiptStatus } from "./v2-deletion";
import { readViewerActivity } from "./viewer-activity";
import { RepositorySyncAdapter } from "./repository-adapter";
import { DRIVE_MODES_KEY } from "./drive-policy";
import { CONFIG_KEY } from "./projection";
import { managedSession } from "./v2-access";
import type { OrderRuntime } from "./acquisition-router";

import { address, cinemaFixture, fixtureCode, type CinemaFixture } from "../../../../packages/workflow/tests/fixtures/cinema.js";

vi.mock("server-only", () => ({}));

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
  it("C-H1: v2 accepts a tombstone on viewer cueQueryKey while keeping expired live write 403", async () => {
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
    expect(f.accounts.size).toBe(1);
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
    expect(f.devices.size).toBe(0);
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
    const keys = await deriveCinemaKeys(new Uint8Array(32).fill(5));
    const putRecord = vi.fn(async () => ({ ok: true as const, rev: 1, seq: 1, serverTime: now, incarnation: "i" }));
    const runtime = {
      repo, accountId: profile, deviceId: "host", deviceLabel: "host", hostEpoch: 1,
      roster: [{
        v: 1, slot: "host", deviceId: "host", label: "host", role: "primary", platformKind: "server",
        acquireTargets: [{ driveKey: "115:other", channels: ["pan115"] }],
        routingProtocol: 1, joinedAt: now, online: true, presence: "online", lastSeenAt: now, holdsPatrol: true,
      }],
      connection: {
        deviceId: "host", keys,
        client: { vaultId: keys.vaultId, status: async () => ({ serverTime: now, incarnation: "i" }), putRecord } as never,
      },
      status: async () => ({ serverTime: now, incarnation: "i" }),
      execute: async () => ({ status: "already_tracked", workflowRunId: null }),
      held: async () => ({}), saveHeld: async () => {}, forgetHeld: async () => {}, remember: async () => {},
    } as unknown as OrderRuntime;

    await acceptRequests(runtime);
    const receipts = (await repo.listSyncStateRecords!(profile)).filter(r => r.coll === "request_receipt").map(r => r.logicalKey);
    expect(receipts).not.toContain(unconfKey);
    expect(receipts).toContain(permKey);
    expect(putRecord).toHaveBeenCalledTimes(1);
    const [coll, ek, body] = putRecord.mock.calls[0] as unknown as ["lease", string, { rev?: number; deleted: boolean; hlc: string; device: string; ct: string }];
    const opened = await openSyncRecord(keys, { coll, ek, ...body, rev: 1 });
    expect(opened.payload).toMatchObject({ state: "failed", requestId: permId, requestedBy: requester, outcome: { code: "unsupported" } });
  });

  it("B-M4: changing back to synced without a remote session preserves the cursor, policy and login", async () => {
    const dir = await makeTempDir();
    const repo = createSqliteWorkflowRepository({ path: join(dir, "bm4.sqlite") });
    cleanups.push(() => repo.close());
    await repo.setAccountSetting(profile, CONFIG_KEY, JSON.stringify({ enabled: true, cursor: 42 }));
    await repo.setAccountSetting(profile, DRIVE_MODES_KEY, JSON.stringify({ "115:u1": "local_override" }));
    await repo.upsertConnectedStorage({
      id: "d1", accountId: profile, provider: "pan115", providerUid: "u1",
      payload: { cookie: "UID=u1; SEID=keep-me" }, createdAt: "2026-10-10T00:00:00.000Z",
    });
    await expect(changeMode(repo, profile, "dev1", "d1", "synced")).rejects.toMatchObject({ code: "sync_unavailable" });
    expect(JSON.parse((await repo.getAccountSetting(profile, CONFIG_KEY))!).cursor).toBe(42);
    expect(JSON.parse((await repo.getAccountSetting(profile, DRIVE_MODES_KEY))!)).toEqual({ "115:u1": "local_override" });
    expect((await repo.findConnectedStorageByUid("pan115", "u1"))?.payload).toMatchObject({ cookie: "UID=u1; SEID=keep-me" });
  });

  it("R1 restores group login without overwriting pending local drive metadata and batches multiple drives into one feed replay", async () => {
    const f = await cinemaFixture();
    cleanups.push(() => f.close());
    const { service } = await makeHost({ f });
    await service.action({ op: "send", email: address });
    await service.action({ op: "verify", code: fixtureCode(f) });
    f.pay();
    const createdAt = new Date(f.clock.now).toISOString();
    await service.repository.upsertConnectedStorage({
      id: "d1", accountId: profile, provider: "pan115", providerUid: "u1", label: "原始标签", rootCid: "100",
      payload: { cookie: "UID=u1; SEID=group-1" }, createdAt,
    });
    await service.repository.upsertConnectedStorage({
      id: "d2", accountId: profile, provider: "quark", providerUid: "u2", label: "夸克原始", rootCid: "200",
      payload: { cookie: "UID=u2; token=group-2" }, createdAt,
    });
    await service.action({ op: "start", driveModes: { d1: "synced", d2: "synced" } });

    // Opt out both drives, then edit d1's label and folder ID locally while opted out.
    const internal = service as unknown as {
      context: () => Promise<{ grant: Parameters<typeof changeModes>[5] extends infer S ? S extends { grant: infer G } ? G : never : never; client: Parameters<typeof changeModes>[5] extends infer S ? S extends { client: infer C } ? C : never : never; repo: WorkflowRepository }>;
    };
    const ctx = await internal.context();
    const d1Id = (await ctx.repo.findConnectedStorageByUid("pan115", "u1"))!.id;
    const d2Id = (await ctx.repo.findConnectedStorageByUid("quark", "u2"))!.id;
    await changeModes(ctx.repo, profile, ctx.grant.slot, [d1Id, d2Id], "local_override");
    const d1OptOut = (await ctx.repo.findConnectedStorageByUid("pan115", "u1"))!;
    await ctx.repo.upsertConnectedStorage({ ...d1OptOut, label: "本地新标签", rootCid: "999" });

    let changeReads = 0;
    const countingClient = {
      ...ctx.client,
      changes: async (since?: number, limit?: number) => {
        if ((since ?? 0) === 0) changeReads++;
        return ctx.client.changes(since, limit);
      },
    };
    await changeModes(ctx.repo, profile, ctx.grant.slot, [d1Id, d2Id], "synced", {
      grant: ctx.grant,
      client: countingClient,
      guard: () => {},
    });
    // Both drives restored in a single feed replay from cursor 0.
    expect(changeReads).toBe(1);
    const d1After = (await ctx.repo.findConnectedStorageByUid("pan115", "u1"))!;
    expect(d1After.label).toBe("本地新标签");
    expect(d1After.rootCid).toBe("999");
    expect(d1After.payload).toMatchObject({ cookie: "UID=u1; SEID=group-1" });
    // Stored projectionHash must still reflect the remote envelope so the next sync cycle pushes the pending metadata edit.
    const d1State = (await ctx.repo.getSyncStateRecord!({ accountId: profile, coll: "drive", logicalKey: "115:u1" }))!;
    expect(JSON.parse(d1State.envelopeJson).payload.label).toBe("原始标签");
    const adapter = new RepositorySyncAdapter(ctx.repo, profile, ctx.grant.slot, {
      managed: { role: "host", now: () => f.clock.now, pullOnly: false },
    });
    await adapter.loadCheckpoint();
    const dirty = await adapter.listDirtyRecords();
    const dirtyDrive = dirty.find(r => r.coll === "drive" && r.envelope.logicalKey === "115:u1");
    expect(dirtyDrive?.envelope.payload).toMatchObject({ label: "本地新标签", rootCid: "999" });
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
    expect(await readCinemaModel(profile, Object.assign(repo, { [managedSession]: fakeManaged }) as unknown as WorkflowRepository))
      .toMatchObject({ host: false, shared: { mode: "kilo_free" } });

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

  it("recognizes a QR desktop as an owner immediately, while handoff still needs a fresh code", async () => {
    const { f, service: host } = await makeHost();
    await startHost(host, f);
    const { service: desktop } = await makeHost({ f });
    const qr = await host.action({ op: "quick" });
    const joined = await desktop.action({ op: "redeem", ticket: qr.quick!.ticket });
    expect(joined).toMatchObject({ role: "viewer", mayRequestOwnDeletion: true, mayBill: true, needsEmail: false });
    expect(await desktop.accountView()).toMatchObject({ email: address });
    expect(f.routes.filter(route => route === "POST /v2/otp/verify")).toHaveLength(1);
    expect(f.routes).not.toContain("POST /v2/devices/join");

    // Host refreshes roster and immediately initiates drain toward that Desktop.
    await host.action({ op: "roster" });
    const desktopSeat = (await host.summary()).devices!.find(d => !d.self);
    expect(desktopSeat?.ownerVerified).toBe(true);
    await expect(host.action({ op: "drain", target: desktopSeat!.slot })).resolves.toMatchObject({ draining: true });
    await expect(desktop.action({ op: "switch", mode: "handoff", code: "000000", confirm: true }))
      .rejects.toMatchObject({ code: "challenge_required" });
  });

  it("filters Docker container hex IDs and localhost in resolveLocalDeviceLabel while keeping custom names", () => {
    expect(resolveLocalDeviceLabel("0469e7f38dbb", "nas")).toBe("本机 NAS");
    expect(resolveLocalDeviceLabel("a".repeat(64), "nas")).toBe("本机 NAS");
    expect(resolveLocalDeviceLabel("home-nas.local", "nas")).toBe("home-nas");
    expect(resolveLocalDeviceLabel("localhost", "nas")).toBe("本机 NAS");
    expect(resolveLocalDeviceLabel("localhost.localdomain", "desktop")).toBe("这台电脑");
    expect(resolveLocalDeviceLabel("192.168.100.1", "nas")).toBe("本机 NAS");
    expect(resolveLocalDeviceLabel("user@nas", "nas")).toBe("本机 NAS");
    expect(resolveLocalDeviceLabel("0469e7f38dbb", "desktop")).toBe("0469e7f38dbb");
    expect(resolveLocalDeviceLabel("Studio-Mac.local", "desktop")).toBe("Studio-Mac");
  });

  it("keeps remote access alive during host preparing upload, returns 202 before proxy timeout, and mounts cleanly", async () => {
    const f = await cinemaFixture();
    cleanups.push(() => f.close());
    let releaseReady!: () => void;
    let readyReached!: () => void;
    const readyGate = new Promise<void>(resolve => { releaseReady = resolve; });
    const readyArrived = new Promise<void>(resolve => { readyReached = resolve; });
    const transport: typeof fetch = async (url, init) => {
      if (String(url).endsWith("/v2/cinema/ready")) {
        readyReached();
        await readyGate;
      }
      return f.transport(url, init);
    };
    const { service } = await makeHost({ f, transport });
    await service.action({ op: "send", email: address });
    await service.action({ op: "verify", code: fixtureCode(f) });
    f.pay();

    const started = service.actionWithPreparingWait({ op: "start", driveModes: {} }, undefined, 25);
    await readyArrived;
    const { reply, accepted } = await started;
    expect(accepted).toBe(true);
    expect(reply.phase).toBe("preparing");
    expect(reply.role).toBe("host");
    expect(reply.preparingActive).toBe(true);

    // Remote access (OpenTunnel / Tailscale) MUST stay permitted while host uploads;
    // cinema automation MUST stay paused until mounted.
    expect(await canManageRemoteAccess(profile, service.repository)).toBe(true);
    expect(await canManageCinema(profile, service.repository)).toBe(false);

    // Concurrent sync attaches to the in-flight preparing run without spawning a duplicate.
    const dedup = service.action({ op: "sync" });
    releaseReady();
    const mounted = await dedup;
    expect(mounted.phase).toBe("mounted");
    expect(mounted.preparingActive).toBeUndefined();
    expect(mounted.preparingError).toBeUndefined();
    expect(mounted.revision).toBeGreaterThan(reply.revision);
    expect(await canManageRemoteAccess(profile, service.repository)).toBe(true);
    expect(await canManageCinema(profile, service.repository)).toBe(true);

    // Viewer must still be denied remote access management.
    const { service: viewer } = await makeHost({ f });
    const qr = await service.action({ op: "quick" });
    await viewer.action({ op: "redeem", ticket: qr.quick!.ticket });
    expect(await canManageRemoteAccess(profile, viewer.repository)).toBe(false);
  });

  it("captures sanitized preparingError on background upload failure and resumes after process restart", async () => {
    const f = await cinemaFixture();
    cleanups.push(() => f.close());
    const dir = await makeTempDir();
    let releaseReady!: () => void;
    let readyReached!: () => void;
    const readyGate = new Promise<void>(resolve => { releaseReady = resolve; });
    const readyArrived = new Promise<void>(resolve => { readyReached = resolve; });
    let failReady = true;
    const transport: typeof fetch = async (url, init) => {
      if (failReady && String(url).endsWith("/v2/cinema/ready")) {
        failReady = false;
        readyReached();
        await readyGate;
        return Response.json({ error: "secret@internal-upstream-stack" }, { status: 500 });
      }
      return f.transport(url, init);
    };
    const { local, keys, service } = await makeHost({ f, dir, transport });
    await service.action({ op: "send", email: address });
    await service.action({ op: "verify", code: fixtureCode(f) });
    f.pay();

    const started = service.actionWithPreparingWait({ op: "start", driveModes: {} }, undefined, 25);
    await readyArrived;
    const { accepted, reply } = await started;
    expect(accepted).toBe(true);
    expect(reply.preparingActive).toBe(true);

    releaseReady();
    // Wait for background task to settle cleanly without unhandled rejection.
    await vi.waitFor(async () => {
      const s = await service.summary();
      expect(s.preparingActive).toBeUndefined();
      expect(s.preparingError).toBe("sync_unavailable");
    });
    const afterFail = await service.summary();
    expect(afterFail.phase).toBe("preparing");
    expect(afterFail.revision).toBeGreaterThan(reply.revision);
    await service.close();

    // Simulate a fresh container restart while still in `preparing` (`this.db` initially undefined).
    const restarted = new ManagedCinema({
      local,
      profile,
      dataDir: dir,
      keys,
      surface: "desktop",
      audience: "sync-test",
      publicKeys: f.publicKeys,
      transport: f.transport,
      clock: () => ({ boot: "b1", clock: "c", elapsed: f.clock.now, wall: f.clock.now, includesSleep: true }),
    });
    cleanups.push(() => restarted.close());
    await restarted.start();
    expect(await canManageRemoteAccess(profile, restarted.repository)).toBe(true);
    const resumed = await restarted.action({ op: "sync" });
    expect(resumed.phase).toBe("mounted");
    expect(resumed.preparingError).toBeUndefined();
  });

  it("handles late transition past waitMs, isolates queued switch errors from running start, and exposes local drives in preparing accountView", async () => {
    const f = await cinemaFixture();
    cleanups.push(() => f.close());
    let releaseStart!: () => void;
    let startReached!: () => void;
    let releaseReady!: () => void;
    let readyReached!: () => void;
    const startGate = new Promise<void>(resolve => { releaseStart = resolve; });
    const startArrived = new Promise<void>(resolve => { startReached = resolve; });
    const readyGate = new Promise<void>(resolve => { releaseReady = resolve; });
    const readyArrived = new Promise<void>(resolve => { readyReached = resolve; });
    const transport: typeof fetch = async (url, init) => {
      if (String(url).endsWith("/v2/cinema/start")) {
        startReached();
        await startGate;
      }
      if (String(url).endsWith("/v2/cinema/ready")) {
        readyReached();
        await readyGate;
      }
      return f.transport(url, init);
    };
    const { local, service } = await makeHost({ f, transport });
    await local.upsertConnectedStorage({
      id: "cs_local_prep", accountId: profile, provider: "pan115", providerUid: "u_prep", label: "主 115",
      payload: { cookie: "UID=1_1_1" }, rootCid: "0", moviesCid: null, tvCid: null, animeCid: null,
      createdAt: "2026-10-10T00:00:00.000Z",
    });
    await service.action({ op: "send", email: address });
    await service.action({ op: "verify", code: fixtureCode(f) });
    f.pay();

    // OCR #19: preflight (/v2/cinema/start) exceeds waitMs (15ms), then enters preparing.
    const started = service.actionWithPreparingWait({ op: "start", driveModes: { cs_local_prep: "synced" } }, undefined, 15);
    await startArrived;
    await new Promise(resolve => setTimeout(resolve, 35));
    // OCR #20/#21: a switch queued behind start MUST NOT receive 202 from start's preparing state.
    const queuedSwitch = service.actionWithPreparingWait({ op: "switch", mode: "takeover", code: "000000", confirm: true }, undefined, 15);
    releaseStart();
    await readyArrived;
    const { accepted, reply } = await started;
    expect(accepted).toBe(true);
    expect(reply.phase).toBe("preparing");
    expect(reply.preparingActive).toBe(true);

    // OCR #22: accountView() during preparing still exposes local drives so incomplete-import consent can recover.
    const view = await service.accountView();
    expect(view.drives.map(d => d.storageId)).toContain("cs_local_prep");

    // OCR #16: check joins the active preparation cleanly and also returns 202 if still running.
    const joinedCheck = await service.actionWithPreparingWait({ op: "check" }, undefined, 15);
    expect(joinedCheck.accepted).toBe(true);
    expect(joinedCheck.reply.phase).toBe("preparing");

    // OCR #8: a conflicting start with different driveModes while preparing is rejected as busy.
    await expect(service.action({ op: "start", driveModes: { cs_local_prep: "local_override" } }))
      .rejects.toMatchObject({ code: "busy" });

    releaseReady();
    // Queued switch runs AFTER start finishes and must fail with its own challenge_required error (not 202).
    await expect(queuedSwitch).rejects.toMatchObject({ code: "challenge_required" });
    expect((await service.summary()).phase).toBe("mounted");
  });

  it("slides a live control session via /v2/me on settings reads once aged past the 12h debounce and clears on 401", async () => {
    const f = await cinemaFixture();
    cleanups.push(() => f.close());
    const DAY = 86_400_000;
    let meCalls = 0;
    let expireControl = false;
    let verifiedAccount: Record<string, unknown> | undefined;
    const transport: typeof fetch = async (url, init) => {
      if (String(url).endsWith("/v2/me")) {
        meCalls += 1;
        if (expireControl || !verifiedAccount) return Response.json({ error: "unauthorized" }, { status: 401 });
        return Response.json({
          ...verifiedAccount,
          serverTime: f.clock.now,
          sessionExpiresAt: f.clock.now + 30 * DAY,
        }, { status: 200 });
      }
      const res = await f.transport(url, init);
      if (String(url).endsWith("/v2/otp/verify") && res.ok) {
        const body = await res.json() as Record<string, unknown>;
        verifiedAccount = { ...body, sessionExpiresAt: f.clock.now + 30 * DAY };
        return Response.json(verifiedAccount, { status: res.status });
      }
      return res;
    };
    const { service } = await makeHost({ f, transport });
    await service.action({ op: "send", email: address });
    await service.action({ op: "verify", code: fixtureCode(f) });
    f.pay();
    await service.action({ op: "start", driveModes: {} });

    // Within 12h of login, opening settings does NOT make an extra /v2/me call.
    await service.accountView();
    expect(meCalls).toBe(0);

    // Advance 2 days (remaining = 28d < 29d, elapsed >= 12h): accountView slides the session forward.
    f.advance(2 * DAY);
    const slid = await service.accountView();
    expect(meCalls).toBe(1);
    expect(slid.mayRequestOwnDeletion).toBe(true);

    // Immediate second read within 12h stays debounced (no second /v2/me call).
    await service.accountView();
    expect(meCalls).toBe(1);

    // After another 2 days, if the server rejects with 401, stale control session is cleared immediately.
    expireControl = true;
    f.advance(2 * DAY);
    const revoked = await service.accountView();
    expect(meCalls).toBe(2);
    expect(revoked.mayRequestOwnDeletion).toBe(false);
    expect(revoked.needsEmail).toBe(true);
    expect(revoked.enabled).toBe(true);
  });

  it("reconciles orphaned pendingShared keys in reconcilePendingShares (all disconnected and partial)", async () => {
    const dir = await makeTempDir();
    const repo = createSqliteWorkflowRepository({ path: join(dir, "pending.sqlite") });
    cleanups.push(() => repo.close());
    await repo.setAccountSetting(profile, CONFIG_KEY, JSON.stringify({
      pendingShared: ["quark:gone", "uc:also-gone"],
    }));
    const session = {
      grant: { slot: "s1", keys: {} as never, incarnation: "inc1", serverTime: 100 } as never,
      client: {} as never,
      guard: () => {},
    };
    await reconcilePendingShares(repo, profile, session);
    expect([...pendingShareKeys(await repo.getAccountSetting(profile, CONFIG_KEY))]).toEqual([]);

    // Partial orphan: one drive remains connected (no remote record -> downgraded to local_override & cleared),
    // while the disconnected drive is retired atomically alongside it.
    const f = await cinemaFixture();
    cleanups.push(() => f.close());
    const { service } = await makeHost({ f });
    await service.repository.upsertConnectedStorage({
      id: "cs_keep", accountId: profile, provider: "quark", providerUid: "keep1",
      label: "保留夸克", payload: { cookie: "SEID=keep; __pus=ok" },
      createdAt: "2026-10-10T00:00:00.000Z",
    });
    await startHost(service, f, { cs_keep: "local_override" });
    const partRepo = service.repository;
    const cfg = JSON.parse(await partRepo.getAccountSetting(profile, CONFIG_KEY) ?? "{}") as Record<string, unknown>;
    await partRepo.setAccountSetting(profile, CONFIG_KEY, JSON.stringify({
      ...cfg,
      pendingShared: ["quark:keep1", "uc:disconnected1"],
    }));
    await service.action({ op: "sync" });
    expect([...pendingShareKeys(await partRepo.getAccountSetting(profile, CONFIG_KEY))]).toEqual([]);
  });

  it("handles changeModes opt-out across 150,000 sync state rows without exceeding argument limits", async () => {
    const bigRowCount = 150_000;
    const rows = Array.from({ length: bigRowCount }, (_, i) => ({
      accountId: profile,
      coll: "setting",
      logicalKey: `k_${i}`,
      remoteRev: 1,
      localHash: "h",
      pushedHash: "h",
      envelopeJson: "{}",
      updatedAt: "2026-10-10T00:00:00.000Z",
    }));
    const projection = {
      connected_storages: [{ id: "d1", account_id: profile, provider: "quark", provider_uid: "u1", label: "夸克", payload: '{"cookie":"c=1"}', status: "active", created_at: "2026-10-10T00:00:00.000Z" }],
      media_titles: [], tracked_seasons: [], episode_states: [], episode_copies: [], playback_progress: [],
      account_settings: [{ account_id: profile, key: DRIVE_MODES_KEY, value: "{}" }],
      local_subtitles: [], muse_spaces: [], agent_memories: [], user_memories: [], rejected_resources: [],
      episode_sources: [], dead_links: [], user_messages: [],
    };
    let committed = false;
    const mockRepo = {
      readSyncProjection: async () => projection,
      listSyncStateRecords: async () => rows,
      commitSyncProjection: async () => { committed = true; return true; },
    } as unknown as WorkflowRepository;
    await expect(changeModes(mockRepo, profile, "dev1", ["d1"], "local_override")).resolves.toBeUndefined();
    expect(committed).toBe(true);
  });

  it("reconciles drive credentials when choosing cloud-only after merge preview, uses replica cursor for prepare revision, and completes switch -> re-verify -> quickLogin", async () => {
    const f = await cinemaFixture();
    cleanups.push(() => f.close());
    const withPreview: typeof fetch = async (url, init) => {
      const res = await f.transport(url, init);
      const headers = new Headers(init?.headers);
      if (String(url).endsWith("/v2/devices") && headers.get("X-Mediary-Host-Preview") === "1" && res.ok) {
        const body = await res.json() as Record<string, unknown>;
        return Response.json({ ...body, libraryPreview: { titles: 0, revision: 0 } }, { status: res.status });
      }
      return res;
    };
    // 1. Original host starts with a shared Quark drive and an opted-in 115 drive.
    const hostA = await makeHost({ f, transport: withPreview });
    await hostA.local.upsertConnectedStorage({
      id: "cs_shared_a", accountId: profile, provider: "quark", providerUid: "q-uid-1",
      label: "家庭夸克", payload: { cookie: "SEID=shared123; __pus=ok" },
      createdAt: "2026-10-10T00:00:00.000Z",
    });
    await hostA.local.upsertConnectedStorage({
      id: "cs_115_a", accountId: profile, provider: "pan115", providerUid: "p115-uid-1",
      label: "家庭115", payload: { cookie: "UID=115_shared; CID=c; SEID=s" },
      createdAt: "2026-10-10T00:00:00.000Z",
    });
    await startHost(hostA.service, f, { cs_shared_a: "synced", cs_115_a: "synced" });

    // 2. Host B has local data, opts out 115 in standalone, and starts a replace preview while accountState !== needs_host.
    const hostB = await makeHost({ f, transport: withPreview });
    await hostB.local.upsertConnectedStorage({
      id: "cs_local_b", accountId: profile, provider: "quark", providerUid: "q-uid-1",
      label: "本机夸克", payload: { cookie: "SEID=private999; __pus=priv" },
      createdAt: "2026-10-10T00:00:00.000Z",
    });
    await hostB.local.setAccountSetting(profile, DRIVE_MODES_KEY, JSON.stringify({ "115:p115-uid-1": "local_override" }));
    await hostB.service.action({ op: "send", email: address });
    await hostB.service.action({ op: "verify", code: fixtureCode(f) });

    // Preview with replaceHost: true on desktop even when accountState is NOT needs_host.
    const previewRes = await hostB.service.action({
      op: "preview",
      driveModes: { cs_local_b: "local_override" },
      replaceHost: true,
    });
    expect(previewRes.hostPreview).toBeTruthy();
    expect((await hostB.service.summary()).enabled).toBe(false);

    f.advance(61_000);
    await hostB.service.action({ op: "challenge", purpose: "switch_host" });
    await hostB.service.action({
      op: "switch",
      mode: "replace",
      confirm: true,
      code: fixtureCode(f),
      hostImport: {
        choice: "merge",
        revision: previewRes.hostPreview!.revision,
        driveModes: { cs_local_b: "local_override" },
      },
    });
    const postSwitch = await hostB.service.summary();
    expect(postSwitch.needsEmail).toBe(true);
    await expect(hostB.service.action({ op: "quick" })).rejects.toMatchObject({ status: 401 });

    // Re-verify email on Host B -> quickLogin succeeds!
    f.advance(61_000);
    await hostB.service.action({ op: "send", email: address });
    await hostB.service.action({ op: "verify", code: fixtureCode(f) });
    const afterVerify = await hostB.service.summary();
    expect(afterVerify.needsEmail).toBe(false);
    expect(afterVerify.phase).toBe("mounted");
    expect((await hostB.service.action({ op: "quick" })).quick?.ticket).toMatch(/^[\w-]{43}$/);
  });

  it("reconciles cloud-only resolution after local_override preview and signs prepare revision with replica cursor", async () => {
    const f = await cinemaFixture();
    cleanups.push(() => f.close());
    // Host A shares Quark + 115 into the cinema.
    const hostA = await makeHost({ f });
    await hostA.local.upsertConnectedStorage({
      id: "cs_shared_q", accountId: profile, provider: "quark", providerUid: "q-reconcile",
      label: "家庭夸克", payload: { cookie: "SEID=shared_q; __pus=ok" },
      createdAt: "2026-10-10T00:00:00.000Z",
    });
    await hostA.local.upsertConnectedStorage({
      id: "cs_shared_115", accountId: profile, provider: "pan115", providerUid: "115-reconcile",
      label: "家庭115", payload: { cookie: "UID=shared_115; CID=c; SEID=s" },
      createdAt: "2026-10-10T00:00:00.000Z",
    });
    await startHost(hostA.service, f, { cs_shared_q: "synced", cs_shared_115: "synced" });

    // Host B has a standalone Quark drive, opts out 115 in standalone, and starts replacing Host A with Quark local_override.
    const hostBDir = await makeTempDir();
    let skewStatus = false;
    let flipLocalChanged = false;
    const transport: typeof fetch = async (url, init) => {
      const target = String(url);
      const headers = new Headers(init?.headers);
      if (target.endsWith("/v2/host/switch")) {
        const res = await f.transport(url, init);
        if (res.ok) flipLocalChanged = true;
        return res;
      }
      const res = await f.transport(url, init);
      if (target.endsWith("/v2/devices") && headers.get("X-Mediary-Host-Preview") === "1" && res.ok) {
        const body = await res.json() as Record<string, unknown>;
        return Response.json({ ...body, libraryPreview: { titles: 0, revision: 0 } }, { status: res.status });
      }
      if (skewStatus && target.endsWith("/v2/status") && res.ok) {
        const body = await res.json() as Record<string, unknown>;
        return Response.json({ ...body, nextSeq: Number(body.nextSeq ?? 0) + 50 }, { status: res.status });
      }
      return res;
    };
    const hostB = await makeHost({ f, dir: hostBDir, transport });
    await hostB.local.upsertConnectedStorage({
      id: "cs_b_q", accountId: profile, provider: "quark", providerUid: "q-reconcile",
      label: "本机夸克", payload: { cookie: "SEID=priv_b; __pus=priv" },
      createdAt: "2026-10-10T00:00:00.000Z",
    });
    await hostB.local.setAccountSetting(profile, DRIVE_MODES_KEY, JSON.stringify({ "115:115-reconcile": "local_override" }));
    await hostB.service.action({ op: "send", email: address });
    await hostB.service.action({ op: "verify", code: fixtureCode(f) });
    const prev = await hostB.service.action({
      op: "preview", driveModes: { cs_b_q: "local_override" }, replaceHost: true,
    });
    f.advance(61_000);
    await hostB.service.action({ op: "challenge", purpose: "switch_host" });
    const origRead = hostB.local.readSyncProjection!.bind(hostB.local);
    vi.spyOn(hostB.local, "readSyncProjection").mockImplementation(async (accId: string) => {
      const snap = await origRead(accId);
      if (!flipLocalChanged) return snap;
      return {
        ...snap,
        media_titles: [...snap.media_titles, {
          id: "mt_changed", account_id: accId, payload: JSON.stringify({ type: "movie", tmdbId: 999, title: "Changed" }),
          created_at: "2026-10-10T00:00:00.000Z", updated_at: "2026-10-10T00:00:00.000Z",
        }],
      };
    });
    await expect(hostB.service.action({
      op: "switch",
      mode: "replace",
      confirm: true,
      code: fixtureCode(f),
      hostImport: { choice: "merge", revision: prev.hostPreview!.revision, driveModes: { cs_b_q: "local_override" } },
    })).rejects.toMatchObject({ code: "local_changed" });
    expect((await hostB.service.summary()).phase).toBe("preparing");

    // Re-verify email after switch revoked the control session.
    f.advance(61_000);
    await hostB.service.action({ op: "send", email: address });
    await hostB.service.action({ op: "verify", code: fixtureCode(f) });

    // Skew /v2/status nextSeq so prepare() MUST sign with replica(true)'s cursor rather than status().nextSeq!
    skewStatus = true;
    const rePreview = await hostB.service.action({ op: "preview", driveModes: { cs_b_q: "local_override" } });
    expect(rePreview.hostPreview).toBeTruthy();

    // Stop skewing status so resolve-merge compares against the real server head === replica cursor.
    skewStatus = false;
    await hostB.service.action({
      op: "resolve-merge",
      choice: "cloud-only",
      revision: rePreview.hostPreview!.revision,
      driveModes: {},
    });
    expect((await hostB.service.summary()).phase).toBe("mounted");

    const partRepo = hostB.service.repository;
    const quarkRow = await partRepo.findConnectedStorageByUid("quark", "q-reconcile");
    expect(quarkRow).toBeTruthy();
    expect(JSON.stringify(quarkRow!.payload)).toContain("shared_q");
    const pan115Row = await partRepo.findConnectedStorageByUid("pan115", "115-reconcile");
    expect(pan115Row).toBeTruthy();
    expect(JSON.stringify(pan115Row!.payload)).toBe("{}");
    const modesAfter = JSON.parse(await partRepo.getAccountSetting(profile, DRIVE_MODES_KEY) ?? "{}") as Record<string, string>;
    expect(modesAfter["quark:q-reconcile"]).toBeUndefined();
    expect(modesAfter["115:115-reconcile"]).toBe("local_override");
  });

  it.each(["renew", "revoke-401", "renew-after-account-cleared"] as const)(
    "B6 serializes touchControlSession %s against concurrent accept()/save() without poisoning stopped",
    async mode => {
      const f = await cinemaFixture();
      cleanups.push(() => f.close());
      const DAY = 86_400_000;
      const dir = await makeTempDir("mediary-b6-");
      let meStarted!: () => void;
      let releaseMe!: () => void;
      const meArrived = new Promise<void>(resolve => { meStarted = resolve; });
      const meGate = new Promise<void>(resolve => { releaseMe = resolve; });
      let verifiedAccount: Record<string, unknown> | undefined;
      let renewedExpiresAt = 0;
      let holdMe = false;

      const transport: typeof fetch = async (url, init) => {
        if (holdMe && String(url).endsWith("/v2/me")) {
          meStarted();
          await meGate;
          if (mode === "revoke-401") return Response.json({ error: "unauthorized" }, { status: 401 });
          renewedExpiresAt = f.clock.now + 30 * DAY;
          return Response.json({
            ...verifiedAccount,
            serverTime: f.clock.now,
            sessionExpiresAt: renewedExpiresAt,
          }, { status: 200 });
        }
        const res = await f.transport(url, init);
        if (String(url).endsWith("/v2/otp/verify") && res.ok) {
          const body = await res.json() as Record<string, unknown>;
          verifiedAccount = { ...body, sessionExpiresAt: f.clock.now + 30 * DAY };
          return Response.json(verifiedAccount, { status: res.status });
        }
        return res;
      };

      const { local, keys, service } = await makeHost({ f, dir, transport });
      const origCas = local.compareAndSetAccountSettingsBatch!.bind(local);
      let casFailures = 0;
      vi.spyOn(local, "compareAndSetAccountSettingsBatch").mockImplementation(async (...args) => {
        const ok = await origCas(...args);
        if (!ok) casFailures++;
        return ok;
      });
      await startHost(service, f);
      const internal = service as unknown as {
        exclusive: <T>(fn: () => Promise<T>) => Promise<T>;
        accept: (grant: unknown, phase: string) => Promise<void>;
        auth?: { account?: Record<string, unknown>; member?: { hostEpoch: number; ready: boolean; ownerSlot: string | null } };
      };
      // Advance past 12h debounce and below 29d remaining session window.
      f.advance(2 * DAY);
      holdMe = true;
      const viewPromise = service.accountView();
      await meArrived;

      // Obtain a real refreshed grant from the server, then commit accept() concurrently while /v2/me is returning.
      const beforeEpoch = internal.auth!.member!.hostEpoch;
      const syncPromise = service.action({ op: "sync" });
      if (mode === "renew-after-account-cleared") {
        const clearPromise = internal.exclusive(async () => {
          delete internal.auth!.account;
        });
        await Promise.all([syncPromise, clearPromise]);
      } else {
        await syncPromise;
      }
      // Stamp an updated durable field through accept()/save() right before releasing /v2/me.
      const acceptPromise = internal.exclusive(async () => {
        const savedAt = f.clock.now;
        const member = internal.auth!.member!;
        member.ready = true;
        // Reuse save() via refresh-like mutation to exercise CAS directly against touchControlSession.
        internal.auth!.member = { ...member, ownerSlot: member.ownerSlot };
        await (service as unknown as { save: () => Promise<void> }).save();
        expect(savedAt).toBe(f.clock.now);
      });
      releaseMe();
      const [view] = await Promise.all([viewPromise, acceptPromise]);
      expect(casFailures).toBe(0);
      expect(view.enabled).toBe(true);
      await expect(service.summary()).resolves.toMatchObject({ enabled: true, role: "host" });
      await service.close();

      // Reopen a fresh instance on the same durable local store to verify both updates persisted.
      const reopened = new ManagedCinema({
        local, profile, dataDir: dir, keys, surface: "desktop", audience: "sync-test",
        publicKeys: f.publicKeys, transport: f.transport,
        clock: () => ({ boot: "b1", clock: "c", elapsed: f.clock.now, wall: f.clock.now, includesSleep: true }),
      });
      cleanups.push(() => reopened.close());
      const reopenedSummary = await reopened.summary();
      expect(reopenedSummary.enabled).toBe(true);
      expect(reopenedSummary.epoch).toBe(beforeEpoch);
      if (mode === "renew") {
        expect(reopenedSummary.mayRequestOwnDeletion).toBe(true);
        const reopenedInternal = reopened as unknown as { auth?: { account?: { sessionExpiresAt?: number } } };
        expect(reopenedInternal.auth?.account?.sessionExpiresAt).toBe(renewedExpiresAt);
      } else {
        expect(reopenedSummary.mayRequestOwnDeletion).toBe(false);
        expect(reopenedSummary.needsEmail).toBe(true);
      }
    },
  );

  it.each(["merge", "cloud-only"] as const)(
    "B4 allows a desktop with standalone library and drives to replace an active host (%s) using real accountView()",
    async choice => {
      const f = await cinemaFixture();
      cleanups.push(() => f.close());
      const withPreview: typeof fetch = async (url, init) => {
        const res = await f.transport(url, init);
        const headers = new Headers(init?.headers);
        if (String(url).endsWith("/v2/devices") && headers.get("X-Mediary-Host-Preview") === "1" && res.ok) {
          const body = await res.json() as Record<string, unknown>;
          return Response.json({ ...body, libraryPreview: { titles: 0, revision: 0 } }, { status: res.status });
        }
        return res;
      };
      const hostA = await makeHost({ f, transport: withPreview });
      await startHost(hostA.service, f);

      const desktop = await makeHost({ f, transport: withPreview });
      await desktop.local.upsertConnectedStorage({
        id: "cs_desktop_115", accountId: profile, provider: "pan115", providerUid: "desk-u1",
        label: "桌面 115", payload: { cookie: "UID=desk_u1; CID=c; SEID=s" },
        createdAt: "2026-10-10T00:00:00.000Z",
      });
      await desktop.local.saveWorkflowRunSnapshot({
        accountId: profile,
        connectedStorageId: "cs_desktop_115",
        title: { id: "tmdb_movie_404", tmdbId: 404, type: "movie", title: "桌面独立电影", originalTitle: "Desktop Film", year: 2026, aliases: [] },
        season: {
          id: "tmdb_movie_404_s1", mediaTitleId: "tmdb_movie_404", seasonNumber: 1,
          status: "active", totalEpisodes: 1, latestAiredEpisode: 1, latestAiredSource: "metadata",
          storageDirectoryId: "cid_404", qualityPreference: "4K",
        },
        episodes: [{
          trackedSeasonId: "tmdb_movie_404_s1",
          episodeCode: "MOVIE", title: "正片", airDate: "2026-10-01", airStatus: "aired",
          obtained: true, metadataStatus: "confirmed", verifiedFileIds: ["f404"],
        }],
        workflowRun: {
          id: "run_desk_404", kind: "movie_init", status: "succeeded", trackedSeasonId: "tmdb_movie_404_s1",
          startedAt: "2026-10-10T00:00:00.000Z", finishedAt: "2026-10-10T00:01:00.000Z", auditEvents: [],
        },
        notifications: [], decisions: [], resourceSnapshots: [], transferAttempts: [],
      });
      await desktop.service.action({ op: "send", email: address });
      await desktop.service.action({ op: "verify", code: fixtureCode(f) });

      // Ordinary join path MUST stay completely isolated and hide standalone drives.
      const before = await desktop.service.accountView();
      expect(before.accountState).toBe("active");
      expect(before.drives).toEqual([]);
      expect(before.hasLocalLibrary).toBe(false);
      expect(before.hasLocalDrives).toBe(false);

      // Explicit replaceHost preview reveals real standalone presence and drives via real accountView().
      const initialPreview = await desktop.service.action({ op: "preview", replaceHost: true });
      expect(initialPreview.hostPreview).toMatchObject({ local: 1, remote: 0, drives: 1 });
      const revealedFromReply = await desktop.service.accountView(initialPreview);
      const revealedFromRead = await desktop.service.accountView();
      for (const view of [revealedFromReply, revealedFromRead]) {
        expect(view.hasLocalLibrary).toBe(true);
        expect(view.hasLocalDrives).toBe(true);
        expect(view.drives).toMatchObject([{ storageId: "cs_desktop_115", provider: "pan115", label: "桌面 115" }]);
      }

      const driveModes = { cs_desktop_115: "local_override" as const };
      const confirmedPreview = await desktop.service.action({ op: "preview", driveModes, replaceHost: true });
      f.advance(61_000);
      await desktop.service.action({ op: "challenge", purpose: "switch_host" });
      const switched = await desktop.service.action({
        op: "switch",
        mode: "replace",
        confirm: true,
        code: fixtureCode(f),
        hostImport: {
          choice,
          revision: confirmedPreview.hostPreview!.revision,
          driveModes: choice === "merge" ? driveModes : {},
        },
      });
      expect(switched).toMatchObject({ phase: "mounted", role: "host", enabled: true });
      expect(await desktop.service.repository.listConnectedStorages(profile)).toHaveLength(choice === "merge" ? 1 : 0);
    },
  );

  it("B2 recovers a cinema after a prepared switch host fails subtitle download in preparing and calls leave()", async () => {
    const f = await cinemaFixture();
    cleanups.push(() => f.close());
    // Overlay protocol-faithful ready_at / preparing / libraryPreview semantics matching mediary-sync Worker.
    let ready = false;
    let failBlobOnB = false;
    let ownerSlotBeforeSwitch: string | null = null;
    const transport: typeof fetch = async (url, init) => {
      const target = String(url);
      const pathname = new URL(target).pathname;
      const headers = new Headers(init?.headers);
      if (failBlobOnB && init?.method === "GET" && pathname.startsWith("/v2/blobs/")) {
        return Response.json({ error: "unavailable" }, { status: 503 });
      }
      if (pathname === "/v2/cinema/ready" && init?.method === "POST") {
        const res = await f.transport(url, init);
        if (res.ok) ready = true;
        return res;
      }
      if (pathname === "/v2/host/switch" && init?.method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { replaceHost?: boolean; expectedOwnerSlot?: string | null };
        ownerSlotBeforeSwitch = body.expectedOwnerSlot ?? null;
        const res = await f.transport(url, init);
        if (res.ok) {
          const data = await res.json() as Record<string, unknown>;
          if (headers.get("X-Mediary-Switch-Prepare") === "1") {
            ready = false;
            return Response.json({ ...data, ready: false }, { status: res.status });
          }
          return Response.json(data, { status: res.status });
        }
        return res;
      }
      if (pathname === "/v2/devices/refresh" && init?.method === "POST") {
        const res = await f.transport(url, init);
        if (res.ok) {
          const data = await res.json() as Record<string, unknown>;
          if (!ready && data.role !== "host") {
            return Response.json({ accountState: "preparing", role: data.role, hostEpoch: data.hostEpoch,
              ownerSlot: data.ownerSlot, ready: false, incarnation: data.incarnation, serverTime: f.clock.now });
          }
          return Response.json({ ...data, ready }, { status: res.status });
        }
        return res;
      }
      const res = await f.transport(url, init);
      if (!res.ok) return res;
      if (pathname === "/v2/me" || pathname === "/v2/otp/verify") {
        const data = await res.json() as Record<string, unknown>;
        if (data.cinema && typeof data.cinema === "object") {
          const cinema: Record<string, unknown> = { ...(data.cinema as Record<string, unknown>), ready };
          const accountState = !cinema.ownerSlot ? "needs_host" : !ready ? "preparing" : data.accountState;
          return Response.json({ ...data, cinema, accountState }, { status: res.status });
        }
        return Response.json(data, { status: res.status });
      }
      if (pathname === "/v2/devices" && headers.has("Authorization") && headers.get("X-Mediary-Host-Preview") === "1") {
        const data = await res.json() as Record<string, unknown>;
        if (data.ownerSlot) {
          return Response.json({ ...data, libraryPreview: { titles: 0, revision: f.box.nextSeq } }, { status: res.status });
        }
        return Response.json(data, { status: res.status });
      }
      return res;
    };

    const hostA = await makeHost({ f, transport });
    const hostB = await makeHost({ f, transport });
    const hostC = await makeHost({ f, transport });
    const viewerV = await makeHost({ f, transport });

    // Host A starts cinema and uploads one subtitle blob so Host B hits subtitle hydration in preparing.
    await startHost(hostA.service, f);
    const subBytes = new TextEncoder().encode("1\n00:00:01,000 --> 00:00:02,000\nB2 subtitle\n");
    const { cinemaRecord, deriveBlobId, sealSyncBlob, sha256Hex } = await import("@media-track/workflow/sync");
    const subSha = await sha256Hex(subBytes);
    const hostAContext = await (hostA.service as unknown as {
      context: () => Promise<{ grant: { keys: Parameters<typeof cinemaRecord>[0]; slot: string } }>;
    }).context();
    const blobId = await deriveBlobId(hostAContext.grant.keys.kId, subSha);
    f.blobs.set(blobId, new Uint8Array(await sealSyncBlob(hostAContext.grant.keys, blobId, subBytes)).buffer);
    const record = await cinemaRecord(hostAContext.grant.keys, "subtitle", {
      logicalKey: `tv:505:s1:S01E01:${subSha}`,
      deviceId: hostAContext.grant.slot,
      hlc: advanceHlcLocal(null, f.clock.now, hostAContext.grant.slot),
      deleted: false,
      payload: {
        sha256: subSha, tmdb_id: 505, media_type: "tv", season_number: 1, episode_code: "S01E01",
        file_name: "b2.srt", ext: "srt", codec: "srt", language: "zh", title: "中文",
        is_forced: false, is_hearing_impaired: false, size_bytes: subBytes.length,
        source: "upload", source_ref: null, created_at: new Date(f.clock.now).toISOString(),
      },
    });
    expect(f.box.cas(record).ok).toBe(true);

    // Join viewer V before the switch to verify seated viewer replacement too doesn't fail on replica().
    const qr = await hostA.service.action({ op: "quick" });
    await viewerV.service.action({ op: "redeem", ticket: qr.quick!.ticket });

    // Host B logs in and switches from A with prepare header, then fails subtitle hydration and leaves.
    await hostB.service.action({ op: "send", email: address });
    await hostB.service.action({ op: "verify", code: fixtureCode(f) });
    f.advance(61_000);
    await hostB.service.action({ op: "challenge", purpose: "switch_host" });
    failBlobOnB = true;
    await expect(hostB.service.action({ op: "switch", mode: "takeover", confirm: true, code: fixtureCode(f) }))
      .rejects.toMatchObject({ status: 503 });
    expect((await hostB.service.summary()).phase).toBe("preparing");
    expect(ready).toBe(false);
    await hostB.service.action({ op: "leave" });
    expect((await hostB.service.summary()).phase).toBe("standalone");
    // Host B's stuck owner_slot remains on server with ready: false.
    const stuckSlot = [...f.devices.values()].find(d => d.role === "host")?.slot;
    expect(stuckSlot).toBeTruthy();

    // New device C with standalone drive logs in -> server reports accountState: "preparing", ready: false.
    await hostC.local.upsertConnectedStorage({
      id: "cs_c_115", accountId: profile, provider: "pan115", providerUid: "c-u1",
      label: "新主机 115", payload: { cookie: "UID=c_u1; CID=c; SEID=s" },
      createdAt: "2026-10-10T00:00:00.000Z",
    });
    await hostC.service.action({ op: "send", email: address });
    await hostC.service.action({ op: "verify", code: fixtureCode(f) });
    const cBefore = await hostC.service.accountView();
    expect(cBefore.accountState).toBe("preparing");
    expect(cBefore.drives).toEqual([]);

    // Ordinary handoff MUST still reject !current.ready.
    f.advance(61_000);
    await hostC.service.action({ op: "challenge", purpose: "switch_host" });
    await expect(hostC.service.action({ op: "switch", mode: "handoff", confirm: true, code: fixtureCode(f) }))
      .rejects.toMatchObject({ code: "assignment_changed" });

    // Explicit replaceHost preview succeeds even while ready === false, exposing real local drives.
    const cPreview = await hostC.service.action({ op: "preview", replaceHost: true });
    expect(cPreview.hostPreview).toBeTruthy();
    const cView = await hostC.service.accountView(cPreview);
    expect(cView.hasLocalDrives).toBe(true);
    expect(cView.drives).toMatchObject([{ storageId: "cs_c_115", provider: "pan115" }]);

    // Now allow blob download and replace the stalled host B with C!
    failBlobOnB = false;
    const cConfirmed = await hostC.service.action({
      op: "preview", driveModes: { cs_c_115: "local_override" }, replaceHost: true,
    });
    f.advance(61_000);
    await hostC.service.action({ op: "challenge", purpose: "switch_host" });
    const recovered = await hostC.service.action({
      op: "switch",
      mode: "replace",
      confirm: true,
      code: fixtureCode(f),
      hostImport: {
        choice: "cloud-only",
        revision: cConfirmed.hostPreview!.revision,
        driveModes: {},
      },
    });
    expect(ownerSlotBeforeSwitch).toBe(stuckSlot);
    expect(recovered).toMatchObject({ phase: "mounted", role: "host", enabled: true, mayRunCinemaJobs: true });
    expect(ready).toBe(true);

    // Viewer V refreshes cleanly back to active on C's epoch.
    const vRefreshed = await viewerV.service.action({ op: "check" });
    expect(vRefreshed).toMatchObject({ enabled: true, role: "viewer", access: { view: "cinema" } });

    // Also verify a seated viewer can replace a stalled preparing host without failing on replica().
    f.advance(61_000);
    await hostC.service.action({ op: "send", email: address });
    await hostC.service.action({ op: "verify", code: fixtureCode(f) });
    const viewerReplacement = await makeHost({ f, transport });
    const qr2 = await hostC.service.action({ op: "quick" });
    await viewerReplacement.service.action({ op: "redeem", ticket: qr2.quick!.ticket });
    const hostD = await makeHost({ f, transport });
    await hostD.service.action({ op: "send", email: address });
    await hostD.service.action({ op: "verify", code: fixtureCode(f) });
    f.advance(61_000);
    await hostD.service.action({ op: "challenge", purpose: "switch_host" });
    failBlobOnB = true;
    await expect(hostD.service.action({ op: "switch", mode: "takeover", confirm: true, code: fixtureCode(f) }))
      .rejects.toMatchObject({ status: 503 });
    await hostD.service.action({ op: "leave" });
    expect(ready).toBe(false);
    failBlobOnB = false;
    f.advance(61_000);
    await viewerReplacement.service.action({ op: "send", email: address });
    await viewerReplacement.service.action({ op: "verify", code: fixtureCode(f) });
    f.advance(61_000);
    await viewerReplacement.service.action({ op: "challenge", purpose: "switch_host" });
    const viewerRecovered = await viewerReplacement.service.action({
      op: "switch", mode: "replace", confirm: true, code: fixtureCode(f),
    });
    expect(viewerRecovered).toMatchObject({ phase: "mounted", role: "host", enabled: true, mayRunCinemaJobs: true });
    expect(ready).toBe(true);
  });

  it("R2 OCR: preserves needsUpgrade errors even if a concurrent publication signal aborts", async () => {
    const { SyncHttpError } = await import("@media-track/workflow/sync");
    const f = await cinemaFixture();
    cleanups.push(() => f.close());
    let failUpgrade = false;
    const transport: typeof fetch = async (url, init) => {
      if (failUpgrade && new URL(String(url)).pathname === "/v2/devices") {
        throw new SyncHttpError(426, null, "client_upgrade_required");
      }
      return f.transport(url, init);
    };
    const { service } = await makeHost({ f, transport });
    await startHost(service, f);
    failUpgrade = true;
    const publication = new AbortController();
    publication.abort();
    const internal = service as unknown as {
      client: (hostPreview?: boolean, publication?: AbortSignal) => Promise<{
        devices: (identity: unknown) => Promise<unknown>;
      }>;
      auth: { member: unknown };
    };
    const client = await internal.client(false, publication.signal);
    await expect(client.devices(internal.auth.member)).rejects.toMatchObject({ status: 426, code: "client_upgrade_required" });
  });
});
