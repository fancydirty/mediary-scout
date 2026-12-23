import { batch, conditionalBatch, guard } from "./d1-batch.js";
import type { D1Database } from "./d1-store.js";
import { MINUTE, STALE_LOCK_MS, type BlobBucket } from "./store.js";

export interface EraseTarget { id: string; vault_id: string; incarnation: string }
interface EraseRow extends EraseTarget { attempts: number }
interface Claim extends EraseTarget { owner: string }

const SWEEP_BATCH_SIZE = 20;
const SWEEP_MAX_BATCHES = 4;
const MAX_BACKOFF_MS = 6 * 60 * MINUTE;

function eraseBackoffMs(attempts: number): number {
  return Math.min(MAX_BACKOFF_MS, MINUTE * (2 ** Math.min(Math.max(0, attempts), 9)));
}

/** Retry only jobs already admitted and frozen, without starting new retention work.
 * Advances across multiple pages and backs off failing jobs so 20 broken jobs never
 * starve later erases. */
export async function sweepPendingErases(db: D1Database, bucket: BlobBucket, clock: () => number) {
  let failed = false;
  const seen = new Set<string>();
  for (let page = 0; page < SWEEP_MAX_BATCHES; page++) {
    const now = clock();
    const pending = await db.prepare(`SELECT id,vault_id,incarnation,attempts FROM erase_jobs j
      WHERE state IN ('queued','sweeping') AND next_attempt_at<=? AND NOT EXISTS (
        SELECT 1 FROM vault_locks l WHERE l.vault_id=j.vault_id AND l.acquired_at>?)
      ORDER BY next_attempt_at,requested_at,id LIMIT ${SWEEP_BATCH_SIZE}`)
      .bind(now, now - STALE_LOCK_MS).all<EraseRow>();
    if (!pending.success) throw new Error("Cannot read pending jobs");
    const fresh = pending.results.filter(job => !seen.has(job.id));
    if (!fresh.length) break;
    for (const job of fresh) {
      seen.add(job.id);
      try {
        await runErase(db, bucket, job, clock);
      } catch {
        failed = true;
        const retryAt = clock() + eraseBackoffMs(job.attempts);
        await batch(db, [
          db.prepare(`UPDATE erase_jobs SET attempts=attempts+1,next_attempt_at=?
            WHERE id=? AND state IN ('queued','sweeping')`).bind(retryAt, job.id),
        ]).catch(() => undefined);
      }
    }
    if (pending.results.length < SWEEP_BATCH_SIZE) break;
  }
  if (failed) throw new Error("Erase maintenance incomplete");
}

// Freeze happens in erase_freeze, before any external work. A live writer must
// drain its upload and release its lock. A dead writer fences us for 15 minutes.
export async function claimErase(db: D1Database, job: EraseTarget, now: number): Promise<Claim | null> {
  const owner = crypto.randomUUID();
  const won = await conditionalBatch(db, [
    db.prepare(`INSERT INTO vault_locks(vault_id,owner,kind,acquired_at)
      SELECT j.vault_id,?,'wipe',? FROM erase_jobs j JOIN vaults v ON v.id=j.vault_id
      WHERE j.id=? AND j.vault_id=? AND j.incarnation=? AND j.state<>'done'
        AND v.incarnation=j.incarnation AND v.wiping=1 AND v.owner_slot IS NULL
      ON CONFLICT(vault_id) DO UPDATE SET owner=excluded.owner,kind='wipe',acquired_at=excluded.acquired_at
        WHERE vault_locks.acquired_at<=?`).bind(owner, now, job.id, job.vault_id, job.incarnation, now - STALE_LOCK_MS),
    guard(db),
    db.prepare(`UPDATE erase_jobs SET state='sweeping',lock_owner=?
      WHERE id=? AND vault_id=? AND incarnation=? AND state<>'done'`).bind(owner, job.id, job.vault_id, job.incarnation),
    guard(db),
  ]);
  return won ? { ...job, owner } : null;
}

