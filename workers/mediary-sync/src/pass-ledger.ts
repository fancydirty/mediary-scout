import { batch, conditionalBatch, guard } from "./d1-batch.js";
import type { D1Database, D1PreparedStatement } from "./d1-store.js";
import { DAY, MINUTE } from "./store.js";
import type { Evidence, Quote } from "./waffo-evidence.js";
import { CHECKOUT_MS } from "./waffo.js";

export interface PassOrder extends Quote {
  account_id: string | null; request_id: string | null; accepted_at: number;
  checkout_until: number | null; checkout_box: Uint8Array | number[] | null;
  query_after: number; settled_at: number | null;
  state: "creating" | "unknown" | "pending" | "expired" | "review" | "paid" | "refunded";
}
export interface Delivery { id: string; kind: string }

export function received(db: D1Database, env: string, id: string) {
  return db.prepare("SELECT 1 FROM pass_events WHERE env=? AND delivery_id=?").bind(env, id).first();
}

// A miss is a successful retry only when a committed receipt actually exists.
export async function commitDelivery(db: D1Database, env: string, id: string, writes: D1PreparedStatement[]) {
  if (!await conditionalBatch(db, [...writes, guard(db)]) && !await received(db, env, id)) {
    throw new Error("Missing delivery receipt");
  }
}

export const POLL_SECONDS = [3, 5, 10, 20, 30] as const;
export const GRACE_MS = DAY;
export const PAID_RECHECK_MS = 6 * 60 * MINUTE;
const STOP = Number.MAX_SAFE_INTEGER;
const canExpire = "state IN ('creating','unknown','pending','expired')";

// The URL is never usable past checkout_until. An unsuccessful API call is
// not evidence of non-payment, so this runs only after a complete scan.
async function noPayment(db: D1Database, order: PassOrder, pending: boolean, now: number) {
  if (order.state === "paid") {
    await batch(db, [db.prepare(`UPDATE pass_orders SET query_after=CASE
        WHEN EXISTS(SELECT 1 FROM pass_grants g WHERE g.ref=pass_orders.ref AND g.revoked_at IS NULL AND g.ends_at>?)
          THEN ?
        ELSE ?
      END
      WHERE ref=? AND env=? AND store_id=? AND state='paid' AND query_after=?`)
      .bind(now, now + PAID_RECHECK_MS, STOP, order.ref, order.env, order.store_id, order.query_after)]);
    return;
  }
  const until = order.checkout_until ?? order.accepted_at + CHECKOUT_MS;
  const age = now - until;
  const elapsed = now - order.accepted_at;
  const delay = elapsed < 8_000 ? 5000 : elapsed < 18_000 ? 10_000 : elapsed < 38_000 ? 20_000 : 30_000;
  const next = age >= GRACE_MS ? STOP : age >= 0 ? Math.min(until + GRACE_MS, now + (age < 60 * MINUTE ? 5 : 30) * MINUTE)
    : Math.min(until, now + delay);
  const state = age >= GRACE_MS && pending ? "review" : age >= 0 && !pending ? "expired" : null;
  await batch(db, [db.prepare(`UPDATE pass_orders SET state=coalesce(?,state),query_after=?,
      checkout_box=CASE WHEN ?<=? THEN NULL ELSE checkout_box END
    WHERE ref=? AND env=? AND store_id=? AND ${canExpire} AND checkout_until IS ? AND query_after=?`)
    .bind(state, next, until, now, order.ref, order.env, order.store_id, order.checkout_until, order.query_after)]);
}

// A delivery never owns a grant. Only the unique order transitioning under
// the 0006 triggers does. Compare identities inside the transaction, including
// the case where a different order claimed a provider ID while we queried it.
export async function applyEvidence(db: D1Database, order: PassOrder, evidence: Evidence, now: number, delivery?: Delivery) {
  if (evidence.state === "empty" || evidence.state === "pending") return noPayment(db, order, evidence.state === "pending", now);
  const writes: D1PreparedStatement[] = [];
  const key = [order.ref, order.env, order.store_id] as const;
  const match = "ref=? AND env=? AND store_id=?";
  const verified = "paymentId" in evidence;
  if (verified) {
    const { state, orderId, paymentId } = evidence;
    const nextQueryAfter = state === "paid" ? now + PAID_RECHECK_MS : STOP;
    // Isolates can reach D1 out of timestamp order. Don't backdate a debit
    // past a later segment's credit and take part of that segment with it.
    writes.push(db.prepare(`UPDATE pass_orders SET state=?,provider_order=?,payment_id=?,checkout_box=NULL,query_after=?,
        settled_at=max(?,coalesce(settled_at,0),coalesce((SELECT max(p.settled_at) FROM pass_orders p
          WHERE p.account_id=pass_orders.account_id),0))
      WHERE ${match} AND (${canExpire} OR (?='refunded' AND state IN ('paid','review')))
        AND (provider_order IS NULL OR provider_order=?) AND (payment_id IS NULL OR payment_id=?)
        AND NOT EXISTS(SELECT 1 FROM pass_orders other WHERE other.env=? AND other.ref<>?
          AND (other.provider_order=? OR other.payment_id=?))`)
      .bind(state, orderId, paymentId, nextQueryAfter, now, ...key, state, orderId, paymentId, order.env, order.ref, orderId, paymentId));
    if (state === "paid") {
      // Periodic refund checks for active paid orders reschedule themselves and
      // stop automatically once the underlying grant expires or is revoked.
      writes.push(db.prepare(`UPDATE pass_orders SET query_after=CASE
          WHEN EXISTS(SELECT 1 FROM pass_grants g WHERE g.ref=pass_orders.ref AND g.revoked_at IS NULL AND g.ends_at>?)
            THEN ?
          ELSE ?
        END
        WHERE ${match} AND state='paid' AND provider_order=? AND payment_id=?`)
        .bind(now, now + PAID_RECHECK_MS, STOP, ...key, orderId, paymentId));
    }
  }
  if (evidence.state !== "ignored") {
    // If valid evidence couldn't settle an open order there is an identity
    // conflict. A paid row is terminal except for its own full refund, so
    // record its review in pass_events without disturbing the FIFO grant.
    writes.push(db.prepare(`UPDATE pass_orders SET state='review',checkout_box=NULL,query_after=?
      WHERE ${match} AND ${canExpire}`).bind(STOP, ...key));
  }
  if (delivery || evidence.state !== "ignored") {
    const outcome = evidence.state === "ignored" ? "'ignored'" : !verified ? "'review'" : `CASE
      WHEN state='review' OR provider_order IS NOT ? OR payment_id IS NOT ? THEN 'review'
      WHEN state='paid' AND account_id IS NULL THEN 'detached'
      ELSE state END`;
    const params = verified ? [evidence.orderId, evidence.paymentId] : [];
    // A repeated webhook rolls back the entire batch, even if the same
    // delivery ID is later presented with different (otherwise valid) data.
    // Routine checks don't accumulate rows. Keep one marker for a conflict.
    writes.push(db.prepare(`INSERT INTO pass_events(env,delivery_id,ref,kind,received_at,outcome)
      SELECT env,?,ref,?,?,${outcome} FROM pass_orders WHERE ${match}
      ${delivery ? "" : "AND (" + outcome + ") IN ('review','detached')"}
      ON CONFLICT(env,delivery_id) DO NOTHING`)
      .bind(delivery?.id ?? "check:" + order.ref, delivery?.kind ?? "payments.check", now,
        ...params, ...key, ...(delivery ? [] : params)));
  }
  if (delivery) await commitDelivery(db, order.env, delivery.id, writes);
  else await batch(db, writes);
}
