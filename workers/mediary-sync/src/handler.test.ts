import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { deriveBlobId, deriveCinemaKeys, openSyncBlob, sealSyncBlob, sha256Hex } from "../../../packages/workflow/src/sync/index.js";
import { handleSync } from "./handler.js";
import worker from "./index.js";
import { DAY, EVICTED_SLOT_RETENTION_MS, MAX_BLOB_BYTES, MAX_RECORD_BYTES, MINUTE, STALE_LOCK_MS } from "./store.js";
import { blobPath, devicePath, encodeId, fixture, item, now, otherToken, otherVault, recordPath, schema, token, vaultId } from "./test-fixture.js";

let f: ReturnType<typeof fixture>;
beforeEach(() => { f = fixture(); });
afterEach(() => f.close());
const put = (i = 1) => f.call("PUT", recordPath(i), { json: item(i) });
const upload = (i = 1, body: BodyInit = Uint8Array.of(7, 42)) => f.call("PUT", blobPath(i), { body });
const key = (i = 1) => `${vaultId}/${encodeId(i)}`;

it.each(["test", "prod"] as const)("blocks v1 provisioning in %s but keeps existing v1 vaults writable", async mode => {
  const env = { DB: f.db, BLOBS: f.bucket };
  const hosted = { ...env, MEDIARY_SYNC_ENV: mode };
  const request = (path: string, body?: string, method = "PUT") => new Request(`https://local.test/v1/vaults/${vaultId}${path}`, {
    method, headers: { Authorization: "Bearer " + token, "X-Mediary-Device": encodeId(1) },
    ...(body === undefined ? {} : { body }),
  });
  const before = f.snapshot();
  // Even before the legacy device-header rollout, no first write may provision a vault.
  const legacy = { ...hosted, MEDIARY_SYNC_REQUIRE_DEVICE: "0" };
  for (const [first, bindings] of [[request(devicePath()), hosted], [request(recordPath(), JSON.stringify(item())), legacy],
    [request("/records:batch", JSON.stringify({ items: [item()] }), "POST"), legacy], [request(blobPath(), "blob"), legacy]] as const) {
    const denied = await worker.fetch(first, bindings);
    expect(denied.status).toBe(402);
    expect(await denied.json()).toEqual({ error: "payment_required" });
  }
  expect(f.snapshot()).toEqual(before);
  expect(f.bucket.calls).toBe(0);

  expect((await worker.fetch(request(devicePath()), env)).status).toBe(200);
  expect((await worker.fetch(request(devicePath(2)), hosted)).status).toBe(200);
  expect((await worker.fetch(request(recordPath(), JSON.stringify(item())), hosted)).status).toBe(200);
  const read = await worker.fetch(new Request(`https://local.test/v1/vaults/${vaultId}/changes`, {
    headers: { Authorization: "Bearer " + token },
  }), hosted);
  expect(await read.json()).toMatchObject({ exists: true, changes: [{ ek: encodeId(1) }] });
});

it("serves hello and preflight with no-store and nosniff, without storage side effects", async () => {
  const hello = await f.call("GET", "/v1/hello", { token: null });
  expect(await hello.json()).toEqual({ protocol: 1, serverTime: now, maxRecordBytes: 262144, maxBlobBytes: 20_971_584,
    maxBatchSize: 200, features: ["devices-v1"], maxDevices: 5 });
  const preflight = await f.call("OPTIONS", blobPath(), { token: null });
  const badAuth = await f.call("GET", "/status", { token: null });
  expect(preflight.status).toBe(204);
  expect(badAuth.status).toBe(401);
  for (const res of [hello, preflight, badAuth]) {
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Access-Control-Allow-Headers")).toBe("Authorization, Content-Type, X-Mediary-Device");
    expect(res.headers.get("Access-Control-Expose-Headers")).toBe("Retry-After, X-Mediary-Sync-Error");
  }
  expect(f.snapshot().vaults).toEqual([]);
});

it("returns exact empty vault shapes without creating storage", async () => {
  expect(await (await f.call("GET", "/status")).json()).toEqual({ exists: false, incarnation: null, serverTime: now,
    nextSeq: 0, recordCount: 0, blobBytes: 0, quota: { maxRecords: 50000, maxBlobBytes: 536870912 } });
  expect(await (await f.call("GET", "/changes?since=123")).json()).toEqual({ exists: false, incarnation: null, changes: [],
    nextSeq: 0, hasMore: false, serverTime: now });
  expect(await (await f.call("GET", "/changes?since=123", { deviceSlot: encodeId(1) })).json()).toEqual({
    exists: false, incarnation: null, changes: [], nextSeq: 0, hasMore: false, serverTime: now, device: "unknown", devices: [],
  });
  expect(await (await f.call("GET", "/devices")).json()).toEqual({ serverTime: now, maxDevices: 5, devices: [] });
  expect((await f.call("DELETE", "")).status).toBe(401);
  expect((await f.call("DELETE", devicePath(), { deviceSlot: encodeId(1) })).status).toBe(401);
  expect((await f.call("HEAD", blobPath())).status).toBe(401);
  expect(f.snapshot().vaults).toEqual([]);
  expect(f.snapshot().device_slots).toEqual([]);
});

it("rejects unknown route shapes before auth or a vault lookup", async () => {
  const lookup = vi.spyOn(f.store, "getVault");
  for (const [method, path] of [["GET", "/unknown"], ["POST", "/status"], ["GET", "/changes/extra"],
    ["PUT", "/devices"], ["GET", recordPath()], ["POST", `${blobPath()}/extra`], ["GET", ""]] as const) {
    for (const headers of [undefined, { Authorization: `Bearer ${token}` }]) {
      const request = new Request(`https://sync.example/v1/vaults/${vaultId}${path}`, { method, ...(headers ? { headers } : {}) });
      expect((await handleSync(request, f.store, f.bucket)).status).toBe(404);
    }
  }
  expect(lookup).not.toHaveBeenCalled();
});

