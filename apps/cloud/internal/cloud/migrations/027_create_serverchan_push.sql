-- Per-user ServerChan³ phone push configuration (ADR-0082). The SendKey is a
-- bearer credential for the user's phone; it is stored like a device token,
-- never logged, and never returned by the API. enabled is the account-scoped
-- mute flag toggled from the Web settings page and the console header.
CREATE TABLE IF NOT EXISTS serverchan_push_configs (
  user_id TEXT PRIMARY KEY,
  sendkey TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK(length(sendkey) <= 256)
);

-- Durable per-notification delivery outbox (ADR-0082). One row per created
-- notification while the channel is enabled; title and message are snapshotted
-- so delivery never depends on notification retention. Disabling the channel
-- or removing the SendKey deletes pending rows.
CREATE TABLE IF NOT EXISTS serverchan_push_outbox (
  id TEXT PRIMARY KEY,
  notification_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending', 'delivered', 'permanent_failure')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  last_status INTEGER,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(notification_id)
);

CREATE INDEX IF NOT EXISTS idx_serverchan_push_outbox_pending
  ON serverchan_push_outbox(state, next_attempt_at);

CREATE INDEX IF NOT EXISTS idx_serverchan_push_outbox_user
  ON serverchan_push_outbox(user_id, state);
