CREATE TABLE IF NOT EXISTS vaults (
  id TEXT PRIMARY KEY,
  auth_hash TEXT NOT NULL,
  incarnation TEXT NOT NULL DEFAULT '',
  wiping INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  next_seq INTEGER NOT NULL DEFAULT 0,
  record_count INTEGER NOT NULL DEFAULT 0,
  record_bytes INTEGER NOT NULL DEFAULT 0,
  blob_bytes INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_vaults_last_seen ON vaults (last_seen_at, id);

CREATE TABLE IF NOT EXISTS records (
  vault_id TEXT NOT NULL,
  coll TEXT NOT NULL,
  ek TEXT NOT NULL,
  rev INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  hlc TEXT NOT NULL,
  device TEXT NOT NULL,
  ct TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (vault_id, coll, ek)
);
CREATE INDEX IF NOT EXISTS idx_records_vault_seq ON records (vault_id, seq ASC);
CREATE INDEX IF NOT EXISTS idx_records_gc ON records (deleted, updated_at);

CREATE TABLE IF NOT EXISTS blobs (
  vault_id TEXT NOT NULL,
  blob_id TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (vault_id, blob_id)
);

CREATE TABLE IF NOT EXISTS rate_limits (
  vault_id TEXT NOT NULL,
  window_minute INTEGER NOT NULL,
  write_count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (vault_id, window_minute)
);
CREATE INDEX IF NOT EXISTS idx_rate_limits_gc ON rate_limits (window_minute);

-- Cross-isolate exclusion for mutations spanning D1 and R2; dead isolates (>=15m)
-- self-heal forward (blob -> blob/wipe; interrupted wipe -> wipe only).
CREATE TABLE IF NOT EXISTS vault_locks (
  vault_id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('blob', 'wipe')),
  acquired_at INTEGER NOT NULL
);

-- Abort the D1 batch on quota exhaustion, rather than hiding writes/results
-- for some of its items behind an HTTP 507. Shrinking updates remain allowed.
CREATE TRIGGER IF NOT EXISTS records_limit BEFORE INSERT ON records
WHEN (
  ((SELECT record_count FROM vaults WHERE id = NEW.vault_id) >= 50000
    AND NOT EXISTS (SELECT 1 FROM records WHERE vault_id = NEW.vault_id
                    AND coll = NEW.coll AND ek = NEW.ek))
  OR (SELECT record_bytes FROM vaults WHERE id = NEW.vault_id)
    - COALESCE((SELECT LENGTH(ct) FROM records WHERE vault_id = NEW.vault_id
                AND coll = NEW.coll AND ek = NEW.ek), 0)
    + LENGTH(NEW.ct) > 67108864
)
BEGIN
  SELECT RAISE(ABORT, 'mediary_mailbox_full');
END;
CREATE TRIGGER IF NOT EXISTS records_update_limit BEFORE UPDATE OF ct ON records
WHEN LENGTH(NEW.ct) > LENGTH(OLD.ct)
  AND (SELECT record_bytes FROM vaults WHERE id = NEW.vault_id) - LENGTH(OLD.ct) + LENGTH(NEW.ct) > 67108864
BEGIN
  SELECT RAISE(ABORT, 'mediary_mailbox_full');
END;
CREATE TRIGGER IF NOT EXISTS records_inserted AFTER INSERT ON records BEGIN
  UPDATE vaults SET next_seq = NEW.seq, record_count = record_count + 1, record_bytes = record_bytes + LENGTH(NEW.ct) WHERE id = NEW.vault_id;
END;
CREATE TRIGGER IF NOT EXISTS records_changed AFTER UPDATE OF seq, ct ON records BEGIN
  UPDATE vaults SET next_seq = NEW.seq, record_bytes = MAX(0, record_bytes - LENGTH(OLD.ct) + LENGTH(NEW.ct)) WHERE id = NEW.vault_id;
END;
CREATE TRIGGER IF NOT EXISTS records_removed AFTER DELETE ON records BEGIN
  UPDATE vaults SET record_count = MAX(0, record_count - 1), record_bytes = MAX(0, record_bytes - LENGTH(OLD.ct)) WHERE id = OLD.vault_id;
END;

CREATE TRIGGER IF NOT EXISTS blobs_inserted AFTER INSERT ON blobs BEGIN
  UPDATE vaults SET blob_bytes = blob_bytes + NEW.size_bytes WHERE id = NEW.vault_id;
END;
CREATE TRIGGER IF NOT EXISTS blobs_removed AFTER DELETE ON blobs BEGIN
  UPDATE vaults SET blob_bytes = MAX(0, blob_bytes - OLD.size_bytes) WHERE id = OLD.vault_id;
END;
CREATE TABLE IF NOT EXISTS device_slots (
  vault_id TEXT NOT NULL,
  slot TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  evicted_at INTEGER,
  PRIMARY KEY (vault_id, slot)
);
CREATE INDEX IF NOT EXISTS idx_device_slots_gc ON device_slots (evicted_at) WHERE evicted_at IS NOT NULL;

-- SQLite UPSERT fires BEFORE INSERT first; exempt existing (vault_id, slot) just like records_limit!
CREATE TRIGGER IF NOT EXISTS device_slots_limit BEFORE INSERT ON device_slots
WHEN NEW.evicted_at IS NULL
  AND (SELECT COUNT(*) FROM device_slots WHERE vault_id = NEW.vault_id AND evicted_at IS NULL) >= 5
  AND NOT EXISTS (SELECT 1 FROM device_slots WHERE vault_id = NEW.vault_id AND slot = NEW.slot)
BEGIN
  SELECT RAISE(ABORT, 'mediary_device_limit');
END;

CREATE TRIGGER IF NOT EXISTS device_slots_no_revive BEFORE UPDATE OF evicted_at ON device_slots
WHEN OLD.evicted_at IS NOT NULL AND (NEW.evicted_at IS NULL OR NEW.evicted_at <> OLD.evicted_at)
BEGIN
  SELECT RAISE(ABORT, 'mediary_device_evicted');
END;
ALTER TABLE vaults ADD COLUMN owner_slot TEXT;

UPDATE vaults SET owner_slot = (
  SELECT d.slot FROM device_slots d WHERE d.vault_id = vaults.id AND d.evicted_at IS NULL
  ORDER BY d.created_at ASC, d.slot ASC LIMIT 1
) WHERE owner_slot IS NULL;
-- The opaque key of the first explicit cinema assignment. Legacy groups
-- keep their original slot-claim behavior until their host upgrades.
ALTER TABLE vaults ADD COLUMN cinema_ek TEXT;
-- At most one short-lived, encrypted device invitation per cinema.
CREATE TABLE IF NOT EXISTS cinema_links (
  vault_id TEXT PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  sealed TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cinema_links_expiry ON cinema_links (expires_at);
