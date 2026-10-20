package cloud

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

var Version = "dev"
var BuildTime = "unknown"

type currentUserContextKey struct{}

// deviceLockRegistry hands out an independent semaphore per device, with
// reference counting so entries are removed when the last waiter finishes.
//
// Each per-device semaphore is a buffered channel of capacity one, which
// supports both blocking acquisition (lock) and context-aware acquisition
// (lockContext). Canceled waiters decrement their reference count and clean
// up the registry entry safely without ever holding the token.
//
// Lock ordering: a caller that needs both a device lock and the server-wide
// deviceLifecycleMu must acquire the device lock first and release it last.
// Single-device paths (tunnel admission, metadata persistence) hold only the
// device lock, so a large catalog write for one device never serializes other
// devices' lifecycle operations behind a server-wide lock.
type deviceLockRegistry struct {
	mu    sync.Mutex
	locks map[string]*deviceLockEntry
}

type deviceLockEntry struct {
	token chan struct{}
	refs  int
}

func newDeviceLockRegistry() *deviceLockRegistry {
	return &deviceLockRegistry{locks: make(map[string]*deviceLockEntry)}
}

func (r *deviceLockRegistry) acquireEntry(deviceID string) *deviceLockEntry {
	r.mu.Lock()
	defer r.mu.Unlock()
	entry := r.locks[deviceID]
	if entry == nil {
		entry = &deviceLockEntry{token: make(chan struct{}, 1)}
		r.locks[deviceID] = entry
	}
	entry.refs++
	return entry
}

func (r *deviceLockRegistry) releaseEntry(deviceID string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	entry := r.locks[deviceID]
	if entry == nil {
		return
	}
	entry.refs--
	if entry.refs == 0 {
		delete(r.locks, deviceID)
	}
}

// lock acquires the per-device lock and returns a release function. It blocks
// until the lock is available, using a background context so behavior is
// equivalent to the previous sync.Mutex implementation.
func (r *deviceLockRegistry) lock(deviceID string) func() {
	release, err := r.lockContext(context.Background(), deviceID)
	if err != nil {
		panic("deviceLockRegistry.lock: background context returned error")
	}
	return release
}

// lockContext attempts to acquire the per-device lock, honoring ctx
// cancelation. On success it returns a release function and nil error. If ctx
// is canceled before the lock is acquired, it returns nil, ctx.Err() and no
// reference is retained.
func (r *deviceLockRegistry) lockContext(ctx context.Context, deviceID string) (func(), error) {
	entry := r.acquireEntry(deviceID)
	select {
	case entry.token <- struct{}{}:
		return func() {
			<-entry.token
			r.releaseEntry(deviceID)
		}, nil
	case <-ctx.Done():
		r.releaseEntry(deviceID)
		return nil, ctx.Err()
	}
}

type Server struct {
	config                Config
	auth                  *authStore
	mailer                mailer
	turnstile             turnstileVerifier
	devices               *deviceStore
	resources             *resourceStore
	notifications         *notificationStore
	notificationEvents    *notificationHub
	tunnels               *tunnelRegistry
	events                *eventHub
	grantEvents           *grantEventHub
	preferenceEvents      *sessionPreferenceEventHub
	sessionDeletionEvents *sessionDeletionEventHub
	eventBridges          *deviceEventBridges
	piEventBridges        *deviceEventBridges
	directLeases          *directLeaseRegistry
	directSettings        *directSettingsStore
	directCloseQueue      chan directCloseJob
	// piNotify 支撑 ADR-0099：presence 登记表与提示发起者记录。
	piNotifyPresence       *piPresenceRegistry
	piPromptActors         *piPromptActorStore
	pushDB                 *sql.DB
	promptWatchStore       *promptWatchStore
	promptWatchCoordinator *promptWatchCoordinator
	pushDispatcher         *pushDispatcher
	serverChan             *serverChanStore
	serverChanDispatcher   *serverChanDispatcher
	serverChanInteractions *serverChanInteractionCoordinator
	deviceLifecycleMu      sync.Mutex
	deviceLocks            *deviceLockRegistry
	// piCatalogMu 保护 piCatalog。快照让项目目录直接从设备推送结果组装，
	// 不再逐次经隧道读取设备（ADR-0113）。
	piCatalogMu sync.RWMutex
	piCatalog   map[string]piCatalogSnapshot
	// piOperationLocks serializes authoritative Pi session operations and
	// catalog snapshots without blocking tunnel lifecycle changes.
	piOperationLocks *deviceLockRegistry
	// userOpLocks serializes per-user coding-agent operations with admin user
	// disable. A coding-agent operation acquires its user's lock before the
	// Pi operation and per-device locks (lock order: user -> Pi operation ->
	// device -> deviceLifecycleMu), and
	// admin disable acquires the target user's lock before mutating, so a
	// disable waits for an already-authorized operation to finish and later
	// operations fail. The lock is released before any network write.
	userOpLocks *deviceLockRegistry
	// deliveryLocks provides per-subscription synchronization for outbox
	// delivery. A delivery claims its subscription for the whole send, and
	// session/user invalidation and endpoint reassociation take the same
	// per-subscription locks, so a logout/disable/reassociation either blocks a
	// not-yet-started send or is ordered after an in-flight one. Unlike a single
	// global lock, one slow endpoint delays only its own subscription's
	// operations, never every user's revocation.
	deliveryLocks *pushDeliveryRegistry
	mux           *http.ServeMux
	startupErr    error
}

// NewServer builds a Cloud server with the production direct-close worker pool
// of directCloseWorkerCount workers. Tests that do not exercise direct leases
// can construct a server without the pool via the unexported newServer.
func NewServer(config Config) *Server {
	return newServer(config, directCloseWorkerCount)
}

// newServer builds a Cloud server starting exactly directCloseWorkers
// direct-close worker goroutines. The public NewServer always passes
// directCloseWorkerCount; the narrow option exists so tests that do not
// exercise direct leases can avoid the pool. With a count of zero,
// closeActiveDirectLeases falls back to tearing down a revoked lease's tunnel
// synchronously when a priority close cannot be confirmed.
func newServer(config Config, directCloseWorkers int) *Server {
	startupErr := config.Validate()
	db, err := openCloudDB(config.DBPath)
	if err != nil && startupErr == nil {
		startupErr = err
	}
	devices, err := newDeviceStore(db)
	if err != nil {
		devices = &deviceStore{devices: make(map[string]*Device)}
	}
	if startupErr == nil {
		startupErr = err
	}
	auth, err := newAuthStore(config, db)
	if err != nil && startupErr == nil {
		startupErr = err
	}
	if auth == nil {
		auth, _ = newAuthStore(config, nil)
	}
	server := &Server{
		config:                config,
		auth:                  auth,
		mailer:                newMailsDevMailer(config),
		turnstile:             newTurnstileVerifier(config),
		devices:               devices,
		resources:             newResourceStore(db, config.ResourceHMACSecret),
		tunnels:               newTunnelRegistry(),
		events:                newEventHub(),
		notifications:         newNotificationStore(db),
		notificationEvents:    newNotificationHub(),
		grantEvents:           newGrantEventHub(),
		preferenceEvents:      newSessionPreferenceEventHub(),
		sessionDeletionEvents: newSessionDeletionEventHub(),
		eventBridges:          newDeviceEventBridges(),
		piEventBridges:        newPiEventBridges(),
		directLeases:          newDirectLeaseRegistry(),
		directSettings:        newDirectSettingsStore(db),
		directCloseQueue:      make(chan directCloseJob, directGlobalLeaseCap),
		piNotifyPresence:      newPiPresenceRegistry(),
		piPromptActors:        newPiPromptActorStore(),
		pushDB:                db,
		promptWatchStore:      newPromptWatchStore(db),
		serverChan:            newServerChanStore(db),
		deviceLocks:           newDeviceLockRegistry(),
		piOperationLocks:      newDeviceLockRegistry(),
		userOpLocks:           newDeviceLockRegistry(),
		mux:                   http.NewServeMux(),
		deliveryLocks:         newPushDeliveryRegistry(),
		startupErr:            startupErr,
	}
	server.promptWatchCoordinator = newPromptWatchCoordinator(server)
	server.pushDispatcher = newPushDispatcher(server)
	server.serverChanDispatcher = newServerChanDispatcher(server)
	server.serverChanInteractions = newServerChanInteractionCoordinator(server)
	auth.sessionPushInvalidator = server.invalidateSessionAndPush
	auth.userPushInvalidatorTx = server.invalidateUserPushStateTx
	for range directCloseWorkers {
		go server.runDirectCloseWorker()
	}
	if db != nil {
		if err := server.discardUnconfirmedPromptWatchesOnStartup(); err != nil && startupErr == nil {
			startupErr = err
		}
		server.promptWatchCoordinator.start()
		if server.pushDispatcher != nil {
			server.pushDispatcher.start()
		}
		if server.serverChanDispatcher != nil {
			server.serverChanDispatcher.start()
		}
		if server.serverChanInteractions != nil {
			server.serverChanInteractions.start()
		}
	}
	server.routes()
	return server
}

