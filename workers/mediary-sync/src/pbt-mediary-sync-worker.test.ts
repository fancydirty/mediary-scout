import { createHash } from "node:crypto";
import fc from "fast-check";
import { expect, it } from "vitest";
import { maintain } from "./blobs.js";
import { DAY, MINUTE, type RecordRow } from "./store.js";
import { blobPath, encodeId, fixture, item, now, otherToken, otherVault, recordPath, token, vaultId } from "./test-fixture.js";

const options = { numRuns: 160, seed: 0x3e22 };
const timeout = 30_000;
const bytes = fc.uint8Array({ minLength: 1, maxLength: 48 });
const ciphertext = bytes.map(raw => Buffer.from(raw).toString("base64url"));
const authToken = fc.uint8Array({ minLength: 32, maxLength: 32 }).map(raw => Buffer.from(raw).toString("base64url"));

it("elects one concurrent CAS winner and returns its exact ciphertext to the loser", async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), ciphertext, ciphertext, fc.boolean(), async (existing, left, right, tombstone) => {
    const f = fixture();
    try {
      if (existing) expect((await f.call("PUT", recordPath(), { json: item() })).status).toBe(200);
      const expectedRev = existing ? 1 : 0;
      const items = [item(1, { ct: left, expectedRev }), item(1, { ct: right, expectedRev, deleted: tombstone })];
      const results = await Promise.all(items.map(entry => f.call("POST", "/records:batch", { json: { items: [entry] } })));
      const [a, b] = await Promise.all(results.map(async r => {
        expect(r.status).toBe(200);
        return (await r.json()).results[0];
      }));
      expect(Number(a.ok) + Number(b.ok)).toBe(1);
      const winner = a.ok ? items[0]! : items[1]!;
      expect(a.ok ? a : b).toEqual({ ok: true, rev: expectedRev + 1, seq: expectedRev + 1 });
      expect(a.ok ? b : a).toEqual({ ok: false, conflict: { rev: expectedRev + 1, seq: expectedRev + 1,
        deleted: winner.deleted, ct: winner.ct, hlc: winner.hlc, device: winner.device } });
      expect(f.snapshot().vaults).toMatchObject([{ next_seq: expectedRev + 1, record_count: 1 }]);
    } finally { f.close(); }
  }), options);
}, timeout);

it("paginates without skipping current changes or replaying seqs across interleaved writes", async () => {
  const operation = fc.record({ id: fc.integer({ min: 0, max: 12 }), ct: ciphertext, limit: fc.integer({ min: 1, max: 200 }),
    deleted: fc.boolean(), read: fc.boolean() });
  await fc.assert(fc.asyncProperty(fc.array(operation, { minLength: 2, maxLength: 35 }), async operations => {
    const f = fixture();
    try {
      const model = new Map<string, Omit<RecordRow, "deleted"> & { deleted: boolean }>();
      const observed = new Map<string, number>();
      let seq = 0;
      let cursor = 0;
      async function page(limit: number) {
        const res = await f.call("GET", `/changes?since=${cursor}&limit=${limit}`);
        expect(res.status).toBe(200);
        const actual = await res.json();
        const ahead = [...model.values()].filter(change => change.seq > cursor).sort((a, b) => a.seq - b.seq);
        const expected = ahead.slice(0, limit);
        const nextSeq = expected.at(-1)?.seq ?? Math.max(cursor, seq);
        expect(actual).toEqual({ exists: true, incarnation: (await f.store.getVault(vaultId))?.incarnation,
          changes: expected, nextSeq, hasMore: ahead.length > limit, serverTime: now });
        for (const row of expected) {
          expect(row.seq).toBeGreaterThan(cursor);
          observed.set(row.ek, row.seq);
        }
        cursor = nextSeq;
        return actual.hasMore as boolean;
      }
      for (const op of operations) {
        const ek = encodeId(op.id);
        const expectedRev = model.get(ek)?.rev ?? 0;
        const entry = item(op.id, { ct: op.ct, expectedRev, deleted: op.deleted });
        expect(await (await f.call("PUT", recordPath(op.id), { json: entry })).json())
          .toEqual({ ok: true, rev: expectedRev + 1, seq: ++seq, serverTime: now });
        model.set(ek, { coll: entry.coll, ek, rev: expectedRev + 1, seq, deleted: op.deleted,
          hlc: entry.hlc, device: entry.device, ct: entry.ct });
        if (op.read) await page(op.limit);
      }
      const limit = operations[0]!.limit;
      for (let i = 0; i <= model.size && await page(limit); i++) { /* drain */ }
      await page(limit); // re-read the frontier, even when no writes intervene
      expect(observed).toEqual(new Map([...model].map(([ek, row]) => [ek, row.seq])));
    } finally { f.close(); }
  }), options);
}, timeout);

