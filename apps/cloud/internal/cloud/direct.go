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
}

type browserDirectOfferRequest struct {
	OfferSDP string `json:"offerSdp"`
}

type directLease struct {
	leaseID   string
	userID    string
	deviceID  string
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
}

var errDirectLeaseCap = errors.New("direct lease limit reached")

func newDirectLeaseRegistry() *directLeaseRegistry {
	return &directLeaseRegistry{entries: make(map[string]*directLease)}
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
	return entry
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
	if !protocol.SupportsOpencode(s.devices.backendKind(deviceID)) {
		writeJSON(w, http.StatusOK, directConfigResponse{Enabled: false, STUNURLs: nil})
		return
	}
	stunURLs, err := s.directSettings.stunURLs()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "direct_unavailable", "direct mode is unavailable")
		return
	}
	writeJSON(w, http.StatusOK, directConfigResponse{Enabled: len(stunURLs) > 0, STUNURLs: stunURLs})
}

func (s *Server) handleDirectOffer(w http.ResponseWriter, r *http.Request) {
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
	if !protocol.SupportsOpencode(s.devices.backendKind(deviceID)) {
		writeError(w, http.StatusNotImplemented, "direct_not_supported", "direct mode is not supported for pi devices")
		return
	}
	stunURLs, err := s.directSettings.stunURLs()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "direct_unavailable", "direct mode is unavailable")
		return
	}
	if len(stunURLs) == 0 {
		writeError(w, http.StatusNotFound, "direct_disabled", "direct mode is disabled")
		return
	}
	var browserRequest browserDirectOfferRequest
	if err := readJSON(r, &browserRequest); err != nil || !validDirectSDP(browserRequest.OfferSDP) {
		writeError(w, http.StatusBadRequest, "invalid_direct_offer", "invalid direct offer")
		return
	}
	tunnel := s.tunnels.get(deviceID)
	if tunnel == nil {
		writeError(w, http.StatusServiceUnavailable, "agent_offline", "device agent is offline")
		return
	}
	leaseToken, err := randomToken()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "direct_unavailable", "direct mode is unavailable")
		return
	}
	now := time.Now().UTC()
	expiresAt, validLifetime := directLeaseExpiry(now, sessionExpiry)
	if !validLifetime {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	lease := &directLease{leaseID: "lease_" + leaseToken, userID: user.ID, deviceID: deviceID, tunnel: tunnel, expiresAt: expiresAt}
	if err := s.directLeases.reserve(lease, s.expireDirectLease); err != nil {
		writeError(w, http.StatusTooManyRequests, "direct_saturated", "direct lease limit reached")
		return
	}
	request := protocol.DirectOfferRequest{
		DeviceID: deviceID,
		LeaseID:  lease.leaseID,
		Scope: protocol.DirectAccessScope{
			FullDevice: true,
			ReadOnly:   true,
			ExpiresAt:  expiresAt,
		},
		OfferSDP: browserRequest.OfferSDP,
		STUNURLs: stunURLs,
	}
	body, _ := json.Marshal(request)
	ctx, cancel := context.WithTimeout(r.Context(), directSignalingTimeout)
	response, err := tunnel.request(ctx, protocol.Envelope{Method: http.MethodPost, Path: protocol.DirectOfferPath, Body: body, CloudOrigin: true, Target: protocol.RouteTargetOpencode})
	cancel()
	if err != nil {
		s.discardDirectLease(lease)
		status, code := tunnelHTTPError(err)
		writeError(w, status, code, "direct offer failed")
		return
	}
	answer, valid := validDirectAnswer(response, lease)
	if !valid {
		s.discardDirectLease(lease)
		writeError(w, http.StatusBadGateway, "invalid_direct_answer", "invalid direct answer")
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
	if !finalExpiry.After(time.Now().UTC()) {
		s.discardDirectLease(lease)
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	if !s.canAccessDevice(currentUser, deviceID, resourceRoleViewer) {
		s.discardDirectLease(lease)
		writeError(w, http.StatusNotFound, "device_not_found", "device not found")
		return
	}
	if s.tunnels.get(deviceID) != tunnel {
		s.discardDirectLease(lease)
		writeError(w, http.StatusServiceUnavailable, "tunnel_lost", "device agent is offline")
		return
	}
	if !s.directLeases.activate(lease.leaseID, finalExpiry, s.expireDirectLease) {
		s.closeDirectLease(lease, protocol.DirectCloseRequest{LeaseID: lease.leaseID})
		writeError(w, http.StatusServiceUnavailable, "tunnel_lost", "device agent is offline")
		return
	}
	answer.ExpiresAt = finalExpiry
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
	response, err := lease.tunnel.request(ctx, protocol.Envelope{Method: http.MethodPost, Path: protocol.DirectClosePath, Body: body, Target: protocol.RouteTargetOpencode})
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
