package cloud

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"net/mail"
	"strings"
	"sync"
	"time"

	"go.uber.org/zap"
	"golang.org/x/crypto/bcrypt"
)

const sessionCookieName = "code_mirror_session"

type authStore struct {
	username        string
	password        string
	ttl             time.Duration
	verificationTTL time.Duration
	db              *sql.DB
	mu              sync.Mutex
	sessions        map[string]time.Time
	// sessionPushInvalidator is registered by the Server. It removes the
	// session row together with its push subscriptions, outbox rows, and
	// prompt watches while serialized against in-flight delivery.
	sessionPushInvalidator func(token string) bool
	// userPushInvalidatorTx is registered by the Server. It removes the push
	// subscriptions, outbox rows, and prompt watches bound to a user's sessions
	// within the caller's transaction, so a password change or user disable can
	// invalidate all of them atomically with the password update. A cleanup
	// failure rolls back the whole transaction, including the password change.
	userPushInvalidatorTx func(tx *sql.Tx, userID string) error
	// updateUserReadHook is a test-only hook invoked after getUser and before
	// the UPDATE in updateUser, so a test can observe or delay the write of a
	// value read from a concurrent transaction. nil in production.
	updateUserReadHook func()
}

type sessionDiagnostic struct {
	Reason       string
	DBError      string
	Temporary    bool
	Exists       bool
	Expired      bool
	UserDisabled bool
	UserID       string
	Username     string
	ExpiresAt    string
}

type sessionValidation struct {
	User       User
	OK         bool
	ExpiresAt  time.Time
	Diagnostic sessionDiagnostic
}

type User struct {
	ID            string    `json:"id"`
	Username      string    `json:"username"`
	Email         string    `json:"email,omitempty"`
	Role          string    `json:"role"`
	Disabled      bool      `json:"disabled"`
	EmailVerified bool      `json:"emailVerified"`
	CreatedAt     time.Time `json:"createdAt"`
	UpdatedAt     time.Time `json:"updatedAt"`
}

type loginRequest struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

type registerStartRequest struct {
	Username       string `json:"username"`
	Email          string `json:"email"`
	Password       string `json:"password"`
	InviteCode     string `json:"inviteCode"`
	TurnstileToken string `json:"turnstileToken"`
}

type registerVerifyRequest struct {
	Email string `json:"email"`
	Code  string `json:"code"`
}

type changePasswordRequest struct {
	CurrentPassword string `json:"currentPassword"`
	NewPassword     string `json:"newPassword"`
}

type createUserRequest struct {
	Username string `json:"username"`
	Email    string `json:"email"`
	Password string `json:"password"`
	Role     string `json:"role"`
}

type updateUserRequest struct {
	Username *string `json:"username"`
	Email    *string `json:"email"`
	Role     *string `json:"role"`
}

type resetPasswordRequest struct {
	Password string `json:"password"`
}

type registrationSettings struct {
	Enabled       bool `json:"enabled"`
	RequireInvite bool `json:"requireInvite"`
}

type updateRegistrationSettingsRequest struct {
	Enabled       *bool `json:"enabled"`
	RequireInvite *bool `json:"requireInvite"`
}

type RegistrationInvite struct {
	ID         string     `json:"id"`
	CodePrefix string     `json:"codePrefix"`
	Note       string     `json:"note"`
	MaxUses    int        `json:"maxUses"`
	UsedCount  int        `json:"usedCount"`
	Disabled   bool       `json:"disabled"`
	ExpiresAt  *time.Time `json:"expiresAt,omitempty"`
	CreatedBy  string     `json:"createdBy,omitempty"`
	CreatedAt  time.Time  `json:"createdAt"`
	UpdatedAt  time.Time  `json:"updatedAt"`
}

type createInviteRequest struct {
	Note      string `json:"note"`
	MaxUses   int    `json:"maxUses"`
	ExpiresAt string `json:"expiresAt"`
}

func newAuthStore(config Config, db *sql.DB) (*authStore, error) {
	store := &authStore{
		username:        config.Username,
		password:        config.Password,
		ttl:             config.AuthSessionTTL(),
		verificationTTL: config.VerificationTTL(),
		db:              db,
		sessions:        make(map[string]time.Time),
	}
	if err := store.seedInitialAdmin(); err != nil {
		return nil, err
	}
	return store, nil
}

func (a *authStore) login(username string, password string) (string, error) {
	if a.db != nil {
		user, hash, err := a.findUserCredentials(username)
		if err != nil || user.Disabled {
			return "", errors.New("invalid credentials")
		}
		if bcrypt.CompareHashAndPassword([]byte(hash), []byte(password)) != nil {
			return "", errors.New("invalid credentials")
		}
		return a.createSession(user.ID)
	}

	if a.password == "" {
		return "", errors.New("cloud password is not configured")
	}
	if subtle.ConstantTimeCompare([]byte(username), []byte(a.username)) != 1 ||
		subtle.ConstantTimeCompare([]byte(password), []byte(a.password)) != 1 {
		return "", errors.New("invalid credentials")
	}

	return a.createSession("")
}

