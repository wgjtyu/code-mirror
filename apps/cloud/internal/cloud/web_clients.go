package cloud

import (
	"database/sql"
	"errors"
	"strings"
	"sync"
	"time"

	"go.uber.org/zap"
)

// 本文件实现 ADR-0117：Cloud 按客户端记录存在性。
//
// 判定对象从「事件设备」改成「用户最后连接的客户端」。投递目标不变（最后活动
// 的订阅），抑制条件改成：最后连接的客户端当前仍然在线。其他客户端即使连着
// 同一台 Pi 设备，也不影响判定。

const (
	// webClientIDMaxLength 限制客户端 id 的长度。
	webClientIDMaxLength = 128
	// webClientActiveWindow 是「最近活动」判定客户端在线的宽限时间。连接
	// 计数用于精确判断，这个窗口用于兜底连接计数泄漏：浏览器被强杀时
	// Cloud 收不到断开事件。
	webClientActiveWindow = 5 * time.Minute
	// webClientRetention 是客户端行的保留时间。超过这个时间没有活动的
	// 客户端不再回来（例如浏览器清过站点数据），行可以回收。
	webClientRetention = 30 * 24 * time.Hour
)

// webClientKey 定位一个用户的一个客户端。
type webClientKey struct {
	userID   string
	clientID string
}

// webClientRegistry 记录客户端的活跃连接数。键是 (用户, 客户端)：同一浏览器的
// 多个标签页共用一个客户端 id，连接数是它们的引用计数。
type webClientRegistry struct {
	mu     sync.Mutex
	counts map[webClientKey]int
}

func newWebClientRegistry() *webClientRegistry {
	return &webClientRegistry{counts: make(map[webClientKey]int)}
}

// add 登记一个连接。
func (r *webClientRegistry) add(userID, clientID string) {
	if r == nil || userID == "" || clientID == "" {
		return
	}
	r.mu.Lock()
	r.counts[webClientKey{userID: userID, clientID: clientID}]++
	r.mu.Unlock()
}

