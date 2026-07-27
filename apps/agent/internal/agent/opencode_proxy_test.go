package agent

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"code-mirror/packages/protocol"
)

func TestReadLimitedResponseRejectsOversizeAndEscapedOversize(t *testing.T) {
	bodies := [][]byte{[]byte(strings.Repeat("x", protocol.MaxResponseBody+1))}
	raw := strings.Repeat("\x00", protocol.MaxResponseBody/6+1)
	escaped, err := json.Marshal(raw)
	if err != nil {
		t.Fatalf("marshal invalid bytes: %v", err)
	}
	if len(raw) >= protocol.MaxResponseBody || len(escaped) <= protocol.MaxResponseBody {
		t.Fatalf("invalid test sizes: raw=%d escaped=%d", len(raw), len(escaped))
	}
	bodies = append(bodies, []byte(raw))
	for _, body := range bodies {
		response := &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(bytes.NewReader(body))}
		envelope, _, err := readLimitedResponse(response)
		if err != nil {
			t.Fatalf("readLimitedResponse: %v", err)
		}
		if envelope.Status != http.StatusBadGateway {
			t.Fatalf("status = %d, want %d", envelope.Status, http.StatusBadGateway)
		}
	}
}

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

func TestOpencodeProxyMergesSessionStatusRuntimeFallback(t *testing.T) {
	workspace := t.TempDir()
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	manager.MarkRequest(workspace, http.MethodPost, "/session/ses_missing/prompt_async")
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/session/status" {
			t.Fatalf("unexpected path %q", r.URL.Path)
		}
		if r.URL.Query().Get("cmSessionIds") != "" {
			t.Fatalf("expected private status query to be stripped, got %q", r.URL.RawQuery)
		}
		if r.URL.Query().Get("directory") != workspace {
			t.Fatalf("expected request directory %q, got query %q", workspace, r.URL.RawQuery)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ses_existing":{"type":"idle"}}`))
	}))
	defer opencode.Close()

	proxy := OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session/status", ProjectPath: workspace, Query: "cmSessionIds=ses_existing,ses_missing"})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if !response.OK || response.Status != http.StatusOK {
		t.Fatalf("unexpected response %#v", response)
	}
	var statuses map[string]struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(response.Body, &statuses); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if statuses["ses_existing"].Type != "idle" {
		t.Fatalf("expected upstream status to be preserved, got %#v", statuses)
	}
	if statuses["ses_missing"].Type != "busy" {
		t.Fatalf("expected runtime fallback status, got %#v", statuses)
	}
}

func TestOpencodeProxyAddsDirectoryQueryFromProjectPath(t *testing.T) {
	workspace := t.TempDir()
	project := filepath.Join(workspace, "project")
	if err := os.Mkdir(project, 0o755); err != nil {
		t.Fatalf("mkdir project: %v", err)
	}
	var upstreamQuery string
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/session/ses_123/prompt_async" {
			t.Fatalf("unexpected path %q", r.URL.Path)
		}
		upstreamQuery = r.URL.RawQuery
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer opencode.Close()

	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	proxy := OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodPost, Path: "/session/ses_123/prompt_async", ProjectPath: project, Body: []byte(`{"parts":[]}`)})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if !response.OK || response.Status != http.StatusOK {
		t.Fatalf("unexpected response %#v", response)
	}
	query, err := url.ParseQuery(upstreamQuery)
	if err != nil {
		t.Fatalf("parse upstream query %q: %v", upstreamQuery, err)
	}
	if query.Get("directory") != project {
		t.Fatalf("expected project directory %q in upstream query %q", project, upstreamQuery)
	}
}

