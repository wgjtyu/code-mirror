package agent

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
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

func TestOpencodeProxyAfterAnchorProbeMissReturnsLatestTail(t *testing.T) {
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
	if response.Headers["X-Code-Mirror-Anchor-Found"] != "false" {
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
	if len(messages) != 30 || messages[0].Info.ID != "opaque-10" || messages[29].Info.ID != "opaque-39" {
		t.Fatalf("unexpected suffix %#v queries=%#v", messages, queries)
	}
	if len(queries) != 1 || queries[0] != "directory=%2Frepo&foo=bar&limit=30" {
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

func TestOpencodeProxyAfterAnchorOutsideFinalTailReturnsAuthoritativeTail(t *testing.T) {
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
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session/s/message", Query: "cmAfter=id-0&cmTail=30&foo=bar"})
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
	if len(messages) != 30 || messages[0].Info.ID != "id-5" || messages[29].Info.ID != "id-34" || len(queries) != 1 || queries[0] != "foo=bar&limit=30" {
		t.Fatalf("queries=%#v messages=%#v", queries, messages)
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
	var upstreamQueries []string
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamQueries = append(upstreamQueries, r.URL.RawQuery)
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
	if len(upstreamQueries) != 2 {
		t.Fatalf("expected two upstream requests, got %#v", upstreamQueries)
	}
	for _, query := range upstreamQueries {
		if query != "directory=%2Frepo&limit=1000&roots=true" {
			t.Fatalf("expected bounded root scan, got %#v", upstreamQueries)
		}
	}
}

func TestOpencodeProxySessionPagingOverridesRootScanQuery(t *testing.T) {
	var upstreamQueries []string
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamQueries = append(upstreamQueries, r.URL.RawQuery)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[]`))
	}))
	defer opencode.Close()

	proxy := OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return opencode.URL, nil }}
	queries := []string{
		"directory=/repo&cmLimit=30&roots=false&limit=3",
		"directory=/repo&roots=false&limit=3",
	}
	for _, query := range queries {
		response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session", Query: query})
		if err != nil || !response.OK {
			t.Fatalf("query %q: response=%#v err=%v", query, response, err)
		}
	}

	want := []string{
		"directory=%2Frepo&limit=1000&roots=true",
		"directory=%2Frepo&limit=3&roots=false",
	}
	if len(upstreamQueries) != len(want) {
		t.Fatalf("upstream queries = %#v, want %#v", upstreamQueries, want)
	}
	for index := range want {
		if upstreamQueries[index] != want[index] {
			t.Fatalf("upstream queries = %#v, want %#v", upstreamQueries, want)
		}
	}
}

func TestOpencodeProxyPagesBoundedRootSessionScan(t *testing.T) {
	const sessionCount = 1000
	const pageSize = 30
	const latestActivity = int64(2_000_000_000_000)

	sessions := make([]map[string]any, 0, sessionCount)
	for index := sessionCount - 1; index >= 0; index-- {
		id := fmt.Sprintf("ses_%04d", index)
		sessions = append(sessions, map[string]any{
			"id":        id,
			"slug":      fmt.Sprintf("root-session-%04d", index),
			"title":     fmt.Sprintf("Implement bounded root-session paging and verify activity order %04d", index),
			"version":   "1.17.20",
			"projectID": "proj_fixture",
			"directory": "/repo",
			"time": map[string]any{
				"created": latestActivity - int64(index)*1000 - 500,
				"updated": latestActivity - int64(index)*1000,
			},
			"summary": map[string]any{"additions": 12, "deletions": 5, "files": 3},
			"share":   map[string]any{"url": "https://opencode.example/s/" + id},
			"permission": []map[string]any{
				{"permission": "edit", "pattern": "*", "action": "allow"},
				{"permission": "bash", "pattern": "git *", "action": "ask"},
				{"permission": "external_directory", "pattern": "/repo/**", "action": "allow"},
			},
		})
	}
	fixture, err := json.Marshal(sessions)
	if err != nil {
		t.Fatalf("marshal sessions: %v", err)
	}
	averageSessionBytes := (len(fixture) - 2) / sessionCount
	if averageSessionBytes < 500 || averageSessionBytes > 800 {
		t.Fatalf("fixture records average %d bytes, want typical 500-800 byte sessions", averageSessionBytes)
	}

	var upstreamQueries []string
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamQueries = append(upstreamQueries, r.URL.RawQuery)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(fixture)
	}))
	defer opencode.Close()

	proxy := OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return opencode.URL, nil }}
	type pageSession struct {
		ID string `json:"id"`
	}
	page := func(before string) []pageSession {
		t.Helper()
		query := "directory=/repo&cmLimit=30"
		if before != "" {
			query += "&cmBefore=" + before
		}
		response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session", Query: query})
		if err != nil || !response.OK {
			t.Fatalf("before %q: response=%#v err=%v", before, response, err)
		}
		var result []pageSession
		if err := json.Unmarshal(response.Body, &result); err != nil {
			t.Fatalf("decode page before %q: %v", before, err)
		}
		return result
	}
	assertPage := func(name string, got []pageSession, start, count int) {
		t.Helper()
		if len(got) != count {
			t.Fatalf("%s page count = %d, want %d", name, len(got), count)
		}
		for index, session := range got {
			if want := fmt.Sprintf("ses_%04d", start+index); session.ID != want {
				t.Fatalf("%s page session %d = %q, want %q", name, index, session.ID, want)
			}
		}
	}

	initial := page("")
	assertPage("initial", initial, 0, pageSize)
	older := page("ses_0029")
	assertPage("older", older, 30, pageSize)
	final := page("ses_0989")
	assertPage("final", final, 990, 10)
	if len(upstreamQueries) != 3 {
		t.Fatalf("expected three upstream requests, got %#v", upstreamQueries)
	}
	for _, query := range upstreamQueries {
		if query != "directory=%2Frepo&limit=1000&roots=true" {
			t.Fatalf("expected bounded root scans, got %#v", upstreamQueries)
		}
	}
}

func TestOpencodeProxyCapsSessionScanWhenUpstreamIgnoresLimit(t *testing.T) {
	const upstreamSessionCount = sessionUpstreamScanLimit + 5
	const latestActivity = int64(2_000_000_000_000)

	sessions := make([]map[string]any, 0, upstreamSessionCount)
	for index := 0; index < upstreamSessionCount; index++ {
		sessions = append(sessions, map[string]any{
			"id":   fmt.Sprintf("ses_%04d", index),
			"time": map[string]any{"updated": latestActivity - int64(index)},
		})
	}
	fixture, err := json.Marshal(sessions)
	if err != nil {
		t.Fatalf("marshal sessions: %v", err)
	}

	var upstreamQueries []string
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamQueries = append(upstreamQueries, r.URL.RawQuery)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(fixture)
	}))
	defer opencode.Close()

	proxy := OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session", Query: "directory=/repo&cmLimit=30"})
	if err != nil || !response.OK {
		t.Fatalf("response=%#v err=%v", response, err)
	}
	var page []struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(response.Body, &page); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if len(page) != 30 || page[0].ID != "ses_0000" || page[29].ID != "ses_0029" {
		t.Fatalf("unexpected initial retained page %#v", page)
	}

	response, err = proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session", Query: "directory=/repo&cmLimit=30&cmBefore=ses_0999"})
	if err != nil || !response.OK {
		t.Fatalf("anchored response=%#v err=%v", response, err)
	}
	page = nil
	if err := json.Unmarshal(response.Body, &page); err != nil {
		t.Fatalf("decode anchored response: %v", err)
	}
	if len(page) != 0 {
		t.Fatalf("sessions after the first %d participated in paging: %#v", sessionUpstreamScanLimit, page)
	}
	if len(upstreamQueries) != 2 {
		t.Fatalf("expected two bounded root scans, got %#v", upstreamQueries)
	}
	for _, query := range upstreamQueries {
		if query != "directory=%2Frepo&limit=1000&roots=true" {
			t.Fatalf("expected bounded root scans, got %#v", upstreamQueries)
		}
	}
}

func TestReadBoundedSessionArrayRejectsMalformedRetainedRange(t *testing.T) {
	if _, err := readBoundedSessionArray(strings.NewReader(`[{"id":"ses_ok"},{"id":]`)); err == nil {
		t.Fatal("expected malformed retained session to fail")
	}
}

func TestReadBoundedSessionArrayValidatesExactLimitBoundary(t *testing.T) {
	records := strings.TrimSuffix(strings.Repeat(`{"id":"ses"},`, sessionUpstreamScanLimit), ",")
	sessions, err := readBoundedSessionArray(strings.NewReader("[" + records + "]"))
	if err != nil || len(sessions) != sessionUpstreamScanLimit {
		t.Fatalf("valid exact-limit array: sessions=%d err=%v", len(sessions), err)
	}

	for name, body := range map[string]string{
		"missing closing bracket": "[" + records,
		"invalid closing bracket": "[" + records + "}",
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := readBoundedSessionArray(strings.NewReader(body)); err == nil {
				t.Fatal("expected invalid exact-limit boundary to fail")
			}
		})
	}
}

func TestOpencodeProxyPagesEqualActivitySessionsByDescendingID(t *testing.T) {
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[
			{"id":"ses_b","time":{"updated":2000000000000}},
			{"id":"ses_d","time":{"updated":2000000000000}},
			{"id":"ses_a","time":{"updated":2000000000000}},
			{"id":"ses_c","time":{"updated":2000000000000}}
		]`))
	}))
	defer opencode.Close()

	proxy := OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return opencode.URL, nil }}
	request := func(query string) []struct {
		ID string `json:"id"`
	} {
		t.Helper()
		response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session", Query: query})
		if err != nil || !response.OK {
			t.Fatalf("query %q: response=%#v err=%v", query, response, err)
		}
		var page []struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(response.Body, &page); err != nil {
			t.Fatalf("decode query %q: %v", query, err)
		}
		return page
	}

	initial := request("directory=/repo&cmLimit=2")
	if len(initial) != 2 || initial[0].ID != "ses_d" || initial[1].ID != "ses_c" {
		t.Fatalf("unexpected initial equal-activity page %#v", initial)
	}
	older := request("directory=/repo&cmLimit=2&cmBefore=ses_c")
	if len(older) != 2 || older[0].ID != "ses_b" || older[1].ID != "ses_a" {
		t.Fatalf("unexpected older equal-activity page %#v", older)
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

func TestOpencodeProxyProjectCatalogFiltersWorkspaceRoots(t *testing.T) {
	workspace := t.TempDir()
	outside := t.TempDir()
	insideProject := filepath.Join(workspace, "inside")
	outsideProject := filepath.Join(outside, "outside")

	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/project":
			body, _ := json.Marshal([]map[string]any{
				{"id": "proj_inside", "worktree": insideProject, "time": map[string]any{"created": 1}},
				{"id": "proj_outside", "worktree": outsideProject, "time": map[string]any{"created": 2}},
				{"id": "global", "worktree": "/", "time": map[string]any{"created": 3}},
			})
			_, _ = w.Write(body)
		case "/session":
			if directory := r.URL.Query().Get("directory"); directory != insideProject {
				t.Errorf("expected sessions only for the allowed project, got %q", directory)
				_, _ = w.Write([]byte(`[]`))
				return
			}
			_, _ = w.Write([]byte(`[{"id":"ses_inside","updatedAt":"2026-10-18T00:00:00Z"}]`))
		case "/session/status":
			_, _ = w.Write([]byte(`{}`))
		default:
			t.Errorf("unexpected path %q", r.URL.Path)
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	defer opencode.Close()

	manager := NewOpencodeManager(Config{WorkspaceRoots: []string{workspace}})
	proxy := OpencodeProxy{
		Manager:        manager,
		ResolveBaseURL: func(string) (string, error) { return opencode.URL, nil },
	}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/project"})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	var projects []struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(response.Body, &projects); err != nil {
		t.Fatalf("decode response body: %v", err)
	}
	if len(projects) != 1 || projects[0].ID != "proj_inside" {
		t.Fatalf("expected only the in-root project, got %#v", projects)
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
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{"/repo"}})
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
	if len(byID["proj_a"]) != 3 || byID["proj_a"]["ses_busy"] != "busy" || byID["proj_a"]["ses_attn"] != "attention" || byID["proj_a"]["ses_idle"] != "idle" {
		t.Fatalf("expected proj_a statuses {ses_busy:busy, ses_attn:attention, ses_idle:idle}, got %#v", byID["proj_a"])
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
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{"/repo"}})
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