func (s *Server) Handler() http.Handler {
	return s.mux
}

func (s *Server) ListenAndServe() error {
	if s.startupErr != nil {
		return s.startupErr
	}
	if s.config.SocketPath != "" {
		_ = os.Remove(s.config.SocketPath)
		listener, err := net.Listen("unix", s.config.SocketPath)
		if err != nil {
			return err
		}
		defer listener.Close()
		return http.Serve(listener, s.Handler())
	}
	return http.ListenAndServe(s.config.Addr, s.Handler())
}

func (s *Server) routes() {
	s.mux.HandleFunc("GET /healthz", s.handleHealth)
	s.mux.HandleFunc("GET /api/health", s.handleHealth)
	s.mux.HandleFunc("POST /api/auth/login", s.handleLogin)
	s.mux.HandleFunc("GET /api/auth/registration-config", s.handleRegistrationConfig)
	s.mux.HandleFunc("POST /api/auth/register/start", s.handleRegisterStart)
	s.mux.HandleFunc("POST /api/auth/register/verify", s.handleRegisterVerify)
	s.mux.HandleFunc("POST /api/auth/logout", s.requireAuth(s.handleLogout))
	s.mux.HandleFunc("POST /api/auth/change-password", s.requireAuth(s.handleChangePassword))
	s.mux.HandleFunc("GET /api/me", s.requireAuth(s.handleMe))
	s.mux.HandleFunc("GET /api/admin/users", s.requireAdmin(s.handleAdminListUsers))
	s.mux.HandleFunc("POST /api/admin/users", s.requireAdmin(s.handleAdminCreateUser))
	s.mux.HandleFunc("PATCH /api/admin/users/{id}", s.requireAdmin(s.handleAdminUpdateUser))
	s.mux.HandleFunc("POST /api/admin/users/{id}/reset-password", s.requireAdmin(s.handleAdminResetUserPassword))
	s.mux.HandleFunc("POST /api/admin/users/{id}/disable", s.requireAdmin(s.handleAdminDisableUser))
	s.mux.HandleFunc("POST /api/admin/users/{id}/enable", s.requireAdmin(s.handleAdminEnableUser))
	s.mux.HandleFunc("GET /api/admin/registration/settings", s.requireAdmin(s.handleAdminRegistrationSettings))
	s.mux.HandleFunc("PATCH /api/admin/registration/settings", s.requireAdmin(s.handleAdminUpdateRegistrationSettings))
	s.mux.HandleFunc("GET /api/admin/direct/settings", s.requireAdmin(s.handleAdminDirectSettings))
	s.mux.HandleFunc("PATCH /api/admin/direct/settings", s.requireAdmin(s.handleAdminUpdateDirectSettings))
	s.mux.HandleFunc("GET /api/admin/invites", s.requireAdmin(s.handleAdminListInvites))
	s.mux.HandleFunc("POST /api/admin/invites", s.requireAdmin(s.handleAdminCreateInvite))
	s.mux.HandleFunc("POST /api/admin/invites/{id}/disable", s.requireAdmin(s.handleAdminDisableInvite))
	s.mux.HandleFunc("POST /api/admin/invites/{id}/enable", s.requireAdmin(s.handleAdminEnableInvite))
	s.mux.HandleFunc("DELETE /api/admin/invites/{id}", s.requireAdmin(s.handleAdminDeleteInvite))
	s.mux.HandleFunc("POST /api/log/frontend", s.requireAuth(s.handleFrontendLog))
	s.mux.HandleFunc("GET /api/notifications", s.requireAuth(s.handleListNotifications))
	s.mux.HandleFunc("POST /api/notifications", s.requireAuth(s.handleCreateNotification))
	s.mux.HandleFunc("POST /api/notifications/read", s.requireAuth(s.handleReadNotifications))
	s.mux.HandleFunc("GET /api/notifications/serverchan", s.requireAuth(s.handleGetServerChanConfig))
	s.mux.HandleFunc("PUT /api/notifications/serverchan", s.requireAuth(s.handleUpdateServerChanConfig))
	s.mux.HandleFunc("DELETE /api/notifications/serverchan", s.requireAuth(s.handleDeleteServerChanConfig))
	s.mux.HandleFunc("POST /api/notifications/serverchan/test", s.requireAuth(s.handleTestServerChanPush))
	s.mux.HandleFunc("DELETE /api/notifications/{id}", s.requireAuth(s.handleDeleteNotification))
	s.mux.HandleFunc("DELETE /api/notifications", s.requireAuth(s.handleClearNotifications))
	s.mux.HandleFunc("GET /api/notifications/events", s.requireAuth(s.handleNotificationEvents))
	s.mux.HandleFunc("GET /api/interactions/events", s.requireAuth(s.handleAccountInteractionEvents))
	s.mux.HandleFunc("GET /api/push/config", s.requireAuth(s.handleGetPushConfig))
	s.mux.HandleFunc("PUT /api/push/subscriptions", s.requireAuth(s.handlePutPushSubscription))
	s.mux.HandleFunc("DELETE /api/push/subscriptions", s.requireAuth(s.handleDeletePushSubscription))
	s.mux.HandleFunc("POST /api/push/subscriptions/activity", s.requireAuth(s.handlePushSubscriptionActivity))
	s.mux.HandleFunc("GET /api/resources/projects", s.requireAuth(s.handleListResourceProjects))
	s.mux.HandleFunc("GET /api/resources/sessions", s.requireAuth(s.handleListResourceSessions))
	s.mux.HandleFunc("GET /api/resources/projects/{id}/session-preferences", s.requireAuth(s.handleListSessionPreferences))
	s.mux.HandleFunc("GET /api/resources/projects/{id}/sessions", s.requireAuth(s.handleListProjectSessions))
	s.mux.HandleFunc("GET /api/resources/projects/{id}", s.requireAuth(s.handleResolveProject))
	s.mux.HandleFunc("DELETE /api/resources/projects/{id}", s.requireAuth(s.handleDeleteResourceProject))
	s.mux.HandleFunc("PUT /api/resources/sessions/{id}/preference", s.requireAuth(s.handleUpdateSessionPreference))
	s.mux.HandleFunc("DELETE /api/resources/sessions/{id}", s.requireAuth(s.handleDeleteResourceSession))
	s.mux.HandleFunc("GET /api/resources/sessions/{id}", s.requireAuth(s.handleResolveSession))
	s.mux.HandleFunc("GET /api/shares/mine", s.requireAuth(s.handleListMyShares))
	s.mux.HandleFunc("GET /api/shares", s.requireAuth(s.handleListShares))
	s.mux.HandleFunc("POST /api/shares", s.requireAuth(s.handleCreateShare))
	s.mux.HandleFunc("PATCH /api/shares/{id}", s.requireAuth(s.handleUpdateShare))
	s.mux.HandleFunc("DELETE /api/shares/{id}", s.requireAuth(s.handleDeleteShare))
	s.mux.HandleFunc("GET /api/devices", s.requireAuth(s.handleListDevices))
	s.mux.HandleFunc("POST /api/devices", s.requireAuth(s.handleCreateDevice))
	s.mux.HandleFunc("POST /api/devices/{id}/revoke", s.requireAuth(s.handleRevokeDevice))
	s.mux.HandleFunc("POST /api/devices/{id}/credentials/rotate", s.requireAuth(s.handleRotateDeviceCredentials))
	s.mux.HandleFunc("DELETE /api/devices/{id}", s.requireAuth(s.handleDeleteDevice))
	s.mux.HandleFunc("POST /api/devices/{id}/rpc", s.requireAuth(s.handleDeviceRPC))
	s.mux.HandleFunc("POST /api/devices/{id}/coding-agent", s.requireAuth(s.handleDeviceCodingAgent))
	s.mux.HandleFunc("GET /api/devices/{id}/coding-agent/events", s.requireAuth(s.handleDevicePiEvents))
	s.mux.HandleFunc("POST /api/devices/{id}/attachments", s.requireAuth(s.handleDeviceAttachments))
	s.mux.HandleFunc("GET /api/devices/{id}/attachments/preview", s.requireAuth(s.handleDeviceAttachmentPreview))
	s.mux.HandleFunc("GET /api/devices/{id}/attachments/download", s.requireAuth(s.handleDeviceAttachmentDownload))
	s.mux.HandleFunc("POST /api/devices/{id}/opencode", s.requireAuth(s.handleDeviceOpencode))
	s.mux.HandleFunc("GET /api/devices/{id}/opencode/events", s.requireAuth(s.handleDeviceOpencodeEvents))
	s.mux.HandleFunc("GET /api/devices/{id}/opencode/events/ws", s.requireAuth(s.handleDeviceOpencodeEventsWS))
	s.mux.HandleFunc("GET /api/devices/{id}/control/events/ws", s.requireAuth(s.handleDeviceControlEventsWS))
	s.mux.HandleFunc("GET /api/devices/{id}/direct/config", s.requireAuth(s.handleDirectConfig))
	s.mux.HandleFunc("POST /api/devices/{id}/direct/offer", s.requireAuth(s.handleDirectOffer))
	s.mux.HandleFunc("POST /api/devices/{id}/direct/renew", s.requireAuth(s.handleDirectRenew))
	s.mux.HandleFunc("POST /api/devices/{id}/direct/close", s.requireAuth(s.handleDirectClose))
	s.mux.HandleFunc("GET /agent/connect", s.handleAgentTunnel)
	s.mux.HandleFunc("GET /", s.handleWeb)
}