func (a *authStore) createSession(userID string) (string, error) {
	token, err := randomToken()
	if err != nil {
		return "", err
	}

	expiresAt := time.Now().UTC().Add(a.ttl)
	if err := a.insertSession(token, userID, expiresAt); err != nil {
		return "", err
	}
	if a.db == nil {
		a.mu.Lock()
		a.sessions[token] = expiresAt
		a.mu.Unlock()
	}
	return token, nil
}

func (a *authStore) valid(token string) bool {
	if token == "" {
		return false
	}

	if a.db != nil {
		return a.validDBSession(token)
	}

	a.mu.Lock()
	defer a.mu.Unlock()
	expiresAt, ok := a.sessions[token]
	if !ok {
		return false
	}
	if time.Now().After(expiresAt) {
		delete(a.sessions, token)
		return false
	}
	return true
}

// deleteAuthSessionAndPush removes a session row and any push state bound to
// it. When a sessionPushInvalidator is registered (the Server), the session
// row and its push state are removed together under the server's delivery
// lock.
func (a *authStore) deleteAuthSessionAndPush(token string) bool {
	if token == "" {
		return false
	}
	if a.sessionPushInvalidator != nil {
		return a.sessionPushInvalidator(token)
	}
	return a.deleteSessionOnly(token)
}

// deleteSessionOnly removes just the session row (or the in-memory session).
// Standalone auth stores without a registered invalidator use this directly.
func (a *authStore) deleteSessionOnly(token string) bool {
	if token == "" {
		return false
	}
	if a.db == nil {
		a.mu.Lock()
		_, existed := a.sessions[token]
		delete(a.sessions, token)
		a.mu.Unlock()
		return existed
	}
	result, err := a.db.Exec("DELETE FROM auth_sessions WHERE token = ?", token)
	if err != nil {
		zap.L().Warn("could not delete auth session", zap.String("sessionTokenPrefix", tokenPrefix(token)), zap.Error(err))
		return false
	}
	affected, _ := result.RowsAffected()
	return affected > 0
}

func (a *authStore) userForToken(token string) (User, bool) {
	validation := a.validateSession(token)
	return validation.User, validation.OK
}

func (a *authStore) diagnoseSession(token string) sessionDiagnostic {
	return a.validateSession(token).Diagnostic
}

func (a *authStore) validateSession(token string) sessionValidation {
	if token == "" {
		return sessionValidation{Diagnostic: sessionDiagnostic{Reason: "missing_cookie"}}
	}
	if a.db == nil {
		a.mu.Lock()
		expiresAt, valid := a.sessions[token]
		if valid && !time.Now().UTC().Before(expiresAt) {
			delete(a.sessions, token)
			valid = false
		}
		a.mu.Unlock()
		if valid {
			user := User{Username: a.username, Role: "admin"}
			return sessionValidation{User: user, OK: true, ExpiresAt: expiresAt, Diagnostic: sessionDiagnostic{Reason: "valid", Exists: true, Username: a.username}}
		}
		return sessionValidation{Diagnostic: sessionDiagnostic{Reason: "invalid_session"}}
	}
	var diagnostic sessionDiagnostic
	var user User
	var disabled int
	var emailVerified int
	var createdAtText, updatedAtText string
	var joinedUserID string
	err := a.db.QueryRow(`
SELECT auth_sessions.user_id, auth_sessions.expires_at, COALESCE(users.id, ''), COALESCE(users.username, ''), COALESCE(users.email, ''), COALESCE(users.role, ''), COALESCE(users.disabled, 0), COALESCE(users.email_verified, 0), COALESCE(users.created_at, ''), COALESCE(users.updated_at, '')
FROM auth_sessions
LEFT JOIN users ON users.id = auth_sessions.user_id
WHERE auth_sessions.token = ?`, token).Scan(&diagnostic.UserID, &diagnostic.ExpiresAt, &joinedUserID, &user.Username, &user.Email, &user.Role, &disabled, &emailVerified, &createdAtText, &updatedAtText)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return sessionValidation{Diagnostic: sessionDiagnostic{Reason: "missing_session_row"}}
		}
		return sessionValidation{Diagnostic: sessionDiagnostic{Reason: "session_lookup_failed", DBError: err.Error(), Temporary: true}}
	}
	diagnostic.Exists = true
	diagnostic.UserDisabled = disabled != 0
	diagnostic.Username = user.Username
	expiresAt, err := time.Parse(time.RFC3339Nano, diagnostic.ExpiresAt)
	if err != nil || !time.Now().UTC().Before(expiresAt) {
		diagnostic.Expired = true
		diagnostic.Reason = "session_expired"
		return sessionValidation{Diagnostic: diagnostic}
	}
	if diagnostic.UserDisabled {
		diagnostic.Reason = "user_disabled"
		return sessionValidation{Diagnostic: diagnostic}
	}
	if joinedUserID == "" {
		diagnostic.Reason = "missing_user"
		return sessionValidation{Diagnostic: diagnostic}
	}
	user.ID = joinedUserID
	user.Disabled = disabled != 0
	user.EmailVerified = emailVerified != 0
	user.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdAtText)
	user.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedAtText)
	diagnostic.Reason = "valid"
	return sessionValidation{User: user, OK: true, ExpiresAt: expiresAt, Diagnostic: diagnostic}
}

