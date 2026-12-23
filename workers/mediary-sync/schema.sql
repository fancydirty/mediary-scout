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
-- Phase 5 v3, complete draft (do not stack on the v2 draft). Scratchpad only. Apply once after mediary-sync 0001..0005. UTC milliseconds.
-- Worker supplies the current time and cryptographic material. No payment or email secrets here.
-- No BEGIN/COMMIT: use one D1 batch per conditional state change.
CREATE TABLE sync_accounts (
  id TEXT PRIMARY KEY NOT NULL,
  email_tag TEXT NOT NULL UNIQUE, email_box BLOB NOT NULL,
  vault_id TEXT UNIQUE REFERENCES vaults(id),
  kek_version INTEGER, master_box BLOB,
  expires_at INTEGER NOT NULL DEFAULT 0 CHECK(expires_at >= 0),
  revision INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
  deleted_at INTEGER, delete_receipt TEXT UNIQUE,
  CHECK ((deleted_at IS NULL) = (delete_receipt IS NULL)),
  CHECK ((vault_id IS NULL AND kek_version IS NULL AND master_box IS NULL)
      OR (vault_id IS NOT NULL AND kek_version IS NOT NULL AND kek_version > 0 AND master_box IS NOT NULL))
);
-- 180 * 86400000 ms from actual loss of service, never from vaults.last_seen_at.
CREATE INDEX sync_retention ON sync_accounts(expires_at,id)
 WHERE vault_id IS NOT NULL AND expires_at>0 AND deleted_at IS NULL;
CREATE VIEW retention_candidates AS
 SELECT id,vault_id,revision,expires_at,expires_at+15552000000 AS purge_at
 FROM sync_accounts WHERE vault_id IS NOT NULL AND expires_at>0 AND deleted_at IS NULL;
-- A phone can verify an address before an account exists. Do not provision on OTP.
CREATE TABLE otp_challenges (
  id TEXT PRIMARY KEY NOT NULL, email_tag TEXT NOT NULL, code_mac TEXT NOT NULL,
  client_tag TEXT NOT NULL, purpose TEXT NOT NULL, sent_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
  spent_at INTEGER, CHECK(expires_at=sent_at+600000)
);
CREATE UNIQUE INDEX otp_latest ON otp_challenges(email_tag,client_tag,purpose) WHERE spent_at IS NULL;
CREATE INDEX otp_purge ON otp_challenges(expires_at);
CREATE TABLE otp_window (
  bucket TEXT NOT NULL, at_ms INTEGER NOT NULL, event_id TEXT NOT NULL,
  PRIMARY KEY(bucket,at_ms,event_id)
);
CREATE INDEX otp_window_purge ON otp_window(at_ms);
-- Control plane only. State/receipt access never grants media access.
CREATE TABLE login_sessions (
  digest TEXT PRIMARY KEY NOT NULL, account_id TEXT NOT NULL REFERENCES sync_accounts(id),
  client_tag TEXT NOT NULL, surface TEXT NOT NULL CHECK(surface IN ('desktop','nas','portal','mobile')),
  verified_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER,
  CHECK(expires_at>verified_at)
);
CREATE INDEX login_devices ON login_sessions(account_id,client_tag);
CREATE INDEX login_purge ON login_sessions(expires_at);
ALTER TABLE vaults ADD COLUMN host_epoch INTEGER NOT NULL DEFAULT 0;
ALTER TABLE vaults ADD COLUMN ready_at INTEGER;
ALTER TABLE device_slots ADD COLUMN kind TEXT CHECK(kind IN ('desktop','nas','mobile'));
ALTER TABLE device_slots ADD COLUMN proof_tag TEXT;
ALTER TABLE device_slots ADD COLUMN owner_verified INTEGER NOT NULL DEFAULT 0 CHECK(owner_verified IN (0,1));
ALTER TABLE device_slots ADD COLUMN standby INTEGER NOT NULL DEFAULT 0 CHECK(standby IN (0,1) AND (standby=0 OR kind='desktop'));
ALTER TABLE device_slots ADD COLUMN session_hash TEXT;
ALTER TABLE device_slots ADD COLUMN session_until INTEGER;
ALTER TABLE device_slots ADD COLUMN session_role TEXT CHECK(session_role IN ('host','viewer','standby'));
CREATE UNIQUE INDEX uniq_device_token ON device_slots(session_hash) WHERE session_hash IS NOT NULL;
CREATE UNIQUE INDEX uniq_install ON device_slots(vault_id,proof_tag) WHERE evicted_at IS NULL;
-- 0002 already rejects the sixth live INSERT and revivals. Slot identity cannot move by UPDATE.
CREATE TRIGGER v2_fixed_slot BEFORE UPDATE OF vault_id,slot,proof_tag,kind ON device_slots
WHEN NEW.vault_id IS NOT OLD.vault_id OR NEW.slot IS NOT OLD.slot OR NEW.proof_tag IS NOT OLD.proof_tag OR NEW.kind IS NOT OLD.kind
BEGIN SELECT RAISE(ABORT,'immutable_install'); END;
CREATE TRIGGER v2_new_member BEFORE INSERT ON device_slots
WHEN EXISTS(SELECT 1 FROM sync_accounts WHERE vault_id=NEW.vault_id)
 AND (NEW.kind IS NULL OR NEW.proof_tag IS NULL OR NEW.session_hash IS NOT NULL)
