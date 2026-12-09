import fc from "fast-check";
import { expect, it } from "vitest";
import { createInProcessSyncWorker, createMemoryReplicaBlobs, createMemoryReplicaStore } from "../src/mobile-testing/index.js";
import {
  advanceHlcLocal, authorReplicaRecord, deriveVaultKeys, EnvelopeReplicaAdapter, hashSyncEnvelope, MediarySyncHttpClient,
  ReplicaRaceError, runSyncCycle, sha256Hex, type SubtitlePayload,
} from "../src/sync/index.js";

const deviceId = "phone";
const seed = 37212;
const clock = (time: number) => advanceHlcLocal(null, time, "server");

it("cannot overwrite a local edit observed before commit or acknowledge stale receipts", async () => {
  await fc.assert(fc.asyncProperty(fc.string(), fc.string(), fc.string(), fc.integer({ min: 0, max: 100_000 }), async (before, edit, remote, nowMs) => {
    const store = createMemoryReplicaStore();
    const adapter = new EnvelopeReplicaAdapter({ store, deviceId });
    const author = { coll: "setting" as const, deviceId, logicalKey: "setting-key", store, nowMs };
    const first = await authorReplicaRecord({ ...author, payload: before });
    const last = await authorReplicaRecord({ ...author, nowMs: 0, payload: edit });
    const envelope = { ...last.envelope, payload: remote };
    const localHash = await hashSyncEnvelope(envelope);
    const checkpoint = { cursor: 1, hlc: clock(nowMs + 1) };
    await expect(adapter.applyRemoteBatch({ checkpoint, workspaceConflicts: [], blobs: [], records: [{
      coll: author.coll, envelope, remoteRev: 1, localHash, pushedHash: localHash, expectedLocalHash: first.localHash,
    }] })).rejects.toBeInstanceOf(ReplicaRaceError);
    await adapter.markPushed({ coll: author.coll, logicalKey: author.logicalKey, remoteRev: 1, pushedHash: first.localHash });
    expect(await adapter.getLocalRecord(author.coll, author.logicalKey)).toEqual(last);
    expect(await adapter.loadCheckpoint()).toMatchObject({ cursor: 0, hlc: last.envelope.hlc });
  }), { numRuns: 100, seed });
});

it("never rolls the stored HLC backwards when clock, checkpoint and local authoring interleave", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.integer({ min: 0, max: 1000 }), { minLength: 1, maxLength: 12 }), async times => {
    const store = createMemoryReplicaStore();
    const adapter = new EnvelopeReplicaAdapter({ store, deviceId });
    for (const nowMs of times) {
      const before = await adapter.loadCheckpoint();
      const authored = await authorReplicaRecord({ store, deviceId, nowMs, coll: "setting", logicalKey: "setting", payload: nowMs });
      if (before.hlc) expect(authored.envelope.hlc > before.hlc).toBe(true);
      // An empty page may commit a clock calculated before a local write.
      await adapter.applyRemoteBatch({ records: [], blobs: [], workspaceConflicts: [], checkpoint: { cursor: before.cursor + 1, hlc: before.hlc } });
      expect((await adapter.loadCheckpoint()).hlc).toBe(authored.envelope.hlc);
    }
  }), { numRuns: 100, seed });
});

it("replays new conflicts after a deletion, but never restores a deleted digest-specific copy", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.string({ maxLength: 40 }), { minLength: 1, maxLength: 6 }), async notes => {
    const store = createMemoryReplicaStore();
    const adapter = new EnvelopeReplicaAdapter({ store, deviceId });
    const path = "memories/watch-conflict-peer.md";
    const apply = (losingContent: string) => adapter.applyRemoteBatch({ records: [], blobs: [], checkpoint: { cursor: 1, hlc: clock(1) },
      workspaceConflicts: [{ conflictCopyPath: path, losingContent, losingHlc: clock(0), losingDeviceId: "peer" }],
    });
    const remove = (logicalKey: string) => authorReplicaRecord({ store, coll: "workspace", logicalKey, deviceId, deleted: true });
    await apply("first note");
    await remove(path);
    for (const [i, note] of notes.entries()) {
      const content = `${i}:${note}`;
      const digestPath = `memories/watch-conflict-peer-${(await sha256Hex(content)).slice(0, 12)}.md`;
      await apply(content);
      expect(await adapter.getLocalRecord("workspace", digestPath)).toMatchObject({ envelope: { payload: { content } } });
      await remove(digestPath);
      const before = await adapter.listDirtyRecords();
      await apply(content);
      expect(await adapter.listDirtyRecords()).toEqual(before);
    }
  }), { numRuns: 100, seed });
});

it("a deferred R2 body never blocks acceptance of its subtitle envelope", async () => {
  await fc.assert(fc.asyncProperty(fc.uint8Array({ minLength: 1, maxLength: 80 }), async bytes => {
    const worker = createInProcessSyncWorker({ clock: () => 1_800_000_000_000 });
    try {
      const keys = await deriveVaultKeys(new Uint8Array(32));
      const store = createMemoryReplicaStore();
      const blobs = createMemoryReplicaBlobs();
      const sha256 = await sha256Hex(bytes);
      await blobs.put(sha256, bytes);
      const payload = { sha256, mediaType: "movie", tmdbId: 42, fileName: "test.srt", sizeBytes: bytes.length } as SubtitlePayload;
      const logicalKey = `movie:42:s0:MOVIE:${sha256}`;
      await authorReplicaRecord({ store, deviceId: "writer", coll: "subtitle", logicalKey, payload });
      const client = new MediarySyncHttpClient("https://sync.example", keys, worker.transport);
      await runSyncCycle({ client, keys, deviceId: "writer", adapter: new EnvelopeReplicaAdapter({ store, blobs, deviceId: "writer" }) });
      const lazy = new MediarySyncHttpClient("https://sync.example", keys, (url, init) => {
        if (String(url).includes("/blobs/") && init?.method === "GET") throw new Error("R2 unreachable on mobile connection");
        return worker.transport(url, init);
      });
      const target = new EnvelopeReplicaAdapter({ store: createMemoryReplicaStore(), deviceId, blobs: createMemoryReplicaBlobs(),
        hooks: { deferBlob: async () => true },
      });
      await runSyncCycle({ client: lazy, keys, deviceId, adapter: target });
      expect(await target.getLocalRecord("subtitle", logicalKey)).toMatchObject({ envelope: { payload } });
      expect(await target.readBlob(sha256)).toBeNull();
    } finally { worker.close(); }
  }), { numRuns: 40, seed });
}, 20_000);
