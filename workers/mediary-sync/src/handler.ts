import { OPAQUE_ID, requestHash, sameHash } from "./auth.js";
import { blobKey, deleteBlob, putBlob, requireTouched, takeLock, wipe } from "./blobs.js";
import {
  COLLECTIONS, MAX_RECORDS, MAX_BLOB_BYTES, MAX_BATCH_BODY_BYTES, MAX_BATCH_SIZE, MAX_DEVICES, MAX_RECORD_BYTES,
  MAX_VAULT_BLOB_BYTES, MINUTE, HttpError, busy, deviceEvicted, devicePresence, deviceUnregistered, envelope, notVaultOwner,
  paymentRequired, unauthorized,
  type BlobBucket, type RecordInput, type SyncStore, type Vault, type VaultKey,
} from "./store.js";

const VAULT_ID = /^[0-9a-hjkmnp-tv-z]{26}$/;
const CIPHERTEXT = /^[A-Za-z0-9_-]+$/;
const QUOTA = { maxRecords: MAX_RECORDS, maxBlobBytes: MAX_VAULT_BLOB_BYTES };
export const HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, PUT, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Mediary-Device",
  "Access-Control-Expose-Headers": "Retry-After, X-Mediary-Sync-Error",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

const badRequest = () => new HttpError(400, "bad_request");
const conflict = () => new HttpError(409, "conflict");
const tooLarge = () => new HttpError(413, "too_large");
const notFound = () => new HttpError(404, "not_found");
const json = (value: object, status = 200) => Response.json(value, { status });

