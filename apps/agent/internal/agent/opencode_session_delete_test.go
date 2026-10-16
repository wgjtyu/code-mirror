package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"code-mirror/packages/protocol"
)

func newTestManager(t *testing.T) (string, *OpencodeManager) {
	t.Helper()
	workspace := t.TempDir()
	return workspace, NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4200, WorkspaceRoots: []string{workspace}})
}

func TestHandleSessionDeleteRoutesCanonicalOnly(t *testing.T) {
	cases := []struct {
		path   string
		expect int
	}{
		{"/session/ses_abc", http.StatusOK},
		{"/session/ses_abc/", http.StatusForbidden},
		{"/session/ses_abc/children", http.StatusForbidden},
		{"/session/", http.StatusForbidden},
		{"/session", http.StatusForbidden},
		{"/session/ses_abc?q=1", http.StatusForbidden},
	}
	for _, tc := range cases {
		workspace, manager := newTestManager(t)
		opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/session/status":
				_, _ = w.Write([]byte(`{}`))
			case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/session/ses_abc/children"):
				_, _ = w.Write([]byte(`[]`))
			case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/session/ses_abc"):
				_, _ = w.Write([]byte(`true`))
			case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/session/ses_abc"):
				http.NotFound(w, r)
			default:
				t.Fatalf("unexpected request %s %s for case path=%q", r.Method, r.URL.Path, tc.path)
			}
		}))
		defer opencode.Close()
		proxy := OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
		response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodDelete, Path: tc.path, ProjectPath: workspace})
		if err != nil {
			t.Fatalf("path %q: %v", tc.path, err)
		}
		if response.Status != tc.expect {
			t.Fatalf("path %q: status = %d, want %d; body: %s", tc.path, response.Status, tc.expect, response.Error)
		}
		opencode.Close()
	}
}

func TestHandleSessionDeleteBlocksBusySessionViaManager(t *testing.T) {
	workspace, manager := newTestManager(t)
	manager.MarkRequest(workspace, http.MethodPost, "/session/ses_busy/prompt_async")
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Fatalf("unexpected upstream call for busy session: %s %s", r.Method, r.URL.Path)
	}))
	defer opencode.Close()
	proxy := OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodDelete, Path: "/session/ses_busy", ProjectPath: workspace})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if response.Status != http.StatusConflict {
		t.Fatalf("status = %d, want %d; body: %s", response.Status, http.StatusConflict, response.Error)
	}
}

func TestHandleSessionDeleteBlocksBusySessionViaMergedStatus(t *testing.T) {
	workspace, manager := newTestManager(t)
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/session/status":
			_, _ = w.Write([]byte(`{"ses_busy_upstream":{"type":"busy"}}`))
		case "/session/ses_busy_upstream/children":
			_, _ = w.Write([]byte(`[]`))
		default:
			t.Fatalf("unexpected path %q during preflight", r.URL.Path)
		}
	}))
	defer opencode.Close()
	proxy := OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodDelete, Path: "/session/ses_busy_upstream", ProjectPath: workspace})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if response.Status != http.StatusConflict {
		t.Fatalf("status = %d, want %d; body: %s", response.Status, http.StatusConflict, response.Error)
	}
}