func sessionTokenFingerprint(token string) string {
	if token == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])[:12]
}

func (a *authStore) changePassword(userID string, currentPassword string, newPassword string) error {
	if len(newPassword) < 8 {
		return errors.New("new password must be at least 8 characters")
	}
	if a.db == nil {
		if subtle.ConstantTimeCompare([]byte(currentPassword), []byte(a.password)) != 1 {
			return errors.New("current password is incorrect")
		}
		a.password = newPassword
		return nil
	}
	// The password update and the invalidation of every session, push
	// subscription, outbox row, and prompt watch commit in one transaction. If
	// any cleanup step fails the password change is rolled back, so a failed
	// invalidation can never leave a changed password behind.
	tx, err := a.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var currentHash string
	if err := tx.QueryRow("SELECT password_hash FROM users WHERE id = ?", userID).Scan(&currentHash); err != nil {
		return errors.New("user not found")
	}
	if bcrypt.CompareHashAndPassword([]byte(currentHash), []byte(currentPassword)) != nil {
		return errors.New("current password is incorrect")
	}
	hash, err := hashPassword(newPassword)
	if err != nil {
		return err
	}
	if _, err := tx.Exec("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?", hash, time.Now().UTC().Format(time.RFC3339Nano), userID); err != nil {
		return err
	}
	if err := a.invalidateUserPushStateTx(tx, userID); err != nil {
		return err
	}
	// A password change invalidates every existing session, including the one
	// that just performed the change, so an old cookie can never authenticate
	// again.
	if _, err := tx.Exec("DELETE FROM auth_sessions WHERE user_id = ?", userID); err != nil {
		return err
	}
	return tx.Commit()
}

func (a *authStore) insertSession(token string, userID string, expiresAt time.Time) error {
	if a.db == nil {
		return nil
	}
	_, err := a.db.Exec(
		"INSERT INTO auth_sessions (token, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
		token,
		nullString(userID),
		expiresAt.Format(time.RFC3339Nano),
		time.Now().UTC().Format(time.RFC3339Nano),
	)
	return err
}

func (a *authStore) validDBSession(token string) bool {
	var expiresAtText string
	if err := a.db.QueryRow(`
SELECT auth_sessions.expires_at
FROM auth_sessions
JOIN users ON users.id = auth_sessions.user_id
WHERE auth_sessions.token = ? AND users.disabled = 0`, token).Scan(&expiresAtText); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			zap.L().Warn("auth session validation missed", zap.String("sessionTokenPrefix", tokenPrefix(token)), zap.String("sessionTokenFingerprint", sessionTokenFingerprint(token)), zap.String("reason", "missing_session_row_or_user_disabled"))
		} else {
			zap.L().Warn("auth session validation failed", zap.String("sessionTokenPrefix", tokenPrefix(token)), zap.String("sessionTokenFingerprint", sessionTokenFingerprint(token)), zap.Error(err))
		}
		return false
	}
	expiresAt, err := time.Parse(time.RFC3339Nano, expiresAtText)
	if err != nil || time.Now().After(expiresAt) {
		a.deleteAuthSessionAndPush(token)
		return false
	}
	return true
}

func (a *authStore) seedInitialAdmin() error {
	if a.db == nil {
		return nil
	}
	var count int
	if err := a.db.QueryRow("SELECT COUNT(*) FROM users").Scan(&count); err != nil {
		return err
	}
	if count > 0 {
		return nil
	}
	if a.password == "" {
		return errors.New("cloud password is not configured")
	}
	hash, err := hashPassword(a.password)
	if err != nil {
		return err
	}
	id, err := randomToken()
	if err != nil {
		return err
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err = a.db.Exec(
		"INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
		"usr_"+id[:16],
		a.username,
		hash,
		"admin",
		0,
		now,
		now,
	)
	return err
}

func (a *authStore) findUserCredentials(username string) (User, string, error) {
	var user User
	var hash string
	var createdAtText, updatedAtText string
	var disabled, emailVerified int
	identifier := strings.TrimSpace(username)
	err := a.db.QueryRow("SELECT id, username, COALESCE(email, ''), password_hash, role, disabled, email_verified, created_at, updated_at FROM users WHERE username = ? OR lower(email) = lower(?)", identifier, identifier).
		Scan(&user.ID, &user.Username, &user.Email, &hash, &user.Role, &disabled, &emailVerified, &createdAtText, &updatedAtText)
	if err != nil {
		return User{}, "", err
	}
	user.Disabled = disabled != 0
	user.EmailVerified = emailVerified != 0
	user.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdAtText)
	user.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedAtText)
	return user, hash, nil
}