it("rejects malformed IDs, tokens, query parameters and write envelopes", async () => {
  for (const id of ["a".repeat(25), "A".repeat(26), "i".repeat(26), "o".repeat(26), "u".repeat(26), "l".repeat(26)]) {
    expect((await f.call("GET", "/status", { vaultId: id })).status).toBe(400);
  }
  for (const bad of ["", token + "=", token + "A", "a/".repeat(21) + "a"]) {
    expect((await f.call("GET", "/status", { token: bad })).status).toBe(401);
  }
  for (const query of ["since=-1", "since=1.5", "since=1e2", "since=9007199254740992", "limit=0", "limit=201", "limit=", "limit=1&limit=2"]) {
    expect((await f.call("GET", `/changes?${query}`)).status).toBe(400);
  }
  for (const path of ["/records/unknown/" + encodeId(1), "/records/title/x", "/blobs/x"]) {
    expect((await f.call("PUT", path, { json: item() })).status).toBe(400);
  }
  for (const json of [{ items: [] }, { items: Array(201).fill(item()) }, { items: [item(), item()] },
    { items: [item(1, { ct: "invalid=" })] }, { items: [item(1, { device: "" })] },
    { items: [item(1, { hlc: "h".repeat(65) })] }, { items: [item(1, { expectedRev: 0.5 })] }]) {
    expect((await f.call("POST", "/records:batch", { json })).status).toBe(400);
  }
  expect((await f.call("PUT", recordPath(), { json: { ...item(), deleted: 1 } })).status).toBe(400);
  expect((await f.call("PUT", recordPath(), { body: "{" })).status).toBe(400);
  expect((await f.call("PUT", recordPath(), { json: item(1, { ct: "A".repeat(MAX_RECORD_BYTES + 1) }) })).status).toBe(413);
  expect((await f.call("PUT", recordPath(), { json: item(1, { ct: "A".repeat(MAX_RECORD_BYTES) }) })).status).toBe(200);
});

it("handles mixed batch results, absent conflicts, PUT conflicts and authenticated DELETE tombstones", async () => {
  const results = await f.call("POST", "/records:batch", { json: { items: [item(1), item(2, { expectedRev: 4 }), item(3)] } });
  expect(await results.json()).toEqual({ serverTime: now, incarnation: expect.any(String), results: [{ ok: true, rev: 1, seq: 1 },
    { ok: false, conflict: null }, { ok: true, rev: 1, seq: 2 }] });
  const conflict = await put();
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toEqual({ ok: false, conflict: { rev: 1, seq: 1, deleted: false,
    hlc: "clock", device: "device", ct: "eA" }, serverTime: now });
  expect(await (await f.call("DELETE", recordPath(), { json: { expectedRev: 1, hlc: "clock2", device: "other", ct: "dA" } })).json())
    .toEqual({ ok: true, rev: 2, seq: 3, serverTime: now });
  const { incarnation } = await (await f.call("GET", "/status")).json();
  expect(await (await f.call("GET", "/changes")).json()).toEqual({ exists: true, incarnation, changes: [
    { coll: "title", ek: encodeId(3), rev: 1, seq: 2, deleted: false, hlc: "clock", device: "device", ct: "eA" },
    { coll: "title", ek: encodeId(1), rev: 2, seq: 3, deleted: true, hlc: "clock2", device: "other", ct: "dA" },
  ], nextSeq: 3, hasMore: false, serverTime: now });
  expect(await (await f.call("GET", "/changes?since=50")).json()).toMatchObject({ changes: [], nextSeq: 50, hasMore: false });
});

it("serializes two concurrent first writers using different auth tokens", async () => {
  const responses = await Promise.all([put(), f.call("PUT", recordPath(2), { token: otherToken, json: item(2) })]);
  expect(responses.map(r => r.status).sort()).toEqual([200, 401]);
  const winner = responses[0]?.ok ? token : otherToken;
  expect(f.snapshot().vaults).toMatchObject([{ auth_hash: createHash("sha256").update(winner).digest("hex"), next_seq: 1, record_count: 1 }]);
  expect(f.snapshot().rate_limits).toMatchObject([{ write_count: 1 }]);
});

it("uses the exact fixed-window rate limit and rounds Retry-After up", async () => {
  expect((await put()).status).toBe(200);
  f.sql.prepare("UPDATE rate_limits SET write_count = 119").run();
  expect((await put(2)).status).toBe(200);
  expect((await f.call("PUT", recordPath(3), { token: otherToken, json: item(3) })).status).toBe(401);
  const limited = await f.call("PUT", recordPath(3), { json: item(3), time: now + 59_001 });
  expect(limited.status).toBe(429);
  expect(limited.headers.get("Retry-After")).toBe("1");
  expect(f.snapshot().rate_limits).toMatchObject([{ write_count: 120 }]);
  expect((await f.call("PUT", recordPath(3), { json: item(3), time: now + MINUTE })).status).toBe(200);
});

it("charges blob deletes, including misses, but lets a rate-limited vault wipe", async () => {
  await upload();
  f.sql.exec("UPDATE rate_limits SET write_count = 119");
  expect(await (await f.call("DELETE", blobPath(2))).json()).toMatchObject({ ok: true, deleted: false });
  expect(f.snapshot().rate_limits).toMatchObject([{ write_count: 120 }]);
  const limited = await f.call("DELETE", blobPath());
  expect(limited.status).toBe(429);
  expect(limited.headers.get("Retry-After")).toBe("60");
  expect(f.bucket.objects.has(key())).toBe(true);
  expect(f.snapshot().vault_locks).toEqual([]);
  expect((await f.call("DELETE", "")).status).toBe(200);
  expect(f.bucket.objects.size).toBe(0);
});

it("returns a stable UUIDv4 incarnation per vault and assigns a different one after recreation", async () => {
  await put();
  const { incarnation } = await (await f.call("GET", "/status")).json();
  expect(incarnation).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(await (await f.call("GET", "/changes")).json()).toMatchObject({ incarnation });
  expect((await f.call("DELETE", "")).status).toBe(200);
  expect(await (await f.call("GET", "/changes")).json()).toMatchObject({ exists: false, incarnation: null });
  await upload();
  const status = await (await f.call("GET", "/status")).json();
  expect(status.incarnation).not.toBe(incarnation);
  expect(await (await f.call("GET", "/changes")).json()).toMatchObject({ incarnation: status.incarnation });
});