func TestOpencodeProxyAddsDirectoryQueryToAgentRequest(t *testing.T) {
	workspace := t.TempDir()
	project := filepath.Join(workspace, "project")
	if err := os.Mkdir(project, 0o755); err != nil {
		t.Fatalf("mkdir project: %v", err)
	}
	var upstreamQuery string
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/agent" {
			t.Fatalf("unexpected path %q", r.URL.Path)
		}
		upstreamQuery = r.URL.RawQuery
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[]`))
	}))
	defer opencode.Close()

	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	proxy := OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/agent", ProjectPath: project})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if !response.OK || response.Status != http.StatusOK {
		t.Fatalf("unexpected response %#v", response)
	}
	query, err := url.ParseQuery(upstreamQuery)
	if err != nil {
		t.Fatalf("parse upstream query %q: %v", upstreamQuery, err)
	}
	if query.Get("directory") != project {
		t.Fatalf("expected project directory %q in upstream agent query %q", project, upstreamQuery)
	}
}

func TestOpencodeProxyRejectsMismatchedDirectoryQuery(t *testing.T) {
	workspace := t.TempDir()
	project := filepath.Join(workspace, "project")
	other := filepath.Join(workspace, "other")
	if err := os.Mkdir(project, 0o755); err != nil {
		t.Fatalf("mkdir project: %v", err)
	}
	if err := os.Mkdir(other, 0o755); err != nil {
		t.Fatalf("mkdir other: %v", err)
	}
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	proxy := OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return "http://127.0.0.1:4096", nil }}

	response, err := proxy.Handle(context.Background(), protocol.Envelope{
		Method:      http.MethodGet,
		Path:        "/session",
		ProjectPath: project,
		Query:       url.Values{"directory": []string{other}}.Encode(),
	})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if response.Status != http.StatusBadRequest {
		t.Fatalf("expected bad request for mismatched directory, got %#v", response)
	}
}

func TestOpencodeProxySavesAttachmentAndReturnsFilePart(t *testing.T) {
	body, err := json.Marshal(protocol.AttachmentUploadRequest{
		ProjectPath: t.TempDir(),
		SessionID:   "ses_123",
		Files: []protocol.AttachmentUpload{{
			Name:       "screen shot.png",
			MIME:       "image/png",
			DataBase64: base64.StdEncoding.EncodeToString([]byte("png-data")),
		}},
	})
	if err != nil {
		t.Fatalf("marshal upload: %v", err)
	}
	proxy := OpencodeProxy{AttachmentDir: t.TempDir()}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodPost, Path: "/cm/attachments", Body: body})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if !response.OK || response.Status != http.StatusOK {
		t.Fatalf("unexpected response %#v", response)
	}
	var upload protocol.AttachmentUploadResponse
	if err := json.Unmarshal(response.Body, &upload); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if len(upload.Attachments) != 1 || upload.Attachments[0].Type != "file" || upload.Attachments[0].MIME != "image/png" {
		t.Fatalf("unexpected attachments %#v", upload.Attachments)
	}
	if !strings.HasPrefix(upload.Attachments[0].URL, "file://") {
		t.Fatalf("expected file url, got %q", upload.Attachments[0].URL)
	}
	path := strings.TrimPrefix(upload.Attachments[0].URL, "file://")
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("expected saved attachment: %v", err)
	}
}

func TestOpencodeProxyReadsSavedAttachment(t *testing.T) {
	root := t.TempDir()
	sessionDir := filepath.Join(root, "ses_123")
	if err := os.MkdirAll(sessionDir, 0o700); err != nil {
		t.Fatalf("mkdir session dir: %v", err)
	}
	path := filepath.Join(sessionDir, "image.png")
	if err := os.WriteFile(path, []byte("png-data"), 0o600); err != nil {
		t.Fatalf("write image: %v", err)
	}
	body, err := json.Marshal(protocol.AttachmentReadRequest{SessionID: "ses_123", URL: "file://" + path})
	if err != nil {
		t.Fatalf("marshal read: %v", err)
	}
	proxy := OpencodeProxy{AttachmentDir: root}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodPost, Path: "/cm/attachments/read", Body: body})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if !response.OK || response.Status != http.StatusOK {
		t.Fatalf("unexpected response %#v", response)
	}
	var readResponse protocol.AttachmentReadResponse
	if err := json.Unmarshal(response.Body, &readResponse); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if readResponse.MIME != "image/png" || readResponse.DataBase64 != base64.StdEncoding.EncodeToString([]byte("png-data")) {
		t.Fatalf("unexpected read response %#v", readResponse)
	}
}

func TestOpencodeProxyRejectsAttachmentReadOutsideSession(t *testing.T) {
	root := t.TempDir()
	body, err := json.Marshal(protocol.AttachmentReadRequest{SessionID: "ses_123", URL: "file:///etc/passwd"})
	if err != nil {
		t.Fatalf("marshal read: %v", err)
	}
	proxy := OpencodeProxy{AttachmentDir: root}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodPost, Path: "/cm/attachments/read", Body: body})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if response.OK || response.Status != http.StatusForbidden {
		t.Fatalf("expected forbidden response, got %#v", response)
	}
}

func TestCleanupAttachmentsRemovesExpiredFilesAndEmptyDirs(t *testing.T) {
	root := t.TempDir()
	sessionDir := filepath.Join(root, "ses_old")
	if err := os.MkdirAll(sessionDir, 0o700); err != nil {
		t.Fatalf("mkdir session dir: %v", err)
	}
	path := filepath.Join(sessionDir, "old.png")
	if err := os.WriteFile(path, []byte("old"), 0o600); err != nil {
		t.Fatalf("write old image: %v", err)
	}
	oldTime := time.Now().Add(-48 * time.Hour)
	if err := os.Chtimes(path, oldTime, oldTime); err != nil {
		t.Fatalf("chtime old image: %v", err)
	}

	cleanupAttachments(root, 24*time.Hour, 0)

	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("expected old file removed, got %v", err)
	}
	if _, err := os.Stat(sessionDir); !os.IsNotExist(err) {
		t.Fatalf("expected empty session dir removed, got %v", err)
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
	if upstreamQuery != "foo=bar&limit=5" {
		t.Fatalf("expected cmTail to be translated to upstream limit, got %q", upstreamQuery)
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

func TestOpencodeProxyPreservesMessageCursorHeaders(t *testing.T) {
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("X-Next-Cursor", "cur_next")
		w.Header().Set("Link", `<http://127.0.0.1/session/ses_123/message?limit=2&before=cur_next>; rel="next"`)
		_, _ = w.Write([]byte(`[{"info":{"id":"msg_1"},"parts":[]}]`))
	}))
	defer opencode.Close()

	proxy := OpencodeProxy{ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: "GET", Path: "/session/ses_123/message", Query: "cmTail=2"})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if response.Headers["X-Next-Cursor"] != "cur_next" {
		t.Fatalf("expected cursor header, got %#v", response.Headers)
	}
	if response.Headers["Link"] == "" {
		t.Fatalf("expected link header, got %#v", response.Headers)
	}
}

func TestOpencodeProxyAfterAnchorProbeAndFallback(t *testing.T) {
	var queries []string
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		queries = append(queries, r.URL.RawQuery)
		messages := make([]map[string]any, 0, 40)
		ids := []string{"opaque-z", "opaque-a", "opaque-q"}
		for len(ids) < 40 {
			ids = append(ids, "opaque-"+strconv.Itoa(len(ids)))
		}
		start := 0
		if r.URL.Query().Get("limit") == "30" {
			start = 10
		}
		for _, id := range ids[start:] {
			messages = append(messages, map[string]any{"info": map[string]any{"id": id}, "parts": []any{}})
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(messages)
	}))
	defer opencode.Close()

	proxy := OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session/s/message", Query: "cmAfter=opaque-z&cmTail=30&foo=bar", ProjectPath: "/repo"})
	if err != nil || !response.OK {
		t.Fatalf("after request: response=%#v err=%v", response, err)
	}
	if response.Headers["X-Code-Mirror-Anchor-Found"] != "true" {
		t.Fatalf("headers=%#v", response.Headers)
	}
	var messages []struct {
		Info struct {
			ID string `json:"id"`
		} `json:"info"`
	}
	if err := json.Unmarshal(response.Body, &messages); err != nil {
		t.Fatal(err)
	}
	if len(messages) != 39 || messages[0].Info.ID != "opaque-a" {
		t.Fatalf("unexpected suffix %#v queries=%#v", messages, queries)
	}
	if len(queries) != 2 || queries[0] != "directory=%2Frepo&foo=bar&limit=30" || queries[1] != "directory=%2Frepo&foo=bar" {
		t.Fatalf("queries=%#v", queries)
	}
}

func TestOpencodeProxyAfterAnchorProbeHitExcludesAnchor(t *testing.T) {
	var calls int
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if got := r.URL.RawQuery; got != "foo=bar&limit=30" {
			t.Fatalf("query = %q, want foo=bar&limit=30", got)
		}
		_, _ = w.Write([]byte(`[{"info":{"id":"before"},"parts":[]},{"info":{"id":"anchor"},"parts":[]},{"info":{"id":"after-1"},"parts":[]},{"info":{"id":"after-2"},"parts":[]}]`))
	}))
	defer opencode.Close()

	proxy := OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session/s/message", Query: "cmAfter=anchor&cmTail=30&foo=bar"})
	if err != nil || !response.OK {
		t.Fatalf("response=%#v err=%v", response, err)
	}
	if calls != 1 || response.Headers["X-Code-Mirror-Anchor-Found"] != "true" {
		t.Fatalf("calls=%d headers=%#v", calls, response.Headers)
	}
	if strings.Contains(string(response.Body), "anchor") || string(response.Body) != `[{"info":{"id":"after-1"},"parts":[]},{"info":{"id":"after-2"},"parts":[]}]` {
		t.Fatalf("unexpected body %s", response.Body)
	}
}

