CREATE TABLE IF NOT EXISTS web_push_subscriptions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  auth_session_token TEXT NOT NULL,
  endpoint TEXT NOT NULL UNIQUE,
  endpoint_prefix TEXT NOT NULL,
  p256dh_key TEXT NOT NULL,
  auth_key TEXT NOT NULL,
  expiration_time INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK(length(endpoint) <= 2048)
);

CREATE INDEX IF NOT EXISTS idx_web_push_subscriptions_user
  ON web_push_subscriptions(user_id);

CREATE INDEX IF NOT EXISTS idx_web_push_subscriptions_session
  ON web_push_subscriptions(auth_session_token);

CREATE TABLE IF NOT EXISTS prompt_watches (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  auth_session_token TEXT NOT NULL,
  device_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  opencode_session_id TEXT NOT NULL,
  confirmed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  confirmed_at TEXT,
  completed_at TEXT,
  source_key TEXT NOT NULL,
  UNIQUE(user_id, source_key)
);

CREATE INDEX IF NOT EXISTS idx_prompt_watches_confirmed_device
  ON prompt_watches(confirmed, device_id);

CREATE INDEX IF NOT EXISTS idx_prompt_watches_user_unconfirmed
  ON prompt_watches(user_id, confirmed);

CREATE TABLE IF NOT EXISTS prompt_watch_epochs (
  device_id TEXT PRIMARY KEY,
  epoch TEXT NOT NULL,
  sequence INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS push_outbox (
  id TEXT PRIMARY KEY,
  notification_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  subscription_id TEXT NOT NULL,
  watch_id TEXT NOT NULL,
  auth_session_token TEXT NOT NULL,
  endpoint_prefix TEXT NOT NULL,
  topic TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  ttl_seconds INTEGER NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('pending', 'delivered', 'permanent_failure')),
  last_status INTEGER,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(notification_id, subscription_id)
);

CREATE INDEX IF NOT EXISTS idx_push_outbox_pending
  ON push_outbox(state, next_attempt_at);

CREATE INDEX IF NOT EXISTS idx_push_outbox_subscription
  ON push_outbox(subscription_id);

CREATE INDEX IF NOT EXISTS idx_push_outbox_notification
  ON push_outbox(notification_id);

CREATE TABLE IF NOT EXISTS push_outbox_deliveries (
  id TEXT PRIMARY KEY,
  outbox_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  status_code INTEGER,
  success INTEGER NOT NULL,
  terminal_kind TEXT NOT NULL CHECK(terminal_kind IN ('retry', 'success', 'permanent_failure', 'invalid_subscription')),
  created_at TEXT NOT NULL,
  error_message TEXT
);

CREATE INDEX IF NOT EXISTS idx_push_outbox_deliveries_outbox
  ON push_outbox_deliveries(outbox_id, attempt);
