package agent

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"code-mirror/packages/protocol"
)

func TestBindAndCleanMessageBlobsAuthenticatesAndBinds(t *testing.T) {
	s := testStore(t, 4)
	out, generated, err := rewriteMessageBlobs([]byte(`{"info":{"id":"m"},"parts":[{"id":"p","diff":"12345"}]}`), s, "project")
	if err != nil {
		t.Fatal(err)
	}
	clean, err := bindAndCleanMessageBlobs(out, generated, s, "project", "session", "m", false)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(clean), "_cmToken") {
		t.Fatal("internal token leaked")
	}
	var value map[string]any
	if err := json.Unmarshal(clean, &value); err != nil {
		t.Fatal(err)
	}
	d := value["parts"].([]any)[0].(map[string]any)["diff"].(map[string]any)
	token := ""
	for k := range generated {
		token = k
	}
	g := generated[token]
	b, _, next, _, err := s.Read(messageBlobRef{Project: "project", Session: "session", Message: "m", Part: "p", Field: "diff", Blob: g.Ref.Blob, Size: g.Ref.Size}, 0, 4)
	if err != nil || string(b) != "1234" || next != 4 {
		t.Fatalf("bound blob=%q err=%v descriptor=%v", b, err, d)
	}
	for _, bad := range []struct{ project, session, message, part string }{{"other", "session", "m", "p"}, {"project", "other", "m", "p"}, {"project", "session", "other", "p"}, {"project", "session", "m", "other"}} {
		if _, _, _, _, err := s.Read(messageBlobRef{Project: bad.project, Session: bad.session, Message: bad.message, Part: bad.part, Field: "diff", Blob: g.Ref.Blob, Size: g.Ref.Size}, 0, 4); !errors.Is(err, errBlobNotFound) {
			t.Fatalf("mismatch read err=%v", err)
		}
	}
}

func TestBindAndCleanMessageBlobsRejectsForgedAndMalformedDescriptors(t *testing.T) {
	s := testStore(t, 4)
	out, generated, err := rewriteMessageBlobs([]byte(`{"info":{"id":"m"},"parts":[{"id":"p","diff":"12345"}]}`), s, "p")
	if err != nil {
		t.Fatal(err)
	}
	for _, mutate := range []func(map[string]any){
		func(v map[string]any) { v["info"].(map[string]any)["id"] = "wrong" },
		func(v map[string]any) { delete(v, "parts") },
		func(v map[string]any) { v["parts"].([]any)[0].(map[string]any)["id"] = "" },
		func(v map[string]any) {
			v["parts"].([]any)[0].(map[string]any)["diff"].(map[string]any)["blobID"] = strings.Repeat("a", 64)
		},
	} {
		var v map[string]any
		if err := json.Unmarshal(out, &v); err != nil {
			t.Fatal(err)
		}
		mutate(v)
		b, _ := json.Marshal(v)
		if _, err := bindAndCleanMessageBlobs(b, generated, s, "p", "s", "m", false); err == nil {
			t.Fatal("accepted mutated descriptor")
		}
		for token, g := range generated {
			if _, _, _, _, readErr := s.Read(messageBlobRef{Project: "p", Session: "s", Message: "m", Part: "p", Field: g.Ref.Field, Blob: g.Ref.Blob, Size: g.Ref.Size}, 0, 4); !errors.Is(readErr, errBlobNotFound) {
				t.Fatalf("validation failure persisted token %q: %v", token, readErr)
			}
		}
	}
	var v map[string]any
	if err := json.Unmarshal(out, &v); err != nil {
		t.Fatal(err)
	}
	part := v["parts"].([]any)[0].(map[string]any)
	d := part["diff"].(map[string]any)
	delete(part, "diff")
	part["forged"] = map[string]any{"type": messageBlobType, "blobID": d["blobID"], "size": d["size"], "field": "diff", "_cmToken": "unknown"}
	b, _ := json.Marshal(v)
	if _, err := bindAndCleanMessageBlobs(b, generated, s, "p", "s", "m", false); err == nil {
		t.Fatal("accepted missing generated token")
	}
	for _, g := range generated {
		if _, _, _, _, readErr := s.Read(messageBlobRef{Project: "p", Session: "s", Message: "m", Part: "p", Field: g.Ref.Field, Blob: g.Ref.Blob, Size: g.Ref.Size}, 0, 4); !errors.Is(readErr, errBlobNotFound) {
			t.Fatalf("missing token persisted: %v", readErr)
		}
	}
}

