-- Paired local daemons. The raw credential is only returned once at pairing
-- time; this table stores its SHA-256 hash.
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  protocol_version INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS devices_user_id_idx ON devices(user_id);

-- A short-lived pairing attempt started by the CLI. `code_hash` is the hash of
-- the 8-character code the user types; `binding_hash` binds the approval page
-- to the exact URL the CLI opened. The CLI's secret is `device_code_hash`.
CREATE TABLE IF NOT EXISTS pairing_codes (
  code_hash TEXT PRIMARY KEY,
  device_code_hash TEXT NOT NULL UNIQUE,
  binding_hash TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  device_name TEXT NOT NULL,
  platform TEXT NOT NULL,
  protocol_version INTEGER NOT NULL,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  approved_at TEXT,
  denied_at TEXT,
  claimed_at TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS pairing_codes_device_code_idx
  ON pairing_codes(device_code_hash);

CREATE INDEX IF NOT EXISTS pairing_codes_expires_idx
  ON pairing_codes(expires_at);
