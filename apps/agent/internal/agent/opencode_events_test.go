package agent

import (
	"context"
	"encoding/base64"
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
	"go.uber.org/zap"
	"go.uber.org/zap/zapcore"
	"go.uber.org/zap/zaptest/observer"
)

func TestEventFanoutOldSubscriptionCancellationDoesNotRemoveReplacement(t *testing.T) {
	p := &OpencodeProxy{}
	key := "events"
	fanout := p.eventFanoutFor(key)
	old := eventSubscriber{token: 1}
	newSubscriber := eventSubscriber{token: 2}
	fanout.mu.Lock()
	fanout.subscribers["same"] = old
	fanout.subscribers["same"] = newSubscriber
	fanout.mu.Unlock()
	p.unsubscribeEvent(key, "same", old.token)
	fanout.mu.Lock()
	got, ok := fanout.subscribers["same"]
	fanout.mu.Unlock()
	if !ok || got.token != newSubscriber.token {
		t.Fatal("old cancellation removed replacement subscriber")
	}
}

func TestBroadcastEventSequencesAndClonesSubscriberHeaders(t *testing.T) {
	p := &OpencodeProxy{}
	key := "events"
	first := make(chan protocol.Envelope, 2)
	second := make(chan protocol.Envelope, 2)
	fanout := p.eventFanoutFor(key)
	fanout.mu.Lock()
	fanout.subscribers["first"] = eventSubscriber{emit: func(event protocol.Envelope) error { first <- event; return nil }}
	fanout.subscribers["second"] = eventSubscriber{emit: func(event protocol.Envelope) error { second <- event; return nil }}
	fanout.mu.Unlock()

	input := protocol.Envelope{Headers: map[string]string{"X-Source": "one"}}
	if err := p.broadcastEvent(key, input); err != nil {
		t.Fatal(err)
	}
	firstEvent, secondEvent := <-first, <-second
	if firstEvent.Headers[protocol.OpencodeEventSequenceHeader] != "1" || secondEvent.Headers[protocol.OpencodeEventSequenceHeader] != "1" {
		t.Fatalf("first event sequences = %q, %q", firstEvent.Headers[protocol.OpencodeEventSequenceHeader], secondEvent.Headers[protocol.OpencodeEventSequenceHeader])
	}
	if firstEvent.Headers[protocol.OpencodeEventEpochHeader] == "" || firstEvent.Headers[protocol.OpencodeEventEpochHeader] != secondEvent.Headers[protocol.OpencodeEventEpochHeader] {
		t.Fatalf("fanout epochs = %q, %q", firstEvent.Headers[protocol.OpencodeEventEpochHeader], secondEvent.Headers[protocol.OpencodeEventEpochHeader])
	}
	if _, err := base64.RawURLEncoding.DecodeString(firstEvent.Headers[protocol.OpencodeEventEpochHeader]); err != nil {
		t.Fatalf("fanout epoch is not base64url: %v", err)
	}
	firstEvent.Headers["X-Source"] = "changed"
	if secondEvent.Headers["X-Source"] != "one" || input.Headers[protocol.OpencodeEventSequenceHeader] != "" {
		t.Fatalf("event headers were aliased: %#v %#v", secondEvent.Headers, input.Headers)
	}
	if err := p.broadcastEvent(key, protocol.Envelope{}); err != nil {
		t.Fatal(err)
	}
	if event := <-first; event.Headers[protocol.OpencodeEventSequenceHeader] != "2" || event.Headers[protocol.OpencodeEventEpochHeader] != firstEvent.Headers[protocol.OpencodeEventEpochHeader] {
		t.Fatalf("second sequence = %q", event.Headers[protocol.OpencodeEventSequenceHeader])
	}
}

func TestBroadcastReleasesSnapshotBarrierBeforeSubscriberIO(t *testing.T) {
	p := &OpencodeProxy{}
	key := "events"
	started := make(chan struct{})
	release := make(chan struct{})
	fanout := p.eventFanoutFor(key)
	fanout.mu.Lock()
	fanout.subscribers["blocked"] = eventSubscriber{emit: func(protocol.Envelope) error {
		close(started)
		<-release
		return nil
	}}
	fanout.mu.Unlock()
	done := make(chan struct{})
	go func() { _ = p.broadcastEvent(key, protocol.Envelope{}); close(done) }()
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("subscriber was not invoked")
	}
	acquired := make(chan struct{})
	go func() { fanout.barrier.Lock(); fanout.barrier.Unlock(); close(acquired) }()
	select {
	case <-acquired:
	case <-time.After(time.Second):
		t.Fatal("blocked subscriber I/O held the snapshot barrier")
	}
	close(release)
	<-done
}

