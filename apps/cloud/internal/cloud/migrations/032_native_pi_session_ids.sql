-- ADR-0131: the public Pi session id is the native Pi SDK session id. Rewrite
-- every dependent row that stored the retired pis_ HMAC id before changing the
-- pi_sessions primary key.
--
-- Tombstones whose session is already deleted cannot be translated: the old
-- HMAC id is one-way and the pi_sessions row is gone. Those rows stay in place;
-- Cloud also checks the legacy HMAC id when it upserts a re-discovered session,
-- so a deleted session is still not recreated.

UPDATE resource_grants
SET resource_id = (SELECT ps.native_id FROM pi_sessions ps WHERE ps.id = resource_grants.resource_id)
WHERE resource_type = 'session'
  AND resource_id IN (SELECT id FROM pi_sessions WHERE substr(id, 1, 4) = 'pis_');

UPDATE session_preferences
SET session_id = (SELECT ps.native_id FROM pi_sessions ps WHERE ps.id = session_preferences.session_id)
WHERE session_id IN (SELECT id FROM pi_sessions WHERE substr(id, 1, 4) = 'pis_');

UPDATE notifications
SET source_key = REPLACE(source_key, session_id, (SELECT ps.native_id FROM pi_sessions ps WHERE ps.id = notifications.session_id)),
    session_id = (SELECT ps.native_id FROM pi_sessions ps WHERE ps.id = notifications.session_id)
WHERE session_id IN (SELECT id FROM pi_sessions WHERE substr(id, 1, 4) = 'pis_');

UPDATE session_deletion_tombstones
SET session_id = (SELECT ps.native_id FROM pi_sessions ps WHERE ps.id = session_deletion_tombstones.session_id)
WHERE session_id IN (SELECT id FROM pi_sessions WHERE substr(id, 1, 4) = 'pis_');

UPDATE pi_sessions
SET id = native_id
WHERE substr(id, 1, 4) = 'pis_';
