package agent

import (
	"context"
	"net/http"
	"net/http/httptest"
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

func waitFor(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if condition() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("condition was not met before timeout")
}