func TestRealtimeSnapshotIsAnEventCursorBarrier(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/session/ses_snapshot/message" {
			t.Fatalf("unexpected path %q", r.URL.Path)
		}
		close(started)
		<-release
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte("[]"))
	}))
	defer opencode.Close()
	workspace := t.TempDir()
	manager := NewOpencodeManager(Config{WorkspaceRoots: []string{workspace}})
	setServeInstanceForTest(t, manager, workspace, opencode.URL)
	proxy := OpencodeProxy{Manager: manager}
	key := opencode.URL + "/global/event"
	if err := proxy.broadcastEvent(key, protocol.Envelope{}); err != nil {
		t.Fatal(err)
	}
	result := make(chan protocol.Envelope, 1)
	go func() {
		response, err := proxy.Handle(context.Background(), protocol.Envelope{
			Method: http.MethodGet, Path: "/session/ses_snapshot/message", ProjectPath: workspace,
			Headers: map[string]string{protocol.RealtimeSnapshotHeader: "true"},
		})
		if err != nil {
			t.Errorf("snapshot: %v", err)
		}
		result <- response
	}()
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("snapshot did not reach upstream")
	}
	delivered := make(chan struct{})
	go func() {
		_ = proxy.broadcastEvent(key, protocol.Envelope{})
		close(delivered)
	}()
	select {
	case <-delivered:
		t.Fatal("event crossed active snapshot barrier")
	case <-time.After(50 * time.Millisecond):
	}
	close(release)
	response := <-result
	if response.Headers[protocol.OpencodeEventSequenceHeader] != "1" || response.Headers[protocol.OpencodeEventEpochHeader] == "" {
		t.Fatalf("snapshot boundary headers = %#v", response.Headers)
	}
	select {
	case <-delivered:
	case <-time.After(time.Second):
		t.Fatal("event remained blocked after snapshot")
	}
	fanout := proxy.eventFanoutFor(key)
	fanout.mu.Lock()
	sequence := fanout.nextEventSequence
	fanout.mu.Unlock()
	if sequence != 2 {
		t.Fatalf("event after snapshot sequence = %d, want 2", sequence)
	}
}

func TestEventFanoutOldStreamStopDoesNotClearNewOwnership(t *testing.T) {
	p := &OpencodeProxy{}
	fanout := p.eventFanoutFor("events")
	fanout.mu.Lock()
	fanout.running = true
	fanout.streamGeneration = 2
	fanout.cancel = func() {}
	fanout.mu.Unlock()
	p.markEventStreamStopped("events", 1)
	fanout.mu.Lock()
	running, cancel := fanout.running, fanout.cancel
	fanout.mu.Unlock()
	if !running || cancel == nil {
		t.Fatal("old stream stop cleared newer stream ownership")
	}
}

func TestSubscribeEventsFansOutSingleUpstreamStream(t *testing.T) {
	var upstreamRequests int32
	allowSend := make(chan struct{})
	release := make(chan struct{})
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/global/event" {
			t.Fatalf("unexpected path %q", r.URL.Path)
		}
		atomic.AddInt32(&upstreamRequests, 1)
		flusher, ok := w.(http.Flusher)
		if !ok {
			t.Fatal("response writer does not flush")
		}
		w.Header().Set("Content-Type", "text/event-stream")
		flusher.Flush()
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

	workspace := t.TempDir()
	manager := NewOpencodeManager(Config{WorkspaceRoots: []string{workspace}})
	setServeInstanceForTest(t, manager, workspace, opencode.URL)
	proxy := OpencodeProxy{Manager: manager}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	firstEvents := make(chan protocol.Envelope, 1)
	secondEvents := make(chan protocol.Envelope, 1)
	if err := proxy.SubscribeEvents(ctx, protocol.Envelope{SubscriptionID: "sub_1", ProjectPath: filepath.Join(workspace, "first"), Path: "/event"}, func(event protocol.Envelope) error {
		firstEvents <- event
		return nil
	}); err != nil {
		t.Fatalf("first subscribe: %v", err)
	}
	if err := proxy.SubscribeEvents(ctx, protocol.Envelope{SubscriptionID: "sub_2", ProjectPath: filepath.Join(workspace, "second"), Path: "/event"}, func(event protocol.Envelope) error {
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
		t.Fatalf("expected one upstream /global/event request, got %d", got)
	}
}

func TestSubscribeEventsUsesGlobalEventForDeviceSubscription(t *testing.T) {
	var requests int32
	allowSend := make(chan struct{})
	release := make(chan struct{})
	workspace := t.TempDir()
	project := filepath.Join(workspace, "project")
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/global/event" {
			t.Fatalf("unexpected path %q", r.URL.Path)
		}
		atomic.AddInt32(&requests, 1)
		flusher, ok := w.(http.Flusher)
		if !ok {
			t.Fatal("response writer does not flush")
		}
		w.Header().Set("Content-Type", "text/event-stream")
		flusher.Flush()
		select {
		case <-allowSend:
		case <-release:
			return
		}
		_, _ = w.Write([]byte("event: opencode\ndata: {\"directory\":\"" + project + "\",\"project\":\"proj_global\",\"payload\":{\"type\":\"session.status\",\"properties\":{\"sessionID\":\"ses_global\",\"status\":{\"type\":\"idle\"}}}}\n\n"))
		flusher.Flush()
		<-release
	}))
	defer func() {
		close(release)
		opencode.Close()
	}()

	manager := NewOpencodeManager(Config{WorkspaceRoots: []string{workspace}})
	setServeInstanceForTest(t, manager, workspace, opencode.URL)
	proxy := OpencodeProxy{Manager: manager}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	events := make(chan protocol.Envelope, 1)
	if err := proxy.SubscribeEvents(ctx, protocol.Envelope{SubscriptionID: "sub_device", Path: "/event"}, func(event protocol.Envelope) error {
		events <- event
		return nil
	}); err != nil {
		t.Fatalf("subscribe global events: %v", err)
	}
	waitFor(t, func() bool { return atomic.LoadInt32(&requests) == 1 })
	close(allowSend)

	select {
	case event := <-events:
		if event.ProjectPath != project {
			t.Fatalf("expected wrapped event project path %q, got %#v", project, event)
		}
		if event.ProjectID != "proj_global" {
			t.Fatalf("expected wrapped event project id, got %#v", event)
		}
		if string(event.Body) != `{"directory":"`+project+`","project":"proj_global","payload":{"type":"session.status","properties":{"sessionID":"ses_global","status":{"type":"idle"}}}}` {
			t.Fatalf("unexpected global event %#v", event)
		}
	case <-time.After(time.Second):
		t.Fatal("expected event from global event stream")
	}
}

