-- Phase 5 OCR hardening migration (applied once after 0001..0006).
-- 1. Allow pure session_until shortening on v2_issue_guard and clear orphaned/zeroed
--    sessions inside v2_shorten so refunds after host logout never roll back.
DROP TRIGGER IF EXISTS v2_shorten;
DROP TRIGGER IF EXISTS v2_issue_guard;

CREATE TRIGGER v2_shorten AFTER UPDATE OF expires_at ON sync_accounts
WHEN NEW.expires_at<OLD.expires_at
BEGIN
  UPDATE device_slots SET session_hash=NULL,session_until=NULL,session_role=NULL
    WHERE vault_id=NEW.vault_id AND session_hash IS NOT NULL
      AND (NEW.expires_at<=0 OR EXISTS (
        SELECT 1 FROM vaults v WHERE v.id=NEW.vault_id AND v.owner_slot IS NULL
      ));
  UPDATE device_slots SET session_until=min(session_until,NEW.expires_at)
    WHERE vault_id=NEW.vault_id AND session_hash IS NOT NULL AND session_until IS NOT NULL
      AND NEW.expires_at>0;
  DELETE FROM quick_logins WHERE vault_id=NEW.vault_id;
END;

CREATE TRIGGER v2_issue_guard BEFORE UPDATE OF session_hash,session_role,session_until,standby ON device_slots
WHEN NEW.session_hash IS NOT NULL AND NOT (
  NEW.session_hash IS OLD.session_hash
  AND NEW.session_role IS OLD.session_role
  AND NEW.standby IS OLD.standby
  AND OLD.session_until IS NOT NULL
  AND NEW.session_until IS NOT NULL
  AND NEW.session_until<=OLD.session_until
  AND NEW.session_until>0
) AND NOT EXISTS (
  SELECT 1 FROM v2_members m WHERE m.vault_id=NEW.vault_id AND m.slot=NEW.slot AND m.owner_slot IS NOT NULL
  AND NEW.session_until<=m.expires_at AND NEW.session_until>0
  AND (m.ready_at IS NOT NULL OR m.owner_slot=NEW.slot)
  AND (NEW.kind<>'nas' OR m.owner_slot=NEW.slot)
  AND NEW.session_role=CASE WHEN NEW.slot=m.owner_slot THEN 'host' WHEN NEW.standby=1 THEN 'standby' ELSE 'viewer' END)
BEGIN SELECT RAISE(ABORT,'invalid_device_session'); END;

-- 2. Partial index for review holds queried by orders.ts.
CREATE INDEX IF NOT EXISTS pass_events_review ON pass_events(env,ref) WHERE outcome='review';

-- 3. Persistent retry backoff columns for erase_jobs so 20 failing jobs never starve later erases.
ALTER TABLE erase_jobs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0);
ALTER TABLE erase_jobs ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0 CHECK(next_attempt_at>=0);
CREATE INDEX IF NOT EXISTS erase_retry ON erase_jobs(state,next_attempt_at,requested_at,id)
  WHERE state IN ('queued','sweeping');

-- 4. Explicit desktop merge authorization flag (set only when joining with library='merge').
ALTER TABLE device_slots ADD COLUMN merge_allowed INTEGER NOT NULL DEFAULT 0 CHECK(merge_allowed IN (0,1));

-- 5. Generation-scoped R2 storage key so a slow DELETE after lock expiry cannot remove a replacement upload.
ALTER TABLE blobs ADD COLUMN storage_key TEXT;
