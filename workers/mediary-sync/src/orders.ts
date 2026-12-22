import { mac, openBox, randomToken, seal, type Installation } from "./auth.js";
import type { BillingConfig, WaffoConfig } from "./billing-env.js";
import { actionProof, badRequest, conflict, controlEmail, sessionQuery, type Control } from "./control.js";
import { batch, conditionalBatch, guard } from "./d1-batch.js";
import { POLL_SECONDS, type PassOrder } from "./pass-ledger.js";
import { checkPayment } from "./pass-reconcile.js";
import { HttpError, MINUTE, unauthorized } from "./store.js";
import { CHECKOUT_MS, checkoutSession, checkoutTarget } from "./waffo.js";

export const plans = { month: { days: 30, priceCents: 1000 }, year: { days: 365, priceCents: 6800 } } as const;
export const agreement = { termsRev: "2026-12-22", privacyRev: "2026-12-22" };
const pageSize = 50;
const notFound = () => new HttpError(404, "not_found");
const open = "state IN ('creating','pending','unknown')";

interface OrderView extends PassOrder { held: number }
async function present(config: BillingConfig, order: OrderView, now: number) {
  const { ref, days, price_cents: priceCents, currency, settled_at: settledAt, checkout_until: checkoutUntil } = order;
  const state = order.held ? "review" : order.state;
  const summary = { ref, plan: days === 30 ? "month" : "year", days, priceCents, currency, state, settledAt,
    acceptedAt: order.accepted_at };
  if (state !== "pending" || !checkoutUntil || checkoutUntil <= now || !order.checkout_box || !order.account_id) return summary;
  const value = await openBox(config.boxKey, order.checkout_box, "checkout", config.mode, order.account_id, ref);
  return { ...summary, checkoutUntil, checkoutUrl: checkoutTarget(value) };
}

// Read the balance and order in one snapshot, revalidating the session after
// every external call. No prior owner snapshot can reveal a detached order.
async function read(config: BillingConfig, waffo: WaffoConfig, session: Control, now: number, ref?: string, before?: string) {
  const { db } = config;
  const [control, list] = await batch(db, [
    sessionQuery(config, session.digest, session.client_tag, now),
    db.prepare(`SELECT o.*, (o.state='paid' AND EXISTS(SELECT 1 FROM pass_events e
        WHERE e.env=o.env AND e.ref=o.ref AND e.outcome='review')) held
      FROM pass_orders o WHERE o.account_id=? AND o.env=? AND o.store_id=?
        AND (? IS NULL OR o.ref=?) AND (? IS NULL OR o.rowid<(SELECT rowid FROM pass_orders WHERE ref=? AND account_id=?))
      ORDER BY o.rowid DESC LIMIT ?`)
      .bind(session.id, config.mode, waffo.storeId, ref ?? null, ref ?? null, before ?? null, before ?? null, session.id, pageSize + 1),
  ]);
  const active = control!.results[0] as Control | undefined;
  if (active?.id !== session.id) throw unauthorized();
  const rows = list!.results as OrderView[];
  if (ref && !rows.length) throw notFound();
  const orders = await Promise.all(rows.slice(0, pageSize).map(row => present(config, row, now)));
  return { passEnd: active.expires_at, serverTime: now, orders, next: rows.length > pageSize ? orders.at(-1)!.ref : null };
}

const CHECK_LIMITS = [
  { window: MINUTE, limit: 15 },
  { window: 60 * MINUTE, limit: 120 },
] as const;

async function checkLimit(config: BillingConfig, accountId: string, now: number) {
  const { db } = config;
  const bucket = "check:" + await mac(config.rateKey, "order-check", accountId);
  const event = crypto.randomUUID();
  const clockExpr = "(SELECT max(?,coalesce((SELECT max(at_ms) FROM otp_window WHERE bucket=?),0)) AS t) clock";
  const range = "bucket=? AND at_ms>clock.t-? AND at_ms<=clock.t";
  const condition = CHECK_LIMITS.map(() => `(SELECT count(*) FROM otp_window WHERE ${range})<?`).join(" AND ");
  const inserted = await conditionalBatch(db, [
    db.prepare(`INSERT INTO otp_window SELECT ?,clock.t,? FROM ${clockExpr} WHERE ${condition}`)
      .bind(bucket, event, now, bucket, ...CHECK_LIMITS.flatMap(r => [bucket, r.window, r.limit])),
    guard(db),
  ]);
  if (inserted) return;
  const results = await batch(db, CHECK_LIMITS.map(r =>
    db.prepare(`SELECT min(at_ms)+? AS until_ms FROM otp_window, ${clockExpr}
      WHERE ${range} HAVING count(*)>=?`).bind(r.window, now, bucket, bucket, r.window, r.limit)));
  const retry = results.reduce((max, r) => {
    const until = (r.results[0] as { until_ms?: number | null } | undefined)?.until_ms;
    return typeof until === "number" && until > max ? until : max;
  }, 0);
  if (retry > 0) throw new HttpError(429, "rate_limited", Math.max(1, Math.ceil((retry - now) / 1000)));
  throw new HttpError(409, "conflict");
}

