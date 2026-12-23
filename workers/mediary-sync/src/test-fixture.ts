import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { createD1Store, type D1Database, type D1PreparedStatement } from "./d1-store.js";
import { handleSync, type SyncOptions } from "./handler.js";
import type { BlobBucket, RecordInput } from "./store.js";

export const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
export const now = 1_800_000_000_000;
export const vaultId = "a".repeat(26);
export const otherVault = "b".repeat(26);
export const token = "A".repeat(43);
export const otherToken = "B".repeat(43);
export const encodeId = (i: number) => i.toString(36).padStart(43, "_");
export const blobPath = (i = 1) => `/blobs/${encodeId(i)}`;
export const devicePath = (i = 1) => `/devices/${encodeId(i)}`;
export const recordPath = (i = 1) => `/records/title/${encodeId(i)}`;
export const item = (i = 1, fields: Partial<RecordInput> = {}): RecordInput => ({
  coll: "title", ek: encodeId(i), expectedRev: 0, deleted: false, hlc: "clock", device: "device", ct: "eA", ...fields,
});

export function maxCompoundSelectTerms(sql: string): number {
  // Count SELECT terms per independent compound query scope (parenthesized CTEs/subqueries
  // each get their own frame) while ignoring SQL string literals, quoted identifiers and comments.
  const frames = [1];
  let max = 1;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (ch === "-" && next === "-") {
      const end = sql.indexOf("\n", i + 2);
      i = end === -1 ? sql.length : end;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      i++;
      while (i < sql.length) {
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) { i += 2; continue; }
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "[") {
      const end = sql.indexOf("]", i + 1);
      i = end === -1 ? sql.length : end;
      continue;
    }
    if (ch === "(") {
      frames.push(1);
      continue;
    }
    if (ch === ")") {
      if (frames.length > 1) frames.pop();
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < sql.length && /[A-Za-z0-9_]/.test(sql[end]!)) end++;
      const word = sql.slice(i, end).toUpperCase();
      if (word === "UNION" || word === "INTERSECT" || word === "EXCEPT") {
        const count = ++frames[frames.length - 1]!;
        if (count > max) max = count;
      }
      i = end - 1;
    }
  }
  return max;
}

class Prepared implements D1PreparedStatement {
  constructor(private readonly db: Database.Database, private readonly sql: string,
    private readonly values: Array<string | number | null> = []) {}

  bind(...values: Array<string | number | null>) { return new Prepared(this.db, this.sql, values); }
  execute<T>() {
    // Mirror Cloudflare D1's SQLite limits (100 bind params, fewer than 5 compound SELECT terms)
    // so queries that fail on real edge D1 fail locally in tests first.
    if (this.values.length > 100) throw new Error("D1_ERROR: too many SQL variables");
    if (maxCompoundSelectTerms(this.sql) >= 5) {
      throw new Error("D1_ERROR: too many terms in compound SELECT: SQLITE_ERROR");
    }
    const statement = this.db.prepare(this.sql);
    if (statement.reader) {
      const results = statement.all(...this.values) as T[];
      return { success: true, results, meta: { changes: 0 } };
    }
    const meta = statement.run(...this.values);
    return { success: true, results: [] as T[], meta };
  }
  async all<T>() { return this.execute<T>(); }
  async first<T>() { return this.execute<T>().results[0] ?? null; }
}

class SQLiteD1 implements D1Database {
  constructor(private readonly db: Database.Database) {}
  prepare(sql: string) { return new Prepared(this.db, sql); }
  async batch<T>(statements: D1PreparedStatement[]) {
    return this.db.transaction(() => statements.map(statement => {
      if (!(statement instanceof Prepared)) throw new Error("Unexpected statement");
      return statement.execute<T>();
    })).immediate();
  }
}

export class MemoryBucket implements BlobBucket {
  readonly objects = new Map<string, ArrayBuffer>();
  calls = 0;
  async head(key: string) {
    this.calls++;
    const data = this.objects.get(key);
    return data ? { size: data.byteLength } : null;
  }
  async get(key: string) {
    this.calls++;
    const data = this.objects.get(key);
    return data ? { size: data.byteLength, body: new Response(data).body! } : null;
  }
  async put(key: string, data: ArrayBuffer) {
    this.calls++;
    this.objects.set(key, data.slice(0));
  }
  async delete(keys: string | string[]) {
    this.calls++;
    for (const key of [keys].flat()) this.objects.delete(key);
  }
  async list({ prefix, limit, cursor = "" }: { prefix: string; limit: number; cursor?: string }) {
    this.calls++;
    // Artificially small pages to exercise pagination and prefix isolation.
    const keys = [...this.objects.keys()].filter(key => key.startsWith(prefix) && key > cursor).sort();
    const page = keys.slice(0, Math.min(2, limit));
    const objects = page.map(key => ({ key }));
    return keys.length > page.length ? { objects, truncated: true as const, cursor: page.at(-1)! }
      : { objects, truncated: false as const };
  }
}

export function fixture(schemaSql = schema) {
  const sql = new Database(":memory:");
  sql.exec(schemaSql);
  const db: D1Database = new SQLiteD1(sql);
  const store = createD1Store(db);
  const bucket = new MemoryBucket();
  function call(method: string, path: string, options: {
    vaultId?: string; token?: string | null; time?: number; body?: BodyInit; json?: unknown;
    deviceSlot?: string; syncOptions?: SyncOptions;
  } = {}) {
    const id = options.vaultId ?? vaultId;
    const bearer = options.token === undefined ? token : options.token;
    const headers = new Headers(bearer === null ? undefined : { Authorization: `Bearer ${bearer}` });
    const body = options.json === undefined ? options.body : JSON.stringify(options.json);
    if (options.json !== undefined) headers.set("Content-Type", "application/json");
    if (options.deviceSlot !== undefined) headers.set("X-Mediary-Device", options.deviceSlot);
    const request = new Request(`https://sync.example${path.startsWith("/v1/") ? path : `/v1/vaults/${id}${path}`}`,
      { method, headers, ...(body === undefined ? {} : { body }) });
    // Fresh adapters per fetch, like independent Worker invocations.
    return handleSync(request, createD1Store(new SQLiteD1(sql)), bucket, options.time ?? now, options.syncOptions);
  }
  const snapshot = () => Object.fromEntries(["vaults", "records", "blobs", "rate_limits", "vault_locks", "device_slots"]
    .map(table => [table, sql.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
  return { sql, db, store, bucket, call, snapshot, close: () => sql.close() };
}
