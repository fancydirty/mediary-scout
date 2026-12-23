import { mac, OPAQUE_ID, randomToken, type Installation } from "./auth.js";
import type { BillingConfig } from "./billing-env.js";
import {
  actionProof, checkSurface, describeControl, forbidden, mayBill, requireControl, SESSION_MS,
  sessionCookie, sessionDigest, sessionQuery, type Control,
} from "./control.js";
import { batch, guard, guardMiss } from "./d1-batch.js";
import { network, reserveSlidingWindow } from "./otp-limits.js";
import { MINUTE } from "./store.js";

const ticketHash = (config: BillingConfig, ticket: string) =>
  mac(config.sessionKey, "checkout/handoff", config.mode, ticket);

export async function issueHandoff(request: Request, config: BillingConfig, client: Installation, clock: () => number) {
  const session = await requireControl(request, config, client, clock());
  if (!mayBill(session) || session.surface === "portal" || session.wiping) throw forbidden();
  const { db } = config;
  const ticket = randomToken();
  const digest = await ticketHash(config, ticket);
  const bucket = "checkout:" + await mac(config.rateKey, "handoff", session.id);
  const now = clock();
  const expiresAt = now + 5 * MINUTE;
  const proof = await actionProof(request, config, session, client, now, "checkout/handoff");
  await reserveSlidingWindow(db, now, [
    { bucket, window: MINUTE, limit: 6 }, { bucket, window: 60 * MINUTE, limit: 36 },
  ], [...proof,
    db.prepare(`INSERT INTO checkout_handoffs(digest,issuer_digest,issued_at,expires_at)
      SELECT ?,s.digest,?,? FROM login_sessions s JOIN sync_accounts a ON a.id=s.account_id
        LEFT JOIN vaults v ON v.id=a.vault_id
      WHERE s.digest=? AND s.client_tag=? AND s.account_id=? AND s.surface IN ('desktop','nas')
        AND s.revoked_at IS NULL AND s.verified_at<=? AND s.expires_at>? AND a.deleted_at IS NULL AND coalesce(v.wiping,0)=0`)
      .bind(digest, now, expiresAt, session.digest, client.tag, session.id, now, now), guard(db),
  ]);
  return Response.json({ ticket, expiresAt });
}

export async function redeemHandoff(request: Request, config: BillingConfig, client: Installation, ticket: unknown,
  clock: () => number) {
  checkSurface(request, config, "portal", null);
  const { db } = config;
  const invalid = () => Response.json({ ok: false });
  // Charge unsuccessful retries too, without consuming the email verification budget.
  const net = await mac(config.rateKey, "checkout-network", network(request));
  await reserveSlidingWindow(db, clock(), [{ bucket: "net:" + net, window: MINUTE, limit: 60 }]);
  if (typeof ticket !== "string" || !OPAQUE_ID.test(ticket)) return invalid();
  const hash = await ticketHash(config, ticket);
  const token = "ms2_" + randomToken();
  const digest = await sessionDigest(config, token);
  const now = clock();
  // Both guards and the session snapshot execute in the same transaction.
  // A lost race or a revoked issuer cannot leave a usable portal session.
  let result;
  try {
    result = await batch(db, [
      db.prepare(`UPDATE checkout_handoffs SET used_at=? WHERE digest=? AND used_at IS NULL AND issued_at<=? AND expires_at>?`)
        .bind(now, hash, now, now), guard(db),
      db.prepare(`INSERT INTO login_sessions(digest,account_id,client_tag,surface,verified_at,expires_at,checkout_only)
        SELECT ?,a.id,?,'portal',?,?,1 FROM checkout_handoffs h JOIN login_sessions s ON s.digest=h.issuer_digest
          JOIN sync_accounts a ON a.id=s.account_id LEFT JOIN vaults v ON v.id=a.vault_id
        WHERE h.digest=? AND s.surface IN ('desktop','nas') AND s.revoked_at IS NULL AND s.expires_at>?
          AND a.deleted_at IS NULL AND coalesce(v.wiping,0)=0`)
        .bind(digest, client.tag, now, now + SESSION_MS, hash, now), guard(db),
      sessionQuery(config, digest, client.tag, now),
    ]);
  } catch (error) {
    if (guardMiss(error)) return invalid();
    throw error;
  }
  const session = result.at(-1)!.results[0] as Control;
  const { email, passEnd, serverTime, csrfToken, accountState } = await describeControl(config, session, now);
  return Response.json({ ok: true, email, passEnd, serverTime, csrfToken, accountState },
    { headers: { "Set-Cookie": sessionCookie(token) } });
}