func TestHandleSessionDeleteReturnsStructuredBody(t *testing.T) {
	workspace, manager := newTestManager(t)
	var mu sync.Mutex
	deleteCalls := map[string]int{}
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/session/status":
			_, _ = w.Write([]byte(`{}`))
		case r.Method == http.MethodGet && r.URL.Path == "/session/ses_root/children":
			_, _ = w.Write([]byte(`[{"id":"ses_child1"},{"id":"ses_child2"}]`))
		case r.Method == http.MethodGet && r.URL.Path == "/session/ses_child1/children":
			_, _ = w.Write([]byte(`[{"id":"ses_grandchild"}]`))
		case r.Method == http.MethodGet && r.URL.Path == "/session/ses_child2/children":
			_, _ = w.Write([]byte(`[]`))
		case r.Method == http.MethodGet && r.URL.Path == "/session/ses_grandchild/children":
			_, _ = w.Write([]byte(`[]`))
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/session/ses_"):
			id := strings.TrimPrefix(r.URL.Path, "/session/")
			mu.Lock()
			deleteCalls[id]++
			mu.Unlock()
			_, _ = w.Write([]byte(`true`))
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/session/ses_"):
			http.NotFound(w, r)
		default:
			t.Fatalf("unexpected request %s %s", r.Method, r.URL.Path)
		}
	}))
	defer opencode.Close()
	proxy := OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodDelete, Path: "/session/ses_root", ProjectPath: workspace})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if !response.OK || response.Status != http.StatusOK {
		t.Fatalf("status = %d, want %d; body: %s", response.Status, http.StatusOK, response.Error)
	}
	var body struct {
		OK                bool     `json:"ok"`
		DeletedSessionIDs []string `json:"deletedSessionIds"`
	}
	if err := json.Unmarshal(response.Body, &body); err != nil {
		t.Fatalf("unmarshal body: %v", err)
	}
	if !body.OK {
		t.Fatalf("expected ok=true")
	}
	expectedIDs := []string{"ses_grandchild", "ses_child1", "ses_child2", "ses_root"}
	if len(body.DeletedSessionIDs) != len(expectedIDs) {
		t.Fatalf("deleted count = %d, want %d; got %v", len(body.DeletedSessionIDs), len(expectedIDs), body.DeletedSessionIDs)
	}
	seen := map[string]bool{}
	for _, id := range body.DeletedSessionIDs {
		seen[id] = true
	}
	for _, id := range expectedIDs {
		if !seen[id] {
			t.Fatalf("missing deleted session %q in %v", id, body.DeletedSessionIDs)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	for _, id := range expectedIDs {
		if deleteCalls[id] != 1 {
			t.Fatalf("delete calls for %s = %d, want 1", id, deleteCalls[id])
		}
	}
}

func TestHandleSessionDeleteSurvivorReturnsError(t *testing.T) {
	workspace, manager := newTestManager(t)
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/session/status":
			_, _ = w.Write([]byte(`{}`))
		case r.Method == http.MethodGet && r.URL.Path == "/session/ses_survivor/children":
			_, _ = w.Write([]byte(`[]`))
		case r.Method == http.MethodDelete && r.URL.Path == "/session/ses_survivor":
			_, _ = w.Write([]byte(`true`))
		case r.Method == http.MethodGet && r.URL.Path == "/session/ses_survivor":
			_, _ = w.Write([]byte(`{"id":"ses_survivor"}`))
		default:
			t.Fatalf("unexpected request %s %s", r.Method, r.URL.Path)
		}
	}))
	defer opencode.Close()
	proxy := OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodDelete, Path: "/session/ses_survivor", ProjectPath: workspace})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if response.Status != http.StatusBadGateway {
		t.Fatalf("status = %d, want %d; body: %s", response.Status, http.StatusBadGateway, response.Error)
	}
	if !strings.Contains(response.Error, "still present") {
		t.Fatalf("expected survivor error, got: %s", response.Error)
	}
}

// 大树（超过旧的 64 个总量上限）必须能分批删除成功：子会话全部先于根会话
// 删除，每个会话只调用一次上游 DELETE。
func TestHandleSessionDeleteLargeTreeDeletesInBatches(t *testing.T) {
	workspace, manager := newTestManager(t)
	const childCount = sessionDeleteBatchSize + 40
	childIDs := make([]string, 0, childCount)
	childrenJSON := strings.Builder{}
	childrenJSON.WriteString("[")
	for i := 0; i < childCount; i++ {
		id := fmt.Sprintf("ses_child%03d", i)
		childIDs = append(childIDs, id)
		if i > 0 {
			childrenJSON.WriteString(",")
		}
		fmt.Fprintf(&childrenJSON, `{"id":%q}`, id)
	}
	childrenJSON.WriteString("]")
	var mu sync.Mutex
	deleteCalls := map[string]int{}
	var deleteOrder []string
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/session/status":
			_, _ = w.Write([]byte(`{}`))
		case r.Method == http.MethodGet && r.URL.Path == "/session/ses_root/children":
			_, _ = w.Write([]byte(childrenJSON.String()))
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/session/ses_child") && strings.HasSuffix(r.URL.Path, "/children"):
			_, _ = w.Write([]byte(`[]`))
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/session/ses_"):
			id := strings.TrimPrefix(r.URL.Path, "/session/")
			mu.Lock()
			deleteCalls[id]++
			deleteOrder = append(deleteOrder, id)
			mu.Unlock()
			_, _ = w.Write([]byte(`true`))
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/session/ses_"):
			http.NotFound(w, r)
		default:
			t.Fatalf("unexpected request %s %s", r.Method, r.URL.Path)
		}
	}))
	defer opencode.Close()
	proxy := OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodDelete, Path: "/session/ses_root", ProjectPath: workspace})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if !response.OK || response.Status != http.StatusOK {
		t.Fatalf("status = %d, want %d; body: %s", response.Status, http.StatusOK, response.Error)
	}
	var body struct {
		OK                bool     `json:"ok"`
		DeletedSessionIDs []string `json:"deletedSessionIds"`
	}
	if err := json.Unmarshal(response.Body, &body); err != nil {
		t.Fatalf("unmarshal body: %v", err)
	}
	if len(body.DeletedSessionIDs) != childCount+1 {
		t.Fatalf("deleted count = %d, want %d", len(body.DeletedSessionIDs), childCount+1)
	}
	mu.Lock()
	defer mu.Unlock()
	for _, id := range append(childIDs, "ses_root") {
		if deleteCalls[id] != 1 {
			t.Fatalf("delete calls for %s = %d, want 1", id, deleteCalls[id])
		}
	}
	if len(deleteOrder) != childCount+1 || deleteOrder[len(deleteOrder)-1] != "ses_root" {
		t.Fatalf("root session must be deleted last, order tail: %v", deleteOrder[max(0, len(deleteOrder)-3):])
	}
}

