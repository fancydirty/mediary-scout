import fc from "fast-check";
import { expect, it } from "vitest";
import { expectGone, managed, order, parallel, settle } from "./billing-fixture.js";
import { maintain } from "./blobs.js";
import { runErase, type EraseTarget } from "./erase.js";
import { retentionCandidates, scheduleRetention } from "./retention.js";
import { DAY } from "./store.js";
import { fixture, now, vaultId } from "./test-fixture.js";

const seed = 20261222;
const retention = 15_552_000_000;
const meter = (f: ReturnType<typeof fixture>) =>
  f.sql.prepare("SELECT expires_at FROM sync_accounts WHERE id=?").pluck().get(vaultId) as number;

it("protects a paid idle host and every millisecond of grace, then queues only once independently of last_seen_at", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 1200 }), fc.integer({ min: 0, max: DAY - 1 }),
    fc.boolean(), async (idleDays, skew, online) => {
      const f = fixture();
      try {
        const expiry = now + 365 * DAY + skew;
        const boundary = expiry + retention;
        managed(f, vaultId, expiry);
        f.sql.prepare("UPDATE vaults SET last_seen_at=?").run(now - idleDays * DAY);
        await f.bucket.put(vaultId + "/unindexed", new ArrayBuffer(3));
        await maintain(f.store, f.bucket, now + 240 * DAY);
        await maintain(f.store, f.bucket, boundary - 1);
        expect(f.bucket.objects.size).toBe(1);
        expect(f.sql.prepare("SELECT wiping FROM vaults").pluck().get()).toBe(0);
        expect(f.sql.prepare("SELECT purge_at FROM retention_candidates").pluck().get()).toBe(boundary);
        expect(await retentionCandidates(f.db, boundary - 1)).toEqual([]);
        if (online) f.sql.prepare("UPDATE vaults SET last_seen_at=?").run(boundary);
        const page = await retentionCandidates(f.db, boundary);
        expect(page).toHaveLength(1);
        expect(await scheduleRetention(f.db, page[0]!, boundary - 1)).toBe(false);
        const attempts = await parallel(8, () => scheduleRetention(f.db, page[0]!, boundary));
        expect(attempts.filter(Boolean)).toHaveLength(1);
        expect(await retentionCandidates(f.db, boundary)).toEqual([]);
        expect(f.sql.prepare("SELECT state,reason,requested_at FROM erase_jobs").all())
          .toEqual([{ state: "queued", reason: "retention", requested_at: boundary }]);
        await maintain(f.store, f.bucket, boundary);
        expectGone(f.sql, vaultId);
        expect(f.bucket.objects.size).toBe(0);
        expect(meter(f)).toBe(expiry);
        expect(f.sql.prepare("SELECT vault_id,kek_version,master_box FROM sync_accounts").get())
          .toEqual({ vault_id: null, kek_version: null, master_box: null });
      } finally { f.close(); }
    }), { seed, numRuns: 30, examples: [[0, 0, false]] });
}, 30_000);

it("linearizes renewal against seven queued scans without reversing a committed freeze or losing any late grant", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 7 }), fc.constantFrom(30 as const, 365 as const),
    async (position, days) => {
      const f = fixture();
      try {
        managed(f, vaultId, now - retention);
        const [candidate] = await retentionCandidates(f.db, now);
        order(f.sql, vaultId, "renew", days);
        const outcomes = await parallel(8, async i => i === position
          ? settle(f.sql, "renew", now) === 1
          : scheduleRetention(f.db, candidate!, now));
        const frozen = f.sql.prepare("SELECT wiping FROM vaults").pluck().get() as number;
        expect(frozen).toBe(Number(position > 0));
        expect(outcomes.filter(Boolean)).toHaveLength(1 + frozen);
        expect(meter(f)).toBe(now + days * DAY);
        expect(await scheduleRetention(f.db, candidate!, now)).toBe(false);
        expect(f.sql.prepare("SELECT count(*) FROM erase_jobs").pluck().get()).toBe(frozen);
        if (frozen) {
          const job = f.sql.prepare("SELECT id,vault_id,incarnation FROM erase_jobs").get() as EraseTarget;
          expect(await runErase(f.db, f.bucket, job, () => now + 1)).toBe(true);
          expectGone(f.sql, vaultId);
        } else {
          expect(f.sql.prepare("SELECT vault_id FROM sync_accounts").pluck().get()).toBe(vaultId);
        }
        expect(meter(f)).toBe(now + days * DAY);
        expect(f.sql.prepare("SELECT count(*) FROM pass_grants").pluck().get()).toBe(1);
      } finally { f.close(); }
    }), { seed: seed + 1, numRuns: 24, examples: [[0, 30], [7, 365]] });
}, 30_000);

it("computes the retention clock from actual remaining time after a refund, never from the refund request", async () => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: 450 }), fc.boolean(), async (elapsed, more) => {
    const f = fixture();
    try {
      managed(f, vaultId, 0);
      expect(await retentionCandidates(f.db, now)).toEqual([]);
      order(f.sql, vaultId, "year", 365);
      settle(f.sql, "year", now);
      if (more) { order(f.sql, vaultId, "month"); settle(f.sql, "month", now + 1); }
      const at = now + elapsed * DAY;
      expect(settle(f.sql, "year", at, true)).toBe(1);
      const expiry = now + (Math.min(365, elapsed) + Number(more) * 30) * DAY;
      expect(meter(f)).toBe(expiry);
      expect(await retentionCandidates(f.db, expiry + retention - 1)).toEqual([]);
      expect(await retentionCandidates(f.db, expiry + retention)).toHaveLength(1);
    } finally { f.close(); }
  }), { seed: seed + 2, numRuns: 25 });
});
