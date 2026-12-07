import { OPAQUE_ID, requestHash, sameHash } from "./auth.js";
import { blobKey, deleteBlob, putBlob, requireTouched, takeLock, wipe } from "./blobs.js";
import {
  COLLECTIONS, MAX_RECORDS, MAX_BLOB_BYTES, MAX_BATCH_BODY_BYTES, MAX_BATCH_SIZE, MAX_RECORD_BYTES, MAX_VAULT_BLOB_BYTES, MINUTE,
  HttpError, busy, envelope, unauthorized, type BlobBucket, type RecordInput, type SyncStore, type Vault, type VaultKey,
} from "./store.js";

const VAULT_ID = /^[0-9a-hjkmnp-tv-z]{26}$/;
const CIPHERTEXT = /^[A-Za-z0-9_-]+$/;
const QUOTA = { maxRecords: MAX_RECORDS, maxBlobBytes: MAX_VAULT_BLOB_BYTES };
const HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, PUT, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Expose-Headers": "Retry-After",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

const badRequest = () => new HttpError(400, "bad_request");
const tooLarge = () => new HttpError(413, "too_large");
const notFound = () => new HttpError(404, "not_found");
const json = (value: object, status = 200) => Response.json(value, { status });

// Keep peak response memory bounded when a page contains many large envelopes.
function jsonList(before: string, entries: Iterable<object>, after: string): Response {
  const encoder = new TextEncoder();
  const iterator = (function* () {
    yield before;
    let sep = "";
    for (const entry of entries) {
      yield sep + JSON.stringify(entry);
      sep = ",";
    }
    yield after;
  })();
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = iterator.next();
      if (next.done) controller.close();
      else controller.enqueue(encoder.encode(next.value));
    },
    cancel() { iterator.return(); },
  }), { headers: { "Content-Type": "application/json" } });
}

function boundedBody(request: Request, max: number): Response {
  const declared = request.headers.get("Content-Length");
  if (declared && Number(declared) > max) throw tooLarge();
  if (!request.body) throw badRequest();
  let length = 0;
  return new Response(request.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      length += chunk.byteLength;
      if (length > max) controller.error(tooLarge());
      else controller.enqueue(chunk);
    },
  })));
}

