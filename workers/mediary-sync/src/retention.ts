import { batch, conditionalBatch, guard } from "./d1-batch.js";
import type { D1Database } from "./d1-store.js";
import { runErase, type EraseTarget } from "./erase.js";
import { DAY, MINUTE, STALE_LOCK_MS, type BlobBucket } from "./store.js";

export const RETENTION_MS = 180 * DAY;
export const RECEIPT_MS = 7 * DAY;
interface Candidate {
  account_id: string; vault_id: string; incarnation: string; revision: number; expires_at: number;
}

export async function retentionCandidates(db: D1Database, now: number, after?: Candidate) {
  const result = await db.prepare(`SELECT a.id account_id,a.vault_id,v.incarnation,a.revision,a.expires_at
    FROM retention_candidates a JOIN vaults v ON v.id=a.vault_id
    WHERE a.expires_at>0 AND a.expires_at<=? AND v.wiping=0
      AND (a.expires_at,a.id)>(?,?)
    ORDER BY a.expires_at,a.id LIMIT 50`).bind(now - RETENTION_MS, after?.expires_at ?? 0, after?.account_id ?? "").all<Candidate>();
  if (!result.success) throw new Error("Cannot read retention candidates");
  return result.results;
}

export function scheduleRetention(db: D1Database, item: Candidate, now: number) {
  // A renewal may win between the indexed page above and this statement.
  // Once committed, erase_freeze wins even if a late grant changes revision.
  return conditionalBatch(db, [
    db.prepare(`INSERT INTO erase_jobs(id,vault_id,incarnation,revision,reason,state,requested_at)
      SELECT ?,a.vault_id,v.incarnation,a.revision,'retention','queued',?
      FROM sync_accounts a JOIN vaults v ON v.id=a.vault_id
      WHERE a.id=? AND a.vault_id=? AND v.incarnation=? AND a.revision=? AND a.deleted_at IS NULL
        AND v.wiping=0 AND a.expires_at=? AND a.expires_at>0 AND a.expires_at<=?`)
      .bind(crypto.randomUUID(), now, item.account_id, item.vault_id, item.incarnation, item.revision, item.expires_at, now - RETENTION_MS),
    guard(db),
  ]);
}

async function pruneControls(db: D1Database, now: number) {
  // An intent obtained during the last minute of an OTP is valid for five
  // minutes of its own. Don't cascade-delete it with the original challenge.
  await batch(db, [
    db.prepare("DELETE FROM deletion_intents WHERE rowid IN (SELECT rowid FROM deletion_intents WHERE expires_at<=? LIMIT 1000)").bind(now),
    db.prepare(`DELETE FROM otp_challenges WHERE rowid IN (SELECT rowid FROM otp_challenges o WHERE expires_at<=?
      AND NOT EXISTS(SELECT 1 FROM deletion_intents p WHERE p.challenge_id=o.id AND p.expires_at>?) LIMIT 1000)`).bind(now, now),
    // mail:, inbox:, and global buckets expire after DAY.
    db.prepare(`DELETE FROM otp_window WHERE rowid IN (SELECT rowid FROM otp_window
      WHERE at_ms<=? OR (at_ms<=? AND bucket LIKE 'client:%') OR
        (at_ms<=? AND (bucket LIKE 'net:%' OR bucket LIKE 'verify:%' OR bucket LIKE 'proof:%')) LIMIT 10000)`)
      .bind(now - DAY, now - 60 * MINUTE, now - 10 * MINUTE),
    db.prepare(`DELETE FROM login_sessions WHERE rowid IN (SELECT rowid FROM login_sessions
      WHERE expires_at<=? OR revoked_at IS NOT NULL LIMIT 1000)`).bind(now),
    db.prepare("DELETE FROM quick_logins WHERE rowid IN (SELECT rowid FROM quick_logins WHERE expires_at<=? LIMIT 1000)").bind(now),
    db.prepare("DELETE FROM erase_jobs WHERE rowid IN (SELECT rowid FROM erase_jobs WHERE state='done' AND done_at<=? LIMIT 1000)")
      .bind(now - RECEIPT_MS),
  ]);
}

export async function maintainManaged(db: D1Database, bucket: BlobBucket, now: number, clock: () => number) {
  let failed = false;
  let after: Candidate | undefined;
  for (let page = 0; page < 4; page++) {
    const candidates = await retentionCandidates(db, now, after);
    for (const item of candidates) {
      try { await scheduleRetention(db, item, now); } catch { failed = true; }
    }
    if (candidates.length < 50) break;
    after = candidates.at(-1);
  }
  const pending = await db.prepare(`SELECT id,vault_id,incarnation FROM erase_jobs j
    WHERE state IN ('queued','sweeping') AND NOT EXISTS (
      SELECT 1 FROM vault_locks l WHERE l.vault_id=j.vault_id AND l.acquired_at>?)
    ORDER BY requested_at,id LIMIT 20`).bind(clock() - STALE_LOCK_MS).all<EraseTarget>();
  if (!pending.success) throw new Error("Cannot read pending jobs");
  for (const job of pending.results) {
    try { await runErase(db, bucket, job, clock); } catch { failed = true; }
  }
  await pruneControls(db, now);
  if (failed) throw new Error("Managed maintenance incomplete");
}
