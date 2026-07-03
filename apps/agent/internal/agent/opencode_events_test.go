package agent

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"code-mirror/packages/protocol"
)

func TestSubscribeEventsFansOutSingleUpstreamStream(t *testing.T) {
	var upstreamRequests int32
	allowSend := make(chan struct{})
	release := make(chan struct{})
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/event" {
			t.Fatalf("unexpected path %q", r.URL.Path)
		}
		atomic.AddInt32(&upstreamRequests, 1)
		flusher, ok := w.(http.Flusher)
		if !ok {
			t.Fatal("response writer does not flush")
		}
		w.Header().Set("Content-Type", "text/event-stream")
		select {
		case <-allowSend:
		case <-release:
			return
		}
		_, _ = w.Write([]byte("event: opencode\ndata: {\"type\":\"session.status\",\"sessionID\":\"ses_123\",\"status\":\"idle\"}\n\n"))
		flusher.Flush()
		<-release
	}))
	defer func() {
		close(release)
		opencode.Close()
	}()

	proxy := OpencodeProxy{ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	firstEvents := make(chan protocol.Envelope, 1)
	secondEvents := make(chan protocol.Envelope, 1)
	if err := proxy.SubscribeEvents(ctx, protocol.Envelope{SubscriptionID: "sub_1", ProjectPath: "/workspace/project", Path: "/event"}, func(event protocol.Envelope) error {
		firstEvents <- event
		return nil
	}); err != nil {
		t.Fatalf("first subscribe: %v", err)
	}
	if err := proxy.SubscribeEvents(ctx, protocol.Envelope{SubscriptionID: "sub_2", ProjectPath: "/workspace/project", Path: "/event"}, func(event protocol.Envelope) error {
		secondEvents <- event
		return nil
	}); err != nil {
		t.Fatalf("second subscribe: %v", err)
	}

	waitFor(t, func() bool { return atomic.LoadInt32(&upstreamRequests) == 1 })
	close(allowSend)

	select {
	case <-firstEvents:
	case <-time.After(time.Second):
		t.Fatal("first subscriber did not receive event")
	}
	select {
	case <-secondEvents:
	case <-time.After(time.Second):
		t.Fatal("second subscriber did not receive event")
	}
	if got := atomic.LoadInt32(&upstreamRequests); got != 1 {
		t.Fatalf("expected one upstream /event request, got %d", got)
	}
}

func TestSubscribeEventsUsesSeparateUpstreamStreamsPerProject(t *testing.T) {
	var firstRequests int32
	var secondRequests int32
	firstAllowSend := make(chan struct{})
	secondAllowSend := make(chan struct{})
	release := make(chan struct{})
	firstOpencode := newEventTestServer(t, &firstRequests, "ses_first", firstAllowSend, release)
	secondOpencode := newEventTestServer(t, &secondRequests, "ses_second", secondAllowSend, release)
	defer func() {
		close(release)
		firstOpencode.Close()
		secondOpencode.Close()
	}()

	proxy := OpencodeProxy{ResolveBaseURL: func(projectPath string) (string, error) {
		if projectPath == "/workspace/first" {
			return firstOpencode.URL, nil
		}
		return secondOpencode.URL, nil
	}}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	firstEvents := make(chan protocol.Envelope, 1)
	secondEvents := make(chan protocol.Envelope, 1)
	if err := proxy.SubscribeEvents(ctx, protocol.Envelope{SubscriptionID: "sub_first", ProjectPath: "/workspace/first", Path: "/event"}, func(event protocol.Envelope) error {
		firstEvents <- event
		return nil
	}); err != nil {
		t.Fatalf("first subscribe: %v", err)
	}
	if err := proxy.SubscribeEvents(ctx, protocol.Envelope{SubscriptionID: "sub_second", ProjectPath: "/workspace/second", Path: "/event"}, func(event protocol.Envelope) error {
		secondEvents <- event
		return nil
	}); err != nil {
		t.Fatalf("second subscribe: %v", err)
	}

	waitFor(t, func() bool {
		return atomic.LoadInt32(&firstRequests) == 1 && atomic.LoadInt32(&secondRequests) == 1
	})
	close(firstAllowSend)
	select {
	case event := <-firstEvents:
		if string(event.Body) != `{"type":"session.status","sessionID":"ses_first","status":"idle"}` {
			t.Fatalf("unexpected first event body %s", event.Body)
		}
	case <-time.After(time.Second):
		t.Fatal("first subscriber did not receive event")
	}
	select {
	case event := <-secondEvents:
		t.Fatalf("second subscriber received first project event: %#v", event)
	default:
	}

	close(secondAllowSend)
	select {
	case event := <-secondEvents:
		if string(event.Body) != `{"type":"session.status","sessionID":"ses_second","status":"idle"}` {
			t.Fatalf("unexpected second event body %s", event.Body)
		}
	case <-time.After(time.Second):
		t.Fatal("second subscriber did not receive event")
	}
}