func TestBlobRangeValidationIndependentOfStore(t *testing.T) {
	for _, raw := range []string{"offset=1&offset=2", "offset=-1", "limit=0", "limit=1048577", "limit=", "other=1", "%zz"} {
		if _, _, err := parseBlobRange(raw); err == nil {
			t.Errorf("accepted %q", raw)
		}
	}
	off, lim, err := parseBlobRange("")
	if err != nil || off != 0 || lim != defaultBlobChunk {
		t.Fatalf("defaults=%d,%d,%v", off, lim, err)
	}
}

func TestHeavyRequestRequiresExactBlobRoute(t *testing.T) {
	id := strings.Repeat("a", 64)
	for _, tc := range []struct {
		method, path string
		want         bool
	}{
		{"GET", "/session/s/message/m/part/p/blob/" + id, true},
		{"GET", "/session/s/message/m/part/p/blob/" + strings.Repeat("%61", 64), true},
		{"POST", "/session/s/message/m/part/p/blob/" + id, true},
		{"GET", "/session/s/message/m/part/p/blob/" + id + "/x", true},
		{"GET", "/session/s/message/m/part/p/blob", true},
		{"GET", "/session/s/message/m/part/p/blub/" + id, false},
	} {
		if got := heavyRequest(protocol.Envelope{Method: tc.method, Path: tc.path}); got != tc.want {
			t.Errorf("%s %s = %v", tc.method, tc.path, got)
		}
	}
}

func TestAgentProxyPagedBlobRoundTrip(t *testing.T) {
	patch := strings.Repeat("abc😀", (1<<20)/7+1)
	store := testStore(t, 4<<10)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/session/ses_1/message" {
			t.Errorf("upstream path=%s", r.URL.Path)
		}
		_, _ = io.WriteString(w, fmt.Sprintf(`[{"info":{"id":"msg_1"},"parts":[{"id":"part_1","patch":%q}]}]`, patch))
	}))
	defer upstream.Close()
	p := &OpencodeProxy{MessageBlobs: store, ResolveBaseURL: func(string) (string, error) { return upstream.URL, nil }}
	res, err := p.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session/ses_1/message", Query: "cmTail=30", ProjectPath: "project"})
	if err != nil || res.Status != http.StatusOK {
		t.Fatalf("paged response status=%d err=%v", res.Status, err)
	}
	var messages []map[string]any
	if err := json.Unmarshal(res.Body, &messages); err != nil {
		t.Fatal(err)
	}
	d := messages[0]["parts"].([]any)[0].(map[string]any)["patch"].(map[string]any)
	if d["type"] != messageBlobType || d["field"] != "patch" || int64(d["size"].(float64)) != int64(len([]byte(patch))) {
		t.Fatalf("descriptor=%#v", d)
	}
	if strings.Contains(string(res.Body), patch) || strings.Contains(string(res.Body), "_cmToken") {
		t.Fatal("response retained source or internal token")
	}
	id, field := d["blobID"].(string), d["field"].(string)
	var got bytes.Buffer
	for offset, total := int64(0), int64(0); ; {
		rangeRes, err := p.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session/ses_1/message/msg_1/part/part_1/blob/" + id, Query: "offset=" + fmt.Sprint(offset) + "&limit=65536", ProjectPath: "project"})
		if err != nil || rangeRes.Status != http.StatusOK {
			t.Fatalf("blob response status=%d err=%v", rangeRes.Status, err)
		}
		var chunk struct {
			BlobID, Field, Encoding, DataBase64 string
			Offset, NextOffset, TotalBytes      int64
			EOF                                 bool
		}
		if err := json.Unmarshal(rangeRes.Body, &chunk); err != nil {
			t.Fatal(err)
		}
		if chunk.BlobID != id || chunk.Field != field || chunk.Offset != offset || chunk.NextOffset <= offset || chunk.TotalBytes != int64(len([]byte(patch))) || chunk.Encoding != "base64" {
			t.Fatalf("chunk=%#v", chunk)
		}
		data, err := base64.StdEncoding.DecodeString(chunk.DataBase64)
		if err != nil {
			t.Fatal(err)
		}
		got.Write(data)
		total += int64(len(data))
		offset = chunk.NextOffset
		if chunk.EOF {
			if total != chunk.TotalBytes {
				t.Fatalf("total=%d", total)
			}
			break
		}
	}
	if got.String() != patch {
		t.Fatalf("reconstructed patch differs: got=%d want=%d", got.Len(), len(patch))
	}
}

