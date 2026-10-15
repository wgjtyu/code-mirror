package cloud

import (
	"database/sql"
	"errors"
	"net/http"
	"strings"
	"time"

	"code-mirror/packages/protocol"
)

// directSTUNSettingKey stores the administrator-configured STUN server list as
// a comma-separated value in app_settings. An empty value disables the direct
// WebRTC data plane, and an absent row means the default list applies
// (ADR-0087).
const directSTUNSettingKey = "direct.stun_urls"

// defaultDirectSTUNURLs seeds an unconfigured installation with public STUN
// servers. They are third-party services without an SLA, so the list stays
// editable and the admin API also returns it as the restore target.
var defaultDirectSTUNURLs = []string{
	"stun:stun.douyucdn.cn:18000",
	"stun:stun.hitv.com:3478",
	"stun:stun.miwifi.com:3478",
	"stun:stun.chat.bilibili.com:3478",
	"stun:stun.l.google.com:19302",
}

type directSettingsStore struct {
	db *sql.DB
}

func newDirectSettingsStore(db *sql.DB) *directSettingsStore {
	return &directSettingsStore{db: db}
}

// stunURLs returns the configured STUN server list. A nil or absent setting
// falls back to the default list, and an empty stored value disables the direct
// data plane. Callers treat an empty list as "off" rather than as an error.
func (s *directSettingsStore) stunURLs() ([]string, error) {
	if s.db == nil {
		return nil, nil
	}
	var value string
	switch err := s.db.QueryRow("SELECT value FROM app_settings WHERE key = ?", directSTUNSettingKey).Scan(&value); {
	case errors.Is(err, sql.ErrNoRows):
		return append([]string(nil), defaultDirectSTUNURLs...), nil
	case err != nil:
		return nil, err
	}
	return parseDirectSTUNURLs(value), nil
}

// updateSTUNURLs replaces the whole list. An empty list disables the direct
// data plane instead of failing validation.
func (s *directSettingsStore) updateSTUNURLs(urls []string) ([]string, error) {
	if s.db == nil {
		return nil, errors.New("direct settings require database storage")
	}
	normalized := urls
	if len(normalized) == 0 {
		normalized = nil
	}
	if _, err := s.db.Exec(
		"INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
		directSTUNSettingKey,
		strings.Join(normalized, ","),
		time.Now().UTC().Format(time.RFC3339Nano),
	); err != nil {
		return nil, err
	}
	return s.stunURLs()
}

func parseDirectSTUNURLs(value string) []string {
	if strings.TrimSpace(value) == "" {
		return nil
	}
	parts := strings.Split(value, ",")
	urls := make([]string, 0, len(parts))
	for _, part := range parts {
		trimmed := strings.TrimSpace(part)
		if trimmed == "" {
			continue
		}
		urls = append(urls, trimmed)
	}
	if len(urls) == 0 {
		return nil
	}
	return urls
}

type directSettingsResponse struct {
	STUNURLs []string `json:"stunUrls"`
	// DefaultSTUNURLs and MaxSTUNURLs let the admin UI offer a restore action
	// and bound the editor without duplicating the protocol limit.
	DefaultSTUNURLs []string `json:"defaultStunUrls"`
	MaxSTUNURLs     int      `json:"maxStunUrls"`
}

type updateDirectSettingsRequest struct {
	STUNURLs []string `json:"stunUrls"`
}

func newDirectSettingsResponse(urls []string) directSettingsResponse {
	return directSettingsResponse{
		STUNURLs:        urls,
		DefaultSTUNURLs: append([]string(nil), defaultDirectSTUNURLs...),
		MaxSTUNURLs:     protocol.MaxDirectSTUNURLs,
	}
}

func (s *Server) handleAdminDirectSettings(w http.ResponseWriter, r *http.Request) {
	urls, err := s.directSettings.stunURLs()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "direct_settings_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, newDirectSettingsResponse(urls))
}

func (s *Server) handleAdminUpdateDirectSettings(w http.ResponseWriter, r *http.Request) {
	var request updateDirectSettingsRequest
	if err := readJSON(r, &request); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_json", "invalid direct settings request")
		return
	}
	// An empty list is a deliberate kill switch for the direct data plane.
	if err := protocol.ValidateDirectSTUNURLs(request.STUNURLs); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_stun_urls", err.Error())
		return
	}
	urls, err := s.directSettings.updateSTUNURLs(request.STUNURLs)
	if err != nil {
		writeError(w, http.StatusBadRequest, "direct_settings_update_failed", err.Error())
		return
	}
	writeJSON(w, http.StatusOK, newDirectSettingsResponse(urls))
}