func (a *authStore) listUsers() ([]User, error) {
	rows, err := a.db.Query("SELECT id, username, COALESCE(email, ''), role, disabled, email_verified, created_at, updated_at FROM users ORDER BY username")
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var users []User
	for rows.Next() {
		user, err := scanUser(rows)
		if err != nil {
			return nil, err
		}
		users = append(users, user)
	}
	return users, rows.Err()
}

func (a *authStore) findUser(identifier string) (User, error) {
	if a.db == nil {
		return User{}, errors.New("database auth is not configured")
	}
	identifier = strings.TrimSpace(identifier)
	if identifier == "" {
		return User{}, errors.New("user is required")
	}
	row := a.db.QueryRow("SELECT id, username, COALESCE(email, ''), role, disabled, email_verified, created_at, updated_at FROM users WHERE id = ? OR username = ? OR lower(email) = lower(?)", identifier, identifier, identifier)
	return scanUser(row)
}

func (a *authStore) registrationSettings() (registrationSettings, error) {
	if a.db == nil {
		return registrationSettings{}, errors.New("registration settings require database auth")
	}
	settings := registrationSettings{}
	rows, err := a.db.Query("SELECT key, value FROM app_settings WHERE key IN ('registration.enabled', 'registration.require_invite')")
	if err != nil {
		return settings, err
	}
	defer rows.Close()
	for rows.Next() {
		var key, value string
		if err := rows.Scan(&key, &value); err != nil {
			return settings, err
		}
		switch key {
		case "registration.enabled":
			settings.Enabled = value == "true"
		case "registration.require_invite":
			settings.RequireInvite = value == "true"
		}
	}
	return settings, rows.Err()
}