BEGIN SELECT RAISE(ABORT,'install_first'); END;
CREATE TABLE quick_logins (
  vault_id TEXT PRIMARY KEY NOT NULL REFERENCES vaults(id), digest TEXT NOT NULL UNIQUE,
  host_epoch INTEGER NOT NULL, issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  CHECK(expires_at=issued_at+120000)
);
-- The existing owner_slot is the only host pointer. No trigger elects a new host.
CREATE TRIGGER v2_host_guard BEFORE UPDATE OF owner_slot,host_epoch ON vaults
WHEN EXISTS(SELECT 1 FROM sync_accounts WHERE vault_id=NEW.id)
 AND (NEW.host_epoch<>OLD.host_epoch+1 OR NEW.owner_slot IS OLD.owner_slot OR
   (NEW.owner_slot IS NOT NULL AND NOT EXISTS(
      SELECT 1 FROM device_slots WHERE vault_id=NEW.id AND slot=NEW.owner_slot
        AND evicted_at IS NULL AND kind IN ('nas','desktop') AND owner_verified=1)))
BEGIN SELECT RAISE(ABORT,'bad_host_transition'); END;
CREATE TRIGGER v2_handoff AFTER UPDATE OF owner_slot ON vaults
WHEN EXISTS(SELECT 1 FROM sync_accounts WHERE vault_id=NEW.id)
BEGIN
  UPDATE device_slots SET session_hash=NULL,session_until=NULL,session_role=NULL,standby=0
    WHERE vault_id=NEW.id AND slot IN (OLD.owner_slot,NEW.owner_slot);
  DELETE FROM quick_logins WHERE vault_id=NEW.id;
END;
CREATE TRIGGER v2_remove_guard BEFORE UPDATE OF evicted_at,owner_verified ON device_slots
WHEN (NEW.evicted_at IS NOT NULL OR NEW.owner_verified=0) AND EXISTS(
  SELECT 1 FROM vaults v JOIN sync_accounts a ON a.vault_id=v.id WHERE v.id=NEW.vault_id AND v.owner_slot=NEW.slot)
BEGIN SELECT RAISE(ABORT,'release_host_first'); END;
CREATE TRIGGER v2_no_active_delete BEFORE DELETE ON device_slots
WHEN OLD.evicted_at IS NULL AND EXISTS(SELECT 1 FROM sync_accounts WHERE vault_id=OLD.vault_id)
BEGIN SELECT RAISE(ABORT,'evict_first'); END;
CREATE TRIGGER v2_evict AFTER UPDATE OF evicted_at ON device_slots WHEN NEW.evicted_at IS NOT NULL
BEGIN
  UPDATE device_slots SET session_hash=NULL,session_until=NULL,session_role=NULL
    WHERE vault_id=NEW.vault_id AND slot=NEW.slot;
  UPDATE login_sessions SET revoked_at=NEW.evicted_at WHERE revoked_at IS NULL
    AND client_tag=NEW.proof_tag AND account_id=(SELECT id FROM sync_accounts WHERE vault_id=NEW.vault_id);
