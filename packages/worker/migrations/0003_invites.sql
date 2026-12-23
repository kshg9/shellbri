-- Expiring invite tokens for gating new account creation.
-- `token_hash` is the SHA-256 of the raw token; `token` is retained while the
-- invite is active so the admin console can show a Copy button, and cleared
-- once the invite is exhausted.
CREATE TABLE IF NOT EXISTS invites (
  token_hash TEXT PRIMARY KEY,
  token TEXT,
  note TEXT,
  max_uses INTEGER,
  uses INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  used_at TEXT,
  used_by_user_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_invites_expires_at ON invites(expires_at);
