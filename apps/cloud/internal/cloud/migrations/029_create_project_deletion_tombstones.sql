-- 项目删除墓碑：删除 OpenCode 项目后，保留目录身份以阻止 Agent 的
-- /project 与 /session 目录清单把项目或旧会话重新写回 Cloud。
-- 显式打开同一路径（/project/current）会清除墓碑并按用户意图重新登记。
CREATE TABLE IF NOT EXISTS project_deletion_tombstones (
  project_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  backend_kind TEXT NOT NULL CHECK (backend_kind IN ('opencode', 'pi')),
  directory TEXT NOT NULL,
  deleted_by_user_id TEXT NOT NULL DEFAULT '',
  deleted_at TEXT NOT NULL,
  UNIQUE(device_id, backend_kind, directory)
);

CREATE INDEX IF NOT EXISTS idx_project_deletion_tombstones_device
  ON project_deletion_tombstones(device_id);
