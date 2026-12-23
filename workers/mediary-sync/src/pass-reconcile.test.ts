import { afterEach, beforeEach, expect, it } from "vitest";
import { order, parallel } from "./billing-fixture.js";
import worker from "./index.js";
import { DAY, MINUTE } from "./store.js";
import { now } from "./test-fixture.js";
import { buyer, event, month, payment, paymentsFixture, store, type PaymentsFixture } from "./waffo-fixture.js";

let f: PaymentsFixture;
beforeEach(() => { f = paymentsFixture(); });
afterEach(() => f.close());

function row(ref: string) {
  return f.sql.prepare("SELECT state,query_after,checkout_box IS NOT NULL AS resumable FROM pass_orders WHERE ref=?")
    .get(ref) as { state: string; query_after: number; resumable: number };
}
function seed(ref: string, state = "pending", due = now) {
  const id = "account-" + ref;
  f.sql.prepare("INSERT INTO sync_accounts(id,email_tag,email_box,created_at) VALUES(?,?,x'01',0)").run(id, id);
  // Use an immutable quote at insert (the production trigger forbids edits).
  f.sql.prepare(`INSERT INTO pass_orders(ref,account_id,request_id,env,store_id,product_id,price_cents,currency,days,
    terms_rev,privacy_rev,accepted_at,query_after,state,checkout_until)
    VALUES(?,?,?,'test',?,?,1000,'CNY',30,'2','2',?,?,?,?)`)
    .run(ref, id, ref, store, month, now, due, state, now + 30 * MINUTE);
}
function clockTick(cron?: string) {
  return new Promise<void>((resolve, reject) => {
    worker.scheduled({ scheduledTime: f.clock.now, ...(cron ? { cron } : {}) }, f.env,
      { waitUntil(work) { void work.then(() => resolve(), reject); } });
  });
}

it("drains multiple bounded batches at most once across overlapping scheduled events and recovers missed webhooks", async () => {
  for (let i = 0; i < 10; i++) {
    const ref = "ref_" + i;
    seed(ref, ["pending", "unknown", "creating", "expired"][i % 4]!);
    f.payments.set(ref, [payment(ref)]);
  }
  seed("too_soon", "pending", now + 1);
  await clockTick();
  expect(f.query).toHaveBeenCalledTimes(10);
  await parallel(4, () => clockTick());
  expect(f.query).toHaveBeenCalledTimes(10);
  expect(f.sql.prepare("SELECT count(*) FROM pass_grants WHERE ends_at=?").pluck().get(now + 30 * DAY)).toBe(10);
  expect(row("too_soon").state).toBe("pending");
  expect(f.sql.prepare("SELECT count(*) FROM pass_events").pluck().get()).toBe(0);
});

it("runs only reconcileDue on the 5-minute cron, caps each run at 4x8=32 orders, and keeps daily maintenance on 0 4 * * *", async () => {
  for (let i = 0; i < 34; i++) {
    const ref = "cap_" + String(i).padStart(2, "0");
    seed(ref, "pending");
    f.payments.set(ref, [payment(ref)]);
  }
  f.sql.exec("INSERT INTO otp_window VALUES('global',0,'stale')");
  await clockTick("*/5 * * * *");
  expect(f.query).toHaveBeenCalledTimes(32);
  expect(f.sql.prepare("SELECT count(*) FROM otp_window").pluck().get()).toBe(1);
  await clockTick("0 4 * * *");
  expect(f.query).toHaveBeenCalledTimes(34);
  expect(f.sql.prepare("SELECT count(*) FROM otp_window").pluck().get()).toBe(0);
  expect(f.sql.prepare("SELECT count(*) FROM pass_grants WHERE ends_at=?").pluck().get(now + 30 * DAY)).toBe(34);
});

it("uses the original checkout window, backs off, retires unpayable sessions and checks late payments during grace", async () => {
  const b = await buyer(f);
  const { ref, checkoutUntil } = await b.buy();
  await f.scheduled();
  expect(f.query).not.toHaveBeenCalled();
  for (const delay of [3000, 5000, 10000, 20000, 30000]) {
    expect(row(ref).query_after).toBe(f.clock.now + delay);
    f.advance(delay);
    await f.scheduled();
  }
  expect(row(ref)).toMatchObject({ state: "pending", resumable: 1 });
  f.clock.now = checkoutUntil;
  await f.scheduled();
  expect(row(ref)).toEqual({ state: "expired", query_after: checkoutUntil + 5 * MINUTE, resumable: 0 });
  f.payments.set(ref, [payment(ref)]);
  f.advance(5 * MINUTE);
  await f.scheduled();
  expect(row(ref).state).toBe("paid");
  expect(f.sql.prepare("SELECT expires_at FROM sync_accounts").pluck().get()).toBe(f.clock.now + 30 * DAY);
  seed("old", "expired");
  f.clock.now = checkoutUntil + DAY + 1;
  await f.scheduled();
  expect(row("old").state).toBe("expired");
  // Final grace check runs once even slightly past checkoutUntil + DAY, then stops.
  expect(f.query.mock.calls.filter(([v]) => v.orderMerchantExternalId === "old")).toHaveLength(1);
  expect(row("old").query_after).toBe(Number.MAX_SAFE_INTEGER);
  f.advance(60 * MINUTE);
  await f.scheduled();
  expect(f.query.mock.calls.filter(([v]) => v.orderMerchantExternalId === "old")).toHaveLength(1);
});

