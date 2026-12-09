/// <reference path="./raw.d.ts" />
import schema from "../../../../workers/mediary-sync/schema.sql?raw";
import { createD1Store, type D1Database, type D1PreparedStatement } from "../../../../workers/mediary-sync/src/d1-store.js";
import { handleSync, type SyncOptions } from "../../../../workers/mediary-sync/src/handler.js";
import type { BlobBucket } from "../../../../workers/mediary-sync/src/store.js";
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

/** Run the real Worker and D1 SQL over an in-process Node SQLite DB. No network
 * or native package dependencies; Node's built-in SQLite is only loaded here. */
export function createInProcessSyncWorker(options?: { clock?: () => number; syncOptions?: SyncOptions }) {
  const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
  const sql = new DatabaseSync(":memory:");
  sql.exec(schema);
  type Value = string | number | null;
  class Statement implements D1PreparedStatement {
    constructor(private readonly text: string, private readonly values: Value[] = []) {}
    bind(...values: Value[]) { return new Statement(this.text, values); }
    execute<T>() {
      const statement = sql.prepare(this.text);
      // columns() was added in Node 22.16; the repo also supports 22.13.
      const readOnly = /^\s*SELECT\b/i.test(this.text);
      const returnsRows = typeof statement.columns === "function" ? statement.columns().length > 0
        : readOnly || /\bRETURNING\b/i.test(this.text);
      if (returnsRows) {
        const results = statement.all(...this.values) as T[];
        const changes = readOnly ? 0 : Number(sql.prepare("SELECT changes() AS count").get()?.count ?? 0);
        return { success: true, results, meta: { changes } };
      }
      return { success: true, results: [] as T[], meta: { changes: Number(statement.run(...this.values).changes) } };
    }
    async all<T>() { return this.execute<T>(); }
    async first<T>() { return this.execute<T>().results[0] ?? null; }
  }
  const db: D1Database = {
    prepare: (text: string) => new Statement(text),
    async batch<T>(statements: D1PreparedStatement[]) {
      sql.exec("BEGIN IMMEDIATE");
      try {
        const result = statements.map(statement => (statement as Statement).execute<T>());
        sql.exec("COMMIT");
        return result;
      } catch (error) {
        sql.exec("ROLLBACK");
        throw error;
      }
    },
  };
  const blobs = new Map<string, ArrayBuffer>();
  const bucket: BlobBucket = {
    async head(key) { const bytes = blobs.get(key); return bytes ? { size: bytes.byteLength } : null; },
    async get(key) { const bytes = blobs.get(key); return bytes ? { size: bytes.byteLength, body: new Response(bytes).body! } : null; },
    async put(key, bytes) { blobs.set(key, bytes.slice(0)); },
    async delete(keys) { for (const key of [keys].flat()) blobs.delete(key); },
    async list({ prefix, limit, cursor = "" }) {
      const keys = [...blobs.keys()].filter(key => key.startsWith(prefix) && key > cursor).sort();
      const page = keys.slice(0, limit);
      const objects = page.map(key => ({ key }));
      return keys.length > page.length ? { objects, truncated: true, cursor: page[page.length - 1]! } : { objects, truncated: false };
    },
  };
  const transport: typeof fetch = (url, init) => handleSync(new Request(url, init), createD1Store(db), bucket,
    options?.clock?.(), options?.syncOptions);
  return { transport, blobs, close: () => { sql.close(); } };
}
