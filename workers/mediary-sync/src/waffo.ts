import { verifyWebhook, WaffoPancake } from "@waffo/pancake-ts";
import { PORTAL_PATHS, type WaffoConfig } from "./billing-env.js";
import { HttpError, MINUTE } from "./store.js";

export const CHECKOUT_MS = 30 * MINUTE;

// All money crossing the wire is checked in its declared unit. Never parse a
// provider's decimal display through binary floating point or round fractions.
export function cents(display: unknown): number | null {
  if (typeof display !== "string") return null;
  const match = /^(\d{1,16})(?:\.(\d{1,2}))?$/.exec(display);
  if (!match) return null;
  const value = Number(match[1] + (match[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(value) ? value : null;
}

export function checkoutTarget(value: string) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.origin !== "https://pancake.waffo.ai" || url.username || url.password || value.length > 4096) {
    throw new Error("Invalid checkout origin");
  }
  return url.href;
}

function client({ merchantId, privateKey, environment }: WaffoConfig) {
  // Bound the whole operation, including pagination and reading response bodies.
  const signal = AbortSignal.timeout(10_000);
  return new WaffoPancake({ merchantId, privateKey, environment,
    async fetch(input, init) {
      // Cloudflare Workers rejects redirect:"error" with TypeError; use manual
      // and reject all 3xx / non-2xx responses explicitly without following.
      const response = await fetch(input, { ...init, signal, redirect: "manual" });
      if (response.status >= 300 || !response.ok) throw new Error("Cashier unavailable");
      return response;
    },
  });
}

export async function checkoutSession(config: WaffoConfig, origin: string, ref: string, productId: string, buyerEmail: string) {
  // The low-level 0.25 API forwards productType even though its TS declaration
  // omits the property. Leave both payment methods available at the cashier.
  const input = { productId, productType: "onetime", currency: "CNY", buyerEmail, orderMerchantExternalId: ref,
    language: "zh-Hans" as const, expiresInSeconds: CHECKOUT_MS / 1000, successUrl: origin + PORTAL_PATHS.checkout + "?ref=" + ref };
  const { checkoutUrl, expiresAt, sessionId } = await client(config).checkout.createSession(input, { idempotencyKey: ref });
  const until = Date.parse(expiresAt);
  const now = Date.now();
  if (!sessionId || typeof expiresAt !== "string" || !Number.isSafeInteger(until) || until <= now ||
      until > now + CHECKOUT_MS + MINUTE) throw new Error("Invalid checkout session");
  return { url: checkoutTarget(checkoutUrl), until };
}

export function verifyDelivery({ environment }: WaffoConfig, rawBody: string, signatureHeader: string) {
  try { return verifyWebhook(rawBody, signatureHeader, { environment }); }
  catch { throw new HttpError(401, "invalid_signature"); }
}

const PAGE = 20;
const query = `query PassPayments($storeId: String!, $orderMerchantExternalId: String!, $testMode: Boolean!, $offset: Int!) {
  payments(storeId: $storeId, limit: ${PAGE}, offset: $offset, orderBy: created_at_desc, filter: {
    orderMerchantExternalId: { eq: $orderMerchantExternalId }
    testMode: { eq: $testMode }
  }) {
    id orderId orderMerchantExternalId status testMode isFullyRefunded
    amount { amount currency display }
    refundedAmount { amount currency display }
  }
}`;

export async function queryPayments(config: WaffoConfig, ref: string) {
  const sdk = client(config);
  const all: unknown[] = [];
  for (let offset = 0; offset < 10 * PAGE; offset += PAGE) {
    const { data, errors } = await sdk.graphql.query<{ payments: unknown[] }>({ query, variables: {
      storeId: config.storeId, orderMerchantExternalId: ref, testMode: config.environment === "test", offset,
    } });
    if (errors?.length || !Array.isArray(data?.payments) || data.payments.length > PAGE) {
      throw new Error("Incomplete payment query");
    }
    all.push(...data.payments);
    if (data.payments.length < PAGE) return all;
  }
  throw new Error("Payment page limit");
}
