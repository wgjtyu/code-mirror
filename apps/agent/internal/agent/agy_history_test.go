package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"code-mirror/apps/agent/internal/acp"
	"code-mirror/packages/protocol"
)

type replayTestClient struct {
	stubAgyClient
	replay func(func(map[string]any)) error
}

func (c *replayTestClient) LoadSession(_ context.Context, id, _ string) (*acp.NewSessionResult, error) {
	err := c.replay(func(u map[string]any) {
		b, _ := json.Marshal(map[string]any{"sessionId": id, "update": u})
		c.onNotify("session/update", b)
	})
	return &acp.NewSessionResult{SessionID: id}, err
}

func textUpdate(kind, text string) map[string]any {
	return map[string]any{"sessionUpdate": kind, "content": map[string]string{"type": "text", "text": text}}
}

func TestAgyRestoreVerifiesNativeReplayBeforePublishing(t *testing.T) {
	root := t.TempDir()
	main := &stubAgyClient{loadReplay: true}
	r := newTestAgyRuntime(t, main, root)
	const id = "native-old"
	started, finish := make(chan struct{}), make(chan struct{})
	fail := true
	reads := 0
	native := strings.Repeat("x", protocol.MaxPiPromptBytes-1) + "正文尾部"
	thinking := strings.Repeat("思", protocol.MaxPiThinkingBytes/3+3)
	r.newReader = func(context.Context) (agyClient, error) {
		reads++
		return &replayTestClient{replay: func(emit func(map[string]any)) error {
			emit(textUpdate("user_message_chunk", "native prompt"))
			emit(textUpdate("agent_message_chunk", "prefix"))
			if fail {
				close(started)
				<-finish
				return errors.New("interrupted replay")
			}
			emit(textUpdate("agent_message_chunk", native))
			emit(textUpdate("agent_thought_chunk", thinking))
			return nil
		}}, nil
	}
	done := make(chan error, 1)
	go func() { _, err := r.ensureSession(id, root); done <- err }()
	<-started
	r.mu.Lock()
	s := r.sessions[id]
	premature := s.Loaded || len(s.Messages) != 0 || s.ChatEventID != 0
	r.mu.Unlock()
	close(finish)
	if err := <-done; err == nil || premature {
		t.Fatal("published a partial native transcript")
	}
	if s.Loaded {
		t.Fatal("failed load was cached")
	}
	fail = false
	s, err := r.ensureSession(id, root)
	if err != nil {
		t.Fatal(err)
	}
	var text, thought strings.Builder
	for _, m := range s.Messages {
		if err := m.Validate(); err != nil {
			t.Fatal(err)
		}
		if m.Role == "assistant" {
			text.WriteString(m.Text)
			thought.WriteString(m.Thinking)
		}
	}
	if !s.Loaded || text.String() != "prefix"+native || thought.String() != thinking || s.Messages[0].Text != "native prompt" || len(s.Messages) < 3 {
		t.Fatal("incorrect verified transcript")
	}
	// 即使常驻连接迟到的旧回放在提交后到达，也不能把同一段再追加一次。
	seq := s.Sequence
	r.handleNotification("session/update", json.RawMessage(`{"sessionId":"native-old","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"prefix"}}}`))
	if s.Sequence != seq {
		t.Fatal("late replay changed the verified snapshot")
	}
	_, _ = r.ensureSession(id, root)
	if reads != 2 || main.loadCount != 1 {
		t.Fatalf("unexpected reloads: readers=%d main=%d", reads, main.loadCount)
	}
}

func TestAgyRestoreRechecksChangedNativeHistoryOnlyWhenIdle(t *testing.T) {
	root := t.TempDir()
	main := &stubAgyClient{}
	r := newTestAgyRuntime(t, main, root)
	const id = "native-edited"
	answer := "old"
	reads := 0
	r.newReader = func(context.Context) (agyClient, error) {
		reads++
		return &replayTestClient{replay: func(emit func(map[string]any)) error { emit(textUpdate("agent_message_chunk", answer)); return nil }}, nil
	}
	changed := func(n int) {
		r.mergeListedSessions([]acp.SessionSummary{{SessionID: id, Cwd: root, UpdatedAt: time.Unix(int64(n), 0).UTC().Format(time.RFC3339)}})
	}
	changed(1)
	s, err := r.ensureSession(id, root)
	if err != nil {
		t.Fatal(err)
	}
	firstID := s.Messages[0].ID
	changed(2)
	if _, err = r.ensureSession(id, root); err != nil || s.Messages[0].ID != firstID || reads != 2 {
		t.Fatal("unchanged native content reset message anchors")
	}
	r.mu.Lock()
	s.Busy = true
	r.mu.Unlock()
	changed(3)
	answer = "old with continuation"
	_, err = r.ensureSession(id, root)
	if err != nil || reads != 2 {
		t.Fatal("reloaded an active turn")
	}
	r.mu.Lock()
	s.Busy = false
	r.mu.Unlock()
	_, err = r.ensureSession(id, root)
	if err != nil || s.Messages[0].Text != answer || len(s.Messages) != 1 || reads != 3 || main.cancelCount != 0 || main.loadCount != 1 {
		t.Fatal("idle refresh did not replace stale history without touching the main connection")
	}
	r.mu.Lock()
	s.verifiedAt = time.Now().Add(-2 * time.Minute)
	available := r.chatReplayLocked(id, root, protocol.ChatReplayCursor{Epoch: s.Epoch, EventID: s.ChatEventID}).Available
	r.mu.Unlock()
	if available {
		t.Fatal("cache-only reconnect skipped native verification")
	}
	answer += " (no timestamp change)"
	_, err = r.ensureSession(id, root)
	if err != nil || reads != 4 || s.Messages[0].Text != answer {
		t.Fatal("unchanged list timestamp hid an external edit")
	}
}

func TestAgyRestoreFlatToolHistoryAndLateUpdate(t *testing.T) {
	root := t.TempDir()
	r := newTestAgyRuntime(t, &stubAgyClient{}, root)
	r.newReader = func(context.Context) (agyClient, error) {
		return &replayTestClient{replay: func(emit func(map[string]any)) error {
			for i := 0; i < 57; i++ {
				emit(map[string]any{"sessionUpdate": "tool_call", "toolCallId": fmt.Sprintf("call-%d", i), "kind": "read", "status": "pending", "content": []any{}, "rawInput": map[string]string{"Path": root + "/sample.go"}})
			}
			emit(map[string]any{"sessionUpdate": "tool_call_update", "toolCallId": "call-1", "status": "completed", "content": []any{map[string]any{"type": "content", "content": map[string]string{"type": "text", "text": "done"}}}})
			emit(textUpdate("agent_message_chunk", "last line"))
			return nil
		}}, nil
	}
	s, err := r.ensureSession("tools", root)
	if err != nil {
		t.Fatal(err)
	}
	if len(s.Messages) != 2 || len(s.Messages[0].Tools) != 32 || len(s.Messages[1].Tools) != 25 || s.Messages[1].Text != "last line" {
		t.Fatal("lost native tools or final text")
	}
	tool := s.Messages[0].Tools[1]
	if tool.Status != "completed" || tool.Input["path"] != "sample.go" || tool.Output != "done" {
		t.Fatal("late update did not reach the original tool")
	}
}