it("checks lease incarnation inside the CAS transaction even if recreation follows request authentication", async () => {
  const path = `/records/lease/${encodeId(1)}`;
  const acquisition = await f.call("PUT", path, { json: item() });
  const { incarnation } = await acquisition.json();
  expect(acquisition.status).toBe(200);
  expect(await (await f.call("GET", "/status")).json()).toMatchObject({ incarnation });
  const store = { ...f.store, async writeRecords(...args: Parameters<typeof f.store.writeRecords>) {
    expect((await f.call("DELETE", "")).status).toBe(200);
    expect(await (await f.call("PUT", path, { json: item() })).json()).toMatchObject({ ok: true, rev: 1 });
    return f.store.writeRecords(...args);
  } };
  const release = new Request(`https://sync.example/v1/vaults/${vaultId}${path}`, {
    method: "PUT", headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ ...item(1, { deleted: true, expectedRev: 1 }), expectedIncarnation: incarnation }),
  });
  expect((await handleSync(release, store, f.bucket, now)).status).toBe(409);
  expect(f.snapshot().records).toMatchObject([{ rev: 1, deleted: 0 }]);
});

it("enforces the 50,000 vault cap without denying an existing vault", async () => {
  await put();
  f.sql.exec(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x < 49999)
    INSERT INTO vaults (id, auth_hash, created_at, last_seen_at) SELECT x, 'test', 0, 0 FROM n`);
  const full = await f.call("PUT", recordPath(), { vaultId: otherVault, json: item() });
  expect(full.status).toBe(503);
  expect(await full.json()).toEqual({ error: "at_capacity" });
  expect((await put(2)).status).toBe(200);
});

it("permits updates at quota and atomically rejects a batch that would exceed quota", async () => {
  await put();
  f.sql.exec("UPDATE vaults SET record_count = 50000");
  const update = item(1, { expectedRev: 1 });
  const full = await f.call("POST", "/records:batch", { json: { items: [update, item(2)] } });
  expect(full.status).toBe(507);
  expect(await full.json()).toEqual({ error: "mailbox_full" });
  expect(f.snapshot().records).toMatchObject([{ rev: 1, seq: 1 }]);
  expect((await f.call("PUT", recordPath(), { json: update })).status).toBe(200);
  expect(f.snapshot().vaults).toMatchObject([{ next_seq: 2, record_count: 50000 }]);
});

it("supports a full 200-item batch and reads across internal D1 page splits", async () => {
  const items = Array.from({ length: 200 }, (_, i) => item(i));
  expect((await f.call("POST", "/records:batch", { json: { items } })).status).toBe(200);
  expect((await put(201)).status).toBe(200);
  const first = await (await f.call("GET", "/changes")).json();
  expect(first.changes.map((r: { seq: number }) => r.seq)).toEqual(items.map((_, i) => i + 1));
  expect(first).toMatchObject({ nextSeq: 200, hasMore: true });
  expect(await (await f.call("GET", "/changes?since=200")).json()).toMatchObject({ nextSeq: 201, hasMore: false });
});

it("validates binary size, serves GET/HEAD, and refuses quota overflow before R2 put", async () => {
  expect((await upload(1, new Uint8Array())).status).toBe(400);
  expect((await upload(1, new Uint8Array(MAX_BLOB_BYTES + 1))).status).toBe(413);
  expect(f.bucket.calls).toBe(0);
  expect((await upload()).status).toBe(200);
  const head = await f.call("HEAD", blobPath());
  expect(head.status).toBe(200);
  expect(head.headers.get("Content-Length")).toBe("2");
  expect(await head.text()).toBe("");
  const get = await f.call("GET", blobPath());
  expect(get.headers.get("Content-Type")).toBe("application/octet-stream");
  expect([...new Uint8Array(await get.arrayBuffer())]).toEqual([7, 42]);
  const calls = f.bucket.calls;
  f.sql.exec("UPDATE vaults SET blob_bytes = 536870911");
  expect((await upload(2)).status).toBe(507);
  expect(f.bucket.calls).toBe(calls);
  expect((await upload(2, Uint8Array.of(1))).status).toBe(200);
  expect(f.snapshot().vaults).toMatchObject([{ blob_bytes: 536870912 }]);
});

it("round-trips a sealed 15 MiB subtitle through the blind mailbox", async () => {
  const keys = await deriveCinemaKeys(new Uint8Array(32));
  const bytes = new Uint8Array(15 * 1024 * 1024).fill(42);
  const hash = await sha256Hex(bytes);
  const blobId = await deriveBlobId(keys.kId, hash);
  const sealed = await sealSyncBlob(keys, blobId, bytes);
  const opts = { vaultId: keys.vaultId, token: crypto.randomUUID().replaceAll("-", "") + "a".repeat(11) };
  const path = `/blobs/${blobId}`;
  const put = await f.call("PUT", path, { ...opts, body: new Uint8Array(sealed) });
  expect(await put.json()).toMatchObject({ ok: true, sizeBytes: bytes.byteLength + 45 });
  const response = await f.call("GET", path, opts);
  expect(response.status).toBe(200);
  const open = await openSyncBlob(keys, blobId, new Uint8Array(await response.arrayBuffer()), hash);
  expect(open.byteLength).toBe(bytes.byteLength);
  expect(await sha256Hex(open)).toBe(hash);
});

it("starts the production blob lock clock after the slow upload body arrives", async () => {
  await f.call("PUT", devicePath());
  let clock = now;
  const timer = vi.spyOn(Date, "now").mockImplementation(() => clock);
  try {
    const body = new ReadableStream<Uint8Array>({ pull(controller) {
      clock = now + STALE_LOCK_MS;
      controller.enqueue(Uint8Array.of(1));
      controller.close();
    } });
    const init: RequestInit & { duplex: "half" } = {
      method: "PUT", body, duplex: "half", headers: { Authorization: `Bearer ${token}`, "X-Mediary-Device": encodeId(1) },
    };
    const request = new Request(`https://sync.example/v1/vaults/${vaultId}${blobPath()}`, init);
    const put = f.bucket.put.bind(f.bucket);
    const seen: unknown[] = [];
    vi.spyOn(f.bucket, "put").mockImplementationOnce(async (path, data) => {
      seen.push(...f.snapshot().vault_locks!);
      await put(path, data);
    });
    const response = await worker.fetch(request, { DB: f.db, BLOBS: f.bucket });
    expect(await response.json()).toMatchObject({ ok: true, serverTime: now });
    expect(seen).toMatchObject([{ vault_id: vaultId, kind: "blob", acquired_at: now + STALE_LOCK_MS }]);
  } finally { timer.mockRestore(); }
});

