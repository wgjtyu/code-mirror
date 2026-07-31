package agent

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"code-mirror/packages/protocol"
)

func TestMessagePageCacheCopiesAndUsesAbsoluteTTL(t *testing.T) {
	now := time.Unix(10, 0)
	c := newMessagePageCache()
	c.now = func() time.Time { return now }
	c.ttl = time.Minute
	e := protocol.Envelope{Body: []byte("body"), Headers: map[string]string{"x": "y"}}
	c.put("k", "p", "s", e, nil)
	e.Body[0], e.Headers["x"] = 'X', "changed"
	got, ok := c.get("k", nil)
	if !ok || string(got.Body) != "body" || got.Headers["x"] != "y" {
		t.Fatalf("cached envelope was not isolated: %#v", got)
	}
	now = now.Add(59 * time.Second)
	if _, ok := c.get("k", nil); !ok {
		t.Fatal("cache expired early")
	}
	now = now.Add(2 * time.Second)
	if _, ok := c.get("k", nil); ok {
		t.Fatal("cache TTL slid on hit")
	}
}

func TestMessagePageCacheIdentityAndInvalidation(t *testing.T) {
	c := newMessagePageCache()
	e := protocol.Envelope{Body: []byte("x")}
	type entry struct{ key, project, session string }
	entries := []entry{
		{messagePageCacheKey("http://a", "p", "/session/s/message", "cmTail=1&before=x", 0), "p", "s"},
		{messagePageCacheKey("http://a", "other", "/session/s/message", "cmTail=1&before=x", 0), "other", "s"},
		{messagePageCacheKey("http://a", "p", "/session/other/message", "cmTail=1&before=x", 0), "p", "other"},
		{messagePageCacheKey("http://a", "p", "/session/s/message", "cmTail=2&before=x", 0), "p", "s"},
		{messagePageCacheKey("http://b", "p", "/session/s/message", "cmTail=1&before=x", 0), "p", "s"},
	}
	for i, item := range entries {
		c.put(item.key, item.project, item.session, e, nil)
		if _, ok := c.get(item.key, nil); !ok {
			t.Fatalf("identity %d not retrievable", i)
		}
	}
	if messagePageCacheKey("http://a", "p", "/session/s/message", "before=x&cmTail=1", 0) != entries[0].key {
		t.Fatal("query ordering was not canonicalized")
	}
	c.invalidate("p", "s")
	for i, item := range entries {
		got, ok := c.get(item.key, nil)
		want := item.project != "p" || item.session != "s"
		if ok != want || (ok && string(got.Body) != "x") {
			t.Fatalf("entry %d invalidation=%v want=%v", i, ok, want)
		}
	}
	if messagePageCacheKey("http://a", "p", "/session/s/message", "cmTail=1", 0) == messagePageCacheKey("http://a", "p", "/session/s/message", "cmTail=2", 0) {
		t.Fatal("query identity collided")
	}
}

func TestMessagePageCacheProxyHitAndIsolation(t *testing.T) {
	calls := 0
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		_, _ = w.Write([]byte(`[{"info":{"id":"msg","sessionID":"ses"},"parts":[{"id":"part","text":"hello"}]}]`))
	}))
	defer upstream.Close()
	p := &OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return upstream.URL, nil }}
	request := protocol.Envelope{Method: http.MethodGet, Path: "/session/ses/message", Query: "cmTail=1", ProjectPath: "project"}
	first, err := p.Handle(context.Background(), request)
	if err != nil {
		t.Fatal(err)
	}
	first.Body[0] = '[' + 1
	second, err := p.Handle(context.Background(), request)
	if err != nil || calls != 1 || string(second.Body) != `[{"info":{"id":"msg","sessionID":"ses"},"parts":[{"id":"part","text":"hello"}]}]` {
		t.Fatalf("calls=%d err=%v body=%s", calls, err, second.Body)
	}
}