func TestAgentProxyNormalMessageGetIsForwarded(t *testing.T) {
	called := false
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		called = true
		if r.URL.Path != "/session/ses_1/message/msg_1" {
			t.Errorf("path=%s", r.URL.Path)
		}
		w.Header().Set("Link", "</next>")
		_, _ = io.WriteString(w, `{"info":{"id":"msg_1","sessionID":"ses_1"},"parts":[]}`)
	}))
	defer upstream.Close()
	p := &OpencodeProxy{MessageBlobs: testStore(t, 4<<10), ResolveBaseURL: func(string) (string, error) { return upstream.URL, nil }}
	res, err := p.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session/ses_1/message/msg_1", ProjectPath: "p"})
	if err != nil || !called || res.Status != http.StatusOK {
		t.Fatalf("forwarded=%v status=%d err=%v", called, res.Status, err)
	}
	if res.Headers["Link"] != "</next>" || messageID(res.Body) != "msg_1" {
		t.Fatalf("headers=%v body=%s", res.Headers, res.Body)
	}
}

func TestAgentProxyExactMessageBlobRoundTrip(t *testing.T) {
	patch := strings.Repeat("exact-patch-😀", 4096)
	store := testStore(t, 4<<10)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/session/ses_1/message/msg_1" {
			t.Errorf("path=%s", r.URL.Path)
		}
		_, _ = io.WriteString(w, fmt.Sprintf(`{"info":{"id":"msg_1","sessionID":"ses_1"},"parts":[{"id":"part_1","messageID":"msg_1","sessionID":"ses_1","patch":%q}]}`, patch))
	}))
	defer upstream.Close()
	p := &OpencodeProxy{MessageBlobs: store, ResolveBaseURL: func(string) (string, error) { return upstream.URL, nil }}

	res, err := p.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session/ses_1/message/msg_1", ProjectPath: "project"})
	if err != nil || res.Status != http.StatusOK {
		t.Fatalf("exact response status=%d err=%v", res.Status, err)
	}
	var message map[string]any
	if err := json.Unmarshal(res.Body, &message); err != nil {
		t.Fatal(err)
	}
	descriptor := message["parts"].([]any)[0].(map[string]any)["patch"].(map[string]any)
	if descriptor["type"] != messageBlobType || descriptor["field"] != "patch" || int64(descriptor["size"].(float64)) != int64(len([]byte(patch))) {
		t.Fatalf("descriptor=%#v", descriptor)
	}
	blobID := descriptor["blobID"].(string)
	blobRes, err := p.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session/ses_1/message/msg_1/part/part_1/blob/" + blobID, Query: "offset=0&limit=1048576", ProjectPath: "project"})
	if err != nil || blobRes.Status != http.StatusOK {
		t.Fatalf("blob response status=%d err=%v", blobRes.Status, err)
	}
	var chunk struct {
		DataBase64 string
		EOF        bool
	}
	if err := json.Unmarshal(blobRes.Body, &chunk); err != nil {
		t.Fatal(err)
	}
	data, err := base64.StdEncoding.DecodeString(chunk.DataBase64)
	if err != nil || !chunk.EOF || string(data) != patch {
		t.Fatalf("blob bytes=%d eof=%v err=%v", len(data), chunk.EOF, err)
	}
}

