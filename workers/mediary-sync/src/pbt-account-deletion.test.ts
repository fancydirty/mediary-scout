import fc from "fast-check";
import { expect, it } from "vitest";
import { accountId, activeCinema, address, billingFixture, device, expectGone, order, parallel, settle } from "./billing-fixture.js";
import { maintain } from "./blobs.js";
import { DAY, MINUTE } from "./store.js";
import { otherVault, vaultId } from "./test-fixture.js";

const seed = 0x5a11;

it("keeps 5-minute consent single-use, isolates receipts, and never joins a replacement account to its predecessor", async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom("portal" as const, "desktop" as const, "nas" as const),
    fc.boolean(), fc.integer({ min: 0, max: 5 * MINUTE - 1 }), fc.integer({ min: 0, max: 12 }),
    async (surface, cinema, elapsed, orphans) => {
      const f = billingFixture();
      try {
        const owner = await device(f, surface);
        const session = await owner.login();
        const id = accountId(f.sql);
        if (cinema) {
          activeCinema(f.sql, id, f.clock.now);
          for (let i = 0; i < orphans; i++) await f.bucket.put(vaultId + "/orphan/" + i, new ArrayBuffer(i));
        }
        await f.bucket.put(otherVault + "/keep", new ArrayBuffer(7));
        order(f.sql, id, "late");
        const intent = await owner.intent(session);
        f.advance(elapsed);
        const accepted = await parallel(3, () => owner.remove(session, intent));
        expect(accepted.filter(r => r.status === 202)).toHaveLength(1);
        await f.flush();
        expect((await owner.me(session)).status).toBe(401);
        expect(f.sql.prepare("SELECT count(*) FROM sync_accounts").pluck().get()).toBe(0);
        expect(f.sql.prepare("SELECT count(*) FROM login_sessions").pluck().get()).toBe(0);
        expect(f.sql.prepare("SELECT count(*) FROM otp_challenges").pluck().get()).toBe(0);
        expect(f.sql.prepare("SELECT count(*) FROM deletion_intents").pluck().get()).toBe(0);
        if (cinema) expectGone(f.sql, vaultId);
        expect([...f.bucket.objects.keys()]).toEqual([otherVault + "/keep"]);
        const status = await (await f.status(intent.receipt)).json();
        expect(status).toEqual({ state: "done", doneAt: f.clock.now, acceptedAt: f.clock.now, message: "账号已注销" });
        const doneAt = f.clock.now;
        expect(f.sql.prepare("SELECT bucket FROM otp_window WHERE bucket LIKE 'mail:%' OR bucket LIKE 'inbox:%'").all()).toEqual([]);
        const fresh = await owner.login(address);
        expect(accountId(f.sql)).not.toBe(id);
        expect(settle(f.sql, "late", f.clock.now + 1)).toBe(1);
        expect((await owner.refresh(fresh)).passEnd).toBe(0);
        expect((await owner.remove(fresh, intent)).status).not.toBe(202);
        expect(f.sql.prepare("SELECT count(*) FROM pass_grants").pluck().get()).toBe(0);
        f.advance(doneAt + 7 * DAY - 1 - f.clock.now);
        expect((await f.status(intent.receipt)).status).toBe(200);
        f.advance(1);
        await maintain(f.store, f.bucket, f.clock.now);
        expect((await f.status(intent.receipt)).status).toBe(401);
      } finally { await f.flush(); f.close(); }
    }), { seed, numRuns: 20, examples: [["portal", false, 299999, 0], ["portal", true, 299999, 7], ["desktop", false, 0, 0]] });
}, 30_000);

it("never turns an old confirmation into consent for changed paid time", async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.integer({ min: 1, max: 10 }), async (paymentFirst, copies) => {
    const f = billingFixture();
    try {
      const app = await device(f);
      const s = await app.login();
      const id = accountId(f.sql);
      activeCinema(f.sql, id, f.clock.now);
      const proof = await app.intent(s);
      order(f.sql, id, "competing");
      if (paymentFirst) expect(settle(f.sql, "competing", f.clock.now)).toBe(1);
      const results = await parallel(copies, () => app.remove(s, proof));
      if (!paymentFirst) expect(settle(f.sql, "competing", f.clock.now)).toBe(1);
      await f.flush();
      expect(results.filter(r => r.status === 202)).toHaveLength(Number(!paymentFirst));
      expect(f.sql.prepare("SELECT state FROM pass_orders WHERE ref='competing'").pluck().get()).toBe("paid");
      if (paymentFirst) {
        expect(f.sql.prepare("SELECT count(*) FROM pass_grants").pluck().get()).toBe(2);
        expect(f.sql.prepare("SELECT count(*) FROM erase_jobs").pluck().get()).toBe(0);
        expect((await app.refresh(s)).passEnd).toBe(f.clock.now - MINUTE + 60 * DAY);
      } else {
        expectGone(f.sql, vaultId);
        expect(f.sql.prepare("SELECT count(*) FROM pass_grants").pluck().get()).toBe(0);
        expect(f.sql.prepare("SELECT count(*) FROM sync_accounts").pluck().get()).toBe(0);
      }
    } finally { await f.flush(); f.close(); }
  }), { seed: seed + 1, numRuns: 12, examples: [[true, 5], [false, 5]] });
}, 30_000);
