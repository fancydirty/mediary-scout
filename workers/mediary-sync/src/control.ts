import { mac, openBox, randomToken, requireSignature, sameHash, type Installation } from "./auth.js";
import type { BillingConfig } from "./billing-env.js";
import { conditionalBatch, guard } from "./d1-batch.js";
import { RETENTION_MS } from "./retention.js";
import { HttpError, MINUTE, unauthorized } from "./store.js";

export type Surface = "portal" | "nas" | "desktop" | "mobile";
export function isSurface(value: unknown): value is Surface {
  return value === "portal" || value === "nas" || value === "desktop" || value === "mobile";
}

export const SESSION_MS = 30 * MINUTE;
const COOKIE = "__Host-ms_session";
export const forbidden = () => new HttpError(403, "forbidden");
export const conflict = () => new HttpError(409, "conflict");
export const badRequest = () => new HttpError(400, "bad_request");

export interface Control {
  id: string; email_tag: string; email_box: number[] | Uint8Array; revision: number; vault_id: string | null;
  expires_at: number; owner_slot: string | null; ready_at: number | null; wiping: number | null;
  incarnation: string | null; host_epoch: number | null;
  client_tag: string; checkout_only: number; surface: Surface; digest: string; session_end: number;
}

export function sessionQuery(config: BillingConfig, digest: string, clientTag: string, now: number) {
  return config.db.prepare(`SELECT a.id,a.email_tag,a.email_box,a.revision,a.vault_id,a.expires_at,
      v.owner_slot,v.ready_at,v.wiping,v.incarnation,v.host_epoch,s.client_tag,s.checkout_only,s.surface,s.digest,s.expires_at session_end
    FROM login_sessions s JOIN sync_accounts a ON s.account_id=a.id LEFT JOIN vaults v ON v.id=a.vault_id
    WHERE s.digest=? AND s.client_tag=? AND s.revoked_at IS NULL AND s.verified_at<=? AND s.expires_at>? AND a.deleted_at IS NULL`)
    .bind(digest, clientTag, now, now);
}

export function controlEmail(config: BillingConfig, session: Control) {
  return openBox(config.boxKey, session.email_box, "email", config.mode, session.id, session.email_tag);
}

export function sessionDigest(config: BillingConfig, token: string) {
  return mac(config.sessionKey, "control", config.mode, token);
}

export function sessionCookie(token = "") {
  return `${COOKIE}=${token}; Path=/; Max-Age=${token ? SESSION_MS / 1000 : 0}; Secure; HttpOnly; SameSite=Lax`;
}

function cookies(request: Request) {
  return (request.headers.get("Cookie") ?? "").split(";").map(value => value.trim())
    .filter(value => value.startsWith(COOKIE + "=")).map(value => value.slice(COOKIE.length + 1));
}

export function checkSurface(request: Request, config: BillingConfig, surface: Surface, csrf: string | null) {
  const origin = request.headers.get("Origin");
  if (surface === "portal") {
    const site = request.headers.get("Sec-Fetch-Site");
    if (request.headers.has("Authorization") || (site && site !== "same-origin" && site !== "none") ||
        (origin !== null && origin !== config.origin)) throw forbidden();
    if (request.method !== "GET") {
      const supplied = request.headers.get("X-Mediary-CSRF") ?? "";
      // Before a session exists, require same-origin JSON and a custom header.
      // Authenticated writes also require a session-specific synchronizer token.
      if (origin !== config.origin || !(csrf === null ? supplied === "login" : sameHash(csrf, supplied))) throw forbidden();
    }
  } else if (origin !== null || cookies(request).length) throw forbidden();
}

export async function requireControl(request: Request, config: BillingConfig, client: Installation, now: number) {
  const web = cookies(request);
  const auth = request.headers.get("Authorization");
  if (web.length > 1 || (web.length && auth !== null)) throw unauthorized();
  const token = web[0] ?? /^Bearer (ms2_[A-Za-z0-9_-]{43})$/.exec(auth ?? "")?.[1];
  if (!token || !/^ms2_[A-Za-z0-9_-]{43}$/.test(token)) throw unauthorized();
  const digest = await sessionDigest(config, token);
  const session = await sessionQuery(config, digest, client.tag, now).first<Control>();
  if (!session || (session.surface === "portal") !== Boolean(web.length)) throw unauthorized();
  if (config.review && (!sameHash(config.review.tag, session.email_tag) || now >= config.review.until)) throw unauthorized();
  checkSurface(request, config, session.surface, await mac(config.sessionKey, "csrf", digest));
  if (session.checkout_only) {
    const path = new URL(request.url).pathname;
    if (path !== "/v2/me" && path !== "/v2/logout" && path !== "/v2/orders" && !path.startsWith("/v2/orders/")) throw forbidden();
  }
  return session;
}

