package agent

import (
	"context"
	"net/http"
	"sync"
	"testing"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
	"go.uber.org/zap/zapcore"
	"go.uber.org/zap/zaptest/observer"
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
		{"canonical exact message GET", http.MethodGet, "/session/ses_1/message/msg_1", true},
		{"canonical exact message POST", http.MethodPost, "/session/ses_1/message/msg_1", false},
		{"encoded exact message GET", http.MethodGet, "/session/ses%5F1/message/msg%5F1", false},
		{"invalid exact message GET", http.MethodGet, "/session/ses_1/message/msg_1/part", false},
		{"session exact message false positive", http.MethodGet, "/session/s/messages", false},
		{"attachment POST", http.MethodPost, "/cm/attachments", true},
		{"attachment child", http.MethodPost, "/cm/attachments/a", true},
		{"attachment GET", http.MethodGet, "/cm/attachments", false},
		{"file content", http.MethodGet, "/file/content", true},
		{"file content POST", http.MethodPost, "/file/content", false},
		{"session catalog", http.MethodGet, "/cm/session-catalog", true},
		{"session catalog POST", http.MethodPost, "/cm/session-catalog", false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := heavyRequest(protocol.Envelope{Method: tt.method, Path: tt.path}); got != tt.heavy {
				t.Fatalf("heavyRequest(%s, %s) = %v, want %v", tt.method, tt.path, got, tt.heavy)
			}
		})
	}
}

func TestTryEnqueue(t *testing.T) {
	tests := []struct {
		name             string
		queueName        string
		queueCapacity    int
		preFill          int
		subscriptionID   string
		message          protocol.Envelope
		expectEnqueued   bool
		expectSaturation bool
	}{
		{
			name:             "heavy regular request saturated",
			queueName:        "heavy",
			queueCapacity:    2,
			preFill:          2,
			subscriptionID:   "",
			message:          protocol.Envelope{ID: "req_heavy", Method: http.MethodGet, Path: "/session/ses_abc/message", ProjectPath: "/workspace/proj"},
			expectEnqueued:   false,
			expectSaturation: true,
		},
		{
			name:             "fast event subscription saturated",
			queueName:        "fast",
			queueCapacity:    16,
			preFill:          16,
			subscriptionID:   "sub_xyz",
			message:          protocol.Envelope{ID: "req_event", Method: http.MethodGet, Path: "/event", SubscriptionID: "sub_xyz", ProjectPath: "/workspace/proj"},
			expectEnqueued:   false,
			expectSaturation: true,
		},
		{
			name:             "fast unfilled succeeds without logging",
			queueName:        "fast",
			queueCapacity:    4,
			preFill:          0,
			subscriptionID:   "",
			message:          protocol.Envelope{ID: "req_ok", Method: http.MethodGet, Path: "/project"},
			expectEnqueued:   true,
			expectSaturation: false,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			observedCore, logs := observer.New(zapcore.DebugLevel)
			client := &TunnelClient{Logger: zap.New(observedCore)}

			queue := make(chan tunnelJob, tt.queueCapacity)
			for i := 0; i < tt.preFill; i++ {
				queue <- tunnelJob{}
			}
			lengthBefore := len(queue)

			enqueued := client.tryEnqueue(queue, tunnelJob{message: tt.message}, tt.queueName, tt.subscriptionID)

			if enqueued != tt.expectEnqueued {
				t.Fatalf("enqueued: got %v want %v", enqueued, tt.expectEnqueued)
			}
			if tt.expectSaturation {
				if lengthAfter := len(queue); lengthAfter != lengthBefore {
					t.Fatalf("queue length changed on saturation: before=%d after=%d", lengthBefore, lengthAfter)
				}
			} else {
				if lengthAfter := len(queue); lengthAfter != lengthBefore+1 {
					t.Fatalf("queue length should grow by 1: before=%d after=%d", lengthBefore, lengthAfter)
				}
			}

			entries := logs.FilterMessage("agent queue saturated").All()
			if tt.expectSaturation {
				if len(entries) != 1 {
					t.Fatalf("expected one saturation log, got %d", len(entries))
				}
				fields := entries[0].ContextMap()
				if fields["queue"] != tt.queueName {
					t.Fatalf("queue: got %v want %v", fields["queue"], tt.queueName)
				}
				if fields["queueLength"] != int64(tt.preFill) {
					t.Fatalf("queueLength: got %v want %v", fields["queueLength"], tt.preFill)
				}
				if fields["queueCapacity"] != int64(tt.queueCapacity) {
					t.Fatalf("queueCapacity: got %v want %v", fields["queueCapacity"], tt.queueCapacity)
				}
				if fields["method"] != tt.message.Method {
					t.Fatalf("method: got %v want %v", fields["method"], tt.message.Method)
				}
				if fields["path"] != tt.message.Path {
					t.Fatalf("path: got %v want %v", fields["path"], tt.message.Path)
				}
				if fields["requestID"] != tt.message.ID {
					t.Fatalf("requestID: got %v want %v", fields["requestID"], tt.message.ID)
				}
				if fields["projectPath"] != tt.message.ProjectPath {
					t.Fatalf("projectPath: got %v want %v", fields["projectPath"], tt.message.ProjectPath)
				}
				if fields["subscriptionID"] != tt.subscriptionID {
					t.Fatalf("subscriptionID: got %v want %v", fields["subscriptionID"], tt.subscriptionID)
				}
			} else if len(entries) != 0 {
				t.Fatalf("expected no saturation log, got %d", len(entries))
			}
		})
	}
}
