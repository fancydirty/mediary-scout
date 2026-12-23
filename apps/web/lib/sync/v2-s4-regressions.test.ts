import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  DEFAULT_ACCOUNT_ID as profile,
  SYNC_LOCAL_CONFIG_KEY,
  createSqliteWorkflowRepository,
  type WorkflowRepository,
} from "@media-track/workflow";
import { DRIVE_MODES_KEY } from "./drive-policy";
import {
  advanceHlcLocal,
  buildMobileAcquireOrder,
  cinemaRequestKey,
  installationNonce,
} from "@media-track/workflow/sync";
import { ManagedCinema } from "./v2";
import { openPartition, partitionDir } from "./v2-database";
import { newKeyId, protectedFiles } from "./v2-protection";
import { acceptRequests } from "./v2-host";
import { importLocal, originRow } from "./partition";
import { RepositorySyncAdapter, SyncLocalRaceError } from "./repository-adapter";
import { CinemaError, managedSession } from "./v2-access";
import type { OrderRuntime } from "./acquisition-router";

vi.mock("server-only", () => ({}));

interface CinemaFixture {
  transport: typeof fetch;
  publicKeys: Record<string, string>;
  clock: { now: number };
  advance(ms?: number): void;
  pay(ref?: string): void;
  refund(ref?: string): void;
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

async function makeTempDir(prefix = "mediary-s4-reg-") {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

it("H1 & M1: compareAndSetAccountSettingsBatch guards args[3], rejects mixed scope & sync:v2:, and skips shared_login witnesses on pure local_override", async () => {
  const f = await cinemaFixture();
  const dir = await makeTempDir();
  cleanups.push(() => f.close());
  const local = createSqliteWorkflowRepository({ path: join(dir, "local.sqlite") });
  const service = new ManagedCinema({
    local,
    profile,
    dataDir: dir,
    keys: protectedFiles(join(dir, "keys")),
    surface: "desktop",
    audience: "sync-test",
    publicKeys: f.publicKeys,
    transport: f.transport,
    clock: () => ({ boot: "b1", clock: "c", elapsed: f.clock.now, wall: f.clock.now, includesSleep: true }),
  });
  cleanups.push(() => local.close(), () => service.close());

  // Standalone (db === target) still blocks sync:v2: reserved keys
  await expect(
    service.repository.compareAndSetAccountSettingsBatch!(profile, "quality_preference", null, [
      { key: "sync:v2:mount", value: "{}" },
    ]),
  ).rejects.toMatchObject({ code: "reserved_setting", status: 403 });

  // Mount as host
  await local.upsertConnectedStorage({
    accountId: profile,
    id: "ov",
    provider: "pan115",
    providerUid: "ov_uid",
    payload: { cookie: "UID=ov; SEID=private-override" },
    createdAt: "2026-10-10T00:00:00.000Z",
  });
  await service.action({ op: "send", email: address });
  await service.action({ op: "verify", code: fixtureCode(f) });
  f.pay();
  await service.action({ op: "start", driveModes: { ov: "local_override" } });

  // Mixed local + partition keys rejected
  await expect(
    service.repository.compareAndSetAccountSettingsBatch!(profile, "quality_preference", null, [
      { key: "unscoped_local_pref", value: "1" },
    ]),
  ).rejects.toMatchObject({ code: "mixed_setting_scope", status: 403 });

  // Pure partition batch with sync:v2: in args[3] rejected
  await expect(
    service.repository.compareAndSetAccountSettingsBatch!(profile, "quality_preference", null, [
      { key: "sync:v2:evil", value: "1" },
    ]),
  ).rejects.toMatchObject({ code: "reserved_setting", status: 403 });

  // M1: rotating pure local_override drive without remote credentialRef writes no shared_login witnesses
  const [drive] = await service.repository.listConnectedStorages(profile);
  const beforeWitnesses = (await service.repository.listSyncStateRecords!(profile)).filter(r => r.coll === "shared_login");
  expect(beforeWitnesses).toHaveLength(0);
  await service.repository.upsertConnectedStorage({
    ...drive!,
    payload: { cookie: "UID=ov; SEID=rotated-override" },
  });
  const afterWitnesses = (await service.repository.listSyncStateRecords!(profile)).filter(r => r.coll === "shared_login");
  expect(afterWitnesses).toHaveLength(0);

  // When a remote credentialRef exists for that drive, witness IS recorded
  await service.repository.upsertSyncStateRecord!(
    originRow(
      profile,
      {
        coll: "drive",
        key: "115:ov_uid",
        origin: "remote",
        sourceDevice: "peer-dev",
        sourceRevision: "1",
        credentialRef: "cred-ref-1",
        mode: "local_override",
      },
      Date.now(),
    ),
  );
  await service.repository.upsertConnectedStorage({
    ...drive!,
    payload: { cookie: "UID=ov; SEID=rotated-with-remote-ref" },
  });
  const witnessesWithRemote = (await service.repository.listSyncStateRecords!(profile)).filter(
    r => r.coll === "shared_login",
  );
  expect(witnessesWithRemote.length).toBeGreaterThan(0);
});

it("H2: managed local_override strips peer credential with pushedHash === localHash so host does not push withdrawal", async () => {
  const dir = await makeTempDir();
  const repo = createSqliteWorkflowRepository({ path: join(dir, "h2.sqlite") });
  cleanups.push(() => repo.close());
  await repo.setAccountSettingsBatch!(profile, [
    { key: SYNC_LOCAL_CONFIG_KEY, value: JSON.stringify({ enabled: true, role: "primary", vaultId: "v1", configGeneration: 1 }) },
    { key: DRIVE_MODES_KEY, value: JSON.stringify({ "115:shared": "local_override" }) },
  ]);
  const adapter = new RepositorySyncAdapter(repo, profile, "host-dev", {
    rootDir: dir,
    vaultId: "v1",
    configGeneration: 1,
    managed: { role: "host", now: () => 1_000_000 },
  });
  await adapter.loadCheckpoint();
  const peerEnvelope = {
    logicalKey: "115:shared",
    deviceId: "peer-dev",
    hlc: advanceHlcLocal(null, 1_000_000, "peer-dev"),
    deleted: false,
    payload: {
      provider: "115" as const,
      providerUid: "shared",
      label: "Shared",
      createdAt: "2026-10-10T00:00:00.000Z",
      rootCid: null,
      moviesCid: null,
      tvCid: null,
      animeCid: null,
      credentialEpoch: 2,
      credential: { cookie: "UID=shared; SEID=peer-secret" },
    },
  };
  const remoteRecord = {
    coll: "drive" as const,
    envelope: peerEnvelope,
    remoteRev: 1,
    localHash: "peer-hash",
    pushedHash: "peer-hash",
    expectedLocalHash: null,
  };
  await adapter.applyRemoteBatch({
    records: [remoteRecord],
    blobs: [],
    workspaceConflicts: [],
    checkpoint: { cursor: 1, hlc: peerEnvelope.hlc, incarnation: "inc-1" },
  });
  expect(remoteRecord.pushedHash).toBe(remoteRecord.localHash);
  const stored = await repo.getSyncStateRecord!({ accountId: profile, coll: "drive", logicalKey: "115:shared" });
  expect(stored?.pushedHash).toBe(stored?.localHash);
  expect(stored?.envelopeJson).not.toContain("peer-secret");
});

it("H3 & H4: recheck host never writes local DB on drive/registerLogin; retryable errors keep session online", async () => {
  const f = await cinemaFixture();
  const dir = await makeTempDir();
  cleanups.push(() => f.close());
  const local = createSqliteWorkflowRepository({ path: join(dir, "local.sqlite") });
  let faults = 0;
  const service = new ManagedCinema({
    local,
    profile,
    dataDir: dir,
    keys: protectedFiles(join(dir, "keys")),
    surface: "desktop",
    audience: "sync-test",
    publicKeys: f.publicKeys,
    transport: (u, init) => (faults ? Promise.resolve(new Response(null, { status: 400 })) : f.transport(u, init)),
    clock: () => ({ boot: "b1", clock: "c", elapsed: f.clock.now, wall: f.clock.now, includesSleep: true }),
  });
  cleanups.push(() => local.close(), () => service.close());

  await local.upsertConnectedStorage({
    accountId: profile,
    id: "d1",
    provider: "pan115",
    providerUid: "u1",
    payload: { cookie: "UID=u1; SEID=s1" },
    createdAt: "2026-10-10T00:00:00.000Z",
  });
  await service.action({ op: "send", email: address });
  await service.action({ op: "verify", code: fixtureCode(f) });
  f.pay();
  await service.action({ op: "start", driveModes: { d1: "synced" } });

  // H4: SyncLocalRaceError and incomplete_snapshot do NOT lock out / set online = false / recheck
  const internal = service as unknown as {
    online: boolean;
    ticket: unknown;
    auth: { status?: string };
    failure(err: unknown): Promise<void>;
  };
  expect(internal.online).toBe(true);
  const ticketBefore = internal.ticket;
  await internal.failure(new SyncLocalRaceError());
  await internal.failure(new CinemaError("incomplete_snapshot"));
  expect(internal.online).toBe(true);
  expect(internal.auth.status).toBe("active");
  expect(internal.ticket).toBe(ticketBefore);

  // H3: Recheck keeps the mounted library without allowing login changes in the frozen profile.
  const work = await service.currentRepository();
  faults = 1;
  await expect(service.action({ op: "check" })).rejects.toBeDefined();
  expect((await service.summary()).access).toEqual({ view: "solo", scope: "current-host", cloud: false });
  expect(await service.currentRepository()).toBe(work);
  await expect(service.action({ op: "drive", storageId: "d1", mode: "local_override" })).rejects.toMatchObject({
    code: "recheck",
    status: 403,
  });
  await expect(
    service.registerLogin({
      accountId: profile,
      id: "d2",
      provider: "pan115",
      providerUid: "u2",
      payload: { cookie: "UID=u2; SEID=s2" },
      createdAt: "2026-10-10T00:00:00.000Z",
    }),
  ).rejects.toMatchObject({ code: "recheck", status: 403 });
  expect(await local.findConnectedStorageByUid("pan115", "u2")).toBeNull();
});

it("H5: acceptRequests isolates malformed request records via request_receipt and processes later valid ones", async () => {
  const dir = await makeTempDir();
  const repo = createSqliteWorkflowRepository({ path: join(dir, "h5.sqlite") });
  cleanups.push(() => repo.close());
  const hostEpoch = 1;
  const requester = installationNonce();
  const badId = installationNonce();
  const goodId = installationNonce();
  const badKey = cinemaRequestKey(requester, badId);
  const goodKey = cinemaRequestKey(requester, goodId);
  const now = 1_700_000_000_000;

  await repo.upsertSyncStateRecord!({
    accountId: profile,
    coll: "lease",
    logicalKey: badKey,
    remoteRev: 1,
    localHash: "bad1",
    pushedHash: "bad1",
    envelopeJson: "{not-valid-json",
    updatedAt: new Date(now).toISOString(),
  });
  const goodOrder = {
    op: "track_movie" as const,
    driveKey: "115:cloud",
    mediaType: "movie" as const,
    tmdbId: 42,
    title: "Valid Movie",
  };
  await repo.upsertSyncStateRecord!({
    accountId: profile,
    coll: "lease",
    logicalKey: goodKey,
    remoteRev: 1,
    localHash: "good1",
    pushedHash: "good1",
    envelopeJson: JSON.stringify({
      logicalKey: goodKey,
      deviceId: requester,
      hlc: advanceHlcLocal(null, now, requester),
      deleted: false,
      payload: {
        v: 1,
        kind: "request",
        requestId: goodId,
        requestedBy: requester,
        hostEpoch,
        order: goodOrder,
      },
    }),
    updatedAt: new Date(now).toISOString(),
  });

  // Also test invalid order payload (throws inside buildMobileAcquireOrder)
  const badOrderId = installationNonce();
  const badOrderKey = cinemaRequestKey(requester, badOrderId);
  await repo.upsertSyncStateRecord!({
    accountId: profile,
    coll: "lease",
    logicalKey: badOrderKey,
    remoteRev: 1,
    localHash: "bad2",
    pushedHash: "bad2",
    envelopeJson: JSON.stringify({
      logicalKey: badOrderKey,
      deviceId: requester,
      hlc: advanceHlcLocal(null, now, requester),
      deleted: false,
      payload: {
        v: 1,
        kind: "request",
        requestId: badOrderId,
        requestedBy: requester,
        hostEpoch,
        order: { op: "invalid_op" },
      },
    }),
    updatedAt: new Date(now).toISOString(),
  });

  const runtime = {
    repo,
    accountId: profile,
    deviceId: "host-dev",
    deviceLabel: "host",
    hostEpoch,
    roster: [],
    connection: {
      deviceId: "host-dev",
      keys: {} as never,
      client: {
        status: async () => ({ serverTime: now, incarnation: "inc" }),
        putRecord: async () => ({ ok: true, rev: 1, serverTime: now }),
      } as never,
    },
    status: async () => ({ serverTime: now, incarnation: "inc" }),
    execute: async () => ({ status: "already_tracked", workflowRunId: null }),
    held: async () => ({}),
    saveHeld: async () => {},
    forgetHeld: async () => {},
    remember: async () => {},
  } as unknown as OrderRuntime;

  // Verify goodOrder itself builds cleanly
  expect(buildMobileAcquireOrder(goodOrder).logicalKey).toBe("acquire:115:cloud:movie:42");
  await acceptRequests(runtime);

  const receipts = (await repo.listSyncStateRecords!(profile))
    .filter(r => r.coll === "request_receipt")
    .map(r => r.logicalKey);
  expect(receipts).toContain(badKey);
  expect(receipts).toContain(badOrderKey);
});

it("H6 & M6: openPartition closes with partition_changed before zeroing key, uses lstat, and rejects sensitive CAS guardKey", async () => {
  const dir = await makeTempDir();
  const id = newKeyId();
  const key = Buffer.alloc(32, 7);
  const opened = await openPartition({ dataDir: dir }, id, key, true);
  expect((await stat(partitionDir({ dataDir: dir }, id))).mode & 0o777).toBe(0o700);

  await expect(
    opened.repo.compareAndSetAccountSettingsBatch!(profile, "discovery:v1:secret:abc", "expected", []),
  ).rejects.toMatchObject({ code: "unsupported_sensitive_cas", status: 403 });

  await opened.repo.setAccountSetting(profile, "discovery:v1:secret:abc", "top-secret");
  await opened.close();
  expect(key.every(b => b === 0)).toBe(true);
  await expect(opened.repo.getAccountSetting(profile, "discovery:v1:secret:abc")).rejects.toMatchObject({
    code: "partition_changed",
    status: 403,
  });

  // Loose permissions on partition directory rejected
  const badId = newKeyId();
  const badKey = Buffer.alloc(32, 9);
  const badDir = partitionDir({ dataDir: dir }, badId);
  const firstOpen = await openPartition({ dataDir: dir }, badId, badKey, true);
  await firstOpen.close();
  await chmod(badDir, 0o755);
  await expect(openPartition({ dataDir: dir }, badId, Buffer.alloc(32, 9), false)).rejects.toMatchObject({
    code: "unprotected_partition",
  });
});

it("M4: importLocal(..., start: true) migrates non-chat auxiliary collections and excludes muse_msg/muse_thread", async () => {
  const dir = await makeTempDir();
  const local = createSqliteWorkflowRepository({ path: join(dir, "local.sqlite") });
  const target = createSqliteWorkflowRepository({ path: join(dir, "target.sqlite") });
  cleanups.push(() => local.close(), () => target.close());

  await local.upsertConnectedStorage({
    accountId: profile,
    id: "cs_m4",
    provider: "pan115",
    providerUid: "m4uid",
    payload: { cookie: "UID=m4; SEID=m4s" },
    createdAt: "2026-10-10T00:00:00.000Z",
  });
  const base = await local.readSyncProjection!(profile);
  await local.commitSyncProjection!({
    accountId: profile,
    expected: base,
    states: [],
    changes: [
      { table: "agent_memories", after: { id: "mem1", account_id: profile, scope: "global", title_key: "", name: "n1", description: "d1", kind: "note", body: "b1", provider: "cs_m4", created_at: "2026-10-10T00:00:00.000Z", updated_at: "2026-10-10T00:00:00.000Z" } },
      { table: "user_memories", after: { id: "um1", account_id: profile, key: "k1", content: "c1", updated_at: "2026-10-10T00:00:00.000Z" } },
      { table: "rejected_resources", after: { id: "rej1", account_id: profile, title_key: "movie:1", episode: "S01E01", link_key: "lk", label: "bad-release", size_bytes: null, reason: "bad", message_id: null, created_at: "2026-10-10T00:00:00.000Z" } },
      { table: "episode_sources", after: { account_id: profile, drive: "cs_m4", title_key: "tv:1", episode: "1", link_key: "lk", label: "src", size_bytes: null, run_id: "r1", recorded_at: "2026-10-10T00:00:00.000Z" } },
      { table: "dead_links", after: { key: "dl1", kind: "share", reason: "404", permanent: 1, expires_at: null, recorded_at: "2026-10-10T00:00:00.000Z" } },
      { table: "user_messages", after: { id: "msg1", account_id: profile, drive: "cs_m4", title_key: "movie:1", body: "hi", episode_tags: "[]", status: "pending", urgent: 0, run_id: null, reply: null, created_at: "2026-10-10T00:00:00.000Z", updated_at: "2026-10-10T00:00:00.000Z", processed_at: null } },
      { table: "muse_spaces", after: { id: "sp1", account_id: profile, slug: "sci-fi", title: "Sci-Fi", kind: "custom", spec_json: "{}", pinned: 0, status: "active", updated_at: "2026-10-10T00:00:00.000Z" } },
    ],
  });
  await local.upsertMuseThread!({ accountId: profile, summary: "s", compactedThroughId: "", compactedCount: 0, updatedAt: "2026-10-10T00:00:00.000Z" });
  await local.appendMuseMessage!({ id: "mm1", accountId: profile, role: "user", partsJson: "[]", channel: "web", createdAt: "2026-10-10T00:00:00.000Z" });

  const snapshot = await local.readSyncProjection!(profile);
  await importLocal({
    local: snapshot,
    repo: target,
    accountId: profile,
    device: installationNonce(),
    now: 1_700_000_000_000,
    dataDir: dir,
    directory: dir,
    modes: { cs_m4: "synced" },
    start: true,
    revision: "rev1",
  });
  const migrated = await target.readSyncProjection!(profile);
  expect(migrated.agent_memories).toHaveLength(1);
  expect(migrated.user_memories).toHaveLength(1);
  expect(migrated.rejected_resources).toHaveLength(1);
  expect(migrated.episode_sources).toHaveLength(1);
  expect(migrated.dead_links).toHaveLength(1);
  expect(migrated.user_messages).toHaveLength(1);
  expect(migrated.muse_spaces).toHaveLength(1);
  expect(await target.listMuseMessages!(profile)).toHaveLength(0);
  expect(await target.getMuseThread!(profile)).toBeNull();
});

it("M5: getCinemaSchedule and completeCinemaSchedule await managed.start() before checking attached", async () => {
  const start = vi.fn(async () => {});
  const schedule = vi.fn(async () => ({
    vaultId: "v",
    deviceId: "d",
    generation: 1,
    times: ["06:00"],
    completed: null,
  }));
  const completeSchedule = vi.fn(async () => true);
  const fakeManaged = {
    managed: true,
    attached: false,
    start: async () => {
      await start();
      fakeManaged.attached = true;
    },
    schedule,
    completeSchedule,
  };
  const fakeRepo = { [managedSession]: fakeManaged } as unknown as WorkflowRepository;
  vi.doMock("../workflow-runtime", () => ({
    getWorkflowRepository: () => fakeRepo,
    getDailySweepTimes: async () => ["06:00"],
  }));
  vi.resetModules();
  const syncIndex = await import("./index");
  const res = await syncIndex.getCinemaSchedule();
  expect(start).toHaveBeenCalledTimes(1);
  expect(res).toMatchObject({ vaultId: "v", deviceId: "d", generation: 1 });
  expect(await syncIndex.completeCinemaSchedule(res!, "2026-10-10", ["06:00"])).toBe(true);
  expect(start).toHaveBeenCalledTimes(2);
  vi.doUnmock("../workflow-runtime");
});

it("H6: wipe and delete-account reject with busy when activeWrites > 0", async () => {
  const f = await cinemaFixture();
  const dir = await makeTempDir();
  cleanups.push(() => f.close());
  const local = createSqliteWorkflowRepository({ path: join(dir, "local.sqlite") });
  const service = new ManagedCinema({
    local,
    profile,
    dataDir: dir,
    keys: protectedFiles(join(dir, "keys")),
    surface: "desktop",
    audience: "sync-test",
    publicKeys: f.publicKeys,
    transport: f.transport,
    clock: () => ({ boot: "b1", clock: "c", elapsed: f.clock.now, wall: f.clock.now, includesSleep: true }),
  });
  cleanups.push(() => local.close(), () => service.close());

  await service.action({ op: "send", email: address });
  await service.action({ op: "verify", code: fixtureCode(f) });
  f.pay();
  await service.action({ op: "start", driveModes: {} });

  const internal = service as unknown as { activeWrites: number };
  f.advance();
  await service.action({ op: "challenge", purpose: "wipe_cinema" });
  internal.activeWrites = 1;
  await expect(service.action({ op: "wipe", proof: "0".repeat(32), confirm: true })).rejects.toMatchObject({
    code: "busy",
  });
  f.advance();
  await service.action({ op: "challenge", purpose: "delete_account" });
  await expect(service.action({ op: "delete-account", proof: "0".repeat(32), confirm: true })).rejects.toMatchObject({
    code: "busy",
  });
  internal.activeWrites = 0;
});

it("M2: switchHost rejects non-empty local library (drives or progress) and clears pendingHost on non-transient failure", async () => {
  const f = await cinemaFixture();
  const dir = await makeTempDir();
  cleanups.push(() => f.close());
  const hostLocal = createSqliteWorkflowRepository({ path: join(dir, "host.sqlite") });
  const host = new ManagedCinema({
    local: hostLocal,
    profile,
    dataDir: join(dir, "host"),
    keys: protectedFiles(join(dir, "host", "keys")),
    surface: "desktop",
    audience: "sync-test",
    publicKeys: f.publicKeys,
    transport: f.transport,
    clock: () => ({ boot: "b1", clock: "c", elapsed: f.clock.now, wall: f.clock.now, includesSleep: true }),
  });
  cleanups.push(() => hostLocal.close(), () => host.close());
  await host.action({ op: "send", email: address });
  await host.action({ op: "verify", code: fixtureCode(f) });
  f.pay();
  await host.action({ op: "start", driveModes: {} });

  const candidateLocal = createSqliteWorkflowRepository({ path: join(dir, "cand.sqlite") });
  let failSwitch = false;
  const candidate = new ManagedCinema({
    local: candidateLocal,
    profile,
    dataDir: join(dir, "cand"),
    keys: protectedFiles(join(dir, "cand", "keys")),
    surface: "desktop",
    audience: "sync-test",
    publicKeys: f.publicKeys,
    transport: (url, init) =>
      failSwitch && String(url).endsWith("/v2/host/switch")
        ? Promise.resolve(new Response(JSON.stringify({ error: "assignment_changed" }), { status: 409, headers: { "X-Mediary-Sync-Error": "assignment_changed" } }))
        : f.transport(url, init),
    clock: () => ({ boot: "b2", clock: "c", elapsed: f.clock.now, wall: f.clock.now, includesSleep: true }),
  });
  cleanups.push(() => candidateLocal.close(), () => candidate.close());
  await candidateLocal.upsertConnectedStorage({
    accountId: profile,
    id: "cand_d",
    provider: "pan115",
    providerUid: "cand_uid",
    payload: { cookie: "UID=c; SEID=cs" },
    createdAt: "2026-10-10T00:00:00.000Z",
  });
  f.advance();
  await candidate.action({ op: "send", email: address });
  await candidate.action({ op: "verify", code: fixtureCode(f) });
  f.advance();
  await candidate.action({ op: "challenge", purpose: "switch_host" });
  await expect(candidate.action({ op: "switch", mode: "replace", code: fixtureCode(f), confirm: true })).rejects.toMatchObject({
    code: "preview_required",
  });

  // Remove drive, test non-transient switchHost failure clears pendingHost
  await candidateLocal.tryUnbindConnectedStorage(profile, "cand_d");
  failSwitch = true;
  await expect(candidate.action({ op: "switch", mode: "replace", code: fixtureCode(f), confirm: true })).rejects.toBeDefined();
  expect((candidate as unknown as { auth: { pendingHost?: unknown } }).auth.pendingHost).toBeUndefined();
});