// 超过 sessionTreeMaxNodes 安全上限的异常树仍然失败关闭，且不会发出任何
// 上游 DELETE。
func TestHandleSessionDeleteTreeExceedsSafetyCap(t *testing.T) {
	workspace, manager := newTestManager(t)
	var mu sync.Mutex
	deleteCalled := false
	counter := 0
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/session/status":
			_, _ = w.Write([]byte(`{}`))
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/session/ses_") && strings.HasSuffix(r.URL.Path, "/children"):
			// 每个会话都返回一批新子会话，形成无限膨胀的树。
			mu.Lock()
			var b strings.Builder
			b.WriteString("[")
			for i := 0; i < 8; i++ {
				counter++
				if i > 0 {
					b.WriteString(",")
				}
				fmt.Fprintf(&b, `{"id":"ses_gen_%d"}`, counter)
			}
			b.WriteString("]")
			mu.Unlock()
			_, _ = w.Write([]byte(b.String()))
		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/session/ses_"):
			mu.Lock()
			deleteCalled = true
			mu.Unlock()
			_, _ = w.Write([]byte(`true`))
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/session/ses_"):
			http.NotFound(w, r)
		default:
			t.Fatalf("unexpected request %s %s", r.Method, r.URL.Path)
		}
	}))
	defer opencode.Close()
	proxy := OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodDelete, Path: "/session/ses_root", ProjectPath: workspace})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if response.Status != http.StatusBadGateway {
		t.Fatalf("status = %d, want %d; body: %s", response.Status, http.StatusBadGateway, response.Error)
	}
	if !strings.Contains(response.Error, "maximum size") {
		t.Fatalf("expected tree size cap error, got: %s", response.Error)
	}
	mu.Lock()
	defer mu.Unlock()
	if deleteCalled {
		t.Fatalf("upstream DELETE must not be issued when the tree exceeds the safety cap")
	}
}

func TestHandleSessionDeleteRoot404IsIdempotent(t *testing.T) {
	workspace, manager := newTestManager(t)
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/session/status":
			_, _ = w.Write([]byte(`{}`))
		case r.Method == http.MethodGet && r.URL.Path == "/session/ses_gone/children":
			http.NotFound(w, r)
		case r.Method == http.MethodDelete && r.URL.Path == "/session/ses_gone":
			http.NotFound(w, r)
		default:
			t.Fatalf("unexpected request %s %s", r.Method, r.URL.Path)
		}
	}))
	defer opencode.Close()
	proxy := OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodDelete, Path: "/session/ses_gone", ProjectPath: workspace})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if !response.OK || response.Status != http.StatusOK {
		t.Fatalf("status = %d, want %d; body: %s", response.Status, http.StatusOK, response.Error)
	}
	var body struct {
		OK                bool     `json:"ok"`
		DeletedSessionIDs []string `json:"deletedSessionIds"`
	}
	if err := json.Unmarshal(response.Body, &body); err != nil {
		t.Fatalf("unmarshal body: %v", err)
	}
	if !body.OK {
		t.Fatalf("expected ok=true")
	}
	if len(body.DeletedSessionIDs) != 1 || body.DeletedSessionIDs[0] != "ses_gone" {
		t.Fatalf("expected [ses_gone], got %v", body.DeletedSessionIDs)
	}
}

