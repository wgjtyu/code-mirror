package cloud

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"sync"
	"time"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

const (
	directMaxSDPBytes        = 256 << 10
	directSignalingTimeout   = 10 * time.Second
	directCloseTimeout       = time.Second
	directUserDeviceLeaseCap = 4
	directDeviceLeaseCap     = 16
	directGlobalLeaseCap     = 256
	directCloseWorkerCount   = 64
)

type directConfigResponse struct {
	Enabled  bool     `json:"enabled"`
	STUNURLs []string `json:"stunUrls"`
	// ReadOnly reports the level Cloud will stamp on a lease for this user and
	// device. The Browser uses it to decide which requests may skip the relay.
	ReadOnly bool `json:"readOnly"`
}

type browserDirectOfferRequest struct {
	OfferSDP string `json:"offerSdp"`
	// ClientID 标识申请直连租约的浏览器客户端（ADR-0118）。租约是客户端的
	// 存在性信号之一：租约活着说明这个客户端还活着。
	ClientID string `json:"clientId"`
}

// browserDirectRenewRequest 是浏览器续约直连租约的请求体。客户端 id 只留在
// Cloud：Agent 不需要它，也不该看到它。
type browserDirectRenewRequest struct {
	LeaseID string `json:"leaseId"`
	// ExpiresAt 只是为了兼容旧客户端的请求体，Cloud 自己决定租约到期时间。
	ExpiresAt time.Time `json:"expiresAt,omitempty"`
	// ClientID 标识续约的浏览器客户端（ADR-0118）。
	ClientID string `json:"clientId"`
}

type directLease struct {
	leaseID  string
	userID   string
	deviceID string
	// clientID 标识持有这个租约的浏览器客户端（ADR-0118）。
	clientID string
	// readOnly is the authorized level Cloud granted at offer time. Renewal
	// re-decides the level; a role change requires a new lease.
	readOnly  bool
	tunnel    *agentTunnel
	expiresAt time.Time
	active    bool
	timer     *time.Timer
}

type directCloseJob struct {
	lease   *directLease
	request protocol.DirectCloseRequest
	done    chan<- struct{}
}

type directLeaseRegistry struct {
	mu      sync.Mutex
	entries map[string]*directLease
	// recent 记录近期移除的租约（id → 用户与设备），让完成通知在租约刚过期
	// 后仍能反查发起用户（ADR-0099）。先进先出，有界。
	recent      map[string]directLeaseRef
	recentOrder []string
}

// directLeaseRef 是已移除租约的留存信息。
type directLeaseRef struct {
	userID   string
	deviceID string
}

// directLeaseRecentCap 限定留存条数。
const directLeaseRecentCap = 1024

var errDirectLeaseCap = errors.New("direct lease limit reached")

func newDirectLeaseRegistry() *directLeaseRegistry {
	return &directLeaseRegistry{entries: make(map[string]*directLease), recent: make(map[string]directLeaseRef)}
}

func (r *directLeaseRegistry) reserve(entry *directLease, onExpire func(*directLease)) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.entries) >= directGlobalLeaseCap || r.countLocked(entry.userID, entry.deviceID) >= directUserDeviceLeaseCap || r.countDeviceLocked(entry.deviceID) >= directDeviceLeaseCap {
		return errDirectLeaseCap
	}
	r.entries[entry.leaseID] = entry
	r.scheduleLocked(entry, onExpire)
	return nil
}

func (r *directLeaseRegistry) activate(leaseID string, expiresAt time.Time, onExpire func(*directLease)) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	entry := r.entries[leaseID]
	if entry == nil {
		return false
	}
	entry.active = true
	entry.expiresAt = expiresAt
	r.scheduleLocked(entry, onExpire)
	return true
}

func (r *directLeaseRegistry) remove(leaseID string) *directLease {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.removeLocked(leaseID)
}

// get returns the lease without removing it. Callers must not mutate the
// returned entry; use renew for that.
func (r *directLeaseRegistry) get(leaseID string) *directLease {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.entries[leaseID]
}

// renew extends an active lease that the given user and device own. The
// caller has already re-authorized the request; this only guards registry
// ownership, activation state, and the current deadline, so a renewal can
// never resurrect a lease that a revocation removed.
func (r *directLeaseRegistry) renew(leaseID string, userID string, deviceID string, expiresAt time.Time, onExpire func(*directLease)) (*directLease, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	entry := r.entries[leaseID]
	if entry == nil || !entry.active || entry.userID != userID || entry.deviceID != deviceID {
		return nil, false
	}
	entry.expiresAt = expiresAt
	r.scheduleLocked(entry, onExpire)
	return entry, true
}