func (s *Server) handleRegistrationConfig(w http.ResponseWriter, r *http.Request) {
	settings, err := s.auth.registrationSettings()
	if err != nil {
		writeJSON(w, http.StatusOK, registrationSettings{})
		return
	}
	writeJSON(w, http.StatusOK, settings)
}

func (s *Server) handleRegisterStart(w http.ResponseWriter, r *http.Request) {
	var request registerStartRequest
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", "invalid registration request")
		return
	}
	settings, err := s.auth.registrationSettings()
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "registration_unavailable", "registration is not available")
		return
	}
	if !settings.Enabled {
		writeError(w, http.StatusForbidden, "registration_disabled", "registration is disabled")
		return
	}
	if s.turnstile == nil {
		writeError(w, http.StatusServiceUnavailable, "turnstile_not_configured", "registration verification is not configured")
		return
	}
	if err := s.turnstile.Verify(request.TurnstileToken, remoteIP(r)); err != nil {
		code := "turnstile_failed"
		status := http.StatusBadRequest
		if err.Error() == "turnstile is not configured" {
			code = "turnstile_not_configured"
			status = http.StatusServiceUnavailable
		}
		writeError(w, status, code, err.Error())
		return
	}
	if err := s.auth.startRegistration(request, s.mailer, settings); err != nil {
		code := "registration_failed"
		status := http.StatusBadRequest
		if err.Error() == "email service is not configured" {
			code = "email_not_configured"
			status = http.StatusServiceUnavailable
		} else if err.Error() == "registration is disabled" {
			code = "registration_disabled"
			status = http.StatusForbidden
		}
		writeError(w, status, code, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleRegisterVerify(w http.ResponseWriter, r *http.Request) {
	var request registerVerifyRequest
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", "invalid verification request")
		return
	}
	user, token, err := s.auth.verifyRegistration(request)
	if err != nil {
		writeError(w, http.StatusBadRequest, "registration_verify_failed", err.Error())
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    token,
		Path:     "/",
		HttpOnly: true,
		Secure:   s.config.SecureCookies(),
		SameSite: http.SameSiteLaxMode,
		MaxAge:   int(s.config.AuthSessionTTL().Seconds()),
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "user": user})
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"healthy":   true,
		"service":   "cloud",
		"version":   Version,
		"buildTime": BuildTime,
	})
}

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	var request loginRequest
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", "invalid login request")
		return
	}

	token, err := s.auth.login(request.Username, request.Password)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "invalid_credentials", "invalid credentials")
		return
	}

	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    token,
		Path:     "/",
		HttpOnly: true,
		Secure:   s.config.SecureCookies(),
		SameSite: http.SameSiteLaxMode,
		MaxAge:   int(s.config.AuthSessionTTL().Seconds()),
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	user, _ := s.currentUser(r)
	if cookie, err := r.Cookie(sessionCookieName); err == nil {
		// The session and its push state (subscriptions, outbox rows, prompt
		// watches) are removed together under the delivery locks. A lock
		// discovery or store failure fails closed: the logout reports the
		// project's normal server error and leaves the session and cookie
		// intact so the caller can retry, rather than reporting success while
		// push state may still be bound to a live session.
		if !s.invalidateSessionAndPush(cookie.Value) {
			writeError(w, http.StatusServiceUnavailable, "push_state_unavailable", "could not clear push state for the session")
			return
		}
	}
	s.closeActiveDirectLeases(s.directLeases.removeUser(user.ID))
	http.SetCookie(w, &http.Cookie{
		Name:     sessionCookieName,
		Value:    "",
		Path:     "/",
		HttpOnly: true,
		Secure:   s.config.SecureCookies(),
		SameSite: http.SameSiteLaxMode,
		MaxAge:   -1,
	})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request) {
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	writeJSON(w, http.StatusOK, user)
}