func TestOpencodeProxyManagerAggregateIdleIsNotPerSessionAuthority(t *testing.T) {
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{"/repo"}})
	manager.ApplyEvent("/repo/a", json.RawMessage(`{"type":"session.idle"}`))
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/project":
			_, _ = w.Write([]byte(`[{"id":"proj_a","worktree":"/repo/a","time":{"created":1}}]`))
		case "/session":
			_, _ = w.Write([]byte(`[{"id":"ses_1","updatedAt":"2026-06-20T00:00:00Z"},{"id":"ses_2","updatedAt":"2026-06-20T00:00:00Z"}]`))
		case "/session/status":
			_, _ = w.Write([]byte(`{"ses_1":{"type":"idle"}}`))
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
	if projects[0].SessionStatuses["ses_1"] != "idle" {
		t.Fatalf("expected ses_1 explicit upstream idle, got %#v", projects[0].SessionStatuses)
	}
	if _, ok := projects[0].SessionStatuses["ses_2"]; ok {
		t.Fatalf("ses_2 without upstream status must not synthesize Idle from manager aggregate idle, got %#v", projects[0].SessionStatuses)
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
	project := filepath.Join(workspace, "project")
	if err := os.Mkdir(project, 0o755); err != nil {
		t.Fatalf("mkdir project: %v", err)
	}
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

	// Populate per-project runtime state across the shared serve so the
	// restart can prove every entry clears, not only the serve-root key.
	manager.MarkRequest(project, http.MethodPost, "/session/ses_1/message")
	manager.MarkRuntimeError(project, fmt.Errorf("boom"))
	manager.RememberSessions(project, json.RawMessage(`[{"id":"ses_1","directory":"`+project+`"}]`))
	manager.RememberProjects(json.RawMessage(`[{"id":"proj_1","worktree":"` + project + `"}]`))

	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodPost, Path: "/cm/restart"})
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
	manager.mu.Lock()
	defer manager.mu.Unlock()
	if len(manager.runtime) != 0 {
		t.Fatalf("volatile runtime state survived restart: %v", manager.runtime)
	}
	if len(manager.sessionProjects) != 1 || manager.sessionProjects["ses_1"] != project {
		t.Fatalf("durable session identity mapping was lost or overwritten on restart: %v", manager.sessionProjects)
	}
	if len(manager.projectIDsByPath) != 1 || manager.projectIDsByPath[project] != "proj_1" {
		t.Fatalf("durable project identity mapping was lost or overwritten on restart: %v", manager.projectIDsByPath)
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

type currentProjectHarness struct {
	Workspace string
	Project   string
	Server    *httptest.Server
	Proxy     *OpencodeProxy
}

func newCurrentProjectHarness(t *testing.T, responseBody string) *currentProjectHarness {
	t.Helper()
	workspace := t.TempDir()
	project := filepath.Join(workspace, "project")
	if err := os.Mkdir(project, 0o755); err != nil {
		t.Fatalf("mkdir project: %v", err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(responseBody))
	}))
	t.Cleanup(server.Close)
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	proxy := &OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return server.URL, nil }}
	return &currentProjectHarness{Workspace: workspace, Project: project, Server: server, Proxy: proxy}
}

