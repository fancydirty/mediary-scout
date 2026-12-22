import { deletionIntent } from "./account-deletion.js";
import { base64Url, fromBase64Url, mac, openBox, randomToken, requireSignature, sameHash, seal, type Installation } from "./auth.js";
import type { BillingConfig } from "./billing-env.js";
import {
  actionProof, badRequest, checkSurface, controlEmail, describeControl, forbidden, isSurface, requireControl, SESSION_MS,
  sessionCookie, sessionDigest, sessionQuery, type Control, type Surface,
} from "./control.js";
import { guard } from "./d1-batch.js";
import type { D1PreparedStatement } from "./d1-store.js";
import { deliverOtp, normalizeEmail, purposes, type Purpose } from "./email.js";
import { otpLimits } from "./otp-limits.js";
import { HttpError, MINUTE, unauthorized } from "./store.js";

const OTP_MS = 10 * MINUTE;
const MAX_OTP_ATTEMPTS = 5;
const expired = () => new HttpError(410, "otp_expired");

export function generateCode(): string {
  const n = new Uint32Array(1);
  const limit = 2 ** 32 - (2 ** 32 % 1_000_000);
  do { crypto.getRandomValues(n); } while (n[0]! >= limit);
  return String(n[0]! % 1_000_000).padStart(6, "0");
}

function purposeOf(value: unknown): Purpose {
  if (typeof value !== "string" || !Object.hasOwn(purposes, value)) throw badRequest();
  return value as Purpose;
}

function emailTag(config: BillingConfig, email: string) {
  return mac(config.indexKey, "email-index", config.mode, email);
}

function inboxTag(config: BillingConfig, email: string) {
  const [local, domain] = email.split("@");
  return mac(config.rateKey, "inbox", config.mode, local!.split("+")[0]! + "@" + domain);
}

function otpMac(config: BillingConfig, id: string, purpose: Purpose, clientTag: string, tag: string, code: string) {
  return mac(config.otpKey, "code", config.mode, id, purpose, clientTag, tag, code);
}

function challengeContext(config: BillingConfig, purpose: Purpose, client: Installation, session: Control | null) {
  return ["challenge", config.mode, purpose, client.tag, session?.digest ?? ""];
}