func TestOpencodeProxyAfterAnchorLatestReturnsEmpty(t *testing.T) {
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`[{"info":{"id":"latest"},"parts":[]}]`))
	}))
	defer opencode.Close()
	proxy := OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session/s/message", Query: "cmAfter=latest&cmTail=30"})
	if err != nil || !response.OK || string(response.Body) != "[]" || response.Headers["X-Code-Mirror-Anchor-Found"] != "true" {
		t.Fatalf("response=%#v err=%v", response, err)
	}
}

func TestOpencodeProxyAfterAnchorMissingFallsBackToAuthoritativeTail(t *testing.T) {
	var queries []string
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		queries = append(queries, r.URL.RawQuery)
		messages := make([]map[string]any, 0, 35)
		for i := 0; i < 35; i++ {
			messages = append(messages, map[string]any{"info": map[string]any{"id": "id-" + strconv.Itoa(i)}, "parts": []any{}})
		}
		_ = json.NewEncoder(w).Encode(messages)
	}))
	defer opencode.Close()
	proxy := OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session/s/message", Query: "cmAfter=missing&cmTail=30&foo=bar"})
	if err != nil || !response.OK || response.Headers["X-Code-Mirror-Anchor-Found"] != "false" {
		t.Fatalf("response=%#v err=%v", response, err)
	}
	var messages []struct {
		Info struct {
			ID string `json:"id"`
		} `json:"info"`
	}
	if err := json.Unmarshal(response.Body, &messages); err != nil {
		t.Fatal(err)
	}
	if len(messages) != 30 || messages[0].Info.ID != "id-5" || messages[29].Info.ID != "id-34" || len(queries) != 2 || queries[1] != "foo=bar" {
		t.Fatalf("queries=%#v messages=%#v", queries, messages)
	}
}

func TestOpencodeProxyAfterAnchorOutsideProbeUsesFullScanInSourceOrder(t *testing.T) {
	var queries []string
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		queries = append(queries, r.URL.RawQuery)
		start := 0
		if r.URL.Query().Get("limit") == "30" {
			start = 2
		}
		messages := make([]map[string]any, 0, 5-start)
		for _, id := range []string{"old", "anchor", "opaque-z", "opaque-a", "opaque-q"}[start:] {
			messages = append(messages, map[string]any{"info": map[string]any{"id": id}, "parts": []any{}})
		}
		_ = json.NewEncoder(w).Encode(messages)
	}))
	defer opencode.Close()
	proxy := OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session/s/message", ProjectPath: "/repo", Query: "cmAfter=anchor&cmTail=30&foo=bar"})
	if err != nil || !response.OK || response.Headers["X-Code-Mirror-Anchor-Found"] != "true" {
		t.Fatalf("response=%#v err=%v", response, err)
	}
	if len(queries) != 2 || queries[0] != "directory=%2Frepo&foo=bar&limit=30" || queries[1] != "directory=%2Frepo&foo=bar" {
		t.Fatalf("queries=%#v", queries)
	}
	var messages []struct {
		Info struct {
			ID string `json:"id"`
		} `json:"info"`
	}
	if err := json.Unmarshal(response.Body, &messages); err != nil {
		t.Fatal(err)
	}
	want := []string{"opaque-z", "opaque-a", "opaque-q"}
	if len(messages) != len(want) {
		t.Fatalf("messages=%#v", messages)
	}
	for i, message := range messages {
		if message.Info.ID != want[i] {
			t.Fatalf("message %d = %q, want %q", i, message.Info.ID, want[i])
		}
	}
}

func TestOpencodeProxyAfterAnchorMissingOnEmptyUpstream(t *testing.T) {
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(`[]`)) }))
	defer opencode.Close()
	proxy := OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session/s/message", Query: "cmAfter=missing&cmTail=30"})
	if err != nil || !response.OK || string(response.Body) != "[]" || response.Headers["X-Code-Mirror-Anchor-Found"] != "false" {
		t.Fatalf("response=%#v err=%v", response, err)
	}
}

func TestOpencodeProxyAfterAnchorRejectsPrivateQueryErrorsAndAmbiguity(t *testing.T) {
	calls := 0
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { calls++ }))
	defer opencode.Close()
	proxy := OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return opencode.URL, nil }}
	for _, query := range []string{"cmAfter=anchor&cmTail=30&cmLimit=1", "cmAfter=anchor&cmTail=30&cmBefore=old", "cmAfter=anchor&cmTail=30&before=old", "cmAfter=%zz&cmTail=30"} {
		response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session/s/message", Query: query})
		if err != nil || response.Status != http.StatusBadRequest {
			t.Fatalf("query %q response=%#v err=%v", query, response, err)
		}
	}
	if calls != 0 {
		t.Fatalf("malformed or ambiguous requests reached upstream %d times", calls)
	}
}

func TestOpencodeProxyAfterAnchorCallsBypassMessagePageCache(t *testing.T) {
	calls := 0
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		_, _ = w.Write([]byte(`[{"info":{"id":"anchor"},"parts":[]},{"info":{"id":"later"},"parts":[]}]`))
	}))
	defer opencode.Close()
	proxy := OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return opencode.URL, nil }}
	request := protocol.Envelope{Method: http.MethodGet, Path: "/session/s/message", Query: "cmAfter=anchor&cmTail=30"}
	for range 2 {
		response, err := proxy.Handle(context.Background(), request)
		if err != nil || !response.OK {
			t.Fatalf("response=%#v err=%v", response, err)
		}
	}
	if calls != 2 {
		t.Fatalf("identical cmAfter calls reached upstream %d times, want 2", calls)
	}
}

func TestOpencodeProxyAfterAnchorFallbackFailureDoesNotEmitFalse(t *testing.T) {
	for _, status := range []int{http.StatusBadGateway, http.StatusOK} {
		t.Run(strconv.Itoa(status), func(t *testing.T) {
			calls := 0
			opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls++
				if calls == 1 {
					_, _ = w.Write([]byte(`[{"info":{"id":"other"},"parts":[]}]`))
					return
				}
				w.Header().Set("X-Code-Mirror-Anchor-Found", "false")
				w.WriteHeader(status)
				if status == http.StatusOK {
					_, _ = w.Write([]byte(`not-json`))
				}
			}))
			defer opencode.Close()
			proxy := OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return opencode.URL, nil }}
			response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session/s/message", Query: "cmAfter=anchor&cmTail=30"})
			if err == nil && response.Headers["X-Code-Mirror-Anchor-Found"] == "false" {
				t.Fatalf("failure emitted false header: %#v", response)
			}
		})
	}
}