it("rejects wrong bearers before reads or writes and stores only the SHA-256 verifier", async () => {
  await fc.assert(fc.asyncProperty(authToken, authToken, bytes, ciphertext, async (good, bad, binary, ct) => {
    fc.pre(good !== bad);
    const f = fixture();
    try {
      expect((await f.call("PUT", recordPath(), { token: good, json: item(1, { ct }) })).status).toBe(200);
      expect((await f.call("PUT", blobPath(), { token: good, body: Uint8Array.from(binary) })).status).toBe(200);
      const initial = f.snapshot();
      const dump = JSON.stringify(initial);
      expect(initial.vaults).toMatchObject([{ auth_hash: createHash("sha256").update(good).digest("hex") }]);
      expect(dump).not.toContain(good);
      expect(dump).not.toContain(bad);
      const calls = f.bucket.calls;
      const time = now + MINUTE;
      for (const [method, path, body] of [
        ["GET", "/status"], ["GET", "/changes"], ["GET", blobPath()], ["HEAD", blobPath()], ["GET", blobPath(2)],
        ["PUT", blobPath(2), "new"], ["DELETE", blobPath()], ["PUT", recordPath(2), JSON.stringify(item(2))],
        ["DELETE", recordPath(), JSON.stringify(item(1, { expectedRev: 1 }))],
        ["POST", "/records:batch", JSON.stringify({ items: [item(1, { expectedRev: 1 })] })], ["DELETE", ""],
      ] as const) {
        const res = await f.call(method, path, { token: bad, time, ...(body ? { body } : {}) });
        expect(res.status).toBe(401);
        if (method !== "HEAD") expect(await res.json()).toEqual({ error: "unauthorized" });
      }
      const absent = await f.call("GET", blobPath(), { token: bad, vaultId: otherVault });
      expect(absent.status).toBe(401);
      expect(await absent.json()).toEqual({ error: "unauthorized" });
      expect(f.snapshot()).toEqual(initial);
      expect(f.bucket.calls).toBe(calls);
    } finally { f.close(); }
  }), options);
}, timeout);

it("keeps blob size accounting exact over arbitrary PUT/DELETE retries", async () => {
  const op = fc.record({ id: fc.integer({ min: 0, max: 6 }), raw: bytes, put: fc.boolean() });
  await fc.assert(fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 24 }), async operations => {
    const f = fixture();
    try {
      await f.call("PUT", recordPath(), { json: item() });
      const model = new Map<number, Uint8Array>();
      for (const { id, raw, put } of operations) {
        if (put) {
          const data = Uint8Array.from(raw);
          if (!model.has(id)) model.set(id, data);
          for (let retry = 0; retry < 2; retry++) {
            expect(await (await f.call("PUT", blobPath(id), { body: data })).json())
              .toEqual({ ok: true, sizeBytes: model.get(id)!.byteLength, serverTime: now });
          }
        } else {
          const deleted = model.delete(id);
          expect(await (await f.call("DELETE", blobPath(id))).json()).toEqual({ ok: true, deleted, serverTime: now });
          expect(await (await f.call("DELETE", blobPath(id))).json()).toEqual({ ok: true, deleted: false, serverTime: now });
        }
        const size = [...model.values()].reduce((sum, body) => sum + body.byteLength, 0);
        expect(f.snapshot().vaults).toMatchObject([{ blob_bytes: size }]);
        expect(f.snapshot().blobs).toHaveLength(model.size);
        expect(f.bucket.objects).toEqual(new Map([...model].map(([i, data]) => [`${vaultId}/${encodeId(i)}`, data.buffer])));
      }
    } finally { f.close(); }
  }), options);
}, timeout);

