CREATE TABLE IF NOT EXISTS notification_revisions (
  user_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  source_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  color TEXT,
  device_id TEXT,
  project_path TEXT,
  session_id TEXT,
  message_id TEXT,
  read_at TEXT,
  deleted_at TEXT,
  created_revision INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(user_id, source_key)
);

CREATE INDEX IF NOT EXISTS idx_notifications_user_created ON notifications(user_id, created_revision DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_user_unread ON notifications(user_id, read_at, created_revision DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_deleted_at ON notifications(deleted_at);