export async function getOrders(config: BillingConfig, waffo: WaffoConfig, session: Control, clock: () => number,
  ref: string | undefined, check: boolean, before?: string) {
  if (check && ref) {
    const order = await config.db.prepare("SELECT * FROM pass_orders WHERE ref=? AND account_id=? AND env=? AND store_id=?")
      .bind(ref, session.id, config.mode, waffo.storeId).first<PassOrder>();
    if (!order) throw notFound();
    if (order.state !== "refunded") {
      await checkLimit(config, session.id, clock());
      await checkPayment(config.db, waffo, order, clock);
    }
  }
  const { orders, passEnd, serverTime, next } = await read(config, waffo, session, clock(), ref, before);
  return Response.json(ref ? { ...orders[0], passEnd, serverTime, ...(check ? { retryAfterSeconds: POLL_SECONDS } : {}) }
    : { orders, passEnd, serverTime, next, ...agreement });
}

export async function createOrder(request: Request, body: Record<string, unknown>, config: BillingConfig,
  waffo: WaffoConfig, session: Control, client: Installation, clock: () => number) {
  const { plan, requestId, termsRev, privacyRev, acceptedAt } = body;
  const now = clock();
  if (Object.keys(body).length !== 5 || (plan !== "month" && plan !== "year") ||
      typeof requestId !== "string" || !/^[\w-]{16,96}$/.test(requestId) ||
      termsRev !== agreement.termsRev || privacyRev !== agreement.privacyRev ||
      typeof acceptedAt !== "number" || !Number.isSafeInteger(acceptedAt) || acceptedAt > now || acceptedAt <= now - 5 * MINUTE) {
    throw badRequest();
  }
  const { db } = config;
  const proof = await actionProof(request, config, session, client, now, "orders/create",
    plan, requestId, termsRev, privacyRev, acceptedAt);
  const { priceCents, days } = plans[plan];
  const product = waffo[plan];
  const ref = randomToken();
  const email = await controlEmail(config, session);
  const created = await conditionalBatch(db, [...proof, db.prepare(`INSERT INTO pass_orders(
      ref,account_id,request_id,env,store_id,product_id,price_cents,currency,days,terms_rev,privacy_rev,
      accepted_at,checkout_until,query_after,state)
    SELECT ?,a.id,?,?,?,?,?,'CNY',?,?,?,?,?,?,'creating' FROM login_sessions s
      JOIN sync_accounts a ON a.id=s.account_id LEFT JOIN vaults v ON v.id=a.vault_id
    WHERE a.id=? AND a.deleted_at IS NULL AND coalesce(v.wiping,0)=0 AND s.digest=? AND s.client_tag=?
      AND s.surface IN ('portal','nas','desktop') AND s.revoked_at IS NULL AND s.verified_at<=? AND s.expires_at>?
    ON CONFLICT DO NOTHING`)
    .bind(ref, requestId, config.mode, waffo.storeId, product, priceCents, days, termsRev, privacyRev, acceptedAt,
      now + CHECKOUT_MS, now + 3000, session.id, session.digest, client.tag, now, now), guard(db)]);
  if (!created) {
    // A concurrent creator may already be talking to Waffo. Only the winner
    // calls the provider; a retried request reads back the original result.
    const other = await db.prepare(`SELECT ref,request_id,days,accepted_at FROM pass_orders
      WHERE account_id=? AND env=? AND store_id=? AND (request_id=? OR ${open})
      ORDER BY request_id=? DESC LIMIT 1`)
      .bind(session.id, config.mode, waffo.storeId, requestId, requestId).first<PassOrder>();
    if (!other) throw conflict();
    if (other.request_id === requestId && other.days === days && other.accepted_at === acceptedAt) {
      return getOrders(config, waffo, session, clock, other.ref, false);
    }
    return Response.json({ error: "conflict", ref: other.ref }, { status: 409 });
  }

  let box: Uint8Array | null = null;
  let until = now + CHECKOUT_MS;
  try {
    const checkout = await checkoutSession(waffo, config.origin, ref, product, email);
    box = await seal(config.boxKey, checkout.url, "checkout", config.mode, session.id, ref);
    until = checkout.until;
  } catch {
    // Never retry creation on an ambiguous result. The durable row already
    // has its own reconciliation deadline, even if this update also fails.
  }
  await batch(db, [db.prepare(`UPDATE pass_orders SET state=?,checkout_box=?,checkout_until=?,query_after=?
    WHERE ref=? AND account_id=? AND state='creating'`)
    .bind(box ? "pending" : "unknown", box, until, clock() + 3000, ref, session.id)]);
  const { orders, passEnd, serverTime } = await read(config, waffo, session, clock(), ref);
  const [createdOrder] = orders;
  if (!createdOrder) throw notFound();
  const result = { ...createdOrder, passEnd, serverTime };
  if (result.state === "unknown") {
    return Response.json({ ...result, error: "unavailable" }, { status: 503, headers: { "Retry-After": "3" } });
  }
  return Response.json(result, { status: 201 });
}