function renew(db: D1Database, job: Claim, now: number) {
  return [
    db.prepare(`UPDATE vault_locks SET acquired_at=? WHERE vault_id=? AND owner=? AND kind='wipe'
      AND acquired_at>? AND acquired_at<=? AND EXISTS (
        SELECT 1 FROM erase_jobs j JOIN vaults v ON v.id=j.vault_id
        WHERE j.id=? AND j.vault_id=vault_locks.vault_id AND j.incarnation=? AND j.lock_owner=vault_locks.owner
          AND j.state='sweeping' AND v.incarnation=j.incarnation AND v.wiping=1 AND v.owner_slot IS NULL
      )`).bind(now, job.vault_id, job.owner, now - STALE_LOCK_MS, now, job.id, job.incarnation),
    guard(db),
  ];
}

// Every delete starts at the first page. This is also the recovery cursor
// after a crash, including orphans inserted before a previous listing cursor.
async function clearPrefix(db: D1Database, bucket: BlobBucket, job: Claim, clock: () => number) {
  const prefix = job.vault_id + "/";
  let empty = false;
  for (let i = 0; i < 24; i++) {
    const page = await bucket.list({ prefix, limit: 1000 });
    if (!page.objects.length) {
      if (page.truncated) throw new Error("Incomplete object listing");
      if (empty) return true;
      empty = true;
      continue;
    }
    empty = false;
    if (page.objects.some(o => !o.key.startsWith(prefix))) throw new Error("Invalid object prefix");
    if (!await conditionalBatch(db, renew(db, job, clock()))) return false;
    await bucket.delete(page.objects.map(o => o.key));
  }
  return false;
}

async function clearIndex(db: D1Database, job: Claim, clock: () => number) {
  // Do not leave all 50,000 records and their accounting triggers for the
  // final transaction. Every chunk carries its own live lock and generation.
  const tables = ["records", "blobs", "rate_limits"];
  for (let i = 0; i < 50; i++) {
    const result = await batch(db, [
      ...renew(db, job, clock()),
      ...tables.map(table => db.prepare(`DELETE FROM ${table} WHERE rowid IN
        (SELECT rowid FROM ${table} WHERE vault_id=? LIMIT 1000)`).bind(job.vault_id)),
      db.prepare("SELECT 1 WHERE " + tables.map(table => `EXISTS(SELECT 1 FROM ${table} WHERE vault_id=?)`).join(" OR "))
        .bind(...tables.map(() => job.vault_id)),
    ]);
    if (!result.at(-1)!.results.length) return true;
  }
  return false;
}

export async function finishErase(db: D1Database, job: Claim, now: number) {
  return conditionalBatch(db, [
    db.prepare(`UPDATE erase_jobs SET state='done',done_at=?,vault_id=NULL,incarnation=NULL,lock_owner=NULL
      WHERE id=? AND vault_id=? AND incarnation=? AND state='sweeping' AND lock_owner=?
        AND coalesce(deleted_at,requested_at)<=?
        AND EXISTS (SELECT 1 FROM vault_locks l WHERE l.vault_id=erase_jobs.vault_id
          AND l.kind='wipe' AND l.owner=erase_jobs.lock_owner AND l.acquired_at>? AND l.acquired_at<=?)`)
      .bind(now, job.id, job.vault_id, job.incarnation, job.owner, now, now - STALE_LOCK_MS, now),
    guard(db),
  ]);
}

export async function runErase(db: D1Database, bucket: BlobBucket, target: EraseTarget, clock = Date.now) {
  const job = await claimErase(db, target, clock());
  if (!job) return false;
  let done = false;
  try {
    if (!await clearPrefix(db, bucket, job, clock)) return false;
    if (!await clearIndex(db, job, clock)) return false;
    // Re-list from the beginning after draining the index. A late orphan is
    // work for this job, never a reason to publish a completed receipt.
    const last = await bucket.list({ prefix: job.vault_id + "/", limit: 1 });
    if ((last.truncated || last.objects.length) && !await clearPrefix(db, bucket, job, clock)) return false;
    done = await finishErase(db, job, clock());
    return done;
  } finally {
    // Normal interruption can retry immediately. Isolate loss uses stale
    // lock recovery. Never unlock a successor that has already reclaimed it.
    if (!done) await batch(db, [
      db.prepare("DELETE FROM vault_locks WHERE vault_id=? AND kind='wipe' AND owner=?").bind(job.vault_id, job.owner),
    ]).catch(() => undefined);
  }
}
