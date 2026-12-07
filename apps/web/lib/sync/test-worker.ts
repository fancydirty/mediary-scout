import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { createD1Store, type D1Database, type D1PreparedStatement } from "../../../../workers/mediary-sync/src/d1-store.js";
import { handleSync, type SyncOptions } from "../../../../workers/mediary-sync/src/handler.js";
import type { BlobBucket } from "../../../../workers/mediary-sync/src/store.js";

/** In-process production Worker with D1 (SQLite) and R2 test bindings. */
export function workerFixture(clock?: () => number, options?: SyncOptions): { transport: typeof fetch; blobs: Map<string, ArrayBuffer>; close: () => void } {
  const sql = new Database(":memory:");
  sql.exec(readFileSync(new URL("../../../../workers/mediary-sync/schema.sql", import.meta.url), "utf8"));
  class Statement implements D1PreparedStatement {
    constructor(private readonly text: string, private readonly values: (string | number | null)[] = []) {}
    bind(...values: (string | number | null)[]) { return new Statement(this.text, values); }
    execute<T>() {
      const statement = sql.prepare(this.text);
      return statement.reader
        ? { success: true, results: statement.all(...this.values) as T[], meta: { changes: 0 } }
        : { success: true, results: [] as T[], meta: { changes: statement.run(...this.values).changes } };
    }
    async all<T>() { return this.execute<T>(); }
    async first<T>() { return this.execute<T>().results[0] ?? null; }
  }
  const db: D1Database = {
    prepare: text => new Statement(text),
    async batch<T>(statements: D1PreparedStatement[]) {
      return sql.transaction(() => statements.map(statement => (statement as Statement).execute<T>())).immediate();
    },
  };
  const blobs = new Map<string, ArrayBuffer>();
  const bucket: BlobBucket = {
    async head(key) { const data = blobs.get(key); return data ? { size: data.byteLength } : null; },
    async get(key) { const data = blobs.get(key); return data ? { size: data.byteLength, body: new Response(data).body! } : null; },
    async put(key, data) { blobs.set(key, data.slice(0)); },
    async delete(keys) { for (const key of [keys].flat()) blobs.delete(key); },
    async list({ prefix, limit, cursor = "" }) {
      const keys = [...blobs.keys()].filter(key => key.startsWith(prefix) && key > cursor).sort();
      const page = keys.slice(0, limit);
      const objects = page.map(key => ({ key }));
      return keys.length > page.length ? { objects, truncated: true, cursor: page.at(-1)! } : { objects, truncated: false };
    },
  };
  return { transport: (url, init) => handleSync(new Request(url, init), createD1Store(db), bucket, clock?.(), options), blobs, close: () => { sql.close(); } };
}