func TestMessagePageCacheProxyPostInvalidatesSession(t *testing.T) {
	calls := 0
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if r.Method == http.MethodPost {
			_, _ = w.Write([]byte(`{}`))
			return
		}
		_, _ = w.Write([]byte(`[{"info":{"id":"msg","sessionID":"ses"},"parts":[]}]`))
	}))
	defer upstream.Close()
	p := &OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return upstream.URL, nil }}
	get := protocol.Envelope{Method: http.MethodGet, Path: "/session/ses/message", Query: "cmTail=1", ProjectPath: "project"}
	if _, err := p.Handle(context.Background(), get); err != nil {
		t.Fatal(err)
	}
	if _, err := p.Handle(context.Background(), protocol.Envelope{Method: http.MethodPost, Path: "/session/ses/message", ProjectPath: "project"}); err != nil {
		t.Fatal(err)
	}
	if _, err := p.Handle(context.Background(), get); err != nil {
		t.Fatal(err)
	}
	if calls != 3 {
		t.Fatalf("upstream calls=%d, want 3", calls)
	}
}

func TestMessagePageCachePostInvalidatesBeforeMalformedResponse(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost {
			_, _ = w.Write([]byte("{"))
			return
		}
		_, _ = w.Write([]byte(`[{"info":{"id":"msg","sessionID":"ses"},"parts":[]}]`))
	}))
	defer upstream.Close()
	p := &OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return upstream.URL, nil }}
	get := protocol.Envelope{Method: http.MethodGet, Path: "/session/ses/message", Query: "cmTail=1", ProjectPath: "project"}
	if _, err := p.Handle(context.Background(), get); err != nil {
		t.Fatal(err)
	}
	_, _ = p.Handle(context.Background(), protocol.Envelope{Method: http.MethodPost, Path: "/session/ses/message", ProjectPath: "project"})
	key := messagePageCacheKey(upstream.URL, "project", get.Path, get.Query, 0)
	if _, ok := p.pageCache().get(key, nil); ok {
		t.Fatal("cache survived malformed POST response")
	}
}

func TestMessagePageCacheRejectsUnsafeEncodedSessionPath(t *testing.T) {
	calls := 0
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		_, _ = w.Write([]byte(`[{"info":{"id":"msg","sessionID":"ses"},"parts":[]}]`))
	}))
	defer upstream.Close()
	p := &OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return upstream.URL, nil }}
	request := protocol.Envelope{Method: http.MethodGet, Path: "/session/ses%2Fbad/message", Query: "cmTail=1", ProjectPath: "project"}
	for range 2 {
		if _, err := p.Handle(context.Background(), request); err != nil {
			t.Fatal(err)
		}
	}
	if calls != 2 {
		t.Fatalf("upstream calls=%d, want 2", calls)
	}
}

func TestMessagePageCacheClear(t *testing.T) {
	c := newMessagePageCache()
	c.put("k", "p", "s", protocol.Envelope{Body: []byte("x")}, nil)
	c.clear()
	if _, ok := c.get("k", nil); ok {
		t.Fatal("clear left cached entry")
	}
}

func TestMessagePageCacheRejectsFillAfterInvalidation(t *testing.T) {
	c := newMessagePageCache()
	generation := c.generationSnapshot()
	c.clear()
	c.putAtGeneration(generation, "k", "p", "s", protocol.Envelope{Body: []byte("stale")}, nil)
	if _, ok := c.get("k", nil); ok {
		t.Fatal("stale in-flight fill repopulated cache")
	}
}

func TestMessagePageCacheMutationBarrier(t *testing.T) {
	c := newMessagePageCache()
	c.put("target", "project", "session", protocol.Envelope{Body: []byte("cached")}, nil)
	generation := c.generationSnapshot()
	mutation := c.beginMutation("project", "session")
	if _, ok := c.get("target", nil); ok {
		t.Fatal("cache hit was returned during mutation")
	}
	if c.putAtGeneration(generation, "fill", "project", "session", protocol.Envelope{Body: []byte("stale")}, nil) {
		t.Fatal("fill from before mutation was accepted")
	}
	c.mu.Lock()
	c.entries["raced"] = &messagePageCacheEntry{key: "raced", project: "project", session: "session", envelope: protocol.Envelope{Body: []byte("raced")}}
	c.mu.Unlock()
	c.endMutation(mutation)
	if c.mutations != 0 {
		t.Fatal("mutation barrier leaked")
	}
	if _, ok := c.get("raced", nil); ok {
		t.Fatal("fill raced with mutation end survived")
	}
}

