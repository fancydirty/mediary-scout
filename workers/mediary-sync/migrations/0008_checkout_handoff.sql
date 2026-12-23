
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
