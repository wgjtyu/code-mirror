-- ADR-0117：Cloud 按客户端记录存在性。
--
-- 存在性判定从「事件设备」改成「用户最后连接的客户端」。每个浏览器客户端
-- 有一个稳定 id（同一浏览器 profile 的所有标签页共用），Cloud 记录客户端的
-- 最近连接时间与最近活动时间。

CREATE TABLE IF NOT EXISTS web_clients (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  auth_session_token TEXT NOT NULL,
  last_connected_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, id)
);

CREATE INDEX IF NOT EXISTS idx_web_clients_connected
  ON web_clients(user_id, last_connected_at DESC);

-- 订阅记录注册它的客户端，让推送判定能把「最后活动的订阅」和「最后连接的
-- 客户端」对上。
ALTER TABLE web_push_subscriptions ADD COLUMN client_id TEXT;

CREATE INDEX IF NOT EXISTS idx_web_push_subscriptions_client
  ON web_push_subscriptions(user_id, client_id);