export async function sendOtp(request: Request, body: Record<string, unknown>, config: BillingConfig,
  client: Installation, clock: () => number) {
  const { db } = config;
  const purpose = purposeOf(body.purpose);
  const session = purpose === "login" ? null : await requireControl(request, config, client, clock());
  const surface = session?.surface ?? body.surface;
  // Order history, return links and deletion are lookups. Bind this narrower
  // mode into the encrypted challenge so verify can't turn it into sign-up.
  const existingOnly = body.existingOnly === true;
  if (!isSurface(surface) || (body.surface !== undefined && surface !== body.surface) ||
      ("existingOnly" in body && (!existingOnly || surface !== "portal" || purpose !== "login")) ||
      Object.keys(body).some(k => !["email", "surface", "clientProof", "purpose", "existingOnly"].includes(k))) throw badRequest();
  if (!session) checkSurface(request, config, surface, null);
  if (session && "email" in body) throw badRequest();
  const email = session ? await controlEmail(config, session) : normalizeEmail(body.email);
  if (config.recipients && !config.recipients.has(email)) throw forbidden();
  if (!config.email) throw new HttpError(503, "mail_unavailable", 60);
  const tag = await emailTag(config, email);
  if (session && !sameHash(tag, session.email_tag)) throw unauthorized();
  // Verification needs no second plaintext email. The opaque challenge
  // carries it to the client encrypted. D1 holds only the keyed challenge ID.
  const challengeId = base64Url(await seal(config.boxKey, JSON.stringify({ email, surface, ...(existingOnly ? { existingOnly } : {}) }),
    ...challengeContext(config, purpose, client, session)));
  const id = await mac(config.otpKey, "challenge-id", challengeId);
  const code = generateCode();
  const codeMac = await otpMac(config, id, purpose, client.tag, tag, code);
  const now = clock();
  const expiresAt = now + OTP_MS;
  const writes: D1PreparedStatement[] = [];
  if (session) {
    writes.push(...await actionProof(request, config, session, client, now, "otp/send", purpose));
    if (purpose === "delete_account") {
      writes.push(db.prepare(`DELETE FROM deletion_intents WHERE account_id=? AND session_digest IN
        (SELECT digest FROM login_sessions WHERE account_id=? AND client_tag=?)`).bind(session.id, session.id, client.tag));
    }
  }
  writes.push(
    db.prepare(`UPDATE otp_challenges SET spent_at=? WHERE email_tag=? AND client_tag=? AND purpose=? AND spent_at IS NULL`)
      .bind(now, tag, client.tag, purpose),
    db.prepare(`INSERT INTO otp_challenges(id,email_tag,code_mac,client_tag,purpose,sent_at,expires_at)
      SELECT ?,?,?,?,?,?,? WHERE ?='login' OR EXISTS (
        SELECT 1 FROM login_sessions s JOIN sync_accounts a ON a.id=s.account_id WHERE s.digest=?
          AND s.client_tag=? AND s.revoked_at IS NULL AND s.expires_at>? AND a.email_tag=? AND a.deleted_at IS NULL)`)
      .bind(id, tag, codeMac, client.tag, purpose, now, expiresAt, purpose, session?.digest ?? null, client.tag, now, tag),
    guard(db),
  );
  const reserve = await otpLimits(config, request, client.tag, now, tag, await inboxTag(config, email));
  await reserve(writes);
  await deliverOtp(config, email, purpose, code, async () => {
    const at = clock();
    return !!await db.prepare(`SELECT 1 FROM otp_challenges WHERE id=? AND spent_at IS NULL AND expires_at>?
      AND (?='login' OR EXISTS (SELECT 1 FROM login_sessions WHERE digest=? AND revoked_at IS NULL AND expires_at>?))`)
      .bind(id, at, purpose, session?.digest ?? null, at).first();
  });
  return Response.json({ challengeId, resendAt: now + MINUTE, expiresAt }, { status: 202 });
}

async function login(config: BillingConfig, client: Installation, email: string, tag: string, surface: Surface,
  now: number, writes: D1PreparedStatement[], commit: Awaited<ReturnType<typeof otpLimits>>, existingOnly = false) {
  const { db } = config;
  const sessionToken = "ms2_" + randomToken();
  const digest = await sessionDigest(config, sessionToken);
  const lookup = surface === "mobile" || existingOnly;
  if (!lookup) {
    const id = crypto.randomUUID();
    const box = await seal(config.boxKey, email, "email", config.mode, id, tag);
    writes.push(db.prepare(`INSERT INTO sync_accounts(id,email_tag,email_box,created_at)
      VALUES(?,?,?,?) ON CONFLICT(email_tag) DO NOTHING`).bind(id, tag, box, now));
  }
  writes.push(db.prepare(`INSERT INTO login_sessions(digest,account_id,client_tag,surface,verified_at,expires_at)
    SELECT ?,id,?,?,?,? FROM sync_accounts WHERE email_tag=? AND deleted_at IS NULL`)
    .bind(digest, client.tag, surface, now, now + SESSION_MS, tag));
  // Zero rows is legitimate only for a verified lookup of an unknown email.
  writes.push(lookup ? db.prepare(`INSERT INTO sync_guard
    SELECT changes()=EXISTS(SELECT 1 FROM sync_accounts WHERE email_tag=? AND deleted_at IS NULL)`).bind(tag) : guard(db));
  writes.push(sessionQuery(config, digest, client.tag, now));
  const result = await commit(writes);
  const session = result.at(-1)!.results[0] as Control | undefined;
  if (!session) {
    if (!lookup) throw new Error("Control session unavailable");
    return Response.json({ surface, accountState: "unknown", passEnd: 0, serverTime: now,
      rights: { mayRequestOwnDeletion: false, mayBill: false } });
  }
  const status = await describeControl(config, session, now);
  return surface === "portal" ? Response.json(status, { headers: { "Set-Cookie": sessionCookie(sessionToken) } })
    : Response.json({ ...status, sessionToken });
}