func TestExtractPagingTranslatesMessageTailToUpstreamLimit(t *testing.T) {
	tests := []struct {
		name      string
		query     string
		wantQuery string
		want      messagePaging
	}{
		{
			name:      "tail",
			query:     "cmTail=30&foo=bar",
			wantQuery: "foo=bar&limit=30",
			want:      messagePaging{kind: "message", tail: 30, fallbackQuery: "foo=bar"},
		},
		{
			name:      "tail overrides upstream limit",
			query:     "cmTail=30&limit=10",
			wantQuery: "limit=30",
			want:      messagePaging{kind: "message", tail: 30, fallbackQuery: "limit=10"},
		},
		{
			name:      "tail clamps high values",
			query:     "cmTail=999",
			wantQuery: "limit=500",
			want:      messagePaging{kind: "message", tail: 500},
		},
		{
			name:      "negative tail is stripped",
			query:     "cmTail=-1&foo=bar",
			wantQuery: "foo=bar",
			want:      messagePaging{kind: "message", fallbackQuery: "foo=bar"},
		},
		{
			name:      "before window stays private",
			query:     "cmLimit=30&cmBefore=msg_7&foo=bar",
			wantQuery: "foo=bar",
			want:      messagePaging{kind: "message", limit: 30, before: "msg_7", fallbackQuery: "foo=bar"},
		},
		{
			name:      "before window uses bounded upstream limit",
			query:     "cmLimit=30&cmBefore=msg_7&cmWindow=90&foo=bar",
			wantQuery: "foo=bar&limit=90",
			want:      messagePaging{kind: "message", limit: 30, before: "msg_7", upstreamLimit: 90, fallbackQuery: "foo=bar"},
		},
		{
			name:      "cursor maps to upstream before",
			query:     "cmLimit=30&cmCursor=cur_123&foo=bar",
			wantQuery: "before=cur_123&foo=bar&limit=30",
			want:      messagePaging{kind: "message", limit: 30, cursor: "cur_123", upstreamLimit: 30, fallbackQuery: "foo=bar"},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			gotQuery, got, _ := extractPrivateQuery(http.MethodGet, "/session/ses_123/message", test.query)
			if gotQuery != test.wantQuery {
				t.Fatalf("query = %q, want %q", gotQuery, test.wantQuery)
			}
			if got != test.want {
				t.Fatalf("paging = %#v, want %#v", got, test.want)
			}
		})
	}
}

func TestOpencodeProxyKeepsInlineImportantMessageFields(t *testing.T) {
	largePatch := strings.Repeat("Index: binary\n", 6000)
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		message, _ := json.Marshal(map[string]any{
			"info": map[string]any{"id": "msg_1", "role": "assistant"},
			"parts": []map[string]any{{
				"id":   "part_1",
				"type": "tool",
				"tool": "apply_patch",
				"state": map[string]any{
					"status": "completed",
					"metadata": map[string]any{
						"files": []map[string]any{{"filePath": "/repo/app.bin", "patch": largePatch}},
					},
				},
			}},
		})
		_, _ = w.Write([]byte("["))
		_, _ = w.Write(message)
		_, _ = w.Write([]byte("]"))
	}))
	defer opencode.Close()

	proxy := OpencodeProxy{ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: "GET", Path: "/session/ses_123/message", Query: "cmTail=30"})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if !response.OK || response.Status != http.StatusOK || !json.Valid(response.Body) {
		t.Fatalf("unexpected response %#v", response)
	}

	var messages []map[string]any
	if err := json.Unmarshal(response.Body, &messages); err != nil {
		t.Fatalf("decode response body: %v", err)
	}
	patch := messages[0]["parts"].([]any)[0].(map[string]any)["state"].(map[string]any)["metadata"].(map[string]any)["files"].([]any)[0].(map[string]any)["patch"]
	if patch != largePatch {
		t.Fatalf("expected inline patch string to match")
	}
}

func TestTruncateImportantMessageFieldsTruncatesHugeFields(t *testing.T) {
	hugePatch := strings.Repeat("Index: binary\n", 30000)
	body, err := json.Marshal(map[string]any{
		"info": map[string]any{"id": "msg_1", "role": "assistant"},
		"parts": []map[string]any{{
			"id":   "part_1",
			"type": "tool",
			"tool": "apply_patch",
			"state": map[string]any{
				"metadata": map[string]any{"patch": hugePatch},
			},
		}},
	})
	if err != nil {
		t.Fatalf("marshal message: %v", err)
	}

	truncated, stats, err := truncateImportantFieldsInRawJSON(body)
	if err != nil {
		t.Fatalf("truncate message: %v", err)
	}
	if stats.TruncatedFields != 1 || stats.TruncatedInputBytes != len([]byte(hugePatch)) {
		t.Fatalf("unexpected truncation stats %#v", stats)
	}

	var message map[string]any
	if err := json.Unmarshal(truncated, &message); err != nil {
		t.Fatalf("decode truncated message: %v", err)
	}
	patch := message["parts"].([]any)[0].(map[string]any)["state"].(map[string]any)["metadata"].(map[string]any)["patch"]
	patchText, ok := patch.(string)
	if !ok {
		t.Fatalf("expected truncated patch string, got %#v", patch)
	}
	if !strings.Contains(patchText, "Code Mirror truncated patch field") {
		t.Fatalf("expected truncation notice, got %q", patchText)
	}
	if len([]byte(patchText)) >= len([]byte(hugePatch)) {
		t.Fatalf("expected patch to shrink from %d bytes, got %d", len([]byte(hugePatch)), len([]byte(patchText)))
	}
}

func TestTruncateImportantFieldsDoesNotBase64Encode(t *testing.T) {
	hugeOutput := strings.Repeat("output line\n", 30000)
	body, err := json.Marshal(map[string]any{"type": "message.part.updated", "properties": map[string]any{"part": map[string]any{"state": map[string]any{"output": hugeOutput}}}})
	if err != nil {
		t.Fatalf("marshal event: %v", err)
	}

	nextBody, stats, err := truncateImportantFieldsInRawJSON(body)
	if err != nil {
		t.Fatalf("truncate event: %v", err)
	}
	if stats.TruncatedFields != 1 {
		t.Fatalf("expected one truncated field, got %#v", stats)
	}
	if strings.Contains(string(nextBody), "gzip+base64") || strings.Contains(string(nextBody), "__cmCompressed") {
		t.Fatalf("expected no base64 compression wrapper in event body: %s", string(nextBody))
	}
	if !strings.Contains(string(nextBody), "Code Mirror truncated output field") {
		t.Fatalf("expected truncation notice in event body: %s", string(nextBody))
	}
}