it("wipes all D1 and R2 state for just the authorized vault, including unindexed blobs", async () => {
  await fc.assert(fc.asyncProperty(fc.array(bytes, { minLength: 1, maxLength: 9 }), async objects => {
    const f = fixture();
    try {
      await f.call("PUT", recordPath(), { vaultId: otherVault, token: otherToken, json: item() });
      await f.call("PUT", blobPath(), { vaultId: otherVault, token: otherToken, body: Uint8Array.of(42) });
      const retained = f.snapshot();
      for (const [i, raw] of objects.entries()) {
        expect((await f.call("PUT", recordPath(i), { json: item(i) })).status).toBe(200);
        expect((await f.call("PUT", blobPath(i), { body: Uint8Array.from(raw) })).status).toBe(200);
      }
      await f.bucket.put(`${vaultId}/${encodeId(99)}`, new ArrayBuffer(1));
      const deleted = await f.call("DELETE", "");
      expect(deleted.status).toBe(200);
      expect(await deleted.json()).toEqual({ ok: true, deleted: true, serverTime: now });
      expect(f.snapshot()).toEqual(retained);
      expect([...f.bucket.objects.keys()]).toEqual([`${otherVault}/${encodeId(1)}`]);
      expect((await (await f.call("GET", "/status")).json()).exists).toBe(false);
      expect((await f.call("PUT", recordPath(), { token: otherToken, json: item() })).status).toBe(200);
      expect((await f.call("GET", "/status")).status).toBe(401);
    } finally { f.close(); }
  }), options);
}, timeout);

it("prunes only aged, sufficiently far behind tombstones and decrements record_count exactly", async () => {
  const row = fc.record({ deleted: fc.boolean(), age: fc.constantFrom(-1, 0, 1), behind: fc.constantFrom(-1, 0, 1) });
  await fc.assert(fc.asyncProperty(fc.array(row, { maxLength: 25 }), async rows => {
    const f = fixture();
    try {
      await f.call("PUT", recordPath(), { json: item() });
      const seed = f.sql.prepare(`INSERT INTO records (vault_id, coll, ek, rev, seq, deleted, hlc, device, ct, updated_at)
        VALUES (?, 'title', ?, 1, ?, ?, 'clock', 'device', 'eA', ?)`);
      const cutoff = now - 90 * DAY;
      const frontier = 150_000;
      const sample = [{ deleted: true, age: 1, behind: 1 }, ...rows];
      for (const [i, { deleted, age, behind }] of sample.entries()) {
        seed.run(vaultId, encodeId(i + 2), frontier - 100_000 - behind, Number(deleted), cutoff - age);
      }
      f.sql.prepare("UPDATE vaults SET next_seq = ?").run(frontier);
      const retainedKeys = [encodeId(1), ...sample.flatMap(({ deleted, age, behind }, i) =>
        deleted && age > 0 && behind > 0 ? [] : [encodeId(i + 2)])].sort();
      const original = f.snapshot().records as RecordRow[];
      await maintain(f.store, f.bucket, now);
      expect(f.snapshot().vaults).toMatchObject([{ record_count: retainedKeys.length, next_seq: frontier }]);
      expect(f.snapshot().records).toEqual(original.filter(r => retainedKeys.includes(r.ek)));
      expect(f.snapshot().rate_limits).toMatchObject([{ window_minute: Math.floor(now / MINUTE) }]);
      await maintain(f.store, f.bucket, now + MINUTE);
      expect(f.snapshot().rate_limits).toEqual([]);
    } finally { f.close(); }
  }), options);
}, timeout);
