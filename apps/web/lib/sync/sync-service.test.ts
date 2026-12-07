import Database from "better-sqlite3";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ACCOUNT_ID, SqliteWorkflowRepository } from "@media-track/workflow";
import { deriveVaultKeys, generateMasterSyncKey, formatSyncPairingUri, parseSyncPairingUri, MediarySyncHttpClient,
  runSyncCycle, tryAcquireOrRenewLease, releaseLease } from "@media-track/workflow/sync";
import { workerFixture } from "./test-worker";

const accountId = DEFAULT_ACCOUNT_ID;
const serverUrl = "http://sync.example:8484";
const time = "2026-03-11T12:00:00.000Z";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

async function setup() {
  vi.resetModules();
  const folder = await mkdtemp(join(tmpdir(), "mediary-sync-service-"));
  cleanups.push(() => rm(folder, { recursive: true, force: true }));
  vi.stubEnv("MEDIA_TRACK_SQLITE_PATH", join(folder, "local.db"));
  vi.stubEnv("MEDIA_TRACK_DEMO_MODE", "0");
  vi.stubEnv("MEDIA_TRACK_STORAGE_ADAPTER", "115");
  vi.stubEnv("MEDIARY_SYNC_URL", "https://sync.mediaryscout.app");
  const worker = workerFixture();
  cleanups.push(worker.close);
  let online = true;
  let drive: (url: URL, init?: RequestInit) => Promise<Response> = async url => { throw new Error(`Unexpected drive call: ${url.host}`); };
  let observations = 0;
  const fetchStub = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    if (url.hostname !== "sync.example") return drive(url, init);
    if (!online) throw new TypeError("offline");
    if (url.pathname.endsWith("/status")) observations++;
    return worker.transport(url, init);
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
    const client = new MediarySyncHttpClient(serverUrl, keys);
    return runSyncCycle({ keys, client, deviceId: "peer", adapter: new RepositorySyncAdapter(peer, accountId, "peer", { rootDir: join(folder, "peer") }) });
  }
  return { service, runtime, repo, peer, peerSync, fetchStub, observations: () => observations,
    offline: () => { online = false; }, online: () => { online = true; }, driveFetch: (handler: typeof drive) => { drive = handler; } };
}

describe("Mediary Sync runtime", () => {
  it("pairs a custom endpoint on a fresh 0-drive follower and pulls before the queue's drive gate", async () => {
    const { service, runtime, repo, peer, peerSync, fetchStub } = await setup();
    const master = generateMasterSyncKey();
    await peer.upsertConnectedStorage({ accountId, id: "cs_peer", provider: "pan123", providerUid: "abc", label: "my drive",
      payload: { token: "fake-token" }, createdAt: time });
    await peerSync(master);
    expect(await repo.hasAnyConnectedStorage()).toBe(false);
    expect(await service.pairMediarySync({ accountId, keyOrUri: formatSyncPairingUri(master, serverUrl) })).toMatchObject({ ok: true, status: { role: "follower", serverUrl } });
    expect(await runtime.runScheduledType3()).toEqual({ skipped: "not_primary", outcomes: [] });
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

  it("serializes cycles, denies a second Primary, distinguishes offline denial, and releases on demotion", async () => {
    const { service, offline, online, observations } = await setup();
    const activation = await service.enableMediarySync({ accountId, serverUrl });
    if (!activation.ok) throw new Error(activation.message);
    expect(activation.reveal.qrDataUrl).toMatch(/^data:image\/png;base64,/);
    const parsed = parseSyncPairingUri(activation.reveal.pairingUri);
    expect(parsed.serverUrl).toBe(serverUrl);
    const keys = await deriveVaultKeys(parsed.masterBytes);
    const primary = { client: new MediarySyncHttpClient(serverUrl, keys), keys, deviceId: "remote-primary", purpose: "patrol" };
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
    expect(observations() - before).toBeGreaterThanOrEqual(2);
    expect((await service.getSyncStatusSnapshot(accountId)).patrolLease).toMatchObject({ holderIsSelf: true, active: true });
    offline();
    expect(await service.canCurrentDeviceRunScheduledPatrol()).toEqual({ allowed: true });
    online();
    expect(await service.updateMediarySyncRole({ accountId, role: "follower" })).toMatchObject({ ok: true });
    expect(await tryAcquireOrRenewLease({ ...primary, ttlMs: 120_000 })).not.toBeNull();
    offline();
    expect(await service.canCurrentDeviceRunScheduledPatrol()).toEqual({ allowed: false, reason: "not_primary" });
    online();
    const rotated = await service.rotateMediarySyncKey({ accountId, wipePreviousRemoteVault: true });
    if (!rotated.ok) throw new Error(rotated.message);
    expect(rotated.reveal.vaultId).not.toBe(activation.reveal.vaultId);
    expect(parseSyncPairingUri(rotated.reveal.pairingUri).serverUrl).toBe(serverUrl);
    expect(await service.revealMediarySyncPairing(accountId)).toMatchObject({ reveal: { formattedKey: rotated.reveal.formattedKey } });
    expect(await service.unlinkMediarySync({ accountId })).toMatchObject({ ok: true, status: { enabled: false, maskedKey: null } });
  });

  it("persists GuangYa's rotated refresh token and pulls a newer epoch instead of freezing after auth failure", async () => {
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
    const activated = await service.enableMediarySync({ accountId, serverUrl });
    if (!activated.ok) throw new Error(activated.message);
    expect(await service.runMediarySyncNow(accountId)).toMatchObject({ ok: true });
    const { masterBytes } = parseSyncPairingUri(activated.reveal.pairingUri);
    await peerSync(masterBytes);
    const old = (await peer.findConnectedStorageByUid("guangya", "uid"))!;
    await peer.upsertConnectedStorage({ ...old, payload: { accessToken: "peer-access", refreshToken: "peer-refresh", deviceId: "pinned", meta: { credentialEpoch: 3 } } });
    await peerSync(masterBytes);
    driveFetch(async () => Response.json({ error: "invalid_grant" }, { status: 401 }));
    expect(await runtime.testConnection(accountId, "cs_guangya")).toMatchObject({ ok: true, status: "active" });
    expect(await repo.findConnectedStorageByUid("guangya", "uid")).toMatchObject({ status: "active", frozenAt: null,
      payload: { refreshToken: "peer-refresh", meta: { credentialEpoch: 3 } } });
  });
});
