import { afterEach, beforeEach, expect, it } from "vitest";
import { accountId, address, device, origin, parallel, second } from "./billing-fixture.js";
import worker from "./index.js";
import { DAY, MINUTE } from "./store.js";
import { now } from "./test-fixture.js";
import { buyer, checkoutBase, event, month, payment, paymentsFixture, revision, store, year, type PaymentsFixture } from "./waffo-fixture.js";

let f: PaymentsFixture;
beforeEach(() => { f = paymentsFixture(); });
afterEach(() => f.close());

it.each(["WAFFO_ENVIRONMENT", "WAFFO_STORE_ID", "WAFFO_MERCHANT_ID", "WAFFO_PRODUCT_MONTH", "WAFFO_PRODUCT_YEAR",
  "WAFFO_PRIVATE_KEY"] as const)("isolates a missing %s from S1 and closes every payment ingress", async key => {
  const b = await buyer(f);
  const { ref } = await b.buy();
  delete f.env[key];
  expect((await b.me(b.session)).status).toBe(200);
  expect((await b.post()).status).toBe(503);
  expect((await b.check(ref)).status).toBe(503);
  expect((await f.hook(event(ref))).status).toBe(503);
  expect(f.create).toHaveBeenCalledTimes(1);
  expect(f.query).not.toHaveBeenCalled();
  expect(f.sql.prepare("SELECT count(*) FROM pass_events").pluck().get()).toBe(0);
});

it("rejects mixed environments and product aliases before creating or signing anything", async () => {
  const b = await buyer(f);
  f.env.WAFFO_ENVIRONMENT = "prod";
  expect((await b.post()).status).toBe(503);
  expect((await f.hook(event("ref"))).status).toBe(503);
  f.env.WAFFO_ENVIRONMENT = "test";
  f.env.WAFFO_PRODUCT_MONTH = year;
  expect((await b.post()).status).toBe(503);
  expect(f.create).not.toHaveBeenCalled();
  expect(f.sql.prepare("SELECT count(*) FROM pass_orders").pluck().get()).toBe(0);
});

it.each(["portal", "desktop", "nas"] as const)("freezes a %s quote, binds the SDK call and seals only a resumable URL", async surface => {
  const b = await buyer(f, surface);
  const body = b.consent("year");
  const response = await b.post(body);
  expect(response.status).toBe(201);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const result = await response.json();
  const { ref } = result;
  expect(ref).toMatch(/^[\w-]{43}$/);
  expect(result).toMatchObject({ plan: "year", state: "pending", priceCents: 6800, days: 365, currency: "CNY",
    checkoutUntil: now + 30 * MINUTE, settledAt: null, passEnd: 0 });
  expect(result.checkoutUrl === checkoutBase + ref).toBe(true);
  const [args, id] = f.create.mock.calls[0]!;
  expect(id).toBe(ref);
  expect(args.buyerEmail === address).toBe(true);
  expect(args).toMatchObject({ productId: year, productType: "onetime", currency: "CNY", expiresInSeconds: 1800,
    language: "zh-Hans", orderMerchantExternalId: ref, successUrl: origin + "/checkout?ref=" + ref });
  expect(args).not.toHaveProperty("priceSnapshot");
  expect(args).not.toHaveProperty("includePaymentMethods");
  const row = f.sql.prepare("SELECT *,typeof(checkout_box) AS storage FROM pass_orders").get() as Record<string, string>;
  expect(row).toMatchObject({ storage: "blob", env: "test", store_id: store, product_id: year, terms_rev: revision,
    privacy_rev: revision, accepted_at: now, account_id: accountId(f.sql), request_id: body.requestId });
  expect(String(row.checkout_box).includes(checkoutBase)).toBe(false);
  expect(JSON.stringify(row).includes(address)).toBe(false);
  const list = await (await b.read()).json();
  expect(list).toMatchObject({ passEnd: 0, termsRev: revision, privacyRev: revision, orders: [{ ref, state: "pending" }] });
  expect(list.orders[0].checkoutUrl === result.checkoutUrl).toBe(true);
  for (const field of ["email", "account_id", "checkout_box", "request_id", "payment_id", "provider_order", "store_id"]) {
    expect(list.orders[0]).not.toHaveProperty(field);
  }
  expect(f.sql.prepare("SELECT count(*) FROM device_slots").pluck().get()).toBe(0);
  expect((await b.post(body)).status).toBe(200);
  expect(await (await b.post({ ...body, plan: "month" })).json()).toMatchObject({ error: "conflict", ref });
  const other = await b.post();
  expect(other.status).toBe(409);
  expect(await other.json()).toMatchObject({ ref });
  expect(f.create).toHaveBeenCalledTimes(1);
  await f.hook(event(ref, "68.00"));
  expect(await (await b.read(ref)).json()).toMatchObject({ state: "paid", passEnd: now + 365 * DAY, settledAt: now });
  expect(await (await b.read(ref)).json()).not.toHaveProperty("checkoutUrl");
  expect((await b.post(body)).status).toBe(200);
  await b.buy();
  expect(f.create.mock.calls[1]![0]).toMatchObject({ productId: month });
});

