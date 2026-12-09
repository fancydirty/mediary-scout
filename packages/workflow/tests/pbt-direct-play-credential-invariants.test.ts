import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { createDirectPlayBroker, resolveDirectLink, type DirectPlayHttp, type DirectPlayHttpRequest } from "../src/direct-play/index.js";
import { createInProcessSyncWorker, createMemoryReplicaStore } from "../src/mobile-testing/index.js";
import {
  authorDriveCredentialRotation, authorReplicaRecord, deriveVaultKeys, EnvelopeReplicaAdapter, MediarySyncHttpClient, parseSyncedDriveCredential, runSyncCycle,
  type ReplicaStore,
} from "../src/sync/index.js";
import { access, guangyaLink, jsonReply, LocalDriveState, makeDrive, nowMs } from "./fixtures/mobile-core.js";

const seed = 115_123;
const epoch = fc.integer({ min: 1, max: 10_000 });
const base = { fileId: "123456789012345678", playerUserAgent: "player", networkTag: "wifi" };
const driveKey = "guangya:example-uid";
const deviceId = "phone";
const token = fc.stringMatching(/^[a-zA-Z0-9_-]{2,12}$/);
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
const guangyaRecord = (store: ReplicaStore, credentialEpoch: number, accessToken = "expired", refreshToken = "single-use") =>
  authorReplicaRecord({ store, coll: "drive", logicalKey: driveKey, deviceId, nowMs,
    payload: makeDrive("guangya", { accessToken, refreshToken, deviceId: "device" }, credentialEpoch),
  });

it("I1: Guangya waits for the durable CAS before placing a rotated token in a new request", async () => {
  await fc.assert(fc.asyncProperty(epoch, token, async (credentialEpoch, prefix) => {
    const store = createMemoryReplicaStore();
    await guangyaRecord(store, credentialEpoch);
    const newToken = `fresh-${prefix}`;
    const firstRefreshAttempt = deferred();
    const mayPersist = deferred();
    const http = vi.fn(async (req: DirectPlayHttpRequest) => {
      if (req.url.includes("/v1/auth/token")) return jsonReply({ access_token: newToken, refresh_token: `rotate-${prefix}` });
      if (access(req) === "expired") return jsonReply({ code: 110 });
      expect(access(req)).toBe(newToken);
      const row = await store.read(tx => tx.getRecord("drive", driveKey));
      expect(row?.envelope.payload?.credentialEpoch).toBe(credentialEpoch + 1);
      expect(row?.envelope.payload?.credential).toContain(newToken);
      return guangyaLink();
    });
    const credential = { provider: "guangya", credentialEpoch, accessToken: "expired", refreshToken: "single-use", deviceId: "device" } as const;
    const playback = resolveDirectLink({ ...base, http, credential,
      onDurableRotation: async (rotated, expectedEpoch) => {
        firstRefreshAttempt.resolve();
        await mayPersist.promise;
        const result = await authorDriveCredentialRotation({ store, driveKey, deviceId, expectedEpoch, expectedCredential: credential, nowMs, rotated });
        if (result.status !== "rotated") throw new Error("unexpected race");
        return result.epoch;
      },
    });
    const settled = playback.then(value => ({ value }), (error: unknown) => ({ error }));
    try {
      await Promise.race([firstRefreshAttempt.promise, settled.then(() => { throw new Error("Playback finished without waiting for a durable rotation"); })]);
      // Make the invariant falsifiable against a fire-and-forget persist hook.
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(http.mock.calls.map(([req]) => access(req)).filter(Boolean)).toEqual(["expired"]);
    } finally { mayPersist.resolve(); }
    expect(await settled).toMatchObject({ value: { headers: {} } });
  }), { seed, numRuns: 100 });
});

