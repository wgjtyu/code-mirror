package cloud

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestWebFallbackServesIndex(t *testing.T) {
	server := NewServer(Config{Addr: ":0"})
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/sessions/abc", nil)

	server.Handler().ServeHTTP(recorder, request)

	if recorder.Code != http.StatusOK {
		t.Fatalf("expected status %d, got %d", http.StatusOK, recorder.Code)
	}
}

func TestWebDoesNotCatchAPI(t *testing.T) {
	server := NewServer(Config{Addr: ":0"})
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/missing", nil)

	server.Handler().ServeHTTP(recorder, request)

	if recorder.Code != http.StatusNotFound {
		t.Fatalf("expected status %d, got %d", http.StatusNotFound, recorder.Code)
	}
}