func (a *authStore) updateRegistrationSettings(req updateRegistrationSettingsRequest) (registrationSettings, error) {
	if a.db == nil {
		return registrationSettings{}, errors.New("registration settings require database auth")
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if req.Enabled != nil {
		if _, err := a.db.Exec("INSERT INTO app_settings (key, value, updated_at) VALUES ('registration.enabled', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at", boolString(*req.Enabled), now); err != nil {
			return registrationSettings{}, err
		}
	}
	if req.RequireInvite != nil {
		if _, err := a.db.Exec("INSERT INTO app_settings (key, value, updated_at) VALUES ('registration.require_invite', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at", boolString(*req.RequireInvite), now); err != nil {
			return registrationSettings{}, err
		}
	}
	return a.registrationSettings()
}

func (a *authStore) createInvite(userID string, req createInviteRequest) (RegistrationInvite, string, error) {
	if a.db == nil {
		return RegistrationInvite{}, "", errors.New("invites require database auth")
	}
	maxUses := req.MaxUses
	if maxUses <= 0 {
		maxUses = 1
	}
	var expiresAt *time.Time
	if strings.TrimSpace(req.ExpiresAt) != "" {
		parsed, err := time.Parse(time.RFC3339Nano, strings.TrimSpace(req.ExpiresAt))
		if err != nil {
			return RegistrationInvite{}, "", errors.New("expiresAt is invalid")
		}
		expiresAt = &parsed
	}
	idToken, err := randomToken()
	if err != nil {
		return RegistrationInvite{}, "", err
	}
	codeToken, err := randomToken()
	if err != nil {
		return RegistrationInvite{}, "", err
	}
	code := "cm_inv_" + codeToken
	codeHash, err := hashPassword(code)
	if err != nil {
		return RegistrationInvite{}, "", err
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	inviteID := "inv_" + idToken[:16]
	_, err = a.db.Exec("INSERT INTO registration_invites (id, code_hash, code_prefix, note, max_uses, used_count, disabled, expires_at, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?)",
		inviteID,
		codeHash,
		inviteCodePrefix(code),
		strings.TrimSpace(req.Note),
		maxUses,
		nullTime(expiresAt),
		nullString(userID),
		now,
		now,
	)
	if err != nil {
		return RegistrationInvite{}, "", err
	}
	invite, err := a.getInvite(inviteID)
	return invite, code, err
}

func (a *authStore) listInvites() ([]RegistrationInvite, error) {
	rows, err := a.db.Query("SELECT id, code_prefix, note, max_uses, used_count, disabled, expires_at, COALESCE(created_by, ''), created_at, updated_at FROM registration_invites ORDER BY created_at DESC")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	invites := []RegistrationInvite{}
	for rows.Next() {
		invite, err := scanInvite(rows)
		if err != nil {
			return nil, err
		}
		invites = append(invites, invite)
	}
	return invites, rows.Err()
}

func (a *authStore) setInviteDisabled(inviteID string, disabled bool) (RegistrationInvite, error) {
	disabledValue := 0
	if disabled {
		disabledValue = 1
	}
	_, err := a.db.Exec("UPDATE registration_invites SET disabled = ?, updated_at = ? WHERE id = ?", disabledValue, time.Now().UTC().Format(time.RFC3339Nano), inviteID)
	if err != nil {
		return RegistrationInvite{}, err
	}
	return a.getInvite(inviteID)
}

func (a *authStore) deleteInvite(inviteID string) error {
	_, err := a.db.Exec("DELETE FROM registration_invites WHERE id = ?", inviteID)
	return err
}

func (a *authStore) getInvite(inviteID string) (RegistrationInvite, error) {
	row := a.db.QueryRow("SELECT id, code_prefix, note, max_uses, used_count, disabled, expires_at, COALESCE(created_by, ''), created_at, updated_at FROM registration_invites WHERE id = ?", inviteID)
	return scanInvite(row)
}

func (a *authStore) findValidInvite(code string) (RegistrationInvite, error) {
	trimmed := strings.TrimSpace(code)
	if trimmed == "" {
		return RegistrationInvite{}, errors.New("invite code is required")
	}
	rows, err := a.db.Query("SELECT id, code_hash, code_prefix, note, max_uses, used_count, disabled, expires_at, COALESCE(created_by, ''), created_at, updated_at FROM registration_invites WHERE code_prefix = ?", inviteCodePrefix(trimmed))
	if err != nil {
		return RegistrationInvite{}, err
	}
	defer rows.Close()
	now := time.Now().UTC()
	for rows.Next() {
		invite, hash, err := scanInviteWithHash(rows)
		if err != nil {
			return RegistrationInvite{}, err
		}
		if bcrypt.CompareHashAndPassword([]byte(hash), []byte(trimmed)) != nil {
			continue
		}
		if invite.Disabled || invite.UsedCount >= invite.MaxUses || (invite.ExpiresAt != nil && now.After(*invite.ExpiresAt)) {
			return RegistrationInvite{}, errors.New("invite code is not valid")
		}
		return invite, nil
	}
	if err := rows.Err(); err != nil {
		return RegistrationInvite{}, err
	}
	return RegistrationInvite{}, errors.New("invite code is not valid")
}

func (a *authStore) startRegistration(req registerStartRequest, mailer mailer, settings registrationSettings) error {
	if a.db == nil {
		return errors.New("registration requires database auth")
	}
	if !settings.Enabled {
		return errors.New("registration is disabled")
	}
	username := strings.TrimSpace(req.Username)
	if err := validateUsername(username); err != nil {
		return err
	}
	email, err := normalizeEmail(req.Email)
	if err != nil {
		return err
	}
	if len(req.Password) < 8 {
		return errors.New("password must be at least 8 characters")
	}
	if err := a.ensureUsernameAvailable(username); err != nil {
		return err
	}
	if err := a.ensureEmailAvailable(email); err != nil {
		return err
	}
	inviteID := ""
	if settings.RequireInvite {
		invite, err := a.findValidInvite(req.InviteCode)
		if err != nil {
			return err
		}
		inviteID = invite.ID
	}
	if mailer == nil {
		return errors.New("email service is not configured")
	}

	passwordHash, err := hashPassword(req.Password)
	if err != nil {
		return err
	}
	code, err := randomNumericCode(6)
	if err != nil {
		return err
	}
	codeHash, err := hashPassword(code)
	if err != nil {
		return err
	}
	idToken, err := randomToken()
	if err != nil {
		return err
	}
	now := time.Now().UTC()
	_, err = a.db.Exec(`
INSERT INTO email_verifications (id, email, username, password_hash, code_hash, attempts, expires_at, created_at, updated_at, invite_id)
VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
ON CONFLICT(email) DO UPDATE SET username = excluded.username, password_hash = excluded.password_hash, code_hash = excluded.code_hash, attempts = 0, expires_at = excluded.expires_at, updated_at = excluded.updated_at, invite_id = excluded.invite_id`,
		"ev_"+idToken[:16],
		email,
		username,
		passwordHash,
		codeHash,
		now.Add(a.verificationTTL).Format(time.RFC3339Nano),
		now.Format(time.RFC3339Nano),
		now.Format(time.RFC3339Nano),
		nullString(inviteID),
	)
	if err != nil {
		return err
	}
	return mailer.SendVerificationCode(email, code, a.verificationTTL)
}

func (a *authStore) verifyRegistration(req registerVerifyRequest) (User, string, error) {
	if a.db == nil {
		return User{}, "", errors.New("registration requires database auth")
	}
	email, err := normalizeEmail(req.Email)
	if err != nil {
		return User{}, "", err
	}
	code := strings.TrimSpace(req.Code)
	if code == "" {
		return User{}, "", errors.New("verification code is required")
	}

	var verificationID, username, passwordHash, codeHash, expiresAtText string
	var inviteID sql.NullString
	var attempts int
	err = a.db.QueryRow("SELECT id, username, password_hash, code_hash, attempts, expires_at, invite_id FROM email_verifications WHERE email = ?", email).
		Scan(&verificationID, &username, &passwordHash, &codeHash, &attempts, &expiresAtText, &inviteID)
	if err != nil {
		return User{}, "", errors.New("verification request not found")
	}
	expiresAt, err := time.Parse(time.RFC3339Nano, expiresAtText)
	if err != nil || time.Now().UTC().After(expiresAt) {
		_, _ = a.db.Exec("DELETE FROM email_verifications WHERE id = ?", verificationID)
		return User{}, "", errors.New("verification code expired")
	}
	if attempts >= 5 {
		return User{}, "", errors.New("too many verification attempts")
	}
	if bcrypt.CompareHashAndPassword([]byte(codeHash), []byte(code)) != nil {
		_, _ = a.db.Exec("UPDATE email_verifications SET attempts = attempts + 1, updated_at = ? WHERE id = ?", time.Now().UTC().Format(time.RFC3339Nano), verificationID)
		return User{}, "", errors.New("invalid verification code")
	}
	if err := a.ensureUsernameAvailable(username); err != nil {
		return User{}, "", err
	}
	if err := a.ensureEmailAvailable(email); err != nil {
		return User{}, "", err
	}

	tx, err := a.db.Begin()
	if err != nil {
		return User{}, "", err
	}
	defer tx.Rollback()

	idToken, err := randomToken()
	if err != nil {
		return User{}, "", err
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	userID := "usr_" + idToken[:16]
	if inviteID.Valid && inviteID.String != "" {
		result, err := tx.Exec("UPDATE registration_invites SET used_count = used_count + 1, updated_at = ? WHERE id = ? AND disabled = 0 AND used_count < max_uses AND (expires_at IS NULL OR expires_at > ?)", now, inviteID.String, now)
		if err != nil {
			return User{}, "", err
		}
		rows, _ := result.RowsAffected()
		if rows != 1 {
			return User{}, "", errors.New("invite code is no longer valid")
		}
	}
	_, err = tx.Exec(
		"INSERT INTO users (id, username, email, password_hash, role, disabled, email_verified, created_at, updated_at) VALUES (?, ?, ?, ?, 'member', 0, 1, ?, ?)",
		userID,
		username,
		email,
		passwordHash,
		now,
		now,
	)
	if err != nil {
		return User{}, "", err
	}
	if _, err := tx.Exec("DELETE FROM email_verifications WHERE id = ?", verificationID); err != nil {
		return User{}, "", err
	}
	if err := tx.Commit(); err != nil {
		return User{}, "", err
	}
	token, err := a.createSession(userID)
	if err != nil {
		return User{}, "", err
	}
	user, err := a.getUser(userID)
	return user, token, err
}

func (a *authStore) createUser(req createUserRequest) (User, error) {
	username := strings.TrimSpace(req.Username)
	if err := validateUsername(username); err != nil {
		return User{}, err
	}
	email, err := normalizeOptionalEmail(req.Email)
	if err != nil {
		return User{}, err
	}
	if err := validateRole(req.Role); err != nil {
		return User{}, err
	}
	if len(req.Password) < 8 {
		return User{}, errors.New("password must be at least 8 characters")
	}
	hash, err := hashPassword(req.Password)
	if err != nil {
		return User{}, err
	}
	idToken, err := randomToken()
	if err != nil {
		return User{}, err
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	userID := "usr_" + idToken[:16]
	emailVerified := 0
	if email != "" {
		emailVerified = 1
	}
	_, err = a.db.Exec(
		"INSERT INTO users (id, username, email, password_hash, role, disabled, email_verified, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)",
		userID,
		username,
		nullString(email),
		hash,
		req.Role,
		emailVerified,
		now,
		now,
	)
	if err != nil {
		return User{}, err
	}
	return a.getUser(userID)
}

func (a *authStore) updateUser(userID string, req updateUserRequest) (User, error) {
	user, err := a.getUser(userID)
	if err != nil {
		return User{}, err
	}
	username := user.Username
	email := user.Email
	role := user.Role
	if req.Username != nil {
		trimmedUsername := strings.TrimSpace(*req.Username)
		if err := validateUsername(trimmedUsername); err != nil {
			return User{}, err
		}
		username = trimmedUsername
	}
	if req.Email != nil {
		normalizedEmail, err := normalizeOptionalEmail(*req.Email)
		if err != nil {
			return User{}, err
		}
		email = normalizedEmail
	}
	if req.Role != nil {
		if err := validateRole(*req.Role); err != nil {
			return User{}, err
		}
		role = *req.Role
	}
	if a.isDefaultAdmin(user) {
		if username != user.Username {
			return User{}, errors.New("cannot rename the default admin")
		}
		if role != "admin" {
			return User{}, errors.New("cannot demote the default admin")
		}
	}
	emailVerified := 0
	if email != "" {
		emailVerified = 1
	}
	if a.updateUserReadHook != nil {
		a.updateUserReadHook()
	}
	_, err = a.db.Exec(
		"UPDATE users SET username = ?, email = ?, role = ?, email_verified = ?, updated_at = ? WHERE id = ?",
		username,
		nullString(email),
		role,
		emailVerified,
		time.Now().UTC().Format(time.RFC3339Nano),
		userID,
	)
	if err != nil {
		return User{}, err
	}
	return a.getUser(userID)
}

func (a *authStore) resetUserPassword(userID string, password string) error {
	if len(password) < 8 {
		return errors.New("password must be at least 8 characters")
	}
	if a.db == nil {
		return errors.New("user management requires database auth")
	}
	hash, err := hashPassword(password)
	if err != nil {
		return err
	}
	// The password update and the invalidation of every session, push
	// subscription, outbox row, and prompt watch commit in one transaction. A
	// cleanup failure rolls the password change back.
	tx, err := a.db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	result, err := tx.Exec("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?", hash, time.Now().UTC().Format(time.RFC3339Nano), userID)
	if err != nil {
		return err
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if affected == 0 {
		return errors.New("user not found")
	}
	if err := a.invalidateUserPushStateTx(tx, userID); err != nil {
		return err
	}
	if _, err := tx.Exec("DELETE FROM auth_sessions WHERE user_id = ?", userID); err != nil {
		return err
	}
	return tx.Commit()
}

func (a *authStore) setUserDisabled(userID string, disabled bool) (User, error) {
	user, err := a.getUser(userID)
	if err != nil {
		return User{}, err
	}
	if disabled && a.isDefaultAdmin(user) {
		return User{}, errors.New("cannot disable the default admin")
	}
	disabledValue := 0
	if disabled {
		disabledValue = 1
	}
	// Disabling a user updates the flag and invalidates every session and its
	// push state in one transaction, so a partial failure cannot leave a
	// disabled user with live sessions.
	tx, err := a.db.Begin()
	if err != nil {
		return User{}, err
	}
	defer tx.Rollback()
	if _, err := tx.Exec("UPDATE users SET disabled = ?, updated_at = ? WHERE id = ?", disabledValue, time.Now().UTC().Format(time.RFC3339Nano), userID); err != nil {
		return User{}, err
	}
	if disabled {
		if err := a.invalidateUserPushStateTx(tx, userID); err != nil {
			return User{}, err
		}
		if _, err := tx.Exec("DELETE FROM auth_sessions WHERE user_id = ?", userID); err != nil {
			return User{}, err
		}
	}
	if err := tx.Commit(); err != nil {
		return User{}, err
	}
	return a.getUser(userID)
}

func (a *authStore) getUser(userID string) (User, error) {
	row := a.db.QueryRow("SELECT id, username, COALESCE(email, ''), role, disabled, email_verified, created_at, updated_at FROM users WHERE id = ?", userID)
	return scanUser(row)
}

func (a *authStore) isDefaultAdmin(user User) bool {
	return user.Username == a.username
}

// invalidateUserPushStateTx removes the user's push subscriptions, outbox rows,
// and prompt watches within the given transaction. When the Server registered a
// userPushInvalidatorTx hook it performs the work; otherwise the standalone
// store removes the same rows directly (the tables exist whenever database auth
// is configured).
func (a *authStore) invalidateUserPushStateTx(tx *sql.Tx, userID string) error {
	if tx == nil {
		return errors.New("transaction unavailable")
	}
	if a.userPushInvalidatorTx != nil {
		return a.userPushInvalidatorTx(tx, userID)
	}
	for _, statement := range []string{
		"DELETE FROM web_push_subscriptions WHERE user_id = ?",
		"DELETE FROM push_outbox WHERE user_id = ?",
		"DELETE FROM prompt_watches WHERE user_id = ?",
	} {
		if _, err := tx.Exec(statement, userID); err != nil {
			return err
		}
	}
	return nil
}

type userScanner interface {
	Scan(dest ...any) error
}

func scanUser(scanner userScanner) (User, error) {
	var user User
	var disabled, emailVerified int
	var createdAtText, updatedAtText string
	if err := scanner.Scan(&user.ID, &user.Username, &user.Email, &user.Role, &disabled, &emailVerified, &createdAtText, &updatedAtText); err != nil {
		return User{}, err
	}
	user.Disabled = disabled != 0
	user.EmailVerified = emailVerified != 0
	user.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdAtText)
	user.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedAtText)
	return user, nil
}

func scanInvite(scanner userScanner) (RegistrationInvite, error) {
	var invite RegistrationInvite
	var disabled int
	var expiresAtText sql.NullString
	var createdAtText, updatedAtText string
	if err := scanner.Scan(&invite.ID, &invite.CodePrefix, &invite.Note, &invite.MaxUses, &invite.UsedCount, &disabled, &expiresAtText, &invite.CreatedBy, &createdAtText, &updatedAtText); err != nil {
		return RegistrationInvite{}, err
	}
	invite.Disabled = disabled != 0
	if expiresAtText.Valid && expiresAtText.String != "" {
		parsed, _ := time.Parse(time.RFC3339Nano, expiresAtText.String)
		invite.ExpiresAt = &parsed
	}
	invite.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdAtText)
	invite.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedAtText)
	return invite, nil
}

func scanInviteWithHash(scanner userScanner) (RegistrationInvite, string, error) {
	var invite RegistrationInvite
	var hash string
	var disabled int
	var expiresAtText sql.NullString
	var createdAtText, updatedAtText string
	if err := scanner.Scan(&invite.ID, &hash, &invite.CodePrefix, &invite.Note, &invite.MaxUses, &invite.UsedCount, &disabled, &expiresAtText, &invite.CreatedBy, &createdAtText, &updatedAtText); err != nil {
		return RegistrationInvite{}, "", err
	}
	invite.Disabled = disabled != 0
	if expiresAtText.Valid && expiresAtText.String != "" {
		parsed, _ := time.Parse(time.RFC3339Nano, expiresAtText.String)
		invite.ExpiresAt = &parsed
	}
	invite.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdAtText)
	invite.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedAtText)
	return invite, hash, nil
}