func TestAgentProxyExactMessageFailureAndMalformedResponses(t *testing.T) {
	t.Run("non-2xx stays limited", func(t *testing.T) {
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Link", "</error>")
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `{"error":"missing"}`)
		}))
		defer upstream.Close()
		p := &OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return upstream.URL, nil }}
		res, err := p.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session/ses_1/message/msg_1", ProjectPath: "project"})
		if err != nil || res.OK || res.Status != http.StatusNotFound || res.Headers["Link"] != "</error>" || string(res.Body) != `{"error":"missing"}` || p.MessageBlobs != nil {
			t.Fatalf("response=%#v err=%v", res, err)
		}
	})

	for _, tc := range []struct{ name, body string }{
		{"malformed", `{`},
		{"trailing-data", `{"info":{"id":"msg_1"},"parts":[]} true`},
		{"wrong-message", `{"info":{"id":"msg_other"},"parts":[]}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, tc.body) }))
			defer upstream.Close()
			p := &OpencodeProxy{MessageBlobs: testStore(t, 4<<10), ResolveBaseURL: func(string) (string, error) { return upstream.URL, nil }}
			if _, err := p.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session/ses_1/message/msg_1", ProjectPath: "project"}); err == nil {
				t.Fatal("expected exact message response to fail")
			}
		})
	}
}

func TestAgentProxyExactMessageRejectsMismatchedBlobIdentityWithoutBinding(t *testing.T) {
	patch := strings.Repeat("identity-patch", 1024)
	for _, tc := range []struct {
		name, infoSession, partSession, partMessage, partID string
	}{
		{"info-session", "ses_other", "ses_1", "msg_1", "part_1"},
		{"part-session", "ses_1", "ses_other", "msg_1", "part_1"},
		{"part-message", "ses_1", "ses_1", "msg_other", "part_1"},
		{"invalid-part-id", "ses_1", "ses_1", "msg_1", "part/1"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := testStore(t, 4)
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, _ = io.WriteString(w, fmt.Sprintf(`{"info":{"id":"msg_1","sessionID":%q},"parts":[{"id":%q,"messageID":%q,"sessionID":%q,"patch":%q}]}`, tc.infoSession, tc.partID, tc.partMessage, tc.partSession, patch))
			}))
			defer upstream.Close()
			p := &OpencodeProxy{MessageBlobs: store, ResolveBaseURL: func(string) (string, error) { return upstream.URL, nil }}
			if _, err := p.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session/ses_1/message/msg_1", ProjectPath: "project"}); err == nil {
				t.Fatal("expected identity mismatch")
			}
			store.mu.Lock()
			refs := len(store.refs)
			blobID := ""
			for id := range store.objects {
				blobID = id
				break
			}
			store.mu.Unlock()
			if refs != 0 || blobID == "" {
				t.Fatalf("refs=%d blobID=%q", refs, blobID)
			}
			ref := messageBlobRef{Project: "project", Session: "ses_1", Message: "msg_1", Part: "part_1", Blob: blobID}
			if _, _, _, _, err := store.Read(ref, 0, 1); !errors.Is(err, errBlobNotFound) {
				t.Fatalf("unbound blob read err=%v", err)
			}
		})
	}
}

func removeCachedBlob(t *testing.T, s *MessageBlobStore, ref messageBlobRef) {
	t.Helper()
	s.mu.Lock()
	delete(s.objects, ref.Blob)
	s.mu.Unlock()
	if err := os.Remove(filepath.Join(s.root, "objects", ref.Blob)); err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
}

func TestAgentProxyBlobCacheMissRehydratesSingleMessage(t *testing.T) {
	patch := strings.Repeat("rehydrate-😀", 12800)
	var singleCalls int
	store := testStore(t, 4<<10)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/session/ses_1/message":
			_, _ = io.WriteString(w, fmt.Sprintf(`[{"info":{"id":"msg_1"},"parts":[{"id":"part_1","patch":%q}]}]`, patch))
		case "/session/ses_1/message/msg_1":
			singleCalls++
			if r.URL.Query().Get("directory") != "project" {
				t.Errorf("directory=%q", r.URL.Query().Get("directory"))
			}
			_, _ = io.WriteString(w, fmt.Sprintf(`{"info":{"id":"msg_1"},"parts":[{"id":"part_1","patch":%q}]}`, patch))
		default:
			http.NotFound(w, r)
		}
	}))
	defer upstream.Close()
	p := &OpencodeProxy{MessageBlobs: store, ResolveBaseURL: func(string) (string, error) { return upstream.URL, nil }}
	res, err := p.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session/ses_1/message", Query: "cmTail=1", ProjectPath: "project"})
	if err != nil || res.Status != http.StatusOK {
		t.Fatalf("list status=%d err=%v", res.Status, err)
	}
	var messages []map[string]any
	if err := json.Unmarshal(res.Body, &messages); err != nil {
		t.Fatal(err)
	}
	d := messages[0]["parts"].([]any)[0].(map[string]any)["patch"].(map[string]any)
	id, size := d["blobID"].(string), int64(d["size"].(float64))
	ref := messageBlobRef{Project: "project", Session: "ses_1", Message: "msg_1", Part: "part_1", Field: "patch", Blob: id, Size: size}
	removeCachedBlob(t, store, ref)
	res, err = p.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session/ses_1/message/msg_1/part/part_1/blob/" + id, ProjectPath: "project"})
	if err != nil || res.Status != http.StatusOK {
		t.Fatalf("rehydrate status=%d err=%v body=%s", res.Status, err, res.Body)
	}
	var body struct {
		DataBase64                     string
		Offset, NextOffset, TotalBytes int64
		EOF                            bool
	}
	if err := json.Unmarshal(res.Body, &body); err != nil {
		t.Fatal(err)
	}
	got, err := base64.StdEncoding.DecodeString(body.DataBase64)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != patch[:len(got)] || body.Offset != 0 || body.NextOffset != int64(len(got)) || body.TotalBytes != int64(len([]byte(patch))) || !body.EOF {
		t.Fatalf("body=%#v bytes=%d", body, len(got))
	}
	if singleCalls != 1 {
		t.Fatalf("single calls=%d", singleCalls)
	}
	if b, _, _, _, err := store.Read(ref, 0, 1); err != nil || len(b) != 1 {
		t.Fatalf("restored ref err=%v bytes=%q", err, b)
	}
}

func TestAgentProxyBlobCacheMissFailureModes(t *testing.T) {
	for _, tc := range []struct {
		name    string
		status  int
		root    string
		changed bool
	}{
		{"upstream-500", http.StatusInternalServerError, `error body`, false},
		{"malformed", http.StatusOK, `{`, false},
		{"wrong-id", http.StatusOK, `{"info":{"id":"other"},"parts":[]}`, false},
		{"changed-patch", http.StatusOK, ``, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			patch := strings.Repeat("original-", 2000)
			changed := strings.Repeat("changed-", 2000)
			store := testStore(t, 4<<10)
			var id string
			var single int
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/session/s/message" {
					_, _ = io.WriteString(w, fmt.Sprintf(`[{"info":{"id":"m"},"parts":[{"id":"p","patch":%q}]}]`, patch))
					return
				}
				single++
				w.WriteHeader(tc.status)
				if tc.status != http.StatusOK {
					_, _ = io.WriteString(w, tc.root)
					return
				}
				if tc.changed {
					_, _ = io.WriteString(w, fmt.Sprintf(`{"info":{"id":"m"},"parts":[{"id":"p","patch":%q}]}`, changed))
					return
				}
				_, _ = io.WriteString(w, tc.root)
			}))
			defer upstream.Close()
			p := &OpencodeProxy{MessageBlobs: store, ResolveBaseURL: func(string) (string, error) { return upstream.URL, nil }}
			list, err := p.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session/s/message", Query: "cmTail=1", ProjectPath: "p"})
			if err != nil {
				t.Fatal(err)
			}
			var v []map[string]any
			_ = json.Unmarshal(list.Body, &v)
			id = v[0]["parts"].([]any)[0].(map[string]any)["patch"].(map[string]any)["blobID"].(string)
			ref := messageBlobRef{Project: "p", Session: "s", Message: "m", Part: "p", Field: "patch", Blob: id, Size: int64(v[0]["parts"].([]any)[0].(map[string]any)["patch"].(map[string]any)["size"].(float64))}
			removeCachedBlob(t, store, ref)
			request := protocol.Envelope{Method: http.MethodGet, Path: "/session/s/message/m/part/p/blob/" + id, ProjectPath: "p"}
			res, err := p.Handle(context.Background(), request)
			if err != nil || res.Status != http.StatusNotFound {
				t.Fatalf("status=%d err=%v body=%s", res.Status, err, res.Body)
			}
			res, err = p.Handle(context.Background(), request)
			if err != nil || res.Status != http.StatusNotFound {
				t.Fatalf("second status=%d err=%v", res.Status, err)
			}
			if single != 1 {
				t.Fatalf("single=%d", single)
			}
			if _, _, _, _, err := store.Read(ref, 0, 1); !errors.Is(err, errBlobObjectMissing) {
				t.Fatalf("failure restored ref: %v", err)
			}
		})
	}
}

func TestAgentProxyBlobRangesValidateBeforeRehydrate(t *testing.T) {
	called := 0
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { called++; http.Error(w, "should not call", 500) }))
	defer upstream.Close()
	p := &OpencodeProxy{MessageBlobs: testStore(t, 4), ResolveBaseURL: func(string) (string, error) { return upstream.URL, nil }}
	id := strings.Repeat("a", 64)
	for _, query := range []string{"offset=-1", "limit=0", "limit=1048577", "offset=1&offset=2", "limit="} {
		res, err := p.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session/s/message/m/part/p/blob/" + id, Query: query, ProjectPath: "p"})
		if err != nil || res.Status != http.StatusBadRequest {
			t.Fatalf("query=%q status=%d err=%v", query, res.Status, err)
		}
	}
	if called != 0 {
		t.Fatalf("upstream calls=%d", called)
	}
}

func TestAgentProxyBlobDefaultAndEndRanges(t *testing.T) {
	s := testStore(t, 4)
	id, n, err := s.PutObject(strings.NewReader(strings.Repeat("x", int(defaultBlobChunk)+10)))
	if err != nil {
		t.Fatal(err)
	}
	ref := storeRef(id, n, "diff")
	if err := s.Bind(ref); err != nil {
		t.Fatal(err)
	}
	p := &OpencodeProxy{MessageBlobs: s}
	res, err := p.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session/s/message/m/part/part/blob/" + id, ProjectPath: "p"})
	if err != nil || res.Status != http.StatusOK {
		t.Fatalf("default=%d %v", res.Status, err)
	}
	var body struct {
		DataBase64             string
		NextOffset, TotalBytes int64
		EOF                    bool
	}
	_ = json.Unmarshal(res.Body, &body)
	if body.NextOffset != defaultBlobChunk || body.TotalBytes != n || body.EOF {
		t.Fatalf("default body=%#v", body)
	}
	res, err = p.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session/s/message/m/part/part/blob/" + id, Query: fmt.Sprintf("offset=%d&limit=10", n), ProjectPath: "p"})
	if err != nil || res.Status != http.StatusOK {
		t.Fatalf("end=%d %v", res.Status, err)
	}
	_ = json.Unmarshal(res.Body, &body)
	if body.DataBase64 != "" || body.NextOffset != n || !body.EOF {
		t.Fatalf("end body=%#v", body)
	}
}

func TestAgentProxyConcurrentBlobCacheMissCoalesces(t *testing.T) {
	patch := strings.Repeat("coalesced", 1000)
	store := testStore(t, 4)
	id, n, err := store.PutObject(strings.NewReader(patch))
	if err != nil {
		t.Fatal(err)
	}
	ref := storeRef(id, n, "patch")
	ref.Project, ref.Session, ref.Message, ref.Part = "p", "s", "m", "part"
	if err := store.Bind(ref); err != nil {
		t.Fatal(err)
	}
	removeCachedBlob(t, store, ref)
	var calls atomic.Int32
	entered := make(chan struct{}, 10)
	release := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		entered <- struct{}{}
		<-release
		_, _ = io.WriteString(w, fmt.Sprintf(`{"info":{"id":"m"},"parts":[{"id":"part","patch":%q}]}`, patch))
	}))
	defer upstream.Close()
	p := &OpencodeProxy{MessageBlobs: store, ResolveBaseURL: func(string) (string, error) { return upstream.URL, nil }}
	req := protocol.Envelope{Method: http.MethodGet, Path: "/session/s/message/m/part/part/blob/" + id, ProjectPath: "p"}
	results := make(chan protocol.Envelope, 5)
	var wg sync.WaitGroup
	for i := 0; i < 5; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); r, _ := p.Handle(context.Background(), req); results <- r }()
	}
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("rehydration did not start")
	}
	time.Sleep(25 * time.Millisecond)
	if calls.Load() != 1 {
		t.Fatalf("calls=%d", calls.Load())
	}
	close(release)
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("requests blocked")
	}
	close(results)
	for result := range results {
		if result.Status != http.StatusOK {
			t.Fatalf("status=%d", result.Status)
		}
	}
}

func TestAgentProxyNeverAuthorizedHashDoesNotRehydrate(t *testing.T) {
	calls := 0
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		http.Error(w, "unexpected", http.StatusInternalServerError)
	}))
	defer upstream.Close()
	p := &OpencodeProxy{MessageBlobs: testStore(t, 4), ResolveBaseURL: func(string) (string, error) { return upstream.URL, nil }}
	id := strings.Repeat("b", 64)
	res, err := p.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session/s/message/m/part/p/blob/" + id, ProjectPath: "p"})
	if err != nil || res.Status != http.StatusNotFound || calls != 0 {
		t.Fatalf("status=%d err=%v calls=%d", res.Status, err, calls)
	}
}

func TestAgentProxyLeaderCancellationDoesNotCancelSharedRehydrate(t *testing.T) {
	patch := strings.Repeat("cancel-safe", 100)
	store := testStore(t, 4)
	id, n, err := store.PutObject(strings.NewReader(patch))
	if err != nil {
		t.Fatal(err)
	}
	ref := storeRef(id, n, "patch")
	ref.Project, ref.Session, ref.Message, ref.Part = "p", "s", "m", "part"
	if err := store.Bind(ref); err != nil {
		t.Fatal(err)
	}
	removeCachedBlob(t, store, ref)
	var calls atomic.Int32
	entered := make(chan struct{})
	release := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		close(entered)
		<-release
		_, _ = io.WriteString(w, fmt.Sprintf(`{"info":{"id":"m"},"parts":[{"id":"part","patch":%q}]}`, patch))
	}))
	defer upstream.Close()
	p := &OpencodeProxy{MessageBlobs: store, ResolveBaseURL: func(string) (string, error) { return upstream.URL, nil }}
	req := protocol.Envelope{Method: http.MethodGet, Path: "/session/s/message/m/part/part/blob/" + id, ProjectPath: "p"}
	firstCtx, cancel := context.WithCancel(context.Background())
	first := make(chan protocol.Envelope, 1)
	go func() { result, _ := p.Handle(firstCtx, req); first <- result }()
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("upstream did not start")
	}
	second := make(chan protocol.Envelope, 1)
	go func() { result, _ := p.Handle(context.Background(), req); second <- result }()
	time.Sleep(25 * time.Millisecond)
	cancel()
	select {
	case result := <-first:
		if result.Status != http.StatusNotFound {
			t.Fatalf("leader status=%d", result.Status)
		}
	case <-time.After(time.Second):
		t.Fatal("leader did not cancel")
	}
	close(release)
	select {
	case result := <-second:
		if result.Status != http.StatusOK {
			t.Fatalf("waiter status=%d", result.Status)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("waiter blocked")
	}
	if calls.Load() != 1 {
		t.Fatalf("calls=%d", calls.Load())
	}
	deadline := time.Now().Add(time.Second)
	for {
		p.rehydrateMu.Lock()
		inFlight, negative := len(p.rehydrateInFlight), len(p.rehydrateNegative)
		p.rehydrateMu.Unlock()
		if inFlight == 0 {
			if negative != 0 {
				t.Fatal("successful rehydrate negatively cached")
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("in-flight call leaked")
		}
		time.Sleep(time.Millisecond)
	}
}

func TestAgentProxyRehydrateSlotBoundsDistinctCacheMisses(t *testing.T) {
	store := testStore(t, 4)
	makeRef := func(message, part, content string) messageBlobRef {
		id, n, err := store.PutObject(strings.NewReader(content))
		if err != nil {
			t.Fatal(err)
		}
		r := storeRef(id, n, "patch")
		r.Project, r.Session, r.Message, r.Part = "p", "s", message, part
		if err := store.Bind(r); err != nil {
			t.Fatal(err)
		}
		removeCachedBlob(t, store, r)
		return r
	}
	first := makeRef("m1", "p1", "first")
	second := makeRef("m2", "p2", "second")
	var calls atomic.Int32
	entered := make(chan struct{})
	release := make(chan struct{})
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if strings.Contains(r.URL.Path, "/m1") {
			close(entered)
			<-release
			_, _ = io.WriteString(w, `{"info":{"id":"m1"},"parts":[{"id":"p1","patch":"first"}]}`)
			return
		}
		_, _ = io.WriteString(w, `{"info":{"id":"m2"},"parts":[{"id":"p2","patch":"second"}]}`)
	}))
	defer upstream.Close()
	p := &OpencodeProxy{MessageBlobs: store, ResolveBaseURL: func(string) (string, error) { return upstream.URL, nil }}
	request := func(r messageBlobRef) protocol.Envelope {
		return protocol.Envelope{Method: http.MethodGet, Path: "/session/s/message/" + r.Message + "/part/" + r.Part + "/blob/" + r.Blob, ProjectPath: "p"}
	}
	firstResult := make(chan protocol.Envelope, 1)
	go func() { result, _ := p.Handle(context.Background(), request(first)); firstResult <- result }()
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("first rehydrate did not start")
	}
	secondResult := make(chan protocol.Envelope, 1)
	go func() { result, _ := p.Handle(context.Background(), request(second)); secondResult <- result }()
	select {
	case result := <-secondResult:
		if result.Status != http.StatusNotFound {
			t.Fatalf("busy status=%d", result.Status)
		}
	case <-time.After(time.Second):
		t.Fatal("distinct miss did not fail promptly")
	}
	if calls.Load() != 1 {
		t.Fatalf("calls while slot busy=%d", calls.Load())
	}
	p.rehydrateMu.Lock()
	if _, ok := p.rehydrateNegative[strings.Join([]string{"p", "s", "m2", "p2", second.Blob}, "\x00")]; ok {
		t.Fatal("busy key negatively cached")
	}
	if _, ok := p.rehydrateInFlight[strings.Join([]string{"p", "s", "m2", "p2", second.Blob}, "\x00")]; ok {
		t.Fatal("busy key in flight")
	}
	p.rehydrateMu.Unlock()
	close(release)
	select {
	case result := <-firstResult:
		if result.Status != http.StatusOK {
			t.Fatalf("first status=%d", result.Status)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("first blocked")
	}
	result, err := p.Handle(context.Background(), request(second))
	if err != nil || result.Status != http.StatusOK {
		t.Fatalf("retry status=%d err=%v", result.Status, err)
	}
	if calls.Load() != 2 {
		t.Fatalf("final calls=%d", calls.Load())
	}
}

func TestSharedRehydrateDurationUsesOuterDeadlineMargin(t *testing.T) {
	now := time.Unix(100, 0)
	deadline := func(d time.Duration) (context.Context, context.CancelFunc) {
		return context.WithDeadline(context.Background(), now.Add(d))
	}
	if got, ok := sharedRehydrateDuration(context.Background(), now); !ok || got != sharedRehydrateTimeout {
		t.Fatalf("no deadline=%s %v", got, ok)
	}
	ctx1, cancel1 := deadline(2 * time.Minute)
	defer cancel1()
	if got, ok := sharedRehydrateDuration(ctx1, now); !ok || got != sharedRehydrateTimeout {
		t.Fatalf("long deadline=%s %v", got, ok)
	}
	ctx2, cancel2 := deadline(30 * time.Second)
	defer cancel2()
	if got, ok := sharedRehydrateDuration(ctx2, now); !ok || got != 25*time.Second {
		t.Fatalf("short deadline=%s %v", got, ok)
	}
	ctx3, cancel3 := deadline(rehydrateCompletionMargin)
	defer cancel3()
	if got, ok := sharedRehydrateDuration(ctx3, now); ok || got != 0 {
		t.Fatalf("expired admission=%s %v", got, ok)
	}
}

func TestAgentProxyAuthorizedPastRangeDoesNotRehydrate(t *testing.T) {
	store := testStore(t, 4)
	id, n, err := store.PutObject(strings.NewReader("small"))
	if err != nil {
		t.Fatal(err)
	}
	ref := storeRef(id, n, "patch")
	ref.Project, ref.Session, ref.Message, ref.Part = "p", "s", "m", "part"
	if err := store.Bind(ref); err != nil {
		t.Fatal(err)
	}
	removeCachedBlob(t, store, ref)
	calls := 0
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { calls++; http.Error(w, "unexpected", 500) }))
	defer upstream.Close()
	p := &OpencodeProxy{MessageBlobs: store, ResolveBaseURL: func(string) (string, error) { return upstream.URL, nil }}
	res, err := p.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/session/s/message/m/part/part/blob/" + id, Query: "offset=99", ProjectPath: "p"})
	if err != nil || res.Status != http.StatusBadRequest || calls != 0 {
		t.Fatalf("status=%d err=%v calls=%d", res.Status, err, calls)
	}
}

func TestAgentProxyMalformedPrivateShapeIsNotForwardedOrInitialized(t *testing.T) {
	var calls atomic.Int32
	p := &OpencodeProxy{ResolveBaseURL: func(string) (string, error) { calls.Add(1); return "http://invalid", nil }}
	for _, path := range []string{"/session/s/message/m/part/p/blob/not-a-hash", "/session/s/message/m%2Fbad/part/p/blob/" + strings.Repeat("a", 64), "/session/s/message/m/part/p/blob", "/session/s/message/m/part/p/blob/" + strings.Repeat("a", 64) + "/extra"} {
		result, err := p.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: path, ProjectPath: "p"})
		if err != nil || result.Status != http.StatusNotFound {
			t.Fatalf("path=%s status=%d err=%v", path, result.Status, err)
		}
	}
	if calls.Load() != 0 || p.MessageBlobs != nil {
		t.Fatalf("calls=%d store=%v", calls.Load(), p.MessageBlobs)
	}
}

func TestMessageBlobPathPartsUnescapeAndRejectAmbiguousSegments(t *testing.T) {
	id := strings.Repeat("a", 64)
	if parts, ok := messageBlobPathParts("/session/ses_1/message/msg_1/part/part_1/blob/" + id); !ok || parts[1] != "ses_1" {
		t.Fatalf("parts=%v ok=%v", parts, ok)
	}
	if parts, ok := messageBlobPathParts("/session/ses%5F1/message/msg_1/part/part_1/blob/" + id); !ok || parts[1] != "ses_1" {
		t.Fatalf("encoded safe segment=%v ok=%v", parts, ok)
	}
	for _, path := range []string{
		"/session/ses%252F1/message/msg_1/part/part_1/blob/" + id,
		"/session/ses%2F1/message/msg_1/part/part_1/blob/" + id,
		"/session/ses_1/message/msg%00x/part/part_1/blob/" + id,
		"/session/ses_1/message/msg_1/part/part%2Fx/blob/" + id,
		"/session/ses_1/message/msg_1/part/part_1/blob/not-a-hash",
	} {
		if _, ok := messageBlobPathParts(path); ok {
			t.Errorf("accepted ambiguous path %q", path)
		}
	}
}
