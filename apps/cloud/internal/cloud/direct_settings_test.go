package cloud

import (
	"encoding/json"
	"net/http"
	"path/filepath"
	"strings"
	"testing"

	"code-mirror/packages/protocol"
)

func newDirectSettingsTestServer(t *testing.T) *Server {
	t.Helper()
	return NewServer(Config{Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
}

func directSettingsRequest(t *testing.T, server *Server, cookie *http.Cookie, method string, body string) *directSettingsResponse {
	t.Helper()
	recorder := directRequest(t, server, cookie, method, "/api/admin/direct/settings", body)
	if recorder.Code != http.StatusOK {
		t.Fatalf("direct settings %s = %d: %s", method, recorder.Code, recorder.Body.String())
	}
	var response directSettingsResponse
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode direct settings: %v", err)
	}
	return &response
}

func TestAdminDirectSettingsDefaultsAndUpdate(t *testing.T) {
	server := newDirectSettingsTestServer(t)
	cookie := login(t, server)

	// 未配置时返回内置默认列表，后台可以直接"恢复默认"。
	initial := directSettingsRequest(t, server, cookie, http.MethodGet, "")
	if len(initial.STUNURLs) != len(defaultDirectSTUNURLs) || initial.MaxSTUNURLs != protocol.MaxDirectSTUNURLs {
		t.Fatalf("initial settings = %#v", initial)
	}
	if len(initial.DefaultSTUNURLs) != len(defaultDirectSTUNURLs) {
		t.Fatalf("default settings = %#v", initial.DefaultSTUNURLs)
	}

	updated := directSettingsRequest(t, server, cookie, http.MethodPatch, `{"stunUrls":["stun:stun.custom.example:3478","stuns://stun.backup.example:5349"]}`)
	if len(updated.STUNURLs) != 2 || updated.STUNURLs[0] != "stun:stun.custom.example:3478" || updated.STUNURLs[1] != "stuns://stun.backup.example:5349" {
		t.Fatalf("updated settings = %#v", updated.STUNURLs)
	}
	// 重新读取必须命中已保存的值，而不是默认列表。
	reread := directSettingsRequest(t, server, cookie, http.MethodGet, "")
	if len(reread.STUNURLs) != 2 || reread.STUNURLs[1] != "stuns://stun.backup.example:5349" {
		t.Fatalf("reread settings = %#v", reread.STUNURLs)
	}
}

func TestAdminDirectSettingsEmptyListDisablesDirectMode(t *testing.T) {
	server := newDirectSettingsTestServer(t)
	cookie := login(t, server)
	device := createDeviceForTest(t, server, cookie, "macbook").Device

	enabled := directRequest(t, server, cookie, http.MethodGet, "/api/devices/"+device.ID+"/direct/config", nil)
	var config directConfigResponse
	if err := json.NewDecoder(enabled.Body).Decode(&config); err != nil || !config.Enabled || len(config.STUNURLs) == 0 {
		t.Fatalf("direct config = %#v, %v", config, err)
	}

	directSettingsRequest(t, server, cookie, http.MethodPatch, `{"stunUrls":[]}`)

	disabled := directRequest(t, server, cookie, http.MethodGet, "/api/devices/"+device.ID+"/direct/config", nil)
	if err := json.NewDecoder(disabled.Body).Decode(&config); err != nil || config.Enabled || len(config.STUNURLs) != 0 {
		t.Fatalf("disabled direct config = %#v, %v", config, err)
	}
	offer := directRequest(t, server, cookie, http.MethodPost, "/api/devices/"+device.ID+"/direct/offer", `{"offerSdp":"v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=sctp-port:5000\r\n"}`)
	if offer.Code != http.StatusNotFound {
		t.Fatalf("offer with direct disabled = %d, want 404", offer.Code)
	}
}

func TestAdminDirectSettingsRejectsInvalidLists(t *testing.T) {
	server := newDirectSettingsTestServer(t)
	cookie := login(t, server)
	for _, body := range []string{
		`{"stunUrls":["turn:relay.example:3478"]}`,
		`{"stunUrls":["https://stun.example"]}`,
		`{"stunUrls":["stun:stun.example:3478","stun:stun.example:3478"]}`,
		`{"stunUrls":["stun:stun.example:3478","stun:a:1","stun:b:2","stun:c:3","stun:d:4","stun:e:5","stun:f:6","stun:g:7","stun:h:8"]}`,
	} {
		recorder := directRequest(t, server, cookie, http.MethodPatch, "/api/admin/direct/settings", body)
		if recorder.Code != http.StatusBadRequest || !strings.Contains(recorder.Body.String(), "invalid_stun_urls") {
			t.Fatalf("invalid list %s = %d: %s", body, recorder.Code, recorder.Body.String())
		}
	}
	// 校验失败不得污染已保存的设置。
	settings := directSettingsRequest(t, server, cookie, http.MethodGet, "")
	if len(settings.STUNURLs) != len(defaultDirectSTUNURLs) {
		t.Fatalf("rejected update changed settings = %#v", settings.STUNURLs)
	}
}

func TestAdminDirectSettingsRequiresAdmin(t *testing.T) {
	server := newDirectSettingsTestServer(t)
	adminCookie := login(t, server)
	createUser(t, server, adminCookie, `{"username":"member","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, server, "member", "password123", http.StatusOK)
	recorder := directRequest(t, server, memberCookie, http.MethodGet, "/api/admin/direct/settings", nil)
	if recorder.Code != http.StatusForbidden && recorder.Code != http.StatusUnauthorized {
		t.Fatalf("member direct settings = %d, want 401 or 403", recorder.Code)
	}
}
