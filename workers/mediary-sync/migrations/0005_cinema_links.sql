-- At most one short-lived, encrypted device invitation per cinema.
CREATE TABLE IF NOT EXISTS cinema_links (
  vault_id TEXT PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  sealed TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cinema_links_expiry ON cinema_links (expires_at);
