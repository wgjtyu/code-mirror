package agent

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"testing"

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

	modelsResp, err := runtime.Handle(context.Background(), protocol.Envelope{
		ID: "smoke-models", Type: protocol.MessageTypeRequest, Method: http.MethodPost,
		Path: "/cm/coding-agent", CloudOrigin: true,
		Body: []byte(`{"operation":"model.list","cwd":"` + canonical + `","nativeId":"` + created.Session.NativeID + `","backend":"codex"}`),
	})
	if err != nil || !modelsResp.OK {
		t.Fatalf("model.list: err=%v resp=%+v", err, modelsResp)
	}

	delResp, err := runtime.Handle(context.Background(), protocol.Envelope{
		ID: "smoke-delete", Type: protocol.MessageTypeRequest, Method: http.MethodPost,
		Path: "/cm/coding-agent", CloudOrigin: true,
		Body: []byte(`{"operation":"session.delete","cwd":"` + canonical + `","nativeId":"` + created.Session.NativeID + `","backend":"codex"}`),
	})
	if err != nil || !delResp.OK {
		t.Fatalf("delete: err=%v resp=%+v", err, delResp)
	}
}
