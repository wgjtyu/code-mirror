package cloud

import (
	"crypto/rand"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"sync"
	"time"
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

type loginRequest struct {
	Username string `json:"username"`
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
	if err := store.migrate(); err != nil {
		return nil, err
	}
	return store, nil
}

func (a *authStore) login(username string, password string) (string, error) {
	if a.password == "" {
		return "", errors.New("cloud password is not configured")
	}
	if subtle.ConstantTimeCompare([]byte(username), []byte(a.username)) != 1 ||
		subtle.ConstantTimeCompare([]byte(password), []byte(a.password)) != 1 {
		return "", errors.New("invalid credentials")
	}

	token, err := randomToken()
	if err != nil {
		return "", err
	}

	expiresAt := time.Now().UTC().Add(a.ttl)
	if err := a.insertSession(token, expiresAt); err != nil {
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

func (a *authStore) migrate() error {
	if a.db == nil {
		return nil
	}
	_, err := a.db.Exec(`
CREATE TABLE IF NOT EXISTS auth_sessions (
  token TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL
)`)
	return err
}

func (a *authStore) insertSession(token string, expiresAt time.Time) error {
	if a.db == nil {
		return nil
	}
	_, err := a.db.Exec(
		"INSERT INTO auth_sessions (token, expires_at, created_at) VALUES (?, ?, ?)",
		token,
		expiresAt.Format(time.RFC3339Nano),
		time.Now().UTC().Format(time.RFC3339Nano),
	)
	return err
}

func (a *authStore) validDBSession(token string) bool {
	var expiresAtText string
	if err := a.db.QueryRow("SELECT expires_at FROM auth_sessions WHERE token = ?", token).Scan(&expiresAtText); err != nil {
		return false
	}
	expiresAt, err := time.Parse(time.RFC3339Nano, expiresAtText)
	if err != nil || time.Now().After(expiresAt) {
		_, _ = a.db.Exec("DELETE FROM auth_sessions WHERE token = ?", token)
		return false
	}
	return true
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