func TestHandleSessionDeletePurgesLocalState(t *testing.T) {
	workspace, manager := newTestManager(t)
	manager.RememberSessions(workspace, []byte(`[{"id":"ses_purge","directory":"`+workspace+`"}]`))
	manager.MarkRequest(workspace, http.MethodPost, "/session/ses_purge/prompt_async")
	manager.ApplyEvent(workspace, []byte(`{"type":"session.status","sessionID":"ses_purge","properties":{"status":{"type":"idle"}}}`))
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/session/status":
			_, _ = w.Write([]byte(`{}`))
		case r.Method == http.MethodGet && r.URL.Path == "/session/ses_purge/children":
			_, _ = w.Write([]byte(`[]`))
		case r.Method == http.MethodDelete && r.URL.Path == "/session/ses_purge":
			_, _ = w.Write([]byte(`true`))
		case r.Method == http.MethodGet && r.URL.Path == "/session/ses_purge":
			http.NotFound(w, r)
		default:
			t.Fatalf("unexpected request %s %s", r.Method, r.URL.Path)
		}
	}))
	defer opencode.Close()
	proxy := OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodDelete, Path: "/session/ses_purge", ProjectPath: workspace})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if !response.OK {
		t.Fatalf("expected ok=true, got: %s", response.Error)
	}
	if _, ok := manager.SessionRuntimeStatus("ses_purge"); ok {
		t.Fatalf("expected session runtime to be cleared")
	}
}

func TestHandleSessionDeleteRequiresProjectPath(t *testing.T) {
	_, manager := newTestManager(t)
	proxy := OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return "http://unused", nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodDelete, Path: "/session/ses_test", ProjectPath: ""})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if response.Status != http.StatusBadRequest {
		t.Fatalf("status = %d, want %d", response.Status, http.StatusBadRequest)
	}
}

func TestHandleSessionDeletePartialChildCleanup(t *testing.T) {
	workspace, manager := newTestManager(t)
	manager.RememberSessions(workspace, []byte(`[{"id":"ses_child_ok","directory":"`+workspace+`"}]`))
	manager.ApplyEvent(workspace, []byte(`{"type":"session.status","sessionID":"ses_child_ok","properties":{"status":{"type":"idle"}}}`))
	var mu sync.Mutex
	deletedIDs := map[string]bool{}
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/session/status":
			_, _ = w.Write([]byte(`{}`))
		case r.Method == http.MethodGet && r.URL.Path == "/session/ses_root/children":
			_, _ = w.Write([]byte(`[{"id":"ses_child_ok"},{"id":"ses_child_fail"}]`))
		case r.Method == http.MethodGet && r.URL.Path == "/session/ses_child_ok/children":
			_, _ = w.Write([]byte(`[]`))
		case r.Method == http.MethodGet && r.URL.Path == "/session/ses_child_fail/children":
			_, _ = w.Write([]byte(`[]`))
		case r.Method == http.MethodDelete && r.URL.Path == "/session/ses_child_ok":
			mu.Lock()
			deletedIDs["ses_child_ok"] = true
			mu.Unlock()
			_, _ = w.Write([]byte(`true`))
		case r.Method == http.MethodDelete && r.URL.Path == "/session/ses_child_fail":
			_, _ = w.Write([]byte(`true`))
		case r.Method == http.MethodGet && r.URL.Path == "/session/ses_child_ok":
			http.NotFound(w, r)
		case r.Method == http.MethodGet && r.URL.Path == "/session/ses_child_fail":
			_, _ = w.Write([]byte(`{"id":"ses_child_fail"}`))
		default:
			t.Fatalf("unexpected request %s %s", r.Method, r.URL.Path)
		}
	}))
	defer opencode.Close()
	proxy := OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodDelete, Path: "/session/ses_root", ProjectPath: workspace})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if response.OK || response.Status != http.StatusBadGateway {
		t.Fatalf("expected non-OK, got status=%d ok=%v body=%s", response.Status, response.OK, response.Error)
	}
	mu.Lock()
	if !deletedIDs["ses_child_ok"] {
		t.Fatalf("expected ses_child_ok to be deleted upstream")
	}
	mu.Unlock()
	if _, ok := manager.SessionRuntimeStatus("ses_child_ok"); ok {
		t.Fatalf("expected ses_child_ok runtime state to be purged")
	}
}

