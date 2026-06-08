package cloud

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestDeviceOpencodeRejectsDeniedRequestBeforeTunnel(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	cookie := login(t, server)

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/devices/dev_missing/opencode", bytes.NewBufferString(`{"method":"POST","path":"/session/ses_123/shell"}`))
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)

	if recorder.Code != http.StatusForbidden {
		t.Fatalf("expected status %d, got %d", http.StatusForbidden, recorder.Code)
	}
}
