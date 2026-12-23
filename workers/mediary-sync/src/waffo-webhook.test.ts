import { afterEach, beforeEach, expect, it } from "vitest";
import { accountId, address, origin } from "./billing-fixture.js";
import worker from "./index.js";
import { DAY } from "./store.js";
import { now } from "./test-fixture.js";
import { buyer, event, payment, paymentsFixture, signature, year, type PaymentsFixture } from "./waffo-fixture.js";

let f: PaymentsFixture;
beforeEach(() => { f = paymentsFixture(); });
afterEach(() => f.close());

it("bounds the original stream, requires the exact environment and store and does not trust a caller identity", async () => {
  const b = await buyer(f);
  const { ref } = await b.buy();
  const value = event(ref);
  const body = JSON.stringify(value, null, 1);
  expect((await f.rawHook(body, null)).status).toBe(401);
  expect((await f.rawHook(body, "invalid")).status).toBe(401);
  expect((await f.rawHook(body + " ", signature(body))).status).toBe(401);
  expect((await f.rawHook(body, signature(body, now, true))).status).toBe(401);
  expect((await f.rawHook(body, signature(body), { "Content-Length": "65537" })).status).toBe(413);
  expect((await f.rawHook(body + " ".repeat(65536))).status).toBe(413);
  expect((await f.hook({ ...value, mode: "prod" })).status).toBe(403);
  expect((await f.hook({ ...value, storeId: "STO_other" })).status).toBe(403);
  expect((await f.hook({ ...value, id: undefined })).status).toBe(400);
  expect(f.sql.prepare("SELECT count(*) FROM pass_events").pluck().get()).toBe(0);
  expect(f.sql.prepare("SELECT count(*) FROM pass_grants").pluck().get()).toBe(0);
  const result = await f.rawHook(body, signature(body), { Origin: "https://external.example.org", Authorization: "Bearer ignored" });
  expect(result.status).toBe(200);
  expect(result.headers.get("Cache-Control")).toBe("no-store");
  expect(await result.text()).not.toContain(ref);
  const signed = new Request("https://sync.mediaryscout.app/v2/billing/waffo/webhook",
    { method: "POST", body, headers: { "X-Waffo-Signature": signature(body) } });
  expect((await worker.fetch(signed, f.env)).status).toBe(403);
});

it("rolls the grant back if the receipt cannot be stored, retries once and never retains the payload", async () => {
  const b = await buyer(f);
  const { ref } = await b.buy();
  const delivery = event(ref, "10.00", "order.completed", { buyerEmail: address, metadata: { note: "private note" } });
  f.sql.exec("CREATE TRIGGER fail_delivery BEFORE INSERT ON pass_events BEGIN SELECT RAISE(ABORT,'fault'); END");
  expect((await f.hook(delivery)).status).toBe(503);
  expect(f.sql.prepare("SELECT state FROM pass_orders").pluck().get()).toBe("pending");
  expect(f.sql.prepare("SELECT expires_at FROM sync_accounts").pluck().get()).toBe(0);
  f.sql.exec("DROP TRIGGER fail_delivery");
  expect((await f.hook(delivery)).status).toBe(200);
  expect((await f.hook(delivery)).status).toBe(200);
  const receipts = f.sql.prepare("SELECT * FROM pass_events").all();
  expect(receipts).toEqual([{ delivery_id: delivery.id, ref, received_at: now, kind: "order.completed", env: "test", outcome: "paid" }]);
  expect(f.sql.prepare("SELECT count(*) FROM pass_grants").pluck().get()).toBe(1);
  const next = await b.buy();
  expect((await f.hook({ ...event(next.ref), id: delivery.id })).status).toBe(200);
  expect((await (await b.read(next.ref)).json()).state).toBe("pending");
});

