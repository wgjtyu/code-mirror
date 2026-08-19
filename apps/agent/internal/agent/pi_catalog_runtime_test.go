package agent

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
	"go.uber.org/zap/zapcore"
	"go.uber.org/zap/zaptest/observer"
)

func TestPiRuntimeRejectsNonCloudCodingAgent(t *testing.T) {
	rt := newTestRuntime(t, Config{PiBridgePath: "/nonexistent"})
	rt.setStateLocked(PiStateReady, PiErrNone)
	resp, err := rt.Handle(context.Background(), protocol.Envelope{ID: "ca-1", Type: protocol.MessageTypeRequest, Method: http.MethodPost, Path: "/cm/coding-agent", CloudOrigin: false, Body: json.RawMessage(`{"operation":"session.list","cwd":"/work"}`)})
	if err != nil {
		t.Fatalf("handle: %v", err)
	}
	if resp.Status != http.StatusForbidden {
		t.Fatalf("non-cloud /cm/coding-agent status = %d, want 403", resp.Status)
	}
}

func TestPiRuntimeRejectsUnsupportedOperation(t *testing.T) {
	rt := newTestRuntime(t, Config{PiBridgePath: "/nonexistent"})
	rt.setStateLocked(PiStateReady, PiErrNone)
	resp, err := rt.Handle(context.Background(), protocol.Envelope{ID: "ca-2", Type: protocol.MessageTypeRequest, Method: http.MethodPost, Path: "/cm/coding-agent", CloudOrigin: true, Body: json.RawMessage(`{"operation":"chat.sendMessage"}`)})
	if err != nil {
		t.Fatalf("handle: %v", err)
	}
	if resp.Status != http.StatusBadRequest {
		t.Fatalf("unsupported op status = %d, want 400", resp.Status)
	}
}