it("repairs a missing R2 object without double-counting and compensates a rejected D1 insert", async () => {
  await upload();
  f.bucket.objects.delete(key());
  expect((await f.call("GET", blobPath())).status).toBe(404);
  expect((await upload(1, Uint8Array.of(1))).status).toBe(409);
  expect((await upload()).status).toBe(200);
  expect(f.snapshot().vaults).toMatchObject([{ blob_bytes: 2 }]);
  f.sql.exec(`CREATE TRIGGER faulty BEFORE INSERT ON blobs BEGIN SELECT RAISE(ABORT, 'simulated failure'); END`);
  const failed = await upload(2);
  expect(failed.status).toBe(500);
  expect(await failed.json()).toEqual({ error: "internal_error" });
  expect(f.bucket.objects.has(key(2))).toBe(false);
  expect(f.snapshot().vaults).toMatchObject([{ blob_bytes: 2 }]);
  expect(f.snapshot().vault_locks).toEqual([]);
});

it("serializes blob retries and prevents uploads escaping a concurrent vault wipe", async () => {
  const replies = await Promise.all([upload(), upload(), upload()]);
  expect(replies.map(r => r.status)).toEqual([200, 200, 200]);
  expect(f.snapshot().vaults).toMatchObject([{ blob_bytes: 2 }]);
  const remove = f.bucket.delete.bind(f.bucket);
  let proceed!: () => void;
  let entered!: () => void;
  const barrier = new Promise<void>(resolve => { proceed = resolve; });
  const deleting = new Promise<void>(resolve => { entered = resolve; });
  vi.spyOn(f.bucket, "delete").mockImplementationOnce(async keys => { entered(); await barrier; await remove(keys); });
  const wiping = f.call("DELETE", "");
  await deleting;
  expect((await upload(2)).status).toBe(503);
  expect((await put(2)).status).toBe(503);
  proceed();
  expect((await wiping).status).toBe(200);
  expect(f.bucket.objects.size).toBe(0);
  expect(f.snapshot()).toEqual({ vaults: [], records: [], blobs: [], rate_limits: [], vault_locks: [], device_slots: [] });
});

it.each(["retry", "maintenance"])("fails closed after a partial R2 wipe and resumes immediately via %s", async recovery => {
  for (const i of [1, 2, 3]) expect((await upload(i)).status).toBe(200);
  await put();
  expect((await f.call("PUT", devicePath())).status).toBe(200);
  const remove = f.bucket.delete.bind(f.bucket);
  const failure = vi.spyOn(f.bucket, "delete")
    .mockImplementationOnce(async keys => { await remove(keys); })
    .mockRejectedValueOnce(new Error("R2 unavailable"));
  const failed = await f.call("DELETE", "");
  expect(failed.status).toBe(500);
  expect(await failed.json()).toEqual({ error: "internal_error" });
  expect(f.snapshot().vaults).toMatchObject([{ wiping: 1, record_count: 1, owner_slot: null }]);
  expect(f.snapshot().vault_locks).toEqual([]);
  expect([...f.bucket.objects.keys()]).toEqual([key(3)]);
  for (const response of await Promise.all([f.call("GET", "/status"), f.call("GET", "/changes"), put(2),
    upload(4), f.call("GET", blobPath(3)), f.call("HEAD", blobPath(3)), f.call("DELETE", blobPath(3))])) {
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("1");
  }
  failure.mockRestore();
  if (recovery === "retry") expect((await f.call("DELETE", "")).status).toBe(200);
  else {
    const jobs: Promise<unknown>[] = [];
    worker.scheduled({ scheduledTime: now }, { DB: f.db, BLOBS: f.bucket }, { waitUntil: job => jobs.push(job) });
    await Promise.all(jobs);
  }
  expect(f.bucket.objects.size).toBe(0);
  expect(f.snapshot()).toEqual({ vaults: [], records: [], blobs: [], rate_limits: [], vault_locks: [], device_slots: [] });
});

it("does not reveal a recreated vault's ciphertext to a GET that started before the wipe", async () => {
  await upload();
  const get = f.bucket.get.bind(f.bucket);
  let proceed!: () => void;
  let entered!: () => void;
  const barrier = new Promise<void>(resolve => { proceed = resolve; });
  const reading = new Promise<void>(resolve => { entered = resolve; });
  vi.spyOn(f.bucket, "get").mockImplementationOnce(async path => { entered(); await barrier; return get(path); });
  const oldBearer = f.call("GET", blobPath());
  await reading;
  expect((await f.call("DELETE", "")).status).toBe(200);
  expect((await f.call("PUT", blobPath(), { token: otherToken, body: Uint8Array.of(2, 3) })).status).toBe(200);
  proceed();
  const denied = await oldBearer;
  expect(denied.status).toBe(401);
  expect(await denied.json()).toEqual({ error: "unauthorized" });
});

