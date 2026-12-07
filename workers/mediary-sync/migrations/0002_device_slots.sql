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
