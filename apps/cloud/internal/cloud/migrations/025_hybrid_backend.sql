-- Hybrid backend support: widen device backend_kind CHECK to include hybrid
-- (ADR-0053) and add per-project backend provenance to opencode_projects so a
-- hybrid device can host distinct OpenCode and Pi project rows for the same
-- directory. The project id derivation for single-backend devices is unchanged
-- (legacy IDs preserved); hybrid devices use backend-bound ids.
--
-- Forward-only: this migration does not edit 023/024. It rebuilds the devices
-- table only to widen the CHECK constraint (SQLite has no ALTER CHECK).

-- Widen device backend_kind CHECK to include hybrid.
CREATE TABLE devices_new (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token TEXT NOT NULL,
  owner_user_id TEXT,
  backend_kind TEXT NOT NULL DEFAULT 'opencode' CHECK (backend_kind IN ('opencode', 'pi', 'hybrid')),
  revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0,1)),
  created_at TEXT NOT NULL
);
INSERT INTO devices_new (id, name, token, owner_user_id, backend_kind, revoked, created_at)
  SELECT id, name, token, owner_user_id, backend_kind, revoked, created_at FROM devices;
DROP TABLE devices;
ALTER TABLE devices_new RENAME TO devices;
CREATE INDEX IF NOT EXISTS idx_devices_owner_user_id ON devices(owner_user_id);

-- Add atomic backend provenance to opencode_projects. Existing rows default to
-- opencode; rows whose device is pi are backfilled to pi. No hybrid device
-- exists before this migration, so no row is backfilled to hybrid.
ALTER TABLE opencode_projects ADD COLUMN backend_kind TEXT NOT NULL DEFAULT 'opencode';
UPDATE opencode_projects SET backend_kind = 'pi' WHERE device_id IN (SELECT id FROM devices WHERE backend_kind = 'pi');

-- Rebuild opencode_projects with a (device_id, backend_kind, directory) UNIQUE
-- constraint so a hybrid device can host both an OpenCode and a Pi row for the
-- same directory. Existing ids/grants are preserved.
CREATE TABLE opencode_projects_new (
  id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  backend_kind TEXT NOT NULL CHECK (backend_kind IN ('opencode', 'pi')),
  owner_user_id TEXT NOT NULL,
  directory TEXT NOT NULL,
  opencode_project_id TEXT,
  title TEXT,
  vcs TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(device_id, backend_kind, directory)
);
INSERT INTO opencode_projects_new (id, device_id, backend_kind, owner_user_id, directory, opencode_project_id, title, vcs, created_at, updated_at)
  SELECT id, device_id, backend_kind, owner_user_id, directory, opencode_project_id, title, vcs, created_at, updated_at FROM opencode_projects;
DROP TABLE opencode_projects;
ALTER TABLE opencode_projects_new RENAME TO opencode_projects;
CREATE INDEX IF NOT EXISTS idx_opencode_projects_owner_user_id ON opencode_projects(owner_user_id);
CREATE INDEX IF NOT EXISTS idx_opencode_projects_device_id ON opencode_projects(device_id);
