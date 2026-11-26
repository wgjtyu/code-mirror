-- ADR-0163：会话增加后端归属。项目保持与后端无关，同一 cwd 的 pi 会话与
-- agy 会话属于同一项目。
--
-- 现有行全部属于 pi，默认值保证升级不需要回填。后端在会话创建时写入，之后
-- 不再修改；同一后端的原生会话 id 仍然唯一。
ALTER TABLE pi_sessions ADD COLUMN backend TEXT NOT NULL DEFAULT 'pi'
  CHECK(length(backend) > 0 AND length(backend) <= 32);

-- 会话目录按后端独立推送（ADR-0164）。墓碑必须记录后端，才能在重新发现同一
-- 原生 id 时只拦截对应后端。
ALTER TABLE session_deletion_tombstones ADD COLUMN backend TEXT NOT NULL DEFAULT 'pi'
  CHECK(length(backend) > 0 AND length(backend) <= 32);

CREATE INDEX IF NOT EXISTS idx_pi_sessions_device_backend
  ON pi_sessions(device_id, backend);
