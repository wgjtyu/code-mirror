ALTER TABLE opencode_sessions ADD COLUMN last_activity_time INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS session_preferences (
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('starred', 'archived')),
  state_changed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, device_id, session_id)
);

CREATE INDEX IF NOT EXISTS idx_session_preferences_project
  ON session_preferences(user_id, device_id, project_id, state, state_changed_at DESC, session_id);

CREATE INDEX IF NOT EXISTS idx_session_preferences_session
  ON session_preferences(session_id);

CREATE TABLE IF NOT EXISTS session_preference_revisions (
  user_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, device_id, project_id)
);
