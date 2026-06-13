ALTER TABLE devices ADD COLUMN owner_user_id TEXT;

UPDATE devices
SET owner_user_id = COALESCE(
  (SELECT id FROM users WHERE role = 'admin' ORDER BY created_at LIMIT 1),
  (SELECT id FROM users ORDER BY created_at LIMIT 1)
)
WHERE owner_user_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_devices_owner_user_id ON devices(owner_user_id);

CREATE TABLE IF NOT EXISTS opencode_projects (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  directory TEXT NOT NULL,
  opencode_project_id TEXT,
  title TEXT,
  vcs TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(device_id, directory)
);

CREATE INDEX IF NOT EXISTS idx_opencode_projects_owner_user_id ON opencode_projects(owner_user_id);
CREATE INDEX IF NOT EXISTS idx_opencode_projects_device_id ON opencode_projects(device_id);

CREATE TABLE IF NOT EXISTS opencode_sessions (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  project_id TEXT,
  owner_user_id TEXT NOT NULL,
  directory TEXT,
  title TEXT,
  updated_at TEXT,
  seen_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_opencode_sessions_owner_user_id ON opencode_sessions(owner_user_id);
CREATE INDEX IF NOT EXISTS idx_opencode_sessions_device_id ON opencode_sessions(device_id);
CREATE INDEX IF NOT EXISTS idx_opencode_sessions_project_id ON opencode_sessions(project_id);

CREATE TABLE IF NOT EXISTS resource_grants (
  id TEXT PRIMARY KEY,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL,
  created_by TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(resource_type, resource_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_resource_grants_user_id ON resource_grants(user_id);
CREATE INDEX IF NOT EXISTS idx_resource_grants_resource ON resource_grants(resource_type, resource_id);
