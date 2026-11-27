package cloud

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"net/http"
	"time"
)

// 后台管理页展示用户的推送订阅与登录终端明细。这些接口只读，而且只返回
// 可安全展示的字段：会话令牌、推送端点和订阅密钥都是凭据，接口只返回指纹
// 或前缀。

// adminFingerprintLength 是凭据指纹的十六进制字符数。指纹让管理员能把
// 订阅和登录会话对应起来，而不需要看到凭据本身。
const adminFingerprintLength = 12

// adminFingerprint 返回凭据的稳定指纹。同一凭据总是得到同一指纹，不同
// 凭据得到不同指纹。空凭据返回空字符串。
func adminFingerprint(value string) string {
	if value == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])[:adminFingerprintLength]
}

// AdminPushSubscription 描述一条推送订阅的可见明细。
type AdminPushSubscription struct {
	ID                 string  `json:"id"`
	EndpointPrefix     string  `json:"endpointPrefix"`
	KeyFingerprint     string  `json:"keyFingerprint"`
	SessionFingerprint string  `json:"sessionFingerprint"`
	ExpirationTime     *int64  `json:"expirationTime"`
	Expired            bool    `json:"expired"`
	SessionValid       bool    `json:"sessionValid"`
	PendingOutbox      int     `json:"pendingOutbox"`
	LastActivityAt     *string `json:"lastActivityAt"`
	CreatedAt          string  `json:"createdAt"`
	UpdatedAt          string  `json:"updatedAt"`
}

// AdminWebClient 描述一个浏览器客户端的可见明细（ADR-0117）。
type AdminWebClient struct {
	ID                 string `json:"id"`
	SessionFingerprint string `json:"sessionFingerprint"`
	LastConnectedAt    string `json:"lastConnectedAt"`
	LastSeenAt         string `json:"lastSeenAt"`
	CreatedAt          string `json:"createdAt"`
}

// AdminAuthSession 描述一条登录会话的可见明细。
type AdminAuthSession struct {
	Fingerprint       string   `json:"fingerprint"`
	CreatedAt         string   `json:"createdAt"`
	ExpiresAt         string   `json:"expiresAt"`
	Expired           bool     `json:"expired"`
	SubscriptionIDs   []string `json:"subscriptionIds"`
	SubscriptionCount int      `json:"subscriptionCount"`
}

// AdminUserDevice 描述一台终端的可见明细。
type AdminUserDevice struct {
	ID             string  `json:"id"`
	Name           string  `json:"name"`
	AccessRole     string  `json:"accessRole"`
	Revoked        bool    `json:"revoked"`
	Online         bool    `json:"online"`
	CreatedAt      string  `json:"createdAt"`
	LastActivityAt *string `json:"lastActivityAt"`
}