func TestSubscribeEventsMergesRunningProjectServes(t *testing.T) {
	var firstRequests int32
	var secondRequests int32
	firstAllowSend := make(chan struct{})
	secondAllowSend := make(chan struct{})
	release := make(chan struct{})
	firstOpencode := newEventTestServer(t, &firstRequests, "ses_first", firstAllowSend, release)
	secondOpencode := newEventTestServer(t, &secondRequests, "ses_second", secondAllowSend, release)
	defer func() {
		close(release)
		firstOpencode.Close()
		secondOpencode.Close()
	}()

	workspace := t.TempDir()
	firstProject := filepath.Join(workspace, "first")
	secondProject := filepath.Join(workspace, "second")
	manager := NewOpencodeManager(Config{WorkspaceRoots: []string{workspace}})
	setServeInstanceForTest(t, manager, firstProject, firstOpencode.URL)
	setServeInstanceForTest(t, manager, secondProject, secondOpencode.URL)
	proxy := OpencodeProxy{Manager: manager}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	events := make(chan protocol.Envelope, 2)
	if err := proxy.SubscribeEvents(ctx, protocol.Envelope{SubscriptionID: "sub_device", Path: "/event"}, func(event protocol.Envelope) error {
		events <- event
		return nil
	}); err != nil {
		t.Fatalf("subscribe merged events: %v", err)
	}
	waitFor(t, func() bool {
		return atomic.LoadInt32(&firstRequests) == 1 && atomic.LoadInt32(&secondRequests) == 1
	})
	close(firstAllowSend)
	close(secondAllowSend)

	seen := map[string]protocol.Envelope{}
	for len(seen) < 2 {
		select {
		case event := <-events:
			seen[event.ProjectPath] = event
		case <-time.After(time.Second):
			t.Fatalf("expected merged events from both projects, got %#v", seen)
		}
	}
	if string(seen[firstProject].Body) != `{"type":"session.status","sessionID":"ses_first","status":"idle"}` || seen[firstProject].ProjectID != "proj_first" {
		t.Fatalf("unexpected first project event %#v", seen[firstProject])
	}
	if string(seen[secondProject].Body) != `{"type":"session.status","sessionID":"ses_second","status":"idle"}` || seen[secondProject].ProjectID != "proj_second" {
		t.Fatalf("unexpected second project event %#v", seen[secondProject])
	}
}

func TestSubscribeEventsMergesProjectServesAddedAfterSubscribe(t *testing.T) {
	var requests int32
	allowSend := make(chan struct{})
	release := make(chan struct{})
	opencode := newEventTestServer(t, &requests, "ses_late", allowSend, release)
	defer func() {
		close(release)
		opencode.Close()
	}()

	workspace := t.TempDir()
	project := filepath.Join(workspace, "late")
	manager := NewOpencodeManager(Config{WorkspaceRoots: []string{workspace}})
	proxy := OpencodeProxy{Manager: manager}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	events := make(chan protocol.Envelope, 1)
	if err := proxy.SubscribeEvents(ctx, protocol.Envelope{SubscriptionID: "sub_device", Path: "/event"}, func(event protocol.Envelope) error {
		events <- event
		return nil
	}); err != nil {
		t.Fatalf("subscribe merged events: %v", err)
	}
	setServeInstanceForTest(t, manager, project, opencode.URL)
	waitFor(t, func() bool { return atomic.LoadInt32(&requests) == 1 })
	close(allowSend)

	select {
	case event := <-events:
		if event.ProjectPath != project || event.ProjectID != "proj_late" {
			t.Fatalf("expected late project event, got %#v", event)
		}
	case <-time.After(time.Second):
		t.Fatal("expected event from late project serve")
	}
}

