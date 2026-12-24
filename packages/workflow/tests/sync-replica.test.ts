import { workerCinema } from "./fixtures/v2-wire.js";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { createMemoryReplicaBlobs, createMemoryReplicaStore } from "../src/mobile-testing/index.js";
import {
  advanceHlcLocal, authorReplicaRecord, authorDriveCredentialRotation, downloadSyncBlob, EnvelopeReplicaAdapter, parseSyncedDriveCredential,
  cinemaRecord, hashSyncEnvelope, receiveHlcRemote, ReplicaRaceError, runSyncCycle, sha256Hex, sealSyncBlob, deriveBlobId,
  type SyncApplyBatch, type ReplicaRow, type ReplicaStore, type SubtitlePayload,
} from "../src/sync/index.js";
import { makeDrive, nowMs } from "./fixtures/mobile-core.js";

const author = { deviceId: "phone", nowMs };
const hlc = "001800000000000-0000-remote00";
const checkpoint = { cursor: 1, hlc, incarnation: "test-vault" };
const empty = { records: [], blobs: [], workspaceConflicts: [], checkpoint } satisfies SyncApplyBatch;
const disposers: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of disposers.splice(0)) await close(); });

async function wire() {
  const worker = await workerCinema();
  disposers.push(worker.close);
  const { client, keys, transport } = worker;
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
  it("commits records, HLC and progress in wire order after bounded concurrent crypto and one lookup per page", async () => {
    const { client, keys } = await wire();
    const deviceId = client.managedDevice;
    const rows = await Promise.all(Array.from({ length: 67 }, (_, i) => cinemaRecord(keys, "title", {
      logicalKey: "movie:" + i, payload: { title: "Film " + i }, deleted: false, deviceId,
      hlc: advanceHlcLocal(null, 1_800_000_000_000 + (i * 17) % 71, deviceId),
    })));
    await client.pushBatch(rows);
    const { adapter } = replica(deviceId);
    const lookup = vi.spyOn(adapter, "getLocalRecordsBatch");
    const apply = vi.spyOn(adapter, "applyRemoteBatch");
    const progress = vi.fn();
    const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
    let active = 0, peak = 0;
    const observed = vi.spyOn(crypto.subtle, "decrypt").mockImplementation(async (...args) => {
      peak = Math.max(++active, peak);
      try { return await decrypt(...args); } finally { active--; }
    });
    try {
      const result = await runSyncCycle({ client, keys, deviceId, adapter, pageSize: 33, onProgress: progress });
      expect(result).toMatchObject({ pulled: 67, pushed: 0, cursor: 67 });
      expect(peak).toBeGreaterThan(1);
      expect(peak).toBeLessThanOrEqual(32);
      expect(lookup.mock.calls.map(([keys]) => keys.length)).toEqual([33, 33, 1]);
      expect(progress.mock.calls.map(([p]) => p)).toEqual([33, 66, 67].map(cursor => ({ cursor, pulled: cursor, hasMore: cursor !== 67 })));
      expect(apply.mock.calls.flatMap(([b]) => b.records.map(r => r.envelope.logicalKey)))
        .toEqual(rows.map((_, i) => "movie:" + i));
      let clock: string | null = null;
      for (let i = 0; i < rows.length; i++) {
        if (!(i % 33)) clock = advanceHlcLocal(clock, result.presence!.serverTime, deviceId);
        clock = receiveHlcRemote(clock, rows[i]!.hlc, result.presence!.serverTime, deviceId);
      }
      expect(result.hlc).toBe(clock);
      expect((await adapter.loadCheckpoint()).hlc).toBe(clock);
    } finally { observed.mockRestore(); }
  });

  it("validates the whole sequence before decrypting and reports only committed pages on failure", async () => {
    const { client, keys } = await wire();
    const deviceId = client.managedDevice;
    const rows = await Promise.all([1, 2, 3].map(i => cinemaRecord(keys, "setting",
      { logicalKey: "s" + i, payload: i, deleted: false, deviceId, hlc: advanceHlcLocal(null, i, deviceId) })));
    await client.pushBatch(rows);
    const { adapter } = replica(deviceId);
    const initial = await client.changes();
    const onProgress = vi.fn();
    const invalid = { ...client, changes: async () => ({ ...initial,
      changes: [{ ...initial.changes[0]!, ct: "invalid" }, { ...initial.changes[1]!, seq: 1 }] }) };
    await expect(runSyncCycle({ client: invalid, keys, deviceId, adapter, onProgress })).rejects.toThrow("Invalid sync change sequence");
    expect(onProgress).not.toHaveBeenCalled();
    const apply = adapter.applyRemoteBatch.bind(adapter);
    vi.spyOn(adapter, "applyRemoteBatch").mockImplementation(batch => {
      if (batch.checkpoint.cursor > 2) throw new ReplicaRaceError();
      return apply(batch);
    });
    await expect(runSyncCycle({ client, keys, deviceId, adapter, onProgress, pageSize: 2 })).rejects.toBeInstanceOf(ReplicaRaceError);
    expect(onProgress).toHaveBeenCalledExactlyOnceWith({ cursor: 2, pulled: 2, hasMore: true });
    expect((await adapter.loadCheckpoint()).cursor).toBe(2);
    expect(await adapter.getLocalRecord("setting", "s3")).toBeNull();
  });

  it("downloads and authenticates one blob per digest even across crypto chunks", async () => {
    const { client, keys } = await wire();
    const deviceId = client.managedDevice, { adapter } = replica(deviceId);
    const bytes = new TextEncoder().encode("subtitle");
    const sha256 = await sha256Hex(bytes), id = await deriveBlobId(keys.kId, sha256);
    await client.putBlob(id, await sealSyncBlob(keys, id, bytes));
    await client.pushBatch(await Promise.all(Array.from({ length: 34 }, (_, i) => cinemaRecord(keys, "subtitle",
      { logicalKey: "file:" + i, payload: { sha256 }, deviceId, hlc: advanceHlcLocal(null, i, deviceId), deleted: false }))));
    const download = vi.spyOn(client, "getBlob");
    expect(await runSyncCycle({ client, keys, deviceId, adapter })).toMatchObject({ pulled: 34, pushed: 0 });
    expect(download).toHaveBeenCalledExactlyOnceWith(id);
    expect(await adapter.readBlob(sha256)).toEqual(bytes);
  });

  it("snapshots local records after subtitle blob download finishes so concurrent edits merge cleanly", async () => {
    const { client, keys } = await wire();
    const deviceId = client.managedDevice;
    const { store, adapter } = replica(deviceId);
    const bytes = new TextEncoder().encode("slow subtitle");
    const sha256 = await sha256Hex(bytes), id = await deriveBlobId(keys.kId, sha256);
    await client.putBlob(id, await sealSyncBlob(keys, id, bytes));
    await client.pushBatch([await cinemaRecord(keys, "subtitle", {
      logicalKey: "movie:9:s0:MOVIE:" + sha256, payload: { sha256 }, deviceId,
      hlc: advanceHlcLocal(null, 1000, deviceId), deleted: false,
    })]);
    const origGetBlob = client.getBlob.bind(client);
    const order: string[] = [];
    vi.spyOn(client, "getBlob").mockImplementation(async blobId => {
      order.push("blob:start");
      const data = await origGetBlob(blobId);
      await authorReplicaRecord({ store, ...author, deviceId, coll: "setting", logicalKey: "during-blob", payload: "fresh" });
      order.push("blob:end");
      return data;
    });
    const origBatch = adapter.getLocalRecordsBatch.bind(adapter);
    vi.spyOn(adapter, "getLocalRecordsBatch").mockImplementation(async keysToRead => {
      order.push("local:batch");
      return origBatch(keysToRead);
    });
    const result = await runSyncCycle({ client, keys, deviceId, adapter });
    expect(result).toMatchObject({ pulled: 1, pushed: 1 });
    expect(order).toEqual(["blob:start", "blob:end", "local:batch"]);
    expect((await adapter.getLocalRecord("setting", "during-blob"))?.envelope.payload).toBe("fresh");
  });

  it("isolates synchronous throws and async rejections from onProgress without aborting later pages or pushes", async () => {
    const { client, keys } = await wire();
    const deviceId = client.managedDevice;
    const { store, adapter } = replica(deviceId);
    const rows = await Promise.all([1, 2, 3].map(i => cinemaRecord(keys, "setting", {
      logicalKey: "remote:" + i, payload: i, deleted: false, deviceId, hlc: advanceHlcLocal(null, 100 + i, deviceId),
    })));
    await client.pushBatch(rows);
    await authorReplicaRecord({ store, ...author, deviceId, coll: "setting", logicalKey: "local:push", payload: "ok" });
    const seen: number[] = [];
    const result = await runSyncCycle({
      client, keys, deviceId, adapter, pageSize: 1,
      onProgress: info => {
        seen.push(info.cursor);
        if (info.cursor === 1) throw new Error("sync listener boom");
        if (info.cursor === 2) return Promise.reject(new Error("async listener boom")) as unknown as void;
      },
    });
    expect(seen).toEqual([1, 2, 3]);
    expect(result).toMatchObject({ pulled: 3, pushed: 1, cursor: 3 });
    expect((await adapter.getLocalRecord("setting", "remote:3"))?.envelope.payload).toBe(3);
  });

  it("uses one snapshot for all local reads, including the fallback for stores without batch support", async () => {
    const { store, adapter } = replica();
    const row = await authorReplicaRecord({ store, ...author, coll: "setting", logicalKey: "x", payload: "a" });
    const read = vi.spyOn(store, "read");
    const found = await adapter.getLocalRecordsBatch([{ coll: "setting", logicalKey: "x" },
      { coll: "title", logicalKey: "x" }, { coll: "setting", logicalKey: "absent" }]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(found).toEqual(new Map([["setting\0x", row]]));
  });

  it("settles fallback reads inside their transaction and preserves the first key's error", async () => {
    const source = createMemoryReplicaStore();
    let closed = false;
    const store: ReplicaStore = { ...source, read: fn => source.read(async reader => {
      try {
        return await fn({ ...reader, async getRecord(_coll, key) {
          if (key === "first") await new Promise(resolve => setTimeout(resolve, 5));
          if (closed) throw new Error("reader closed");
          throw new Error(key);
        } });
      } finally { closed = true; }
    }) };
    const adapter = new EnvelopeReplicaAdapter({ store, ...author });
    await expect(adapter.getLocalRecordsBatch([{ coll: "setting", logicalKey: "first" }, { coll: "setting", logicalKey: "second" }]))
      .rejects.toThrow("first");
    expect(closed).toBe(true);
  });

  it("rechecks the entire page via the writer's batch method before writing a single row", async () => {
    const store = createMemoryReplicaStore();
    const current = await authorReplicaRecord({ store, ...author, coll: "setting", logicalKey: "b", payload: "edit" });
    const batch = vi.fn(async () => new Map([["setting\0b", current]]));
    const single = vi.fn(() => { throw new Error("unexpected single read"); });
    const putRecord = vi.fn(async () => {});
    const fast: ReplicaStore = {
      read: fn => store.read(tx => fn({ ...tx, getRecord: single, getRecordsBatch: batch })),
      write: fn => store.write(tx => fn({ ...tx, getRecord: single, getRecordsBatch: batch, putRecord })),
    };
    const adapter = new EnvelopeReplicaAdapter({ store: fast, ...author });
    const keys = [{ coll: "setting", logicalKey: "a" }, { coll: "setting", logicalKey: "b" }] as const;
    expect((await adapter.getLocalRecordsBatch(keys)).get("setting\0b")).toEqual(current);
    await expect(adapter.applyRemoteBatch({ ...empty, records: [await incoming("a", "one"), await incoming("b", "two")] }))
      .rejects.toBeInstanceOf(ReplicaRaceError);
    expect(batch.mock.calls).toEqual([[keys], [keys]]);
    expect(single).not.toHaveBeenCalled();
    expect(putRecord).not.toHaveBeenCalled();
    expect((await adapter.loadCheckpoint()).cursor).toBe(0);
  });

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
    expect(unchanged).toBeNull();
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
    const source = replica(client.managedDevice);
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
    const viewer = await worker.phone();
    await runSyncCycle({ adapter, keys, client: viewer, deviceId: viewer.managedDevice });
    expect(await target.blobs.read(sha256)).toBeNull();
    expect(deferBlob).toHaveBeenCalledExactlyOnceWith(sha256);
    expect(transport.mock.calls.some(([url]) => String(url).includes("/blobs/"))).toBe(false);
    expect((await adapter.getLocalRecord("subtitle", logicalKey))?.envelope.payload).toEqual(subtitle);
    const deviceSlot = client.managedDevice;
    await expect(downloadSyncBlob({ keys, client, sha256 })).resolves.toEqual(text);
    expect(new Headers(transport.mock.calls.at(-1)?.[1]?.headers).get("X-Mediary-Device")).toBe(deviceSlot);
    // Authenticate *different* content at the correct address: GCM still opens,
    // but the final plaintext digest must not validate.
    const id = await deriveBlobId(keys.kId, sha256);
    const encryptedWrong = await sealSyncBlob(keys, id, new Uint8Array(text.length));
    const [bucketKey] = worker.blobs.keys();
    worker.blobs.set(bucketKey!, new Uint8Array(encryptedWrong).buffer);
    await expect(downloadSyncBlob({ keys, client, sha256 })).rejects.toThrow(/digest mismatch/);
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

  it.each([1, 2])("reclaims a subtitle blob in the test mailbox only after the last of %s references is removed", async count => {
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
    const sync = () => runSyncCycle({ ...local, keys, client, deviceId: client.managedDevice });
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
