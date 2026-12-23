import { sha256Hex } from "../../../packages/workflow/src/sync/key.js";
import type { LeaseBinding } from "../../../packages/workflow/src/sync/device-lease.js";
import { base64Url, OPAQUE_ID, randomToken, requestHash, sameHash } from "./auth.js";
import { signLease, type CinemaConfig } from "./cinema-keys.js";
import type { CinemaRequest } from "./cinema-proof.js";
import { conflict, forbidden, type Control } from "./control.js";
import { batch, guard, guardMiss } from "./d1-batch.js";
import type { D1PreparedStatement } from "./d1-store.js";
import { DAY, deviceEvicted, HttpError, MINUTE, paymentRequired, unauthorized, WRITE_LIMIT } from "./store.js";

export const QUICK_LOGIN_TTL_MS = 2 * MINUTE;

export type Kind = "desktop" | "nas" | "mobile";
export interface Cinema {
  account_id: string; vault_id: string; incarnation: string; host_epoch: number;
  owner_slot: string | null; ready_at: number | null; expires_at: number;
}
export interface Member extends Cinema {
  slot: string; kind: Kind; owner_verified: number; merge_allowed: number; actual_role: LeaseBinding["role"];
  session_hash: string | null; session_until: number | null;
}
export interface DataSession extends Member { session_hash: string; session_until: number }

export function canOwnerDesktopMerge(m: Pick<Member, "owner_verified" | "kind" | "merge_allowed">): boolean {
  return m.owner_verified === 1 && m.kind === "desktop" && m.merge_allowed === 1;
}
export const changed = () => new HttpError(409, "assignment_changed");
export const preparing = () => new HttpError(409, "cinema_not_ready");
export const wiping = () => new HttpError(409, "cinema_wiping");
export const full = () => new HttpError(409, "device_limit_reached");

export function cinemaOf(session: Control): Cinema {
  if (session.wiping) throw wiping();
  if (!session.vault_id || !session.incarnation || session.host_epoch === null) throw new HttpError(409, "needs_host");
  return { account_id: session.id, vault_id: session.vault_id, incarnation: session.incarnation,
    host_epoch: session.host_epoch, owner_slot: session.owner_slot, ready_at: session.ready_at, expires_at: session.expires_at };
}

export function assertActive(c: Cinema, now: number, host = false) {
  if (!c.owner_slot) throw new HttpError(409, "needs_host");
  if (!host && c.ready_at === null) throw preparing();
  if (c.expires_at <= now) throw paymentRequired();
}

/** Select through the permanent installation binding even after the data
 * token has expired or been cleared. Only a valid P-256 proof gets here. */
export async function installationMember(c: CinemaRequest, data = false, hostOnly: boolean | "blob-put" = false): Promise<Member> {
  const { config, request, client } = c;
  const account = request.headers.get("X-Mediary-Account"), slot = request.headers.get("X-Mediary-Device");
  const incarnation = request.headers.get("X-Mediary-Incarnation"), epoch = request.headers.get("X-Mediary-Host-Epoch");
  if (!account || !slot || !OPAQUE_ID.test(slot) || !incarnation || !epoch ||
      !/^[1-9]\d*$/.test(epoch) || account.length > 64 || incarnation.length > 64) throw unauthorized();
  const hash = data ? await requestHash(request) : null;
  const m = await config.db.prepare(`SELECT a.id account_id,v.id vault_id,v.incarnation,v.host_epoch,v.owner_slot,v.ready_at,
      a.expires_at,d.slot,d.kind,d.owner_verified,d.merge_allowed,d.session_hash,d.session_until,d.evicted_at,v.wiping,
      m.actual_role,s.valid_until
    FROM sync_accounts a JOIN vaults v ON v.id=a.vault_id JOIN device_slots d ON d.vault_id=v.id
    LEFT JOIN v2_members m ON m.vault_id=v.id AND m.slot=d.slot
    LEFT JOIN v2_data_sessions s ON s.vault_id=v.id AND s.slot=d.slot
    WHERE a.id=? AND a.deleted_at IS NULL AND d.slot=? AND d.proof_tag=? AND (? IS NULL OR a.email_tag=?)`)
    .bind(account, slot, client.tag, config.review?.tag ?? null, config.review?.tag ?? null)
    .first<Member & { evicted_at: number | null; wiping: number; valid_until: number | null }>();
  if (!m) throw unauthorized();
  if (hash && m.session_hash && !sameHash(hash, m.session_hash)) throw unauthorized();
  if (m.wiping) throw wiping();
  if (m.evicted_at !== null) throw deviceEvicted();
  if (!m.actual_role) throw wiping();
  if (incarnation !== m.incarnation) throw new HttpError(409, "vault_reset");
  if (data && !m.session_hash && m.host_epoch !== Number(epoch)) throw changed();
  if (hash && !m.session_hash) throw unauthorized();
  if (hostOnly === true && m.actual_role !== "host") throw forbidden();
  if (hostOnly === "blob-put" && m.actual_role !== "host" && !canOwnerDesktopMerge(m)) {
    throw forbidden();
  }
  if (data) {
    if (Number(epoch) !== m.host_epoch) throw changed();
    assertActive(m, c.clock(), m.actual_role === "host");
    if (m.valid_until === null || m.valid_until <= c.clock() || (config.review && c.clock() >= config.review.until)) {
      throw unauthorized();
    }
  }
  return m;
}