func (s *Server) handleChangePassword(w http.ResponseWriter, r *http.Request) {
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	var request changePasswordRequest
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", "invalid password request")
		return
	}
	// changePassword atomically updates the password and invalidates every user
	// session and the push state bound to them; lock the user's subscriptions so
	// no in-flight send can race the invalidation. A lock-discovery failure
	// fails closed: the change is refused rather than running unlocked.
	unlock, err := s.lockUserSubscriptions(user.ID)
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "push_state_unavailable", "could not lock push subscriptions")
		return
	}
	err = s.auth.changePassword(user.ID, request.CurrentPassword, request.NewPassword)
	unlock()
	if err != nil {
		writeError(w, http.StatusBadRequest, "password_change_failed", err.Error())
		return
	}
	s.closeActiveDirectLeases(s.directLeases.removeUser(user.ID))
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) requireAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		cookie, err := r.Cookie(sessionCookieName)
		token := ""
		if cookie != nil {
			token = cookie.Value
		}
		validation := s.auth.validateSession(token)
		if err != nil || !validation.OK {
			diagnostic := validation.Diagnostic
			zap.L().Warn("auth required request rejected", append(requestLogFields(r),
				zap.Bool("hasSessionCookie", token != ""),
				zap.String("sessionTokenPrefix", tokenPrefix(token)),
				zap.String("sessionTokenFingerprint", sessionTokenFingerprint(token)),
				zap.String("reason", diagnostic.Reason),
				zap.String("dbError", diagnostic.DBError),
				zap.Bool("temporary", diagnostic.Temporary),
				zap.Bool("sessionExists", diagnostic.Exists),
				zap.Bool("sessionExpired", diagnostic.Expired),
				zap.Bool("userDisabled", diagnostic.UserDisabled),
				zap.String("userID", diagnostic.UserID),
				zap.String("username", diagnostic.Username),
				zap.String("expiresAt", diagnostic.ExpiresAt),
			)...)
			if diagnostic.Temporary {
				writeError(w, http.StatusServiceUnavailable, "auth_unavailable", "authentication is temporarily unavailable")
				return
			}
			writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
			return
		}
		ctx := context.WithValue(r.Context(), currentUserContextKey{}, validation.User)
		next(w, r.WithContext(ctx))
	}
}

func (s *Server) requireAdmin(next http.HandlerFunc) http.HandlerFunc {
	return s.requireAuth(func(w http.ResponseWriter, r *http.Request) {
		if s.auth.db == nil {
			writeError(w, http.StatusServiceUnavailable, "admin_unavailable", "admin user management requires database auth")
			return
		}
		user, ok := s.currentUser(r)
		if !ok || user.Role != "admin" {
			writeError(w, http.StatusForbidden, "admin_required", "admin access required")
			return
		}
		next(w, r)
	})
}

func (s *Server) currentUser(r *http.Request) (User, bool) {
	if user, ok := r.Context().Value(currentUserContextKey{}).(User); ok {
		return user, true
	}
	cookie, err := r.Cookie(sessionCookieName)
	if err != nil {
		return User{}, false
	}
	return s.auth.userForToken(cookie.Value)
}

func remoteIP(r *http.Request) string {
	for _, header := range []string{"CF-Connecting-IP", "X-Forwarded-For", "X-Real-IP"} {
		value := r.Header.Get(header)
		if value == "" {
			continue
		}
		if header == "X-Forwarded-For" {
			if host, _, ok := strings.Cut(value, ","); ok {
				return strings.TrimSpace(host)
			}
		}
		return strings.TrimSpace(value)
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return ""
	}
	return host
}

func requestLogFields(r *http.Request) []zap.Field {
	cookieNames := make([]string, 0, len(r.Cookies()))
	for _, cookie := range r.Cookies() {
		cookieNames = append(cookieNames, cookie.Name)
	}
	return []zap.Field{
		zap.String("method", r.Method),
		zap.String("path", r.URL.Path),
		zap.String("query", r.URL.RawQuery),
		zap.String("remoteIP", remoteIP(r)),
		zap.String("userAgent", r.UserAgent()),
		zap.String("referer", r.Referer()),
		zap.String("origin", r.Header.Get("Origin")),
		zap.String("accept", r.Header.Get("Accept")),
		zap.Strings("cookieNames", cookieNames),
	}
}

func tokenPrefix(token string) string {
	if len(token) <= 8 {
		return token
	}
	return token[:8]
}

func (s *Server) handleListDevices(w http.ResponseWriter, r *http.Request) {
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"devices": s.devices.list(user, s.resources.visibleDeviceRoles(user.ID))})
}

func (s *Server) canAccessDevice(user User, deviceID string, minRole string) bool {
	if !s.devices.active(deviceID) {
		return false
	}
	if s.devices.owns(user, deviceID) {
		return true
	}
	return s.devices.canAccess(user, deviceID, s.resources.hasGrant(resourceTypeDevice, deviceID, user.ID, minRole))
}

// isActiveAdmin reports whether the user is a currently-enabled admin. Used
// to authorize tombstone retries without revealing the tombstone's existence.
func (s *Server) isActiveAdmin(user User) bool {
	if user.ID == "" {
		return false
	}
	return user.Role == "admin" && !user.Disabled
}

func (s *Server) canAccessProject(user User, projectID string, minRole string) bool {
	project, err := s.resources.projectByID(projectID)
	if err != nil {
		return false
	}
	if user.Role == "admin" || project.OwnerUserID == user.ID {
		return true
	}
	if s.canAccessDevice(user, project.DeviceID, minRole) {
		return true
	}
	return s.resources.hasGrant(resourceTypeProject, project.ID, user.ID, minRole)
}

func (s *Server) canAccessSession(user User, sessionID string, minRole string) bool {
	session, err := s.resources.sessionByID(sessionID)
	if err != nil {
		return false
	}
	return s.canAccessSessionResource(user, session, minRole)
}

// canAccessSessionResource authorizes a user against an already-fetched session
// resource using its exact DeviceID/ProjectID/Owner fields plus current
// active-device and grant semantics. Callers that already hold the resource
// (idle watch scope and completion) use it so one fetch supplies both the
// authorization decision and any presentation metadata (ADR-0041); a metadata
// upsert cannot swap resource scope between the two.
func (s *Server) canAccessSessionResource(user User, session sessionResource, minRole string) bool {
	if user.Role == "admin" || session.OwnerUserID == user.ID {
		return true
	}
	if s.canAccessDevice(user, session.DeviceID, minRole) {
		return true
	}
	if session.ProjectID != "" && s.canAccessProject(user, session.ProjectID, minRole) {
		return true
	}
	return s.resources.hasGrant(resourceTypeSession, session.ID, user.ID, minRole)
}

func (s *Server) projectAccessRole(user User, project projectResource) string {
	role := s.projectDirectAccessRole(user, project)
	return bestResourceRole(role, s.resources.sessionGrantRoleForProject(project.ID, user.ID))
}

func (s *Server) projectDirectAccessRole(user User, project projectResource) string {
	if user.Role == "admin" || project.OwnerUserID == user.ID || s.devices.owns(user, project.DeviceID) {
		return "owner"
	}
	role := s.resources.grantRole(resourceTypeDevice, project.DeviceID, user.ID)
	role = bestResourceRole(role, s.resources.grantRole(resourceTypeProject, project.ID, user.ID))
	return role
}