func TestOpencodeProxySkipsSmallImportantMessageFields(t *testing.T) {
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		message, _ := json.Marshal(map[string]any{
			"info": map[string]any{"id": "msg_1", "role": "assistant"},
			"parts": []map[string]any{{
				"id":   "part_1",
				"type": "tool",
				"tool": "apply_patch",
				"state": map[string]any{
					"status": "completed",
					"output": "",
					"metadata": map[string]any{
						"files": []map[string]any{{"filePath": "/repo/app.txt", "patch": "small patch"}},
					},
				},
			}},
		})
		_, _ = w.Write([]byte("["))
		_, _ = w.Write(message)
		_, _ = w.Write([]byte("]"))
	}))
	defer opencode.Close()

	proxy := OpencodeProxy{ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: "GET", Path: "/session/ses_123/message", Query: "cmTail=30"})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	var messages []map[string]any
	if err := json.Unmarshal(response.Body, &messages); err != nil {
		t.Fatalf("decode response body: %v", err)
	}
	state := messages[0]["parts"].([]any)[0].(map[string]any)["state"].(map[string]any)
	if state["output"] != "" {
		t.Fatalf("expected empty output to stay uncompressed, got %#v", state["output"])
	}
	patch := state["metadata"].(map[string]any)["files"].([]any)[0].(map[string]any)["patch"]
	if patch != "small patch" {
		t.Fatalf("expected small patch to stay uncompressed, got %#v", patch)
	}
}

func TestOpencodeProxyReturnsMessagesBeforeAnchor(t *testing.T) {
	var upstreamQuery string
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamQuery = r.URL.RawQuery
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte("["))
		for i := 0; i < 10; i++ {
			if i > 0 {
				_, _ = w.Write([]byte(","))
			}
			message, _ := json.Marshal(map[string]any{
				"info":  map[string]any{"id": "msg_" + strconv.Itoa(i)},
				"parts": []map[string]any{{"type": "text", "text": "message"}},
			})
			_, _ = w.Write(message)
		}
		_, _ = w.Write([]byte("]"))
	}))
	defer opencode.Close()

	proxy := OpencodeProxy{ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: "GET", Path: "/session/ses_123/message", Query: "cmLimit=3&cmBefore=msg_7&foo=bar"})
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
	if len(messages) != 3 {
		t.Fatalf("expected 3 messages, got %d", len(messages))
	}
	if messages[0].Info.ID != "msg_4" || messages[2].Info.ID != "msg_6" {
		t.Fatalf("unexpected window messages %#v", messages)
	}
}

func TestOpencodeProxyUsesBoundedUpstreamLimitForMessagesBeforeAnchor(t *testing.T) {
	var upstreamQuery string
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamQuery = r.URL.RawQuery
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte("["))
		for i := 4; i < 10; i++ {
			if i > 4 {
				_, _ = w.Write([]byte(","))
			}
			message, _ := json.Marshal(map[string]any{
				"info":  map[string]any{"id": "msg_" + strconv.Itoa(i)},
				"parts": []map[string]any{{"type": "text", "text": "message"}},
			})
			_, _ = w.Write(message)
		}
		_, _ = w.Write([]byte("]"))
	}))
	defer opencode.Close()

	proxy := OpencodeProxy{ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: "GET", Path: "/session/ses_123/message", Query: "cmLimit=3&cmBefore=msg_7&cmWindow=6&foo=bar"})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if !response.OK || response.Status != http.StatusOK || !json.Valid(response.Body) {
		t.Fatalf("unexpected response %#v", response)
	}
	if upstreamQuery != "foo=bar&limit=6" {
		t.Fatalf("expected bounded upstream limit, got %q", upstreamQuery)
	}

	var messages []struct {
		Info struct {
			ID string `json:"id"`
		} `json:"info"`
	}
	if err := json.Unmarshal(response.Body, &messages); err != nil {
		t.Fatalf("decode response body: %v", err)
	}
	if len(messages) != 3 || messages[0].Info.ID != "msg_4" || messages[2].Info.ID != "msg_6" {
		t.Fatalf("unexpected bounded window messages %#v", messages)
	}
}

func TestOpencodeProxyFallsBackWhenBoundedMessagesMissAnchor(t *testing.T) {
	var upstreamQueries []string
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamQueries = append(upstreamQueries, r.URL.RawQuery)
		w.Header().Set("Content-Type", "application/json")
		start := 0
		if r.URL.Query().Get("limit") == "3" {
			start = 7
		}
		_, _ = w.Write([]byte("["))
		for i := start; i < 10; i++ {
			if i > start {
				_, _ = w.Write([]byte(","))
			}
			message, _ := json.Marshal(map[string]any{
				"info":  map[string]any{"id": "msg_" + strconv.Itoa(i)},
				"parts": []map[string]any{{"type": "text", "text": "message"}},
			})
			_, _ = w.Write(message)
		}
		_, _ = w.Write([]byte("]"))
	}))
	defer opencode.Close()

	proxy := OpencodeProxy{ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: "GET", Path: "/session/ses_123/message", Query: "cmLimit=3&cmBefore=msg_4&cmWindow=3&foo=bar"})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if !response.OK || response.Status != http.StatusOK || !json.Valid(response.Body) {
		t.Fatalf("unexpected response %#v", response)
	}
	if len(upstreamQueries) != 2 || upstreamQueries[0] != "foo=bar&limit=3" || upstreamQueries[1] != "foo=bar" {
		t.Fatalf("expected bounded request then fallback, got %#v", upstreamQueries)
	}

	var messages []struct {
		Info struct {
			ID string `json:"id"`
		} `json:"info"`
	}
	if err := json.Unmarshal(response.Body, &messages); err != nil {
		t.Fatalf("decode response body: %v", err)
	}
	if len(messages) != 3 || messages[0].Info.ID != "msg_1" || messages[2].Info.ID != "msg_3" {
		t.Fatalf("unexpected fallback window messages %#v", messages)
	}
}