// handleAdminListUserPushSubscriptions 返回某个用户的全部推送订阅。端点只
// 返回存储的前缀，会话令牌只返回指纹。
func (s *Server) handleAdminListUserPushSubscriptions(w http.ResponseWriter, r *http.Request) {
	userID := r.PathValue("id")
	if !s.adminUserExists(userID) {
		writeError(w, http.StatusNotFound, "user_not_found", "user not found")
		return
	}
	subscriptions, err := s.adminListPushSubscriptions(userID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "push_subscriptions_list_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"subscriptions": subscriptions})
}

// handleAdminListUserSessions 返回某个用户的全部登录会话。令牌只返回指纹。
func (s *Server) handleAdminListUserSessions(w http.ResponseWriter, r *http.Request) {
	userID := r.PathValue("id")
	if !s.adminUserExists(userID) {
		writeError(w, http.StatusNotFound, "user_not_found", "user not found")
		return
	}
	sessions, err := s.adminListAuthSessions(userID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "sessions_list_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"sessions": sessions})
}

// handleAdminListUserClients 返回某个用户的浏览器客户端（ADR-0117）。客户端
// id 是随机值，只用于存在性判定；登录令牌只返回指纹。
func (s *Server) handleAdminListUserClients(w http.ResponseWriter, r *http.Request) {
	userID := r.PathValue("id")
	if !s.adminUserExists(userID) {
		writeError(w, http.StatusNotFound, "user_not_found", "user not found")
		return
	}
	clients, err := s.adminListWebClients(userID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "clients_list_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"clients": clients})
}

// adminListWebClients 读取用户的客户端行，按最近连接时间排序。
func (s *Server) adminListWebClients(userID string) ([]AdminWebClient, error) {
	if s == nil || s.pushDB == nil {
		return []AdminWebClient{}, nil
	}
	rows, err := s.pushDB.Query(`SELECT id, auth_session_token, last_connected_at, last_seen_at, created_at FROM web_clients WHERE user_id = ? ORDER BY last_connected_at DESC`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	clients := make([]AdminWebClient, 0)
	for rows.Next() {
		var client AdminWebClient
		var sessionToken string
		if err := rows.Scan(&client.ID, &sessionToken, &client.LastConnectedAt, &client.LastSeenAt, &client.CreatedAt); err != nil {
			return nil, err
		}
		client.SessionFingerprint = adminFingerprint(sessionToken)
		clients = append(clients, client)
	}
	return clients, rows.Err()
}

// handleAdminListUserDevices 返回某个用户拥有或被授权访问的终端。
func (s *Server) handleAdminListUserDevices(w http.ResponseWriter, r *http.Request) {
	userID := r.PathValue("id")
	if !s.adminUserExists(userID) {
		writeError(w, http.StatusNotFound, "user_not_found", "user not found")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"devices": s.adminListDevices(userID)})
}

// adminUserExists 判断用户是否存在。存在时返回 true。
func (s *Server) adminUserExists(userID string) bool {
	if s == nil || s.auth == nil || s.auth.db == nil || userID == "" {
		return false
	}
	_, err := s.auth.getUser(userID)
	return err == nil
}

// adminListPushSubscriptions 读取用户的推送订阅明细。查询把订阅和它的登录
// 会话、待投递任务关联起来，这样管理员能直接看出订阅是否还有效。
func (s *Server) adminListPushSubscriptions(userID string) ([]AdminPushSubscription, error) {
	if s == nil || s.pushDB == nil {
		return nil, nil
	}
	rows, err := s.pushDB.Query(`SELECT s.id, s.endpoint_prefix, s.p256dh_key, s.auth_session_token, s.expiration_time, s.created_at, s.updated_at, s.last_activity_at,
       (SELECT COUNT(*) FROM push_outbox o WHERE o.subscription_id = s.id AND o.state = 'pending'),
       a.expires_at
FROM web_push_subscriptions s
LEFT JOIN auth_sessions a ON a.token = s.auth_session_token
WHERE s.user_id = ?
ORDER BY s.created_at, s.id`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	now := time.Now().UTC()
	nowMS := now.UnixMilli()
	subscriptions := make([]AdminPushSubscription, 0)
	for rows.Next() {
		var entry AdminPushSubscription
		var key, sessionToken string
		var expiration sql.NullInt64
		var lastActivity sql.NullString
		var sessionExpires sql.NullString
		if err := rows.Scan(&entry.ID, &entry.EndpointPrefix, &key, &sessionToken, &expiration, &entry.CreatedAt, &entry.UpdatedAt, &lastActivity, &entry.PendingOutbox, &sessionExpires); err != nil {
			return nil, err
		}
		// 查询返回的是密钥和令牌本身，界面只需要指纹，所以在这里换掉。
		entry.KeyFingerprint = adminFingerprint(key)
		entry.SessionFingerprint = adminFingerprint(sessionToken)
		if expiration.Valid {
			value := expiration.Int64
			entry.ExpirationTime = &value
			entry.Expired = value <= nowMS
		}
		entry.SessionValid = adminSessionExpiryValid(sessionExpires, now)
		if lastActivity.Valid && lastActivity.String != "" {
			value := lastActivity.String
			entry.LastActivityAt = &value
		}
		subscriptions = append(subscriptions, entry)
	}
	return subscriptions, rows.Err()
}

// adminSessionExpiryValid 判断会话到期时间是否仍在未来。会话行缺失时返回
// false，表示订阅绑定的会话已经不存在。
func adminSessionExpiryValid(expiresAt sql.NullString, now time.Time) bool {
	if !expiresAt.Valid || expiresAt.String == "" {
		return false
	}
	parsed, err := time.Parse(time.RFC3339Nano, expiresAt.String)
	if err != nil {
		return false
	}
	return parsed.After(now)
}

// adminListAuthSessions 读取用户的登录会话明细。令牌只以指纹形式返回，
// 订阅 ID 列表让管理员能把会话和订阅对应起来。
func (s *Server) adminListAuthSessions(userID string) ([]AdminAuthSession, error) {
	if s == nil || s.pushDB == nil {
		return nil, nil
	}
	rows, err := s.pushDB.Query(`SELECT a.token, a.created_at, a.expires_at
FROM auth_sessions a
WHERE a.user_id = ?
ORDER BY a.created_at, a.token`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	now := time.Now().UTC()
	sessions := make([]AdminAuthSession, 0)
	for rows.Next() {
		var entry AdminAuthSession
		var token, expiresAt string
		if err := rows.Scan(&token, &entry.CreatedAt, &expiresAt); err != nil {
			return nil, err
		}
		entry.Fingerprint = adminFingerprint(token)
		entry.ExpiresAt = expiresAt
		parsed, err := time.Parse(time.RFC3339Nano, expiresAt)
		if err != nil {
			entry.Expired = true
		} else {
			entry.Expired = !parsed.After(now)
		}
		entry.SubscriptionIDs = []string{}
		sessions = append(sessions, entry)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	// 订阅与会话的关系单独读取，避免在会话循环里重复扫描订阅表。
	bound, err := s.adminSubscriptionsBySession(userID)
	if err != nil {
		return nil, err
	}
	for index := range sessions {
		ids, ok := bound[sessions[index].Fingerprint]
		if !ok {
			continue
		}
		sessions[index].SubscriptionIDs = ids
		sessions[index].SubscriptionCount = len(ids)
	}
	return sessions, nil
}

// adminSubscriptionsBySession 返回用户每个会话指纹对应的订阅 ID 列表。
func (s *Server) adminSubscriptionsBySession(userID string) (map[string][]string, error) {
	bound := map[string][]string{}
	if s == nil || s.pushDB == nil {
		return bound, nil
	}
	rows, err := s.pushDB.Query("SELECT id, auth_session_token FROM web_push_subscriptions WHERE user_id = ? ORDER BY created_at, id", userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id, token string
		if err := rows.Scan(&id, &token); err != nil {
			return nil, err
		}
		fingerprint := adminFingerprint(token)
		bound[fingerprint] = append(bound[fingerprint], id)
	}
	return bound, rows.Err()
}

// adminListDevices 返回用户拥有或被授权访问的终端，并附带每台终端最近的
// 会话活动时间。
func (s *Server) adminListDevices(userID string) []AdminUserDevice {
	if s == nil || s.devices == nil {
		return nil
	}
	sharedRoles := map[string]string{}
	if s.resources != nil {
		sharedRoles = s.resources.sharedDeviceRoles(userID)
	}
	devices := s.devices.listForAdmin(userID, sharedRoles)
	activity := s.adminDeviceLastActivity(devices)
	result := make([]AdminUserDevice, 0, len(devices))
	for _, device := range devices {
		entry := AdminUserDevice{
			ID:         device.ID,
			Name:       device.Name,
			AccessRole: device.AccessRole,
			Revoked:    device.Revoked,
			Online:     device.Online,
			CreatedAt:  device.CreatedAt.UTC().Format(time.RFC3339Nano),
		}
		if value, ok := activity[device.ID]; ok {
			entry.LastActivityAt = &value
		}
		result = append(result, entry)
	}
	return result
}

// adminDeviceLastActivity 返回每台终端最近一次会话活动时间。
func (s *Server) adminDeviceLastActivity(devices []Device) map[string]string {
	activity := map[string]string{}
	if s == nil || s.pushDB == nil || len(devices) == 0 {
		return activity
	}
	for _, device := range devices {
		var seenAt sql.NullString
		err := s.pushDB.QueryRow("SELECT MAX(seen_at) FROM coding_sessions WHERE device_id = ?", device.ID).Scan(&seenAt)
		if err != nil || !seenAt.Valid || seenAt.String == "" {
			continue
		}
		activity[device.ID] = seenAt.String
	}
	return activity
}
