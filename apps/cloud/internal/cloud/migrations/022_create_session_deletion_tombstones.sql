CREATE TABLE IF NOT EXISTS session_deletion_tombstones (
  session_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  project_id TEXT NOT NULL DEFAULT '',
  session_owner_user_id TEXT NOT NULL DEFAULT '',
  device_owner_user_id TEXT NOT NULL DEFAULT '',
  deleted_by_user_id TEXT NOT NULL,
  deleted_at TEXT NOT NULL,
  confirmed_session_ids TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_session_deletion_tombstones_device
  ON session_deletion_tombstones(device_id);

CREATE INDEX IF NOT EXISTS idx_session_deletion_tombstones_project
  ON session_deletion_tombstones(project_id);

CREATE INDEX IF NOT EXISTS idx_session_deletion_tombstones_deleted_by
  ON session_deletion_tombstones(deleted_by_user_id);