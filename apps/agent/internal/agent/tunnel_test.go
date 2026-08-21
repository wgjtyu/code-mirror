package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
	"go.uber.org/zap/zapcore"
	"go.uber.org/zap/zaptest/observer"
	"nhooyr.io/websocket"
	"nhooyr.io/websocket/wsjson"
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
				if _, ok := fields["projectPath"]; ok {
					t.Fatalf("projectPath must not be logged: %v", fields["projectPath"])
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

func TestTunnelDiagnosticHeadersConcurrentSendAndSingleAttempt(t *testing.T) {
	const diagnosticCount = 20
	type result struct {
		header http.Header
		seen   map[uint64]int
		err    error
	}
	results := make(chan result, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		conn, err := websocket.Accept(w, request, nil)
		if err != nil {
			results <- result{err: err}
			return
		}
		defer conn.CloseNow()
		seen := make(map[uint64]int, diagnosticCount)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		for len(seen) < diagnosticCount {
			_, data, readErr := conn.Read(ctx)
			if readErr != nil {
				results <- result{header: request.Header.Clone(), seen: seen, err: readErr}
				return
			}
			var envelope map[string]json.RawMessage
			if json.Unmarshal(data, &envelope) != nil {
				results <- result{err: fmt.Errorf("invalid concurrent websocket JSON")}
				return
			}
			if len(envelope) != 2 || string(envelope["type"]) != `"agent.diagnostic"` {
				continue
			}
			var diagnostic protocol.AgentDiagnostic
			if err := json.Unmarshal(envelope["body"], &diagnostic); err != nil {
				results <- result{err: err}
				return
			}
			seen[diagnostic.Sequence]++
		}
		results <- result{header: request.Header.Clone(), seen: seen}
	}))
	defer server.Close()

	diagnostics := make(chan protocol.AgentDiagnostic, diagnosticCount+1)
	diagnostics <- protocol.AgentDiagnostic{
		SchemaVersion: protocol.AgentDiagnosticLegacySchemaVersion,
		Sequence:      999,
		OccurredAt:    time.Now().Add(-diagnosticQueueMaxAge - time.Minute).UTC().Format(time.RFC3339Nano),
		Event:         protocol.AgentDiagnosticEventPiProcessStart,
		Outcome:       protocol.AgentDiagnosticOutcomeStarted,
	}
	for sequence := 1; sequence <= diagnosticCount; sequence++ {
		diagnostics <- protocol.AgentDiagnostic{
			SchemaVersion: protocol.AgentDiagnosticLegacySchemaVersion,
			Sequence:      uint64(sequence),
			OccurredAt:    time.Now().UTC().Format(time.RFC3339Nano),
			Event:         protocol.AgentDiagnosticEventPiProcessStart,
			Outcome:       protocol.AgentDiagnosticOutcomeStarted,
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	client := TunnelClient{
		CloudURL:      server.URL,
		DeviceID:      "device",
		DeviceToken:   "token",
		AgentVersion:  "1.2.3",
		AgentPlatform: "linux",
		Diagnostics:   diagnostics,
		Heartbeat:     time.Millisecond,
		Logger:        zap.NewNop(),
	}
	done := make(chan error, 1)
	go func() { done <- client.runOnce(ctx) }()

	got := <-results
	if got.err != nil {
		t.Fatalf("receive diagnostics: %v", got.err)
	}
	if got.header.Get("X-Code-Mirror-Agent-Version") != "1.2.3" || got.header.Get("X-Code-Mirror-Agent-Platform") != "linux" {
		t.Fatalf("identity headers = %#v", got.header)
	}
	for sequence := uint64(1); sequence <= diagnosticCount; sequence++ {
		if got.seen[sequence] != 1 {
			t.Fatalf("sequence %d sent %d times, want exactly once", sequence, got.seen[sequence])
		}
	}
	if got.seen[999] != 0 {
		t.Fatal("expired diagnostic was sent")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("tunnel did not stop")
	}
}

func TestTunnelDiagnosticWriteFailureConsumesRecordWithoutRetry(t *testing.T) {
	accepted := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		conn, err := websocket.Accept(w, request, nil)
		if err != nil {
			return
		}
		close(accepted)
		defer conn.CloseNow()
		_, _, _ = conn.Read(context.Background())
	}))
	defer server.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, "ws"+server.URL[len("http"):], nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	<-accepted
	conn.CloseNow()
	diagnostics := make(chan protocol.AgentDiagnostic, 1)
	diagnostics <- protocol.AgentDiagnostic{
		SchemaVersion: protocol.AgentDiagnosticLegacySchemaVersion,
		Sequence:      1,
		OccurredAt:    time.Now().UTC().Format(time.RFC3339Nano),
		Event:         protocol.AgentDiagnosticEventPiProcessStart,
		Outcome:       protocol.AgentDiagnosticOutcomeStarted,
	}
	client := TunnelClient{Diagnostics: diagnostics, Logger: zap.NewNop()}
	if err := client.diagnosticLoop(ctx, conn, &sync.Mutex{}); err == nil {
		t.Fatal("expected diagnostic write failure")
	}
	if len(diagnostics) != 0 {
		t.Fatal("failed diagnostic was requeued")
	}
}

func TestTunnelQuiesceCancelsHandlersButKeepsDiagnosticWriter(t *testing.T) {
	handlerStarted := make(chan struct{})
	handlerCanceled := make(chan struct{})
	diagnosticReceived := make(chan error, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, request *http.Request) {
		conn, err := websocket.Accept(w, request, nil)
		if err != nil {
			diagnosticReceived <- err
			return
		}
		defer conn.CloseNow()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := wsjson.Write(ctx, conn, protocol.Envelope{ID: "blocking", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/blocking"}); err != nil {
			diagnosticReceived <- err
			return
		}
		for {
			var envelope protocol.Envelope
			if err := wsjson.Read(ctx, conn, &envelope); err != nil {
				diagnosticReceived <- err
				return
			}
			if envelope.Type == protocol.MessageTypeAgentDiagnostic {
				diagnosticReceived <- nil
				return
			}
		}
	}))
	defer server.Close()

	emitter := NewDiagnosticEmitter(zap.NewNop())
	quiesce := make(chan struct{})
	ctx, cancel := context.WithCancel(context.Background())
	client := TunnelClient{
		CloudURL:          server.URL,
		DeviceID:          "device",
		DeviceToken:       "token",
		DiagnosticEmitter: emitter,
		Quiesce:           quiesce,
		Heartbeat:         time.Hour,
		Handler: func(ctx context.Context, _ protocol.Envelope) (protocol.Envelope, error) {
			close(handlerStarted)
			<-ctx.Done()
			close(handlerCanceled)
			return protocol.Envelope{}, ctx.Err()
		},
		Logger: zap.NewNop(),
	}
	done := make(chan error, 1)
	go func() { done <- client.runOnce(ctx) }()
	<-handlerStarted
	close(quiesce)
	select {
	case <-handlerCanceled:
	case <-time.After(time.Second):
		t.Fatal("quiesce did not cancel the active handler")
	}
	emitter.Emit(protocol.AgentDiagnostic{Event: protocol.AgentDiagnosticEventPiProcessStart, Outcome: protocol.AgentDiagnosticOutcomeStarted})
	drainCtx, cancelDrain := context.WithTimeout(context.Background(), time.Second)
	emitter.WaitUntilDrained(drainCtx)
	cancelDrain()
	if err := <-diagnosticReceived; err != nil {
		t.Fatalf("receive diagnostic after quiesce: %v", err)
	}
	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("tunnel did not stop")
	}
}