// setClientID 记录持有租约的浏览器客户端（ADR-0118）。租约续约时刷新。
func (r *directLeaseRegistry) setClientID(leaseID string, clientID string) {
	if clientID == "" {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if entry := r.entries[leaseID]; entry != nil {
		entry.clientID = clientID
	}
}

// hasActiveForClient 报告某个客户端是否持有活跃租约（ADR-0118）。直连数据面
// 是客户端的另一个存在性通道：页面可能只靠直连活着。
func (r *directLeaseRegistry) hasActiveForClient(userID string, clientID string) bool {
	if userID == "" || clientID == "" {
		return false
	}
	now := time.Now()
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, entry := range r.entries {
		if entry.userID == userID && entry.clientID == clientID && entry.active && entry.expiresAt.After(now) {
			return true
		}
	}
	return false
}

func (r *directLeaseRegistry) removeOwned(userID string, deviceID string, leaseID string) *directLease {
	r.mu.Lock()
	defer r.mu.Unlock()
	entry := r.entries[leaseID]
	if entry == nil || entry.userID != userID || entry.deviceID != deviceID {
		return nil
	}
	return r.removeLocked(leaseID)
}

func (r *directLeaseRegistry) removeUser(userID string) []*directLease {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.removeWhereLocked(func(entry *directLease) bool { return entry.userID == userID })
}

func (r *directLeaseRegistry) removeUserDevice(userID string, deviceID string) []*directLease {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.removeWhereLocked(func(entry *directLease) bool { return entry.userID == userID && entry.deviceID == deviceID })
}

func (r *directLeaseRegistry) removeDevice(deviceID string) []*directLease {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.removeWhereLocked(func(entry *directLease) bool { return entry.deviceID == deviceID })
}

func (r *directLeaseRegistry) removeWhereLocked(match func(*directLease) bool) []*directLease {
	entries := make([]*directLease, 0)
	for leaseID, entry := range r.entries {
		if match(entry) {
			entries = append(entries, r.removeLocked(leaseID))
		}
	}
	return entries
}

func (r *directLeaseRegistry) countLocked(userID string, deviceID string) int {
	count := 0
	for _, entry := range r.entries {
		if entry.userID == userID && entry.deviceID == deviceID {
			count++
		}
	}
	return count
}

func (r *directLeaseRegistry) countDeviceLocked(deviceID string) int {
	count := 0
	for _, entry := range r.entries {
		if entry.deviceID == deviceID {
			count++
		}
	}
	return count
}

func (r *directLeaseRegistry) removeLocked(leaseID string) *directLease {
	entry := r.entries[leaseID]
	if entry == nil {
		return nil
	}
	delete(r.entries, leaseID)
	if entry.timer != nil {
		entry.timer.Stop()
	}
	if entry.userID != "" {
		if _, ok := r.recent[leaseID]; !ok {
			if len(r.recentOrder) >= directLeaseRecentCap {
				delete(r.recent, r.recentOrder[0])
				r.recentOrder = r.recentOrder[1:]
			}
			r.recentOrder = append(r.recentOrder, leaseID)
		}
		r.recent[leaseID] = directLeaseRef{userID: entry.userID, deviceID: entry.deviceID}
	}
	return entry
}

// userOf 反查租约的所属用户与设备：先查活跃租约，再查近期移除的记录。
func (r *directLeaseRegistry) userOf(leaseID string) (string, string, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if entry := r.entries[leaseID]; entry != nil {
		return entry.userID, entry.deviceID, true
	}
	if ref, ok := r.recent[leaseID]; ok {
		return ref.userID, ref.deviceID, true
	}
	return "", "", false
}

// hasActiveFor 报告用户在某设备上是否还有活跃（未过期）租约。
func (r *directLeaseRegistry) hasActiveFor(userID, deviceID string) bool {
	if userID == "" || deviceID == "" {
		return false
	}
	now := time.Now()
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, entry := range r.entries {
		if entry.userID == userID && entry.deviceID == deviceID && entry.active && entry.expiresAt.After(now) {
			return true
		}
	}
	return false
}

func (r *directLeaseRegistry) scheduleLocked(entry *directLease, onExpire func(*directLease)) {
	if entry.timer != nil {
		entry.timer.Stop()
	}
	delay := time.Until(entry.expiresAt)
	entry.timer = time.AfterFunc(maxDuration(delay, 0), func() {
		expired := r.remove(entry.leaseID)
		if expired != nil && expired.active {
			onExpire(expired)
		}
	})
}

func maxDuration(value time.Duration, minimum time.Duration) time.Duration {
	if value > minimum {
		return value
	}
	return minimum
}

func (s *Server) handleDirectConfig(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	deviceID := r.PathValue("id")
	if !s.canAccessDevice(user, deviceID, resourceRoleViewer) {
		writeError(w, http.StatusNotFound, "device_not_found", "device not found")
		return
	}
	stunURLs, err := s.directSettings.stunURLs()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "direct_unavailable", "direct mode is unavailable")
		return
	}
	// Pi 现在也能走直连（ADR-0097），所以任何有后端能力的设备都可以建立连接。
	enabled := len(stunURLs) > 0
	// The level is device-scoped, so it is answered once at config time and
	// re-decided at every renewal. See ADR-0094.
	writeJSON(w, http.StatusOK, directConfigResponse{Enabled: enabled, STUNURLs: stunURLs, ReadOnly: !s.canAccessDevice(user, deviceID, resourceRoleOperator)})
}

