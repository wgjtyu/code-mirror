package agent

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"code-mirror/packages/protocol"
)

func TestOpencodeProxyAllowsAndForwardsRequest(t *testing.T) {
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/global/health" {
			t.Fatalf("unexpected path %q", r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"healthy":true}`))
	}))
	defer opencode.Close()

	proxy := OpencodeProxy{ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: "GET", Path: "/global/health"})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if !response.OK || response.Status != http.StatusOK || !json.Valid(response.Body) {
		t.Fatalf("unexpected response %#v", response)
	}
}

func TestOpencodeProxyAllowsResponsesLargerThanOneMegabyte(t *testing.T) {
	largeJSON := `[{"info":{"id":"msg_large"},"parts":[{"type":"text","text":"` + strings.Repeat("x", 1<<20) + `"}]}]`
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(largeJSON))
	}))
	defer opencode.Close()

	proxy := OpencodeProxy{ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: "GET", Path: "/session/ses_123/message"})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if !response.OK || response.Status != http.StatusOK || !json.Valid(response.Body) {
		t.Fatalf("unexpected response %#v", response)
	}
	if len(response.Body) <= 1<<20 {
		t.Fatalf("expected body larger than 1MiB, got %d", len(response.Body))
	}
}

func TestOpencodeProxyDeniesRequest(t *testing.T) {
	proxy := OpencodeProxy{ResolveBaseURL: func(projectPath string) (string, error) { return "http://127.0.0.1:4096", nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: "POST", Path: "/session/ses_123/shell"})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if response.Status != http.StatusForbidden {
		t.Fatalf("expected forbidden response, got %#v", response)
	}
}
