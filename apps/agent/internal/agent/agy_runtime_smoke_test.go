package agent

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"code-mirror/packages/protocol"
)

// TestAgyRuntimeSmoke exercises the real Antigravity CLI. It is opt-in because
// it needs an installed and signed-in `agy` and consumes plan quota:
//
//	CM_AGY_SMOKE=1 go test ./apps/agent/internal/agent -run TestAgyRuntimeSmoke -v
func TestAgyRuntimeSmoke(t *testing.T) {
	if os.Getenv("CM_AGY_SMOKE") != "1" {
		t.Skip("set CM_AGY_SMOKE=1 to run the Antigravity smoke test")
	}
	root := t.TempDir()
	project := filepath.Join(root, "proj")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	canonical, _ := filepath.EvalSymlinks(project)
	runtime := NewAgyRuntime(Config{WorkspaceRoots: []string{root}}, nil, nil)
	if err := runtime.Start(context.Background()); err != nil {
		t.Fatalf("start agy: %v", err)
	}
	defer runtime.Stop()
	if status := runtime.Status(); status.State != AgyStateReady {
		t.Fatalf("status = %+v", status)
	}

	create := agyCommand(t, runtime, `{"operation":"session.create","cwd":"`+canonical+`","backend":"agy"}`)
	var created protocol.PiSessionResult
	if err := json.Unmarshal(create.Body, &created); err != nil {
		t.Fatalf("decode create: %v", err)
	}
	sessionID := created.Session.NativeID
	if sessionID == "" {
		t.Fatal("empty session id")
	}

	prompt := agyCommand(t, runtime, `{"operation":"chat.prompt","cwd":"`+canonical+`","nativeId":"`+sessionID+`","prompt":"Reply with exactly: ok","backend":"agy"}`)
	if !prompt.OK {
		t.Fatalf("prompt: %+v", prompt)
	}
	deadline := time.Now().Add(90 * time.Second)
	for time.Now().Before(deadline) {
		history := agyCommand(t, runtime, `{"operation":"chat.history","cwd":"`+canonical+`","nativeId":"`+sessionID+`","backend":"agy"}`)
		var snapshot protocol.PiChatHistoryResult
		if history.OK && json.Unmarshal(history.Body, &snapshot) == nil && snapshot.Status == "idle" && len(snapshot.Messages) >= 2 {
			text := strings.ToLower(snapshot.Messages[len(snapshot.Messages)-1].Text)
			if !strings.Contains(text, "ok") {
				t.Fatalf("unexpected answer: %q", text)
			}
			closeResp := agyCommand(t, runtime, `{"operation":"session.close","cwd":"`+canonical+`","nativeId":"`+sessionID+`","backend":"agy"}`)
			if !closeResp.OK {
				t.Fatalf("close: %+v", closeResp)
			}
			return
		}
		time.Sleep(300 * time.Millisecond)
	}
	t.Fatal("turn did not finish in time")
}

func agyCommand(t *testing.T, runtime *AgyRuntime, body string) protocol.Envelope {
	t.Helper()
	response, err := runtime.Handle(context.Background(), protocol.Envelope{
		ID: "smoke", Type: protocol.MessageTypeRequest, Method: http.MethodPost,
		Path: "/cm/coding-agent", CloudOrigin: true, Body: []byte(body),
	})
	if err != nil {
		t.Fatalf("agy command failed: %v", err)
	}
	return response
}
