import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import worker from "./index.js";
import { DAY, MAX_BLOB_BYTES, MAX_RECORD_BYTES, MINUTE, STALE_LOCK_MS } from "./store.js";
import { blobPath, encodeId, fixture, item, now, otherToken, otherVault, recordPath, schema, token, vaultId } from "./test-fixture.js";

let f: ReturnType<typeof fixture>;
beforeEach(() => { f = fixture(); });
afterEach(() => f.close());
const put = (i = 1) => f.call("PUT", recordPath(i), { json: item(i) });
const upload = (i = 1, body: BodyInit = Uint8Array.of(7, 42)) => f.call("PUT", blobPath(i), { body });
const key = (i = 1) => `${vaultId}/${encodeId(i)}`;

it("serves hello and preflight with no-store and nosniff, without storage side effects", async () => {
  const hello = await f.call("GET", "/v1/hello", { token: null });
  expect(await hello.json()).toEqual({ protocol: 1, serverTime: now, maxRecordBytes: 262144, maxBlobBytes: 8388608, maxBatchSize: 200 });
  const preflight = await f.call("OPTIONS", blobPath(), { token: null });
  const badAuth = await f.call("GET", "/status", { token: null });
  expect(preflight.status).toBe(204);
  expect(badAuth.status).toBe(401);
  for (const res of [hello, preflight, badAuth]) {
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Access-Control-Allow-Headers")).toContain("Authorization");
  }
  expect(f.snapshot().vaults).toEqual([]);
});

it("returns exact empty vault shapes without creating storage", async () => {
  expect(await (await f.call("GET", "/status")).json()).toEqual({ exists: false, serverTime: now,
    nextSeq: 0, recordCount: 0, blobBytes: 0, quota: { maxRecords: 50000, maxBlobBytes: 536870912 } });
  expect(await (await f.call("GET", "/changes?since=123")).json()).toEqual({ exists: false, changes: [],
    nextSeq: 0, hasMore: false, serverTime: now });
  expect((await f.call("DELETE", "")).status).toBe(401);
  expect((await f.call("HEAD", blobPath())).status).toBe(401);
  expect(f.snapshot().vaults).toEqual([]);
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
  expect(await results.json()).toEqual({ serverTime: now, results: [{ ok: true, rev: 1, seq: 1 },
    { ok: false, conflict: null }, { ok: true, rev: 1, seq: 2 }] });
  const conflict = await put();
  expect(conflict.status).toBe(409);
  expect(await conflict.json()).toEqual({ ok: false, conflict: { rev: 1, seq: 1, deleted: false,
    hlc: "clock", device: "device", ct: "eA" }, serverTime: now });
  expect(await (await f.call("DELETE", recordPath(), { json: { expectedRev: 1, hlc: "clock2", device: "other", ct: "dA" } })).json())
    .toEqual({ ok: true, rev: 2, seq: 3, serverTime: now });
  expect(await (await f.call("GET", "/changes")).json()).toEqual({ exists: true, changes: [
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
  expect(f.snapshot()).toEqual({ vaults: [], records: [], blobs: [], rate_limits: [], vault_locks: [] });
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
    method: "PUT", body: Uint8Array.of(7, 42), headers: { Authorization: `Bearer ${token}` },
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
  expect(f.snapshot()).toEqual({ vaults: [], records: [], blobs: [], rate_limits: [], vault_locks: [] });
});

it("ships the same schema for fresh installs and the Wrangler migration", () => {
  expect(readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8")).toBe(schema);
});