END;
-- Token issuance is a separate conditional UPDATE after claiming the slot and assigning any host.
CREATE VIEW v2_members AS
 SELECT a.id account_id,v.id vault_id,v.incarnation,v.host_epoch,v.owner_slot,v.ready_at,a.expires_at,
        d.slot,d.kind,d.proof_tag,d.owner_verified,d.session_hash,d.session_until,d.session_role,
        CASE WHEN d.slot=v.owner_slot THEN 'host' WHEN d.standby=1 THEN 'standby' ELSE 'viewer' END AS actual_role
 FROM sync_accounts a JOIN vaults v ON v.id=a.vault_id JOIN device_slots d ON d.vault_id=v.id
 WHERE a.deleted_at IS NULL AND d.evicted_at IS NULL AND d.proof_tag IS NOT NULL AND v.wiping=0 AND NOT EXISTS
 (SELECT 1 FROM vault_locks l WHERE l.vault_id=v.id AND l.kind='wipe');
-- Must additionally filter digest, account, slot, generation and valid_until > :server_now in each operation.
CREATE VIEW v2_data_sessions AS
 SELECT *,min(expires_at,session_until) AS valid_until FROM v2_members
 WHERE session_role=actual_role AND session_hash IS NOT NULL AND session_until IS NOT NULL
 AND owner_slot IS NOT NULL AND (actual_role='host' OR ready_at IS NOT NULL) AND (kind<>'nas' OR actual_role='host');
CREATE TRIGGER v2_shorten AFTER UPDATE OF expires_at ON sync_accounts
WHEN NEW.expires_at<OLD.expires_at
BEGIN
  UPDATE device_slots SET session_until=min(session_until,NEW.expires_at) WHERE vault_id=NEW.vault_id;
  DELETE FROM quick_logins WHERE vault_id=NEW.vault_id;
END;
-- The immutable quote is embedded in the order. The JSON/raw webhook body is never stored.
CREATE TABLE pass_orders (
  ref TEXT PRIMARY KEY NOT NULL, account_id TEXT REFERENCES sync_accounts(id),
  request_id TEXT, env TEXT NOT NULL CHECK(env IN ('test','prod')),
  store_id TEXT NOT NULL, product_id TEXT NOT NULL,
  price_cents INTEGER NOT NULL, currency TEXT NOT NULL CHECK(currency='CNY'),
  days INTEGER NOT NULL, terms_rev TEXT NOT NULL, privacy_rev TEXT NOT NULL,
  accepted_at INTEGER NOT NULL, checkout_until INTEGER, checkout_box BLOB, query_after INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('creating','pending','unknown','expired','review','paid','refunded')),
  provider_order TEXT, payment_id TEXT, settled_at INTEGER,
  CHECK((days=30 AND price_cents=1000) OR (days=365 AND price_cents IN (6800,9800))),
  CHECK(state NOT IN ('paid','refunded') OR (provider_order IS NOT NULL AND payment_id IS NOT NULL AND settled_at IS NOT NULL)),
  CHECK ((account_id IS NOT NULL AND request_id IS NOT NULL) OR
    (account_id IS NULL AND request_id IS NULL AND checkout_box IS NULL AND checkout_until IS NULL)),
  UNIQUE(account_id,request_id), UNIQUE(env,provider_order), UNIQUE(env,payment_id)
);
CREATE UNIQUE INDEX open_checkout ON pass_orders(account_id) WHERE state IN ('creating','pending','unknown');
CREATE INDEX pass_recheck ON pass_orders(query_after,state);
CREATE TABLE pass_events (
  env TEXT NOT NULL CHECK(env IN ('test','prod')), delivery_id TEXT NOT NULL,
  ref TEXT, kind TEXT NOT NULL, received_at INTEGER NOT NULL, outcome TEXT NOT NULL,
  PRIMARY KEY(env,delivery_id)
);
CREATE TABLE pass_grants (
  ref TEXT PRIMARY KEY NOT NULL REFERENCES pass_orders(ref),
  account_id TEXT NOT NULL REFERENCES sync_accounts(id), credited_at INTEGER NOT NULL, original_start INTEGER NOT NULL,
  starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL, revoked_at INTEGER, unused_ms INTEGER,
  CHECK(ends_at>starts_at AND original_start>=starts_at),
  CHECK((revoked_at IS NULL AND unused_ms IS NULL) OR
        (revoked_at IS NOT NULL AND unused_ms IS NOT NULL AND unused_ms BETWEEN 0 AND ends_at-starts_at))
);
CREATE INDEX active_fifo ON pass_grants(account_id,starts_at) WHERE revoked_at IS NULL;
CREATE TRIGGER fixed_quote BEFORE UPDATE OF ref,env,store_id,product_id,price_cents,
  currency,days,terms_rev,privacy_rev,accepted_at ON pass_orders
