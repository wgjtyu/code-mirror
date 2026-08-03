DELETE FROM session_preferences
WHERE device_id NOT IN (SELECT id FROM devices);

DELETE FROM session_preference_revisions
WHERE device_id NOT IN (SELECT id FROM devices);