func (h *currentProjectHarness) callCurrentProject(projectPath string) (protocol.Envelope, error) {
	return h.Proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/project/current", ProjectPath: projectPath})
}

func (h *currentProjectHarness) callDefault() (protocol.Envelope, error) {
	return h.callCurrentProject(h.Project)
}

func TestOpencodeProxyCurrentProjectValidatesAndForwardsWorktree(t *testing.T) {
	workspace := t.TempDir()
	project := filepath.Join(workspace, "project")
	if err := os.Mkdir(project, 0o755); err != nil {
		t.Fatalf("mkdir project: %v", err)
	}

	var upstreamPath string
	var upstreamQuery string
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamPath = r.URL.Path
		upstreamQuery = r.URL.RawQuery
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"proj_123","worktree":"` + project + `","vcs":"git","extraField":"preserved"}`))
	}))
	defer opencode.Close()

	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	proxy := OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/project/current", ProjectPath: project})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if !response.OK || response.Status != http.StatusOK {
		t.Fatalf("unexpected response %#v", response)
	}
	if upstreamPath != "/project/current" {
		t.Fatalf("expected upstream path /project/current, got %q", upstreamPath)
	}
	query, err := url.ParseQuery(upstreamQuery)
	if err != nil {
		t.Fatalf("parse upstream query: %v", err)
	}
	if query.Get("directory") != project {
		t.Fatalf("expected directory query %q, got %q", project, query.Get("directory"))
	}

	var result struct {
		ID         string `json:"id"`
		Worktree   string `json:"worktree"`
		VCS        string `json:"vcs"`
		ExtraField string `json:"extraField"`
	}
	if err := json.Unmarshal(response.Body, &result); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if result.ID != "proj_123" {
		t.Fatalf("expected id proj_123 forwarded unchanged, got %q", result.ID)
	}
	if result.Worktree != project {
		t.Fatalf("expected worktree %q forwarded unchanged, got %q", project, result.Worktree)
	}
	if result.VCS != "git" {
		t.Fatalf("expected vcs git, got %q", result.VCS)
	}
	if result.ExtraField != "preserved" {
		t.Fatalf("expected extra field preserved, got %q", result.ExtraField)
	}
}

func TestOpencodeProxyCurrentProjectRejectsPostMethod(t *testing.T) {
	h := newCurrentProjectHarness(t, `{}`)
	called := false
	h.Server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { called = true })

	response, err := h.Proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodPost, Path: "/project/current", ProjectPath: h.Project})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if called {
		t.Fatal("POST /project/current should be blocked by allowlist before reaching upstream")
	}
	if response.Status != http.StatusForbidden {
		t.Fatalf("expected forbidden for POST /project/current, got %#v", response)
	}
}

func TestOpencodeProxyCurrentProjectRejectsNonCanonicalWorktreeAlias(t *testing.T) {
	h := newCurrentProjectHarness(t, "")
	h.Server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"proj_123","worktree":"` + h.Project + `/./sub/.."}`))
	})
	response, err := h.callDefault()
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if response.OK || response.Status != http.StatusBadGateway {
		t.Fatalf("expected bad gateway for non-canonical worktree alias, got %#v", response)
	}
}

