import { generateKeyPairSync, sign } from "node:crypto";
import { expect, vi } from "vitest";
import { address, billingFixture, device, origin, type BillingFixture, type Session } from "./billing-fixture.js";
import type { Surface } from "./control.js";
import worker from "./index.js";
import { MINUTE } from "./store.js";

// Both SDK paths run locally. No provider key, mailbox or network is needed.
const keys = generateKeyPairSync("rsa", {
  modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
export const store = "STO_" + "s".repeat(22);
export const month = "PROD_" + "m".repeat(22);
export const year = "PROD_" + "y".repeat(22);
export const checkoutBase = "https://pancake.waffo.ai/store/test/checkout/";
export const revision = "2026-12-24";
const hookPath = "/v2/billing/waffo/webhook";

type Fields = Record<string, unknown>;
export function payment(ref: string, total = "10.00", overrides: Fields = {}) {
  return { id: "PAY_" + ref, orderId: "ORD_" + ref, status: "succeeded", orderMerchantExternalId: ref, testMode: true,
    amount: { amount: total.replace(".", ""), currency: "CNY", display: total },
    refundedAmount: { amount: "0", currency: "CNY", display: "0.00" }, isFullyRefunded: false, ...overrides };
}
export function event(ref: string, total = "10.00", kind = "order.completed", overrides: Fields = {}) {
  return { id: crypto.randomUUID(), eventType: kind, storeId: store, mode: "test", data: {
    orderId: "ORD_" + ref, paymentId: "PAY_" + ref, orderMerchantExternalId: ref, currency: "CNY",
    ...(kind === "order.completed" ? { paymentStatus: "succeeded", listPrice: { total } } : {
      refundStatus: kind.split(".")[1], originalPayment: { total }, refundedAmount: total,
    }), ...overrides,
  } };
}
export function signature(raw: string, time = Date.now(), wrongKey = false) {
  return "t=" + time + ",v1=" + sign("RSA-SHA256", new TextEncoder().encode(time + "." + raw),
    wrongKey ? other.privateKey : keys.privateKey).toString("base64");
}

export function paymentsFixture() {
  const f = billingFixture();
  Object.assign(f.env, {
    WAFFO_ENVIRONMENT: "test", WAFFO_MERCHANT_ID: "MER_" + "m".repeat(22), WAFFO_STORE_ID: store,
    WAFFO_PRODUCT_MONTH: month, WAFFO_PRODUCT_YEAR: year, WAFFO_PRIVATE_KEY: keys.privateKey,
  });
  vi.stubEnv("WAFFO_WEBHOOK_TEST_PUBLIC_KEY", keys.publicKey);
  vi.stubEnv("WAFFO_WEBHOOK_PROD_PUBLIC_KEY", other.publicKey.export({ format: "pem", type: "spki" }).toString());
  const payments = new Map<string, Fields[]>();
  const create = vi.fn(async (body: Fields, idempotency: string | null) => {
    const ref = String(body.orderMerchantExternalId);
    if (idempotency !== ref) throw new Error("Missing upstream idempotency key");
    return { sessionId: "cs_" + ref, checkoutUrl: checkoutBase + ref, expiresAt: new Date(f.clock.now + 30 * MINUTE).toISOString() };
  });
  const query = vi.fn(async (variables: Fields, document: string): Promise<unknown> => {
    if (!document.includes("payments(")) throw new Error("Unexpected operation");
    const offset = Number(variables.offset);
    const rows = payments.get(String(variables.orderMerchantExternalId)) ?? [];
    return { data: { payments: rows.slice(offset, offset + 20) } };
  });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    if (!headers.has("X-Signature") || !init.signal || init.redirect !== "manual") throw new Error("Unbounded request");
    const body = JSON.parse(String(init.body));
    if (url.endsWith("/v1/actions/checkout/create-session")) {
      return Response.json({ data: await create(body, headers.get("X-Idempotency-Key")) });
    }
    if (url.endsWith("/v1/graphql")) return Response.json(await query(body.variables, body.query));
    throw new Error("Unexpected fetch");
  });
  const rawHook = (body: string, sig: string | null = signature(body), headers: Record<string, string> = {}) =>
    worker.fetch(new Request(origin + hookPath, {
      method: "POST", body, headers: { ...(sig === null ? {} : { "X-Waffo-Signature": sig }), ...headers },
    }), f.env);
  const hook = (value: unknown) => rawHook(JSON.stringify(value));
  const scheduled = async () => {
    worker.scheduled({ scheduledTime: f.clock.now }, f.env, f.ctx);
    await f.flush();
  };
  return { ...f, create, payments, query, rawHook, hook, scheduled, close() {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    f.close();
  } };
}
export type PaymentsFixture = ReturnType<typeof paymentsFixture>;

export async function buyer(f: BillingFixture, surface: Surface = "portal", email = address) {
  const app = await device(f, surface);
  const session = await app.login(email);
  const consent = (plan = "month") => ({
    plan, requestId: crypto.randomUUID(), termsRev: revision, privacyRev: revision, acceptedAt: f.clock.now,
  });
  const authorize = async (body: ReturnType<typeof consent>, s: Session) => ({
    ...app.headers(s), "X-Mediary-Challenge": s.actionChallenge,
    "X-Mediary-Signature": await app.sign("orders/create", body.plan, body.requestId,
      body.termsRev, body.privacyRev, body.acceptedAt, s.actionChallenge),
  });
  async function post(body = consent(), extra: Record<string, string> = {}) {
    const s = await app.refresh(session);
    return f.callV2("POST", "orders", body, { ...await authorize(body, s), ...extra });
  }
  async function buy(plan = "month") {
    const res = await post(consent(plan));
    expect(res.status).toBe(201);
    return await res.json() as { ref: string; checkoutUntil: number; state: string; passEnd: number };
  }
  const read = (ref?: string) => f.callV2("GET", ref ? "orders/" + ref : "orders", undefined, app.headers(session));
  const check = (ref: string) => f.callV2("POST", "orders/" + ref + "/check", undefined, app.headers(session));
  return { ...app, session, consent, authorize, post, buy, read, check };
}