func TestHandleSessionDeleteCleanupFailureReturnsNonOK(t *testing.T) {
	workspace, manager := newTestManager(t)
	attachDir := t.TempDir()
	bindDir := filepath.Join(attachDir, ".bindings")
	if err := os.MkdirAll(bindDir, 0o700); err != nil {
		t.Fatalf("mkdir bindDir: %v", err)
	}
	bindFile := filepath.Join(bindDir, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json")
	if err := os.WriteFile(bindFile, []byte("not-valid-json"), 0o600); err != nil {
		t.Fatalf("write bind file: %v", err)
	}
	var meta struct {
		Token     string    `json:"token"`
		SessionID string    `json:"sessionId"`
		Filename  string    `json:"filename"`
		MIME      string    `json:"mime"`
		Size      int64     `json:"size"`
		CreatedAt time.Time `json:"createdAt"`
	}
	meta.Token = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	meta.SessionID = "ses_cleanup_fail"
	meta.Filename = "test.png"
	meta.MIME = "image/png"
	meta.Size = 10
	meta.CreatedAt = time.Now()
	metaBytes, _ := json.Marshal(meta)
	if err := os.WriteFile(bindFile, metaBytes, 0o600); err != nil {
		t.Fatalf("write meta: %v", err)
	}
	if err := os.Chmod(bindFile, 0o000); err != nil {
		t.Fatalf("chmod: %v", err)
	}
	t.Cleanup(func() { _ = os.Chmod(bindFile, 0o600) })
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/session/status":
			_, _ = w.Write([]byte(`{}`))
		case r.Method == http.MethodGet && r.URL.Path == "/session/ses_cleanup_fail/children":
			_, _ = w.Write([]byte(`[]`))
		case r.Method == http.MethodDelete && r.URL.Path == "/session/ses_cleanup_fail":
			_, _ = w.Write([]byte(`true`))
		case r.Method == http.MethodGet && r.URL.Path == "/session/ses_cleanup_fail":
			http.NotFound(w, r)
		default:
			t.Fatalf("unexpected request %s %s", r.Method, r.URL.Path)
		}
	}))
	defer opencode.Close()
	proxy := OpencodeProxy{
		Manager:        manager,
		AttachmentDir:  attachDir,
		ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil },
	}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodDelete, Path: "/session/ses_cleanup_fail", ProjectPath: workspace})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if response.OK || response.Status != http.StatusBadGateway {
		t.Fatalf("expected non-OK due to cleanup failure, got status=%d ok=%v error=%s", response.Status, response.OK, response.Error)
	}
}

func TestSessionDeleteGateRejectsBindAfterDeleteLease(t *testing.T) {
	proxy := OpencodeProxy{}
	release, err := proxy.sessionDeleteGate.acquireDelete([]string{"ses_gated"})
	if err != nil {
		t.Fatalf("acquireDelete: %v", err)
	}
	defer release()
	err = proxy.bindTokenToSession("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "ses_gated")
	if err == nil {
		t.Fatalf("expected bind to be rejected for gated session")
	}
	if !strings.Contains(err.Error(), "being deleted") {
		t.Fatalf("expected 'being deleted' error, got: %v", err)
	}
}

func TestSessionDeleteGateRejectsAttachmentUploadAfterDeleteLease(t *testing.T) {
	proxy := OpencodeProxy{}
	release, err := proxy.sessionDeleteGate.acquireDelete([]string{"ses_gated_upload"})
	if err != nil {
		t.Fatalf("acquireDelete: %v", err)
	}
	defer release()
	body, _ := json.Marshal(protocol.AttachmentUploadRequest{
		SessionID: "ses_gated_upload",
		Files:     []protocol.AttachmentUpload{{Name: "test.png", MIME: "image/png", DataBase64: "iVBORw0KGgo="}},
	})
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodPost, Path: "/cm/attachments", Body: body})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if response.Status != http.StatusConflict {
		t.Fatalf("expected 409 Conflict, got %d; error=%s", response.Status, response.Error)
	}
}

