import { afterEach, beforeEach, expect, it } from "vitest";
import { waffoConfig } from "./billing-env.js";
import { origin } from "./billing-fixture.js";
import { MINUTE } from "./store.js";
import { now } from "./test-fixture.js";
import { cents, checkoutSession, queryPayments, verifyDelivery } from "./waffo.js";
import { checkoutBase, event, month, payment, paymentsFixture, signature, store, type PaymentsFixture } from "./waffo-fixture.js";

let f: PaymentsFixture;
beforeEach(() => { f = paymentsFixture(); });
afterEach(() => f.close());

it("accepts exact decimal display strings without rounding, exponents or guessing missing units", () => {
  for (const [display, expected] of [["0", 0], ["00.1", 10], ["0.09", 9], ["0.29", 29], ["68.00", 6800], ["10", 1000]] as const) {
    expect(cents(display)).toBe(expected);
  }
  for (const input of [10, null, "1e1", "-10", "0.001", "10.", "0xA", " 10", "10.00 ", "9007199254740992",
    {}, { amount: "1000" }]) expect(cents(input)).toBeNull();
});

it("verifies the original bytes with only the selected SDK key and replay window", () => {
  const config = waffoConfig(f.env);
  const raw = JSON.stringify(event("ref"), null, 2) + "\n";
  const sig = signature(raw);
  expect(verifyDelivery(config, raw, sig).mode).toBe("test");
  expect(() => verifyDelivery(config, raw.trim(), sig)).toThrow();
  expect(verifyDelivery(config, raw, signature(raw, now - 45 * MINUTE)).mode).toBe("test");
  expect(() => verifyDelivery(config, raw, signature(raw, now - 45 * MINUTE - 1))).toThrow();
  expect(() => verifyDelivery(config, raw, signature(raw, now + MINUTE + 1))).toThrow();
  expect(() => verifyDelivery(config, raw, signature(raw, now, true))).toThrow();
  expect(() => verifyDelivery({ ...config, environment: "prod" }, raw, sig)).toThrow();
  expect(verifyDelivery({ ...config, environment: "prod" }, raw, signature(raw, now, true)).mode).toBe("test");
});

it("validates the checkout target and provider expiration before sealing anything", async () => {
  const config = waffoConfig(f.env);
  const create = () => checkoutSession(config, origin, "ref", month, "test@example.org");
  for (const checkoutUrl of ["http://pancake.waffo.ai/", "blob:https://pancake.waffo.ai/invalid", "javascript:alert(1)", "https://pancake.waffo.ai.example.org/",
    "https://bad@pancake.waffo.ai/", ""]) {
    f.create.mockResolvedValueOnce({ sessionId: "cs", checkoutUrl, expiresAt: new Date(now + MINUTE).toISOString() });
    await expect(create()).rejects.toThrow();
  }
  for (const expiresAt of ["not-a-date", new Date(now).toISOString(), new Date(now + 48 * MINUTE).toISOString()]) {
    f.create.mockResolvedValueOnce({ sessionId: "cs", checkoutUrl: checkoutBase + "ref", expiresAt });
    await expect(create()).rejects.toThrow();
  }
});

it("reads every GraphQL page with the order, store and test bit pinned on every call", async () => {
  f.payments.set("ref", [...Array.from({ length: 40 }, (_, i) => payment("ref", "10.00",
    { id: String(i), status: "failed" })), payment("ref")]);
  const rows = await queryPayments(waffoConfig(f.env), "ref");
  expect(rows).toHaveLength(41);
  expect(f.query.mock.calls.map(([v]) => v)).toEqual([0, 20, 40].map(offset =>
    ({ orderMerchantExternalId: "ref", storeId: store, offset, testMode: true })));
  for (const [, document] of f.query.mock.calls) {
    expect(document).toContain("storeId: $storeId");
    expect(document).toContain("offset: $offset");
    expect(document).toContain("orderMerchantExternalId: { eq: $orderMerchantExternalId }");
    expect(document).toContain("testMode: { eq: $testMode }");
  }
  f.query.mockClear();
  await queryPayments({ ...waffoConfig(f.env), environment: "prod" }, "another");
  expect(f.query.mock.calls[0]![0]).toMatchObject({ testMode: false });
});

it("never returns a partial payment scan on a malformed or endless result", async () => {
  const query = () => queryPayments(waffoConfig(f.env), "ref");
  for (const payload of [{}, { data: { payments: null } }, { data: { payments: [] }, errors: [{ message: "bad" }] }]) {
    f.query.mockResolvedValueOnce(payload);
    await expect(query()).rejects.toThrow();
  }
  f.query.mockResolvedValue({ data: { payments: Array.from({ length: 20 }, () => payment("ref")) } });
  await expect(query()).rejects.toThrow();
  expect(f.query.mock.calls.length).toBeLessThanOrEqual(23);
});
