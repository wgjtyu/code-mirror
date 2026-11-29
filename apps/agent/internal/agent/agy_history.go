package agent

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"sync"
	"time"

	"code-mirror/apps/agent/internal/acp"
	"code-mirror/packages/protocol"
)

type agyTextSizes struct{ user, reply, thinking int64 }

func (n *agyTextSizes) addMessage(m protocol.PiChatMessage, plan string) {
	if m.Role == "user" {
		n.user += int64(len(m.Text))
	} else if m.ID != plan {
		n.reply += int64(len(m.Text))
	}
	n.thinking += int64(len(m.Thinking))
}

func (s *agySession) replaySizes() agyTextSizes {
	stored := *s.evicted
	for i := range s.Messages {
		stored.addMessage(s.Messages[i], s.PlanMessage)
	}
	return stored
}

// 独立 ACP 进程不复用常驻连接的历史缓存，也没有执行命令、文件访问或审批处理器。
func (r *AgyRuntime) readNativeHistory(ctx context.Context, id, cwd string) (*agySession, error) {
	select {
	case r.readerSlots <- struct{}{}:
		defer func() { <-r.readerSlots }()
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-r.doneCh:
		return nil, errors.New("agy stopped")
	}
	var mu sync.Mutex
	var native agyTextSizes
	var decodeErr error
	sealed := false
	stage := &agySession{ID: id, Cwd: cwd, Tools: map[string]agyToolState{}, evicted: &agyTextSizes{}}
	notify := func(method string, params json.RawMessage) {
		if method != "session/update" {
			return
		}
		mu.Lock()
		defer mu.Unlock()
		if sealed || decodeErr != nil {
			return
		}
		var env struct {
			SessionID string
			Update    json.RawMessage
		}
		if err := json.Unmarshal(params, &env); err != nil {
			decodeErr = err
			return
		}
		if env.SessionID != id {
			return
		}
		var update acp.Update
		if err := json.Unmarshal(env.Update, &update); err != nil {
			decodeErr = err
			return
		}
		// 在轮次边界分别核对正文、思考和用户消息，避免不同回复的误差互相抵消。
		if update.SessionUpdate == "user_message_chunk" && stage.replaySizes() != native {
			decodeErr = errors.New("agy turn byte count mismatch")
			return
		}
		if c := update.Content; c != nil && c.Type == "text" {
			switch update.SessionUpdate {
			case "user_message_chunk":
				native.user += int64(len(c.Text))
			case "agent_message_chunk":
				native.reply += int64(len(c.Text))
			case "agent_thought_chunk":
				native.thinking += int64(len(c.Text))
			}
		}
		r.mu.Lock()
		r.applyUpdateLocked(stage, update)
		r.mu.Unlock()
	}
	var client agyClient
	var err error
	if r.newReader != nil {
		client, err = r.newReader(ctx)
	} else {
		client, err = r.startACP(r.binaryPath(), nil, notify)
	}
	if err != nil {
		return nil, err
	}
	defer client.Close()
	client.SetHandlers(nil, notify)
	info, err := client.Initialize(ctx)
	if err != nil {
		return nil, err
	}
	if info == nil || info.ProtocolVersion != acp.ProtocolVersion || !info.AgentCapabilities.LoadSession {
		return nil, errors.New("agy cannot verify history")
	}
	result, err := client.LoadSession(ctx, id, cwd)
	if err != nil {
		return nil, err
	}
	if result == nil || result.SessionID != id {
		return nil, errors.New("agy history session mismatch")
	}
	// ACP 读循环按序交付通知，再交付 load 响应。停止接收后才能交出暂存数据。
	client.SetHandlers(nil, nil)
	mu.Lock()
	defer mu.Unlock()
	sealed = true
	if decodeErr != nil {
		return nil, errors.New("invalid agy history update")
	}
	for _, m := range stage.Messages {
		if err := m.Validate(); err != nil {
			return nil, err
		}
	}
	if stage.replaySizes() != native {
		return nil, errors.New("agy history byte counts do not match native replay")
	}
	stage.evicted = nil
	return stage, nil
}

// 原生更新时间可能没有推进。空闲旧会话在下一次被访问时限频复核，实时轮次不重读。
func (s *agySession) needsHistoryCheck() bool {
	return s.restoredOnClient && !s.Busy && (s.nativeStamp.After(s.verifiedStamp) || time.Since(s.verifiedAt) >= time.Minute)
}

func (s *agySession) observeNativeStamp(value string) bool {
	stamp, err := time.Parse(time.RFC3339Nano, value)
	if err != nil || !stamp.After(s.nativeStamp) {
		return false
	}
	s.nativeStamp = stamp
	s.ModifiedAt = stamp.UTC().Format(time.RFC3339Nano)
	return true
}

// 同一份原生内容重新回放时会生成新 ID 和时间戳。内容未变时保留现有消息锚点。
func sameAgyTranscript(a, b []protocol.PiChatMessage) bool {
	if len(a) != len(b) {
		return false
	}
	for i, m := range a {
		n := b[i]
		if m.Role != n.Role || m.Text != n.Text || m.Thinking != n.Thinking || !reflect.DeepEqual(m.Tools, n.Tools) {
			return false
		}
	}
	return true
}

func (r *AgyRuntime) commitHistoryLocked(s, stage *agySession) {
	s.Messages, s.AssistantID, s.PlanMessage, s.Tools = stage.Messages, stage.AssistantID, stage.PlanMessage, stage.Tools
	if stage.ContextSize > 0 {
		s.ContextSize, s.ContextUsed = stage.ContextSize, stage.ContextUsed
	}
	if stage.Title != "" {
		s.Title = stage.Title
	}
	if stage.Commands != nil {
		s.Commands = stage.Commands
	}
	s.Loaded = true
	// 回放是整份基线，不把暂存历史当作本轮的实时输出或完成通知。
	r.bumpLocked(s)
	s.ChatEventID++
	e := protocol.PiChatEvent{Type: "chat.resync", SessionID: s.ID, Cwd: s.Cwd, Epoch: s.Epoch, Sequence: s.Sequence, Status: "idle", EventID: s.ChatEventID, PrevEventID: s.ChatEventID - 1, Messages: []protocol.PiChatMessage{}}
	body, _ := json.Marshal(e)
	r.broadcastLocked(protocol.Envelope{Event: "pi", ProjectPath: s.Cwd, Body: body})
}
