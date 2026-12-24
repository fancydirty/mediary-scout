import {
  MAX_ENCRYPTED_BLOB_BYTES, MAX_READ_PAGE_BYTES, SYNC_BATCH_LIMIT, SYNC_READ_PAGE_LIMIT, type SyncBatchWrite, type SyncChange, type SyncErrorCode,
  type SyncWriteResult,
} from "../sync/client.js";
import { isSyncCollection, type SyncCollection } from "../sync/identity.js";
import type { Kind } from "../sync/v2-client.js";

const tv = new Set<SyncCollection>(["title", "season", "episode", "copy", "drive", "subtitle", "progress"]);
const mobile = new Set<SyncCollection>([...tv, "setting", "device", "lease", "workspace", "muse_space"]);
const collectionFilters: Partial<Record<Kind, ReadonlySet<SyncCollection>>> = { mobile, tv };

export const reply = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
export const reject = (status: number, error: SyncErrorCode) => reply({ error }, status);

/** Test mailbox. Each key owns one ciphertext and only successful CAS advances the cursor. */
export class MemoryMailbox {
  readonly records = new Map<string, SyncChange>();
  readonly blobs = new Map<string, ArrayBuffer>();
  nextSeq = 0;

  clear() {
    this.records.clear();
    this.blobs.clear();
    this.nextSeq = 0;
  }

  cas({ coll, ek, expectedRev, deleted, hlc, device, ct }: SyncBatchWrite): SyncWriteResult {
    const key = coll + "/" + ek;
    const row = this.records.get(key);
    if ((row?.rev ?? 0) !== expectedRev) {
      if (!row) return { ok: false, conflict: null };
      const { coll: _coll, ek: _ek, ...conflict } = row;
      return { ok: false, conflict };
    }
    const rev = expectedRev + 1, seq = ++this.nextSeq;
    this.records.set(key, { coll, ek, rev, seq, deleted, hlc, device, ct });
    return { ok: true, rev, seq };
  }

  page(params: URLSearchParams, kind?: Kind) {
    for (const key of params.keys()) {
      if ((key !== "since" && key !== "limit") || params.getAll(key).length !== 1 || !/^\d+$/.test(params.get(key)!)) return null;
    }
    const since = Number(params.get("since") ?? 0), limit = Number(params.get("limit") ?? SYNC_BATCH_LIMIT);
    if (!Number.isSafeInteger(since) || since < 0 || !Number.isInteger(limit) || limit < 1 || limit > SYNC_READ_PAGE_LIMIT) return null;
    const allowed = kind ? collectionFilters[kind] : undefined;
    const rows = [...this.records.values()].filter(r => r.seq > since && (!allowed || allowed.has(r.coll))).sort((a, b) => a.seq - b.seq);
    const changes: SyncChange[] = [];
    let bytes = 0;
    for (const row of rows) {
      if (changes.length === limit || (changes.length && bytes + row.ct.length > MAX_READ_PAGE_BYTES)) break;
      bytes += row.ct.length;
      changes.push(row);
    }
    return { changes, nextSeq: changes[changes.length - 1]?.seq ?? Math.max(this.nextSeq, since), hasMore: rows.length > changes.length };
  }

  blob(method: string, id: string, bytes: ArrayBuffer, serverTime: number) {
    const stored = this.blobs.get(id);
    if (method === "GET" || method === "HEAD") {
      return stored ? new Response(method === "HEAD" ? null : stored, { headers: { "Cache-Control": "no-store" } })
        : reject(404, "not_found");
    }
    if (method === "DELETE") return reply({ ok: true, deleted: this.blobs.delete(id), serverTime });
    if (method !== "PUT") return reject(405, "method_not_allowed");
    if (bytes.byteLength > MAX_ENCRYPTED_BLOB_BYTES) return reject(413, "too_large");
    this.blobs.set(id, bytes);
    return reply({ ok: true, sizeBytes: bytes.byteLength, serverTime });
  }

  write(items: SyncBatchWrite[], batch: boolean, serverTime: number, incarnation: string) {
    if (!items.length || items.length > SYNC_BATCH_LIMIT ||
        items.some(row => !isSyncCollection(row.coll) || !row.ek || !row.ct || !Number.isSafeInteger(row.expectedRev)) ||
        new Set(items.map(row => row.coll + "/" + row.ek)).size !== items.length) return reject(400, "bad_request");
    if (items.some(row => row.ct.length > 262_144)) return reject(413, "too_large");
    const results = items.map(row => this.cas(row));
    if (batch) return reply({ results, serverTime, incarnation });
    const result = results[0]!;
    return reply({ ...result, serverTime, incarnation }, result.ok ? 200 : 409);
  }
}