it("I2: Quark/UC stream cookies never enter a durable envelope or its hash", async () => {
  await fc.assert(fc.asyncProperty(epoch, token, fc.constantFrom("quark" as const, "uc" as const), async (credentialEpoch, overlayToken, provider) => {
    const store = createMemoryReplicaStore();
    const local = new LocalDriveState();
    const key = `${provider}:example-uid`;
    const authored = await authorReplicaRecord({ store, coll: "drive", logicalKey: key, deviceId, nowMs,
      payload: makeDrive(provider, { cookie: `__uid=durable; __puus=old-${overlayToken}` }, credentialEpoch),
    });
    const pushNow = vi.fn();
    const broker = createDirectPlayBroker({ local, store, deviceId, pushNow, pullNow: vi.fn(),
      http: async () => jsonReply({ code: 0, data: [{ download_url: provider === "quark" ? "https://cd.example.quark.cn/play" : "https://cd.pds.uc.cn/play" }] }, 200,
        { "Set-Cookie": `__puus=stream-${overlayToken}` }),
    });
    const link = await broker.resolve({ ...base, driveKey: key });
    expect(link.headers.Cookie).toContain(`__puus=stream-${overlayToken}`);
    expect(await local.getOverlay(key)).toMatchObject({ durableEpoch: credentialEpoch, credentialHash: expect.any(String), cookieJar: { __puus: `stream-${overlayToken}` } });
    const row = await store.read(tx => tx.getRecord("drive", key));
    expect(row).toEqual(authored);
    expect(JSON.stringify(row)).not.toContain("__puus");
    expect(pushNow).not.toHaveBeenCalled();
  }), { seed, numRuns: 100 });
});

it("I3: concurrent refreshes advance the replica epoch exactly once, regardless of wall clock regressions", async () => {
  await fc.assert(fc.asyncProperty(epoch, fc.array(token, { minLength: 2, maxLength: 8 }), async (credentialEpoch, attempts) => {
    const store = createMemoryReplicaStore();
    const first = await guangyaRecord(store, credentialEpoch);
    const expectedCredential = parseSyncedDriveCredential(first.envelope.payload!)!;
    const results = await Promise.all(attempts.map((id, i) => authorDriveCredentialRotation({
      store, deviceId, driveKey, expectedEpoch: credentialEpoch, expectedCredential, rotated: { accessToken: `token-${id}` }, nowMs: nowMs - i - 1,
    })));
    expect(results.map(result => result.status)).toEqual(["rotated", ...attempts.slice(1).map(() => "superseded")]);
    expect(results.every(result => result.epoch === credentialEpoch + 1)).toBe(true);
    const row = (await store.read(tx => tx.getRecord("drive", driveKey)))!;
    expect(row.envelope.hlc > first.envelope.hlc).toBe(true);
    expect(row.envelope.payload?.credentialEpoch).toBe(credentialEpoch + 1);
    expect(JSON.parse(row.envelope.payload?.credential ?? "{}")).toMatchObject({ accessToken: `token-${attempts[0]}`, meta: { credentialEpoch: credentialEpoch + 1 } });
  }), { seed, numRuns: 100 });
});

it("cannot rotate a credential without the initiating snapshot even when called from JS", async () => {
  const store = createMemoryReplicaStore();
  const row = await guangyaRecord(store, 1);
  const invalid = { store, deviceId, driveKey, expectedEpoch: 1, rotated: { accessToken: "new" } };
  // Simulate a JS caller that bypasses the type requirement.
  await expect(Promise.resolve().then(() => authorDriveCredentialRotation(invalid as Parameters<typeof authorDriveCredentialRotation>[0])))
    .rejects.toThrow(TypeError);
  expect(await store.read(tx => tx.getRecord("drive", driveKey))).toEqual(row);
});

it("never rotates a same-epoch CRDT winner using its predecessor's refresh result", async () => {
  await fc.assert(fc.asyncProperty(epoch, token, async (credentialEpoch, suffix) => {
    const store = createMemoryReplicaStore();
    const source = await guangyaRecord(store, credentialEpoch);
    const expectedCredential = parseSyncedDriveCredential(source.envelope.payload!)!;
    const winner = await guangyaRecord(store, credentialEpoch, `winner-${suffix}`);
    await expect(authorDriveCredentialRotation({ store, deviceId, driveKey, expectedEpoch: credentialEpoch, expectedCredential,
      rotated: { accessToken: `losing-refresh-${suffix}` },
    })).resolves.toEqual({ status: "superseded", epoch: credentialEpoch });
    expect(await store.read(tx => tx.getRecord("drive", driveKey))).toEqual(winner);
  }), { seed, numRuns: 100 });
});

