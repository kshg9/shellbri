-- Users are created by signing in with GitHub or Google. The same person
-- signing in with two providers gets two accounts until account linking exists.
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  github_id TEXT UNIQUE,
  google_id TEXT UNIQUE,
  login TEXT NOT NULL,
  email TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Browser sessions for the web console and consent pages. Only the SHA-256 of
-- the cookie token is stored.
CREATE TABLE IF NOT EXISTS console_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_console_sessions_user_id ON console_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_console_sessions_expires_at ON console_sessions(expires_at);