func (s *Server) handleDirectOffer(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	offerStarted := time.Now()
	deviceID := r.PathValue("id")
	// fail 统一记录一次失败的直连报价。Cloud 以前对 offer 完全不打日志，
	// 失败只出现在浏览器侧，无法统计成功率（ADR-0136）。
	fail := func(status int, code, message string) {
		zap.L().Warn("direct offer failed",
			zap.String("deviceID", deviceID),
			zap.String("code", code),
			zap.Int("status", status),
			zap.Duration("elapsed", time.Since(offerStarted)),
		)
		writeError(w, status, code, message)
	}
	user, sessionExpiry, ok := s.directSession(r)
	if !ok {
		fail(http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	if !s.canAccessDevice(user, deviceID, resourceRoleViewer) {
		fail(http.StatusNotFound, "device_not_found", "device not found")
		return
	}
	stunURLs, err := s.directSettings.stunURLs()
	if err != nil {
		fail(http.StatusInternalServerError, "direct_unavailable", "direct mode is unavailable")
		return
	}
	if len(stunURLs) == 0 {
		fail(http.StatusNotFound, "direct_disabled", "direct mode is disabled")
		return
	}
	var browserRequest browserDirectOfferRequest
	if err := readJSON(r, &browserRequest); err != nil || !validDirectSDP(browserRequest.OfferSDP) {
		fail(http.StatusBadRequest, "invalid_direct_offer", "invalid direct offer")
		return
	}
	tunnel := s.tunnels.get(deviceID)
	if tunnel == nil {
		fail(http.StatusServiceUnavailable, "agent_offline", "device agent is offline")
		return
	}
	leaseToken, err := randomToken()
	if err != nil {
		fail(http.StatusInternalServerError, "direct_unavailable", "direct mode is unavailable")
		return
	}
	now := time.Now().UTC()
	expiresAt, validLifetime := directLeaseExpiry(now, sessionExpiry)
	if !validLifetime {
		fail(http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	// Device-level operator access makes the lease writable. A viewer-only user
	// keeps a read-only lease, and a user whose access is only a project or
	// session share never reaches this handler with device access at all.
	readOnly := !s.canAccessDevice(user, deviceID, resourceRoleOperator)
	clientID := strings.TrimSpace(browserRequest.ClientID)
	if clientID != "" && !validWebClientID(clientID) {
		clientID = ""
	}
	lease := &directLease{leaseID: "lease_" + leaseToken, userID: user.ID, deviceID: deviceID, clientID: clientID, readOnly: readOnly, tunnel: tunnel, expiresAt: expiresAt}
	if err := s.directLeases.reserve(lease, s.expireDirectLease); err != nil {
		fail(http.StatusTooManyRequests, "direct_saturated", "direct lease limit reached")
		return
	}
	request := protocol.DirectOfferRequest{
		DeviceID: deviceID,
		LeaseID:  lease.leaseID,
		Scope: protocol.DirectAccessScope{
			FullDevice: true,
			ReadOnly:   readOnly,
			ExpiresAt:  expiresAt,
		},
		OfferSDP: browserRequest.OfferSDP,
		STUNURLs: stunURLs,
	}
	body, _ := json.Marshal(request)
	ctx, cancel := context.WithTimeout(r.Context(), directSignalingTimeout)
	response, err := tunnel.request(ctx, protocol.Envelope{Method: http.MethodPost, Path: protocol.DirectOfferPath, Body: body, CloudOrigin: true, Target: protocol.RouteTargetPi})
	cancel()
	if err != nil {
		s.discardDirectLease(lease)
		status, code := tunnelHTTPError(err)
		fail(status, code, "direct offer failed")
		return
	}
	answer, valid := validDirectAnswer(response, lease)
	if !valid {
		s.discardDirectLease(lease)
		fail(http.StatusBadGateway, "invalid_direct_answer", "invalid direct answer")
		return
	}
	currentUser, sessionExpiry, valid := s.directSession(r)
	if !valid || currentUser.ID != user.ID {
		s.discardDirectLease(lease)
		fail(http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	finalExpiry, validLifetime := directLeaseExpiry(time.Now().UTC(), sessionExpiry)
	if !validLifetime {
		s.discardDirectLease(lease)
		fail(http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	if answer.ExpiresAt.Before(finalExpiry) {
		finalExpiry = answer.ExpiresAt
	}
	if !finalExpiry.After(time.Now().UTC()) {
		s.discardDirectLease(lease)
		fail(http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	if !s.canAccessDevice(currentUser, deviceID, resourceRoleViewer) {
		s.discardDirectLease(lease)
		fail(http.StatusNotFound, "device_not_found", "device not found")
		return
	}
	if s.tunnels.get(deviceID) != tunnel {
		s.discardDirectLease(lease)
		fail(http.StatusServiceUnavailable, "tunnel_lost", "device agent is offline")
		return
	}
	if !s.directLeases.activate(lease.leaseID, finalExpiry, s.expireDirectLease) {
		s.closeDirectLease(lease, protocol.DirectCloseRequest{LeaseID: lease.leaseID})
		fail(http.StatusServiceUnavailable, "tunnel_lost", "device agent is offline")
		return
	}
	answer.ExpiresAt = finalExpiry
	// elapsed 覆盖 Cloud 到 Agent 抓 offer、Agent 收集候选并回答的完整信令
	// 往返，是诊断建立慢的关键数值（ADR-0136）。
	zap.L().Info("direct offer completed",
		zap.String("deviceID", deviceID),
		zap.String("leaseID", lease.leaseID),
		zap.Bool("readOnly", readOnly),
		zap.Int("stunServers", len(stunURLs)),
		zap.Duration("elapsed", time.Since(offerStarted)),
	)
	writeJSON(w, http.StatusOK, answer)
}

func (s *Server) discardDirectLease(lease *directLease) {
	s.directLeases.remove(lease.leaseID)
	s.closeDirectLease(lease, protocol.DirectCloseRequest{LeaseID: lease.leaseID})
}

func (s *Server) directSession(r *http.Request) (User, time.Time, bool) {
	cookie, err := r.Cookie(sessionCookieName)
	if err != nil {
		return User{}, time.Time{}, false
	}
	validation := s.auth.validateSession(cookie.Value)
	return validation.User, validation.ExpiresAt, validation.OK
}

func directLeaseExpiry(now, sessionExpiry time.Time) (time.Time, bool) {
	expiresAt := now.Add(protocol.DefaultDirectLeaseDuration)
	if maxExpiry := now.Add(protocol.MaxDirectLeaseDuration); expiresAt.After(maxExpiry) {
		expiresAt = maxExpiry
	}
	if sessionExpiry.Before(expiresAt) {
		expiresAt = sessionExpiry
	}
	return expiresAt, expiresAt.After(now)
}

func (s *Server) handleDirectRenew(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	user, sessionExpiry, ok := s.directSession(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	deviceID := r.PathValue("id")
	if !s.canAccessDevice(user, deviceID, resourceRoleViewer) {
		writeError(w, http.StatusNotFound, "device_not_found", "device not found")
		return
	}
	// An administrator who disables direct mode expects it to stop. The existing
	// lease keeps working until this renewal, which then refuses to extend it.
	stunURLs, err := s.directSettings.stunURLs()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "direct_unavailable", "direct mode is unavailable")
		return
	}
	if len(stunURLs) == 0 {
		writeError(w, http.StatusNotFound, "direct_disabled", "direct mode is disabled")
		return
	}
	var request browserDirectRenewRequest
	if err := readJSON(r, &request); err != nil || request.LeaseID == "" {
		writeError(w, http.StatusBadRequest, "invalid_direct_renew", "invalid direct renew")
		return
	}
	expiresAt, validLifetime := directLeaseExpiry(time.Now().UTC(), sessionExpiry)
	if !validLifetime {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	// A role grant can change without removing the lease, so a demotion must
	// surface here as a read-only level. Widening in place would let the Agent
	// keep accepting writes the user no longer has.
	readOnly := !s.canAccessDevice(user, deviceID, resourceRoleOperator)
	lease, tunnel, valid := s.renewableDirectLease(user.ID, deviceID, request.LeaseID, readOnly)
	if !valid {
		writeError(w, http.StatusNotFound, "direct_lease_not_found", "direct lease not found")
		return
	}
	// 续约说明这个客户端还活着：刷新租约的客户端 id，并刷新它的活动时间。
	if clientID := strings.TrimSpace(request.ClientID); validWebClientID(clientID) {
		s.directLeases.setClientID(lease.leaseID, clientID)
		if sessionToken, ok := s.authSessionTokenForRequest(r); ok {
			s.recordWebClientActivity(user.ID, sessionToken, clientID)
		}
	}
	body, _ := json.Marshal(protocol.DirectRenewRequest{LeaseID: lease.leaseID, ExpiresAt: expiresAt})
	ctx, cancel := context.WithTimeout(r.Context(), directSignalingTimeout)
	response, err := tunnel.request(ctx, protocol.Envelope{Method: http.MethodPost, Path: protocol.DirectRenewPath, Body: body, CloudOrigin: true, Target: protocol.RouteTargetPi})
	cancel()
	if err != nil {
		s.discardDirectLease(lease)
		status, code := tunnelHTTPError(err)
		writeError(w, status, code, "direct renew failed")
		return
	}
	answer, valid := validDirectRenewAnswer(response, lease, expiresAt)
	if !valid {
		s.discardDirectLease(lease)
		writeError(w, http.StatusBadGateway, "invalid_direct_renew", "invalid direct renew answer")
		return
	}
	currentUser, sessionExpiry, valid := s.directSession(r)
	if !valid || currentUser.ID != user.ID {
		s.discardDirectLease(lease)
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	finalExpiry, validLifetime := directLeaseExpiry(time.Now().UTC(), sessionExpiry)
	if !validLifetime {
		s.discardDirectLease(lease)
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	if answer.ExpiresAt.Before(finalExpiry) {
		finalExpiry = answer.ExpiresAt
	}
	if !finalExpiry.After(time.Now().UTC()) || !s.canAccessDevice(currentUser, deviceID, resourceRoleViewer) || s.tunnels.get(deviceID) != tunnel {
		s.discardDirectLease(lease)
		writeError(w, http.StatusServiceUnavailable, "tunnel_lost", "device agent is offline")
		return
	}
	if _, ok := s.directLeases.renew(lease.leaseID, user.ID, deviceID, finalExpiry, s.expireDirectLease); !ok {
		s.closeDirectLease(lease, protocol.DirectCloseRequest{LeaseID: lease.leaseID, Reason: "revoked"})
		writeError(w, http.StatusNotFound, "direct_lease_not_found", "direct lease not found")
		return
	}
	writeJSON(w, http.StatusOK, protocol.DirectRenewResponse{LeaseID: lease.leaseID, ExpiresAt: finalExpiry})
}

// renewableDirectLease resolves a lease the user and device own and keeps a
// reference to the tunnel that must still be current. A lease whose level no
// longer matches the current role is discarded so the Browser re-negotiates
// instead of continuing on a stale level.
func (s *Server) renewableDirectLease(userID string, deviceID string, leaseID string, readOnly bool) (*directLease, *agentTunnel, bool) {
	lease := s.directLeases.get(leaseID)
	if lease == nil || !lease.active || lease.userID != userID || lease.deviceID != deviceID {
		return nil, nil, false
	}
	if lease.readOnly != readOnly {
		s.discardDirectLease(lease)
		return nil, nil, false
	}
	if s.tunnels.get(deviceID) != lease.tunnel {
		s.discardDirectLease(lease)
		return nil, nil, false
	}
	return lease, lease.tunnel, true
}

func validDirectRenewAnswer(response protocol.Envelope, lease *directLease, requested time.Time) (protocol.DirectRenewResponse, bool) {
	if !response.OK || response.Status != http.StatusOK || len(response.Body) == 0 || len(response.Body) > directMaxSDPBytes {
		return protocol.DirectRenewResponse{}, false
	}
	var answer protocol.DirectRenewResponse
	if json.Unmarshal(response.Body, &answer) != nil || answer.LeaseID != lease.leaseID || answer.ExpiresAt.IsZero() || !answer.ExpiresAt.After(time.Now().UTC()) || answer.ExpiresAt.After(requested) {
		return protocol.DirectRenewResponse{}, false
	}
	return answer, true
}

func (s *Server) handleDirectClose(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	deviceID := r.PathValue("id")
	var request protocol.DirectCloseRequest
	if err := readJSON(r, &request); err != nil || request.LeaseID == "" {
		writeError(w, http.StatusBadRequest, "invalid_direct_close", "invalid direct close")
		return
	}
	lease := s.directLeases.removeOwned(user.ID, deviceID, request.LeaseID)
	if lease == nil {
		writeError(w, http.StatusNotFound, "direct_lease_not_found", "direct lease not found")
		return
	}
	if lease.active {
		s.closeDirectLease(lease, request)
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

func validDirectSDP(value string) bool {
	return len(value) > 0 && len(value) <= directMaxSDPBytes && strings.TrimSpace(value) != "" && protocol.ValidateDirectSDP(value) == nil
}

func validDirectAnswer(response protocol.Envelope, lease *directLease) (protocol.DirectOfferResponse, bool) {
	if !response.OK || response.Status != http.StatusOK || len(response.Body) == 0 || len(response.Body) > directMaxSDPBytes {
		return protocol.DirectOfferResponse{}, false
	}
	var answer protocol.DirectOfferResponse
	if json.Unmarshal(response.Body, &answer) != nil || answer.LeaseID != lease.leaseID || !validDirectSDP(answer.AnswerSDP) || answer.ExpiresAt.IsZero() || answer.ExpiresAt.After(lease.expiresAt) || !answer.ExpiresAt.After(time.Now().UTC()) {
		return protocol.DirectOfferResponse{}, false
	}
	return answer, true
}

func (s *Server) expireDirectLease(lease *directLease) {
	s.closeDirectLease(lease, protocol.DirectCloseRequest{LeaseID: lease.leaseID, Reason: "expired"})
}

func (s *Server) closeDirectLease(lease *directLease, request protocol.DirectCloseRequest) {
	// The lease owns its original tunnel. It may no longer be current after a
	// lifecycle operation or replacement, but closing it must never affect a
	// newly installed tunnel.
	request.LeaseID = lease.leaseID
	body, _ := json.Marshal(request)
	ctx, cancel := context.WithTimeout(context.Background(), directCloseTimeout)
	defer cancel()
	// 直连控制消息在 Agent 侧要求可信 Cloud 来源，offer 和 renew 都带这个标记；
	// 漏掉它会让 Agent 返回 403，进而把整条隧道当成关闭失败杀掉。
	response, err := lease.tunnel.request(ctx, protocol.Envelope{Method: http.MethodPost, Path: protocol.DirectClosePath, Body: body, CloudOrigin: true, Target: protocol.RouteTargetPi})
	if err != nil || !response.OK || response.Status < http.StatusOK || response.Status >= http.StatusMultipleChoices {
		lease.tunnel.forceClose()
	}
}

func (s *Server) closeActiveDirectLeases(leases []*directLease) {
	if len(leases) == 0 {
		return
	}
	completed := make([]<-chan struct{}, 0, len(leases))
	for _, lease := range leases {
		if !lease.active {
			continue
		}
		done := make(chan struct{})
		job := directCloseJob{lease: lease, request: protocol.DirectCloseRequest{LeaseID: lease.leaseID, Reason: "revoked"}, done: done}
		select {
		case s.directCloseQueue <- job:
			completed = append(completed, done)
		default:
			// A revoked lease must not remain usable when priority close cannot be
			// confirmed. Only tear down the tunnel if it is still this lease's tunnel.
			if s.tunnels.get(lease.deviceID) == lease.tunnel {
				lease.tunnel.forceClose()
			}
		}
	}
	for _, done := range completed {
		<-done
	}
}

func (s *Server) runDirectCloseWorker() {
	for job := range s.directCloseQueue {
		s.closeDirectLease(job.lease, job.request)
		if job.done != nil {
			close(job.done)
		}
	}
}
