CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES ('registration.enabled', 'false', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
INSERT OR IGNORE INTO app_settings (key, value, updated_at) VALUES ('registration.require_invite', 'false', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