func TestOpencodeProxyPagesSessionsByActivityTime(t *testing.T) {
	var upstreamQuery string
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamQuery = r.URL.RawQuery
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[
			{"id":"ses_old","title":"Old","time":{"updated":1781654400000}},
			{"id":"ses_new","title":"New","updatedAt":"2026-06-19T00:00:00Z"},
			{"id":"ses_mid","title":"Mid","time":{"updated":1781740800000}}
		]`))
	}))
	defer opencode.Close()

	proxy := OpencodeProxy{ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: "GET", Path: "/session", Query: "directory=/repo&cmLimit=2"})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if upstreamQuery != "directory=%2Frepo" {
		t.Fatalf("expected private query stripped, got %q", upstreamQuery)
	}
	var sessions []struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(response.Body, &sessions); err != nil {
		t.Fatalf("decode response body: %v", err)
	}
	if len(sessions) != 2 || sessions[0].ID != "ses_new" || sessions[1].ID != "ses_mid" {
		t.Fatalf("unexpected session page %#v", sessions)
	}

	response, err = proxy.Handle(context.Background(), protocol.Envelope{Method: "GET", Path: "/session", Query: "directory=/repo&cmLimit=2&cmBefore=ses_mid"})
	if err != nil {
		t.Fatalf("proxy handle before: %v", err)
	}
	sessions = nil
	if err := json.Unmarshal(response.Body, &sessions); err != nil {
		t.Fatalf("decode before response body: %v", err)
	}
	if len(sessions) != 1 || sessions[0].ID != "ses_old" {
		t.Fatalf("unexpected next session page %#v", sessions)
	}
}

func TestOpencodeProxyFiltersSubAgentSessionsBeforePaging(t *testing.T) {
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[
			{"id":"ses_sub_latest","title":"Sub Latest","parent_id":"ses_main_new","updatedAt":"2026-06-20T00:00:00Z"},
			{"id":"ses_main_old","title":"Old","updatedAt":"2026-06-17T00:00:00Z"},
			{"id":"ses_main_new","title":"New","updatedAt":"2026-06-19T00:00:00Z"},
			{"id":"ses_sub_mid","title":"Sub Mid","parentID":"ses_main_mid","updatedAt":"2026-06-18T12:00:00Z"},
			{"id":"ses_main_mid","title":"Mid","updatedAt":"2026-06-18T00:00:00Z"},
			{"id":"ses_sub_old","title":"Sub Old","parentId":"ses_main_old","updatedAt":"2026-06-16T00:00:00Z"}
		]`))
	}))
	defer opencode.Close()

	proxy := OpencodeProxy{ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: "GET", Path: "/session", Query: "directory=/repo&cmLimit=2"})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	var sessions []struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(response.Body, &sessions); err != nil {
		t.Fatalf("decode response body: %v", err)
	}
	if len(sessions) != 2 || sessions[0].ID != "ses_main_new" || sessions[1].ID != "ses_main_mid" {
		t.Fatalf("unexpected filtered session page %#v", sessions)
	}

	response, err = proxy.Handle(context.Background(), protocol.Envelope{Method: "GET", Path: "/session", Query: "directory=/repo&cmLimit=2&cmBefore=ses_main_mid"})
	if err != nil {
		t.Fatalf("proxy handle before: %v", err)
	}
	sessions = nil
	if err := json.Unmarshal(response.Body, &sessions); err != nil {
		t.Fatalf("decode before response body: %v", err)
	}
	if len(sessions) != 1 || sessions[0].ID != "ses_main_old" {
		t.Fatalf("unexpected next filtered session page %#v", sessions)
	}
}

func TestOpencodeProxySortsProjectsByMainSessionActivity(t *testing.T) {
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/project":
			_, _ = w.Write([]byte(`[
				{"id":"proj_old","worktree":"/repo/old","time":{"created":2}},
				{"id":"proj_new","worktree":"/repo/new","time":{"created":1}},
				{"id":"proj_empty","worktree":"/repo/empty","time":{"created":3}}
			]`))
		case "/session":
			switch r.URL.Query().Get("directory") {
			case "/repo/old":
				_, _ = w.Write([]byte(`[{"id":"ses_old","updatedAt":"2026-06-01T00:00:00Z"}]`))
			case "/repo/new":
				_, _ = w.Write([]byte(`[
					{"id":"ses_sub","parent_id":"ses_new","updatedAt":"2026-06-23T00:00:00Z"},
					{"id":"ses_new","updatedAt":"2026-06-20T00:00:00Z"}
				]`))
			case "/repo/empty":
				_, _ = w.Write([]byte(`[]`))
			default:
				t.Fatalf("unexpected directory %q", r.URL.Query().Get("directory"))
			}
		case "/session/status":
			_, _ = w.Write([]byte(`{}`))
		default:
			t.Fatalf("unexpected path %q", r.URL.Path)
		}
	}))
	defer opencode.Close()

	proxy := OpencodeProxy{ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: "GET", Path: "/project"})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	var projects []struct {
		ID             string `json:"id"`
		LastActivityAt string `json:"lastActivityAt"`
	}
	if err := json.Unmarshal(response.Body, &projects); err != nil {
		t.Fatalf("decode response body: %v", err)
	}
	if len(projects) != 3 {
		t.Fatalf("expected 3 projects, got %#v", projects)
	}
	if projects[0].ID != "proj_new" || projects[1].ID != "proj_old" || projects[2].ID != "proj_empty" {
		t.Fatalf("unexpected project order %#v", projects)
	}
	if projects[0].LastActivityAt != "2026-06-20T00:00:00Z" {
		t.Fatalf("expected main session activity, got %#v", projects[0])
	}
}

func TestOpencodeProxyNoSessionFallbackIgnoresUpdatedTime(t *testing.T) {
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/project":
			_, _ = w.Write([]byte(`[{"id":"proj_nosession","worktree":"/repo/nosession","time":{"created":1000,"updated":9999999999999}}]`))
		case "/session":
			if r.URL.Query().Get("directory") != "/repo/nosession" {
				t.Fatalf("unexpected directory %q", r.URL.Query().Get("directory"))
			}
			_, _ = w.Write([]byte(`[]`))
		case "/session/status":
			_, _ = w.Write([]byte(`{}`))
		default:
			t.Fatalf("unexpected path %q", r.URL.Path)
		}
	}))
	defer opencode.Close()

	proxy := OpencodeProxy{ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: "GET", Path: "/project"})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	var projects []struct {
		ID               string `json:"id"`
		LastActivityAt   string `json:"lastActivityAt"`
		LastActivityTime int64  `json:"lastActivityTime"`
	}
	if err := json.Unmarshal(response.Body, &projects); err != nil {
		t.Fatalf("decode response body: %v", err)
	}
	if len(projects) != 1 {
		t.Fatalf("expected 1 project, got %#v", projects)
	}
	if projects[0].LastActivityTime != 1000*1000 {
		t.Fatalf("expected fallback activity time to be created=1000 (1000000 millis), got lastActivityTime=%d lastActivityAt=%s", projects[0].LastActivityTime, projects[0].LastActivityAt)
	}
	expectedTime := time.UnixMilli(1000 * 1000).UTC().Format(time.RFC3339Nano)
	if projects[0].LastActivityAt != expectedTime {
		t.Fatalf("expected lastActivityAt=%s, got %s", expectedTime, projects[0].LastActivityAt)
	}
}