it.each([
  { productId: year }, { paymentId: "" }, { orderId: "" }, { paymentStatus: "failed" }, { currency: "USD" },
  { listPrice: { total: "10.001" } }, { listPrice: { total: "9.99" } }, { listPrice: undefined, amount: "10.00" },
  { chargedAmount: "0" }, { listPrice: { total: 10 } },
])("holds conflicted proof for review with no grant %#", async change => {
  const b = await buyer(f);
  const { ref } = await b.buy();
  expect((await f.hook(event(ref, "10.00", "order.completed", change))).status).toBe(200);
  expect(await (await b.read(ref)).json()).toMatchObject({ state: "review", passEnd: 0 });
  expect(f.sql.prepare("SELECT outcome FROM pass_events").pluck().get()).toBe("review");
  expect(f.sql.prepare("SELECT count(*) FROM pass_grants").pluck().get()).toBe(0);
  expect((await f.hook(event(ref))).status).toBe(200);
  expect(f.sql.prepare("SELECT count(*) FROM pass_grants").pluck().get()).toBe(0);
});

it("binds both provider identifiers across orders, and records a signed unmatched event without any supplied personal data", async () => {
  const b = await buyer(f);
  const { ref } = await b.buy();
  await f.hook(event(ref));
  for (const collision of [{ paymentId: "PAY_" + ref }, { orderId: "ORD_" + ref }]) {
    const next = await b.buy();
    expect((await f.hook(event(next.ref, "10.00", "order.completed", collision))).status).toBe(200);
    expect(await (await b.read(next.ref)).json()).toMatchObject({ state: "review", passEnd: now + 30 * DAY });
  }
  expect((await f.hook(event(address))).status).toBe(200);
  expect(f.sql.prepare("SELECT ref,outcome FROM pass_events ORDER BY rowid DESC LIMIT 1").get())
    .toEqual({ ref: null, outcome: "unmatched" });
  expect(f.sql.prepare("SELECT count(*) FROM pass_grants").pluck().get()).toBe(1);
});

it("distinguishes a failed refund, a partial refund and a cumulative full refund reported without paymentId", async () => {
  const b = await buyer(f);
  const { ref } = await b.buy();
  await f.hook(event(ref));
  f.advance(1);
  expect((await f.hook(event(ref, "10.00", "refund.failed"))).status).toBe(200);
  expect(await (await b.read(ref)).json()).toMatchObject({ state: "paid", passEnd: now + 30 * DAY });
  f.payments.set(ref, [payment(ref, "10.00", { refundedAmount: { display: "3.00", amount: "300", currency: "CNY" } })]);
  expect((await f.hook(event(ref, "10.00", "refund.succeeded", { refundedAmount: "3.00" }))).status).toBe(200);
  expect(await (await b.read(ref)).json()).toMatchObject({ state: "review", passEnd: now + 30 * DAY });
  expect(f.sql.prepare("SELECT state FROM pass_orders").pluck().get()).toBe("paid");
  f.payments.set(ref, [payment(ref, "10.00", { refundedAmount: { display: "10.00", amount: "1000", currency: "CNY" } })]);
  expect((await f.hook(event(ref, "10.00", "refund.succeeded", { paymentId: undefined, refundedAmount: "7" }))).status).toBe(200);
  expect(await (await b.read(ref)).json()).toMatchObject({ state: "refunded", passEnd: now + 1 });
  expect(f.sql.prepare("SELECT unused_ms FROM pass_grants").pluck().get()).toBe(30 * DAY - 1);
});

it("requires a durable receipt even if a write returns no rows and does not throw", async () => {
  const b = await buyer(f);
  const { ref } = await b.buy();
  f.sql.exec("CREATE TRIGGER skip_event BEFORE INSERT ON pass_events BEGIN SELECT RAISE(IGNORE); END");
  expect((await f.hook(event(ref))).status).toBe(503);
  expect(f.sql.prepare("SELECT state FROM pass_orders").pluck().get()).toBe("pending");
  expect(f.sql.prepare("SELECT count(*) FROM pass_grants").pluck().get()).toBe(0);
});