func TestSessionDeleteGateBlobBindSkipsUnderDeleteLease(t *testing.T) {
	store, err := NewMessageBlobStore(t.TempDir(), 0, 0)
	if err != nil {
		t.Fatalf("new blob store: %v", err)
	}
	store.threshold = 10
	longDiff := strings.Repeat("x", 256)
	raw := []byte(`{"info":{"id":"m1","sessionID":"s1"},"parts":[{"id":"p1","diff":"` + longDiff + `"}]}`)
	compact, generated, err := rewriteMessageBlobs(raw, store, "proj")
	if err != nil {
		t.Fatalf("rewrite: %v", err)
	}
	if len(generated) == 0 {
		t.Fatalf("expected generated blobs")
	}
	proxy := OpencodeProxy{MessageBlobs: store}
	proxy.sessionDeleteGate.confirmDeleted("s1")
	_, bindErr := proxy.bindBlobsWithLease(compact, generated, "proj", "s1", "m1")
	if bindErr != nil {
		t.Fatalf("bindBlobsWithLease: %v", bindErr)
	}
	store.mu.Lock()
	foundRef := false
	for _, r := range store.refs {
		if r.Session == "s1" && r.Project == "proj" && r.Message == "m1" {
			foundRef = true
		}
	}
	store.mu.Unlock()
	if foundRef {
		t.Fatalf("expected no refs bound for gated session")
	}
}

func TestSessionDeleteGatePermanentlyMarksConfirmedDeleted(t *testing.T) {
	proxy := OpencodeProxy{}
	proxy.sessionDeleteGate.confirmDeleted("ses_permanent")
	release, err := proxy.sessionDeleteGate.acquireMutation("ses_permanent")
	if err == nil {
		release()
		t.Fatalf("expected mutation to be rejected for permanently deleted session")
	}
}

func TestSessionDeleteGateConcurrentDeletesDoNotInterfere(t *testing.T) {
	g := &sessionDeleteGate{}
	releaseA, err := g.acquireDelete([]string{"ses_a"})
	if err != nil {
		t.Fatalf("acquireDelete A: %v", err)
	}
	releaseB, err := g.acquireDelete([]string{"ses_b"})
	if err != nil {
		releaseA()
		t.Fatalf("acquireDelete B should succeed for independent session: %v", err)
	}
	releaseB()
	releaseA()

	g.mu.Lock()
	aInFlight := g.inFlight["ses_a"]
	bInFlight := g.inFlight["ses_b"]
	g.mu.Unlock()
	if aInFlight || bInFlight {
		t.Fatalf("expected no inFlight after release, got ses_a=%v ses_b=%v", aInFlight, bInFlight)
	}
}

func TestSessionDeleteGateOverlappingDeletesAreRejected(t *testing.T) {
	g := &sessionDeleteGate{}
	releaseA, err := g.acquireDelete([]string{"ses_shared"})
	if err != nil {
		t.Fatalf("acquireDelete A: %v", err)
	}
	_, err = g.acquireDelete([]string{"ses_shared"})
	if err == nil {
		t.Fatalf("expected overlapping delete to be rejected")
	}
	releaseA()
}

func TestSessionDeleteGatePendingCleanupRetryOnNextDelete(t *testing.T) {
	workspace, manager := newTestManager(t)
	proxy := OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return "http://unused", nil }}
	proxy.sessionDeleteGate.confirmDeleted("ses_retry")
	proxy.sessionDeleteGate.addPendingCleanup("ses_retry", workspace)

	proxy.sessionDeleteGate.mu.Lock()
	pendingLen := len(proxy.sessionDeleteGate.pending)
	proxy.sessionDeleteGate.mu.Unlock()
	if pendingLen != 1 {
		t.Fatalf("expected 1 pending entry, got %d", pendingLen)
	}

	proxy.retryPendingCleanups(workspace)

	proxy.sessionDeleteGate.mu.Lock()
	pendingLen = len(proxy.sessionDeleteGate.pending)
	proxy.sessionDeleteGate.mu.Unlock()
	if pendingLen != 0 {
		t.Fatalf("expected pending entry cleared after successful retry, got %d", pendingLen)
	}
}

