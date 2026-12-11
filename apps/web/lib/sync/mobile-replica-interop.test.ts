import Database from "better-sqlite3";
import { afterEach, expect, it } from "vitest";
import { DEFAULT_ACCOUNT_ID, SqliteWorkflowRepository } from "@media-track/workflow";
import { createDirectPlayBroker, type DirectPlayHttp, type DriveHealth, type VolatileOverlay } from "@media-track/workflow/direct-play";
import {
  authorPlaybackProgress, deriveVaultKeys, EnvelopeReplicaAdapter, MediarySyncHttpClient, parseSyncedDriveCredential,
  PLAYBACK_TICKS_PER_SECOND, runSyncCycle,
} from "@media-track/workflow/sync";
import { createMemoryReplicaStore, createInProcessSyncWorker } from "../../../../packages/workflow/src/mobile-testing/index.js";
import { RepositorySyncAdapter } from "./repository-adapter";

const accountId = DEFAULT_ACCOUNT_ID;
const nowMs = 1_800_000_000_000;
const now = new Date(nowMs).toISOString();
const clean: Array<() => void> = [];
afterEach(() => { for (const dispose of clean.splice(0).reverse()) dispose(); });

it("converges Web and mobile through the real mailbox, unfreezes a rotated shared drive, and excludes a local_override credential", async () => {
  const db = new Database(":memory:");
  clean.push(() => { db.close(); });
  const repo = new SqliteWorkflowRepository(db);
  const worker = createInProcessSyncWorker({ clock: () => nowMs, syncOptions: { requireDeviceHeader: true } });
  clean.push(worker.close);
  const keys = await deriveVaultKeys(new Uint8Array(32));
  const client = new MediarySyncHttpClient("https://sync.example", keys, worker.transport);
  const webId = "web-primary";
  const mobileId = "phone";
  const driveKey = "guangya:shared-drive";
  const localKey = "123:private-drive";
  const meta = { credentialEpoch: 6, note: "keep" };
  await repo.upsertConnectedStorage({ accountId, id: "shared-id", provider: "guangya", providerUid: "shared-drive", rootCid: "42", createdAt: now,
    payload: { accessToken: "expired", refreshToken: "old-rt", deviceId: "device-keep", meta },
  });
  await repo.setConnectedStorageStatus("shared-id", "frozen", "local freeze", now);
  await repo.upsertConnectedStorage({ accountId, id: "local-id", provider: "pan123", providerUid: "private-drive", createdAt: now,
    payload: { token: "secret-only-on-web", meta: { credentialEpoch: 82 } },
  });
  await repo.setAccountSetting(accountId, "sync:v1:drive_modes", JSON.stringify({ [localKey]: "local_override" }));

  const store = createMemoryReplicaStore();
  const mobile = new EnvelopeReplicaAdapter({ store, deviceId: mobileId });
  const syncWeb = () => runSyncCycle({ client, keys, deviceId: webId, adapter: new RepositorySyncAdapter(repo, accountId, webId) });
  const syncMobile = () => runSyncCycle({ client, keys, deviceId: mobileId, adapter: mobile });
  await syncWeb();
  await syncMobile();
  const privateDrive = (await mobile.getLocalRecord("drive", localKey))!.envelope.payload!;
  expect(privateDrive.credentialEpoch).toBe(0);
  expect(privateDrive.credential).toBeUndefined();
  expect(parseSyncedDriveCredential(privateDrive)).toBeNull();
  expect((await mobile.getLocalRecord("drive", driveKey))?.envelope.payload?.frozen).toBe(true);
  expect((await repo.listConnectedStorages(accountId)).find(row => row.id === "shared-id")?.status).toBe("frozen");

  const health = new Map<string, DriveHealth>();
  const overlays = new Map<string, VolatileOverlay | null>();
  let pushes = 0;
  let pushed: ReturnType<typeof syncMobile> | undefined;
  const http: DirectPlayHttp = async request => {
    if (request.url.endsWith("/v1/auth/token")) {
      expect(JSON.parse(request.body!)).toMatchObject({ refresh_token: "old-rt" });
      return reply({ access_token: "new-at", refresh_token: "new-rt" });
    }
    if (request.headers.Authorization === "Bearer expired") return reply({ code: 110 });
    expect(request.headers.Authorization).toBe("Bearer new-at");
    expect((await mobile.getLocalRecord("drive", driveKey))?.envelope.payload?.credentialEpoch).toBe(7);
    return reply({ code: 0, data: { signedURL: "https://cdn.guangyapan.com/file" } });
  };
  const broker = createDirectPlayBroker({ store, deviceId: mobileId, http, nowMs: () => nowMs, pullNow: syncMobile,
    pushNow: reason => { expect(reason).toBe("credential_rotation"); pushes++; return (pushed = syncMobile()); },
    local: {
      async getHealth(key) { return health.get(key) ?? null; },
      async setHealth(key, state) { health.set(key, state); },
      async getOverlay(key) { return overlays.get(key) ?? null; },
      async setOverlay(key, overlay) { overlays.set(key, overlay); },
    },
  });
  await expect(broker.resolve({ driveKey, fileId: "123456789012345678", playerUserAgent: "mpv" })).resolves.toMatchObject({ headers: {} });
  expect(pushes).toBe(1);
  await pushed;
  await syncWeb();
  await syncMobile();
  const storages = await repo.listConnectedStorages(accountId);
  expect(storages.find(row => row.id === "shared-id")).toMatchObject({ status: "active", frozenReason: null,
    payload: { accessToken: "new-at", refreshToken: "new-rt", deviceId: "device-keep", meta: { ...meta, credentialEpoch: 7 } },
  });
  expect(storages.find(row => row.id === "local-id")?.payload).toMatchObject({ token: "secret-only-on-web", meta: { credentialEpoch: 82 } });
  const synced = await mobile.getLocalRecord("drive", driveKey);
  expect(synced?.envelope.payload?.frozen).toBeUndefined();
  expect(synced?.localHash).toBe(synced?.pushedHash);
  expect((await repo.getSyncStateRecord!({ accountId, coll: "drive", logicalKey: driveKey }))?.localHash).toBe(synced?.localHash);
  expect((await repo.getSyncStateRecord!({ accountId, coll: "drive", logicalKey: localKey }))?.envelopeJson).not.toContain("secret-only-on-web");
});