func TestOpencodeProxyCurrentProjectForwardsCanonicalWorktreeUnchanged(t *testing.T) {
	workspace := t.TempDir()
	project := filepath.Join(workspace, "project")
	if err := os.Mkdir(project, 0o755); err != nil {
		t.Fatalf("mkdir project: %v", err)
	}
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"proj_123","worktree":"` + project + `","vcs":"git"}`))
	}))
	defer opencode.Close()
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	proxy := OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/project/current", ProjectPath: project})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if !response.OK || response.Status != http.StatusOK {
		t.Fatalf("unexpected response %#v", response)
	}
	var result struct {
		ID       string `json:"id"`
		Worktree string `json:"worktree"`
		VCS      string `json:"vcs"`
	}
	if err := json.Unmarshal(response.Body, &result); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if result.ID != "proj_123" {
		t.Fatalf("expected id proj_123 forwarded unchanged, got %q", result.ID)
	}
	if result.Worktree != project {
		t.Fatalf("expected worktree %q forwarded unchanged, got %q", project, result.Worktree)
	}
	if result.VCS != "git" {
		t.Fatalf("expected vcs forwarded unchanged, got %q", result.VCS)
	}
}

func TestOpencodeProxyCurrentProjectBadGatewayCases(t *testing.T) {
	cases := []struct {
		name        string
		body        string
		projectPath string
		wantStatus  int
		checkBody   string
	}{
		{"missing id", `{"worktree":"__PROJECT__"}`, "", http.StatusBadGateway, ""},
		{"missing worktree", `{"id":"proj_123"}`, "", http.StatusBadGateway, ""},
		{"array body", `[{"id":"proj_123","worktree":"__PROJECT__"}]`, "", http.StatusBadGateway, ""},
		{"non-global root worktree", `{"id":"evil","worktree":"/"}`, "", http.StatusBadGateway, ""},
		{"global root alias worktree", `{"id":"global","worktree":"/tmp/.."}`, "", http.StatusBadGateway, ""},
		{"non-global root alias worktree", `{"id":"evil_alias","worktree":"/tmp/.."}`, "", http.StatusBadGateway, ""},
		{"out-of-root worktree", `{"id":"proj_evil","worktree":"/tmp/outside-workspace"}`, "", http.StatusBadGateway, "/tmp/outside-workspace"},
		{"id with surrounding whitespace", `{"id":"  proj_123  ","worktree":"__PROJECT__"}`, "", http.StatusBadGateway, ""},
		{"worktree with surrounding whitespace", `{"id":"proj_123","worktree":"__PROJECT__ "}`, "", http.StatusBadGateway, ""},
		{"upstream 503 passthrough", `{"error":"down"}`, "", http.StatusServiceUnavailable, ""},
		{"global sentinel empty input", `{"id":"global","worktree":"/"}`, "__EMPTY__", http.StatusBadGateway, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			body := strings.ReplaceAll(tc.body, "__PROJECT__", "")
			h := newCurrentProjectHarness(t, body)
			body = strings.ReplaceAll(tc.body, "__PROJECT__", h.Project)
			h.Server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				if tc.wantStatus != http.StatusOK && tc.wantStatus != http.StatusBadGateway {
					w.WriteHeader(tc.wantStatus)
				}
				_, _ = w.Write([]byte(body))
			})
			projectPath := h.Project
			if tc.projectPath == "__EMPTY__" {
				projectPath = ""
			}
			response, err := h.callCurrentProject(projectPath)
			if err != nil {
				t.Fatalf("proxy handle: %v", err)
			}
			if response.Status != tc.wantStatus {
				t.Fatalf("status = %d, want %d", response.Status, tc.wantStatus)
			}
			if tc.wantStatus == http.StatusBadGateway && response.OK {
				t.Fatal("expected !OK for bad gateway")
			}
			if tc.checkBody != "" {
				if strings.Contains(response.Error, tc.checkBody) {
					t.Fatalf("error message must not leak %q, got %q", tc.checkBody, response.Error)
				}
				if strings.Contains(string(response.Body), tc.checkBody) {
					t.Fatal("response body must not leak raw path")
				}
			}
		})
	}
}

func TestOpencodeProxyCurrentProjectNilManagerFailsClosed(t *testing.T) {
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"proj_123","worktree":"/tmp/anything"}`))
	}))
	defer opencode.Close()

	proxy := OpencodeProxy{ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/project/current"})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if response.OK || response.Status != http.StatusBadGateway {
		t.Fatalf("expected bad gateway with nil manager, got %#v", response)
	}
}