export async function verifyOtp(request: Request, body: Record<string, unknown>, config: BillingConfig,
  client: Installation, clock: () => number) {
  const { db } = config;
  const purpose = purposeOf(body.purpose);
  const { challengeId, code } = body;
  if (typeof challengeId !== "string" || challengeId.length > 600 || typeof code !== "string" || !/^\d{6}$/.test(code) ||
      Object.keys(body).some(k => !["surface", "clientProof", "purpose", "challengeId", "code"].includes(k))) throw badRequest();
  const session = purpose === "login" ? null : await requireControl(request, config, client, clock());
  await requireSignature(request, client, "otp/verify", purpose, challengeId, code);
  let challenge: { email: string; surface: Surface; existingOnly?: boolean };
  try {
    challenge = JSON.parse(await openBox(config.boxKey, fromBase64Url(challengeId, 600),
      ...challengeContext(config, purpose, client, session)));
  } catch {
    const charge = await otpLimits(config, request, client.tag, clock());
    await charge();
    throw expired();
  }
  const { email, surface } = challenge;
  if (!isSurface(surface) || (body.surface !== undefined && body.surface !== surface) ||
      (config.recipients && !config.recipients.has(email))) throw forbidden();
  if (!session) checkSurface(request, config, surface, null);
  const tag = await emailTag(config, email);
  if (session && (!sameHash(tag, session.email_tag) || session.surface !== surface)) throw unauthorized();
  const id = await mac(config.otpKey, "challenge-id", challengeId);
  const candidate = await otpMac(config, id, purpose, client.tag, tag, code);
  const row = await db.prepare(`SELECT code_mac,expires_at,spent_at FROM otp_challenges
    WHERE id=? AND purpose=? AND email_tag=? AND client_tag=?`).bind(id, purpose, tag, client.tag)
    .first<{ code_mac: string; expires_at: number; spent_at: number | null }>();
  const now = clock();
  const commit = await otpLimits(config, request, client.tag, now);
  if (!row || row.spent_at !== null || row.expires_at <= now) {
    await commit();
    throw expired();
  }
  // Compare in constant time. Bind the stored MAC again in the conditional
  // UPDATE, never trust a pre-read or a spent_at timestamp as proof of success.
  const matched = sameHash(row.code_mac, candidate);
  const writes = [
    db.prepare(`UPDATE otp_challenges SET attempts=attempts+1,
        spent_at=CASE WHEN ?=1 OR attempts+1>=? THEN ? ELSE NULL END
      WHERE id=? AND code_mac=? AND purpose=? AND client_tag=? AND email_tag=?
        AND spent_at IS NULL AND attempts<? AND sent_at<=? AND expires_at>?
        AND (?='login' OR EXISTS (SELECT 1 FROM login_sessions
          WHERE digest=? AND client_tag=? AND revoked_at IS NULL AND expires_at>?))`)
      .bind(Number(matched), MAX_OTP_ATTEMPTS, now, id, row.code_mac, purpose, client.tag, tag, MAX_OTP_ATTEMPTS, now, now,
        purpose, session?.digest ?? null, client.tag, now), guard(db),
  ];
  if (!matched) {
    await commit(writes);
    throw new HttpError(401, "invalid_code");
  }
  if (!session) return login(config, client, email, tag, surface, now, writes, commit, challenge.existingOnly);
  if (purpose === "delete_account") {
    const proof = await deletionIntent(config, session, id, now);
    await commit([...writes, ...proof.writes]);
    return Response.json(proof.response);
  }
  // No media or deletion capability is granted for these purposes. S3 owns
  // the separate, target-specific cinema operations.
  await commit(writes);
  return Response.json({ purpose, verified: true, serverTime: now });
}