BEGIN SELECT RAISE(ABORT,'immutable_order'); END;
CREATE TRIGGER fixed_identity BEFORE UPDATE OF account_id,request_id ON pass_orders
WHEN NOT (NEW.account_id IS NULL AND NEW.request_id IS NULL AND EXISTS(
  SELECT 1 FROM sync_accounts WHERE id=OLD.account_id AND deleted_at IS NOT NULL))
BEGIN SELECT RAISE(ABORT,'immutable_order'); END;
CREATE TRIGGER new_order BEFORE INSERT ON pass_orders WHEN NEW.account_id IS NULL OR NEW.state IN ('paid','refunded')
BEGIN SELECT RAISE(ABORT,'start_unsettled'); END;
CREATE TRIGGER final_order BEFORE UPDATE ON pass_orders
WHEN (OLD.state='refunded' AND (NEW.state<>OLD.state OR NEW.settled_at IS NOT OLD.settled_at))
 OR (OLD.state='paid' AND NEW.state NOT IN ('paid','refunded'))
 OR (OLD.state IN ('paid','refunded') AND (NEW.payment_id IS NOT OLD.payment_id OR NEW.provider_order IS NOT OLD.provider_order))
BEGIN SELECT RAISE(ABORT,'terminal_order'); END;
-- Only a verified settlement may issue the guarded UPDATE. Both receipt and ledger commit together.
CREATE TRIGGER credit_pass AFTER UPDATE OF state ON pass_orders WHEN NEW.account_id IS NOT NULL AND NEW.state='paid' AND OLD.state<>'paid'
BEGIN
  INSERT INTO pass_grants(ref,account_id,credited_at,original_start,starts_at,ends_at)
   SELECT NEW.ref,id,NEW.settled_at,max(expires_at,NEW.settled_at),max(expires_at,NEW.settled_at),
          max(expires_at,NEW.settled_at)+NEW.days*86400000 FROM sync_accounts WHERE id=NEW.account_id;
  UPDATE sync_accounts SET expires_at=(SELECT ends_at FROM pass_grants WHERE ref=NEW.ref),
    revision=revision+1 WHERE id=NEW.account_id;
END;
-- Full refunds only. Move later FIFO segments by exactly the unused part, never by the nominal term.
CREATE TRIGGER debit_pass AFTER UPDATE OF state ON pass_orders WHEN NEW.account_id IS NOT NULL AND OLD.state='paid' AND NEW.state='refunded'
BEGIN
  UPDATE pass_grants SET revoked_at=NEW.settled_at,unused_ms=max(0,ends_at-max(starts_at,NEW.settled_at))
    WHERE ref=NEW.ref AND revoked_at IS NULL;
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'grant_missing') END;
  UPDATE pass_grants SET starts_at=starts_at-(SELECT unused_ms FROM pass_grants WHERE ref=NEW.ref),
                         ends_at=ends_at-(SELECT unused_ms FROM pass_grants WHERE ref=NEW.ref)
   WHERE account_id=NEW.account_id AND revoked_at IS NULL AND starts_at>=(SELECT ends_at FROM pass_grants WHERE ref=NEW.ref);
  UPDATE sync_accounts SET expires_at=expires_at-(SELECT unused_ms FROM pass_grants WHERE ref=NEW.ref),
    revision=revision+1 WHERE id=NEW.account_id;