export function mayBill(session: Control) {
  return session.surface === "desktop" || session.surface === "nas" || session.surface === "portal";
}

export async function describeControl(config: BillingConfig, session: Control, now: number) {
  const accountState = session.wiping ? "wiping" : !session.expires_at ? "inactive" : session.expires_at <= now ? "expired"
    : !session.owner_slot ? "needs_host" : session.ready_at === null ? "preparing" : "active";
  const nonce = randomToken();
  const signature = await mac(config.sessionKey, "action", session.digest, now, nonce);
  return {
    surface: session.surface, rights: { mayRequestOwnDeletion: !session.checkout_only, mayBill: mayBill(session) },
    accountState, passEnd: session.expires_at, serverTime: now, revision: session.revision,
    purgeAt: session.vault_id && session.expires_at ? session.expires_at + RETENTION_MS : null,
    email: await controlEmail(config, session), sessionExpiresAt: session.session_end,
    actionChallenge: `${now}.${nonce}.${signature}`,
    ...(session.surface !== "portal" && session.vault_id ? { cinema: {
      accountId: session.id, incarnation: session.incarnation, hostEpoch: session.host_epoch,
      ownerSlot: session.owner_slot, ready: session.ready_at !== null,
    } } : {}),
    ...(session.surface === "portal" ? { csrfToken: await mac(config.sessionKey, "csrf", session.digest) } : {}),
  };
}

// Login verify and final deletion already have their own single-use challenge.
// Logout and re-verification use a short session challenge from /me. Reuse the
// window table for a short-lived, unlinkable replay marker, consumed on commit.
export async function actionProof(request: Request, config: BillingConfig, session: Control, client: Installation,
  now: number, ...action: (string | number)[]) {
  const challenge = request.headers.get("X-Mediary-Challenge") ?? "";
  const match = /^(\d{1,16})\.([A-Za-z0-9_-]{43})\.([a-f0-9]{64})$/.exec(challenge);
  const issued = Number(match?.[1]);
  if (!match || !Number.isSafeInteger(issued) || issued > now || issued + 5 * MINUTE <= now ||
      !sameHash(match[3]!, await mac(config.sessionKey, "action", session.digest, issued, match[2]!))) throw unauthorized();
  await requireSignature(request, client, ...action, challenge);
  const marker = "proof:" + await mac(config.rateKey, "used", match[3]!);
  return [config.db.prepare(`INSERT INTO otp_window SELECT ?,?,'used'
    WHERE NOT EXISTS (SELECT 1 FROM otp_window WHERE bucket=?)`).bind(marker, now, marker), guard(config.db)];
}

export async function logout(request: Request, config: BillingConfig, client: Installation, session: Control, now: number) {
  const { db } = config;
  const writes = await actionProof(request, config, session, client, now, "logout");
  writes.push(
    db.prepare(`UPDATE login_sessions SET revoked_at=? WHERE digest=? AND client_tag=? AND account_id=?
      AND revoked_at IS NULL AND expires_at>?`).bind(now, session.digest, client.tag, session.id, now), guard(db),
    db.prepare("DELETE FROM deletion_intents WHERE session_digest=?").bind(session.digest),
  );
  // Portal sessions never own a seat. A native logout relinquishes only its
  // own installation. Release a matching host pointer before eviction.
  if (session.surface !== "portal" && session.vault_id) {
    writes.push(
      db.prepare(`UPDATE vaults SET owner_slot=NULL,host_epoch=host_epoch+1
        WHERE id=? AND wiping=0 AND EXISTS(SELECT 1 FROM sync_accounts WHERE id=? AND vault_id=vaults.id)
          AND owner_slot IN (SELECT slot FROM device_slots WHERE vault_id=vaults.id AND proof_tag=? AND evicted_at IS NULL)`)
        .bind(session.vault_id, session.id, client.tag),
      db.prepare(`UPDATE device_slots SET evicted_at=? WHERE vault_id=? AND proof_tag=? AND evicted_at IS NULL
        AND EXISTS(SELECT 1 FROM sync_accounts WHERE id=? AND vault_id=device_slots.vault_id)`)
        .bind(now, session.vault_id, client.tag, session.id),
    );
  }
  if (!await conditionalBatch(db, writes)) throw conflict();
  const headers = session.surface === "portal" ? { "Set-Cookie": sessionCookie() } : undefined;
  return new Response(null, { status: 204, ...(headers ? { headers } : {}) });
}