func TestSessionDeleteGatePendingCleanupRetryRetainsOnFailure(t *testing.T) {
	workspace, manager := newTestManager(t)
	attachDir := t.TempDir()
	bindDir := filepath.Join(attachDir, ".bindings")
	if err := os.MkdirAll(bindDir, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	bindFile := filepath.Join(bindDir, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json")
	var meta struct {
		Token     string    `json:"token"`
		SessionID string    `json:"sessionId"`
		Filename  string    `json:"filename"`
		MIME      string    `json:"mime"`
		Size      int64     `json:"size"`
		CreatedAt time.Time `json:"createdAt"`
	}
	meta.Token = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	meta.SessionID = "ses_retry_fail"
	meta.Filename = "test.png"
	meta.MIME = "image/png"
	meta.Size = 10
	meta.CreatedAt = time.Now()
	metaBytes, _ := json.Marshal(meta)
	if err := os.WriteFile(bindFile, metaBytes, 0o600); err != nil {
		t.Fatalf("write: %v", err)
	}
	if err := os.Chmod(bindFile, 0o000); err != nil {
		t.Fatalf("chmod: %v", err)
	}
	t.Cleanup(func() { _ = os.Chmod(bindFile, 0o600) })
	proxy := OpencodeProxy{
		Manager:       manager,
		AttachmentDir: attachDir,
	}
	proxy.sessionDeleteGate.confirmDeleted("ses_retry_fail")
	proxy.sessionDeleteGate.addPendingCleanup("ses_retry_fail", workspace)

	proxy.retryPendingCleanups(workspace)

	proxy.sessionDeleteGate.mu.Lock()
	pendingLen := len(proxy.sessionDeleteGate.pending)
	proxy.sessionDeleteGate.mu.Unlock()
	if pendingLen != 1 {
		t.Fatalf("expected pending entry retained after failed retry, got %d", pendingLen)
	}
}

func TestSessionDeletePendingCleanupRetryCleansMissingDescendant(t *testing.T) {
	workspace, manager := newTestManager(t)
	var mu sync.Mutex
	deletedIDs := map[string]bool{}
	var deleteChildCalled bool
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/session/status":
			_, _ = w.Write([]byte(`{}`))
		case r.Method == http.MethodGet && r.URL.Path == "/session/ses_root/children":
			if deleteChildCalled {
				http.NotFound(w, r)
				return
			}
			_, _ = w.Write([]byte(`[{"id":"ses_child"}]`))
		case r.Method == http.MethodGet && r.URL.Path == "/session/ses_child/children":
			_, _ = w.Write([]byte(`[]`))
		case r.Method == http.MethodDelete && r.URL.Path == "/session/ses_child":
			mu.Lock()
			deleteChildCalled = true
			deletedIDs["ses_child"] = true
			mu.Unlock()
			_, _ = w.Write([]byte(`true`))
		case r.Method == http.MethodDelete && r.URL.Path == "/session/ses_root":
			mu.Lock()
			deletedIDs["ses_root"] = true
			mu.Unlock()
			_, _ = w.Write([]byte(`true`))
		case r.Method == http.MethodGet && r.URL.Path == "/session/ses_child":
			mu.Lock()
			gone := deleteChildCalled
			mu.Unlock()
			if gone {
				http.NotFound(w, r)
			} else {
				_, _ = w.Write([]byte(`{"id":"ses_child"}`))
			}
		case r.Method == http.MethodGet && r.URL.Path == "/session/ses_root":
			mu.Lock()
			gone := deletedIDs["ses_root"]
			mu.Unlock()
			if gone {
				http.NotFound(w, r)
			} else {
				_, _ = w.Write([]byte(`{"id":"ses_root"}`))
			}
		default:
			t.Fatalf("unexpected request %s %s", r.Method, r.URL.Path)
		}
	}))
	defer opencode.Close()
	attachDir := t.TempDir()
	bindDir := filepath.Join(attachDir, ".bindings")
	if err := os.MkdirAll(bindDir, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	bindFile := filepath.Join(bindDir, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.json")
	var meta struct {
		Token     string    `json:"token"`
		SessionID string    `json:"sessionId"`
		Filename  string    `json:"filename"`
		MIME      string    `json:"mime"`
		Size      int64     `json:"size"`
		CreatedAt time.Time `json:"createdAt"`
	}
	meta.Token = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	meta.SessionID = "ses_child"
	meta.Filename = "test.png"
	meta.MIME = "image/png"
	meta.Size = 10
	meta.CreatedAt = time.Now()
	metaBytes, _ := json.Marshal(meta)
	if err := os.WriteFile(bindFile, metaBytes, 0o600); err != nil {
		t.Fatalf("write: %v", err)
	}
	if err := os.Chmod(bindFile, 0o000); err != nil {
		t.Fatalf("chmod: %v", err)
	}
	t.Cleanup(func() { _ = os.Chmod(bindFile, 0o600) })
	proxy := OpencodeProxy{
		Manager:        manager,
		AttachmentDir:  attachDir,
		ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil },
	}
	first, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodDelete, Path: "/session/ses_root", ProjectPath: workspace})
	if err != nil {
		t.Fatalf("first handle: %v", err)
	}
	if first.OK {
		t.Fatalf("expected first delete to fail due to purge error")
	}

	mu.Lock()
	childDeletedUpstream := deletedIDs["ses_child"]
	mu.Unlock()
	if !childDeletedUpstream {
		t.Fatalf("expected ses_child to be deleted upstream")
	}

	proxy.sessionDeleteGate.mu.Lock()
	hasPending := false
	for _, p := range proxy.sessionDeleteGate.pending {
		if p.sessionID == "ses_child" {
			hasPending = true
		}
	}
	proxy.sessionDeleteGate.mu.Unlock()
	if !hasPending {
		t.Fatalf("expected pending cleanup for ses_child")
	}

	if err := os.Chmod(bindFile, 0o600); err != nil {
		t.Fatalf("chmod restore: %v", err)
	}

	second, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodDelete, Path: "/session/ses_root", ProjectPath: workspace})
	if err != nil {
		t.Fatalf("second handle: %v", err)
	}
	if !second.OK || second.Status != http.StatusOK {
		t.Fatalf("expected second delete to succeed, got status=%d error=%s", second.Status, second.Error)
	}

	proxy.sessionDeleteGate.mu.Lock()
	for _, p := range proxy.sessionDeleteGate.pending {
		if p.sessionID == "ses_child" {
			t.Fatalf("expected pending cleanup for ses_child to be cleared after retry")
		}
	}
	proxy.sessionDeleteGate.mu.Unlock()
}

