package agent

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"code-mirror/packages/protocol"
)

func TestPiSubscribeEventsAcknowledgesAndCleansUp(t *testing.T) {
	runtime := newTestRuntime(t, Config{PiBridgePath: piFakeBridgeScript(t), PiNodePath: "node"})
	if err := runtime.Start(context.Background()); err != nil {
		t.Fatalf("start runtime: %v", err)
	}
	defer runtime.Stop()

	ctx, cancel := context.WithCancel(context.Background())
	received := make(chan protocol.Envelope, 2)
	request := protocol.Envelope{Method: http.MethodGet, Path: "/event", SubscriptionID: "pi-sub", Target: protocol.RouteTargetPi}
	returned := make(chan error, 1)
	go func() {
		returned <- runtime.SubscribeEvents(ctx, request, func(event protocol.Envelope) error {
			received <- event
			return nil
		})
	}()
	select {
	case err := <-returned:
		if err != nil {
			t.Fatalf("subscribe: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("Pi event subscription did not return for tunnel acknowledgement")
	}
	select {
	case event := <-received:
		if event.Event != "pi-approval-index" {
			t.Fatal("first Pi event was not the approval index snapshot")
		}
		var index protocol.PiApprovalIndexEvent
		if err := json.Unmarshal(event.Body, &index); err != nil || len(index.Refs) != 0 {
			t.Fatal("initial approval index snapshot was invalid")
		}
	case <-time.After(time.Second):
		t.Fatal("Pi event subscriber did not receive initial approval index snapshot")
	}

	tokens := int64(1234)
	body, _ := json.Marshal(protocol.PiChatEvent{
		Type: "chat.replaced", SessionID: "native", Cwd: "/work/project", Epoch: "abcdefghijklmnop", Sequence: 1,
		Status:       "idle",
		Messages:     []protocol.PiChatMessage{{ID: "pim_1", Role: "assistant", Text: "hello", CreatedAt: "2026-01-01T00:00:00Z"}},
		ContextUsage: &protocol.PiContextUsage{Tokens: &tokens, ContextWindow: 200_000},
	})
	runtime.broadcastEvent(piFrame{Kind: "event", Event: "pi", Body: body}, runtime.procGen)
	select {
	case event := <-received:
		if event.Event != "pi" || event.ProjectPath != "/work/project" || string(event.Body) != string(body) {
			t.Fatalf("unexpected event: %#v", event)
		}
	case <-time.After(time.Second):
		t.Fatal("Pi event subscriber did not receive event")
	}

	statusBody, _ := json.Marshal(protocol.PiSessionStatusIndexEvent{
		Type: protocol.PiSessionStatusIndexEventReplaced, Epoch: "abcdefghijklmnop", Sequence: 1,
		Refs: []protocol.PiSessionStatusIndexRef{
			{SessionID: "native", Cwd: "/work/project", Status: "busy"},
			{SessionID: "native", Cwd: "/work/other", Status: "idle"},
		},
	})
	statusFrameBody, _ := json.Marshal(map[string]any{"kind": "event", "event": "pi-session-status-index", "body": json.RawMessage(statusBody)})
	statusFrame, err := decodeFrameStrict(statusFrameBody)
	if err != nil {
		t.Fatalf("decode Pi status frame: %v", err)
	}
	runtime.broadcastEvent(statusFrame, runtime.procGen)
	select {
	case event := <-received:
		if event.Event != "pi-session-status-index" || string(event.Body) != string(statusBody) {
			t.Fatalf("unexpected status event: %#v", event)
		}
	case <-time.After(time.Second):
		t.Fatal("Pi event subscriber did not receive status index")
	}

	resetFrame, err := decodeFrameStrict([]byte(`{"kind":"event","event":"pi.reset","body":{}}`))
	if err != nil {
		t.Fatalf("decode Pi reset frame: %v", err)
	}
	runtime.broadcastEvent(resetFrame, runtime.procGen)
	select {
	case event := <-received:
		if event.Event != "pi.reset" {
			t.Fatalf("unexpected reset event: %#v", event)
		}
	case <-time.After(time.Second):
		t.Fatal("Pi event subscriber did not receive reset")
	}

	cancel()
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		runtime.mu.Lock()
		_, exists := runtime.eventSubscribers[request.SubscriptionID]
		runtime.mu.Unlock()
		if !exists {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("Pi event subscriber was not removed after cancellation")
}

func TestPiInvalidStatusIndexResetsSubscribers(t *testing.T) {
	runtime := newTestRuntime(t, Config{})
	reset := make(chan struct{}, 1)
	runtime.mu.Lock()
	runtime.procGen = 1
	runtime.eventSubscribers["test"] = piEventSubscriber{reset: reset}
	runtime.setStateLocked(PiStateReady, PiErrNone)
	runtime.mu.Unlock()

	runtime.broadcastEvent(piFrame{
		Kind:  "event",
		Event: "pi-session-status-index",
		Body:  []byte(`{"type":"session-status-index.replaced","epoch":"abcdefghijklmnop","sequence":1,"refs":[{"sessionId":"invalid id","cwd":"/work/project","status":"busy"}]}`),
	}, 1)

	select {
	case <-reset:
	case <-time.After(time.Second):
		t.Fatal("invalid Pi status index did not reset subscribers")
	}
}

func TestPiResetRejectsNullBody(t *testing.T) {
	runtime := newTestRuntime(t, Config{})
	reset := make(chan struct{}, 1)
	runtime.mu.Lock()
	runtime.procGen = 1
	runtime.eventSubscribers["test"] = piEventSubscriber{reset: reset}
	runtime.setStateLocked(PiStateReady, PiErrNone)
	runtime.mu.Unlock()

	frame, err := decodeFrameStrict([]byte(`{"kind":"event","event":"pi.reset","body":null}`))
	if err != nil {
		t.Fatalf("decode Pi reset frame: %v", err)
	}
	runtime.broadcastEvent(frame, 1)

	select {
	case <-reset:
		t.Fatal("Pi reset accepted a null body")
	default:
	}
}

func TestPiEventBackpressureDoesNotBlockSidecarReadLoop(t *testing.T) {
	runtime := newTestRuntime(t, Config{PiBridgePath: piFakeBridgeScript(t), PiNodePath: "node"})
	if err := runtime.Start(context.Background()); err != nil {
		t.Fatalf("start runtime: %v", err)
	}
	defer runtime.Stop()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	started := make(chan struct{})
	release := make(chan struct{})
	request := protocol.Envelope{Method: http.MethodGet, Path: "/event", SubscriptionID: "pi-slow", Target: protocol.RouteTargetPi}
	if err := runtime.SubscribeEvents(ctx, request, func(protocol.Envelope) error {
		select {
		case <-started:
		default:
			close(started)
		}
		<-release
		return nil
	}); err != nil {
		t.Fatalf("subscribe: %v", err)
	}
	defer close(release)
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("initial snapshot did not start subscriber")
	}

	makeBody := func(sequence uint64) json.RawMessage {
		body, _ := json.Marshal(protocol.PiChatEvent{
			Type: "chat.replaced", SessionID: "native", Epoch: "abcdefghijklmnop", Sequence: sequence, Status: "busy",
			Messages: []protocol.PiChatMessage{{ID: "pim_1", Role: "assistant", Text: "hello", CreatedAt: "2026-01-01T00:00:00Z"}},
		})
		return body
	}
	runtime.broadcastEvent(piFrame{Kind: "event", Event: "pi", Body: makeBody(1)}, runtime.procGen)
	startedAt := time.Now()
	for sequence := uint64(2); sequence <= 100; sequence++ {
		runtime.broadcastEvent(piFrame{Kind: "event", Event: "pi", Body: makeBody(sequence)}, runtime.procGen)
	}
	if elapsed := time.Since(startedAt); elapsed > time.Second {
		t.Fatalf("broadcast blocked behind slow subscriber for %v", elapsed)
	}
}

func TestPiEventRestoreFailureBypassesSaturatedEventQueue(t *testing.T) {
	runtime := newTestRuntime(t, Config{PiBridgePath: piFakeBridgeScript(t), PiNodePath: "node"})
	if err := runtime.Start(context.Background()); err != nil {
		t.Fatalf("start runtime: %v", err)
	}
	defer runtime.Stop()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	started := make(chan struct{})
	release := make(chan struct{})
	received := make(chan protocol.Envelope, 2)
	request := protocol.Envelope{Method: http.MethodGet, Path: "/event", SubscriptionID: "pi-saturated", Target: protocol.RouteTargetPi}
	if err := runtime.SubscribeEvents(ctx, request, func(event protocol.Envelope) error {
		if event.Event != "pi.reset" {
			select {
			case <-started:
			default:
				close(started)
				<-release
			}
		}
		received <- event
		return nil
	}); err != nil {
		t.Fatalf("subscribe: %v", err)
	}
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("initial snapshot did not start subscriber")
	}

	runtime.mu.Lock()
	subscriber := runtime.eventSubscribers[request.SubscriptionID]
	runtime.eventRestoring[request.SubscriptionID] = subscriber.token
	runtime.mu.Unlock()
	for range cap(subscriber.events) {
		subscriber.events <- protocol.Envelope{Event: "pi"}
	}

	// Make restoration fail immediately without waiting for request deadlines.
	runtime.writeMu.Lock()
	runtime.stdin = nil
	runtime.writeMu.Unlock()
	runtime.restoreSidecarEventSubscription(runtime.procGen, request.SubscriptionID, subscriber)
	close(release)

	select {
	case event := <-received:
		if event.Event != "pi-approval-index" {
			t.Fatalf("unexpected in-flight event: %#v", event)
		}
	case <-time.After(time.Second):
		t.Fatal("in-flight event did not finish")
	}
	select {
	case event := <-received:
		if event.Event != "pi.reset" {
			t.Fatalf("reset was not prioritized over saturated queue: %#v", event)
		}
	case <-time.After(time.Second):
		t.Fatal("reset was not delivered")
	}
}