func TestOpencodeProxyCurrentProjectGlobalSentinelSubstitutesInput(t *testing.T) {
	workspace := t.TempDir()
	wfNest := filepath.Join(workspace, "wfNest")
	if err := os.Mkdir(wfNest, 0o755); err != nil {
		t.Fatalf("mkdir wfNest: %v", err)
	}
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"global","worktree":"/","vcs":null}`))
	}))
	defer opencode.Close()
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	proxy := OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}

	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/project/current", ProjectPath: wfNest})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if !response.OK || response.Status != http.StatusOK {
		t.Fatalf("unexpected response %#v", response)
	}
	var result map[string]any
	if err := json.Unmarshal(response.Body, &result); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	id, _ := result["id"].(string)
	if !strings.HasPrefix(id, "global_") || len(id) != 39 {
		t.Fatalf("expected effective id global_<32hex>, got %q", id)
	}
	if id == "global" {
		t.Fatal("expected effective id to not be raw 'global'")
	}
	if result["worktree"] != wfNest {
		t.Fatalf("expected worktree %q, got %v", wfNest, result["worktree"])
	}
	if _, ok := result["vcs"]; !ok {
		t.Fatalf("expected vcs field preserved, got %#v", result)
	}
	if id != globalProjectEffectiveID(wfNest) {
		t.Fatalf("expected deterministic id %q, got %q", globalProjectEffectiveID(wfNest), id)
	}
}

func TestGlobalProjectEffectiveIDDeterministic(t *testing.T) {
	dir := "/workspace/wfNest"
	first := globalProjectEffectiveID(dir)
	second := globalProjectEffectiveID(dir)
	if first != second {
		t.Fatalf("expected deterministic id, got %q and %q", first, second)
	}
	if !strings.HasPrefix(first, "global_") || len(first) != 39 {
		t.Fatalf("expected format global_<32hex>, got %q (len %d)", first, len(first))
	}
	sum := sha256.Sum256([]byte("code-mirror/global-project\x00" + dir))
	expected := fmt.Sprintf("global_%x", sum[:16])
	if first != expected {
		t.Fatalf("expected %q, got %q", expected, first)
	}
}

func TestGlobalProjectEffectiveIDNormalizedInputsSame(t *testing.T) {
	workspace := t.TempDir()
	project := filepath.Join(workspace, "project")
	if err := os.Mkdir(project, 0o755); err != nil {
		t.Fatalf("mkdir project: %v", err)
	}
	unclean := project + "/./sub/.."
	cleanID := globalProjectEffectiveID(project)
	uncleanID := globalProjectEffectiveID(filepath.Clean(unclean))
	if cleanID != uncleanID {
		t.Fatalf("expected normalized inputs to produce same id, got %q and %q", cleanID, uncleanID)
	}
}

func TestOpencodeProxyCurrentProjectGlobalSentinelDistinctInputs(t *testing.T) {
	workspace := t.TempDir()
	first := filepath.Join(workspace, "first")
	second := filepath.Join(workspace, "second")
	if err := os.MkdirAll(first, 0o755); err != nil {
		t.Fatalf("mkdir first: %v", err)
	}
	if err := os.MkdirAll(second, 0o755); err != nil {
		t.Fatalf("mkdir second: %v", err)
	}
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"global","worktree":"/"}`))
	}))
	defer opencode.Close()
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	proxy := OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}

	firstResp, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/project/current", ProjectPath: first})
	if err != nil {
		t.Fatalf("first handle: %v", err)
	}
	if !firstResp.OK {
		t.Fatalf("first response not ok: %#v", firstResp)
	}
	secondResp, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/project/current", ProjectPath: second})
	if err != nil {
		t.Fatalf("second handle: %v", err)
	}
	if !secondResp.OK {
		t.Fatalf("second response not ok: %#v", secondResp)
	}
	var firstResult, secondResult struct {
		ID       string `json:"id"`
		Worktree string `json:"worktree"`
	}
	if err := json.Unmarshal(firstResp.Body, &firstResult); err != nil {
		t.Fatalf("unmarshal first: %v", err)
	}
	if err := json.Unmarshal(secondResp.Body, &secondResult); err != nil {
		t.Fatalf("unmarshal second: %v", err)
	}
	if firstResult.ID == secondResult.ID {
		t.Fatalf("expected distinct effective ids, both got %q", firstResult.ID)
	}
	if firstResult.Worktree == secondResult.Worktree {
		t.Fatalf("expected distinct worktrees, both got %q", firstResult.Worktree)
	}
	if firstResult.Worktree != first {
		t.Fatalf("expected first worktree %q, got %q", first, firstResult.Worktree)
	}
	if secondResult.Worktree != second {
		t.Fatalf("expected second worktree %q, got %q", second, secondResult.Worktree)
	}
}

