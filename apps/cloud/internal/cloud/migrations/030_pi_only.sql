-- Pi-only: remove OpenCode devices, sessions, projects, and compatibility
-- columns. This migration is destructive and irreversible (ADR-0153).

-- 1) Transient push delivery rows cannot outlive the retired watch subsystem.
DELETE FROM push_outbox_deliveries;
DELETE FROM push_outbox;

-- 2) Delete every device that is not a Pi device, together with the metadata
--    keyed by its id. OpenCode and hybrid devices are removed because they
--    were created for an OpenCode-capable ceiling.
DELETE FROM notifications
WHERE device_id IN (SELECT id FROM devices WHERE backend_kind != 'pi');
DELETE FROM session_preferences
WHERE device_id IN (SELECT id FROM devices WHERE backend_kind != 'pi');
DELETE FROM session_preference_revisions
WHERE device_id IN (SELECT id FROM devices WHERE backend_kind != 'pi');
DELETE FROM session_deletion_tombstones
WHERE device_id IN (SELECT id FROM devices WHERE backend_kind != 'pi');
DELETE FROM project_deletion_tombstones
WHERE device_id IN (SELECT id FROM devices WHERE backend_kind != 'pi');
DELETE FROM pi_sessions
WHERE device_id IN (SELECT id FROM devices WHERE backend_kind != 'pi');
DELETE FROM opencode_projects
WHERE device_id IN (SELECT id FROM devices WHERE backend_kind != 'pi');
DELETE FROM devices WHERE backend_kind != 'pi';

-- 3) Drop the remaining OpenCode project rows and provenance columns. Rebuild
--    the table so the unique key no longer includes backend_kind.
DELETE FROM opencode_projects WHERE backend_kind != 'pi';
CREATE TABLE opencode_projects_pi (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  directory TEXT NOT NULL,
  title TEXT,
  vcs TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(device_id, directory)
);
INSERT INTO opencode_projects_pi (id, device_id, owner_user_id, directory, title, vcs, created_at, updated_at)
  SELECT id, device_id, owner_user_id, directory, title, vcs, created_at, updated_at FROM opencode_projects;
DROP TABLE opencode_projects;
ALTER TABLE opencode_projects_pi RENAME TO projects;
CREATE INDEX IF NOT EXISTS idx_projects_owner_user_id ON projects(owner_user_id);
CREATE INDEX IF NOT EXISTS idx_projects_device_id ON projects(device_id);

-- 4) OpenCode sessions and the retired prompt-watch subsystem.
DROP TABLE IF EXISTS opencode_sessions;
DROP TABLE IF EXISTS prompt_watches;
DROP TABLE IF EXISTS prompt_watch_epochs;

-- 5) Drop grants that referenced removed sessions or projects.
DELETE FROM resource_grants
WHERE (resource_type = 'session' AND resource_id NOT IN (SELECT id FROM pi_sessions))
   OR (resource_type = 'project' AND resource_id NOT IN (SELECT id FROM projects));

-- 6) Project tombstones lose backend provenance.
CREATE TABLE project_deletion_tombstones_pi (
  project_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  directory TEXT NOT NULL,
  deleted_by_user_id TEXT NOT NULL DEFAULT '',
  deleted_at TEXT NOT NULL,
  UNIQUE(device_id, directory)
);
INSERT INTO project_deletion_tombstones_pi (project_id, device_id, directory, deleted_by_user_id, deleted_at)
  SELECT project_id, device_id, directory, deleted_by_user_id, deleted_at
  FROM project_deletion_tombstones WHERE backend_kind = 'pi';
DROP TABLE project_deletion_tombstones;
ALTER TABLE project_deletion_tombstones_pi RENAME TO project_deletion_tombstones;
CREATE INDEX IF NOT EXISTS idx_project_deletion_tombstones_device
  ON project_deletion_tombstones(device_id);

-- 7) Devices lose backend_kind: Pi is the only backend.
CREATE TABLE devices_pi (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token TEXT NOT NULL,
  owner_user_id TEXT,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0,1)),
  created_at TEXT NOT NULL
);
INSERT INTO devices_pi (id, name, token, owner_user_id, revoked, created_at)
  SELECT id, name, token, owner_user_id, revoked, created_at FROM devices WHERE backend_kind = 'pi';
DROP TABLE devices;
ALTER TABLE devices_pi RENAME TO devices;
CREATE INDEX IF NOT EXISTS idx_devices_owner_user_id ON devices(owner_user_id);
