import { mac, OPAQUE_ID, randomToken } from "./auth.js";
import type { BillingConfig } from "./billing-env.js";
import { forbidden, type Control } from "./control.js";
import { guard } from "./d1-batch.js";
import { HttpError, MINUTE } from "./store.js";

type Action = "switch_host" | "wipe_cinema";
const lifetime = 5 * MINUTE;

/** The candidate is the signing installation. A successful OTP installs a
 * short-lived, single-use verifier in the existing ephemeral proof store. */
export function cinemaTarget(session: Control) {
  return [session.id, session.revision, session.vault_id, session.incarnation, session.host_epoch, session.owner_slot];
}

async function intentBucket(config: BillingConfig, s: Control, action: Action) {
  return "proof:" + await mac(config.sessionKey, "cinema-intent", action, s.digest, s.client_tag, JSON.stringify(cinemaTarget(s)));
}

export async function cancelCinemaIntent(config: BillingConfig, s: Control, action: Action) {
  return config.db.prepare("DELETE FROM otp_window WHERE bucket=?").bind(await intentBucket(config, s, action));
}

export async function issueCinemaIntent(config: BillingConfig, session: Control, action: Action, now: number) {
  const { db } = config;
  if (session.surface !== "desktop" && session.surface !== "nas") throw forbidden();
  const bucket = await intentBucket(config, session, action);
  const cinemaIntent = randomToken();
  const digest = await mac(config.sessionKey, bucket, cinemaIntent);
  return {
    writes: [
      db.prepare("DELETE FROM otp_window WHERE bucket=?").bind(bucket),
      db.prepare(`INSERT INTO otp_window SELECT ?,?,? FROM sync_accounts a JOIN vaults v ON v.id=a.vault_id
        WHERE a.id=? AND a.revision=? AND v.id=? AND v.incarnation=? AND v.host_epoch=? AND v.owner_slot IS ?
          AND a.deleted_at IS NULL AND v.wiping=0`).bind(bucket, now, digest, ...cinemaTarget(session)), guard(db),
    ],
    response: { purpose: action, verified: true, serverTime: now, cinemaIntent, expiresAt: now + lifetime },
  };
}

export async function consumeCinemaIntent(config: BillingConfig, session: Control, action: Action, value: unknown, now: number) {
  if (typeof value !== "string" || !OPAQUE_ID.test(value)) throw forbidden();
  const bucket = await intentBucket(config, session, action);
  const digest = await mac(config.sessionKey, bucket, value);
  const condition = "bucket=? AND event_id=? AND at_ms<=? AND at_ms>?";
  const values = [bucket, digest, now, now - lifetime];
  if (!await config.db.prepare("SELECT 1 FROM otp_window WHERE " + condition).bind(...values).first()) {
    throw new HttpError(410, "intent_expired");
  }
  return [config.db.prepare("DELETE FROM otp_window WHERE " + condition).bind(...values), guard(config.db)];
}
