package agent

import (
	"context"
	"testing"
	"time"

	"code-mirror/packages/protocol"
)

func TestPiNotifyEmitterCompletesOnBusyToIdle(t *testing.T) {
	emitter := NewPiNotifyEmitter(nil)
	emitter.RecordPromptActor("/work/app", "native_1", "lease_1")
	emitter.BindLeaseSource(func() []string { return []string{"lease_1", "lease_2"} })

	// 首次出现的 idle 不补发（重启后的 resync 不算完成）。
	emitter.ObserveChatStatus("/work/app", "native_1", "idle", "epoch_1", 1)
	if _, ok := emitter.next(contextWithTimeout(t, 10*time.Millisecond)); ok {
		t.Fatal("first-seen idle emitted a completion")
	}

	emitter.ObserveChatStatus("/work/app", "native_1", "busy", "epoch_1", 2)
	emitter.ObserveChatStatus("/work/app", "native_1", "busy", "epoch_1", 3)
	emitter.ObserveChatStatus("/work/app", "native_1", "idle", "epoch_1", 4)

	event, ok := emitter.next(contextWithTimeout(t, time.Second))
	if !ok {
		t.Fatal("busy to idle did not emit a completion")
	}
	if event.Kind != protocol.PiNotifyCompleted || event.NativeSessionID != "native_1" || event.Cwd != "/work/app" {
		t.Fatalf("event = %#v", event)
	}
	if event.ActorLeaseID != "lease_1" {
		t.Fatalf("actor lease = %q, want lease_1", event.ActorLeaseID)
	}
	if len(event.LiveLeaseIDs) != 2 || event.LiveLeaseIDs[0] != "lease_1" {
		t.Fatalf("live leases = %#v", event.LiveLeaseIDs)
	}
	if event.Epoch != "epoch_1" || event.Sequence != 4 {
		t.Fatalf("event cursor = %q/%d", event.Epoch, event.Sequence)
	}
	emitter.processed()

	// 连续两个 idle 只发一次。
	emitter.ObserveChatStatus("/work/app", "native_1", "idle", "epoch_1", 5)
	if _, ok := emitter.next(contextWithTimeout(t, 10*time.Millisecond)); ok {
		t.Fatal("repeated idle emitted another completion")
	}
}

func TestPiNotifyEmitterApprovalAndClientLeft(t *testing.T) {
	emitter := NewPiNotifyEmitter(nil)
	emitter.EmitApprovalPending("/work/app", "native_1", "pia_1")
	emitter.EmitClientLeft("lease_9")

	first, ok := emitter.next(contextWithTimeout(t, time.Second))
	if !ok || first.Kind != protocol.PiNotifyApprovalPending || first.ApprovalID != "pia_1" {
		t.Fatalf("first event = %#v ok=%t", first, ok)
	}
	emitter.processed()
	second, ok := emitter.next(contextWithTimeout(t, time.Second))
	if !ok || second.Kind != protocol.PiNotifyClientLeft || second.LeaseID != "lease_9" {
		t.Fatalf("second event = %#v ok=%t", second, ok)
	}
	emitter.processed()
	if _, ok := emitter.next(contextWithTimeout(t, 10*time.Millisecond)); ok {
		t.Fatal("queue should be empty after processing")
	}
}

func TestPiNotifyEmitterActorEviction(t *testing.T) {
	emitter := NewPiNotifyEmitter(nil)
	for i := 0; i < piNotifyActorCapacity+10; i++ {
		emitter.RecordPromptActor("/work/app", "native_"+string(rune('a'+i%26))+string(rune('0'+i/26)), "lease_x")
	}
	emitter.mu.Lock()
	remaining := len(emitter.actors)
	emitter.mu.Unlock()
	if remaining > piNotifyActorCapacity {
		t.Fatalf("actor records = %d, capacity %d", remaining, piNotifyActorCapacity)
	}
}

func TestPiNotifyEmitterDropsInvalidEvents(t *testing.T) {
	emitter := NewPiNotifyEmitter(nil)
	// 缺 cwd 的完成事件必须被丢弃。
	emitter.ObserveChatStatus("", "native_1", "busy", "e", 1)
	emitter.ObserveChatStatus("", "native_1", "idle", "e", 2)
	if _, ok := emitter.next(contextWithTimeout(t, 10*time.Millisecond)); ok {
		t.Fatal("invalid event was queued")
	}
}

func contextWithTimeout(t *testing.T, timeout time.Duration) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	t.Cleanup(cancel)
	return ctx
}

func TestRecordPiPromptActorOnlyForPrompts(t *testing.T) {
	emitter := NewPiNotifyEmitter(nil)
	recordPiPromptActor(emitter, protocol.DirectControlMessage{Body: []byte(`{"operation":"chat.prompt","cwd":"/work/app","nativeId":"native_1","prompt":"hi"}`)}, "lease_1")
	recordPiPromptActor(emitter, protocol.DirectControlMessage{Body: []byte(`{"operation":"chat.history","cwd":"/work/app","nativeId":"native_1"}`)}, "lease_2")
	recordPiPromptActor(emitter, protocol.DirectControlMessage{Body: []byte(`not json`)}, "lease_3")
	if actor := emitterActorFor(emitter, "/work/app", "native_1"); actor != "lease_1" {
		t.Fatalf("actor = %q, want lease_1", actor)
	}
}

// emitterActorFor 读取发起租约，供测试断言。
func emitterActorFor(emitter *PiNotifyEmitter, cwd, sessionID string) string {
	emitter.mu.Lock()
	defer emitter.mu.Unlock()
	return emitter.actors[piActorKey{cwd: cwd, sessionID: sessionID}]
}
