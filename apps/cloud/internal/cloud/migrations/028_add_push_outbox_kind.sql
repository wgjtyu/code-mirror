-- ADR-0083: distinguish idle completion rows from interaction rows. Idle rows
-- keep the ADR-0040 unopened-PWA suppression rule; interaction rows are always
-- delivered and never advance that threshold.
ALTER TABLE push_outbox ADD COLUMN kind TEXT NOT NULL DEFAULT 'idle';
