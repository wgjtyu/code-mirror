CREATE TABLE IF NOT EXISTS pi_sessions (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  native_id TEXT NOT NULL,
  cwd TEXT NOT NULL,
  title TEXT,
  message_count INTEGER NOT NULL DEFAULT 0 CHECK(message_count >= 0 AND message_count <= 1073741824),
  persisted INTEGER NOT NULL DEFAULT 0 CHECK(persisted IN (0,1)),
  active INTEGER NOT NULL DEFAULT 0 CHECK(active IN (0,1)),
  created_at TEXT NOT NULL,
  modified_at TEXT NOT NULL,
  seen_at TEXT NOT NULL,
  CHECK(length(native_id) > 0 AND length(native_id) <= 256),
  CHECK(length(cwd) > 0),
  UNIQUE(device_id, cwd, native_id)
);
CREATE INDEX IF NOT EXISTS idx_pi_sessions_device_id ON pi_sessions(device_id);
CREATE INDEX IF NOT EXISTS idx_pi_sessions_project_id ON pi_sessions(project_id);
CREATE INDEX IF NOT EXISTS idx_pi_sessions_native_id ON pi_sessions(native_id);
