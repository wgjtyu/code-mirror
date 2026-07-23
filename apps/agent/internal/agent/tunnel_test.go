package agent

import (
	"context"
	"net/http"
	"sync"
	"testing"

	"code-mirror/packages/protocol"
)

func TestReleaseTunnelCancelDoesNotInvokeSubscriptionCancel(t *testing.T) {
	called := false
	cancels := map[string]context.CancelFunc{"request": func() { called = true }}
	releaseTunnelCancel(&sync.Mutex{}, cancels, "request")
	if called {
		t.Fatal("releasing subscription ownership invoked cancel")
	}
	if _, ok := cancels["request"]; ok {
		t.Fatal("subscription request remained in ordinary cancel registry")
	}
}

func TestTunnelURL(t *testing.T) {
	client := TunnelClient{
		CloudURL: "https://code-mirror.example.com",
		DeviceID: "dev_123",
	}

	url, err := client.tunnelURL()
	if err != nil {
		t.Fatalf("tunnel url: %v", err)
	}
	if url != "wss://code-mirror.example.com/agent/connect?deviceId=dev_123" {
		t.Fatalf("unexpected tunnel url %q", url)
	}
}

func TestHeavyRequestMatrix(t *testing.T) {
	tests := []struct {
		name   string
		method string
		path   string
		heavy  bool
	}{
		{"session GET", http.MethodGet, "/session/s/message", true},
		{"session POST", http.MethodPost, "/session/s/message", true},
		{"session exact message false positive", http.MethodGet, "/session/s/messages", false},
		{"attachment POST", http.MethodPost, "/cm/attachments", true},
		{"attachment child", http.MethodPost, "/cm/attachments/a", true},
		{"attachment GET", http.MethodGet, "/cm/attachments", false},
		{"file content", http.MethodGet, "/file/content", true},
		{"file content POST", http.MethodPost, "/file/content", false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := heavyRequest(protocol.Envelope{Method: tt.method, Path: tt.path}); got != tt.heavy {
				t.Fatalf("heavyRequest(%s, %s) = %v, want %v", tt.method, tt.path, got, tt.heavy)
			}
		})
	}
}
