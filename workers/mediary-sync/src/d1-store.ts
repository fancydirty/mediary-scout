import { batch } from "./d1-batch.js";
import { maintainManaged } from "./retention.js";
import {
  EVICTED_SLOT_RETENTION_MS, MAX_EVICTED_SLOTS_PER_VAULT, MAX_VAULTS, MAX_VAULT_BLOB_BYTES, MINUTE,
  PRESENCE_COALESCE_MS, STALE_LOCK_MS, notVaultOwner, WRITE_LIMIT, busy, deviceEvicted, deviceLimitReached, envelope, mailboxFull,
  type BlobRow, type CasResult, type DeviceSlotRow, type RecordInput, type RecordRow, type SyncStore, type Vault, type VaultKey,
} from "./store.js";

// Minimal structural subsets of the Cloudflare binding, like scout-connect.
// No read-replica session: authorization and cursors must all use the primary.
type Value = number | string | Uint8Array | null;
export interface D1Result<T> { results: T[]; success: boolean; meta: { changes: number } }
export interface D1PreparedStatement {
  bind(...values: Value[]): D1PreparedStatement;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<D1Result<T>>;
}
export interface D1Database {
  prepare(sql: string): D1PreparedStatement;
  batch<T>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
}

const vaultFields = "auth_hash, incarnation, owner_slot, next_seq, record_count, record_bytes, blob_bytes";
const ownerIsLive = `EXISTS (SELECT 1 FROM device_slots d WHERE d.vault_id = v.id
  AND d.slot = v.owner_slot AND d.evicted_at IS NULL)`;
const recordFields = "coll, ek, rev, seq, deleted, hlc, device, ct";
const deviceFields = "slot, created_at, last_seen_at, evicted_at";
// An unconfigured self-host may still be running the original five migrations.
// Never infer a legacy schema from a DB error or a partial migration.
const BILLING_TABLES = ["sync_accounts", "erase_jobs"] as const;
const BILLING_TRIGGERS = ["erase_finish", "v2_issue_guard", "v2_shorten", "debit_pass", "credit_pass", "delete_account"] as const;
export async function hasBillingSchema(db: D1Database): Promise<boolean> {
  const result = await db.prepare(`SELECT
    coalesce(sum(CASE WHEN type='table' AND name IN ('sync_accounts','erase_jobs') THEN 1 ELSE 0 END),0) AS tables,
    coalesce(sum(CASE WHEN type='trigger' AND name IN ('erase_finish','v2_issue_guard','v2_shorten','debit_pass','credit_pass','delete_account') THEN 1 ELSE 0 END),0) AS triggers
    FROM sqlite_master`).first<{ tables: number; triggers: number }>();
  const tables = result?.tables ?? 0;
  const triggers = result?.triggers ?? 0;
  if (tables === 0 && triggers === 0) return false;
  if (tables !== BILLING_TABLES.length || triggers !== BILLING_TRIGGERS.length) {
    throw new Error("Incomplete billing schema");
  }
  return true;
}

export type RecordCasAuth =
  | {
    mode: "v1";
    key: VaultKey;
    billingSchema: boolean;
    expectedIncarnation?: string;
    owner?: { slot: string; initialize: boolean; leaseEk?: string };
  }
  | { mode: "v2"; incarnation: string };

function buildRecordCasAccess(vaultId: string, auth: RecordCasAuth): { sql: string; values: Value[] } {
  if (auth.mode === "v2") {
    return { sql: "v.id=? AND v.incarnation=?", values: [vaultId, auth.incarnation] };
  }
  const legacy = auth.billingSchema
    ? `NOT EXISTS (SELECT 1 FROM sync_accounts a WHERE a.vault_id=v.id)
    AND NOT EXISTS (SELECT 1 FROM erase_jobs j WHERE j.vault_id=v.id AND j.state<>'done')`
    : "1";
  let sql = `v.id = ? AND v.auth_hash = ? AND v.wiping = 0 AND ${legacy} AND NOT EXISTS (SELECT 1 FROM vault_locks WHERE vault_id = v.id AND kind = 'wipe')`;
  const values: Value[] = [auth.key.id, auth.key.authHash];
  if (auth.expectedIncarnation !== undefined) {
    sql += " AND v.incarnation = ?";
    values.push(auth.expectedIncarnation);
  }
  if (auth.owner) {
    sql += auth.owner.initialize
      ? ` AND v.owner_slot = ? AND ${ownerIsLive} AND (v.cinema_ek IS NULL OR v.cinema_ek = ?)`
      : ` AND (v.cinema_ek IS NULL OR (v.owner_slot = ? AND ${ownerIsLive}))`;
    values.push(auth.owner.slot);
    if (auth.owner.initialize) values.push(auth.owner.leaseEk ?? "");
  }
  return { sql, values };
}

