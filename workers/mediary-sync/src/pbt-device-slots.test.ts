import fc from "fast-check";
import { expect, it } from "vitest";
import type { SyncOptions } from "./handler.js";
import { devicePath, encodeId, fixture, item, now, otherToken, otherVault, recordPath, blobPath, vaultId } from "./test-fixture.js";

const options = { numRuns: 100, seed: 0x35b1 };
const timeout = 120_000;
const ids = [0, 1, 2, 3, 4, 5, 6, 7] as const;
const slotId = fc.constantFrom(...ids);
const elapsed = fc.oneof(fc.constantFrom(0, 1, 59_999, 60_000, 60_001), fc.integer({ min: 0, max: 90_000 }));

async function expectError(res: Response, status: number, error: string) {
  expect(res.status).toBe(status);
  expect(res.headers.get("X-Mediary-Sync-Error")).toBe(error);
  expect(await res.json()).toEqual({ error });
}

type Device = { slot: string; createdAt: number; lastSeenAt: number; evictedAt: number | null };

it("P1 conserves slots under arbitrary claims, evictions, heartbeats and wrong-bearer calls", async () => {
  const kind = fc.constantFrom("claim", "evict", "poll", "list");
  const actions = fc.array(fc.record({ kind, id: slotId, elapsed, wrong: fc.boolean() }), { maxLength: 35 });
  await fc.assert(fc.asyncProperty(fc.shuffledSubarray([...ids], { minLength: 8, maxLength: 8 }), actions, async (order, ops) => {
    const f = fixture();
    try {
      const model = new Map<string, Device>();
      const byCreated = () => [...model.values()].sort((a, b) => a.createdAt - b.createdAt || (a.slot < b.slot ? -1 : 1));
      const roster = (caller?: string) => [...model.values()].sort((a, b) =>
        Number(a.evictedAt !== null) - Number(b.evictedAt !== null)
        || Number(b.slot === caller) - Number(a.slot === caller)
        || b.lastSeenAt - a.lastSeenAt
        || (a.slot < b.slot ? -1 : 1));
      const liveCount = () => byCreated().filter(device => device.evictedAt === null).length;
      let time = now;
      async function apply(action: "claim" | "evict" | "poll" | "list", id: number, delta: number, wrong = false) {
        time += delta;
        const slot = encodeId(id);
        const old = model.get(slot);
        const before = wrong ? f.snapshot() : null;
        const args = { deviceSlot: slot, time, ...(wrong ? { token: otherToken } : {}) };
        const r = action === "claim" ? await f.call("PUT", devicePath(id), args)
          : action === "evict" ? await f.call("DELETE", devicePath(id), args)
            : await f.call("GET", action === "poll" ? "/changes" : "/devices", args);
        if (wrong) {
          await expectError(r, 401, "unauthorized");
          expect(f.snapshot()).toEqual(before);
        } else if (action === "claim") {
          if (old?.evictedAt != null) await expectError(r, 403, "device_evicted");
          else if (!old && liveCount() === 5) await expectError(r, 403, "device_limit_reached");
          else {
            const device = { slot, createdAt: old?.createdAt ?? time, lastSeenAt: time, evictedAt: null };
            model.set(slot, device);
            expect(r.status).toBe(200);
            expect(await r.json()).toEqual({ ok: true, device, liveCount: liveCount(), maxDevices: 5,
              incarnation: expect.any(String), serverTime: time });
          }
        } else if (action === "evict") {
          model.set(slot, { slot, createdAt: old?.createdAt ?? time, lastSeenAt: old?.lastSeenAt ?? time,
            evictedAt: old?.evictedAt ?? time });
          expect(r.status).toBe(200);
          expect(await r.json()).toEqual({ ok: true, evicted: true, serverTime: time });
        } else {
          if (action === "poll" && old?.evictedAt === null && time - old.lastSeenAt >= 60_000) old.lastSeenAt = time;
          expect(r.status).toBe(200);
          const data = await r.json();
          const expectedRoster = action === "poll" ? roster(slot) : roster();
          expect(data.devices).toEqual(expectedRoster);
          if (action === "list") expect(data).toEqual({ devices: expectedRoster, serverTime: time, maxDevices: 5 });
          else expect(data.device).toBe(!old ? "unknown" : old.evictedAt === null ? "live" : "evicted");
        }
        const stored = f.sql.prepare("SELECT * FROM device_slots ORDER BY created_at, slot").all();
        expect(stored).toEqual(byCreated().map(d => ({ vault_id: vaultId, slot: d.slot, created_at: d.createdAt,
          last_seen_at: d.lastSeenAt, evicted_at: d.evictedAt, kind: null, proof_tag: null, owner_verified: 0,
          merge_allowed: 0, standby: 0, session_hash: null, session_until: null, session_role: null })));
        expect(stored.filter(row => (row as { evicted_at: number | null }).evicted_at === null).length).toBeLessThanOrEqual(5);
      }

      await apply("claim", order[0]!, 0);
      await apply("poll", order[7]!, 0); // even with room, polling cannot enroll an unknown slot
      for (const id of order.slice(1, 5)) await apply("claim", id, 0);
      await apply("claim", order[5]!, 1); // sixth distinct slot must fail
      await apply("claim", order[0]!, 1); // same live slot must succeed even at the cap
      await apply("evict", order[1]!, 1);
      await apply("claim", order[5]!, 1); // one eviction frees exactly one slot
      expect(liveCount()).toBe(5);
      await apply("poll", order[7]!, 1); // unknown slot cannot be enrolled by polling
      for (const action of ["claim", "evict", "poll", "list"] as const) await apply(action, order[0]!, 60_000, true);
      for (const op of ops) await apply(op.kind, op.id, op.elapsed, op.wrong);
    } finally { f.close(); }
  }), options);
}, timeout);