func TestPiRuntimeDecodesValidOperation(t *testing.T) {
	dir := t.TempDir()
	work := filepath.Join(dir, "work")
	if err := os.MkdirAll(work, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	rt := newTestRuntime(t, Config{PiBridgePath: "/nonexistent", WorkspaceRoots: []string{work}})
	rt.setStateLocked(PiStateReady, PiErrNone)
	resp, err := rt.Handle(context.Background(), protocol.Envelope{ID: "ca-3", Type: protocol.MessageTypeRequest, Method: http.MethodPost, Path: "/cm/coding-agent", CloudOrigin: true, Body: json.RawMessage(`{"operation":"project.list"}`)})
	if err != nil {
		t.Fatalf("handle: %v", err)
	}
	if resp.Status != http.StatusServiceUnavailable {
		t.Fatalf("valid op on stopped runtime status = %d, want 503", resp.Status)
	}
}

func TestPiRuntimeLogsCatalogOperationAndWorkspaceRootCount(t *testing.T) {
	dir := t.TempDir()
	work := filepath.Join(dir, "work")
	if err := os.MkdirAll(work, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	core, logs := observer.New(zapcore.InfoLevel)
	rt := NewPiRuntime(Config{PiBridgePath: "/nonexistent", WorkspaceRoots: []string{work}}, zap.New(core))
	rt.setStateLocked(PiStateReady, PiErrNone)
	_, _ = rt.Handle(context.Background(), protocol.Envelope{
		ID:          "catalog-request",
		Type:        protocol.MessageTypeRequest,
		Method:      http.MethodPost,
		Path:        "/cm/coding-agent",
		CloudOrigin: true,
		Body:        json.RawMessage(`{"operation":"project.list"}`),
	})

	entries := logs.FilterMessage("pi coding-agent request").All()
	if len(entries) != 1 {
		t.Fatalf("catalog log entries = %d, want 1", len(entries))
	}
	fields := entries[0].ContextMap()
	roots, ok := fields["workspaceRoots"].([]interface{})
	if fields["operation"] != string(protocol.PiOpProjectList) || fields["requestID"] != "catalog-request" || fields["workspaceRootCount"] != int64(1) || fields["workspaceRootsValid"] != true || !ok || len(roots) != 1 || roots[0] != rt.workspaceRoots[0] {
		t.Fatalf("catalog log fields = %#v", fields)
	}
}

func TestPiRuntimeRejectsUnknownFields(t *testing.T) {
	rt := newTestRuntime(t, Config{PiBridgePath: "/nonexistent", WorkspaceRoots: []string{"/work"}})
	rt.setStateLocked(PiStateReady, PiErrNone)
	resp, err := rt.Handle(context.Background(), protocol.Envelope{ID: "ca-x", Type: protocol.MessageTypeRequest, Method: http.MethodPost, Path: "/cm/coding-agent", CloudOrigin: true, Body: json.RawMessage(`{"operation":"project.list","cwd":"/work"}`)})
	if err != nil {
		t.Fatalf("handle: %v", err)
	}
	if resp.Status != http.StatusBadRequest {
		t.Fatalf("unknown field status = %d, want 400", resp.Status)
	}
}

func TestPiRuntimeRejectsMalformedOperationBody(t *testing.T) {
	rt := newTestRuntime(t, Config{PiBridgePath: "/nonexistent"})
	rt.setStateLocked(PiStateReady, PiErrNone)
	resp, err := rt.Handle(context.Background(), protocol.Envelope{ID: "ca-4", Type: protocol.MessageTypeRequest, Method: http.MethodPost, Path: "/cm/coding-agent", CloudOrigin: true, Body: json.RawMessage(`not json`)})
	if err != nil {
		t.Fatalf("handle: %v", err)
	}
	if resp.Status != http.StatusBadRequest {
		t.Fatalf("malformed body status = %d, want 400", resp.Status)
	}
}

func TestPiRuntimeEmptyOperationBody(t *testing.T) {
	rt := newTestRuntime(t, Config{PiBridgePath: "/nonexistent"})
	rt.setStateLocked(PiStateReady, PiErrNone)
	resp, err := rt.Handle(context.Background(), protocol.Envelope{ID: "ca-5", Type: protocol.MessageTypeRequest, Method: http.MethodPost, Path: "/cm/coding-agent", CloudOrigin: true, Body: nil})
	if err != nil {
		t.Fatalf("handle: %v", err)
	}
	if resp.Status != http.StatusBadRequest {
		t.Fatalf("empty body status = %d, want 400", resp.Status)
	}
}

func TestPiRuntimeSessionCreateRejectsNativeID(t *testing.T) {
	rt := newTestRuntime(t, Config{PiBridgePath: "/nonexistent", WorkspaceRoots: []string{"/work"}})
	rt.setStateLocked(PiStateReady, PiErrNone)
	resp, err := rt.Handle(context.Background(), protocol.Envelope{ID: "ca-6", Type: protocol.MessageTypeRequest, Method: http.MethodPost, Path: "/cm/coding-agent", CloudOrigin: true, Body: json.RawMessage(`{"operation":"session.create","cwd":"/work","nativeId":"pi_abc"}`)})
	if err != nil {
		t.Fatalf("handle: %v", err)
	}
	if resp.Status != http.StatusBadRequest {
		t.Fatalf("create with nativeId status = %d, want 400", resp.Status)
	}
}

func TestPiRuntimeSessionGetRequiresCwdAndNativeID(t *testing.T) {
	rt := newTestRuntime(t, Config{PiBridgePath: "/nonexistent", WorkspaceRoots: []string{"/work"}})
	rt.setStateLocked(PiStateReady, PiErrNone)
	resp, err := rt.Handle(context.Background(), protocol.Envelope{ID: "ca-7", Type: protocol.MessageTypeRequest, Method: http.MethodPost, Path: "/cm/coding-agent", CloudOrigin: true, Body: json.RawMessage(`{"operation":"session.get","sessionId":"pis_abc"}`)})
	if err != nil {
		t.Fatalf("handle: %v", err)
	}
	if resp.Status != http.StatusBadRequest {
		t.Fatalf("get with canonical sessionId status = %d, want 400", resp.Status)
	}
}

// TestPiRuntimePinnedWorkspaceRootsRetargetCannotExpandAuthority verifies that
// PiRuntime resolves and pins configured workspace roots at construction, so
// retargeting a configured symlink after startup cannot expand authority: the
// pinned canonical root is what scope checks use.
func TestPiRuntimePinnedWorkspaceRootsRetargetCannotExpandAuthority(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink behavior differs on windows")
	}
	dir := t.TempDir()
	realRoot := filepath.Join(dir, "real")
	outside := filepath.Join(dir, "outside")
	if err := os.MkdirAll(realRoot, 0o755); err != nil {
		t.Fatalf("mkdir real: %v", err)
	}
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatalf("mkdir outside: %v", err)
	}
	link := filepath.Join(dir, "link")
	if err := os.Symlink(realRoot, link); err != nil {
		t.Fatalf("symlink: %v", err)
	}

	resolvedRoot, err := filepath.EvalSymlinks(realRoot)
	if err != nil {
		t.Fatalf("eval: %v", err)
	}

	// Construct the runtime: roots are pinned to the resolved real target.
	rt := NewPiRuntime(Config{PiBridgePath: "/nonexistent", WorkspaceRoots: []string{link}}, zap.NewNop())
	if err := rt.WorkspaceRootsErr(); err != nil {
		t.Fatalf("unexpected workspace err: %v", err)
	}
	if len(rt.WorkspaceRoots()) != 1 || rt.WorkspaceRoots()[0] != resolvedRoot {
		t.Fatalf("pinned roots = %v, want [%q]", rt.WorkspaceRoots(), resolvedRoot)
	}

	// Retarget the symlink to the outside directory.
	if err := os.Remove(link); err != nil {
		t.Fatalf("remove link: %v", err)
	}
	if err := os.Symlink(outside, link); err != nil {
		t.Fatalf("retarget symlink: %v", err)
	}
	resolvedOutside, err := filepath.EvalSymlinks(outside)
	if err != nil {
		t.Fatalf("eval outside: %v", err)
	}

	// The pinned root is unchanged; the retargeted location is NOT in scope.
	if rt.workspaceScopeOK(link) {
		t.Fatal("retargeted symlink must not be under pinned roots")
	}
	if rt.workspaceScopeOK(resolvedOutside) {
		t.Fatal("outside dir must not be under pinned roots")
	}
	// The originally pinned root remains in scope.
	if !rt.workspaceScopeOK(resolvedRoot) {
		t.Fatal("original canonical root must remain in scope")
	}
	nested := filepath.Join(resolvedRoot, "nested")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatalf("mkdir nested: %v", err)
	}
	if !rt.workspaceScopeOK(nested) {
		t.Fatal("path under canonical root must remain in scope")
	}
}