it("retains the R2 object when D1 committed the blob index but lost its reply", async () => {
  await f.call("PUT", devicePath());
  const binding = f.db;
  const original = binding.prepare.bind(binding);
  const patch = vi.spyOn(binding, "prepare").mockImplementation(sql => {
    const statement = original(sql);
    if (!sql.startsWith("INSERT INTO blobs")) return statement;
    return {
      ...statement,
      bind(...values) {
        const bound = statement.bind(...values);
        return {
          bind: bound.bind.bind(bound), first: bound.first.bind(bound),
          async all() { await bound.all(); throw new Error("reply lost"); },
        };
      },
      first: statement.first.bind(statement), all: statement.all.bind(statement),
    };
  });
  const request = new Request(`https://sync.example/v1/vaults/${vaultId}${blobPath()}`, {
    method: "PUT", body: Uint8Array.of(7, 42), headers: { Authorization: `Bearer ${token}`, "X-Mediary-Device": encodeId(1) },
  });
  expect((await worker.fetch(request, { DB: binding, BLOBS: f.bucket })).status).toBe(500);
  patch.mockRestore();
  expect(f.bucket.objects.has(key())).toBe(true);
  expect(f.snapshot().vaults).toMatchObject([{ blob_bytes: 2 }]);
  expect((await upload()).status).toBe(200);
  expect(f.snapshot().vaults).toMatchObject([{ blob_bytes: 2 }]);
});

it("scheduled work deletes stale vaults, including orphan objects, but honors the exact activity cutoff", async () => {
  const stale = now - 180 * DAY - 1;
  await f.call("PUT", blobPath(), { time: stale, body: Uint8Array.of(2) });
  await f.call("PUT", recordPath(), { time: stale + 1, vaultId: otherVault, json: item() });
  await f.bucket.put(key(2), new ArrayBuffer(1));
  const jobs: Promise<unknown>[] = [];
  worker.scheduled({ scheduledTime: now }, { DB: f.db, BLOBS: f.bucket }, { waitUntil: job => jobs.push(job) });
  await Promise.all(jobs);
  expect(f.bucket.objects.size).toBe(0);
  expect(f.snapshot().vaults).toMatchObject([{ id: otherVault, last_seen_at: stale + 1 }]);
  expect(f.snapshot().rate_limits).toEqual([]);
  expect(f.snapshot().blobs).toEqual([]);
});

it("self-heals stranded dead-isolate locks after 15m while keeping interrupted wipes forward-only", async () => {
  await upload();
  f.sql.prepare("INSERT INTO vault_locks (vault_id, owner, kind, acquired_at) VALUES (?, 'dead-blob', 'blob', ?)").run(vaultId, now);
  expect((await f.call("PUT", blobPath(2), { body: Uint8Array.of(9), time: now + STALE_LOCK_MS - 1 })).status).toBe(503);
  expect((await f.call("PUT", blobPath(2), { body: Uint8Array.of(9), time: now + STALE_LOCK_MS })).status).toBe(200);
  expect(f.snapshot().vault_locks).toEqual([]);

  f.sql.prepare("INSERT INTO vault_locks (vault_id, owner, kind, acquired_at) VALUES (?, 'dead-wipe', 'wipe', ?)").run(vaultId, now);
  expect((await f.call("PUT", blobPath(3), { body: Uint8Array.of(9), time: now + STALE_LOCK_MS + 1000 })).status).toBe(503);
  expect((await f.call("PUT", recordPath(3), { json: item(3), time: now + STALE_LOCK_MS + 1000 })).status).toBe(503);
  expect((await f.call("DELETE", "", { time: now + STALE_LOCK_MS - 1 })).status).toBe(503);
  expect((await f.call("DELETE", "", { time: now + STALE_LOCK_MS })).status).toBe(200);
  expect(f.bucket.objects.size).toBe(0);
  expect(f.snapshot()).toEqual({ vaults: [], records: [], blobs: [], rate_limits: [], vault_locks: [], device_slots: [] });
});

it("enforces per-vault total record ciphertext quota and binds batch pushes to expectedIncarnation", async () => {
  const first = await f.call("POST", "/records:batch", { json: { items: [item(1, { ct: "A".repeat(MAX_RECORD_BYTES) })] } });
  const body = await first.json() as { incarnation: string };
  expect(first.status).toBe(200);
  expect((await f.call("POST", "/records:batch", {
    json: { expectedIncarnation: "stale-incarnation", items: [item(2)] },
  })).status).toBe(409);

  // If the vault was wiped, a stale batch push carrying expectedIncarnation fails closed without recreating the vault.
  expect((await f.call("DELETE", "")).status).toBe(200);
  expect((await f.call("POST", "/records:batch", {
    json: { expectedIncarnation: body.incarnation, items: [item(2)] },
  })).status).toBe(409);
  expect(f.snapshot().vaults).toEqual([]);

  // Recreate and verify record_bytes quota (64 MiB) rejects overflow with 507 while allowing shrinking updates.
  await f.call("PUT", recordPath(1), { json: item(1, { ct: "B".repeat(200_000) }) });
  f.sql.prepare("UPDATE vaults SET record_bytes = 67108860 WHERE id = ?").run(vaultId);
  expect((await f.call("PUT", recordPath(2), { json: item(2, { ct: "C".repeat(100) }) })).status).toBe(507);
  expect((await f.call("PUT", recordPath(1), { json: item(1, { expectedRev: 1, ct: "D".repeat(10) }) })).status).toBe(200);
});

it("ships the same schema for fresh installs and the sorted Wrangler migrations", () => {
  const dir = new URL("../migrations/", import.meta.url);
  const migrations = readdirSync(dir).filter(file => file.endsWith(".sql")).sort();
  expect(migrations.map(file => readFileSync(new URL(file, dir), "utf8")).join("")).toBe(schema);
});