END;
-- Insert exactly one 1 after a conditional write, e.g. INSERT INTO sync_guard SELECT changes().
-- A miss must fail the whole D1 batch, including an OTP consumption or a QR redemption.
CREATE TABLE sync_guard (n INTEGER NOT NULL CHECK(n=1));
CREATE TRIGGER sync_guard_clear AFTER INSERT ON sync_guard BEGIN DELETE FROM sync_guard; END;
-- An old session can never become usable again just because the pass was renewed.
CREATE TRIGGER v2_issue_guard BEFORE UPDATE OF session_hash,session_role,session_until,standby ON device_slots
WHEN NEW.session_hash IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM v2_members m WHERE m.vault_id=NEW.vault_id AND m.slot=NEW.slot AND m.owner_slot IS NOT NULL
  AND NEW.session_until<=m.expires_at AND NEW.session_until>0
  AND (m.ready_at IS NOT NULL OR m.owner_slot=NEW.slot)
  AND (NEW.kind<>'nas' OR m.owner_slot=NEW.slot)
  AND NEW.session_role=CASE WHEN NEW.slot=m.owner_slot THEN 'host' WHEN NEW.standby=1 THEN 'standby' ELSE 'viewer' END)
BEGIN SELECT RAISE(ABORT,'invalid_device_session'); END;
-- A live account can never be pointed at a second vault by a login or payment.
CREATE TRIGGER v2_account_link BEFORE UPDATE OF vault_id ON sync_accounts
WHEN NEW.vault_id IS NOT OLD.vault_id AND (
  (OLD.vault_id IS NOT NULL AND (NEW.vault_id IS NOT NULL OR NOT EXISTS(
    SELECT 1 FROM vaults WHERE id=OLD.vault_id AND wiping=1 AND owner_slot IS NULL)))
  OR (NEW.vault_id IS NOT NULL AND NOT EXISTS(
    SELECT 1 FROM vaults WHERE id=NEW.vault_id AND wiping=0 AND owner_slot IS NULL
      AND host_epoch=0 AND incarnation<>'' AND NOT EXISTS(SELECT 1 FROM device_slots WHERE vault_id=NEW.vault_id))))
BEGIN SELECT RAISE(ABORT,'invalid_cinema_link'); END;
-- The old host, if any, is retained for the last handoff only. Never use it as a second authority.
ALTER TABLE vaults ADD COLUMN last_host_slot TEXT;
CREATE TRIGGER v2_former_host AFTER UPDATE OF owner_slot ON vaults
WHEN OLD.owner_slot IS NOT NULL AND NEW.owner_slot IS NOT OLD.owner_slot
 AND EXISTS(SELECT 1 FROM sync_accounts WHERE vault_id=NEW.id)
BEGIN
  UPDATE vaults SET last_host_slot=OLD.owner_slot WHERE id=NEW.id;
END;

CREATE TRIGGER v2_account_empty BEFORE INSERT ON sync_accounts WHEN NEW.vault_id IS NOT NULL
BEGIN SELECT RAISE(ABORT,'initialize_account_first'); END;
CREATE TRIGGER v2_qr_ready BEFORE INSERT ON quick_logins WHEN NOT EXISTS(
  SELECT 1 FROM v2_data_sessions m WHERE m.vault_id=NEW.vault_id AND m.actual_role='host'
    AND m.host_epoch=NEW.host_epoch AND m.ready_at IS NOT NULL AND m.valid_until>NEW.issued_at)
BEGIN SELECT RAISE(ABORT,'host_not_ready'); END;