func TestMessagePageCacheServeEpochAndDecodedSessionIdentity(t *testing.T) {
	if messageSessionID("/session/ses%5F1/message") != "ses_1" || !safeMessageSegment(messageSessionID("/session/ses%5F1/message")) {
		t.Fatal("session path was not decoded")
	}
	if messageSessionID("/session/bad%2/message") != "" {
		t.Fatal("invalid session escaping was accepted")
	}
	for _, path := range []string{"/session/%2F/message", "/session/%00/message", "/session//message", "/session/" + strings.Repeat("a", 257) + "/message"} {
		if messageSessionID(path) != "" {
			t.Fatalf("unsafe session path was accepted: %q", path)
		}
	}
	first := messagePageCacheKey("base", "project", "/session/s/message", "cmTail=1", 1)
	second := messagePageCacheKey("base", "project", "/session/s/message", "cmTail=1", 2)
	if first == second {
		t.Fatal("serve epoch did not change cache identity")
	}
}

func TestStreamEventsOnceInvalidatesMessagePage(t *testing.T) {
	p := &OpencodeProxy{}
	key := messagePageCacheKey("base", "project", "/session/ses/message", "cmTail=1", 0)
	p.pageCache().put(key, "project", "ses", protocol.Envelope{Body: []byte("page")}, nil)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = w.Write([]byte("event: opencode\ndata: {\"type\":\"message.part.updated\",\"properties\":{\"part\":{\"id\":\"part\",\"sessionID\":\"ses\",\"messageID\":\"msg\"}}}\n\n"))
	}))
	defer server.Close()
	if err := p.streamEventsOnce(context.Background(), server.URL, protocol.Envelope{ProjectPath: "project"}, func(protocol.Envelope) error { return nil }); err != nil {
		t.Fatal(err)
	}
	if _, ok := p.pageCache().get(key, nil); ok {
		t.Fatal("message event did not invalidate cache")
	}
}

func TestStreamEventsOnceClearsCacheOnEmptyEstablishedStream(t *testing.T) {
	p := &OpencodeProxy{}
	key := messagePageCacheKey("base", "project", "/session/ses/message", "cmTail=1", 0)
	p.pageCache().put(key, "project", "ses", protocol.Envelope{Body: []byte("page")}, nil)
	generation := p.pageCache().generationSnapshot()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
	}))
	defer server.Close()
	if err := p.streamEventsOnce(context.Background(), server.URL, protocol.Envelope{ProjectPath: "project"}, func(protocol.Envelope) error { return nil }); err != nil {
		t.Fatal(err)
	}
	if p.pageCache().generationSnapshot() <= generation {
		t.Fatal("established stream did not advance cache generation")
	}
	if _, ok := p.pageCache().get(key, nil); ok {
		t.Fatal("established empty stream did not clear cache")
	}
}

func TestRunEventStreamClearsCacheAfterCleanEOF(t *testing.T) {
	p := &OpencodeProxy{}
	key := messagePageCacheKey("base", "project", "/session/ses/message", "cmTail=1", 0)
	p.pageCache().put(key, "project", "ses", protocol.Envelope{Body: []byte("page")}, nil)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
	}))
	defer server.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	fanoutKey := "clean-eof"
	fanout := p.eventFanoutFor(fanoutKey)
	fanout.mu.Lock()
	fanout.subscribers["sub"] = eventSubscriber{emit: func(protocol.Envelope) error { return nil }}
	fanout.mu.Unlock()
	done := make(chan struct{})
	go func() {
		p.runEventStream(ctx, fanoutKey, 1, server.URL, protocol.Envelope{ProjectPath: "project"}, func(protocol.Envelope) error { return nil })
		close(done)
	}()
	waitFor(t, func() bool { _, ok := p.pageCache().get(key, nil); return !ok })
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("event stream did not stop")
	}
	// The run loop owns this subscriber in the test; remove it before returning.
	p.unsubscribeEvent(fanoutKey, "sub", 1)
}

func TestSubscribeEventsClearsCacheBeforeStreamStarts(t *testing.T) {
	p := &OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return "http://127.0.0.1:1", nil }}
	cache := p.pageCache()
	before := cache.generationSnapshot()
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if err := p.SubscribeEvents(ctx, protocol.Envelope{SubscriptionID: "sub"}, func(protocol.Envelope) error { return nil }); err == nil {
		t.Fatal("subscription unexpectedly acknowledged without an upstream event response")
	}
	if got := cache.generationSnapshot(); got <= before {
		t.Fatalf("generation=%d, want greater than %d", got, before)
	}
}