it("backfills the earliest live owner per vault with a slot tie-breaker", () => {
  const migration = (file: string) => readFileSync(new URL(`../migrations/${file}.sql`, import.meta.url), "utf8");
  const before = fixture(migration("0001_init") + migration("0002_device_slots"));
  try {
    const evictedOnlyVault = "c".repeat(26);
    const emptyVault = "d".repeat(26);
    const create = before.sql.prepare("INSERT INTO vaults (id, auth_hash, created_at, last_seen_at) VALUES (?, 'hash', 0, 0)");
    for (const id of [vaultId, otherVault, evictedOnlyVault, emptyVault]) create.run(id);
    const seed = before.sql.prepare(`INSERT INTO device_slots (vault_id, slot, created_at, last_seen_at, evicted_at)
      VALUES (?, ?, ?, ?, ?)`);
    seed.run(vaultId, encodeId(4), 2, 2, null);
    seed.run(vaultId, encodeId(3), 2, 2, null);
    seed.run(vaultId, encodeId(2), 1, 1, 3);
    seed.run(vaultId, encodeId(1), 3, 3, null);
    seed.run(otherVault, encodeId(2), 1, 1, null);
    seed.run(evictedOnlyVault, encodeId(5), 1, 1, 3);

    before.sql.exec(migration("0003_vault_owner_slot"));
    expect(before.sql.prepare("SELECT owner_slot FROM vaults ORDER BY id").pluck().all())
      .toEqual([encodeId(3), encodeId(2), null, null]);
  } finally { before.close(); }
});

it("validates the opaque device ID and optional bounded claim body", async () => {
  for (const deviceSlot of ["", "a".repeat(42), "a".repeat(44), "!".repeat(43)]) {
    expect((await f.call("GET", "/changes", { deviceSlot })).status).toBe(400);
  }
  for (const method of ["PUT", "DELETE"]) expect((await f.call(method, "/devices/invalid")).status).toBe(400);
  for (const json of [null, [], { expectedIncarnation: "" }, { expectedIncarnation: 7 }]) {
    expect((await f.call("PUT", devicePath(), { json })).status).toBe(400);
  }
  expect((await f.call("PUT", devicePath(), { body: "{" })).status).toBe(400);
  expect((await f.call("PUT", devicePath(), { body: " ".repeat(4097) })).status).toBe(413);
  expect(f.snapshot().vaults).toEqual([]);
  expect((await f.call("PUT", devicePath(), { body: "" })).status).toBe(200);
  expect((await f.call("PUT", devicePath(), { json: {} })).status).toBe(200);
});

it("adds tagged presence without changing record pagination across D1 page splits", async () => {
  const slot = encodeId(1);
  expect((await f.call("PUT", devicePath())).status).toBe(200);
  const items = Array.from({ length: 78 }, (_, i) => item(i));
  expect((await f.call("POST", "/records:batch", { json: { items }, deviceSlot: slot })).status).toBe(200);
  const time = now + MINUTE;
  const page = "/changes?limit=75";
  const untagged = await (await f.call("GET", page, { time })).json();
  expect(untagged).toMatchObject({ nextSeq: 75, hasMore: true });
  expect(await (await f.call("GET", page, { time, deviceSlot: slot })).json()).toEqual({
    ...untagged, device: "live", devices: [{ slot, createdAt: now, lastSeenAt: time, evictedAt: null }],
  });
  expect(await (await f.call("GET", "/changes?since=75", { time, deviceSlot: slot })).json()).toMatchObject({
    changes: [{ seq: 76 }, { seq: 77 }, { seq: 78 }], nextSeq: 78, hasMore: false, device: "live",
  });
});

it("checks claim incarnation within the transaction and prevents stale claims from recreating vaults", async () => {
  const stale = await f.call("PUT", devicePath(), { json: { expectedIncarnation: "stale" } });
  expect(stale.status).toBe(409);
  expect(await stale.json()).toEqual({ error: "conflict" });
  expect(f.snapshot().vaults).toEqual([]);
  const { incarnation } = await (await f.call("PUT", devicePath())).json();
  expect((await f.call("PUT", devicePath(2), { json: { expectedIncarnation: incarnation } })).status).toBe(200);
  const store = { ...f.store, async claimDevice(...args: Parameters<typeof f.store.claimDevice>) {
    expect((await f.call("DELETE", "")).status).toBe(200);
    expect((await f.call("PUT", devicePath())).status).toBe(200);
    return f.store.claimDevice(...args);
  } };
  const request = new Request(`https://sync.example/v1/vaults/${vaultId}${devicePath(3)}`, {
    method: "PUT", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ expectedIncarnation: incarnation }),
  });
  const concurrent = await handleSync(request, store, f.bucket, now);
  expect(concurrent.status).toBe(409);
  expect(await concurrent.json()).toEqual({ error: "conflict" });
  expect(f.snapshot().device_slots).toMatchObject([{ slot: encodeId(1) }]);
});

it("serializes simultaneous claims at the five-device limit", async () => {
  const replies = await Promise.all(Array.from({ length: 8 }, (_, i) => f.call("PUT", devicePath(i))));
  expect(replies.map(reply => reply.status).sort()).toEqual([200, 200, 200, 200, 200, 403, 403, 403]);
  for (const reply of replies.filter(reply => !reply.ok)) {
    expect(await reply.json()).toEqual({ error: "device_limit_reached" });
  }
  const slots = f.sql.prepare("SELECT slot FROM device_slots ORDER BY rowid").pluck().all();
  expect(slots).toHaveLength(5);
  expect(await f.store.getVault(vaultId)).toMatchObject({ owner_slot: slots[0] });
});

it.each([true, false])("reserves peer eviction for the first claimant (strict headers: %s)", async requireDeviceHeader => {
  const syncOptions = { requireDeviceHeader };
  for (const id of [1, 2, 3]) expect((await f.call("PUT", devicePath(id), { syncOptions })).status).toBe(200);
  expect(await f.store.getVault(vaultId)).toMatchObject({ owner_slot: encodeId(1) });
  const before = f.snapshot();
  const missing = await f.call("DELETE", devicePath(1), { syncOptions });
  expect(missing.status).toBe(400);
  expect(await missing.json()).toEqual({ error: "bad_request" });
  for (const [caller, target] of [[2, 1], [2, 3], [3, 1], [3, 2]] as const) {
    const denied = await f.call("DELETE", devicePath(target), { deviceSlot: encodeId(caller), syncOptions });
    expect(denied.status).toBe(403);
    expect(denied.headers.get("X-Mediary-Sync-Error")).toBe("not_vault_owner");
    expect(await denied.json()).toEqual({ error: "not_vault_owner" });
  }
  expect(f.snapshot()).toEqual(before);
  expect((await f.call("DELETE", devicePath(2), { deviceSlot: encodeId(1), syncOptions })).status).toBe(200);
  expect((await f.call("DELETE", devicePath(3), { deviceSlot: encodeId(3), syncOptions })).status).toBe(200);
  expect(f.snapshot().device_slots).toMatchObject([{ evicted_at: null }, { evicted_at: now }, { evicted_at: now }]);
});