export async function dataSession(c: CinemaRequest, hostOnly: boolean | "blob-put" = false) {
  const member = await installationMember(c, true, hostOnly);
  if (!member.session_hash || !member.session_until) throw unauthorized();
  return member as DataSession;
}

export function controlGuard(config: CinemaConfig, s: Control, now: number) {
  return config.db.prepare(`INSERT INTO sync_guard SELECT count(*) FROM login_sessions s JOIN sync_accounts a ON a.id=s.account_id
    WHERE s.digest=? AND s.account_id=? AND s.client_tag=? AND s.surface=? AND s.revoked_at IS NULL AND s.expires_at>?
      AND a.deleted_at IS NULL AND a.revision=? AND a.vault_id IS ? AND a.expires_at=?`)
    .bind(s.digest, s.id, s.client_tag, s.surface, now, s.revision, s.vault_id, s.expires_at);
}

export function dataGuard(c: CinemaRequest, m: DataSession, now: number) {
  return c.config.db.prepare(`INSERT INTO sync_guard SELECT count(*) FROM v2_data_sessions WHERE
    session_hash=? AND proof_tag=? AND account_id=? AND vault_id=? AND slot=? AND incarnation=? AND host_epoch=?
      AND actual_role=? AND valid_until>?`)
    .bind(m.session_hash, c.client.tag, m.account_id, m.vault_id, m.slot, m.incarnation, m.host_epoch, m.actual_role, now);
}

/** A guard runs before any sequence, conflict, roster, quota or heartbeat
 * statement in the same D1 transaction. A failed guard rolls everything back. */
export async function dataBatch(c: CinemaRequest, m: DataSession, statements: D1PreparedStatement[], charge = false) {
  const { db } = c.config;
  const now = c.clock();
  const minute = Math.floor(now / MINUTE);
  const checks = [dataGuard(c, m, now)];
  if (charge) checks.push(db.prepare(`INSERT INTO rate_limits(vault_id,window_minute,write_count) VALUES(?,?,1)
    ON CONFLICT(vault_id,window_minute) DO UPDATE SET write_count=write_count+1 WHERE write_count<?`)
    .bind(m.vault_id, minute, WRITE_LIMIT), guard(db));
  try {
    return (await batch(db, [...checks, ...statements])).slice(checks.length);
  } catch (error) {
    if (!guardMiss(error)) throw error;
    await dataSession(c);
    if (charge && await db.prepare("SELECT 1 FROM rate_limits WHERE vault_id=? AND window_minute=? AND write_count>=?")
      .bind(m.vault_id, minute, WRITE_LIMIT).first()) {
      throw new HttpError(429, "rate_limited", Math.ceil((MINUTE - now % MINUTE) / 1000));
    }
    throw conflict();
  }
}

export function claim(c: CinemaRequest, vault: string, slot: string, kind: Kind, verified: boolean, at: number,
  mergeAllowed = false) {
  const { db } = c.config;
  return [db.prepare(`INSERT INTO device_slots(vault_id,slot,kind,proof_tag,owner_verified,merge_allowed,created_at,last_seen_at)
    SELECT ?,?,?,?,?,?,?,? WHERE NOT EXISTS (
      SELECT 1 FROM device_slots WHERE vault_id=? AND proof_tag=? AND evicted_at IS NULL)`)
    .bind(vault, slot, kind, c.client.tag, Number(verified), Number(mergeAllowed), at, at, vault, c.client.tag), guard(db)];
}

