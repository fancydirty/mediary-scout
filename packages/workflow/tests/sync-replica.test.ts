import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { createInProcessSyncWorker, createMemoryReplicaBlobs, createMemoryReplicaStore } from "../src/mobile-testing/index.js";
import {
  advanceHlcLocal, authorReplicaRecord, authorDriveCredentialRotation, deriveVaultKeys, downloadSyncBlob, EnvelopeReplicaAdapter, parseSyncedDriveCredential,
  hashSyncEnvelope, MediarySyncHttpClient, ReplicaRaceError, runSyncCycle, sha256Hex, sealSyncBlob, deriveBlobId, deriveDeviceSlot,
  type SyncApplyBatch, type ReplicaRow, type SubtitlePayload,
} from "../src/sync/index.js";
import { makeDrive, nowMs } from "./fixtures/mobile-core.js";

const author = { deviceId: "phone", nowMs };
const hlc = "001800000000000-0000-remote00";
const checkpoint = { cursor: 1, hlc, incarnation: "test-vault" };
const empty = { records: [], blobs: [], workspaceConflicts: [], checkpoint } satisfies SyncApplyBatch;
const disposers: Array<() => void> = [];
afterEach(() => disposers.splice(0).forEach(close => close()));

async function wire() {
  const worker = createInProcessSyncWorker({ clock: () => nowMs, syncOptions: { requireDeviceHeader: true } });
  disposers.push(worker.close);
  const keys = await deriveVaultKeys(new Uint8Array(32));
  const transport = vi.fn(worker.transport);
  const client = new MediarySyncHttpClient("https://sync.example", keys, transport);
  return { worker, keys, transport, client };
}

function replica(deviceId = author.deviceId) {
  const store = createMemoryReplicaStore();
  const blobs = createMemoryReplicaBlobs();
  const adapter = new EnvelopeReplicaAdapter({ store, deviceId, blobs });
  return { store, blobs, adapter, deviceId };
}

async function incoming(key: string, payload: string) {
  const envelope = { hlc, logicalKey: key, deleted: false, payload, deviceId: "remote" };
  const localHash = await hashSyncEnvelope(envelope);
  return { coll: "setting" as const, localHash, pushedHash: localHash, remoteRev: 1, envelope, expectedLocalHash: null };
}