func TestOpencodeProxyCurrentProjectGlobalNonRootStaysRawGlobal(t *testing.T) {
	h := newCurrentProjectHarness(t, "")
	h.Server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"global","worktree":"` + h.Project + `"}`))
	})
	response, err := h.callDefault()
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if !response.OK || response.Status != http.StatusOK {
		t.Fatalf("unexpected response %#v", response)
	}
	var result struct {
		ID       string `json:"id"`
		Worktree string `json:"worktree"`
	}
	if err := json.Unmarshal(response.Body, &result); err != nil {
		t.Fatalf("unmarshal response: %v", err)
	}
	if result.ID != "global" {
		t.Fatalf("expected raw global id for non-root worktree, got %q", result.ID)
	}
	if result.Worktree != h.Project {
		t.Fatalf("expected worktree %q, got %q", h.Project, result.Worktree)
	}
}

func TestIsFilesystemRoot(t *testing.T) {
	if !isFilesystemRoot("/") {
		t.Fatal("expected / to be filesystem root")
	}
	if isFilesystemRoot("/tmp") {
		t.Fatal("expected /tmp not to be filesystem root")
	}
	workspace := t.TempDir()
	if isFilesystemRoot(workspace) {
		t.Fatalf("expected temp dir %q not to be filesystem root", workspace)
	}
}

func TestIsFilesystemRootRejectsUncleanForms(t *testing.T) {
	cases := []struct{ name, path string }{
		{"/tmp/..", "/tmp/.."},
		{"//", "//"},
		{"/./", "/./"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if isFilesystemRoot(tc.path) {
				t.Fatalf("expected %q to not be considered filesystem root (must be clean)", tc.path)
			}
		})
	}
}

func TestOpencodeProxyCurrentProjectPreservesLargeInteger(t *testing.T) {
	h := newCurrentProjectHarness(t, "")
	largeInt := "9007199254740993"
	h.Server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"proj_123","worktree":"` + h.Project + `","largeNumber":` + largeInt + `,"tinyNumber":1,"nested":{"value":` + largeInt + `}}`))
	})
	response, err := h.callDefault()
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if !response.OK || response.Status != http.StatusOK {
		t.Fatalf("unexpected response %#v", response)
	}
	if !strings.Contains(string(response.Body), `"largeNumber":`+largeInt) {
		t.Fatalf("expected large integer to be preserved verbatim, got %s", response.Body)
	}
	if !strings.Contains(string(response.Body), `"value":`+largeInt) {
		t.Fatalf("expected nested large integer to be preserved verbatim, got %s", response.Body)
	}
}