export function deviceLimit(error: unknown) {
  for (let e = error, i = 0; e instanceof Error && i < 4; i++, e = e.cause) {
    if (e.message.includes("mediary_device_limit")) return true;
  }
  return false;
}

export async function existingSeat(c: CinemaRequest, vault: string) {
  return c.config.db.prepare(`SELECT slot,kind,actual_role,owner_verified FROM v2_members
    WHERE vault_id=? AND proof_tag=?`).bind(vault, c.client.tag)
    .first<Pick<Member, "slot" | "kind" | "actual_role" | "owner_verified">>();
}

/** All fallible key work precedes the atomic seat/QR/host mutation. The
 * session guard then verifies the post-trigger role, epoch and exact expiry. */
export async function issueDevice(c: CinemaRequest, state: Cinema, slot: string, role: Member["actual_role"],
  master: Uint8Array, statements: D1PreparedStatement[], receipt?: { bucket: string; issued: number; cutoff: number },
  expectedSessionHash?: string | null) {
  const { config, client } = c;
  const { db } = config;
  const token = randomToken(), hash = await sha256Hex(token);
  const at = c.clock();
  assertActive(state, at, role === "host");
  const until = Math.min(at + DAY, state.expires_at, config.review?.until ?? Infinity);
  if (until <= at) throw unauthorized();
  const lease = await signLease(config, { account: state.account_id, device: slot, generation: state.incarnation,
    epoch: state.host_epoch, role, session: hash }, c.challenge, at, state.expires_at, until);
  const now = c.clock();
  if (until <= now) throw unauthorized();
  if (receipt && (receipt.issued + QUICK_LOGIN_TTL_MS <= now || receipt.cutoff <= now)) {
    throw new HttpError(410, "ticket_expired");
  }
  const hasSessionCas = expectedSessionHash !== undefined;
  const readyIndex = statements.length + 2;
  let results;
  try {
    results = await batch(db, [
      ...statements,
      db.prepare(`UPDATE device_slots SET session_hash=?,session_role=?,session_until=?,last_seen_at=max(last_seen_at,?)
        WHERE vault_id=? AND slot=? AND proof_tag=? AND evicted_at IS NULL
          AND (?=0 OR session_hash IS ?) AND EXISTS (
          SELECT 1 FROM v2_members WHERE vault_id=? AND slot=? AND account_id=? AND incarnation=? AND host_epoch=?
            AND actual_role=? AND expires_at=? AND expires_at>? AND owner_slot=? AND (ready_at IS NOT NULL OR actual_role='host'))`)
        .bind(hash, role, until, now, state.vault_id, slot, client.tag, Number(hasSessionCas),
          expectedSessionHash ?? null, state.vault_id, slot, state.account_id, state.incarnation,
          state.host_epoch, role, state.expires_at, now, state.owner_slot),
      guard(db),
      db.prepare("SELECT ready_at FROM vaults WHERE id=?").bind(state.vault_id),
      ...(receipt ? [db.prepare("INSERT INTO otp_window VALUES(?,?,?)")
        .bind(receipt.bucket, receipt.issued, `${hash}:${state.host_epoch}:${state.expires_at}:${receipt.cutoff}`), guard(db)] : []),
    ]);
  } catch (error) {
    if (deviceLimit(error)) throw full();
    if (guardMiss(error)) throw changed();
    throw error;
  }
  if (c.clock() >= until) throw unauthorized();
  const readyAt = (results[readyIndex]?.results[0] as { ready_at: number | null } | undefined)?.ready_at;
  return Response.json({ accountId: state.account_id, vaultId: state.vault_id, deviceId: slot, slot, role,
    generation: state.incarnation, incarnation: state.incarnation, hostEpoch: state.host_epoch, ownerSlot: state.owner_slot,
    ready: (readyAt !== undefined ? readyAt : state.ready_at) !== null, deviceSessionToken: token, sessionEnd: until, lease, serverTime: at,
    masterKey: base64Url(master) });
}
