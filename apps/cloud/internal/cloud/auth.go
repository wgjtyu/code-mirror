package cloud

import (
	"crypto/rand"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"time"

	"golang.org/x/crypto/bcrypt"
)

const sessionCookieName = "code_mirror_session"

type authStore struct {
	username string
	password string
	ttl      time.Duration
	db       *sql.DB
	mu       sync.Mutex
	sessions map[string]time.Time
}

type User struct {
	ID        string    `json:"id"`
	Username  string    `json:"username"`
	Role      string    `json:"role"`
	Disabled  bool      `json:"disabled"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
}

type loginRequest struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

type changePasswordRequest struct {
	CurrentPassword string `json:"currentPassword"`
	NewPassword     string `json:"newPassword"`
}

type createUserRequest struct {
	Username string `json:"username"`
	Password string `json:"password"`
	Role     string `json:"role"`
}

type updateUserRequest struct {
	Username *string `json:"username"`
	Role     *string `json:"role"`
}

type resetPasswordRequest struct {
	Password string `json:"password"`
}

func newAuthStore(config Config, db *sql.DB) (*authStore, error) {
	store := &authStore{
		username: config.Username,
		password: config.Password,
		ttl:      config.AuthSessionTTL(),
		db:       db,
		sessions: make(map[string]time.Time),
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
	var disabled int
	err := a.db.QueryRow(`
SELECT users.id, users.username, users.role, users.disabled, users.created_at, users.updated_at
FROM auth_sessions
JOIN users ON users.id = auth_sessions.user_id
WHERE auth_sessions.token = ? AND auth_sessions.expires_at > ? AND users.disabled = 0`,
		token,
		time.Now().UTC().Format(time.RFC3339Nano),
	).Scan(&user.ID, &user.Username, &user.Role, &disabled, &createdAtText, &updatedAtText)
	if err != nil {
		return User{}, false
	}
	user.Disabled = disabled != 0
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
	var disabled int
	err := a.db.QueryRow("SELECT id, username, password_hash, role, disabled, created_at, updated_at FROM users WHERE username = ?", username).
		Scan(&user.ID, &user.Username, &hash, &user.Role, &disabled, &createdAtText, &updatedAtText)
	if err != nil {
		return User{}, "", err
	}
	user.Disabled = disabled != 0
	user.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdAtText)
	user.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedAtText)
	return user, hash, nil
}

func (a *authStore) listUsers() ([]User, error) {
	rows, err := a.db.Query("SELECT id, username, role, disabled, created_at, updated_at FROM users ORDER BY username")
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

func (a *authStore) createUser(req createUserRequest) (User, error) {
	if err := validateUsername(req.Username); err != nil {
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
	_, err = a.db.Exec(
		"INSERT INTO users (id, username, password_hash, role, disabled, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)",
		userID,
		req.Username,
		hash,
		req.Role,
		now,
		now,
	)
	if err != nil {
		return User{}, err
	}
	return a.getUser(userID)
}

func (a *authStore) updateUser(userID string, req updateUserRequest, currentUser User) (User, error) {
	user, err := a.getUser(userID)
	if err != nil {
		return User{}, err
	}
	username := user.Username
	role := user.Role
	if req.Username != nil {
		if err := validateUsername(*req.Username); err != nil {
			return User{}, err
		}
		username = *req.Username
	}
	if req.Role != nil {
		if err := validateRole(*req.Role); err != nil {
			return User{}, err
		}
		role = *req.Role
	}
	if user.Role == "admin" && role != "admin" {
		if user.ID == currentUser.ID {
			return User{}, errors.New("cannot demote yourself")
		}
		if err := a.ensureAnotherActiveAdmin(user.ID); err != nil {
			return User{}, err
		}
	}
	_, err = a.db.Exec(
		"UPDATE users SET username = ?, role = ?, updated_at = ? WHERE id = ?",
		username,
		role,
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

func (a *authStore) setUserDisabled(userID string, disabled bool, currentUser User) (User, error) {
	user, err := a.getUser(userID)
	if err != nil {
		return User{}, err
	}
	if disabled {
		if user.ID == currentUser.ID {
			return User{}, errors.New("cannot disable yourself")
		}
		if user.Role == "admin" {
			if err := a.ensureAnotherActiveAdmin(user.ID); err != nil {
				return User{}, err
			}
		}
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
	row := a.db.QueryRow("SELECT id, username, role, disabled, created_at, updated_at FROM users WHERE id = ?", userID)
	return scanUser(row)
}

func (a *authStore) ensureAnotherActiveAdmin(userID string) error {
	var count int
	if err := a.db.QueryRow("SELECT COUNT(*) FROM users WHERE role = 'admin' AND disabled = 0 AND id <> ?", userID).Scan(&count); err != nil {
		return err
	}
	if count == 0 {
		return errors.New("cannot remove the last active admin")
	}
	return nil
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
	var disabled int
	var createdAtText, updatedAtText string
	if err := scanner.Scan(&user.ID, &user.Username, &user.Role, &disabled, &createdAtText, &updatedAtText); err != nil {
		return User{}, err
	}
	user.Disabled = disabled != 0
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

func readJSON(r *http.Request, target any) error {
	decoder := json.NewDecoder(http.MaxBytesReader(nil, r.Body, 1<<20))
	decoder.DisallowUnknownFields()
	return decoder.Decode(target)
}