func TestMessagePageRefsUsesMessageInfoAndFailsClosed(t *testing.T) {
	body := `[{"info":{"id":"msg","sessionID":"ses"},"parts":[{"id":"part","patch":{"type":"code-mirror-message-blob-v1","blobID":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","field":"patch","size":4}}]}]`
	refs, ok := messagePageRefs([]byte(body), "project", "fallback")
	if !ok || len(refs) != 1 || refs[0].Project != "project" || refs[0].Session != "ses" || refs[0].Message != "msg" || refs[0].Part != "part" {
		t.Fatalf("refs=%#v valid=%v", refs, ok)
	}
	bad := []byte(`[{"info":{"id":"msg"},"parts":[{"id":"part","patch":{"type":"code-mirror-message-blob-v1","blobID":"bad","field":"patch","size":4}}]}]`)
	if _, ok := messagePageRefs(bad, "project", "ses"); ok {
		t.Fatal("malformed descriptor was cacheable")
	}
}

func TestMessagePageCacheAllowsEmptyPageWithoutStore(t *testing.T) {
	c := newMessagePageCache()
	c.put("empty", "p", "s", protocol.Envelope{Body: []byte("[]")}, nil)
	if _, ok := c.get("empty", nil); !ok {
		t.Fatal("empty page requires blob store")
	}
}

func TestMessagePageCacheManifestAuthorizationAndEviction(t *testing.T) {
	store := testStore(t, 4)
	data := []byte("blob")
	id := sha256.Sum256(data)
	ref := messageBlobRef{Project: "p", Session: "s", Message: "m", Part: "part", Field: "patch"}
	ref.Blob, ref.Size = hex.EncodeToString(id[:]), int64(len(data))
	if _, _, err := store.Put(bytes.NewReader(data), ref); err != nil {
		t.Fatal(err)
	}
	c := newMessagePageCache()
	c.put("k", "p", "s", protocol.Envelope{Body: []byte("page")}, []messageBlobRef{ref})
	if _, ok := c.get("k", store); !ok {
		t.Fatal("authorized manifest did not hit")
	}
	if err := os.Remove(filepath.Join(store.root, "objects", ref.Blob)); err != nil {
		t.Fatal(err)
	}
	if _, ok := c.get("k", store); !ok {
		t.Fatal("object eviction invalidated authorized manifest")
	}
	store.mu.Lock()
	delete(store.refs, tupleKey(ref))
	store.mu.Unlock()
	if _, ok := c.get("k", store); ok {
		t.Fatal("missing authorization ref still hit")
	}
	if err := os.Remove(filepath.Join(store.root, "refs", refFile(ref))); err != nil {
		t.Fatal(err)
	}
}

func TestMessagePageCacheBoundsAndDuplicateFields(t *testing.T) {
	c := newMessagePageCache()
	c.maxItems = 2
	for i := 0; i < 3; i++ {
		c.put(string(rune('a'+i)), "p", "s", protocol.Envelope{Body: []byte("x")}, nil)
	}
	if len(c.entries) != 2 {
		t.Fatalf("items=%d", len(c.entries))
	}
	c.maxBytes = 1
	c.put("large", "p", "s", protocol.Envelope{Body: []byte("xx")}, nil)
	if len(c.entries) != 0 {
		t.Fatalf("bytes=%d entries=%d", c.bytes, len(c.entries))
	}
	body := `[{"info":{"id":"m","sessionID":"s"},"parts":[{"id":"p","patch":{"type":"code-mirror-message-blob-v1","blobID":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","field":"patch","size":4,"other":{"type":"code-mirror-message-blob-v1","blobID":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","field":"diff","size":4}}}]}]`
	refs, ok := messagePageRefs([]byte(body), "project", "s")
	if !ok || len(refs) != 2 {
		t.Fatalf("duplicate descriptors refs=%d valid=%v", len(refs), ok)
	}
	if _, ok := messagePageRefs([]byte(`[{"parts":[{"id":"p","patch":{"type":"code-mirror-message-blob-v1","blobID":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","field":"patch","size":1.5}}]}]`), "p", "s"); ok {
		t.Fatal("fractional size accepted")
	}
}