it.each([
  { mediaType: "movie", tmdbId: 37, seasonNumber: 0, episodeNumber: 42, logicalKey: "movie:37:s1:e1" },
  { mediaType: "tv", tmdbId: 37, seasonNumber: 2, episodeNumber: 4, logicalKey: "tv:37:s2:e4" },
  { mediaType: "anime", tmdbId: 37, seasonNumber: 0, episodeNumber: 4, logicalKey: "tv:37:s0:e4" },
] as const)("syncs $mediaType progress both ways through completion, rewatch and rewind", async ({ logicalKey, ...item }) => {
  const db = new Database(":memory:");
  clean.push(() => { db.close(); });
  const repo = new SqliteWorkflowRepository(db);
  const worker = createInProcessSyncWorker({ clock: () => nowMs, syncOptions: { requireDeviceHeader: true } });
  clean.push(worker.close);
  const keys = await deriveVaultKeys(new Uint8Array(32));
  const client = new MediarySyncHttpClient("https://sync.example", keys, worker.transport);
  const store = createMemoryReplicaStore();
  const phone = new EnvelopeReplicaAdapter({ store, deviceId: "phone" });
  const syncWeb = () => runSyncCycle({ client, keys, deviceId: "web", adapter: new RepositorySyncAdapter(repo, accountId, "web") });
  const syncPhone = () => runSyncCycle({ client, keys, deviceId: "phone", adapter: phone });
  const wire = () => phone.getLocalRecord("progress", logicalKey);
  const webItem = { accountId, ...item, ...(item.mediaType === "movie" ? { seasonNumber: 1, episodeNumber: 1 } : {}) };
  const durationSeconds = 1800;
  const ticks = (seconds: number) => seconds * PLAYBACK_TICKS_PER_SECOND;
  const author = (positionSeconds: number) => authorPlaybackProgress({ store, deviceId: "phone", ...item,
    nowMs, positionSeconds, durationSeconds, intent: "checkpoint" });

  await author(600);
  expect((await syncPhone()).pushed).toBe(1);
  expect((await syncWeb()).pushed).toBe(0);
  expect(await repo.getPlaybackProgress(webItem)).toMatchObject({ positionTicks: ticks(600), played: false });

  await repo.upsertPlaybackProgress({ ...webItem, lastPlayedAt: now, positionTicks: 0, durationTicks: ticks(durationSeconds), played: true, playCount: 1 });
  expect((await syncWeb()).pushed).toBe(1);
  expect((await syncPhone()).pushed).toBe(0);
  const completed = (await wire())!.envelope;
  expect(completed.payload).toMatchObject({ positionTicks: "0", played: true, playCount: 1, resetAt: completed.hlc, mediaType: item.mediaType });

  await author(120);
  expect((await syncPhone()).pushed).toBe(1);
  expect((await syncWeb()).pushed).toBe(0);
  const rewatch = (await wire())!.envelope;
  expect(await repo.getPlaybackProgress(webItem)).toMatchObject({ positionTicks: ticks(120), played: false, playCount: 1, resetAt: rewatch.hlc });
  expect(rewatch.hlc > completed.hlc).toBe(true);

  await repo.upsertPlaybackProgress({ ...webItem, lastPlayedAt: now, positionTicks: ticks(45), durationTicks: ticks(durationSeconds), played: false, playCount: 1 });
  expect((await syncWeb()).pushed).toBe(1);
  expect((await syncPhone()).pushed).toBe(0);
  const result = (await wire())!;
  expect(result.envelope.payload).toMatchObject({ positionTicks: String(ticks(45)), played: false, playCount: 1, resetAt: result.envelope.hlc });
  expect(result.envelope.hlc > rewatch.hlc).toBe(true);
  expect(result.envelope.mergeState).toBeUndefined();
  expect(result.remoteRev).toBe(4);
  expect((await repo.getSyncStateRecord({ accountId, coll: "progress", logicalKey }))?.localHash).toBe(result.localHash);
  expect((await syncWeb()).pushed).toBe(0);
});

function reply(body: unknown) {
  return { status: 200, headers: new Headers({ "Content-Type": "application/json" }), text: JSON.stringify(body) };
}