func TestSubscribeEventsRetriesInitialStreamFailure(t *testing.T) {
	var requests int32
	allowSend := make(chan struct{})
	release := make(chan struct{})
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/event" {
			t.Fatalf("unexpected path %q", r.URL.Path)
		}
		attempt := atomic.AddInt32(&requests, 1)
		if attempt == 1 {
			http.Error(w, "serve not ready", http.StatusServiceUnavailable)
			return
		}
		flusher, ok := w.(http.Flusher)
		if !ok {
			t.Fatal("response writer does not flush")
		}
		w.Header().Set("Content-Type", "text/event-stream")
		select {
		case <-allowSend:
		case <-release:
			return
		}
		_, _ = w.Write([]byte("event: opencode\ndata: {\"type\":\"session.status\",\"sessionID\":\"ses_retry\",\"status\":\"idle\"}\n\n"))
		flusher.Flush()
		<-release
	}))
	defer func() {
		close(release)
		opencode.Close()
	}()

	proxy := OpencodeProxy{ResolveBaseURL: func(projectPath string) (string, error) { return opencode.URL, nil }}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	events := make(chan protocol.Envelope, 1)
	if err := proxy.SubscribeEvents(ctx, protocol.Envelope{SubscriptionID: "sub_retry", ProjectPath: "/workspace/project", Path: "/event"}, func(event protocol.Envelope) error {
		events <- event
		return nil
	}); err != nil {
		t.Fatalf("subscribe events: %v", err)
	}
	waitFor(t, func() bool { return atomic.LoadInt32(&requests) >= 2 })
	close(allowSend)

	select {
	case event := <-events:
		if string(event.Body) != `{"type":"session.status","sessionID":"ses_retry","status":"idle"}` {
			t.Fatalf("unexpected event body %s", event.Body)
		}
	case <-time.After(time.Second):
		t.Fatal("subscriber did not receive event after retry")
	}
}

func newEventTestServer(t *testing.T, requestCount *int32, sessionID string, allowSend <-chan struct{}, release <-chan struct{}) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/event" {
			t.Fatalf("unexpected path %q", r.URL.Path)
		}
		atomic.AddInt32(requestCount, 1)
		flusher, ok := w.(http.Flusher)
		if !ok {
			t.Fatal("response writer does not flush")
		}
		w.Header().Set("Content-Type", "text/event-stream")
		select {
		case <-allowSend:
		case <-release:
			return
		}
		_, _ = w.Write([]byte("event: opencode\ndata: {\"type\":\"session.status\",\"sessionID\":\"" + sessionID + "\",\"status\":\"idle\"}\n\n"))
		flusher.Flush()
		<-release
	}))
}

func setServeInstanceForTest(t *testing.T, manager *OpencodeManager, serveRoot string, rawURL string) {
	t.Helper()
	parsed, err := url.Parse(rawURL)
	if err != nil {
		t.Fatalf("parse server url: %v", err)
	}
	host, portText, err := net.SplitHostPort(parsed.Host)
	if err != nil {
		t.Fatalf("split host port: %v", err)
	}
	port, err := strconv.Atoi(portText)
	if err != nil {
		t.Fatalf("parse port: %v", err)
	}
	manager.mu.Lock()
	projectID := "proj_" + filepath.Base(serveRoot)
	manager.projectIDsByPath[serveRoot] = projectID
	manager.serves[serveRoot] = &ServeInstance{ServeRoot: serveRoot, Host: host, Port: port, ProjectID: projectID}
	manager.restored[serveRoot] = port
	manager.mu.Unlock()
	manager.notifyServeChange()
}

func waitFor(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if condition() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("condition was not met before timeout")
}