it.each([false, true])("reassigns a departed owner on the next successful claim (tombstone pruned: %s)", async pruned => {
  expect((await f.call("PUT", devicePath(1))).status).toBe(200);
  expect((await f.call("PUT", devicePath(2))).status).toBe(200);
  expect((await f.call("DELETE", devicePath(1), { deviceSlot: encodeId(1) })).status).toBe(200);
  expect((await f.call("PUT", devicePath(1))).headers.get("X-Mediary-Sync-Error")).toBe("device_evicted");
  expect(await f.store.getVault(vaultId)).toMatchObject({ owner_slot: encodeId(1) });
  if (pruned) {
    await f.store.prune(0, Math.floor(now / MINUTE), now + 1);
    expect(f.snapshot().device_slots).toHaveLength(1);
  }
  expect((await f.call("PUT", devicePath(2))).status).toBe(200);
  expect((await f.call("PUT", devicePath(3))).status).toBe(200);
  expect(await f.store.getVault(vaultId)).toMatchObject({ owner_slot: encodeId(2) });
  expect((await f.call("DELETE", devicePath(3), { deviceSlot: encodeId(2) })).status).toBe(200);
});

it.each(["owner unlinks", "vault is recreated"] as const)("fences an in-flight peer eviction when the %s", async event => {
  const owner = encodeId(1);
  const target = encodeId(2);
  for (const id of [1, 2]) expect((await f.call("PUT", devicePath(id))).status).toBe(200);
  const store = { ...f.store, async evictDevice(...args: Parameters<typeof f.store.evictDevice>) {
    if (event === "owner unlinks") {
      expect((await f.call("DELETE", devicePath(1), { deviceSlot: owner })).status).toBe(200);
    } else {
      expect((await f.call("DELETE", "")).status).toBe(200);
      for (const id of [1, 2]) expect((await f.call("PUT", devicePath(id))).status).toBe(200);
    }
    return f.store.evictDevice(...args);
  } };
  const request = new Request(`https://sync.example/v1/vaults/${vaultId}${devicePath(2)}`, {
    method: "DELETE", headers: { Authorization: `Bearer ${token}`, "X-Mediary-Device": owner },
  });
  const response = await handleSync(request, store, f.bucket, now, { requireDeviceHeader: true });
  expect(response.status).toBe(event === "owner unlinks" ? 403 : 409);
  expect(await response.json()).toEqual({ error: event === "owner unlinks" ? "not_vault_owner" : "conflict" });
  expect(await f.store.isDeviceLive(vaultId, target)).toBe(true);
});

it("blocks an evicted caller's record and blob I/O without charging or touching R2, even for HEAD", async () => {
  const slot = encodeId(1);
  await put();
  await upload();
  expect((await f.call("DELETE", devicePath(), { deviceSlot: slot })).status).toBe(200);
  const baseline = f.snapshot();
  const bucketCalls = f.bucket.calls;
  for (const [method, path] of [["PUT", recordPath()], ["DELETE", recordPath()], ["POST", "/records:batch"],
    ...["GET", "HEAD", "PUT", "DELETE"].map(method => [method, blobPath()] as const)] as const) {
    const reply = await f.call(method, path, { deviceSlot: slot, time: now + MINUTE });
    expect(reply.status).toBe(403);
    expect(reply.headers.get("X-Mediary-Sync-Error")).toBe("device_evicted");
    if (method === "HEAD") expect(await reply.text()).toBe("");
    else expect(await reply.json()).toEqual({ error: "device_evicted" });
  }
  expect(f.snapshot()).toEqual(baseline);
  expect(f.bucket.calls).toBe(bucketCalls);
  // Omitting the header or sending an unknown slot remains compatible by default.
  expect((await f.call("GET", blobPath())).status).toBe(200);
  expect((await f.call("PUT", recordPath(2), { deviceSlot: encodeId(2), json: item(2) })).status).toBe(200);
});

it("requires a live device header for record and blob writes in opt-in mode", async () => {
  const syncOptions = { requireDeviceHeader: true };
  const deviceSlot = encodeId(1);
  const writes = [["POST", "/records:batch", { json: { items: [item()] } }],
    ["PUT", recordPath(2), { json: item(2) }], ["PUT", blobPath(), { body: "blob" }],
    ["DELETE", recordPath(2), { json: item(2, { expectedRev: 1 }) }], ["DELETE", blobPath(), {}]] as const;
  const baseline = f.snapshot();
  for (const [method, path, body] of writes) {
    const missing = await f.call(method, path, { ...body, syncOptions });
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ error: "bad_request" });
    const unknown = await f.call(method, path, { ...body, syncOptions, deviceSlot });
    expect(unknown.status).toBe(403);
    expect(await unknown.json()).toEqual({ error: "device_unregistered" });
  }
  expect(f.snapshot()).toEqual(baseline);
  expect((await f.call("PUT", devicePath(), { syncOptions })).status).toBe(200);
  const request = (slot?: string) => new Request(`https://sync.example/v1/vaults/${vaultId}${recordPath(4)}`, {
    method: "PUT", headers: { Authorization: `Bearer ${token}`, ...(slot ? { "X-Mediary-Device": slot } : {}) },
    body: JSON.stringify(item(4)),
  });
  const bindings = { DB: f.db, BLOBS: f.bucket };
  expect((await worker.fetch(request(), bindings)).status).toBe(400);
  expect((await worker.fetch(request(encodeId(2)), bindings)).headers.get("X-Mediary-Sync-Error")).toBe("device_unregistered");
  expect((await worker.fetch(request(), { ...bindings, MEDIARY_SYNC_REQUIRE_DEVICE: "1" })).status).toBe(400);
  expect((await worker.fetch(request(), { ...bindings, MEDIARY_SYNC_REQUIRE_DEVICE: "0" })).status).toBe(200);
  for (const [method, path, body] of writes) {
    expect((await f.call(method, path, { ...body, syncOptions, deviceSlot })).status).toBe(200);
  }
  expect((await upload()).status).toBe(200);
  expect((await f.call("GET", blobPath(), { syncOptions })).status).toBe(200);
  expect((await f.call("DELETE", devicePath(), { syncOptions, deviceSlot })).status).toBe(200);
  const evicted = await f.call("PUT", blobPath(), { syncOptions, deviceSlot, body: "blob" });
  expect(evicted.status).toBe(403);
  expect(await evicted.json()).toEqual({ error: "device_evicted" });
});