it("I4: invalid_grant and peer disappearance go only to local health; newer peer epoch heals it", async () => {
  await fc.assert(fc.asyncProperty(epoch, token, async (credentialEpoch, newToken) => {
    const store = createMemoryReplicaStore();
    const local = new LocalDriveState();
    const first = await guangyaRecord(store, credentialEpoch);
    let pulls = 0;
    const http = vi.fn(async (req: DirectPlayHttpRequest) => req.url.includes("/v1/auth/token") ? jsonReply({ error: "invalid_grant" }, 400)
      : access(req) === "expired" ? jsonReply({ code: 110 }) : guangyaLink());
    const broker = createDirectPlayBroker({ http, store, local, deviceId, pushNow: vi.fn(), peerBackoffMs: [0, 0],
      pullNow: async () => { pulls++; },
    });
    const play = () => broker.resolve({ ...base, driveKey });
    await expect(play()).rejects.toMatchObject({ code: "auth" });
    expect(await local.getHealth(driveKey)).toMatchObject({ state: "reauth_required", epoch: credentialEpoch, credentialHash: expect.any(String) });
    expect(await store.read(tx => tx.getRecord("drive", driveKey))).toEqual(first);
    expect(pulls).toBe(3); // beforeRefresh + two peer waits
    expect(http).toHaveBeenCalledTimes(2);
    await expect(play()).rejects.toMatchObject({ code: "auth" });
    expect(pulls).toBe(4); // one bounded pull on the fast path, no upstream auth call
    expect(http).toHaveBeenCalledTimes(2);
    await guangyaRecord(store, credentialEpoch + 1, `peer-${newToken}`);
    await broker.onReplicaDriveChanged(driveKey, credentialEpoch + 1);
    expect(await local.getHealth(driveKey)).toEqual({ state: "ready", epoch: credentialEpoch + 1 });
    await expect(play()).resolves.toMatchObject({ headers: {} });
  }), { seed, numRuns: 100 });
});

it("I5: a real mailbox converges across replicas after local rotations racing a peer replay", async () => {
  const keys = await deriveVaultKeys(new Uint8Array(32));
  await fc.assert(fc.asyncProperty(epoch, token, fc.boolean(), async (credentialEpoch, newToken, pullPeerFirst) => {
    const worker = createInProcessSyncWorker({ clock: () => nowMs, syncOptions: { requireDeviceHeader: true } });
    try {
      const client = new MediarySyncHttpClient("https://sync.example", keys, worker.transport);
      const mobile = createMemoryReplicaStore();
      const peer = createMemoryReplicaStore();
      const m = new EnvelopeReplicaAdapter({ store: mobile, deviceId });
      const p = new EnvelopeReplicaAdapter({ store: peer, deviceId: "peer" });
      const syncMobile = () => runSyncCycle({ client, keys, adapter: m, deviceId });
      const syncPeer = () => runSyncCycle({ client, keys, adapter: p, deviceId: "peer" });
      await guangyaRecord(peer, credentialEpoch);
      await syncPeer();
      await syncMobile();
      const http: DirectPlayHttp = async req => req.url.includes("/v1/auth/token") ? jsonReply({ access_token: `mobile-${newToken}`, refresh_token: "new-rt" })
        : access(req) === "expired" ? jsonReply({ code: 110 }) : guangyaLink();
      let push: ReturnType<typeof syncMobile> | undefined;
      const pushNow = vi.fn(() => (push = syncMobile()));
      const broker = createDirectPlayBroker({ store: mobile, deviceId, local: new LocalDriveState(), http, pullNow: syncMobile, pushNow });
      if (pullPeerFirst) await syncPeer();
      await broker.resolve({ ...base, driveKey });
      expect(pushNow).toHaveBeenCalledExactlyOnceWith("credential_rotation");
      await push;
      await syncPeer();
      await syncMobile();
      const left = await m.getLocalRecord("drive", driveKey);
      const right = await p.getLocalRecord("drive", driveKey);
      expect(left?.localHash).toBe(right?.localHash);
      expect(left?.pushedHash).toBe(left?.localHash);
      expect(left?.envelope.payload?.credentialEpoch).toBe(credentialEpoch + 1);
      expect(left?.envelope.payload?.credential).toContain(`mobile-${newToken}`);
      expect(right?.pushedHash).toBe(right?.localHash);
    } finally { worker.close(); }
  }), { seed, numRuns: 50 });
}, 30_000);