func TestPiRuntimeDiagnosticsRejectsBody(t *testing.T) {
	rt := newTestRuntime(t, Config{PiBridgePath: "/nonexistent"})
	rt.setStateLocked(PiStateReady, PiErrNone)
	resp, err := rt.Handle(context.Background(), protocol.Envelope{ID: "h-1", Type: protocol.MessageTypeRequest, Method: http.MethodGet, Path: "/global/health", Body: json.RawMessage(`{}`)})
	if err != nil {
		t.Fatalf("handle: %v", err)
	}
	if resp.Status != http.StatusBadRequest {
		t.Fatalf("diagnostics with body status = %d, want 400", resp.Status)
	}
}

// TestPiRuntimeRetargetedSymlinkRejectedOnSubsequentRequest verifies item 10:
// the PiRuntime pins canonical workspace roots at construction. A configured
// symlink that is retargeted after construction cannot expand authority, and a
// later request whose resolved path now escapes the pinned root is rejected
// with "path not under configured roots" even though the lexical path is
// unchanged. There is an unavoidable residual TOCTOU (the string-based SDK
// accepts path strings, not dir FDs) between resolving the path and the sidecar
// call; this test proves the pinned-root check closes the window as far as the
// string-based SDK permits.
func TestPiRuntimeRetargetedSymlinkRejectedOnSubsequentRequest(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink behavior differs on windows")
	}
	dir := t.TempDir()
	realRoot := filepath.Join(dir, "real")
	outside := filepath.Join(dir, "outside")
	if err := os.MkdirAll(realRoot, 0o755); err != nil {
		t.Fatalf("mkdir real: %v", err)
	}
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatalf("mkdir outside: %v", err)
	}
	link := filepath.Join(dir, "link")
	if err := os.Symlink(realRoot, link); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	resolvedRoot, err := filepath.EvalSymlinks(realRoot)
	if err != nil {
		t.Fatalf("eval: %v", err)
	}

	rt := NewPiRuntime(Config{PiBridgePath: "/nonexistent", WorkspaceRoots: []string{link}}, zap.NewNop())
	if err := rt.WorkspaceRootsErr(); err != nil {
		t.Fatalf("workspace err: %v", err)
	}
	// Mark ready so handleCodingAgent proceeds to the containment check (no real
	// sidecar is exercised; /nonexistent is never launched).
	rt.setStateLocked(PiStateReady, PiErrNone)
	// The pinned root must be the resolved real target, not the symlink.
	if len(rt.WorkspaceRoots()) != 1 || rt.WorkspaceRoots()[0] != resolvedRoot {
		t.Fatalf("pinned roots = %v, want [%q]", rt.WorkspaceRoots(), resolvedRoot)
	}

	// Retarget the configured symlink to the outside directory.
	if err := os.Remove(link); err != nil {
		t.Fatalf("remove link: %v", err)
	}
	if err := os.Symlink(outside, link); err != nil {
		t.Fatalf("retarget symlink: %v", err)
	}

	// A session.create whose lexical cwd is under the (now retargeted) symlink.
	// canonicalizeContained resolves cwd against the PINNED roots (resolvedRoot);
	// the resolved path now points outside, so containment fails.
	req := codingAgentReq(protocol.PiOpSessionCreate, link, "")
	req.ProjectPath = link
	req.ProjectID = "proj_x"
	resp, err := rt.Handle(context.Background(), req)
	if err != nil {
		t.Fatalf("handle err: %v", err)
	}
	if resp.Status != http.StatusBadRequest {
		t.Fatalf("retargeted symlink request status = %d, want 400 (error=%q)", resp.Status, resp.Error)
	}
}