// Both protocols share the same revision, sequence, tombstone and conflict
// semantics. Authorization is built from a typed mode inside the same D1 batch.
export function recordCas(db: D1Database, vaultId: string, items: RecordInput[], now: number, auth: RecordCasAuth) {
  const { sql: writeAccess, values: writeKey } = buildRecordCasAccess(vaultId, auth);
  const stmt = (sql: string, ...values: Value[]) => db.prepare(sql).bind(...values);
  const statements: D1PreparedStatement[] = [];
  for (const item of items) {
    // The INSERT path is legal only at rev 0. For existing rows, the
    // upsert's compare and trigger-based sequence allocation are atomic.
    statements.push(stmt(`INSERT INTO records (vault_id, coll, ek, rev, seq, deleted, hlc, device, ct, updated_at)
      SELECT v.id, ?, ?, 1, v.next_seq + 1, ?, ?, ?, ?, ? FROM vaults v WHERE ${writeAccess}
        AND (? = 0 OR EXISTS (SELECT 1 FROM records WHERE vault_id = v.id AND coll = ? AND ek = ?))
      ON CONFLICT(vault_id, coll, ek) DO UPDATE SET rev = records.rev + 1, seq = excluded.seq,
        deleted = excluded.deleted, hlc = excluded.hlc, device = excluded.device,
        ct = excluded.ct, updated_at = excluded.updated_at
      WHERE records.rev = ? RETURNING rev, seq`, item.coll, item.ek, Number(item.deleted),
    item.hlc, item.device, item.ct, now, ...writeKey, item.expectedRev, item.coll, item.ek, item.expectedRev));
    // SQLite changes() counts the preceding top-level statement, not the
    // trigger. Read conflict ciphertext inside the very same transaction.
    statements.push(stmt(`SELECT ${recordFields} FROM records
      WHERE vault_id = ? AND coll = ? AND ek = ? AND changes() = 0
        AND EXISTS (SELECT 1 FROM vaults v WHERE ${writeAccess})`, vaultId, item.coll, item.ek, ...writeKey));
  }
  return statements;
}

export function casOutcomes(items: RecordInput[], results: D1Result<unknown>[]) {
  if (results.length < items.length * 2) throw new Error("Incomplete D1 CAS batch result");
  return items.map((_, i): CasResult => {
    const write = results[i * 2]?.results[0] as { rev: number; seq: number } | undefined;
    if (write) return { ok: true, rev: write.rev, seq: write.seq };
    const current = results[i * 2 + 1]?.results[0] as RecordRow | undefined;
    return { ok: false, conflict: current ? envelope(current) : null };
  });
}

