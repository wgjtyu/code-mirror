package cloud

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestDeviceOpencodeEventsRequiresOnlineAgent(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	cookie := login(t, server)

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/devices/dev_missing/opencode/events?projectPath=/tmp/project", nil)
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)

	if recorder.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected status %d, got %d", http.StatusServiceUnavailable, recorder.Code)
	}
}