func validateUsername(username string) error {
	if username == "" {
		return errors.New("username is required")
	}
	return nil
}

func normalizeOptionalEmail(value string) (string, error) {
	if strings.TrimSpace(value) == "" {
		return "", nil
	}
	return normalizeEmail(value)
}

func normalizeEmail(value string) (string, error) {
	email := strings.ToLower(strings.TrimSpace(value))
	if email == "" {
		return "", errors.New("email is required")
	}
	address, err := mail.ParseAddress(email)
	if err != nil || strings.ToLower(address.Address) != email {
		return "", errors.New("email is invalid")
	}
	return email, nil
}

func (a *authStore) ensureUsernameAvailable(username string) error {
	var existing string
	err := a.db.QueryRow("SELECT id FROM users WHERE username = ?", username).Scan(&existing)
	if err == nil {
		return errors.New("username already exists")
	}
	if err != sql.ErrNoRows {
		return err
	}
	return nil
}

func (a *authStore) ensureEmailAvailable(email string) error {
	var existing string
	err := a.db.QueryRow("SELECT id FROM users WHERE lower(email) = lower(?)", email).Scan(&existing)
	if err == nil {
		return errors.New("email already registered")
	}
	if err != sql.ErrNoRows {
		return err
	}
	return nil
}

func validateRole(role string) error {
	if role != "admin" && role != "member" {
		return errors.New("role must be admin or member")
	}
	return nil
}

func hashPassword(password string) (string, error) {
	if password == "" {
		return "", fmt.Errorf("password is required")
	}
	hash, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
	return string(hash), err
}

func nullString(value string) any {
	if value == "" {
		return nil
	}
	return value
}

func nullTime(value *time.Time) any {
	if value == nil {
		return nil
	}
	return value.UTC().Format(time.RFC3339Nano)
}

func boolString(value bool) string {
	if value {
		return "true"
	}
	return "false"
}

func inviteCodePrefix(code string) string {
	if len(code) <= 14 {
		return code
	}
	return code[:14]
}

func randomToken() (string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

func randomNumericCode(length int) (string, error) {
	if length <= 0 {
		return "", errors.New("code length must be positive")
	}
	var builder strings.Builder
	builder.Grow(length)
	for i := 0; i < length; i++ {
		n, err := rand.Int(rand.Reader, big.NewInt(10))
		if err != nil {
			return "", err
		}
		builder.WriteByte(byte('0' + n.Int64()))
	}
	return builder.String(), nil
}

func readJSON(r *http.Request, target any) error {
	decoder := json.NewDecoder(http.MaxBytesReader(nil, r.Body, 1<<20))
	decoder.DisallowUnknownFields()
	return decoder.Decode(target)
}