func TestValidateCurrentProjectDirectorySymlinkInsideRootAccepted(t *testing.T) {
	workspace := t.TempDir()
	realDir := filepath.Join(workspace, "real")
	linkDir := filepath.Join(workspace, "link")
	if err := os.Mkdir(realDir, 0o755); err != nil {
		t.Fatalf("mkdir real: %v", err)
	}
	if err := os.Symlink(realDir, linkDir); err != nil {
		t.Skipf("symlink not supported: %v", err)
	}
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	validated, err := validateCurrentProjectDirectory(manager, linkDir)
	if err != nil {
		t.Fatalf("expected symlink inside root to be accepted, got %v", err)
	}
	if validated != linkDir {
		t.Fatalf("expected lexical spelling %q preserved, got %q", linkDir, validated)
	}
}

func TestValidateCurrentProjectDirectorySymlinkEscapingRootRejected(t *testing.T) {
	outside := t.TempDir()
	workspace := t.TempDir()
	linkDir := filepath.Join(workspace, "escape")
	if err := os.Symlink(outside, linkDir); err != nil {
		t.Skipf("symlink not supported: %v", err)
	}
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	_, err := validateCurrentProjectDirectory(manager, linkDir)
	if err == nil {
		t.Fatal("expected symlink escaping root to be rejected")
	}
}