func (s *Server) sessionAccessRole(user User, session sessionResource) string {
	if user.Role == "admin" || session.OwnerUserID == user.ID || s.devices.owns(user, session.DeviceID) {
		return "owner"
	}
	role := s.resources.grantRole(resourceTypeDevice, session.DeviceID, user.ID)
	if session.ProjectID != "" {
		role = bestResourceRole(role, s.resources.grantRole(resourceTypeProject, session.ProjectID, user.ID))
	}
	role = bestResourceRole(role, s.resources.grantRole(resourceTypeSession, session.ID, user.ID))
	return role
}

func bestResourceRole(current string, next string) string {
	if roleRank(next) > roleRank(current) {
		return next
	}
	return current
}

// isPiBackendProject reports whether the project's own backend provenance is
// Pi. Such projects are persisted in opencode_projects by the Pi coding-agent
// path but must not surface through generic OpenCode project routes, because
// those routes would forward them to OpenCode. Classification now uses the
// project's persisted backend_kind rather than the device's, so a hybrid device
// can host both OpenCode and Pi projects for the same directory.
func (s *Server) isPiBackendProject(project projectResource) bool {
	return project.BackendKind == string(protocol.BackendKindPi)
}

// isPiSessionID reports whether the ID carries the reserved Pi canonical
// session prefix. Pi session IDs occupy a separate namespace from OpenCode
// session IDs ("ses_"), and any ID with this prefix must resolve to a Pi
// session exclusively — never to an opencode_sessions row.
func isPiSessionID(id string) bool {
	return strings.HasPrefix(id, protocol.PiSessionIDPrefix)
}

func (s *Server) handleListResourceProjects(w http.ResponseWriter, r *http.Request) {
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	projects, err := s.resources.listProjects()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "projects_list_failed", err.Error())
		return
	}
	visible := make([]projectResource, 0, len(projects))
	for _, project := range projects {
		if s.isPiBackendProject(project) {
			// Recent Sessions discovers projects from this resource list. Keep Pi
			// projects visible there, but never expose their native workspace path.
			project.Directory = "pi-project:" + project.ID
		}
		project.AccessRole = s.projectAccessRole(user, project)
		if project.AccessRole != "" {
			visible = append(visible, project)
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"projects": visible})
}

func (s *Server) handleResolveProject(w http.ResponseWriter, r *http.Request) {
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	projectID := r.PathValue("id")
	project, err := s.resources.projectByID(projectID)
	if err != nil {
		writeError(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	// A Pi project must not be resolvable through the generic OpenCode route.
	if s.isPiBackendProject(project) {
		writeError(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	project.AccessRole = s.projectAccessRole(user, project)
	if project.AccessRole == "" {
		writeError(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}
	writeJSON(w, http.StatusOK, project)
}

func (s *Server) handleResolveSession(w http.ResponseWriter, r *http.Request) {
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	sessionID := r.PathValue("id")
	session, err := s.resources.sessionByID(sessionID)
	if err != nil {
		writeError(w, http.StatusNotFound, "session_not_found", "session not found")
		return
	}
	session.AccessRole = s.sessionAccessRole(user, session)
	if session.AccessRole == "" {
		writeError(w, http.StatusNotFound, "session_not_found", "session not found")
		return
	}
	writeJSON(w, http.StatusOK, session)
}

func (s *Server) handleDeleteResourceProject(w http.ResponseWriter, r *http.Request) {
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	projectID := r.PathValue("id")
	if projectID == "" {
		writeError(w, http.StatusNotFound, "project_not_found", "project not found")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), projectDeleteTimeout)
	defer cancel()

	result, err := s.deleteProject(ctx, user, projectID)
	if err != nil {
		zap.L().Error("project deletion failed",
			zap.String("projectID", projectID),
			zap.Error(err),
		)
		if errors.Is(err, sql.ErrNoRows) {
			writeError(w, http.StatusNotFound, "project_not_found", "project not found")
			return
		}
		if errors.Is(err, errSessionBusy) {
			writeError(w, http.StatusConflict, "session_busy", "a session in this project is busy or in retry state")
			return
		}
		if errors.Is(err, errSessionRetryTooMany) {
			writeError(w, http.StatusTooManyRequests, "session_retry", "session retry-after limit reached")
			return
		}
		if err.Error() == "agent is offline" {
			writeError(w, http.StatusServiceUnavailable, "agent_offline", "device agent is offline")
			return
		}
		if err.Error() == "device is no longer active" {
			writeError(w, http.StatusNotFound, "project_not_found", "project not found")
			return
		}
		var upErr *upstreamSessionDeleteError
		if errors.As(err, &upErr) {
			writeError(w, http.StatusBadGateway, "upstream_delete_failed", upErr.message)
			return
		}
		status, code := tunnelHTTPError(err)
		writeError(w, status, code, "project deletion failed")
		return
	}
	s.publishProjectDeletionEvents(result)
	zap.L().Info("project deleted",
		zap.String("projectID", result.ProjectID),
		zap.String("deviceID", result.DeviceID),
		zap.String("directory", result.Directory),
		zap.Int("deletedSessionCount", len(result.SessionIDs)),
	)
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":                true,
		"projectId":         result.ProjectID,
		"deletedSessionIds": result.SessionIDs,
	})
}

func (s *Server) handleDeleteResourceSession(w http.ResponseWriter, r *http.Request) {
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	rawID := r.PathValue("id")
	if _, ok := validCanonicalSessionID(rawID); !ok {
		// Malformed OpenCode/Pi session IDs must return 404 consistently and
		// never reach the Agent.
		writeError(w, http.StatusNotFound, "session_not_found", "session not found")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), sessionDeleteTimeout)
	defer cancel()

	result, err := s.deleteSession(ctx, user, rawID)
	if err != nil {
		zap.L().Error("session deletion failed",
			zap.String("sessionID", rawID),
			zap.Error(err),
		)
		// Map known error sentinels to their HTTP equivalents. 409 only on
		// confirmed busy/retry; 429 preserved distinctly; tunnel transport
		// errors via tunnelHTTPError; offline surfaces 503 (req #11).
		if errors.Is(err, sql.ErrNoRows) {
			writeError(w, http.StatusNotFound, "session_not_found", "session not found")
			return
		}
		if errors.Is(err, errSessionBusy) {
			writeError(w, http.StatusConflict, "session_busy", "session is busy or in retry state")
			return
		}
		if errors.Is(err, errSessionRetryTooMany) {
			writeError(w, http.StatusTooManyRequests, "session_retry", "session retry-after limit reached")
			return
		}
		if err.Error() == "agent is offline" {
			writeError(w, http.StatusServiceUnavailable, "agent_offline", "device agent is offline")
			return
		}
		if err.Error() == "device is no longer active" {
			writeError(w, http.StatusNotFound, "session_not_found", "session not found")
			return
		}
		var upErr *upstreamSessionDeleteError
		if errors.As(err, &upErr) {
			// 透传 Agent 的真实失败原因，让前端展示具体错误消息。
			writeError(w, http.StatusBadGateway, "upstream_delete_failed", upErr.message)
			return
		}
		status, code := tunnelHTTPError(err)
		writeError(w, status, code, "session deletion failed")
		return
	}
	s.publishSessionDeletionEvents(result)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "deletedSessionIds": result.SessionIDs})
}