async function readJson(request: Request, maxBytes: number): Promise<unknown> {
  // Never buffer an unbounded request body inside a 128 MiB Worker isolate.
  const text = await boundedBody(request, maxBytes).text();
  try { return JSON.parse(text) as unknown; } catch { throw badRequest(); }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLabel(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 64;
}

function itemInput(raw: unknown, path?: { coll: string; ek: string; tombstone: boolean }): RecordInput {
  if (!isObject(raw)) throw badRequest();
  const { expectedRev, hlc, device, ct } = raw;
  const coll = path?.coll ?? raw.coll;
  const ek = path?.ek ?? raw.ek;
  const deleted = path?.tombstone ? true : raw.deleted;
  if (typeof coll !== "string" || !COLLECTIONS.has(coll) || typeof ek !== "string" || !OPAQUE_ID.test(ek) ||
      typeof expectedRev !== "number" || !Number.isSafeInteger(expectedRev) || expectedRev < 0 ||
      typeof deleted !== "boolean" || !isLabel(hlc) || !isLabel(device) || typeof ct !== "string") throw badRequest();
  // After validation, a base64url character is exactly one UTF-8 byte.
  if (ct.length > MAX_RECORD_BYTES) throw tooLarge();
  if (!CIPHERTEXT.test(ct)) throw badRequest();
  return { coll, ek, expectedRev, deleted, hlc, device, ct };
}

function queryInt(params: URLSearchParams, key: string, fallback: number, min: number, max: number): number {
  const values = params.getAll(key);
  if (!values.length) return fallback;
  const value = values[0] ?? "";
  const num = Number(value);
  if (values.length !== 1 || !/^\d+$/.test(value) || !Number.isSafeInteger(num) || num < min || num > max) {
    throw badRequest();
  }
  return num;
}

function verify(vault: Vault, key: VaultKey): Vault {
  if (!sameHash(vault.auth_hash, key.authHash)) throw unauthorized();
  if (vault.wiping) throw busy();
  return vault;
}

async function createVault(store: SyncStore, key: VaultKey, serverTime: number) {
  const vault = await store.createVault(key, serverTime);
  if (!vault) throw new HttpError(503, "at_capacity");
  return verify(vault, key);
}

export async function handleSync(
  request: Request, store: SyncStore, bucket: BlobBucket, time?: number,
): Promise<Response> {
  const serverTime = time ?? Date.now();
  // A body may take a long time to arrive. Start the lock clock when acquiring it.
  const lockTime = time === undefined ? () => Math.max(serverTime, Date.now()) : () => serverTime;
  async function route(): Promise<Response> {
    const { method } = request;
    const { pathname, searchParams } = new URL(request.url);
    if (method === "OPTIONS") return new Response(null, { status: 204 });
    if (pathname === "/v1/hello" && method === "GET") return json({
      protocol: 1, serverTime, maxRecordBytes: MAX_RECORD_BYTES, maxBlobBytes: MAX_BLOB_BYTES, maxBatchSize: MAX_BATCH_SIZE,
    });

    const parts = pathname.split("/");
    if (parts[1] !== "v1" || parts[2] !== "vaults") throw notFound();
    const [, , , id, resource, identifier, ek] = parts;
    if (!id || !VAULT_ID.test(id)) throw badRequest();
    const key = { id, authHash: await requestHash(request) };
    if (resource === "records" && (!identifier || !COLLECTIONS.has(identifier) || !ek || !OPAQUE_ID.test(ek))) {
      throw badRequest();
    }
    if (resource === "blobs" && (!identifier || !OPAQUE_ID.test(identifier))) throw badRequest();
    const isVaultDelete = parts.length === 4 && method === "DELETE";
    const initial = await store.getVault(id);
    if (initial) {
      if (!sameHash(initial.auth_hash, key.authHash)) throw unauthorized();
      if (initial.wiping && !isVaultDelete) throw busy();
    }
    const checkAccess = async () => {
      const vault = await store.getVault(id);
      if (!vault) throw unauthorized();
      return verify(vault, key);
    };
    const charge = async () => {
      if (!initial) await createVault(store, key, serverTime);
      const rate = await store.chargeWrite(key, serverTime);
      if (rate === "unavailable") { await checkAccess(); throw busy(); }
      if (rate === "limited") {
        throw new HttpError(429, "rate_limited", Math.ceil((MINUTE - serverTime % MINUTE) / 1000));
      }
    };

    if (resource === "status" && parts.length === 5 && method === "GET") {
      const vault = initial ? await requireTouched(store, key, serverTime) : null;
      return json({ exists: Boolean(vault), incarnation: vault?.incarnation ?? null, serverTime, nextSeq: vault?.next_seq ?? 0,
        recordCount: vault?.record_count ?? 0, blobBytes: vault?.blob_bytes ?? 0, quota: QUOTA });
    }
    if (resource === "changes" && parts.length === 5 && method === "GET") {
      const since = queryInt(searchParams, "since", 0, 0, Number.MAX_SAFE_INTEGER);
      const limit = queryInt(searchParams, "limit", MAX_BATCH_SIZE, 1, MAX_BATCH_SIZE);
      if (!initial) return json({ exists: false, incarnation: null, changes: [], nextSeq: 0, hasMore: false, serverTime });
      const page = await store.readChanges(key, since, limit, serverTime);
      if (!page) { await checkAccess(); throw busy(); }
      const hasMore = page.rows.length > limit;
      const rows = page.rows.slice(0, limit);
      const nextSeq = rows.at(-1)?.seq ?? Math.max(since, page.vault.next_seq);
      return jsonList(`{"exists":true,"incarnation":${JSON.stringify(page.vault.incarnation)},"changes":[`,
        rows.map(row => ({ coll: row.coll, ek: row.ek, ...envelope(row) })),
        `],"nextSeq":${nextSeq},"hasMore":${hasMore},"serverTime":${serverTime}}`);
    }
    const batch = resource === "records:batch" && parts.length === 5 && method === "POST";
    if (batch || (resource === "records" && parts.length === 7 && identifier && ek && (method === "PUT" || method === "DELETE"))) {
      // Throttle authenticated attempts before reading large bodies. A
      // malformed request must not claim a previously unregistered vault.
      if (initial) await charge();
      const body = await readJson(request, batch ? MAX_BATCH_BODY_BYTES : MAX_RECORD_BYTES + 4096);
      let items: RecordInput[];
      if (batch) {
        if (!isObject(body) || !Array.isArray(body.items) || body.items.length < 1 || body.items.length > MAX_BATCH_SIZE) {
          throw badRequest();
        }
        items = body.items.map(raw => itemInput(raw));
        if (new Set(items.map(item => `${item.coll}/${item.ek}`)).size !== items.length) throw badRequest();
      } else {
        items = [itemInput(body, { coll: identifier!, ek: ek!, tombstone: method === "DELETE" })];
      }
      const expectedIncarnation = (batch || identifier === "lease") && isObject(body) ? body.expectedIncarnation : undefined;
      if (expectedIncarnation !== undefined && !isLabel(expectedIncarnation)) throw badRequest();
      const staleIncarnation = () => batch ? new Response(JSON.stringify({ error: "vault_reset" }), { status: 409, headers: { "Content-Type": "application/json" } })
        : json({ ok: false, conflict: null, serverTime }, 409);
      if (expectedIncarnation !== undefined && initial?.incarnation !== expectedIncarnation) return staleIncarnation();
      const writeTime = lockTime();
      if (!initial) await charge();
      const write = await store.writeRecords(key, items, writeTime, expectedIncarnation);
      if (!write) {
        if (expectedIncarnation !== undefined) {
          const current = await store.getVault(id);
          if (!current || verify(current, key).incarnation !== expectedIncarnation) return staleIncarnation();
        }
        await checkAccess();
        throw busy();
      }
      if (batch) return jsonList(`{"serverTime":${writeTime},"incarnation":${JSON.stringify(write.incarnation)},"results":[`, write.results, "]}");
      const result = write.results[0]!;
      const leaseMetadata = identifier === "lease" ? { incarnation: write.incarnation } : {};
      return json({ ...result, serverTime: writeTime, ...leaseMetadata }, result.ok ? 200 : 409);
    }

    if (resource === "blobs" && parts.length === 6 && identifier) {
      if (method === "PUT") {
        if (initial) await charge();
        const data = await boundedBody(request, MAX_BLOB_BYTES).arrayBuffer();
        if (!data.byteLength) throw badRequest();
        if (!initial) await charge();
        const lock = await takeLock(store, key, "blob", lockTime, checkAccess);
        try {
          const sizeBytes = await putBlob(store, bucket, lock, await checkAccess(), identifier, data, serverTime);
          return json({ ok: true, sizeBytes, serverTime });
        } finally { await store.unlock(lock); }
      }
      if (!initial) throw unauthorized();
      if (method === "HEAD" || method === "GET") {
        const vault = await requireTouched(store, key, serverTime);
        const indexed = await store.getBlob(id, identifier);
        if (!indexed) throw notFound();
        const path = blobKey(id, identifier);
        const object = method === "HEAD"
          ? await bucket.head(path).then(head => head && { size: head.size, body: null })
          : await bucket.get(path);
        const stream = object?.body ?? null;
        let serve = false;
        try {
          // A wipe/recreation could have happened during the R2 read. Never
          // return a new vault's bytes for a read scoped to the old incarnation.
          if ((await checkAccess()).incarnation !== vault.incarnation) throw unauthorized();
          if (!object || object.size !== indexed.size_bytes) throw notFound();
          serve = true;
          return new Response(stream, { headers: {
            "Content-Type": "application/octet-stream", "Content-Length": String(object.size),
          } });
        } finally {
          if (!serve && stream) await stream.cancel().catch(() => {});
        }
      }
      if (method === "DELETE") {
        await charge();
        const lock = await takeLock(store, key, "blob", lockTime, checkAccess);
        try {
          await requireTouched(store, key, serverTime);
          const deleted = await deleteBlob(store, bucket, lock, identifier);
          return json({ ok: true, deleted, serverTime });
        } finally { await store.unlock(lock); }
      }
    }
    if (parts.length === 4 && method === "DELETE") {
      if (!initial) throw unauthorized();
      const checkWipeAccess = async () => {
        const vault = await store.getVault(id);
        if (!vault || !sameHash(vault.auth_hash, key.authHash)) throw unauthorized();
        return vault;
      };
      const lock = await takeLock(store, key, "wipe", lockTime, checkWipeAccess);
      try { await wipe(store, bucket, lock); } finally { await store.unlock(lock); }
      return json({ ok: true, deleted: true, serverTime });
    }
    throw notFound();
  }

  let response: Response;
  try {
    response = await route();
  } catch (error) {
    // Do not log storage errors (D1/R2 metadata may contain query arguments).
    const safe = error instanceof HttpError ? error : new HttpError(500, "internal_error");
    response = json({ error: safe.code }, safe.status);
    if (safe.retryAfter !== undefined) response.headers.set("Retry-After", String(safe.retryAfter));
    if (safe.status === 401) response.headers.set("WWW-Authenticate", "Bearer");
  }
  for (const [header, value] of Object.entries(HEADERS)) response.headers.set(header, value);
  if (request.method === "HEAD" && response.body) {
    await response.body.cancel();
    return new Response(null, { status: response.status, headers: response.headers });
  }
  return response;
}