export function createD1Store(db: D1Database, billingSchema = true): SyncStore {
  // Deletion detaches the account before it can release the old R2 prefix.
  // Apply the same predicate to v1 access, both legacy GC gates and old locks.
  const legacy = billingSchema ? `NOT EXISTS (SELECT 1 FROM sync_accounts a WHERE a.vault_id=v.id)
    AND NOT EXISTS (SELECT 1 FROM erase_jobs j WHERE j.vault_id=v.id AND j.state<>'done')` : "1";
  const notWiping = `v.wiping = 0 AND ${legacy} AND NOT EXISTS (SELECT 1 FROM vault_locks WHERE vault_id = v.id AND kind = 'wipe')`;
  const access = `v.id = ? AND v.auth_hash = ? AND ${notWiping}`;
  const locked = `EXISTS (SELECT 1 FROM vault_locks l JOIN vaults v ON v.id=l.vault_id
    WHERE l.vault_id = ? AND l.owner = ? AND ${legacy})`;
  const stmt = (sql: string, ...values: Value[]) => db.prepare(sql).bind(...values);
  const transaction = (statements: D1PreparedStatement[]) => batch(db, statements);
  const all = async <T>(statement: D1PreparedStatement) => {
    const result = await statement.all<T>();
    if (!result.success) throw new Error("D1 statement failed");
    return result;
  };
  const touch = (key: VaultKey, now: number) => stmt(
    `UPDATE vaults AS v SET last_seen_at = MAX(last_seen_at, ?) WHERE ${access}
     RETURNING ${vaultFields}, 0 AS wiping`, now, key.id, key.authHash,
  );
  const getVault = (id: string) => stmt(
    `SELECT ${vaultFields}, NOT (${notWiping}) AS wiping, NOT (${legacy}) AS managed FROM vaults v WHERE id = ?`, id,
  );

  // Keep all live slots in the capped roster. Polls also reserve a place within
  // the caller's group so an older eviction still reports "evicted", not "unknown".
  const deviceRows = (key: VaultKey, callerSlot: string | null = null) => stmt(`SELECT ${deviceFields} FROM device_slots
    WHERE vault_id = ? AND EXISTS (SELECT 1 FROM vaults v WHERE ${access})
    ORDER BY CASE WHEN evicted_at IS NULL THEN 0 ELSE 1 END ASC, (slot = ?) DESC, last_seen_at DESC, slot ASC LIMIT 70`,
  key.id, key.id, key.authHash, callerSlot);

  return {
    async maintainManaged(bucket, now, clock) {
      if (billingSchema) await maintainManaged(db, bucket, now, clock);
    },
    getVault: (id) => getVault(id).first<Vault>(),
    async createVault(key, now) {
      // Cap check and INSERT are one write statement, not a count read followed
      // by an insert. Always return the winner's verifier for reauthentication.
      const result = await transaction([
        stmt(`INSERT INTO vaults (id, auth_hash, incarnation, created_at, last_seen_at)
              SELECT ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM vaults) < ?
              ON CONFLICT(id) DO NOTHING`, key.id, key.authHash, crypto.randomUUID(), now, now, MAX_VAULTS),
        getVault(key.id),
      ]);
      return (result[1]?.results[0] as Vault | undefined) ?? null;
    },
    touch: (key, now) => touch(key, now).first<Vault>(),
    async readChanges(key, since, limit, now, deviceSlot) {
      // One snapshot for the page and high-water mark: reading next_seq after a
      // separate page query could make an empty page skip a concurrent write.
      // Split the D1 SELECTs so no statement exceeds its result-size limit
      // even when all 201 ciphertexts are max-sized. They are one D1 transaction.
      const statements = [touch(key, now)];
      if (deviceSlot !== undefined) {
        // Polls refresh only claimed, live slots, without touching the feed.
        statements.push(stmt(`UPDATE device_slots SET last_seen_at = ?
          WHERE vault_id = ? AND slot = ? AND evicted_at IS NULL AND last_seen_at <= ?
            AND EXISTS (SELECT 1 FROM vaults v WHERE ${access})`,
        now, key.id, deviceSlot, now - PRESENCE_COALESCE_MS, key.id, key.authHash), deviceRows(key, deviceSlot));
      }
      for (let offset = 0; offset <= limit; offset += 70) {
        statements.push(stmt(`SELECT ${recordFields} FROM records
          WHERE vault_id = ? AND seq > ? AND EXISTS (SELECT 1 FROM vaults v WHERE ${access})
          ORDER BY seq ASC LIMIT ? OFFSET ?`, key.id, since, key.id, key.authHash,
        Math.min(70, limit + 1 - offset), offset));
      }
      const [head, ...parts] = await transaction(statements);
      const vault = head?.results[0] as Vault | undefined;
      if (!vault) return null;
      const devices = deviceSlot === undefined ? undefined : parts[1]!.results as DeviceSlotRow[];
      const rows = (devices ? parts.slice(2) : parts).flatMap(part => part.results as RecordRow[]);
      return devices ? { vault, rows, devices } : { vault, rows };
    },
    async claimDevice(key, slot, now, expectedIncarnation) {
      const writeAccess = expectedIncarnation === undefined ? access : `${access} AND v.incarnation = ?`;
      const writeKey = expectedIncarnation === undefined ? [key.id, key.authHash] : [key.id, key.authHash, expectedIncarnation];
      let results;
      try {
        results = await transaction([
          stmt(`INSERT INTO device_slots (vault_id, slot, created_at, last_seen_at)
            SELECT v.id, ?, ?, ? FROM vaults v WHERE ${writeAccess}
            ON CONFLICT(vault_id, slot) DO UPDATE SET last_seen_at = MAX(device_slots.last_seen_at, excluded.last_seen_at)
            WHERE device_slots.evicted_at IS NULL RETURNING ${deviceFields}`, slot, now, now, ...writeKey),
          // The first successful claimant owns the vault. An old owner may be
          // evicted or already pruned; a live owner is never replaced.
          stmt(`UPDATE vaults AS v SET owner_slot = ? WHERE ${writeAccess} AND v.cinema_ek IS NULL AND NOT ${ownerIsLive}
            AND EXISTS (SELECT 1 FROM device_slots WHERE vault_id = v.id AND slot = ? AND evicted_at IS NULL)`,
          slot, ...writeKey, slot),
          stmt(`SELECT incarnation, (SELECT COUNT(*) FROM device_slots WHERE vault_id = v.id AND evicted_at IS NULL) AS liveCount
            FROM vaults v WHERE ${access}`, key.id, key.authHash),
          deviceRows(key),
        ]);
      } catch (error) {
        if (error instanceof Error && error.message.includes("mediary_device_limit")) throw deviceLimitReached();
        throw error;
      }
      const [claimed, , head, roster] = results;
      const vault = head?.results[0] as { incarnation: string; liveCount: number } | undefined;
      if (!vault || (expectedIncarnation !== undefined && expectedIncarnation !== vault.incarnation)) return null;
      const device = claimed?.results[0] as DeviceSlotRow | undefined;
      // With access and incarnation confirmed, only a tombstone suppresses RETURNING.
      if (!device) throw deviceEvicted();
      return { ...vault, device, devices: roster!.results as DeviceSlotRow[] };
    },
    async handoff(key, { record, previousSlot, nextSlot, caller, now, expectedIncarnation }) {
      // D1 executes the guarded record update and owner change as one
      // transaction. changes() counts the UPDATE, excluding its seq trigger.
      const recent = now - 3 * MINUTE;
      const [write] = await transaction([
        stmt(`UPDATE records SET rev = rev + 1, seq = (SELECT next_seq + 1 FROM vaults WHERE id = ?),
            hlc = ?, device = ?, ct = ?, updated_at = ?
          WHERE vault_id = ? AND coll = 'lease' AND ek = ? AND deleted = 0 AND rev = ?
            AND EXISTS (SELECT 1 FROM vaults v WHERE ${access} AND v.incarnation = ? AND v.owner_slot = ? AND v.cinema_ek = records.ek
              AND EXISTS (SELECT 1 FROM device_slots d WHERE d.vault_id = v.id
                AND d.slot = ? AND d.evicted_at IS NULL AND d.last_seen_at >= ?)
              AND ((? = v.owner_slot AND ${ownerIsLive})
                OR (? = ? AND NOT EXISTS (SELECT 1 FROM device_slots d WHERE d.vault_id = v.id
                  AND d.slot = v.owner_slot AND d.evicted_at IS NULL AND d.last_seen_at >= ?))))
          RETURNING rev, seq`,
        key.id, record.hlc, record.device, record.ct, now, key.id, record.ek, record.expectedRev,
        key.id, key.authHash, expectedIncarnation, previousSlot, nextSlot, recent, caller, caller, nextSlot, recent),
        stmt("UPDATE vaults SET owner_slot = ? WHERE id = ? AND changes() = 1", nextSlot, key.id),
        stmt("DELETE FROM cinema_links WHERE vault_id = ? AND changes() = 1", key.id),
      ]);
      return (write?.results[0] as { rev: number; seq: number } | undefined) ?? null;
    },
    async evictDevice(key, slot, now, callerSlot, expectedIncarnation) {
      // Fence the mutation against concurrent owner unlink and vault recreation.
      const result = await all(stmt(`INSERT INTO device_slots (vault_id, slot, created_at, last_seen_at, evicted_at)
        SELECT v.id, ?, ?, ?, ? FROM vaults v WHERE ${access} AND v.incarnation = ?
          AND (? = ? OR (v.owner_slot = ? AND ${ownerIsLive}))
        ON CONFLICT(vault_id, slot) DO UPDATE SET evicted_at = COALESCE(device_slots.evicted_at, excluded.evicted_at)`,
      slot, now, now, now, key.id, key.authHash, expectedIncarnation, callerSlot, slot, callerSlot));
      return result.meta.changes > 0;
    },
    async listDevices(key, now) {
      const [vault, devices] = await transaction([touch(key, now), deviceRows(key)]);
      return vault?.results.length ? devices!.results as DeviceSlotRow[] : null;
    },
    async isDeviceEvicted(vaultId, slot) {
      return (await stmt(`SELECT 1 FROM device_slots WHERE vault_id = ? AND slot = ? AND evicted_at IS NOT NULL`,
        vaultId, slot).first()) !== null;
    },
    async isDeviceLive(vaultId, slot) {
      return (await stmt(`SELECT 1 FROM device_slots WHERE vault_id = ? AND slot = ? AND evicted_at IS NULL`,
        vaultId, slot).first()) !== null;
    },
    async chargeWrite(key, now) {
      const minute = Math.floor(now / MINUTE);
      const [vault, rate] = await transaction([
        touch(key, now),
        stmt(`INSERT INTO rate_limits (vault_id, window_minute, write_count)
              SELECT v.id, ?, 1 FROM vaults v WHERE ${access}
              ON CONFLICT(vault_id, window_minute) DO UPDATE SET write_count = write_count + 1
                WHERE write_count < ? RETURNING write_count`, minute, key.id, key.authHash, WRITE_LIMIT),
      ]);
      return !vault?.results.length ? "unavailable" : rate?.results.length ? "ok" : "limited";
    },
    async writeRecords(key, items, now, expectedIncarnation, owner) {
      const casAuth: RecordCasAuth = {
        mode: "v1",
        key,
        billingSchema,
        ...(expectedIncarnation !== undefined ? { expectedIncarnation } : {}),
        ...(owner ? { owner: { ...owner, ...(owner.initialize ? { leaseEk: items[0]!.ek } : {}) } } : {}),
      };
      const { sql: writeAccess, values: writeKey } = buildRecordCasAccess(key.id, casAuth);
      const statements = [stmt(`SELECT incarnation FROM vaults v WHERE ${writeAccess}`, ...writeKey)];
      statements.push(...recordCas(db, key.id, items, now, casAuth));
      if (owner?.initialize) {
        statements.push(stmt(`UPDATE vaults AS v SET cinema_ek = ? WHERE ${writeAccess}
          AND EXISTS (SELECT 1 FROM records r WHERE r.vault_id = v.id AND r.coll = 'lease' AND r.ek = ? AND r.deleted = 0)`,
        items[0]!.ek, ...writeKey, items[0]!.ek));
      }
      let results;
      try {
        results = await transaction(statements);
      } catch (error) {
        if (error instanceof Error && error.message.includes("mediary_mailbox_full")) throw mailboxFull();
        throw error;
      }
      const vault = results[0]?.results[0] as Pick<Vault, "incarnation"> | undefined;
      if (!vault && owner) throw notVaultOwner();
      if (!vault) return null;
      return { incarnation: vault.incarnation, results: casOutcomes(items, results.slice(1)) };
    },
    getBlob: (vaultId, blobId) => stmt(`SELECT size_bytes FROM blobs WHERE vault_id = ? AND blob_id = ?`,
      vaultId, blobId).first<BlobRow>(),
    async insertBlob(lock, blobId, size, now) {
      const result = await all(stmt(`INSERT INTO blobs (vault_id, blob_id, size_bytes, created_at)
        SELECT id, ?, ?, ? FROM vaults WHERE id = ? AND wiping = 0 AND blob_bytes + ? <= ? AND ${locked}
        ON CONFLICT(vault_id, blob_id) DO NOTHING RETURNING size_bytes`, blobId, size, now,
      lock.vaultId, size, MAX_VAULT_BLOB_BYTES, lock.vaultId, lock.owner));
      return result.results.length === 1;
    },
    async removeBlob(lock, blobId) {
      const result = await all(stmt(`DELETE FROM blobs WHERE vault_id = ? AND blob_id = ? AND ${locked} RETURNING blob_id`,
        lock.vaultId, blobId, lock.vaultId, lock.owner));
      return result.results.length === 1;
    },
    async lock(key, owner, kind, now, staleBefore) {
      const staleLockCutoff = now - STALE_LOCK_MS;
      const result = await all(stmt(`INSERT INTO vault_locks (vault_id, owner, kind, acquired_at)
        SELECT v.id, ?, ?, ? FROM vaults v WHERE v.id = ? AND v.auth_hash = ?
          AND ${legacy} AND (? = 'wipe' OR v.wiping = 0)
          AND (? IS NULL OR v.wiping = 1 OR v.last_seen_at < ? OR EXISTS (
            SELECT 1 FROM vault_locks l WHERE l.vault_id = v.id AND l.kind = 'wipe' AND l.acquired_at <= ?
          ))
        ON CONFLICT(vault_id) DO UPDATE SET owner = excluded.owner, kind = excluded.kind, acquired_at = excluded.acquired_at
          WHERE vault_locks.acquired_at <= ? AND (vault_locks.kind = 'blob' OR excluded.kind = 'wipe')
        RETURNING owner`, owner, kind, now, key.id, key.authHash, kind,
      staleBefore ?? null, staleBefore ?? null, staleLockCutoff, staleLockCutoff));
      return result.results.length ? { vaultId: key.id, owner } : null;
    },
    async unlock(lock) {
      await all(stmt("DELETE FROM vault_locks WHERE vault_id = ? AND owner = ?", lock.vaultId, lock.owner));
    },
    async markWiping(lock) {
      const result = await all(stmt(`UPDATE vaults AS v SET wiping = 1, owner_slot = NULL WHERE id = ? AND ${legacy} AND EXISTS (
        SELECT 1 FROM vault_locks WHERE vault_id = ? AND owner = ? AND kind = 'wipe'
      ) RETURNING id`, lock.vaultId, lock.vaultId, lock.owner));
      if (!result.results.length) throw busy();
    },
    async removeVault(lock) {
      await transaction([
        ...["blobs", "records", "rate_limits", "device_slots", "cinema_links"].map(table => stmt(`DELETE FROM ${table} WHERE vault_id = ? AND ${locked}`,
          lock.vaultId, lock.vaultId, lock.owner)),
        stmt(`DELETE FROM vaults WHERE id = ? AND ${locked}`, lock.vaultId, lock.vaultId, lock.owner),
        stmt("DELETE FROM vault_locks WHERE vault_id = ? AND owner = ?", lock.vaultId, lock.owner),
      ]);
    },
    async staleVaults(cutoff, staleLockCutoff, afterId, limit) {
      const result = await all<{ id: string; auth_hash: string }>(stmt(
        `SELECT v.id, v.auth_hash FROM vaults v
         WHERE ${legacy} AND (v.wiping = 1 OR v.last_seen_at < ? OR EXISTS (
           SELECT 1 FROM vault_locks l WHERE l.vault_id = v.id AND l.kind = 'wipe' AND l.acquired_at <= ?
         )) AND v.id > ? ORDER BY v.id LIMIT ?`,
        cutoff, staleLockCutoff, afterId, limit,
      ));
      return result.results;
    },
    async prune(tombstonesBefore, windowMinute, evictedSlotsBefore = windowMinute * MINUTE - EVICTED_SLOT_RETENTION_MS) {
      const results = await transaction([
        stmt(`DELETE FROM records WHERE rowid IN (SELECT r.rowid FROM records r JOIN vaults v ON v.id = r.vault_id
          WHERE r.deleted = 1 AND r.updated_at < ? AND r.seq < v.next_seq - 100000 LIMIT 1000)`, tombstonesBefore),
        stmt(`DELETE FROM rate_limits WHERE rowid IN (SELECT rowid FROM rate_limits
          WHERE window_minute < ? LIMIT 10000)`, windowMinute),
        stmt(`DELETE FROM device_slots WHERE rowid IN (SELECT rowid FROM device_slots
          WHERE evicted_at < ? LIMIT 1000)`, evictedSlotsBefore),
        stmt(`DELETE FROM device_slots WHERE rowid IN (SELECT rowid FROM (
          SELECT rowid, ROW_NUMBER() OVER (PARTITION BY vault_id ORDER BY evicted_at DESC, slot DESC) AS newest_rank
          FROM device_slots WHERE evicted_at IS NOT NULL
        ) WHERE newest_rank > ? LIMIT 1000)`, MAX_EVICTED_SLOTS_PER_VAULT),
        stmt("DELETE FROM cinema_links WHERE rowid IN (SELECT rowid FROM cinema_links WHERE expires_at <= ? LIMIT 1000)", windowMinute * MINUTE),
      ]);
      return results.some((result, index) => result.meta.changes >= (index === 1 ? 10000 : 1000));
    },
  };
}