describe("portable envelope replica", () => {
  it("derives edits from the latest transactional row and does not consume a clock on no-op", async () => {
    const { store, adapter } = replica();
    const input = { ...author, store, coll: "setting" as const, logicalKey: "counter" };
    const first = authorReplicaRecord({ ...input, payload: 1 });
    const skip = authorReplicaRecord({ ...input, payload: (clock, previous) => {
      expect(previous?.envelope.payload).toBe(1);
      expect(clock).toBe(advanceHlcLocal(previous!.envelope.hlc, nowMs, author.deviceId));
      return null;
    } });
    const increment = authorReplicaRecord({ ...input, payload: (clock, previous) => ({ count: Number(previous?.envelope.payload) + 1, clock }) });
    expectTypeOf(first).toEqualTypeOf<Promise<ReplicaRow<"setting">>>();
    expectTypeOf(skip).toEqualTypeOf<Promise<ReplicaRow<"setting"> | null>>();
    const [one, unchanged, two] = await Promise.all([first, skip, increment]);
    const next = advanceHlcLocal(one.envelope.hlc, nowMs, author.deviceId);
    expect(unchanged).toEqual(one);
    expect(two?.envelope).toMatchObject({ hlc: next, payload: { count: 2, clock: next } });
    expect((await adapter.loadCheckpoint()).hlc).toBe(next);
  });

  it("guards records and checkpoint on a local race while allowing staged immutable bytes in cache", async () => {
    const { adapter, store, blobs } = replica();
    const changed = await authorReplicaRecord({ store, ...author, coll: "setting", logicalKey: "b", payload: "local" });
    const observed = await adapter.loadCheckpoint();
    const batch = { ...empty, records: [await incoming("a", "first remote"), await incoming("b", "stale second")],
      blobs: [{ sha256: "digest", bytes: Uint8Array.of(1) }],
    };
    await expect(adapter.applyRemoteBatch(batch)).rejects.toBeInstanceOf(ReplicaRaceError);
    expect(await adapter.getLocalRecord("setting", "a")).toBeNull();
    expect(await adapter.getLocalRecord("setting", "b")).toEqual(changed);
    expect(await adapter.loadCheckpoint()).toEqual(observed);
    expect(await blobs.read("digest")).toEqual(Uint8Array.of(1));
  });

  it("does not hold the replica write lock during cache IO", async () => {
    const { store, blobs } = replica();
    const write = vi.spyOn(store, "write");
    const adapter = new EnvelopeReplicaAdapter({ store, ...author, blobs: {
      read: blobs.read,
      async put(sha, bytes) {
        expect(write).not.toHaveBeenCalled();
        await blobs.put(sha, bytes);
        await authorReplicaRecord({ store, ...author, coll: "setting", logicalKey: "duringIO", payload: true });
      },
    } });
    await adapter.applyRemoteBatch({ ...empty, blobs: [{ sha256: "new", bytes: Uint8Array.of(1) }] });
    expect(await adapter.getLocalRecord("setting", "duringIO")).toMatchObject({ envelope: { payload: true } });
  });

  it("rolls back rows and checkpoint when a transactional projector fails", async () => {
    const { store } = replica();
    const adapter = new EnvelopeReplicaAdapter({ store, ...author, hooks: {
      async applyRemoteBatch(tx) {
        expect((await tx.getRecord("setting", "key"))?.envelope.payload).toBe("remote");
        expect((await tx.getCheckpoint()).cursor).toBe(1);
        throw new Error("projector failure");
      },
    } });
    await expect(adapter.applyRemoteBatch({ ...empty, records: [await incoming("key", "remote")] })).rejects.toThrow("projector failure");
    expect(await adapter.loadCheckpoint()).toMatchObject({ cursor: 0, hlc: null });
    expect(await adapter.getLocalRecord("setting", "key")).toBeNull();
  });

  it("applies a matching push receipt without rewriting the envelope or clobbering a later edit", async () => {
    const { adapter, store } = replica();
    const edit = (payload: string) => authorReplicaRecord({ store, ...author, coll: "setting", logicalKey: "key", payload });
    const first = await edit("old");
    await adapter.markPushed({ coll: "setting", logicalKey: "key", remoteRev: 1, pushedHash: first.localHash });
    expect(await adapter.listDirtyRecords()).toEqual([]);
    const next = await edit("fresh");
    await adapter.markPushed({ coll: "setting", logicalKey: "key", remoteRev: 2, pushedHash: first.localHash });
    expect(await adapter.listDirtyRecords()).toEqual([next]);
    expect(next).toMatchObject({ remoteRev: 1, pushedHash: first.localHash });
  });

  it("holds lazy subtitle metadata without IO, then downloads and checks both AAD and digest", async () => {
    const { worker, keys, client, transport } = await wire();
    const source = replica("source");
    const target = replica();
    const deferBlob = vi.fn(async () => true);
    const adapter = new EnvelopeReplicaAdapter({ store: target.store, deviceId: target.deviceId, blobs: target.blobs, hooks: { deferBlob } });
    const text = new TextEncoder().encode("1\n00:00:01,000 --> 00:00:02,000\nsubtitle\n");
    const sha256 = await sha256Hex(text);
    await source.blobs.put(sha256, text);
    const subtitle = { sha256, fileName: "show.srt", mediaType: "movie", tmdbId: 42, sizeBytes: text.length } as SubtitlePayload;
    const logicalKey = `movie:42:s0:MOVIE:${sha256}`;
    await authorReplicaRecord({ store: source.store, ...author, deviceId: source.deviceId, coll: "subtitle", logicalKey, payload: subtitle });
    await runSyncCycle({ ...source, keys, client });
    transport.mockClear();
    await runSyncCycle({ ...target, adapter, keys, client });
    expect(await target.blobs.read(sha256)).toBeNull();
    expect(deferBlob).toHaveBeenCalledExactlyOnceWith(sha256);
    expect(transport.mock.calls.some(([url]) => String(url).includes("/blobs/"))).toBe(false);
    expect((await adapter.getLocalRecord("subtitle", logicalKey))?.envelope.payload).toEqual(subtitle);
    const deviceSlot = await deriveDeviceSlot(keys.kId, target.deviceId);
    await expect(downloadSyncBlob({ keys, client, sha256, deviceSlot })).resolves.toEqual(text);
    expect(transport.mock.calls.at(-1)?.[1]?.headers).toMatchObject({ "X-Mediary-Device": deviceSlot });
    // Authenticate *different* content at the correct address: GCM still opens,
    // but the final plaintext digest must not validate.
    const id = await deriveBlobId(keys.kId, sha256);
    const encryptedWrong = await sealSyncBlob(keys, id, new Uint8Array(text.length));
    const [bucketKey] = worker.blobs.keys();
    worker.blobs.set(bucketKey!, new Uint8Array(encryptedWrong).buffer);
    await expect(downloadSyncBlob({ keys, client, sha256, deviceSlot })).rejects.toThrow(/digest mismatch/);
  });

  it("preserves unrelated workspace notes and copies conflicts idempotently", async () => {
    const { adapter, store } = replica();
    const path = "memories/watch-conflict-remote00.md";
    await authorReplicaRecord({ store, ...author, coll: "workspace", logicalKey: path,
      payload: { path, content: "unrelated", contentHash: await sha256Hex("unrelated") } });
    const conflict = { conflictCopyPath: path, losingContent: "branch body", losingHlc: hlc, losingDeviceId: "remote" };
    const collision = `memories/watch-conflict-remote00-${(await sha256Hex(conflict.losingContent)).slice(0, 12)}.md`;
    await authorReplicaRecord({ store, ...author, coll: "workspace", logicalKey: collision,
      payload: { path: collision, content: "different suffix owner", contentHash: await sha256Hex("different suffix owner") } });
    await adapter.applyRemoteBatch({ ...empty, workspaceConflicts: [conflict] });
    const dirty = await adapter.listDirtyRecords();
    expect(dirty).toHaveLength(3);
    expect(dirty.map((row: ReplicaRow) => row.envelope.payload)).toEqual(expect.arrayContaining([
      expect.objectContaining({ path, content: "unrelated" }), expect.objectContaining({ content: "branch body" }),
    ]));
    await adapter.applyRemoteBatch({ ...empty, workspaceConflicts: [conflict] });
    expect(await adapter.listDirtyRecords()).toEqual(dirty);
  });

  it("uses a content-specific copy when the original path was deleted, but honors deletion of that copy on replay", async () => {
    const { adapter, store } = replica();
    const path = "memories/watch-conflict-remote00.md";
    const conflict = { conflictCopyPath: path, losingContent: "first branch", losingHlc: hlc, losingDeviceId: "remote" };
    await adapter.applyRemoteBatch({ ...empty, workspaceConflicts: [conflict] });
    const remove = (logicalKey: string) => authorReplicaRecord({ store, ...author, coll: "workspace", logicalKey, deleted: true });
    const firstTombstone = await remove(path);
    conflict.losingContent = "different branch";
    const digest = await sha256Hex(conflict.losingContent);
    const secondPath = `memories/watch-conflict-remote00-${digest.slice(0, 12)}.md`;
    await adapter.applyRemoteBatch({ ...empty, workspaceConflicts: [conflict] });
    expect(await adapter.getLocalRecord("workspace", path)).toEqual(firstTombstone);
    expect(await adapter.getLocalRecord("workspace", secondPath)).toMatchObject({ envelope: { deleted: false, payload: { content: conflict.losingContent } } });
    const secondTombstone = await remove(secondPath);
    await adapter.applyRemoteBatch({ ...empty, workspaceConflicts: [conflict] });
    expect(await adapter.getLocalRecord("workspace", secondPath)).toEqual(secondTombstone);
    expect(await adapter.listDirtyRecords()).toHaveLength(2);
  });

  it.each([1, 2])("reclaims a real mailbox subtitle blob only after the last of %s references is removed", async count => {
    const { worker, keys, client } = await wire();
    const local = replica();
    const bytes = Uint8Array.of(1, 2, 3);
    const sha256 = await sha256Hex(bytes);
    await local.blobs.put(sha256, bytes);
    const refs = Array.from({ length: count }, (_, i) => ({ store: local.store, ...author, coll: "subtitle" as const,
      logicalKey: `movie:${i}:s0:MOVIE:${sha256}`,
      payload: { mediaType: "movie", tmdbId: i, sha256, fileName: "test.srt" } as SubtitlePayload,
    }));
    for (const ref of refs) await authorReplicaRecord(ref);
    const sync = () => runSyncCycle({ ...local, keys, client });
    await sync();
    expect(worker.blobs.size).toBe(1);
    for (const [i, { payload: _payload, ...ref }] of refs.entries()) {
      const tombstone = await authorReplicaRecord({ ...ref, deleted: true });
      const last = i === refs.length - 1;
      expect(tombstone.reclaimBlobSha256).toBe(last ? sha256 : undefined);
      await sync();
      expect(worker.blobs.size).toBe(last ? 0 : 1);
    }
  });

  it("only rotates durable tokens and preserves both epochs and other credential fields", async () => {
    const { adapter, store } = replica();
    const payload = makeDrive("tianyi", { accessToken: "old", refreshToken: "old refresh", sson: "keep sso", sessionKey: "private", sessionSecret: "private" }, 3);
    const driveKey = "tianyi:example-uid";
    await authorReplicaRecord({ store, ...author, coll: "drive", logicalKey: driveKey, payload });
    const expectedCredential = parseSyncedDriveCredential(payload)!;
    const rotate = (expectedEpoch: number) => authorDriveCredentialRotation({ store, ...author, driveKey, expectedEpoch, expectedCredential, rotated: { accessToken: "new" } });
    await expect(rotate(3)).resolves.toEqual({ status: "rotated", epoch: 4 });
    await expect(rotate(3)).resolves.toEqual({ status: "superseded", epoch: 4 });
    const stored = (await adapter.getLocalRecord("drive", driveKey))!.envelope.payload!;
    expect(parseSyncedDriveCredential(stored)).toEqual({ provider: "tianyi", credentialEpoch: 4, accessToken: "new", refreshToken: "old refresh" });
    expect(JSON.parse(stored.credential!)).toEqual({ accessToken: "new", refreshToken: "old refresh", sson: "keep sso", meta: { note: "keep", credentialEpoch: 4 } });
  });
});