it("reclaims a failed lookup, keeps pending evidence unresolved and runs S1 cleanup despite provider faults", async () => {
  seed("lost");
  seed("other");
  f.sql.exec("INSERT INTO otp_window VALUES('global',0,'stale')");
  f.query.mockRejectedValueOnce(new Error("provider unavailable"));
  f.payments.set("other", [payment("other")]);
  await expect(f.scheduled()).rejects.toThrow("maintenance incomplete");
  expect(f.sql.prepare("SELECT count(*) FROM otp_window").pluck().get()).toBe(0);
  expect(row("other").state).toBe("paid");
  expect(row("lost").query_after).toBe(now + 2 * MINUTE);
  f.clock.now = now + 30 * MINUTE;
  f.payments.set("lost", [payment("lost", "10.00", { status: "pending" })]);
  await f.scheduled();
  expect(row("lost").state).toBe("pending");
  f.advance(5 * MINUTE);
  f.payments.set("lost", [payment("lost")]);
  await f.scheduled();
  expect(row("lost").state).toBe("paid");
});

it("keeps billing running during a failed S1 sweep and never crosses a store or environment boundary", async () => {
  seed("ours");
  f.payments.set("ours", [payment("ours")]);
  seed("retired", "expired", now + DAY);
  order(f.sql, "account-retired", "old-store", 30);
  f.sql.exec("INSERT INTO otp_window VALUES('global',0,'stale'); CREATE TRIGGER fail_otp BEFORE DELETE ON otp_window BEGIN SELECT RAISE(ABORT,'fault'); END");
  await expect(f.scheduled()).rejects.toThrow("maintenance incomplete");
  expect(row("ours").state).toBe("paid");
  expect(row("old-store").state).toBe("pending");
  expect(f.query).toHaveBeenCalledTimes(1);
});

it("holds a failed final page and applies cumulative refund evidence before a delayed completion", async () => {
  const b = await buyer(f);
  const { ref } = await b.buy();
  const failed = Array.from({ length: 20 }, (_, i) => payment(ref, "10.00", { status: "failed", id: "failed" + i }));
  f.query.mockResolvedValueOnce({ data: { payments: [payment(ref), ...failed.slice(1)] } })
    .mockRejectedValueOnce(new Error("transport failure"));
  expect((await b.check(ref)).status).toBe(503);
  expect(f.sql.prepare("SELECT count(*) FROM pass_grants").pluck().get()).toBe(0);
  f.payments.set(ref, [...failed, payment(ref, "10.00", { refundedAmount: { currency: "CNY", display: "10", amount: 1000 } })]);
  expect(await (await b.check(ref)).json()).toMatchObject({ state: "refunded", passEnd: 0 });
  expect((await f.hook(event(ref))).status).toBe(200);
  expect(f.sql.prepare("SELECT count(*) FROM pass_grants").pluck().get()).toBe(0);
});

it.each([
  { orderMerchantExternalId: "other" }, { storeId: "other" }, { testMode: false }, { testMode: undefined },
  { amount: { amount: "10", display: "10.00", currency: "CNY" } }, { amount: { amount: "1000", currency: "CNY" } },
  { refundedAmount: { amount: "1000", display: "10.00", currency: "USD" } },
  { refundedAmount: { amount: "200", display: "2.00", currency: "CNY" } }, { orderId: "" }, { id: "" },
])("on a conflicting GraphQL row holds the account unchanged %#", async overrides => {
  const b = await buyer(f);
  const { ref } = await b.buy();
  f.payments.set(ref, [payment(ref, "10.00", overrides)]);
  expect(await (await b.check(ref)).json()).toMatchObject({ state: "review", passEnd: 0 });
  expect(f.sql.prepare("SELECT count(*) FROM pass_grants").pluck().get()).toBe(0);
});

it("discovers a full refund via Cron GraphQL recheck even when the refund webhook is lost", async () => {
  const b = await buyer(f);
  const { ref } = await b.buy();
  f.payments.set(ref, [payment(ref, "10.00", { isFullyRefunded: false, refundedAmount: { amount: "0", display: "0.00", currency: "CNY" } })]);
  expect((await b.check(ref)).status).toBe(200);
  expect(await (await b.read(ref)).json()).toMatchObject({ state: "paid", passEnd: now + 30 * DAY });
  // Simulate a lost refund webhook and advance past the 6-hour paid recheck interval.
  f.payments.set(ref, [payment(ref, "10.00", { isFullyRefunded: true, refundedAmount: { amount: "1000", display: "10.00", currency: "CNY" } })]);
  f.advance(6 * 60 * MINUTE);
  await f.scheduled();
  expect(row(ref).state).toBe("refunded");
  expect(f.sql.prepare("SELECT expires_at FROM sync_accounts").pluck().get()).toBe(f.clock.now);
});

it("treats missing refundedAmount with isFullyRefunded=false as review, not paid", async () => {
  const { paymentEvidence } = await import("./waffo-evidence.js");
  const quote = { ref: "r1", env: "test" as const, store_id: store, product_id: month, price_cents: 1000, currency: "CNY" as const, days: 30 as const };
  expect(paymentEvidence(quote, [payment("r1", "10.00", { isFullyRefunded: false, refundedAmount: null })])).toEqual({ state: "review" });
  expect(paymentEvidence(quote, [payment("r1", "10.00", { isFullyRefunded: false, refundedAmount: undefined })])).toEqual({ state: "review" });
  expect(paymentEvidence(quote, [payment("r1", "10.00", { isFullyRefunded: false, refundedAmount: { amount: "0", display: "0.00", currency: "CNY" } })]))
    .toMatchObject({ state: "paid" });
});
