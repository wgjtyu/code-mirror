package cloud

import (
	"crypto/rand"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"net/mail"
	"strings"
	"sync"
	"time"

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

func (a *authStore) logout(token string) {
	if a.db != nil {
		_, _ = a.db.Exec("DELETE FROM auth_sessions WHERE token = ?", token)
		return
	}
	a.mu.Lock()
	delete(a.sessions, token)
	a.mu.Unlock()
}

func (a *authStore) userForToken(token string) (User, bool) {
	if token == "" || a.db == nil {
		return User{Username: a.username, Role: "admin"}, token != "" && a.valid(token)
	}
	var user User
	var createdAtText, updatedAtText string
	var disabled, emailVerified int
	err := a.db.QueryRow(`
SELECT users.id, users.username, COALESCE(users.email, ''), users.role, users.disabled, users.email_verified, users.created_at, users.updated_at
FROM auth_sessions
JOIN users ON users.id = auth_sessions.user_id
WHERE auth_sessions.token = ? AND auth_sessions.expires_at > ? AND users.disabled = 0`,
		token,
		time.Now().UTC().Format(time.RFC3339Nano),
	).Scan(&user.ID, &user.Username, &user.Email, &user.Role, &disabled, &emailVerified, &createdAtText, &updatedAtText)
	if err != nil {
		return User{}, false
	}
	user.Disabled = disabled != 0
	user.EmailVerified = emailVerified != 0
	user.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdAtText)
	user.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedAtText)
	return user, true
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
	var currentHash string
	if err := a.db.QueryRow("SELECT password_hash FROM users WHERE id = ?", userID).Scan(&currentHash); err != nil {
		return errors.New("user not found")
	}
	if bcrypt.CompareHashAndPassword([]byte(currentHash), []byte(currentPassword)) != nil {
		return errors.New("current password is incorrect")
	}
	hash, err := hashPassword(newPassword)
	if err != nil {
		return err
	}
	_, err = a.db.Exec("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?", hash, time.Now().UTC().Format(time.RFC3339Nano), userID)
	return err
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
		return false
	}
	expiresAt, err := time.Parse(time.RFC3339Nano, expiresAtText)
	if err != nil || time.Now().After(expiresAt) {
		_, _ = a.db.Exec("DELETE FROM auth_sessions WHERE token = ?", token)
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

func (a *authStore) startRegistration(req registerStartRequest, mailer mailer) error {
	if a.db == nil {
		return errors.New("registration requires database auth")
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
INSERT INTO email_verifications (id, email, username, password_hash, code_hash, attempts, expires_at, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)
ON CONFLICT(email) DO UPDATE SET username = excluded.username, password_hash = excluded.password_hash, code_hash = excluded.code_hash, attempts = 0, expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
		"ev_"+idToken[:16],
		email,
		username,
		passwordHash,
		codeHash,
		now.Add(a.verificationTTL).Format(time.RFC3339Nano),
		now.Format(time.RFC3339Nano),
		now.Format(time.RFC3339Nano),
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
	var attempts int
	err = a.db.QueryRow("SELECT id, username, password_hash, code_hash, attempts, expires_at FROM email_verifications WHERE email = ?", email).
		Scan(&verificationID, &username, &passwordHash, &codeHash, &attempts, &expiresAtText)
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

	idToken, err := randomToken()
	if err != nil {
		return User{}, "", err
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	userID := "usr_" + idToken[:16]
	_, err = a.db.Exec(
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
	_, _ = a.db.Exec("DELETE FROM email_verifications WHERE id = ?", verificationID)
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
	if _, err := a.getUser(userID); err != nil {
		return err
	}
	hash, err := hashPassword(password)
	if err != nil {
		return err
	}
	_, err = a.db.Exec("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?", hash, time.Now().UTC().Format(time.RFC3339Nano), userID)
	if err != nil {
		return err
	}
	return a.deleteUserSessions(userID)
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
	_, err = a.db.Exec("UPDATE users SET disabled = ?, updated_at = ? WHERE id = ?", disabledValue, time.Now().UTC().Format(time.RFC3339Nano), userID)
	if err != nil {
		return User{}, err
	}
	if disabled {
		if err := a.deleteUserSessions(userID); err != nil {
			return User{}, err
		}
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

func (a *authStore) deleteUserSessions(userID string) error {
	_, err := a.db.Exec("DELETE FROM auth_sessions WHERE user_id = ?", userID)
	return err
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
