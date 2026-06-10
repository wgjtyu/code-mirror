package agent

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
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

func TestOpencodeProxyTailsLargeMessageResponse(t *testing.T) {
	const messageCount = 70000
	const tailCount = 5
	text := strings.Repeat("x", 1024)
	var upstreamQuery string
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamQuery = r.URL.RawQuery
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte("["))
		for i := 0; i < messageCount; i++ {
			if i > 0 {
				_, _ = w.Write([]byte(","))
			}
			message, _ := json.Marshal(map[string]any{
				"info":  map[string]any{"id": "msg_" + strconv.Itoa(i)},
				"parts": []map[string]any{{"type": "text", "text": text}},
			})
			_, _ = w.Write(message)
		}
		_, _ = w.Write([]byte("]"))
	}))
	defer opencode.Close()

	proxy := OpencodeProxy{ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: "GET", Path: "/session/ses_123/message", Query: "cmTail=5&foo=bar"})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if !response.OK || response.Status != http.StatusOK || !json.Valid(response.Body) {
		t.Fatalf("unexpected response %#v", response)
	}
	if upstreamQuery != "foo=bar" {
		t.Fatalf("expected private query to be stripped, got %q", upstreamQuery)
	}

	var messages []struct {
		Info struct {
			ID string `json:"id"`
		} `json:"info"`
	}
	if err := json.Unmarshal(response.Body, &messages); err != nil {
		t.Fatalf("decode response body: %v", err)
	}
	if len(messages) != tailCount {
		t.Fatalf("expected %d messages, got %d", tailCount, len(messages))
	}
	if messages[0].Info.ID != "msg_69995" || messages[4].Info.ID != "msg_69999" {
		t.Fatalf("unexpected tail messages %#v", messages)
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
