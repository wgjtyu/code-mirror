package agent

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

func TestBackendRouterDirectRoutesAgy(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "proj")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	stub := &stubAgyClient{nextID: "sess-direct"}
	runtime := NewAgyRuntime(Config{WorkspaceRoots: []string{root}}, zap.NewNop(), nil)
	runtime.newClient = func(context.Context) (agyClient, error) { return stub, nil }
	if err := runtime.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer runtime.Stop()
	router := &BackendRouter{agy: runtime, logger: zap.NewNop()}

	response, err := router.HandleDirect(context.Background(), protocol.Envelope{
		ID: "direct-1", Type: protocol.MessageTypeRequest, Method: http.MethodPost,
		Path: "/cm/coding-agent", Target: protocol.RouteTargetPi,
		Body: []byte(`{"operation":"session.create","cwd":"` + project + `","backend":"agy"}`),
	})
	if err != nil || !response.OK {
		t.Fatalf("direct create: err=%v response=%+v", err, response)
	}
	var created protocol.PiSessionResult
	if err := json.Unmarshal(response.Body, &created); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if created.Session.Backend != protocol.BackendAgy {
		t.Fatalf("backend = %q", created.Session.Backend)
	}
}

func TestBackendRouterDirectEventsFanOut(t *testing.T) {
	stub := &stubAgyClient{nextID: "sess-direct"}
	runtime := NewAgyRuntime(Config{WorkspaceRoots: []string{t.TempDir()}}, zap.NewNop(), nil)
	runtime.newClient = func(context.Context) (agyClient, error) { return stub, nil }
	if err := runtime.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer runtime.Stop()
	router := &BackendRouter{agy: runtime, pi: NewPiRuntime(Config{}, zap.NewNop()), logger: zap.NewNop()}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	events := make(chan protocol.Envelope, 16)
	relay := router.EventHandler()
	if err := relay(ctx, protocol.Envelope{Target: protocol.RouteTargetPi, Method: http.MethodGet, Path: "/event", SubscriptionID: "relay:test"}, func(event protocol.Envelope) error {
		events <- event
		return nil
	}); err != nil {
		t.Fatalf("ready Antigravity must be sufficient for relay: %v", err)
	}
	start := time.Now()
	if err := router.SubscribeDirectEvents(ctx, protocol.Envelope{
		Target: protocol.RouteTargetPi, Method: http.MethodGet, Path: "/event", SubscriptionID: "direct:test",
	}, func(event protocol.Envelope) error {
		events <- event
		return nil
	}); err != nil {
		t.Fatalf("subscribe: %v", err)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("subscribe blocked for %s", elapsed)
	}

	runtime.mu.Lock()
	runtime.newSessionLocked("sess-direct", runtime.workspace[0]).Loaded = true
	runtime.mu.Unlock()
	runtime.handleNotification("session/update", json.RawMessage(`{"sessionId":"sess-direct","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"hi"}}}`))
	deadline := time.After(3 * time.Second)
	for received := 0; received < 2; {
		select {
		case event := <-events:
			if event.Event != "pi" {
				continue
			}
			var payload map[string]any
			if json.Unmarshal(event.Body, &payload) == nil && payload["sessionId"] == "sess-direct" && payload["type"] == "chat.patch" {
				received++
			}
		case <-deadline:
			t.Fatal("direct and relay streams did not both deliver the agy chat event")
		}
	}
}