func TestSessionDeleteGatePostDeniedWhileDeleteLeaseHeld(t *testing.T) {
	workspace, manager := newTestManager(t)
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Fatalf("unexpected upstream call for gated POST: %s %s", r.Method, r.URL.Path)
	}))
	defer opencode.Close()
	proxy := &OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	release, err := proxy.sessionDeleteGate.acquireDelete([]string{"ses_gated_post"})
	if err != nil {
		t.Fatalf("acquireDelete: %v", err)
	}
	defer release()
	response, err := proxy.Handle(context.Background(), protocol.Envelope{
		Method: http.MethodPost, Path: "/session/ses_gated_post/prompt_async",
		ProjectPath: workspace, Body: []byte("{}"),
	})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if response.Status != http.StatusConflict {
		t.Fatalf("status = %d, want %d; error=%s", response.Status, http.StatusConflict, response.Error)
	}
}

func TestSessionDeleteGateDeleteWaitsForPostMutation(t *testing.T) {
	workspace, manager := newTestManager(t)
	upstreamStarted := make(chan struct{})
	upstreamRelease := make(chan struct{})
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(upstreamStarted)
		<-upstreamRelease
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`true`))
	}))
	defer opencode.Close()
	proxy := &OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	postDone := make(chan protocol.Envelope, 1)
	go func() {
		resp, _ := proxy.Handle(context.Background(), protocol.Envelope{
			Method: http.MethodPost, Path: "/session/ses_post_hold/prompt_async",
			ProjectPath: workspace, Body: []byte("{}"),
		})
		postDone <- resp
	}()
	<-upstreamStarted
	deleteAcquired := make(chan struct{})
	go func() {
		rel, err := proxy.sessionDeleteGate.acquireDelete([]string{"ses_post_hold"})
		if err == nil && rel != nil {
			rel()
		}
		close(deleteAcquired)
	}()
	select {
	case <-deleteAcquired:
		t.Fatal("delete should block while POST holds mutation gate")
	case <-time.After(100 * time.Millisecond):
	}
	close(upstreamRelease)
	select {
	case <-postDone:
	case <-time.After(5 * time.Second):
		t.Fatal("POST did not complete after upstream release")
	}
	select {
	case <-deleteAcquired:
	case <-time.After(5 * time.Second):
		t.Fatal("delete did not acquire after POST released mutation gate")
	}
}
