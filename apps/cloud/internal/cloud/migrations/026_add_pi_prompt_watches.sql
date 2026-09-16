-- Extend ADR-0039 prompt watches with backend provenance and the complete Pi
-- runtime identity required by ADR-0071. Existing watches are OpenCode watches.
ALTER TABLE prompt_watches ADD COLUMN backend_kind TEXT NOT NULL DEFAULT 'opencode'
  CHECK (backend_kind IN ('opencode', 'pi'));
ALTER TABLE prompt_watches ADD COLUMN runtime_project_path TEXT NOT NULL DEFAULT '';
ALTER TABLE prompt_watches ADD COLUMN run_observed INTEGER NOT NULL DEFAULT 0
  CHECK (run_observed IN (0,1));
ALTER TABLE prompt_watches ADD COLUMN idle_observed INTEGER NOT NULL DEFAULT 0
  CHECK (idle_observed IN (0,1));

CREATE INDEX IF NOT EXISTS idx_prompt_watches_backend_device
  ON prompt_watches(backend_kind, device_id, confirmed, completed_at);