it("atomically admits one creator across installations and only resumes the signed request", async () => {
  const b = await buyer(f);
  const body = b.consent();
  const auth = await b.authorize(body, b.session);
  const attempts = await parallel(12, () => f.callV2("POST", "orders", body, auth));
  expect(attempts.filter(r => r.status === 201)).toHaveLength(1);
  expect(attempts.filter(r => r.status === 200)).toHaveLength(11);
  const refs = await Promise.all(attempts.map(async r => (await r.json()).ref));
  expect(new Set(refs).size).toBe(1);
  expect(f.create).toHaveBeenCalledTimes(1);
  f.advance();
  const laptop = await buyer(f, "desktop");
  expect((await laptop.post()).status).toBe(409);
  expect((await laptop.read(refs[0])).status).toBe(200);
  expect(f.create).toHaveBeenCalledTimes(1);
});

it("checks authorization, exact consent and target binding before the only create side effect", async () => {
  const b = await buyer(f);
  const valid = b.consent();
  const auth = await b.authorize(valid, b.session);
  for (const change of [{ plan: "regular" }, { termsRev: "" }, { privacyRev: "old" }, { priceCents: 0 },
    { acceptedAt: now + 1 }, { acceptedAt: now - 5 * MINUTE }, { acceptedAt: String(now) }, { acceptedAt: undefined },
    { requestId: "" }, { requestId: address }, { email: second }]) {
    expect((await f.callV2("POST", "orders", { ...valid, ...change }, auth)).status).toBe(400);
  }
  expect((await f.callV2("POST", "orders", { ...valid, plan: "year" }, auth)).status).toBe(401);
  expect((await f.callV2("POST", "orders", valid, b.headers(b.session))).status).toBe(401);
  expect((await f.callV2("POST", "orders", valid, { ...auth, "X-Mediary-CSRF": "login" })).status).toBe(403);
  expect((await f.callV2("POST", "orders", valid, { ...auth, Origin: "https://mediaryscout.app" })).status).toBe(403);
  expect((await f.callV2("GET", "orders")).status).toBe(401);
  expect((await f.callV2("GET", "orders", undefined, { ...b.headers(), Authorization: "Bearer " + "a".repeat(43) })).status).toBe(401);
  expect(f.create).not.toHaveBeenCalled();
  expect(f.sql.prepare("SELECT count(*) FROM pass_orders").pluck().get()).toBe(0);
  expect((await f.callV2("POST", "orders", valid, auth)).status).toBe(201);
});

it("denies mobile and hides every other account’s order, including its check endpoint", async () => {
  const b = await buyer(f);
  const { ref } = await b.buy();
  const other = await buyer(f, "nas", second);
  expect((await other.read(ref)).status).toBe(404);
  expect((await other.check(ref)).status).toBe(404);
  expect((await (await other.read()).json()).orders).toEqual([]);
  f.advance();
  const phone = await buyer(f, "mobile");
  for (const response of [await phone.read(), await phone.read(ref), await phone.check(ref), await phone.post()]) {
    expect(response.status).toBe(403);
  }
  expect(f.query).not.toHaveBeenCalled();
  expect(f.create).toHaveBeenCalledTimes(1);
});

it("returns an unknown order on timeout and recovers a missed delivery through the original ref", async () => {
  const b = await buyer(f);
  f.create.mockRejectedValueOnce(new Error("timeout " + address));
  const result = await b.post();
  expect(result.status).toBe(503);
  const unknown = await result.json();
  expect(unknown).toMatchObject({ error: "unavailable", state: "unknown" });
  expect(JSON.stringify(unknown).includes(address)).toBe(false);
  const { ref } = unknown;
  expect((await b.post()).status).toBe(409);
  f.advance(1000);
  expect(await (await b.check(ref)).json()).toMatchObject({ ref, state: "unknown", passEnd: 0, retryAfterSeconds: [3, 5, 10, 20, 30] });
  f.payments.set(ref, [payment(ref)]);
  expect(await (await b.check(ref)).json()).toMatchObject({ state: "paid", passEnd: now + 1000 + 30 * DAY });
  expect(f.create).toHaveBeenCalledTimes(1);
});

