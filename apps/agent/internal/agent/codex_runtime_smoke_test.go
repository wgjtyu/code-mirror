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
)

// TestCodexRuntimeSmoke exercises the real Codex CLI (`codex app-server --stdio`).
// It is opt-in because it needs an installed and signed-in `codex`:
//
//	CM_CODEX_SMOKE=1 go test ./apps/agent/internal/agent -run TestCodexRuntimeSmoke -v
func TestCodexRuntimeSmoke(t *testing.T) {
	if os.Getenv("CM_CODEX_SMOKE") != "1" {
		t.Skip("set CM_CODEX_SMOKE=1 to run the Codex smoke test")
	}
	root := t.TempDir()
	project := filepath.Join(root, "proj")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	canonical, _ := filepath.EvalSymlinks(project)

	runtime := NewCodexRuntime(Config{WorkspaceRoots: []string{root}}, nil, nil)
	if err := runtime.Start(context.Background()); err != nil {
		t.Fatalf("start codex: %v", err)
	}
	defer runtime.Stop()
	if status := runtime.Status(); status.State != CodexStateReady {
		t.Fatalf("status = %+v", status)
	}

	createResp, err := runtime.Handle(context.Background(), protocol.Envelope{
		ID: "smoke-create", Type: protocol.MessageTypeRequest, Method: http.MethodPost,
		Path: "/cm/coding-agent", CloudOrigin: true,
		Body: []byte(`{"operation":"session.create","cwd":"` + canonical + `","backend":"codex"}`),
	})
	if err != nil || !createResp.OK {
		t.Fatalf("create: err=%v resp=%+v", err, createResp)
	}
	var created protocol.PiSessionResult
	if err := json.Unmarshal(createResp.Body, &created); err != nil || created.Session.NativeID == "" {
		t.Fatalf("decode create: err=%v session=%+v", err, created.Session)
	}

	defer func() {
		delResp, err := runtime.Handle(context.Background(), protocol.Envelope{
			ID: "smoke-delete", Type: protocol.MessageTypeRequest, Method: http.MethodPost,
			Path: "/cm/coding-agent", CloudOrigin: true,
			Body: []byte(`{"operation":"session.delete","cwd":"` + canonical + `","nativeId":"` + created.Session.NativeID + `","backend":"codex"}`),
		})
		if err != nil || !delResp.OK {
			t.Errorf("delete: err=%v resp=%+v", err, delResp)
		}
	}()

	modelsResp, err := runtime.Handle(context.Background(), protocol.Envelope{
		ID: "smoke-models", Type: protocol.MessageTypeRequest, Method: http.MethodPost,
		Path: "/cm/coding-agent", CloudOrigin: true,
		Body: []byte(`{"operation":"model.list","cwd":"` + canonical + `","nativeId":"` + created.Session.NativeID + `","backend":"codex"}`),
	})
	if err != nil || !modelsResp.OK {
		t.Fatalf("model.list: err=%v resp=%+v", err, modelsResp)
	}

	generationCtx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()
	promptResp, err := runtime.Handle(generationCtx, codexTestEnvelope(protocol.PiAgentCommand{
		Operation: protocol.PiOpChatPrompt,
		Backend:   protocol.BackendCodex,
		Cwd:       canonical,
		NativeID:  created.Session.NativeID,
		Prompt:    "Reply with one sentence about how Go prevents a data race when a mutex protects a shared counter. Do not use tools.",
	}))
	if err != nil || !promptResp.OK {
		t.Fatalf("chat.prompt: err=%v resp=%+v", err, promptResp)
	}

	ticker := time.NewTicker(250 * time.Millisecond)
	defer ticker.Stop()
	for {
		runtime.mu.Lock()
		session := runtime.sessions[created.Session.NativeID]
		named, title := session.Named, session.Title
		runtime.mu.Unlock()
		if named {
			client, err := runtime.currentClient()
			if err != nil {
				t.Fatal(err)
			}
			thread, err := client.ReadThread(generationCtx, created.Session.NativeID, false)
			if err != nil || thread.Name != title {
				t.Fatalf("Codex did not persist title %q: %v", title, err)
			}
			t.Logf("Generated title: %s", title)
			break
		}
		select {
		case <-ticker.C:
		case <-generationCtx.Done():
			t.Fatal("Codex did not save a generated title")
		}
	}
}