// remove 撤销一个连接，返回这是否是该客户端的最后一个连接。
func (r *webClientRegistry) remove(userID, clientID string) bool {
	if r == nil || userID == "" || clientID == "" {
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	key := webClientKey{userID: userID, clientID: clientID}
	count := r.counts[key] - 1
	if count <= 0 {
		delete(r.counts, key)
		return true
	}
	r.counts[key] = count
	return false
}

// present 报告该客户端当前是否有连接。
func (r *webClientRegistry) present(userID, clientID string) bool {
	if r == nil || userID == "" || clientID == "" {
		return false
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.counts[webClientKey{userID: userID, clientID: clientID}] > 0
}

// validWebClientID 校验客户端 id：非空、长度受限、只允许安全字符。客户端 id
// 由浏览器生成，只用于存在性判定，不构成任何鉴权凭据。
func validWebClientID(value string) bool {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" || len(trimmed) > webClientIDMaxLength {
		return false
	}
	for _, char := range trimmed {
		switch {
		case char >= 'a' && char <= 'z':
		case char >= 'A' && char <= 'Z':
		case char >= '0' && char <= '9':
		case char == '-' || char == '_':
		default:
			return false
		}
	}
	return true
}

// recordWebClientConnection 记录客户端打开了连接。连接打开时间是「最后连接的
// 客户端」的排序依据，心跳不刷新它。
func (s *Server) recordWebClientConnection(userID string, sessionToken string, clientID string) {
	if s == nil || s.pushDB == nil || userID == "" || clientID == "" {
		return
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if _, err := s.pushDB.Exec(`INSERT INTO web_clients (user_id, id, auth_session_token, last_connected_at, last_seen_at, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(user_id, id) DO UPDATE SET auth_session_token = excluded.auth_session_token, last_connected_at = excluded.last_connected_at, last_seen_at = excluded.last_seen_at, updated_at = excluded.updated_at`,
		userID, clientID, sessionToken, now, now, now, now); err != nil {
		zap.L().Warn("web client connection record failed", zap.String("userID", userID), zap.Error(err))
	}
}

// recordWebClientActivity 刷新客户端的最近活动时间。活动时间用于兜底连接
// 计数泄漏，也用于「客户端是否还活着」的宽限判定。
func (s *Server) recordWebClientActivity(userID string, sessionToken string, clientID string) {
	if s == nil || s.pushDB == nil || userID == "" || clientID == "" {
		return
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if _, err := s.pushDB.Exec(`UPDATE web_clients SET last_seen_at = ?, updated_at = ?, auth_session_token = ? WHERE user_id = ? AND id = ?`,
		now, now, sessionToken, userID, clientID); err != nil {
		zap.L().Warn("web client activity record failed", zap.String("userID", userID), zap.Error(err))
	}
}

// lastConnectedClient 返回用户最后连接的客户端：连接打开时间最新的那一行。
func (s *Server) lastConnectedClient(userID string) (string, string, bool) {
	if s == nil || s.pushDB == nil || userID == "" {
		return "", "", false
	}
	var clientID string
	var lastSeenAt string
	err := s.pushDB.QueryRow(`SELECT id, last_seen_at FROM web_clients WHERE user_id = ? ORDER BY last_connected_at DESC, updated_at DESC LIMIT 1`, userID).Scan(&clientID, &lastSeenAt)
	if err != nil {
		if !errors.Is(err, sql.ErrNoRows) {
			zap.L().Warn("web client lookup failed", zap.String("userID", userID), zap.Error(err))
		}
		return "", "", false
	}
	return clientID, lastSeenAt, true
}

// pushSuppressed 判断这次通知是否应当抑制推送（ADR-0117、ADR-0118）。
//
// 抑制条件是「推送目标所属的客户端当前仍然在线」。推送目标是最后活动的
// 订阅（ADR-0099），所以判定对象是接收方本身：别的客户端即使连着同一台
// Pi 设备，也不影响这次推送。
//
// 目标订阅没有客户端归属时（尚未升级的旧客户端），沿用设备级判定。
func (s *Server) pushSuppressed(userID string, deviceID string, liveLeaseIDs []string) bool {
	if s == nil || userID == "" {
		return false
	}
	target, found := s.lastActiveSubscription(userID)
	if !found || target.ClientID == "" {
		// 没有带客户端归属的订阅（尚未升级的旧客户端）：沿用设备级判定。
		return s.piClientPresent(userID, deviceID, liveLeaseIDs)
	}
	return s.clientActive(userID, target.ClientID)
}

// clientActive 报告某个客户端当前是否在线（ADR-0118）。
//
// 客户端的在线状态由它的连接决定：账号级事件流、设备级事件流、直连租约。
// 直连租约也是信号：页面可能只靠直连数据面活着，账号事件流已经断了。
func (s *Server) clientActive(userID string, clientID string) bool {
	if s == nil || userID == "" || clientID == "" {
		return false
	}
	if s.webClients != nil && s.webClients.present(userID, clientID) {
		return true
	}
	if s.directLeases != nil && s.directLeases.hasActiveForClient(userID, clientID) {
		return true
	}
	// 连接计数兜底：浏览器被强杀时 Cloud 收不到断开事件，但心跳会停。
	lastSeenAt, found := s.webClientLastSeen(userID, clientID)
	if !found {
		return false
	}
	if seen, err := time.Parse(time.RFC3339Nano, lastSeenAt); err == nil {
		return time.Since(seen) <= webClientActiveWindow
	}
	return false
}

// lastActiveSubscription 返回用户最后活动的订阅：推送目标（ADR-0099）。
func (s *Server) lastActiveSubscription(userID string) (pushSubscription, bool) {
	if s == nil || s.pushDB == nil || userID == "" {
		return pushSubscription{}, false
	}
	var subscription pushSubscription
	err := s.pushDB.QueryRow(`SELECT id, user_id, auth_session_token, endpoint, endpoint_prefix, p256dh_key, auth_key, COALESCE(client_id, '')
FROM web_push_subscriptions WHERE user_id = ? ORDER BY COALESCE(last_activity_at, updated_at) DESC, created_at DESC LIMIT 1`, userID).
		Scan(&subscription.ID, &subscription.UserID, &subscription.AuthSessionID, &subscription.Endpoint, &subscription.EndpointPrefix,
			&subscription.P256DHKey, &subscription.AuthKey, &subscription.ClientID)
	if err != nil {
		if !errors.Is(err, sql.ErrNoRows) {
			zap.L().Warn("push subscription lookup failed", zap.String("userID", userID), zap.Error(err))
		}
		return pushSubscription{}, false
	}
	return subscription, true
}

// webClientLastSeen 返回客户端的最近活动时间。
func (s *Server) webClientLastSeen(userID string, clientID string) (string, bool) {
	if s == nil || s.pushDB == nil || userID == "" || clientID == "" {
		return "", false
	}
	var lastSeenAt string
	err := s.pushDB.QueryRow("SELECT last_seen_at FROM web_clients WHERE user_id = ? AND id = ?", userID, clientID).Scan(&lastSeenAt)
	if err != nil {
		return "", false
	}
	return lastSeenAt, true
}