it("does not let evicted or unregistered slots remove other devices", async () => {
  await f.call("PUT", devicePath(1));
  await f.call("PUT", devicePath(2));
  expect((await f.call("DELETE", devicePath(1), { deviceSlot: encodeId(1) })).status).toBe(200);
  const strict = { requireDeviceHeader: true };
  const baseline = f.snapshot();
  for (const syncOptions of [undefined, strict]) {
    const reply = await f.call("DELETE", devicePath(2), { deviceSlot: encodeId(1), ...(syncOptions ? { syncOptions } : {}) });
    expect(reply.status).toBe(403);
    expect(await reply.json()).toEqual({ error: "device_evicted" });
  }
  const unregistered = await f.call("DELETE", devicePath(2), { deviceSlot: encodeId(3), syncOptions: strict });
  expect(unregistered.status).toBe(403);
  expect(await unregistered.json()).toEqual({ error: "device_unregistered" });
  expect((await f.call("DELETE", devicePath(2), { syncOptions: strict })).status).toBe(400);
  expect(f.snapshot()).toEqual(baseline);
  expect((await f.call("DELETE", devicePath(1), { deviceSlot: encodeId(1), syncOptions: strict })).status).toBe(200);
  expect((await f.call("PUT", devicePath(1), { deviceSlot: encodeId(1), syncOptions: strict })).headers.get("X-Mediary-Sync-Error")).toBe("device_evicted");
});

it("puts all five live slots first in the capped roster after 80 newer evictions", async () => {
  for (const [id, offset] of [[1, 0], [4, 2], [3, 2], [2, 1], [5, 0]] as const) {
    expect((await f.call("PUT", devicePath(id), { time: now + offset })).status).toBe(200);
  }
  for (let id = 100; id < 180; id++) {
    expect((await f.call("DELETE", devicePath(id), { deviceSlot: encodeId(1), time: now + id })).status).toBe(200);
  }
  const roster = await f.call("GET", "/devices", { time: now + 200 });
  expect(roster.status).toBe(200);
  const { devices } = await roster.json();
  const live = [3, 4, 2, 1, 5].map(encodeId);
  expect(devices).toHaveLength(70);
  expect(devices.slice(0, 5).map((row: { slot: string }) => row.slot)).toEqual(live);
  expect(devices.slice(0, 5)).toEqual(live.map((slot) => expect.objectContaining({ slot, evictedAt: null })));
  expect(devices[5]).toMatchObject({ slot: encodeId(179), evictedAt: now + 179 });

  // The oldest tombstone is off the roster, but its own poll must still see it.
  const caller = encodeId(100);
  expect(devices.map((row: { slot: string }) => row.slot)).not.toContain(caller);
  const poll = await f.call("GET", "/changes", { deviceSlot: caller, time: now + 200 });
  const page = await poll.json();
  expect(page).toMatchObject({ device: "evicted", nextSeq: 0 });
  expect(page.devices.slice(0, 6).map((row: { slot: string }) => row.slot)).toEqual([...live, caller]);
});

it("prunes only expired or surplus device tombstones, independently per vault", async () => {
  await f.call("PUT", devicePath());
  await f.call("PUT", devicePath(), { vaultId: otherVault });
  const scheduledTime = now + 37;
  const cutoff = scheduledTime - EVICTED_SLOT_RETENTION_MS;
  const seed = f.sql.prepare(`INSERT INTO device_slots (vault_id, slot, created_at, last_seen_at, evicted_at)
    VALUES (?, ?, 0, 0, ?)`);
  for (let i = 2; i <= 68; i++) seed.run(vaultId, encodeId(i), cutoff + i);
  seed.run(otherVault, encodeId(2), cutoff - 1);
  seed.run(otherVault, encodeId(3), cutoff);
  const jobs: Promise<unknown>[] = [];
  worker.scheduled({ scheduledTime }, { DB: f.db, BLOBS: f.bucket }, { waitUntil: job => jobs.push(job) });
  await Promise.all(jobs);
  const slots = f.sql.prepare("SELECT slot FROM device_slots WHERE vault_id = ? ORDER BY rowid").pluck();
  expect(slots.all(vaultId)).toEqual([encodeId(1), ...Array.from({ length: 64 }, (_, i) => encodeId(i + 5))]);
  expect(slots.all(otherVault)).toEqual([encodeId(1), encodeId(3)]);
});

it("rejects direct SQLite updates that clear or change an eviction timestamp", async () => {
  const deviceSlot = encodeId(1);
  await f.call("PUT", devicePath());
  expect((await f.call("DELETE", devicePath(), { deviceSlot })).status).toBe(200);
  const update = f.sql.prepare("UPDATE device_slots SET evicted_at = ? WHERE slot = ?");
  for (const timestamp of [null, now + 1, now - 1]) {
    expect(() => update.run(timestamp, deviceSlot)).toThrow("mediary_device_evicted");
  }
  expect((await f.call("DELETE", devicePath(), { deviceSlot, time: now + MINUTE })).status).toBe(200);
  expect(f.snapshot().device_slots).toMatchObject([{ evicted_at: now }]);
});