func (s *Server) handleListResourceSessions(w http.ResponseWriter, r *http.Request) {
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	sessions, err := s.resources.listSessionsAll()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "sessions_list_failed", err.Error())
		return
	}
	preferences, err := s.resources.sessionPreferencesForUser(user.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "session_preferences_list_failed", err.Error())
		return
	}
	visible := make([]sessionResource, 0, len(sessions))
	visibleSessionIDs := make([]string, 0, len(sessions))
	visibleProjectIDs := make([]string, 0, len(sessions))
	visibleRoles := make([]string, 0, len(sessions))
	for _, session := range sessions {
		session.PreferenceState = preferences[session.DeviceID+":"+session.ID]
		if session.PreferenceState == "" {
			session.PreferenceState = sessionPreferenceNormal
		}
		session.AccessRole = s.sessionAccessRole(user, session)
		if session.AccessRole != "" {
			if isPiSessionID(session.ID) {
				session.Directory = "pi-project:" + session.ProjectID
			}
			visible = append(visible, session)
			visibleSessionIDs = append(visibleSessionIDs, session.ID)
			visibleProjectIDs = append(visibleProjectIDs, session.ProjectID)
			visibleRoles = append(visibleRoles, session.AccessRole)
		}
	}
	zap.L().Info("resource sessions listed",
		zap.String("username", user.Username),
		zap.String("userID", user.ID),
		zap.Int("totalSessions", len(sessions)),
		zap.Int("visibleSessions", len(visible)),
		zap.Strings("visibleSessionIDs", visibleSessionIDs),
		zap.Strings("visibleProjectIDs", visibleProjectIDs),
		zap.Strings("visibleRoles", visibleRoles),
	)
	writeJSON(w, http.StatusOK, map[string]any{"sessions": visible})
}

func (s *Server) canManageResource(user User, resourceType string, resourceID string) bool {
	if resourceType == resourceTypeDevice {
		return s.devices.exists(resourceID) && (user.Role == "admin" || s.devices.owns(user, resourceID))
	}
	if resourceType == resourceTypeProject {
		project, err := s.resources.projectByID(resourceID)
		return err == nil && (user.Role == "admin" || project.OwnerUserID == user.ID)
	}
	if resourceType == resourceTypeSession {
		// A reserved Pi canonical ID must authorize against the Pi session
		// exclusively, never against an opencode_sessions row that happens to
		// collide (req #1).
		if isPiSessionID(resourceID) {
			piSession, err := s.piSessionByID(resourceID)
			return err == nil && (user.Role == "admin" || piSession.OwnerUserID == user.ID)
		}
		session, err := s.resources.sessionByID(resourceID)
		if err == nil {
			return user.Role == "admin" || session.OwnerUserID == user.ID
		}
		piSession, err := s.piSessionByID(resourceID)
		return err == nil && (user.Role == "admin" || piSession.OwnerUserID == user.ID)
	}
	return false
}

func (s *Server) handleListShares(w http.ResponseWriter, r *http.Request) {
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	resourceType := r.URL.Query().Get("resourceType")
	resourceID := r.URL.Query().Get("resourceId")
	if !s.canManageResource(user, resourceType, resourceID) {
		writeError(w, http.StatusForbidden, "share_forbidden", "resource owner access required")
		return
	}
	grants, err := s.resources.listGrants(resourceType, resourceID)
	if err != nil {
		writeError(w, http.StatusBadRequest, "shares_list_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"shares": grants})
}

func (s *Server) handleListMyShares(w http.ResponseWriter, r *http.Request) {
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	projects, err := s.resources.listOwnedSharedProjects(user.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "shares_list_failed", err.Error())
		return
	}
	sessions, err := s.resources.listOwnedSharedSessionsAll(user.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "shares_list_failed", err.Error())
		return
	}
	for i := range projects {
		if s.isPiBackendProject(projects[i]) {
			if strings.TrimSpace(projects[i].Title) == "" || strings.ContainsAny(projects[i].Title, `/\\`) {
				projects[i].Title = piProjectTitle(projects[i].Directory)
			}
			projects[i].Directory = ""
		}
	}
	for i := range sessions {
		if isPiSessionID(sessions[i].ID) {
			if strings.TrimSpace(sessions[i].Title) == "" {
				sessions[i].Title = "Pi session"
			}
			sessions[i].Directory = ""
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"projects": projects, "sessions": sessions})
}

func (s *Server) handleCreateShare(w http.ResponseWriter, r *http.Request) {
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	var request createShareRequest
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", "invalid share request")
		return
	}
	if request.UserID == "" && request.User != "" {
		sharedUser, err := s.auth.findUser(request.User)
		if err != nil {
			writeError(w, http.StatusBadRequest, "share_user_not_found", "user not found")
			return
		}
		request.UserID = sharedUser.ID
	}
	if request.UserID == user.ID {
		writeError(w, http.StatusBadRequest, "share_self", "cannot share a resource with yourself")
		return
	}
	unlock := s.lockShareMutation(func() (string, bool) {
		return s.grantDeviceID(ResourceGrant{ResourceType: request.ResourceType, ResourceID: request.ResourceID}), true
	})
	if !s.canManageResource(user, request.ResourceType, request.ResourceID) {
		unlock()
		writeError(w, http.StatusForbidden, "share_forbidden", "resource owner access required")
		return
	}
	grant, err := s.resources.createGrant(request, user.ID)
	var leases []*directLease
	if err == nil && grant.ResourceType == resourceTypeDevice {
		leases = s.directLeases.removeUserDevice(grant.UserID, grant.ResourceID)
	}
	unlock()
	if err != nil {
		writeError(w, http.StatusBadRequest, "share_create_failed", err.Error())
		return
	}
	s.closeActiveDirectLeases(leases)
	s.notifyGrantChanged(grant, "upsert")
	writeJSON(w, http.StatusCreated, grant)
}

func (s *Server) handleDeleteShare(w http.ResponseWriter, r *http.Request) {
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	// Resolve the device from the grant, then re-fetch under the locks so a
	// concurrent mutation can't change the grant between resolution and use.
	grant, err := s.resources.getGrant(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusNotFound, "share_not_found", "share not found")
		return
	}
	unlock := s.lockShareMutation(func() (string, bool) {
		current, err := s.resources.getGrant(r.PathValue("id"))
		if err != nil {
			return "", false
		}
		return s.grantDeviceID(current), true
	})
	grant, err = s.resources.getGrant(r.PathValue("id"))
	if err != nil {
		unlock()
		writeError(w, http.StatusNotFound, "share_not_found", "share not found")
		return
	}
	if !s.canManageResource(user, grant.ResourceType, grant.ResourceID) {
		unlock()
		writeError(w, http.StatusForbidden, "share_forbidden", "resource owner access required")
		return
	}
	if _, err := s.resources.deleteGrant(grant.ID); err != nil {
		unlock()
		writeError(w, http.StatusBadRequest, "share_delete_failed", err.Error())
		return
	}
	var leases []*directLease
	if grant.ResourceType == resourceTypeDevice {
		leases = s.directLeases.removeUserDevice(grant.UserID, grant.ResourceID)
	}
	unlock()
	s.closeActiveDirectLeases(leases)
	s.notifyGrantChanged(grant, "delete")
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleUpdateShare(w http.ResponseWriter, r *http.Request) {
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	var request struct {
		Role string `json:"role"`
	}
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", "invalid share update request")
		return
	}
	// Resolve the device from the grant, then re-fetch under the locks so a
	// concurrent mutation can't change the grant between resolution and use.
	grant, err := s.resources.getGrant(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusNotFound, "share_not_found", "share not found")
		return
	}
	unlock := s.lockShareMutation(func() (string, bool) {
		current, err := s.resources.getGrant(r.PathValue("id"))
		if err != nil {
			return "", false
		}
		return s.grantDeviceID(current), true
	})
	grant, err = s.resources.getGrant(r.PathValue("id"))
	if err != nil {
		unlock()
		writeError(w, http.StatusNotFound, "share_not_found", "share not found")
		return
	}
	if !s.canManageResource(user, grant.ResourceType, grant.ResourceID) {
		unlock()
		writeError(w, http.StatusForbidden, "share_forbidden", "resource owner access required")
		return
	}
	updated, err := s.resources.updateGrantRole(grant.ID, request.Role)
	var leases []*directLease
	if err == nil && updated.ResourceType == resourceTypeDevice {
		leases = s.directLeases.removeUserDevice(updated.UserID, updated.ResourceID)
	}
	unlock()
	if err != nil {
		writeError(w, http.StatusBadRequest, "share_update_failed", err.Error())
		return
	}
	s.closeActiveDirectLeases(leases)
	s.notifyGrantChanged(updated, "upsert")
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) notifyGrantChanged(grant ResourceGrant, action string) {
	s.notifyGrantEvent(grant, s.grantDeviceID(grant), action)
}

