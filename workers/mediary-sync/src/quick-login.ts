import { sha256Hex } from "../../../packages/workflow/src/sync/key.js";
import { mac, OPAQUE_ID, randomToken } from "./auth.js";
import { openMaster } from "./cinema-keys.js";
import { cinemaJson, consumeProof, type CinemaRequest } from "./cinema-proof.js";
import { assertActive, claim, dataBatch, dataSession, existingSeat, issueDevice, preparing, QUICK_LOGIN_TTL_MS, type Cinema } from "./cinema-session.js";
import { badRequest, conflict, forbidden } from "./control.js";
import { guard } from "./d1-batch.js";
import { HttpError } from "./store.js";

const ttl = QUICK_LOGIN_TTL_MS;
const expired = () => new HttpError(410, "ticket_expired");

export async function quickLogin(c: CinemaRequest) {
  const host = await dataSession(c, true);
  if (host.ready_at === null) throw preparing();
  if (Object.keys(await cinemaJson(c)).length) throw badRequest();
  await consumeProof(c);
  const { db } = c.config;
  if (c.request.method === "DELETE") {
    await dataBatch(c, host, [db.prepare("DELETE FROM quick_logins WHERE vault_id=? AND host_epoch=?")
      .bind(host.vault_id, host.host_epoch)]);
    return Response.json({ revoked: true });
  }
  const ticket = randomToken(), digest = await sha256Hex(ticket), now = c.clock();
  const expiresAt = Math.min(now + ttl, host.expires_at, c.config.review?.until ?? Infinity);
  await dataBatch(c, host, [
    db.prepare(`INSERT INTO quick_logins(vault_id,digest,host_epoch,issued_at,expires_at)
      VALUES(?,?,?,?,?) ON CONFLICT(vault_id) DO UPDATE SET digest=excluded.digest,host_epoch=excluded.host_epoch,
        issued_at=excluded.issued_at,expires_at=excluded.expires_at`)
      .bind(host.vault_id, digest, host.host_epoch, now, now + ttl), guard(db),
    // quick_logins fixes the nominal TTL at 120 seconds. Pin the actual
    // cutoff separately so a renewal cannot revive an expired invitation.
    db.prepare("INSERT INTO otp_window VALUES(?,?,?)").bind("proof:qr-end:" + digest, now, String(expiresAt)), guard(db),
  ], true);
  return Response.json({ ticket, expiresAt });
}

// Recovery is restricted to the original signing key and the already issued,
// still-live slot. Rotate the lost bearer; never persist it or spend a new seat.
async function recover(c: CinemaRequest, bucket: string, kind: "mobile" | "desktop") {
  const { db } = c.config;
  const now = c.clock();
  const row = await db.prepare(`SELECT m.*,w.at_ms,w.event_id,
      CAST(substr(w.event_id,length(m.session_hash||':'||m.host_epoch||':'||m.expires_at)+2) AS INTEGER) AS cutoff
    FROM otp_window w JOIN v2_data_sessions m ON m.session_hash=substr(w.event_id,1,64)
    WHERE w.bucket=? AND w.at_ms>? AND m.proof_tag=? AND m.kind=? AND m.owner_verified=0
      AND m.actual_role='viewer' AND m.valid_until>?
      AND w.event_id LIKE (m.session_hash||':'||m.host_epoch||':'||m.expires_at||':%')
      AND CAST(substr(w.event_id,length(m.session_hash||':'||m.host_epoch||':'||m.expires_at)+2) AS INTEGER)>?`)
    .bind(bucket, now - ttl, c.client.tag, kind, now, now)
    .first<Cinema & { slot: string; at_ms: number; event_id: string; cutoff: number }>();
  if (!row || !Number.isSafeInteger(row.cutoff) || row.cutoff <= now) throw expired();
  const { master, rewrap } = await openMaster(c.config, row);
  return issueDevice(c, row, row.slot, "viewer", master, [
    db.prepare(`DELETE FROM otp_window WHERE bucket=? AND at_ms=? AND event_id=? AND EXISTS (
      SELECT 1 FROM v2_data_sessions WHERE slot=? AND proof_tag=? AND session_hash=substr(otp_window.event_id,1,64)
        AND actual_role='viewer' AND owner_verified=0 AND valid_until>?)`)
      .bind(bucket, row.at_ms, row.event_id, row.slot, c.client.tag, c.clock()), guard(db), ...rewrap,
  ], { bucket, issued: row.at_ms, cutoff: row.cutoff });
}

export async function redeemQuickLogin(c: CinemaRequest) {
  if (c.request.headers.has("Authorization")) throw forbidden();
  const { config, client } = c;
  const { db } = config;
  const body = await cinemaJson(c);
  const { ticket, kind } = body;
  if (kind !== "mobile" && kind !== "desktop") throw forbidden();
  if (typeof ticket !== "string" || !OPAQUE_ID.test(ticket) || Object.keys(body).length !== 2) throw badRequest();
  await consumeProof(c);
  const digest = await sha256Hex(ticket);
  const bucket = "proof:qr:" + await mac(config.sessionKey, "redeemed", digest, client.tag, kind);
  const qr = await db.prepare(`SELECT a.id account_id,v.id vault_id,v.incarnation,v.owner_slot,v.ready_at,v.host_epoch,
      a.expires_at,q.issued_at,min(q.expires_at,CAST(w.event_id AS INTEGER)) ticket_end
    FROM quick_logins q JOIN vaults v ON v.id=q.vault_id JOIN sync_accounts a ON a.vault_id=v.id
    JOIN otp_window w ON w.bucket='proof:qr-end:'||q.digest AND w.at_ms=q.issued_at
    WHERE q.digest=? AND q.host_epoch=v.host_epoch AND v.wiping=0 AND a.deleted_at IS NULL
      AND (? IS NULL OR a.email_tag=?)`).bind(digest, config.review?.tag ?? null, config.review?.tag ?? null)
    .first<Cinema & { issued_at: number; ticket_end: number }>();
  if (!qr) return recover(c, bucket, kind);
  assertActive(qr, c.clock());
  if (qr.issued_at > c.clock() || qr.ticket_end <= c.clock()) throw expired();
  if (await existingSeat(c, qr.vault_id)) throw conflict();
  const { master, rewrap } = await openMaster(config, qr);
  const at = c.clock(), slot = randomToken();
  if (qr.ticket_end <= at) throw expired();
  return issueDevice(c, qr, slot, "viewer", master, [
    db.prepare("DELETE FROM otp_window WHERE bucket=? AND at_ms=? AND CAST(event_id AS INTEGER)>?")
      .bind("proof:qr-end:" + digest, qr.issued_at, at), guard(db),
    db.prepare(`DELETE FROM quick_logins WHERE digest=? AND vault_id=? AND host_epoch=? AND issued_at<=? AND expires_at>?
      AND EXISTS(SELECT 1 FROM vaults v JOIN sync_accounts a ON a.vault_id=v.id
        WHERE v.id=quick_logins.vault_id AND v.host_epoch=quick_logins.host_epoch AND v.wiping=0 AND v.ready_at IS NOT NULL
          AND v.owner_slot=? AND a.expires_at>? AND a.deleted_at IS NULL)`)
      .bind(digest, qr.vault_id, qr.host_epoch, at, at, qr.owner_slot, at), guard(db),
    ...claim(c, qr.vault_id, slot, kind, false, at), ...rewrap,
  ], { bucket, issued: qr.issued_at, cutoff: qr.ticket_end });
}
