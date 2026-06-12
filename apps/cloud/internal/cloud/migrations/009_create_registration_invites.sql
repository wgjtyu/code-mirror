CREATE TABLE IF NOT EXISTS registration_invites (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  code_prefix TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  max_uses INTEGER NOT NULL DEFAULT 1,
  used_count INTEGER NOT NULL DEFAULT 0,
  disabled INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_registration_invites_prefix ON registration_invites(code_prefix);