// Keep peak response memory bounded when a page contains many large envelopes.
export function jsonList(before: string, entries: Iterable<object>, after: string): Response {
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

export function boundedBody(request: Request, max: number): Response {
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

export async function readJson(request: Request, maxBytes: number, allowEmpty = false): Promise<unknown> {
  // Never buffer an unbounded request body inside a 128 MiB Worker isolate.
  if (allowEmpty && !request.body) return {};
  const text = await boundedBody(request, maxBytes).text();
  if (allowEmpty && !text) return {};
  try { return JSON.parse(text) as unknown; } catch { throw badRequest(); }
}

function deviceHeader(request: Request): string | undefined {
  const value = request.headers.get("X-Mediary-Device");
  if (value === null) return undefined;
  if (!OPAQUE_ID.test(value)) throw badRequest();
  return value;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLabel(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 64;
}

export function itemInput(raw: unknown, path?: { coll: string; ek: string; tombstone: boolean }): RecordInput {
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

export function queryInt(params: URLSearchParams, key: string, fallback: number, min: number, max: number): number {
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
  if (vault.managed || !sameHash(vault.auth_hash, key.authHash)) throw unauthorized();
  if (vault.wiping) throw busy();
  return vault;
}

async function createVault(store: SyncStore, key: VaultKey, serverTime: number) {
  const vault = await store.createVault(key, serverTime);
  if (!vault) throw new HttpError(503, "at_capacity");
  return verify(vault, key);
}

type EntitlementOp = "create_vault" | "claim_device";
export interface SyncOptions {
  entitlement?: (input: { vaultId: string; op: EntitlementOp }) => Promise<"ok" | "payment_required">;
  requireDeviceHeader?: boolean;
  requestStartedAt?: number;
}

export async function handleSync(
  request: Request, store: SyncStore, bucket: BlobBucket, time?: number, options?: SyncOptions,
): Promise<Response> {
  const serverTime = time ?? options?.requestStartedAt ?? Date.now();
  // A body may take a long time to arrive. Start the lock clock when acquiring it.
  const lockTime = time === undefined ? () => Math.max(serverTime, Date.now()) : () => serverTime;
  async function route(): Promise<Response> {
    const { method } = request;
    const { pathname, searchParams } = new URL(request.url);
    if (method === "OPTIONS") return new Response(null, { status: 204 });
    if (pathname === "/v1/hello" && method === "GET") return json({
      protocol: 1, serverTime, maxRecordBytes: MAX_RECORD_BYTES, maxBlobBytes: MAX_BLOB_BYTES, maxBatchSize: MAX_BATCH_SIZE,
      features: ["devices-v1"], maxDevices: MAX_DEVICES,
    });

    if (pathname === "/v1/links/collect" && method === "POST") {
      const body = await readJson(request, 256);
      if (!isObject(body) || typeof body.id !== "string" || !/^[a-f0-9]{64}$/.test(body.id)) throw badRequest();
      // A single-use ciphertext. Only the requesting computer has the private key.
      return json({ sealed: await store.collectLink(body.id, lockTime()) });
    }
    const parts = pathname.split("/");
    if (parts[1] !== "v1" || parts[2] !== "vaults") throw notFound();
    const [, , , id, resource, identifier, ek] = parts;
    if (!id || !VAULT_ID.test(id)) throw badRequest();
    const isOffer = resource === "links" && parts.length === 5 && method === "POST";
    const isHandoff = resource === "handoff" && parts.length === 5 && method === "POST";
    const isVaultDelete = parts.length === 4 && method === "DELETE";
    const isRead = parts.length === 5 && method === "GET" && (resource === "status" || resource === "changes" || resource === "devices");
    const isDeviceWrite = resource === "devices" && parts.length === 6 && (method === "PUT" || method === "DELETE");
    const batch = resource === "records:batch" && parts.length === 5 && method === "POST";
    const isRecordWrite = resource === "records" && parts.length === 7 && (method === "PUT" || method === "DELETE");
    const isBlob = resource === "blobs" && parts.length === 6 && (method === "GET" || method === "HEAD" || method === "PUT" || method === "DELETE");
    if (!(isOffer || isHandoff || isVaultDelete || isRead || isDeviceWrite || batch || isRecordWrite || isBlob)) throw notFound();
    if (isRecordWrite && (!identifier || !COLLECTIONS.has(identifier) || !ek || !OPAQUE_ID.test(ek))) throw badRequest();
    if ((isBlob || isDeviceWrite) && (!identifier || !OPAQUE_ID.test(identifier))) throw badRequest();
    const key = { id, authHash: await requestHash(request) };
    const initial = await store.getVault(id);
    if (initial) {
      if (initial.managed || !sameHash(initial.auth_hash, key.authHash)) throw unauthorized();
      if (initial.wiping && !isVaultDelete) throw busy();
    }
    const callerSlot = deviceHeader(request);
    const checkAccess = async () => {
      const vault = await store.getVault(id);
      if (!vault) throw unauthorized();
      return verify(vault, key);
    };
    const checkEntitlement = async (op: EntitlementOp) => {
      if (await options?.entitlement?.({ vaultId: id, op }) === "payment_required") throw paymentRequired();
    };
    const ensureVault = async (op?: "claim_device") => {
      if (!initial) await checkEntitlement("create_vault");
      if (op) await checkEntitlement(op);
      if (!initial) await createVault(store, key, serverTime);
    };
    const requireDeviceAccess = async (write: boolean) => {
      if (callerSlot && initial && await store.isDeviceEvicted(id, callerSlot)) throw deviceEvicted();
      if (write && options?.requireDeviceHeader) {
        if (!callerSlot) throw badRequest();
        if (!initial || !await store.isDeviceLive(id, callerSlot)) throw deviceUnregistered();
      }
    };
    const charge = async () => {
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
      if (!initial) return json({ exists: false, incarnation: null, changes: [], nextSeq: 0, hasMore: false, serverTime,
        ...(callerSlot ? { device: "unknown", devices: [] } : {}) });
      const page = await store.readChanges(key, since, limit, serverTime, callerSlot);
      if (!page) { await checkAccess(); throw busy(); }
      const hasMore = page.rows.length > limit;
      const rows = page.rows.slice(0, limit);
      const nextSeq = rows.at(-1)?.seq ?? Math.max(since, page.vault.next_seq);
      let presence = "";
      if (callerSlot) {
        const devices = page.devices ?? [];
        const caller = devices.find(row => row.slot === callerSlot);
        const device = !caller ? "unknown" : caller.evicted_at === null ? "live" : "evicted";
        presence = `,"device":${JSON.stringify(device)},"devices":${JSON.stringify(devices.map(devicePresence))}`;
      }
      return jsonList(`{"exists":true,"incarnation":${JSON.stringify(page.vault.incarnation)},"changes":[`,
        rows.map(row => ({ coll: row.coll, ek: row.ek, ...envelope(row) })),
        `],"nextSeq":${nextSeq},"hasMore":${hasMore},"serverTime":${serverTime}${presence}}`);
    }
    if (resource === "devices" && parts.length === 5 && method === "GET") {
      const devices = initial ? await store.listDevices(key, serverTime) : [];
      if (!devices) { await checkAccess(); throw busy(); }
      return json({ serverTime, maxDevices: MAX_DEVICES, devices: devices.map(devicePresence) });
    }
    if (isDeviceWrite && identifier) {
      if (method === "DELETE") {
        if (!callerSlot) throw badRequest();
        if (!initial) throw unauthorized();
        const isPeerEviction = identifier !== callerSlot;
        if (isPeerEviction) {
          await requireDeviceAccess(true);
          if (initial.owner_slot !== callerSlot) throw notVaultOwner();
        }
        await charge();
        if (!await store.evictDevice(key, identifier, serverTime, callerSlot, initial.incarnation)) {
          if ((await checkAccess()).incarnation !== initial.incarnation) throw conflict();
          if (isPeerEviction) throw notVaultOwner();
          throw busy();
        }
        return json({ ok: true, evicted: true, serverTime });
      }
      const body = await readJson(request, 4096, true);
      if (!isObject(body)) throw badRequest();
      const { expectedIncarnation } = body;
      if (expectedIncarnation !== undefined && !isLabel(expectedIncarnation)) throw badRequest();
      if (expectedIncarnation !== undefined && initial?.incarnation !== expectedIncarnation) throw conflict();
      await ensureVault("claim_device");
      await charge();
      const claim = await store.claimDevice(key, identifier, serverTime, expectedIncarnation);
      if (!claim) {
        if (expectedIncarnation !== undefined) {
          const current = await store.getVault(id);
          if (!current || verify(current, key).incarnation !== expectedIncarnation) throw conflict();
        }
        await checkAccess();
        throw busy();
      }
      return json({ ok: true, device: devicePresence(claim.device), liveCount: claim.liveCount, maxDevices: MAX_DEVICES,
        incarnation: claim.incarnation, serverTime });
    }
    if (isOffer) {
      if (!initial || !callerSlot || callerSlot !== initial.owner_slot) throw notVaultOwner();
      await requireDeviceAccess(true);
      await charge();
      const body = await readJson(request, 1024);
      if (!isObject(body)) throw badRequest();
      const { id: link, sealed, expiresAt, expectedIncarnation } = body;
      const now = lockTime();
      if (typeof link !== "string" || !/^[a-f0-9]{64}$/.test(link) || typeof sealed !== "string" ||
          !CIPHERTEXT.test(sealed) || sealed.length > 384 || typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) ||
          expiresAt <= now || expiresAt > now + 2 * MINUTE + 5000 || !isLabel(expectedIncarnation)) throw badRequest();
      if (!await store.offerLink(key, callerSlot, expectedIncarnation, link, sealed, expiresAt)) throw notVaultOwner();
      return json({ ok: true });
    }
    if (isHandoff) {
      if (!initial || !callerSlot) throw unauthorized();
      await requireDeviceAccess(true);
      await charge();
      const body = await readJson(request, MAX_RECORD_BYTES + 4096);
      if (!isObject(body)) throw badRequest();
      const { previousSlot, nextSlot, expectedIncarnation } = body;
      const record = itemInput(body.record);
      if (!isLabel(expectedIncarnation) || !isLabel(previousSlot) || !isLabel(nextSlot) ||
          !OPAQUE_ID.test(previousSlot) || !OPAQUE_ID.test(nextSlot) || previousSlot === nextSlot ||
          record.coll !== "lease" || record.deleted || record.expectedRev < 1) throw badRequest();
      if (initial.incarnation !== expectedIncarnation) throw new HttpError(409, "vault_reset");
      if (callerSlot !== previousSlot && callerSlot !== nextSlot) throw notVaultOwner();
      const now = lockTime();
      const result = await store.handoff(key, { record, previousSlot, nextSlot, caller: callerSlot, expectedIncarnation, now });
      if (!result) throw new HttpError(409, "assignment_changed");
      return json({ ok: true, ...result, incarnation: expectedIncarnation, serverTime: now });
    }
    if (batch || isRecordWrite) {
      await requireDeviceAccess(true);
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
      if (!initial) { await ensureVault(); await charge(); }
      const initialize = !batch && isObject(body) && body.initializeCinema === true;
      if (initialize && (identifier !== "lease" || items[0]!.deleted || items[0]!.expectedRev !== 0 || !callerSlot)) throw badRequest();
      const ownerOnly = initialize || (batch && isObject(body) && body.requireCinemaOwner === true);
      if (ownerOnly && !callerSlot) throw badRequest();
      const write = await store.writeRecords(key, items, writeTime, expectedIncarnation,
        ownerOnly ? { slot: callerSlot!, initialize } : undefined);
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

    if (isBlob && identifier) {
      await requireDeviceAccess(method === "PUT" || method === "DELETE");
      if (method === "PUT") {
        if (initial) await charge();
        const data = await boundedBody(request, MAX_BLOB_BYTES).arrayBuffer();
        if (!data.byteLength) throw badRequest();
        if (!initial) { await ensureVault(); await charge(); }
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
    if (isVaultDelete) {
      if (!initial) throw unauthorized();
      const checkWipeAccess = async () => {
        const vault = await store.getVault(id);
        if (!vault || vault.managed || !sameHash(vault.auth_hash, key.authHash)) throw unauthorized();
        return vault;
      };
      const checkOwner = (vault: Vault) => {
        if (vault.incarnation !== initial.incarnation) throw conflict();
        if (vault.owner_slot && (options?.requireDeviceHeader || callerSlot) && vault.owner_slot !== callerSlot) throw notVaultOwner();
      };
      checkOwner(initial);
      if (initial.owner_slot && callerSlot) await requireDeviceAccess(true);
      const lock = await takeLock(store, key, "wipe", lockTime, checkWipeAccess);
      try {
        // The lock fences a concurrent handoff while this request checks the
        // owner again. Maintenance can still finish a previously started wipe.
        checkOwner(await checkWipeAccess());
        await wipe(store, bucket, lock);
      } finally { await store.unlock(lock); }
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
    response.headers.set("X-Mediary-Sync-Error", safe.code);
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
