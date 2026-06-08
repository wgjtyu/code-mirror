package cloud

import (
	"crypto/rand"
	"crypto/subtle"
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
	mu       sync.Mutex
	sessions map[string]time.Time
}

type loginRequest struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

func newAuthStore(config Config) *authStore {
	return &authStore{
		username: config.Username,
		password: config.Password,
		sessions: make(map[string]time.Time),
	}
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

	a.mu.Lock()
	a.sessions[token] = time.Now().Add(24 * time.Hour)
	a.mu.Unlock()
	return token, nil
}

func (a *authStore) valid(token string) bool {
	if token == "" {
		return false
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
	a.mu.Lock()
	delete(a.sessions, token)
	a.mu.Unlock()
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
