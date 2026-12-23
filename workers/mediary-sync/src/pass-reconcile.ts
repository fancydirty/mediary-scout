import { OPAQUE_ID } from "./auth.js";
import { waffoConfig, type BillingBindings, type WaffoConfig } from "./billing-env.js";
import { badRequest, forbidden } from "./control.js";
import { batch } from "./d1-batch.js";
import type { D1Database } from "./d1-store.js";
import { boundedBody, isObject } from "./handler.js";
import { applyEvidence, commitDelivery, received, type PassOrder } from "./pass-ledger.js";
import { HttpError, MINUTE } from "./store.js";
import { deliveryEvidence, identifier, paymentEvidence, review } from "./waffo-evidence.js";
import { queryPayments, verifyDelivery } from "./waffo.js";

export async function webhook(request: Request, db: D1Database, config: WaffoConfig, clock: () => number) {
  const signature = request.headers.get("X-Waffo-Signature");
  if (!signature?.trim()) throw new HttpError(401, "invalid_signature");
  const bytes = await boundedBody(request, 64 * 1024).arrayBuffer();
  let raw: string;
  try { raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw badRequest(); }
  const event = verifyDelivery(config, raw, signature);
  if (!isObject(event) || !identifier(event.id) || !isObject(event.data) ||
      !["order.completed", "refund.succeeded", "refund.failed"].includes(event.eventType)) throw badRequest();
  if (event.mode !== config.environment || event.storeId !== config.storeId) throw forbidden();
  const { id, eventType: kind, data, mode } = event;
  const ok = () => Response.json({ ok: true });
  // Skip additional provider work for retries. The final batch still guards
  // delivery_id, because a concurrent retry can pass this read.
  if (await received(db, mode, id)) return ok();
  const ref = data.orderMerchantExternalId;
  const order = typeof ref === "string" && OPAQUE_ID.test(ref) ? await db.prepare(
    "SELECT * FROM pass_orders WHERE ref=? AND env=? AND store_id=?").bind(ref, mode, config.storeId).first<PassOrder>() : null;
  if (!order) {
    // Do not persist unknown external IDs (they may contain personal data).
    await commitDelivery(db, mode, id, [db.prepare(`INSERT INTO pass_events(env,delivery_id,kind,received_at,outcome)
      VALUES(?,?,?,?,'unmatched') ON CONFLICT(env,delivery_id) DO NOTHING`).bind(mode, id, kind, clock())]);
    return ok();
  }
  let evidence;
  try { evidence = await deliveryEvidence(config, order, kind, data); }
  catch {
    // Hold an unresolved refund immediately. Don't consume the delivery ID:
    // the provider can retry and supply the missing payment evidence later.
    await applyEvidence(db, order, review, clock());
    throw new HttpError(503, "unavailable", 5);
  }
  if (kind === "refund.succeeded" && (evidence.state === "empty" || evidence.state === "pending")) {
    // The refund hasn't appeared in GraphQL yet; never swallow this delivery
    // as a permanent review/200 — let the provider retry once settled.
    throw new HttpError(503, "unavailable", 5);
  }
  await applyEvidence(db, order, evidence, clock(), { id, kind });
  return ok();
}

export async function checkPayment(db: D1Database, config: WaffoConfig, order: PassOrder, clock: () => number) {
  const rows = await queryPayments(config, order.ref);
  await applyEvidence(db, order, paymentEvidence(order, rows), clock());
}

// Atomic, expiring claims across isolates. A transport or storage failure
// leaves the retry due after the claim timeout, never marks the order expired.
const RECONCILE_BATCH_SIZE = 8;
const RECONCILE_MAX_BATCHES = 4;

export async function reconcileDue(env: BillingBindings, now: number, clock: () => number) {
  const config = waffoConfig(env);
  const db = env.DB;
  let failed = false;
  for (let i = 0; i < RECONCILE_MAX_BATCHES; i++) {
    const [claimed] = await batch(db, [db.prepare(`UPDATE pass_orders SET query_after=? WHERE ref IN (
      SELECT ref FROM pass_orders WHERE env=? AND store_id=? AND query_after<=? AND (
        state IN ('creating','unknown','pending','expired') OR
        (state='paid' AND EXISTS(SELECT 1 FROM pass_grants g
          WHERE g.ref=pass_orders.ref AND g.revoked_at IS NULL AND g.ends_at>?)))
      ORDER BY query_after,ref LIMIT ${RECONCILE_BATCH_SIZE}) RETURNING *`)
      .bind(now + 2 * MINUTE, config.environment, config.storeId, now, now)]);
    const orders = claimed!.results as PassOrder[];
    if (orders.length > 0) {
      const checks = await Promise.allSettled(orders.map(order => checkPayment(db, config, order, clock)));
      if (checks.some(check => check.status === "rejected")) failed = true;
    }
    if (orders.length < RECONCILE_BATCH_SIZE) break;
  }
  if (failed) throw new Error("Payment reconciliation incomplete");
}
