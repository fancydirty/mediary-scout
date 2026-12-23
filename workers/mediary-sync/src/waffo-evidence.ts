import type { WaffoConfig } from "./billing-env.js";
import { isObject } from "./handler.js";
import { cents, queryPayments } from "./waffo.js";

export interface Quote {
  ref: string; env: "prod" | "test"; store_id: string; product_id: string;
  price_cents: number; currency: "CNY"; days: 30 | 365;
}
export type Evidence =
  | { state: "paid" | "refunded"; paymentId: string; orderId: string }
  | { state: "review" | "ignored" | "pending" | "empty" };
type Fields = Record<string, unknown>;
export const review = { state: "review" } as const;

export function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function matches(order: Quote, data: Fields): data is Fields & { orderId: string } {
  return data.orderMerchantExternalId === order.ref && identifier(data.orderId) &&
    (data.productId === undefined || data.productId === order.product_id) &&
    (data.storeId === undefined || data.storeId === order.store_id) &&
    (data.testMode === undefined || data.testMode === (order.env === "test")) &&
    (data.currency === undefined || data.currency === order.currency);
}

// GraphQL Money.amount is in minor units. Webhooks instead send decimal
// strings. Never treat an unlabelled minor-unit amount as a decimal price.
function money(value: unknown) {
  if (!isObject(value) || value.currency !== "CNY") return null;
  const amount = cents(value.display);
  if (amount === null) return null;
  if (value.amount !== undefined && !(typeof value.amount === "string" && /^\d{1,16}$/.test(value.amount) &&
      Number(value.amount) === amount) && value.amount !== amount) return null;
  return amount;
}

const present = (value: unknown) => value !== undefined && value !== null;

export function paymentEvidence(order: Quote, rows: unknown[]): Evidence {
  let success: Evidence | undefined;
  let pending = false;
  for (const row of rows) {
    if (!isObject(row) || !matches(order, row) || row.testMode !== (order.env === "test") || !identifier(row.id)) return review;
    if (row.status === "failed" || row.status === "canceled") continue;
    if (row.status === "pending") { pending = true; continue; }
    if (row.status !== "succeeded" || money(row.amount) !== order.price_cents ||
        (present(row.isFullyRefunded) && typeof row.isFullyRefunded !== "boolean")) return review;
    const refund = present(row.refundedAmount) ? money(row.refundedAmount) : undefined;
    if (refund === null ||
        (refund === undefined && row.isFullyRefunded !== true) ||
        (refund !== undefined && refund !== 0 && refund !== order.price_cents) ||
        (refund === 0 && row.isFullyRefunded === true)) return review;
    const state = row.isFullyRefunded === true || refund === order.price_cents ? "refunded" : "paid";
    if (success && (success.state !== state || success.paymentId !== row.id || success.orderId !== row.orderId)) return review;
    success = { state, paymentId: row.id, orderId: row.orderId };
  }
  return success ?? { state: pending ? "pending" : "empty" };
}

export async function deliveryEvidence(config: WaffoConfig, order: Quote, kind: string, data: Fields): Promise<Evidence> {
  if (kind === "refund.failed") return { state: "ignored" };
  if (!matches(order, data) || data.currency !== order.currency) return review;
  const { orderId, paymentId } = data;
  if (kind === "order.completed") {
    if (!identifier(paymentId) || data.paymentStatus !== "succeeded" || !isObject(data.listPrice) ||
        cents(data.listPrice.total) !== order.price_cents ||
        (present(data.chargedAmount) && cents(data.chargedAmount) !== order.price_cents)) return review;
    return { state: "paid", paymentId, orderId };
  }
  if (kind !== "refund.succeeded" || (data.refundStatus !== undefined && data.refundStatus !== "succeeded") ||
      (present(paymentId) && !identifier(paymentId)) ||
      (present(data.originalPayment) && (!isObject(data.originalPayment) || cents(data.originalPayment.total) !== order.price_cents)) ||
      (present(data.originalChargedAmount) && cents(data.originalChargedAmount) !== order.price_cents)) return review;

  // A single refund may only be one of several partial refunds. When it
  // doesn't prove the whole amount or omits paymentId, require the cumulative
  // payment record for this exact order. A refund event can never grant time.
  const refund = present(data.refundedAmount) ? cents(data.refundedAmount) : undefined;
  if (refund === null || (refund !== undefined && refund > order.price_cents)) return review;
  const originalKnown = present(data.originalChargedAmount) || present(data.originalPayment);
  if (identifier(paymentId) && ((refund === order.price_cents && originalKnown) ||
      (data.isFullyRefunded === true && (refund === undefined || refund === order.price_cents)))) {
    return { state: "refunded", paymentId, orderId };
  }
  const found = paymentEvidence(order, await queryPayments(config, order.ref));
  if (found.state === "empty" || found.state === "pending") return found;
  return found.state === "refunded" && found.orderId === orderId && (!present(paymentId) || found.paymentId === paymentId)
    ? found : review;
}
