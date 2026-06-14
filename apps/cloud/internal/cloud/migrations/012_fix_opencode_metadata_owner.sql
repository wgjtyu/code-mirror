UPDATE opencode_projects
SET owner_user_id = (
  SELECT owner_user_id
  FROM devices
  WHERE devices.id = opencode_projects.device_id
)
WHERE EXISTS (
  SELECT 1
  FROM devices
  WHERE devices.id = opencode_projects.device_id
    AND devices.owner_user_id IS NOT NULL
    AND devices.owner_user_id != ''
    AND opencode_projects.owner_user_id != devices.owner_user_id
);

UPDATE opencode_sessions
SET owner_user_id = (
  SELECT owner_user_id
  FROM devices
  WHERE devices.id = opencode_sessions.device_id
)
WHERE EXISTS (
  SELECT 1
  FROM devices
  WHERE devices.id = opencode_sessions.device_id
    AND devices.owner_user_id IS NOT NULL
    AND devices.owner_user_id != ''
    AND opencode_sessions.owner_user_id != devices.owner_user_id
);