it("P2 never revives claimed or pre-tombstoned slots or lets them write ciphertext", async () => {
  const step = fc.record({ kind: fc.constantFrom("claim", "poll", "batch", "lease", "evict"), elapsed });
  await fc.assert(fc.asyncProperty(slotId, fc.boolean(), fc.array(step, { maxLength: 30 }), async (id, claimed, ops) => {
    const f = fixture();
    try {
      const slot = encodeId(id);
      const path = devicePath(id);
      expect((await f.call("PUT", recordPath(99), { json: item(99) })).status).toBe(200);
      if (claimed) expect((await f.call("PUT", path)).status).toBe(200);
      const evictedAt = now + 1;
      expect((await f.call("DELETE", path, { deviceSlot: slot, time: evictedAt })).status).toBe(200);
      const old = { slot, createdAt: claimed ? now : evictedAt, lastSeenAt: claimed ? now : evictedAt, evictedAt };
      const records = f.snapshot().records;
      for (const i of ids.filter(i => i !== id).slice(0, 5)) expect((await f.call("PUT", devicePath(i))).status).toBe(200);
      let time = evictedAt;
      const required = ["poll", "claim", "batch", "lease", "evict"].map(kind => ({ kind, elapsed: 60_000 }));
      for (const op of [...required, ...ops]) {
        time += op.elapsed;
        const args = { time, deviceSlot: slot };
        if (op.kind === "poll") {
          const res = await f.call("GET", "/changes", args);
          expect(res.status).toBe(200);
          expect(await res.json()).toMatchObject({ device: "evicted", devices: expect.arrayContaining([old]) });
        } else if (op.kind === "claim") {
          await expectError(await f.call("PUT", path, args), 403, "device_evicted");
        } else if (op.kind === "evict") {
          expect((await f.call("DELETE", path, args)).status).toBe(200);
        } else {
          const before = f.snapshot();
          const res = op.kind === "batch" ? await f.call("POST", "/records:batch", { ...args, json: { items: [item(id)] } })
            : await f.call("PUT", `/records/lease/${slot}`, { ...args, json: item(id) });
          await expectError(res, 403, "device_evicted");
          expect(f.snapshot()).toEqual(before);
        }
        expect(f.sql.prepare("SELECT slot, created_at, last_seen_at, evicted_at FROM device_slots WHERE slot = ?").get(slot))
          .toEqual({ slot, created_at: old.createdAt, last_seen_at: old.lastSeenAt, evicted_at: evictedAt });
        expect(f.snapshot().records).toEqual(records);
        expect(f.snapshot().vaults).toMatchObject([{ next_seq: 1, record_count: 1 }]);
      }
    } finally { f.close(); }
  }), options);
}, timeout);

it("P3 coalesces 500 consecutive full-roster heartbeats with zero record touches or sequence churn", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 4 }), fc.array(elapsed, { minLength: 1, maxLength: 20 }),
    async (id, steps) => {
      const f = fixture();
      try {
        const slot = encodeId(id);
        expect((await f.call("PUT", recordPath(), { json: item() })).status).toBe(200);
        for (const i of ids.slice(0, 5)) expect((await f.call("PUT", devicePath(i))).status).toBe(200);
        f.sql.exec(`CREATE TABLE heartbeat_writes (slot TEXT NOT NULL);
          CREATE TRIGGER count_presence_writes AFTER UPDATE ON device_slots BEGIN
            INSERT INTO heartbeat_writes VALUES (NEW.slot);
          END;
          ${["INSERT", "UPDATE", "DELETE"].map(op => `CREATE TRIGGER no_record_${op} BEFORE ${op} ON records
          BEGIN SELECT RAISE(ABORT, 'heartbeat touched records'); END;`).join("\n")}`);
        const count = f.sql.prepare("SELECT COUNT(*) FROM heartbeat_writes WHERE slot = ?").pluck();
        const records = f.snapshot().records;
        let time = now;
        let seen = now;
        let writes = 0;
        for (let i = 0; i < 500; i++) {
          time += i === 0 ? 59_999 : i === 1 ? 1 : steps[(i - 2) % steps.length]!;
          if (time - seen >= 60_000) { seen = time; writes++; }
          const res = await f.call("GET", "/changes?since=1", { deviceSlot: slot, time });
          expect(res.status).toBe(200);
          expect(await res.json()).toMatchObject({ device: "live", changes: [], nextSeq: 1, hasMore: false,
            devices: expect.arrayContaining([{ slot, createdAt: now, lastSeenAt: seen, evictedAt: null }]) });
          expect(count.get(slot)).toBe(writes);
        }
        expect(f.sql.prepare("SELECT COUNT(*) FROM heartbeat_writes").pluck().get()).toBe(writes);
        expect(f.snapshot().device_slots).toHaveLength(5);
        expect(f.snapshot().records).toEqual(records);
        expect(f.snapshot().vaults).toMatchObject([{ next_seq: 1, record_count: 1 }]);
      } finally { f.close(); }
    }), options);
}, timeout);