func (s *Server) notifyGrantEvent(grant ResourceGrant, deviceID string, action string) {
	if s.grantEvents == nil {
		return
	}
	s.grantEvents.send(grantEvent{
		TargetUserID: grant.UserID,
		DeviceID:     deviceID,
		ResourceType: grant.ResourceType,
		ResourceID:   grant.ResourceID,
		Role:         grant.Role,
		Action:       action,
	})
}

func (s *Server) grantDeviceID(grant ResourceGrant) string {
	switch grant.ResourceType {
	case resourceTypeDevice:
		return grant.ResourceID
	case resourceTypeProject:
		project, err := s.resources.projectByID(grant.ResourceID)
		if err == nil {
			return project.DeviceID
		}
	case resourceTypeSession:
		// A reserved Pi canonical ID must resolve to a Pi session
		// exclusively. Tying the lookup to opencode_sessions first would let a
		// stale or malicious opencode row with a colliding id steer share
		// mutation locking to the wrong device (req #1).
		if isPiSessionID(grant.ResourceID) {
			if piSession, err := s.piSessionByID(grant.ResourceID); err == nil {
				return piSession.DeviceID
			}
			return ""
		}
		session, err := s.resources.sessionByID(grant.ResourceID)
		if err == nil {
			return session.DeviceID
		}
		piSession, err := s.piSessionByID(grant.ResourceID)
		if err == nil {
			return piSession.DeviceID
		}
	}
	return ""
}

// lockShareMutation acquires the per-device lock for the device affected by a
// share mutation and then deviceLifecycleMu, returning a release function that
// unlocks both in reverse order. Lock ordering (per-device before lifecycle)
// matches the coding-agent path so grant create/update/delete serialize with
// in-flight coding-agent operations on the same device instead of racing them
// and revoking authorization after session.get/session.close has already
// affected the sidecar. resolveDevice maps the mutation's resource to its
// device; if it cannot be resolved (resource no longer exists), only the
// lifecycle lock is taken. The returned release function is safe to call in all
// paths and must be invoked before any network write.
func (s *Server) lockShareMutation(resolveDevice func() (string, bool)) func() {
	deviceID, ok := resolveDevice()
	if ok && deviceID != "" {
		unlockDevice := s.deviceLocks.lock(deviceID)
		s.deviceLifecycleMu.Lock()
		return func() {
			s.deviceLifecycleMu.Unlock()
			unlockDevice()
		}
	}
	s.deviceLifecycleMu.Lock()
	return func() {
		s.deviceLifecycleMu.Unlock()
	}
}

func (s *Server) handleAdminListUsers(w http.ResponseWriter, r *http.Request) {
	users, err := s.auth.listUsers()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "users_list_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"users": users})
}

func (s *Server) handleAdminCreateUser(w http.ResponseWriter, r *http.Request) {
	var request createUserRequest
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", "invalid user request")
		return
	}
	user, err := s.auth.createUser(request)
	if err != nil {
		writeError(w, http.StatusBadRequest, "user_create_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, user)
}

func (s *Server) handleAdminUpdateUser(w http.ResponseWriter, r *http.Request) {
	var request updateUserRequest
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", "invalid user request")
		return
	}
	// Acquire the target user's operation lock before mutation so any
	// concurrent admin update of that user serializes. auth.updateUser reads
	// and writes the role column even for profile-only updates (req.Role nil),
	// so without this lock a profile-only PATCH racing a demotion could read
	// the old role and restore it after the demotion commits. Lock order
	// matches the coding-agent path: user -> device -> lifecycle. A user lock
	// acquisition failure fails closed rather than mutating unlocked. Lock is
	// released before any network write.
	unlockOp, err := s.userOpLocks.lockContext(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "push_state_unavailable", "could not lock user operations")
		return
	}
	user, err := s.auth.updateUser(r.PathValue("id"), request)
	unlockOp()
	if err != nil {
		writeError(w, http.StatusBadRequest, "user_update_failed", err.Error())
		return
	}
	s.closeActiveDirectLeases(s.directLeases.removeUser(user.ID))
	writeJSON(w, http.StatusOK, user)
}

func (s *Server) handleAdminResetUserPassword(w http.ResponseWriter, r *http.Request) {
	var request resetPasswordRequest
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", "invalid password request")
		return
	}
	// Acquire the target user's operation lock before the subscription locks so a
	// concurrent coding-agent operation of that user serializes with the reset
	// (lock order: userOp -> subscriptions, matching update/disable). A user
	// lock acquisition failure fails closed rather than mutating unlocked. Both
	// locks are released before any network write / direct lease close.
	unlockOp, err := s.userOpLocks.lockContext(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "push_state_unavailable", "could not lock user operations")
		return
	}
	unlock, err := s.lockUserSubscriptions(r.PathValue("id"))
	if err != nil {
		unlockOp()
		writeError(w, http.StatusServiceUnavailable, "push_state_unavailable", "could not lock push subscriptions")
		return
	}
	err = s.auth.resetUserPassword(r.PathValue("id"), request.Password)
	unlock()
	unlockOp()
	if err != nil {
		writeError(w, http.StatusBadRequest, "password_reset_failed", err.Error())
		return
	}
	s.closeActiveDirectLeases(s.directLeases.removeUser(r.PathValue("id")))
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleAdminDisableUser(w http.ResponseWriter, r *http.Request) {
	// Acquire the target user's operation lock before mutation so a disable
	// waits for any in-flight coding-agent operation of that user to finish
	// (lock order matches the coding-agent path: user -> device -> lifecycle).
	// A user lock acquisition failure fails closed rather than disabling
	// unlocked.
	unlockOp, err := s.userOpLocks.lockContext(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "push_state_unavailable", "could not lock user operations")
		return
	}
	unlock, err := s.lockUserSubscriptions(r.PathValue("id"))
	if err != nil {
		unlockOp()
		writeError(w, http.StatusServiceUnavailable, "push_state_unavailable", "could not lock push subscriptions")
		return
	}
	user, err := s.auth.setUserDisabled(r.PathValue("id"), true)
	unlock()
	unlockOp()
	if err != nil {
		writeError(w, http.StatusBadRequest, "user_disable_failed", err.Error())
		return
	}
	s.closeActiveDirectLeases(s.directLeases.removeUser(user.ID))
	writeJSON(w, http.StatusOK, user)
}