func TestOpencodeEventDebugReadsWrappedGlobalEvent(t *testing.T) {
	debug := opencodeEventDebug([]byte(`{"directory":"/workspace/project","payload":{"type":"message.part.updated","properties":{"part":{"id":"prt_123","sessionID":"ses_123","messageID":"msg_123"}}}}`))

	if debug.EventType != "message.part.updated" || debug.SessionID != "ses_123" || debug.MessageID != "msg_123" || debug.PartID != "prt_123" {
		t.Fatalf("unexpected debug info %#v", debug)
	}
	if !debug.HasPartSessionID || !debug.HasPartMessageID {
		t.Fatalf("expected part id flags, got %#v", debug)
	}
}

func TestSubscribeEventsLogsGlobalEventSubscriptionStart(t *testing.T) {
	var requests int32
	release := make(chan struct{})
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/global/event" {
			t.Fatalf("unexpected path %q", r.URL.Path)
		}
		atomic.AddInt32(&requests, 1)
		w.Header().Set("Content-Type", "text/event-stream")
		if flusher, ok := w.(http.Flusher); ok {
			flusher.Flush()
		}
		<-release
	}))
	defer func() {
		close(release)
		opencode.Close()
	}()

	observedCore, logs := observer.New(zapcore.InfoLevel)
	previousLogger := zap.L()
	zap.ReplaceGlobals(zap.New(observedCore))
	defer zap.ReplaceGlobals(previousLogger)

	workspace := t.TempDir()
	manager := NewOpencodeManager(Config{WorkspaceRoots: []string{workspace}})
	setServeInstanceForTest(t, manager, workspace, opencode.URL)
	proxy := OpencodeProxy{Manager: manager}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	if err := proxy.SubscribeEvents(ctx, protocol.Envelope{SubscriptionID: "sub_log", ProjectPath: filepath.Join(workspace, "wffrontend"), Path: "/event"}, func(event protocol.Envelope) error {
		return nil
	}); err != nil {
		t.Fatalf("subscribe events: %v", err)
	}
	waitFor(t, func() bool { return atomic.LoadInt32(&requests) == 1 })

	entries := logs.FilterMessage("opencode event subscription started").All()
	if len(entries) != 1 {
		t.Fatalf("expected one subscription start log, got %d", len(entries))
	}
	contextMap := entries[0].ContextMap()
	if contextMap["targetURL"] != opencode.URL+"/global/event" {
		t.Fatalf("unexpected targetURL %v", contextMap["targetURL"])
	}
	if contextMap["baseURL"] != opencode.URL {
		t.Fatalf("unexpected baseURL %v", contextMap["baseURL"])
	}
	if contextMap["subscriptionID"] != "sub_log" {
		t.Fatalf("unexpected subscriptionID %v", contextMap["subscriptionID"])
	}
	if contextMap["requestDirectory"] != filepath.Join(workspace, "wffrontend") {
		t.Fatalf("unexpected requestDirectory %v", contextMap["requestDirectory"])
	}
	if contextMap["globalEvent"] != true {
		t.Fatalf("expected globalEvent=true, got %v", contextMap["globalEvent"])
	}
}

func TestSubscribeEventsRetriesInitialStreamFailure(t *testing.T) {
	var requests int32
	allowSend := make(chan struct{})
	release := make(chan struct{})
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/global/event" {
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
		flusher.Flush()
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

	workspace := t.TempDir()
	manager := NewOpencodeManager(Config{WorkspaceRoots: []string{workspace}})
	setServeInstanceForTest(t, manager, workspace, opencode.URL)
	proxy := OpencodeProxy{Manager: manager}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	events := make(chan protocol.Envelope, 1)
	if err := proxy.SubscribeEvents(ctx, protocol.Envelope{SubscriptionID: "sub_retry", ProjectPath: filepath.Join(workspace, "project"), Path: "/event"}, func(event protocol.Envelope) error {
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
		flusher.Flush()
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
	manager.restored[serveRoot] = restoredProcess{PID: port}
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
