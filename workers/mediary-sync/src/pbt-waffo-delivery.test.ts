import fc from "fast-check";
import { expect, it } from "vitest";
import { accountId, parallel } from "./billing-fixture.js";
import { DAY, MINUTE } from "./store.js";
import { now } from "./test-fixture.js";
import { buyer, event, payment, paymentsFixture } from "./waffo-fixture.js";

const seed = 2026122204;
const channels = ["wechat_pay", "alipay"] as const;
const variants = channels.flatMap(channel => (["month", "year"] as const).map(plan => ({
  channel, plan, price: plan === "month" ? "10.00" : "68.00", days: plan === "month" ? 30 : 365,
})));

it.each(variants)("settles $channel $plan once across 12 callers, then debits once across 8 while keeping a renewal", async v => {
  await fc.assert(fc.asyncProperty(fc.integer({ min: 0, max: v.days * DAY - 1 }), fc.nat(11), async (delay, first) => {
    const f = paymentsFixture();
    try {
      const b = await buyer(f);
      const { ref } = await b.buy(v.plan);
      const status = (id: string) => f.sql.prepare("SELECT * FROM pass_grants WHERE ref=?").get(id);
      const completed = event(ref, v.price, "order.completed", { paymentMethod: v.channel });
      f.payments.set(ref, [payment(ref, v.price)]);
      const paid = await parallel(12, i => {
        if (i === first) return b.check(ref);
        return f.hook(i % 2 ? completed : { ...completed, id: crypto.randomUUID() });
      });
      expect(paid.every(r => r.status === 200)).toBe(true);
      expect(status(ref)).toMatchObject({ credited_at: now, starts_at: now, ends_at: now + v.days * DAY, revoked_at: null });
      expect(f.sql.prepare("SELECT expires_at,revision FROM sync_accounts").get())
        .toEqual({ expires_at: now + v.days * DAY, revision: 1 });
      const next = await b.buy();
      expect((await f.hook(event(next.ref))).status).toBe(200);
      f.advance(delay);
      const refunded = event(ref, v.price, "refund.succeeded", { paymentMethod: v.channel });
      const results = await parallel(8, i => f.hook(i % 2 ? refunded : { ...refunded, id: crypto.randomUUID() }));
      expect(results.every(r => r.status === 200)).toBe(true);
      expect((await f.hook({ ...completed, id: crypto.randomUUID() })).status).toBe(200);
      expect(status(ref)).toMatchObject({ unused_ms: v.days * DAY - delay, revoked_at: now + delay });
      expect(status(next.ref)).toMatchObject({ starts_at: now + delay, ends_at: now + delay + 30 * DAY, revoked_at: null });
      expect(f.sql.prepare("SELECT expires_at,revision FROM sync_accounts").get())
        .toEqual({ expires_at: now + delay + 30 * DAY, revision: 3 });
      expect(f.sql.prepare("SELECT count(*) FROM pass_grants").pluck().get()).toBe(2);
    } finally { f.close(); }
  }), { seed, numRuns: 5, examples: [[0, 0], [v.days * DAY - 1, 11]] });
}, 30_000);

it.each(variants)("rechecks canceled, unknown, missed and refund-first $channel $plan without a second creation", async v => {
  await fc.assert(fc.asyncProperty(fc.constantFrom("canceled", "missed", "timeout", "refundFirst"), fc.nat(9000),
    async (scenario, lag) => {
      const f = paymentsFixture();
      try {
        const b = await buyer(f);
        if (scenario === "timeout") f.create.mockRejectedValueOnce(new Error("unknown"));
        const response = await b.post(b.consent(v.plan));
        const { ref, state } = await response.json();
        expect(state).toBe(scenario === "timeout" ? "unknown" : "pending");
        expect((await b.post()).status).toBe(409);
        const row = payment(ref, v.price, { paymentMethod: v.channel });
        if (scenario === "refundFirst") {
          expect((await f.hook(event(ref, v.price, "refund.succeeded"))).status).toBe(200);
          expect((await f.hook(event(ref, v.price))).status).toBe(200);
          f.payments.set(ref, [row]); // delayed stale scan
          expect(await (await b.check(ref)).json()).toMatchObject({ state: "refunded", passEnd: 0 });
          expect(f.sql.prepare("SELECT count(*) FROM pass_grants").pluck().get()).toBe(0);
        } else {
          const cancel = scenario === "canceled";
          f.payments.set(ref, [cancel ? { ...row, status: "canceled" } : row]);
          f.advance((cancel ? 30 * MINUTE : 3000) + lag);
          await f.scheduled();
          expect(f.sql.prepare("SELECT state FROM pass_orders").pluck().get()).toBe(cancel ? "expired" : "paid");
          expect(f.sql.prepare("SELECT expires_at FROM sync_accounts").pluck().get()).toBe(cancel ? 0 : f.clock.now + v.days * DAY);
        }
        expect(f.create).toHaveBeenCalledTimes(1);
      } finally { f.close(); }
    }), { seed: seed + 1, numRuns: 8, examples: [["canceled", 0], ["missed", 1], ["timeout", 0], ["refundFirst", 1]] });
}, 30_000);