it("does not release an expired session without positive query completion and still checks late payments", async () => {
  const b = await buyer(f);
  const { ref } = await b.buy();
  f.advance(30 * MINUTE);
  const fresh = await buyer(f, "nas");
  expect(await (await fresh.read(ref)).json()).not.toHaveProperty("checkoutUrl");
  f.query.mockResolvedValueOnce({ data: null, errors: [{ message: address }] });
  const fault = await fresh.check(ref);
  expect(fault.status).toBe(503);
  expect(await fault.json()).toEqual({ error: "unavailable" });
  expect((await fresh.post()).status).toBe(409);
  expect(await (await fresh.check(ref)).json()).toMatchObject({ state: "expired" });
  await fresh.buy("year");
  f.payments.set(ref, [payment(ref)]);
  expect(await (await fresh.check(ref)).json()).toMatchObject({ state: "paid", passEnd: f.clock.now + 30 * DAY });
});

it("does not re-open a paid checkout or return its secret when webhook and SDK race", async () => {
  const b = await buyer(f);
  f.create.mockImplementationOnce(async body => {
    const ref = String(body.orderMerchantExternalId);
    expect(f.sql.prepare("SELECT state FROM pass_orders WHERE ref=?").pluck().get(ref)).toBe("creating");
    expect((await f.hook(event(ref))).status).toBe(200);
    return { sessionId: "cs", checkoutUrl: checkoutBase + ref, expiresAt: new Date(now + 30 * MINUTE).toISOString() };
  });
  const result = await (await b.post()).json();
  expect(result).toMatchObject({ state: "paid", passEnd: now + 30 * DAY });
  expect(result).not.toHaveProperty("checkoutUrl");
  expect(f.sql.prepare("SELECT checkout_box FROM pass_orders").pluck().get()).toBeNull();
});

it("never gives a returning SDK call a new account after deletion", async () => {
  const b = await buyer(f);
  const intent = await b.intent(b.session);
  f.create.mockImplementationOnce(async body => {
    const ref = String(body.orderMerchantExternalId);
    expect((await b.remove(b.session, intent)).status).toBe(202);
    return { sessionId: "cs", checkoutUrl: checkoutBase + ref, expiresAt: new Date(f.clock.now + 30 * MINUTE).toISOString() };
  });
  const res = await b.post();
  expect(res.status).toBe(401);
  expect(f.sql.prepare("SELECT account_id,checkout_box,request_id FROM pass_orders").get())
    .toEqual({ account_id: null, checkout_box: null, request_id: null });
  f.advance();
  const newOwner = await device(f);
  expect((await newOwner.login()).passEnd).toBe(0);
});

it("skips upstream queries for refunded orders and rate limits repeated non-refunded checks per account", async () => {
  const b = await buyer(f);
  const { ref } = await b.buy();
  f.payments.set(ref, [payment(ref, "10.00", { isFullyRefunded: true, refundedAmount: null })]);
  const refunded = await b.check(ref);
  expect(refunded.status).toBe(200);
  expect(await refunded.json()).toMatchObject({ state: "refunded", passEnd: 0 });
  expect(f.query).toHaveBeenCalledTimes(1);

  for (let i = 0; i < 3; i++) {
    const again = await b.check(ref);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ state: "refunded", passEnd: 0 });
  }
  expect(f.query).toHaveBeenCalledTimes(1);

  const open = await b.buy("year");
  // The refunded order didn't consume check quota, so only the first non-refunded check is recorded (1/15).
  for (let i = 1; i < 15; i++) {
    expect((await b.check(open.ref)).status).toBe(200);
  }
  expect(f.query).toHaveBeenCalledTimes(15);
  const limited = await b.check(open.ref);
  expect(limited.status).toBe(429);
  expect(await limited.json()).toEqual({ error: "rate_limited" });
  expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
  expect(f.query).toHaveBeenCalledTimes(15);

  f.advance(MINUTE);
  expect((await b.check(open.ref)).status).toBe(200);
  expect(f.query).toHaveBeenCalledTimes(16);
});

it("checks billingConfig and origin before waffoConfig on orders and webhook routes", async () => {
  const legacyEnv = { ...f.env };
  delete legacyEnv.MEDIARY_SYNC_ENV;
  delete legacyEnv.WAFFO_PRIVATE_KEY;
  expect((await worker.fetch(new Request(origin + "/v2/orders"), legacyEnv, f.ctx)).status).toBe(404);
  expect((await worker.fetch(new Request(origin + "/v2/billing/waffo/webhook", { method: "POST" }), legacyEnv, f.ctx)).status).toBe(404);

  const missingWaffo = { ...f.env };
  delete missingWaffo.WAFFO_PRIVATE_KEY;
  const wrongOrigin = "https://unrelated.example.org";
  expect((await worker.fetch(new Request(wrongOrigin + "/v2/orders"), missingWaffo, f.ctx)).status).toBe(403);
  expect((await worker.fetch(new Request(wrongOrigin + "/v2/billing/waffo/webhook", { method: "POST" }), missingWaffo, f.ctx)).status).toBe(403);
});