it("orders overlapping isolate clocks so a refund cannot consume a millisecond of the just-credited next pass", async () => {
  const b = await buyer(f);
  const first = await b.buy();
  await f.hook(event(first.ref));
  f.advance(500);
  const next = await b.buy();
  await f.hook(event(next.ref));
  f.advance(-1);
  expect((await f.hook(event(first.ref, "10.00", "refund.succeeded"))).status).toBe(200);
  expect(f.sql.prepare("SELECT credited_at,starts_at,ends_at FROM pass_grants WHERE ref=?").get(next.ref)).toEqual({
    credited_at: now + 500, starts_at: now + 500, ends_at: now + 500 + 30 * DAY,
  });
});

it("retains a paid segment on a mismatched refund identity and accepts only the original payment", async () => {
  const b = await buyer(f);
  const { ref } = await b.buy();
  await f.hook(event(ref));
  for (const overrides of [{ orderId: "other" }, { paymentId: "other" }, { originalChargedAmount: "11.00" }]) {
    expect((await f.hook(event(ref, "10.00", "refund.succeeded", overrides))).status).toBe(200);
    expect(await (await b.read(ref)).json()).toMatchObject({ state: "review", passEnd: now + 30 * DAY });
  }
  await f.hook(event(ref, "10.00", "refund.succeeded"));
  expect(f.sql.prepare("SELECT expires_at FROM sync_accounts WHERE id=?").pluck().get(accountId(f.sql))).toBe(now);
});

it("does not credit a later order.completed when a signed refund is awaiting its original payment", async () => {
  const b = await buyer(f);
  const { ref } = await b.buy();
  const refund = event(ref, "10.00", "refund.succeeded", { paymentId: undefined });
  f.query.mockRejectedValueOnce(new Error("unavailable"));
  expect((await f.hook(refund)).status).toBe(503);
  expect((await f.hook(event(ref))).status).toBe(200);
  expect(f.sql.prepare("SELECT count(*) FROM pass_grants").pluck().get()).toBe(0);
  f.payments.set(ref, [payment(ref, "10.00", { isFullyRefunded: true, refundedAmount: null })]);
  expect((await f.hook(refund)).status).toBe(200);
  expect(await (await b.read(ref)).json()).toMatchObject({ state: "refunded", passEnd: 0 });
});

it("does not infer a full refund from the catalog price without proof of the original payment", async () => {
  const b = await buyer(f);
  const { ref } = await b.buy();
  const refund = event(ref, "10.00", "refund.succeeded", { originalPayment: undefined });
  // Empty GraphQL result means the refund hasn't settled yet: retryable 503, not swallowed 200/review.
  expect((await f.hook(refund)).status).toBe(503);
  expect(f.query).toHaveBeenCalledTimes(1);
  expect(await (await b.read(ref)).json()).toMatchObject({ state: "pending", passEnd: 0 });
  // Once GraphQL confirms a conflicting (non-refunded/partial) payment, record review and ack 200.
  f.payments.set(ref, [payment(ref, "10.00", { isFullyRefunded: false, refundedAmount: { amount: "500", currency: "CNY", display: "5.00" } })]);
  expect((await f.hook(refund)).status).toBe(200);
  expect(f.query).toHaveBeenCalledTimes(2);
  expect(await (await b.read(ref)).json()).toMatchObject({ state: "review", passEnd: 0 });
});

it("rejects malformed UTF-8 before verification and never grants on an unsupported type", async () => {
  const b = await buyer(f);
  const { ref } = await b.buy();
  const raw = JSON.stringify(event(ref, "10.00", "order.completed", { note: "�" }));
  const bytes = new TextEncoder().encode(raw);
  const at = bytes.indexOf(0xef);
  const body = new Uint8Array([...bytes.slice(0, at), 0xff, ...bytes.slice(at + 3)]);
  const res = await worker.fetch(new Request(origin + "/v2/billing/waffo/webhook", {
    method: "POST", body, headers: { "X-Waffo-Signature": signature(raw) },
  }), f.env);
  expect(res.status).toBe(400);
  expect((await f.hook(event(ref, "10.00", "subscription.activated"))).status).toBe(400);
  expect(f.sql.prepare("SELECT count(*) FROM pass_grants").pluck().get()).toBe(0);
});