func (s *Server) handleAdminEnableUser(w http.ResponseWriter, r *http.Request) {
	// Acquire the target user's operation lock before mutation so an enable
	// waits for any in-flight coding-agent operation of that user (lock order
	// matches disable). Lock is released before the network write.
	unlockOp, err := s.userOpLocks.lockContext(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusServiceUnavailable, "push_state_unavailable", "could not lock user operations")
		return
	}
	user, err := s.auth.setUserDisabled(r.PathValue("id"), false)
	unlockOp()
	if err != nil {
		writeError(w, http.StatusBadRequest, "user_enable_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, user)
}

func (s *Server) handleAdminRegistrationSettings(w http.ResponseWriter, r *http.Request) {
	settings, err := s.auth.registrationSettings()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "registration_settings_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, settings)
}

func (s *Server) handleAdminUpdateRegistrationSettings(w http.ResponseWriter, r *http.Request) {
	var request updateRegistrationSettingsRequest
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", "invalid registration settings request")
		return
	}
	settings, err := s.auth.updateRegistrationSettings(request)
	if err != nil {
		writeError(w, http.StatusBadRequest, "registration_settings_update_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, settings)
}

func (s *Server) handleAdminListInvites(w http.ResponseWriter, r *http.Request) {
	invites, err := s.auth.listInvites()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "invites_list_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"invites": invites})
}

func (s *Server) handleAdminCreateInvite(w http.ResponseWriter, r *http.Request) {
	var request createInviteRequest
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", "invalid invite request")
		return
	}
	user, _ := s.currentUser(r)
	invite, code, err := s.auth.createInvite(user.ID, request)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invite_create_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, map[string]any{"invite": invite, "code": code})
}

func (s *Server) handleAdminDisableInvite(w http.ResponseWriter, r *http.Request) {
	invite, err := s.auth.setInviteDisabled(r.PathValue("id"), true)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invite_disable_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, invite)
}

func (s *Server) handleAdminEnableInvite(w http.ResponseWriter, r *http.Request) {
	invite, err := s.auth.setInviteDisabled(r.PathValue("id"), false)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invite_enable_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, invite)
}

func (s *Server) handleAdminDeleteInvite(w http.ResponseWriter, r *http.Request) {
	if err := s.auth.deleteInvite(r.PathValue("id")); err != nil {
		writeError(w, http.StatusBadRequest, "invite_delete_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleCreateDevice(w http.ResponseWriter, r *http.Request) {
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	var request createDeviceRequest
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", "invalid device request")
		return
	}

	device, token, err := s.devices.createWithBackendKind(user.ID, request.Name, request.BackendKind)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid_device", err.Error())
		return
	}

	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusCreated, createDeviceResponse{
		Device: publicDevice(device),
		Token:  token,
	})
}

func (s *Server) handleRevokeDevice(w http.ResponseWriter, r *http.Request) {
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	id := r.PathValue("id")
	unlockDevice := s.deviceLocks.lock(id)
	s.deviceLifecycleMu.Lock()
	err := s.devices.revoke(user, id)
	if err == nil {
		// Keep the old tunnel current until its direct peers acknowledge closure.
		// The lifecycle locks prevent a replacement tunnel being affected.
		s.closeActiveDirectLeases(s.directLeases.removeDevice(id))
		s.disconnectDeviceLocked(id)
	}
	s.deviceLifecycleMu.Unlock()
	unlockDevice()
	if errors.Is(err, ErrDeviceNotFound) {
		writeError(w, http.StatusNotFound, "device_not_found", "device not found")
		return
	}
	if err != nil {
		zap.L().Error("could not revoke device", zap.String("deviceID", id), zap.Error(err))
		writeError(w, http.StatusInternalServerError, "device_revoke_failed", "could not revoke device")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleRotateDeviceCredentials(w http.ResponseWriter, r *http.Request) {
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	id := r.PathValue("id")
	unlockDevice := s.deviceLocks.lock(id)
	s.deviceLifecycleMu.Lock()
	device, token, err := s.devices.rotate(user, id)
	if err == nil {
		s.closeActiveDirectLeases(s.directLeases.removeDevice(id))
		s.disconnectDeviceLocked(id)
	}
	s.deviceLifecycleMu.Unlock()
	unlockDevice()
	if errors.Is(err, ErrDeviceNotFound) {
		writeError(w, http.StatusNotFound, "device_not_found", "device not found")
		return
	}
	if err != nil {
		zap.L().Error("could not re-associate device", zap.String("deviceID", id), zap.Error(err))
		writeError(w, http.StatusInternalServerError, "device_reassociate_failed", "could not re-associate device")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, createDeviceResponse{Device: device, Token: token})
}

func (s *Server) handleDeleteDevice(w http.ResponseWriter, r *http.Request) {
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	id := r.PathValue("id")
	unlockDevice := s.deviceLocks.lock(id)
	s.deviceLifecycleMu.Lock()
	grants, err := s.devices.delete(user, id)
	if err == nil {
		s.closeActiveDirectLeases(s.directLeases.removeDevice(id))
		s.disconnectDeviceLocked(id)
	}
	s.deviceLifecycleMu.Unlock()
	unlockDevice()
	if errors.Is(err, ErrDeviceNotFound) {
		writeError(w, http.StatusNotFound, "device_not_found", "device not found")
		return
	}
	if err != nil {
		zap.L().Error("could not delete device", zap.String("deviceID", id), zap.Error(err))
		writeError(w, http.StatusInternalServerError, "device_delete_failed", "could not delete device")
		return
	}
	s.removeWatchesForDevice(id)
	notified := make(map[string]struct{}, len(grants))
	for _, grant := range grants {
		if grant.UserID == "" {
			continue
		}
		if _, seen := notified[grant.UserID]; seen {
			continue
		}
		notified[grant.UserID] = struct{}{}
		s.notifyGrantEvent(ResourceGrant{ResourceType: resourceTypeDevice, ResourceID: id, UserID: grant.UserID}, id, "device_delete")
	}
	// Administrators have implicit access and may have no explicit grant, including
	// ownerless legacy devices. Notify each target through the existing user scope.
	if s.auth == nil || s.auth.db == nil {
		// In-memory development servers have no durable administrator list.
	} else if users, listErr := s.auth.listUsers(); listErr != nil {
		zap.L().Warn("could not list administrators for device deletion notification", zap.String("deviceID", id), zap.Error(listErr))
	} else {
		for _, candidate := range users {
			if candidate.Role != "admin" || candidate.Disabled || candidate.ID == "" {
				continue
			}
			if _, seen := notified[candidate.ID]; seen {
				continue
			}
			notified[candidate.ID] = struct{}{}
			s.notifyGrantEvent(ResourceGrant{ResourceType: resourceTypeDevice, ResourceID: id, UserID: candidate.ID}, id, "device_delete")
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func writeError(w http.ResponseWriter, status int, code string, message string) {
	writeJSON(w, status, map[string]any{
		"error": map[string]any{
			"code":    code,
			"message": message,
		},
	})
}