func TestOpencodeProxySessionActivityOverridesProjectScanUpdatedTime(t *testing.T) {
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/project":
			_, _ = w.Write([]byte(`[{"id":"proj_session","worktree":"/repo/session","time":{"created":1000,"updated":9999999999999}}]`))
		case "/session":
			if r.URL.Query().Get("directory") != "/repo/session" {
				t.Fatalf("unexpected directory %q", r.URL.Query().Get("directory"))
			}
			_, _ = w.Write([]byte(`[{"id":"ses_main","time":{"updated":2000}}]`))
		case "/session/status":
			_, _ = w.Write([]byte(`{}`))
		default:
			t.Fatalf("unexpected path %q", r.URL.Path)
		}
	}))
	defer opencode.Close()

	proxy := OpencodeProxy{ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: "GET", Path: "/project"})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	var projects []struct {
		ID               string `json:"id"`
		LastActivityAt   string `json:"lastActivityAt"`
		LastActivityTime int64  `json:"lastActivityTime"`
	}
	if err := json.Unmarshal(response.Body, &projects); err != nil {
		t.Fatalf("decode response body: %v", err)
	}
	if len(projects) != 1 {
		t.Fatalf("expected 1 project, got %#v", projects)
	}
	if projects[0].LastActivityTime != 2000*1000 {
		t.Fatalf("expected session activity time=2000 (2000000 millis), got lastActivityTime=%d lastActivityAt=%s", projects[0].LastActivityTime, projects[0].LastActivityAt)
	}
	expectedTime := time.UnixMilli(2000 * 1000).UTC().Format(time.RFC3339Nano)
	if projects[0].LastActivityAt != expectedTime {
		t.Fatalf("expected lastActivityAt=%s, got %s", expectedTime, projects[0].LastActivityAt)
	}
}

func TestOpencodeProxyAddsProjectSessionStatuses(t *testing.T) {
	workspace := t.TempDir()
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	manager.MarkRequest("/repo/c", http.MethodPost, "/session/ses_fallbackbusy/prompt_async")
	statusCalls := 0
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/project":
			_, _ = w.Write([]byte(`[
				{"id":"proj_a","worktree":"/repo/a","time":{"created":1}},
				{"id":"proj_b","worktree":"/repo/b","time":{"created":2}},
				{"id":"proj_c","worktree":"/repo/c","time":{"created":3}}
			]`))
		case "/session":
			switch r.URL.Query().Get("directory") {
			case "/repo/a":
				_, _ = w.Write([]byte(`[
					{"id":"ses_busy","updatedAt":"2026-06-20T00:00:00Z"},
					{"id":"ses_attn","updatedAt":"2026-06-20T00:00:00Z"},
					{"id":"ses_idle","updatedAt":"2026-06-20T00:00:00Z"},
					{"id":"ses_sub","parent_id":"ses_busy","updatedAt":"2026-06-23T00:00:00Z"}
				]`))
			case "/repo/b":
				_, _ = w.Write([]byte(`[{"id":"ses_retry","updatedAt":"2026-06-19T00:00:00Z"},{"id":"ses_unknown","updatedAt":"2026-06-19T00:00:00Z"}]`))
			case "/repo/c":
				_, _ = w.Write([]byte(`[{"id":"ses_fallbackbusy","updatedAt":"2026-06-18T00:00:00Z"}]`))
			default:
				t.Fatalf("unexpected session directory %q", r.URL.Query().Get("directory"))
			}
		case "/session/status":
			statusCalls++
			if r.URL.Query().Get("directory") != "" {
				t.Fatalf("expected no directory query on bulk status, got %q", r.URL.RawQuery)
			}
			_, _ = w.Write([]byte(`{
				"ses_busy":{"type":"busy"},
				"ses_attn":{"type":"attention"},
				"ses_idle":{"type":"idle"},
				"ses_retry":{"type":"retry"},
				"ses_unknown":{"type":"unknown"}
			}`))
		default:
			t.Fatalf("unexpected path %q", r.URL.Path)
		}
	}))
	defer opencode.Close()

	proxy := OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: "GET", Path: "/project"})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if statusCalls != 1 {
		t.Fatalf("expected exactly one bulk /session/status call, got %d", statusCalls)
	}
	var projects []struct {
		ID              string            `json:"id"`
		SessionStatuses map[string]string `json:"sessionStatuses"`
		MainSessionIDs  []string          `json:"mainSessionIDs"`
	}
	if err := json.Unmarshal(response.Body, &projects); err != nil {
		t.Fatalf("decode response body: %v", err)
	}
	if len(projects) != 3 {
		t.Fatalf("expected 3 projects, got %#v", projects)
	}
	byID := map[string]map[string]string{}
	mainIDsByID := map[string][]string{}
	for _, project := range projects {
		byID[project.ID] = project.SessionStatuses
		mainIDsByID[project.ID] = project.MainSessionIDs
	}
	if len(byID["proj_a"]) != 2 || byID["proj_a"]["ses_busy"] != "busy" || byID["proj_a"]["ses_attn"] != "attention" {
		t.Fatalf("expected proj_a statuses {ses_busy:busy, ses_attn:attention}, got %#v", byID["proj_a"])
	}
	if _, ok := byID["proj_a"]["ses_idle"]; ok {
		t.Fatalf("idle session should be omitted from proj_a, got %#v", byID["proj_a"])
	}
	if _, ok := byID["proj_a"]["ses_sub"]; ok {
		t.Fatalf("sub-agent session should be omitted from proj_a, got %#v", byID["proj_a"])
	}
	if len(mainIDsByID["proj_a"]) != 3 || !containsString(mainIDsByID["proj_a"], "ses_busy") || !containsString(mainIDsByID["proj_a"], "ses_attn") || !containsString(mainIDsByID["proj_a"], "ses_idle") {
		t.Fatalf("expected proj_a mainSessionIDs [ses_busy ses_attn ses_idle], got %#v", mainIDsByID["proj_a"])
	}
	if containsString(mainIDsByID["proj_a"], "ses_sub") {
		t.Fatalf("sub-agent session should be excluded from proj_a mainSessionIDs, got %#v", mainIDsByID["proj_a"])
	}
	if len(byID["proj_b"]) != 1 || byID["proj_b"]["ses_retry"] != "retry" {
		t.Fatalf("expected proj_b statuses {ses_retry:retry}, got %#v", byID["proj_b"])
	}
	if len(mainIDsByID["proj_b"]) != 2 || !containsString(mainIDsByID["proj_b"], "ses_retry") || !containsString(mainIDsByID["proj_b"], "ses_unknown") {
		t.Fatalf("expected proj_b mainSessionIDs [ses_retry ses_unknown], got %#v", mainIDsByID["proj_b"])
	}
	if len(byID["proj_c"]) != 1 || byID["proj_c"]["ses_fallbackbusy"] != "busy" {
		t.Fatalf("expected proj_c fallback busy status, got %#v", byID["proj_c"])
	}
	if len(mainIDsByID["proj_c"]) != 1 || !containsString(mainIDsByID["proj_c"], "ses_fallbackbusy") {
		t.Fatalf("expected proj_c mainSessionIDs [ses_fallbackbusy], got %#v", mainIDsByID["proj_c"])
	}
}

