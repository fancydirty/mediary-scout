import type { SyncCheckpoint } from "../sync/adapter.js";
import type { SyncCollection } from "../sync/identity.js";
import type { ReplicaBlobs, ReplicaRow, ReplicaStore, ReplicaWriter } from "../sync/replica.js";

export const MEDIARY_CORE_TESTING_ONLY_SENTINEL = "__MEDIARY_CORE_TESTING_ONLY_DO_NOT_SHIP__";

/** Serialized copy-on-write store, including rollback and isolated reads. */
export function createMemoryReplicaStore(): ReplicaStore {
  let data = new Map<string, ReplicaRow>();
  let checkpoint: SyncCheckpoint = { cursor: 0, hlc: null, incarnation: null };
  let pending = Promise.resolve();
  const key = (coll: SyncCollection, logicalKey: string) => `${coll}:${logicalKey}`;
  const reader = (source: Map<string, ReplicaRow>, clock: SyncCheckpoint) => ({
    async getRecord<C extends SyncCollection>(coll: C, logicalKey: string) {
      return structuredClone(source.get(key(coll, logicalKey)) ?? null) as ReplicaRow<C> | null;
    },
    async listDirtyRecords() { return structuredClone([...source.values()].filter(row => row.localHash !== row.pushedHash)); },
    async getCheckpoint() { return { ...clock }; },
    async isSubtitleBlobShared(sha256: string, excludingLogicalKey: string) {
      for (const row of source.values()) {
        if (row.coll !== "subtitle") continue;
        const { logicalKey, deleted, payload } = (row as ReplicaRow<"subtitle">).envelope;
        if (logicalKey !== excludingLogicalKey && !deleted && payload?.sha256 === sha256) return true;
      }
      return false;
    },
  });
  return {
    async read(fn) { return fn(reader(data, checkpoint)); },
    write(fn) {
      const job = pending.then(async () => {
        const draft = new Map(data);
        const clock = { ...checkpoint };
        let active = true;
        const assertActive = () => { if (!active) throw new Error("Replica transaction already closed"); };
        const tx: ReplicaWriter = { ...reader(draft, clock),
          async putRecord(row) { assertActive(); draft.set(key(row.coll, row.envelope.logicalKey), structuredClone(row)); },
          async setCheckpoint(value) {
            assertActive();
            Object.assign(clock, { ...value, incarnation: value.incarnation ?? null });
          },
        };
        try {
          const result = await fn(tx);
          data = draft;
          checkpoint = clock;
          return result;
        } finally { active = false; }
      });
      pending = job.then(() => undefined, () => undefined);
      return job;
    },
  };
}

export function createMemoryReplicaBlobs(): ReplicaBlobs {
  const blobs = new Map<string, Uint8Array>();
  return {
    async read(sha256) { return blobs.get(sha256)?.slice() ?? null; },
    async put(sha256, bytes) { blobs.set(sha256, new Uint8Array(bytes)); },
  };
}

export { createInProcessSyncWorker } from "./sync-transport.js";