it("P4 denies provisioning and claims before any D1 writes, then wipes both live and evicted slots", async () => {
  await fc.assert(fc.asyncProperty(slotId, fc.constantFrom("record", "blob", "claim"), fc.boolean(), async (id, first, keepOther) => {
    const f = fixture();
    try {
      const empty = f.snapshot();
      type Entitlement = NonNullable<SyncOptions["entitlement"]>;
      const calls: Array<Parameters<Entitlement>[0]["op"]> = [];
      const deny = (op: "create_vault" | "claim_device"): SyncOptions => ({ async entitlement(input) {
        expect(input.vaultId).toBe(vaultId);
        calls.push(input.op);
        return input.op === op ? "payment_required" : "ok";
      } });
      const syncOptions = deny("create_vault");
      const res = first === "record" ? await f.call("PUT", recordPath(), { json: item(), syncOptions })
        : first === "blob" ? await f.call("PUT", blobPath(), { body: "blob", syncOptions })
          : await f.call("PUT", devicePath(id), { syncOptions });
      await expectError(res, 402, "payment_required");
      expect(calls.splice(0)).toEqual(["create_vault"]);
      expect(f.snapshot()).toEqual(empty);
      expect(f.bucket.calls).toBe(0);
      await expectError(await f.call("PUT", devicePath(id), { syncOptions: deny("claim_device") }), 402, "payment_required");
      expect(calls.splice(0)).toEqual(["create_vault", "claim_device"]);
      expect(f.snapshot()).toEqual(empty);

      if (keepOther) expect((await f.call("PUT", devicePath(id), { vaultId: otherVault })).status).toBe(200);
      const retained = f.snapshot();
      expect((await f.call("PUT", devicePath(id))).status).toBe(200);
      const before = f.snapshot();
      await expectError(await f.call("PUT", devicePath(id + 1), { syncOptions: deny("claim_device"), time: now + 1 }),
        402, "payment_required");
      expect(calls).toEqual(["claim_device"]);
      expect(f.snapshot()).toEqual(before);
      expect((await f.call("DELETE", devicePath(id + 1), { deviceSlot: encodeId(id) })).status).toBe(200);
      expect((await f.call("DELETE", "")).status).toBe(200);
      expect(f.snapshot()).toEqual(retained);
    } finally { f.close(); }
  }), options);
}, timeout);

it("P5 permits owner peer evictions and follower self-unlinks in any claim order", async () => {
  const order = fc.shuffledSubarray([...ids], { minLength: 4, maxLength: 4 });
  await fc.assert(fc.asyncProperty(order, fc.boolean(), elapsed, async (slots, requireDeviceHeader, delta) => {
    const f = fixture();
    try {
      const [owner, ...followers] = slots;
      const syncOptions = { requireDeviceHeader };
      const time = now + delta;
      const evict = (caller: number, target: number) => f.call("DELETE", devicePath(target), {
        deviceSlot: encodeId(caller), syncOptions, time,
      });
      for (const id of slots) expect((await f.call("PUT", devicePath(id), { syncOptions })).status).toBe(200);
      expect(await f.store.getVault(vaultId)).toMatchObject({ owner_slot: encodeId(owner!) });
      const before = f.snapshot();
      for (const caller of followers) {
        for (const target of slots.filter(id => id !== caller)) {
          await expectError(await evict(caller, target), 403, "not_vault_owner");
        }
      }
      expect(f.snapshot()).toEqual(before);

      const [self, ...peers] = followers;
      expect((await evict(self!, self!)).status).toBe(200);
      for (const peer of peers) expect((await evict(owner!, peer)).status).toBe(200);
      const live = f.sql.prepare("SELECT slot FROM device_slots WHERE evicted_at IS NULL").pluck().all();
      expect(live).toEqual([encodeId(owner!)]);
    } finally { f.close(); }
  }), options);
}, timeout);