func TestOpencodeProxyProjectSessionStatusesSurvivesStatusFailure(t *testing.T) {
	workspace := t.TempDir()
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	manager.MarkRequest("/repo/a", http.MethodPost, "/session/ses_x/prompt_async")
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/project":
			_, _ = w.Write([]byte(`[{"id":"proj_a","worktree":"/repo/a","time":{"created":1}}]`))
		case "/session":
			_, _ = w.Write([]byte(`[{"id":"ses_x","updatedAt":"2026-06-20T00:00:00Z"}]`))
		case "/session/status":
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`upstream down`))
		default:
			t.Fatalf("unexpected path %q", r.URL.Path)
		}
	}))
	defer opencode.Close()

	proxy := OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: "GET", Path: "/project"})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if !response.OK || response.Status != http.StatusOK {
		t.Fatalf("expected project response to succeed, got %#v", response)
	}
	var projects []struct {
		ID              string            `json:"id"`
		SessionStatuses map[string]string `json:"sessionStatuses"`
	}
	if err := json.Unmarshal(response.Body, &projects); err != nil {
		t.Fatalf("decode response body: %v", err)
	}
	if len(projects) != 1 {
		t.Fatalf("expected one project, got %#v", projects)
	}
	if projects[0].SessionStatuses["ses_x"] != "busy" {
		t.Fatalf("expected manager fallback busy status after upstream failure, got %#v", projects[0].SessionStatuses)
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

func TestOpencodeProxyReturnsSanitizedModelLimits(t *testing.T) {
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/config" {
			t.Fatalf("unexpected path %q", r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"provider": {
				"tinycat-openai": {
					"options": {"apiKey": "secret", "baseURL": "https://example.invalid"},
					"models": {
						"gpt-5.5": {"name": "GPT-5.5", "limit": {"context": 400000, "output": 128000}},
						"missing-limit": {"name": "No Limit"}
					}
				}
			}
		}`))
	}))
	defer opencode.Close()

	proxy := OpencodeProxy{ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: "GET", Path: "/cm/model-limits"})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if !response.OK || response.Status != http.StatusOK || !json.Valid(response.Body) {
		t.Fatalf("unexpected response %#v", response)
	}
	body := string(response.Body)
	if strings.Contains(body, "secret") || strings.Contains(body, "baseURL") || strings.Contains(body, "options") {
		t.Fatalf("response leaked config details: %s", body)
	}
	var limits map[string]modelLimit
	if err := json.Unmarshal(response.Body, &limits); err != nil {
		t.Fatalf("decode limits: %v", err)
	}
	limit := limits["tinycat-openai/gpt-5.5"]
	if limit.Name != "GPT-5.5" || limit.Context != 400000 || limit.Output != 128000 {
		t.Fatalf("unexpected limit %#v", limit)
	}
	if _, ok := limits["tinycat-openai/missing-limit"]; ok {
		t.Fatalf("model without context limit should be skipped")
	}
}

func TestOpencodeProxyReturnsSanitizedModels(t *testing.T) {
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/config" {
			t.Fatalf("unexpected path %q", r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"provider": {
				"tinycat-openai": {
					"name": "TinyCat OpenAI",
					"options": {"apiKey": "secret", "baseURL": "https://example.invalid"},
					"models": {
						"gpt-5.5": {
							"name": "GPT-5.5",
							"attachment": true,
							"reasoning": true,
							"temperature": true,
							"tool_call": true,
							"status": "active",
							"limit": {"context": 400000, "output": 128000},
							"modalities": {"input": ["text", "image"], "output": ["text"]}
						}
					}
				}
			}
		}`))
	}))
	defer opencode.Close()

	proxy := OpencodeProxy{ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: "GET", Path: "/cm/models"})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if !response.OK || response.Status != http.StatusOK || !json.Valid(response.Body) {
		t.Fatalf("unexpected response %#v", response)
	}
	body := string(response.Body)
	if strings.Contains(body, "secret") || strings.Contains(body, "baseURL") || strings.Contains(body, "options") {
		t.Fatalf("response leaked config details: %s", body)
	}
	var models []modelInfo
	if err := json.Unmarshal(response.Body, &models); err != nil {
		t.Fatalf("decode models: %v", err)
	}
	if len(models) != 1 {
		t.Fatalf("expected one model, got %#v", models)
	}
	model := models[0]
	if model.Key != "tinycat-openai/gpt-5.5" || model.ProviderName != "TinyCat OpenAI" || model.Name != "GPT-5.5" {
		t.Fatalf("unexpected model identity %#v", model)
	}
	if !model.Attachment || !model.Reasoning || !model.Temperature || !model.ToolCall || model.Context != 400000 || model.Output != 128000 {
		t.Fatalf("unexpected model capabilities %#v", model)
	}
}

func TestOpencodeProxySanitizedModelsUsesProjectDirectory(t *testing.T) {
	workspace := t.TempDir()
	project := filepath.Join(workspace, "project")
	if err := os.Mkdir(project, 0o755); err != nil {
		t.Fatalf("mkdir project: %v", err)
	}
	var upstreamQuery string
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/config" {
			t.Fatalf("unexpected path %q", r.URL.Path)
		}
		upstreamQuery = r.URL.RawQuery
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"provider":{}}`))
	}))
	defer opencode.Close()

	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	proxy := OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: "GET", Path: "/cm/models", ProjectPath: project})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if !response.OK || response.Status != http.StatusOK {
		t.Fatalf("unexpected response %#v", response)
	}
	query, err := url.ParseQuery(upstreamQuery)
	if err != nil {
		t.Fatalf("parse upstream query %q: %v", upstreamQuery, err)
	}
	if query.Get("directory") != project {
		t.Fatalf("expected project directory %q in upstream config query %q", project, upstreamQuery)
	}
}

func TestOpencodeProxyRestartsManagedServe(t *testing.T) {
	if os.Getenv("CODE_MIRROR_HELPER_PROCESS") == "1" {
		select {}
	}

	workspace := t.TempDir()
	manager := NewOpencodeManager(Config{
		OpencodePath:   os.Args[0],
		OpencodeHost:   "127.0.0.1",
		PortBase:       4100,
		WorkspaceRoots: []string{workspace},
	})
	manager.healthy = func(context.Context, string) (bool, error) { return true, nil }
	t.Setenv("CODE_MIRROR_HELPER_PROCESS", "1")
	t.Cleanup(manager.StopAll)
	proxy := OpencodeProxy{Manager: manager}

	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodPost, Path: "/cm/restart", ProjectPath: workspace})
	if err != nil {
		t.Fatalf("restart handle: %v", err)
	}
	if !response.OK || response.Status != http.StatusOK {
		t.Fatalf("unexpected response: %#v", response)
	}
	var result OpencodeRestartResult
	if err := json.Unmarshal(response.Body, &result); err != nil {
		t.Fatalf("decode restart result: %v", err)
	}
	if result.PID == 0 || result.ServeRoot != workspace || result.BaseURL == "" {
		t.Fatalf("unexpected restart result: %#v", result)
	}
}

func containsString(items []string, target string) bool {
	for _, item := range items {
		if item == target {
			return true
		}
	}
	return false
}
