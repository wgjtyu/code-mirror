-- backend_kind selects the device-scoped coding backend (ADR-0049). It is
-- immutable after creation: existing rows and omitted values default to
-- "opencode" for compatibility, and only "opencode"/"pi" are admitted.
ALTER TABLE devices ADD COLUMN backend_kind TEXT NOT NULL DEFAULT 'opencode' CHECK (backend_kind IN ('opencode', 'pi'));