func TestOpencodeProxyCurrentProjectReturnedSymlinkEscapingRejected(t *testing.T) {
	outside := t.TempDir()
	workspace := t.TempDir()
	project := filepath.Join(workspace, "project")
	linkDir := filepath.Join(workspace, "escape")
	if err := os.Mkdir(project, 0o755); err != nil {
		t.Fatalf("mkdir project: %v", err)
	}
	if err := os.Symlink(outside, linkDir); err != nil {
		t.Skipf("symlink not supported: %v", err)
	}
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"proj_evil","worktree":"` + linkDir + `"}`))
	}))
	defer opencode.Close()
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	proxy := OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/project/current", ProjectPath: project})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if response.OK || response.Status != http.StatusBadGateway {
		t.Fatalf("expected bad gateway for returned symlink escaping root, got %#v", response)
	}
}

func TestOpencodeProxyCurrentProjectInputSymlinkEscapingNeverReachesUpstream(t *testing.T) {
	outside := t.TempDir()
	workspace := t.TempDir()
	linkDir := filepath.Join(workspace, "escape")
	if err := os.Symlink(outside, linkDir); err != nil {
		t.Skipf("symlink not supported: %v", err)
	}
	upstreamCalled := false
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamCalled = true
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":"global","worktree":"/"}`))
	}))
	defer opencode.Close()
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	proxy := OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/project/current", ProjectPath: linkDir})
	if err != nil {
		t.Fatalf("proxy handle: %v", err)
	}
	if upstreamCalled {
		t.Fatal("out-of-root symlink input must not reach upstream")
	}
	if response.OK || response.Status != http.StatusBadGateway {
		t.Fatalf("expected bad gateway for input symlink escaping root, got %#v", response)
	}
}

func TestValidateCurrentProjectDirectoryRootSymlink(t *testing.T) {
	outside := t.TempDir()
	workspaceParent := t.TempDir()
	realRoot := filepath.Join(outside, "realroot")
	linkRoot := filepath.Join(workspaceParent, "root")
	insideReal := filepath.Join(realRoot, "inside")
	if err := os.MkdirAll(insideReal, 0o755); err != nil {
		t.Fatalf("mkdir insideReal: %v", err)
	}
	if err := os.Symlink(realRoot, linkRoot); err != nil {
		t.Skipf("symlink not supported: %v", err)
	}
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{linkRoot}})
	validated, err := validateCurrentProjectDirectory(manager, insideReal)
	if err == nil {
		t.Fatalf("expected inside-real-root with link-root config to be rejected: got %q", validated)
	}
	validated, err = validateCurrentProjectDirectory(manager, filepath.Join(linkRoot, "inside"))
	if err != nil {
		t.Fatalf("expected inside-link-root to be accepted, got %v", err)
	}
	if validated != filepath.Join(linkRoot, "inside") {
		t.Fatalf("expected lexical spelling preserved, got %q", validated)
	}
}

func TestOpencodeProxyCurrentProjectRootAliasRejectedWhenUpstreamReturnsNonGlobal(t *testing.T) {
	workspace := t.TempDir()
	project := filepath.Join(workspace, "project")
	if err := os.Mkdir(project, 0o755); err != nil {
		t.Fatalf("mkdir project: %v", err)
	}
	rootPath := string(filepath.Separator)
	cleanedRoot := filepath.Clean(rootPath)
	volume := filepath.VolumeName(cleanedRoot)
	rootWithVolume := volume + string(filepath.Separator)
	if filepath.Clean(rootWithVolume) != filepath.Clean(cleanedRoot) {
		t.Skipf("skipping: unable to determine platform filesystem root")
	}

	cases := []struct {
		name     string
		id       string
		worktree string
	}{
		{"global id with dot-slash root alias", "global", rootWithVolume + "." + string(filepath.Separator)},
		{"non-global id with dot-slash root alias", "evil_root", rootWithVolume + "." + string(filepath.Separator)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"id":"` + tc.id + `","worktree":"` + tc.worktree + `"}`))
			}))
			defer opencode.Close()
			manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{rootWithVolume}})
			proxy := OpencodeProxy{Manager: manager, ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
			response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/project/current", ProjectPath: project})
			if err != nil {
				t.Fatalf("proxy handle: %v", err)
			}
			if response.OK || response.Status != http.StatusBadGateway {
				t.Fatalf("expected bad gateway for root alias %q with id %q, got %#v", tc.worktree, tc.id, response)
			}
		})
	}
}

func TestValidateCurrentProjectDirectoryRejectsNonDirs(t *testing.T) {
	workspace := t.TempDir()
	missing := filepath.Join(workspace, "missing")
	filePath := filepath.Join(workspace, "file.txt")
	if err := os.WriteFile(filePath, []byte("hi"), 0o644); err != nil {
		t.Fatalf("write file: %v", err)
	}
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})

	cases := []struct {
		name string
		path string
	}{
		{"nonexistent", missing},
		{"file instead of directory", filePath},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := validateCurrentProjectDirectory(manager, tc.path)
			if err == nil {
				t.Fatalf("expected %s to be rejected", tc.name)
			}
		})
	}
}