-- Account deletion. Store only opaque digests. Login and deletion use separate challenges.
-- Worker must check a successful purpose-specific OTP match + changes() in the SAME batch
-- as intent creation. A spent challenge alone can also represent five failed attempts.
CREATE TABLE deletion_intents (
  receipt_hash TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL REFERENCES sync_accounts(id) ON DELETE CASCADE,
  session_digest TEXT NOT NULL REFERENCES login_sessions(digest) ON DELETE CASCADE,
  challenge_id TEXT NOT NULL UNIQUE REFERENCES otp_challenges(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL, expected_vault TEXT,
  verified_at INTEGER NOT NULL, expires_at INTEGER NOT NULL CHECK(expires_at=verified_at+300000)
);
CREATE INDEX deletion_intents_account ON deletion_intents(account_id);
CREATE TRIGGER deletion_proof BEFORE INSERT ON deletion_intents
WHEN NOT EXISTS (
  SELECT 1 FROM sync_accounts a JOIN login_sessions s ON s.account_id=a.id
    JOIN otp_challenges o ON o.email_tag=a.email_tag AND o.client_tag=s.client_tag
  WHERE a.id=NEW.account_id AND a.deleted_at IS NULL AND a.revision=NEW.revision
    AND a.vault_id IS NEW.expected_vault AND s.digest=NEW.session_digest
    AND s.revoked_at IS NULL AND s.verified_at<=NEW.verified_at AND s.expires_at>NEW.verified_at
    AND o.id=NEW.challenge_id AND o.purpose='delete_account' AND o.spent_at=NEW.verified_at
    AND o.sent_at<=NEW.verified_at AND o.expires_at>NEW.verified_at
)
BEGIN SELECT RAISE(ABORT,'fresh_delete_proof_required'); END;
CREATE TRIGGER deletion_intent_fixed BEFORE UPDATE ON deletion_intents
BEGIN SELECT RAISE(ABORT,'immutable_intent'); END;
-- A single job per old vault. A new personal deletion request can adopt an in-flight wipe.
-- Job ids are random. Only the deletion receipt digest survives completion for a short status TTL.
CREATE TABLE erase_jobs (
  id TEXT PRIMARY KEY NOT NULL,
  vault_id TEXT UNIQUE, incarnation TEXT, revision INTEGER NOT NULL,
  reason TEXT NOT NULL CHECK(reason IN ('retention','wipe','account')),
  state TEXT NOT NULL CHECK(state IN ('queued','sweeping','done')),
  requested_at INTEGER NOT NULL, deleted_at INTEGER, receipt_hash TEXT UNIQUE,
  lock_owner TEXT, done_at INTEGER,
  CHECK ((reason='account' AND receipt_hash IS NOT NULL AND deleted_at IS NOT NULL)
    OR (reason<>'account' AND receipt_hash IS NULL AND deleted_at IS NULL)),
  CHECK ((state='done' AND vault_id IS NULL AND incarnation IS NULL AND done_at IS NOT NULL)
    OR (state<>'done' AND vault_id IS NOT NULL AND incarnation IS NOT NULL AND done_at IS NULL)),
  CHECK ((state='sweeping')=(lock_owner IS NOT NULL))
);
CREATE INDEX erase_pending ON erase_jobs(state,requested_at);
CREATE TRIGGER erase_admit BEFORE INSERT ON erase_jobs
WHEN NOT EXISTS (
 SELECT 1 FROM sync_accounts a LEFT JOIN vaults v ON v.id=a.vault_id
 WHERE a.vault_id IS NEW.vault_id AND v.incarnation IS NEW.incarnation AND a.revision=NEW.revision
   AND ((NEW.reason='account' AND a.delete_receipt=NEW.receipt_hash AND a.deleted_at=NEW.deleted_at
        AND NEW.requested_at=NEW.deleted_at
        AND ((NEW.vault_id IS NULL AND NEW.state='done') OR (NEW.vault_id IS NOT NULL AND NEW.state='queued')))
     OR (NEW.reason IN ('retention','wipe') AND NEW.state='queued' AND a.deleted_at IS NULL AND v.wiping=0
        AND (NEW.reason='wipe' OR (a.expires_at>0 AND a.expires_at<=NEW.requested_at-15552000000))))
)
BEGIN SELECT RAISE(ABORT,'stale_erase_request'); END;
-- Commit the logical barrier first. Do not steal a live blob writer's lock or perform R2 I/O here.
CREATE TRIGGER erase_freeze AFTER INSERT ON erase_jobs WHEN NEW.state='queued'
BEGIN
 UPDATE vaults SET wiping=1,ready_at=NULL WHERE id=NEW.vault_id AND incarnation=NEW.incarnation;
 UPDATE vaults SET owner_slot=NULL,host_epoch=host_epoch+1
   WHERE id=NEW.vault_id AND owner_slot IS NOT NULL;
 DELETE FROM quick_logins WHERE vault_id=NEW.vault_id;
 DELETE FROM cinema_links WHERE vault_id=NEW.vault_id;
 UPDATE device_slots SET evicted_at=NEW.requested_at,session_hash=NULL,session_role=NULL,session_until=NULL
   WHERE vault_id=NEW.vault_id AND evicted_at IS NULL;
END;
CREATE TRIGGER freeze_new_seats BEFORE INSERT ON device_slots
WHEN EXISTS(SELECT 1 FROM vaults WHERE id=NEW.vault_id AND wiping=1)
BEGIN SELECT RAISE(ABORT,'cinema_wiping'); END;
CREATE TRIGGER frozen_host BEFORE UPDATE OF owner_slot ON vaults
WHEN NEW.wiping=1 AND NEW.owner_slot IS NOT NULL
BEGIN SELECT RAISE(ABORT,'cinema_wiping'); END;
CREATE TRIGGER no_account_tombstone BEFORE INSERT ON sync_accounts WHEN NEW.deleted_at IS NOT NULL
BEGIN SELECT RAISE(ABORT,'initialize_live_account'); END;
CREATE TRIGGER require_delete_intent BEFORE UPDATE OF deleted_at,delete_receipt ON sync_accounts
WHEN OLD.deleted_at IS NOT NULL OR NEW.deleted_at IS NULL OR NOT EXISTS (
 SELECT 1 FROM deletion_intents p JOIN login_sessions s ON s.digest=p.session_digest
 WHERE p.account_id=OLD.id AND p.receipt_hash=NEW.delete_receipt AND p.revision=OLD.revision
   AND p.expected_vault IS OLD.vault_id AND p.verified_at<=NEW.deleted_at AND p.expires_at>NEW.deleted_at
   AND s.account_id=OLD.id AND s.revoked_at IS NULL AND s.expires_at>NEW.deleted_at
)
BEGIN SELECT RAISE(ABORT,'invalid_delete_intent'); END;
CREATE TRIGGER no_direct_account_delete BEFORE DELETE ON sync_accounts
WHEN OLD.deleted_at IS NULL OR NOT EXISTS(
 SELECT 1 FROM erase_jobs j WHERE j.receipt_hash=OLD.delete_receipt AND j.deleted_at=OLD.deleted_at)
BEGIN SELECT RAISE(ABORT,'use_account_deletion'); END;
-- The API supplies the matching account + session + installation proof and checks one row.
-- Any failed write rolls the entire acceptance back, including revocations.
CREATE TRIGGER delete_account AFTER UPDATE OF deleted_at ON sync_accounts WHEN NEW.deleted_at IS NOT NULL
BEGIN
 INSERT INTO erase_jobs(id,vault_id,incarnation,revision,reason,state,requested_at,deleted_at,receipt_hash,done_at)
 VALUES(NEW.delete_receipt,NEW.vault_id,(SELECT incarnation FROM vaults WHERE id=NEW.vault_id),
    NEW.revision,'account',CASE WHEN NEW.vault_id IS NULL THEN 'done' ELSE 'queued' END,
    NEW.deleted_at,NEW.deleted_at,NEW.delete_receipt,CASE WHEN NEW.vault_id IS NULL THEN NEW.deleted_at END)
 ON CONFLICT(vault_id) DO UPDATE SET reason='account',receipt_hash=excluded.receipt_hash,deleted_at=excluded.deleted_at
   WHERE erase_jobs.incarnation=excluded.incarnation AND erase_jobs.reason<>'account';
 DELETE FROM deletion_intents WHERE account_id=NEW.id;
 DELETE FROM login_sessions WHERE account_id=NEW.id;
 DELETE FROM otp_challenges WHERE email_tag=NEW.email_tag;
 DELETE FROM otp_window WHERE bucket='mail:'||NEW.email_tag;
 DELETE FROM pass_grants WHERE account_id=NEW.id;
 UPDATE pass_orders SET account_id=NULL,request_id=NULL,checkout_until=NULL,checkout_box=NULL
   WHERE account_id=NEW.id;
 DELETE FROM sync_accounts WHERE id=NEW.id;
END;
-- Reuse vault_locks. Claim/reclaim with the existing 15-minute timeout and a fresh owner.
-- Only transition to done after R2 has returned a complete empty prefix listing.
CREATE TRIGGER erase_transition BEFORE UPDATE OF state,lock_owner ON erase_jobs
WHEN NOT (
 ((OLD.state IN ('queued','sweeping') AND NEW.state='sweeping' AND NEW.vault_id=OLD.vault_id
       AND NEW.incarnation=OLD.incarnation)
    OR (OLD.state='sweeping' AND NEW.state='done' AND NEW.done_at>=OLD.requested_at))
 AND EXISTS(SELECT 1 FROM vaults v JOIN vault_locks l ON l.vault_id=v.id
    WHERE v.id=OLD.vault_id AND v.incarnation=OLD.incarnation AND v.wiping=1 AND v.owner_slot IS NULL
      AND l.kind='wipe' AND l.owner=CASE WHEN NEW.state='done' THEN OLD.lock_owner ELSE NEW.lock_owner END))
BEGIN SELECT RAISE(ABORT,'invalid_wipe_fence'); END;
CREATE TRIGGER erase_fixed_target BEFORE UPDATE OF vault_id,incarnation ON erase_jobs
WHEN OLD.state<>'sweeping' OR NEW.state<>'done' OR NEW.vault_id IS NOT NULL OR NEW.incarnation IS NOT NULL
BEGIN SELECT RAISE(ABORT,'invalid_wipe_target'); END;
CREATE TRIGGER erase_no_drop BEFORE DELETE ON erase_jobs WHEN OLD.state<>'done'
BEGIN SELECT RAISE(ABORT,'erase_pending'); END;
CREATE TRIGGER erase_finish AFTER UPDATE OF state ON erase_jobs WHEN NEW.state='done'
BEGIN
 DELETE FROM records WHERE vault_id=OLD.vault_id;
 DELETE FROM blobs WHERE vault_id=OLD.vault_id;
 DELETE FROM rate_limits WHERE vault_id=OLD.vault_id;
 DELETE FROM cinema_links WHERE vault_id=OLD.vault_id;
 DELETE FROM device_slots WHERE vault_id=OLD.vault_id;
 DELETE FROM quick_logins WHERE vault_id=OLD.vault_id;
 UPDATE sync_accounts SET vault_id=NULL,kek_version=NULL,master_box=NULL,revision=revision+1
   WHERE vault_id=OLD.vault_id;
 DELETE FROM vaults WHERE id=OLD.vault_id AND incarnation=OLD.incarnation AND wiping=1;
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'stale_wipe') END;
 DELETE FROM vault_locks WHERE vault_id=OLD.vault_id AND owner=OLD.lock_owner AND kind='wipe';
 SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'lost_wipe_lock') END;
END;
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

-- A native control session may delegate billing only. This bit must outlive
-- the five-minute ticket, including after maintenance prunes the ticket.
ALTER TABLE login_sessions ADD COLUMN checkout_only INTEGER NOT NULL DEFAULT 0
  CHECK(checkout_only=0 OR (checkout_only=1 AND surface='portal'));
CREATE TABLE checkout_handoffs (
  digest TEXT PRIMARY KEY NOT NULL,
  issuer_digest TEXT NOT NULL REFERENCES login_sessions(digest) ON DELETE CASCADE,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK(expires_at=issued_at+300000),
  used_at INTEGER CHECK(used_at IS NULL OR (used_at>=issued_at AND used_at<expires_at))
);
CREATE INDEX checkout_handoffs_issuer ON checkout_handoffs(issuer_digest);
CREATE INDEX checkout_handoffs_purge ON checkout_handoffs(expires_at);