it("records detached payments and refunds without recrediting a replacement account or recreating an identity", async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.boolean(), fc.integer({ min: 1, max: 6 }), async (rejoin, byQuery, copies) => {
    const f = paymentsFixture();
    try {
      const b = await buyer(f);
      const previous = accountId(f.sql);
      const { ref } = await b.buy();
      expect((await b.remove(b.session, await b.intent(b.session))).status).toBe(202);
      if (rejoin) {
        f.advance();
        await buyer(f);
        expect(accountId(f.sql)).not.toBe(previous);
      }
      if (byQuery) {
        f.payments.set(ref, [payment(ref)]);
        await f.scheduled();
      }
      const paid = await parallel(copies, () => f.hook(event(ref)));
      expect(paid.every(r => r.status === 200)).toBe(true);
      expect(f.sql.prepare("SELECT account_id,request_id,checkout_box,checkout_until,state,payment_id FROM pass_orders").get())
        .toEqual({ account_id: null, request_id: null, checkout_box: null, checkout_until: null, state: "paid", payment_id: "PAY_" + ref });
      expect(f.sql.prepare("SELECT count(*) FROM pass_events WHERE outcome='detached'").pluck().get()).toBe(copies + Number(byQuery));
      expect((await f.hook(event(ref, "10.00", "refund.succeeded"))).status).toBe(200);
      expect(f.sql.prepare("SELECT state FROM pass_orders").pluck().get()).toBe("refunded");
      expect(f.sql.prepare("SELECT count(*) FROM pass_grants").pluck().get()).toBe(0);
      expect(f.sql.prepare("SELECT expires_at FROM sync_accounts").all()).toEqual(rejoin ? [{ expires_at: 0 }] : []);
    } finally { f.close(); }
  }), { seed: seed + 2, numRuns: 10, examples: [[true, true, 6], [false, false, 3]] });
}, 30_000);

it("isolates modes and stores and puts conflicting currency or price into review", async () => {
  await fc.assert(fc.asyncProperty(fc.constantFrom("mode", "store", "currency", "amount"), fc.integer({ min: 1, max: 999 }),
    async (fault, difference) => {
      const f = paymentsFixture();
      try {
        const b = await buyer(f);
        const { ref } = await b.buy();
        const data = fault === "currency" ? { currency: "USD" } : fault === "amount"
          ? { listPrice: { total: String(10 + difference) } } : {};
        const delivery = event(ref, "10.00", "order.completed", data);
        if (fault === "mode") delivery.mode = "prod";
        if (fault === "store") delivery.storeId += "_other";
        const mismatch = fault === "mode" || fault === "store";
        expect((await f.hook(delivery)).status).toBe(mismatch ? 403 : 200);
        expect(await (await b.read(ref)).json()).toMatchObject({ state: mismatch ? "pending" : "review", passEnd: 0 });
        expect(f.sql.prepare("SELECT count(*) FROM pass_grants").pluck().get()).toBe(0);
      } finally { f.close(); }
    }), { seed: seed + 3, numRuns: 12, examples: [["mode", 1], ["store", 1], ["currency", 1], ["amount", 1]] });
}, 30_000);
