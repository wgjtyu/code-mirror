package agent

import (
	"encoding/json"
	"net/http"
	"reflect"
	"strings"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

const agyChatJournalBytes = 8 << 20
const agyChatJournalEvents = 4096

type agyChatJournalEntry struct {
	sessionID string
	epoch     string
	id        uint64
	body      json.RawMessage
}

// publishChatLocked 在同一个锁内更新版本、保存补发记录和投递事件，避免完成帧越过正文。
func (r *AgyRuntime) publishChatLocked(session *agySession, before []protocol.PiChatMessage, completed bool) {
	status := "idle"
	if session.Busy || completed {
		status = "busy"
	}
	emitted := false
	failed := false
	emit := func(event protocol.PiChatEvent) {
		if failed {
			return
		}
		event.Type, event.SessionID, event.Cwd, event.Epoch = "chat.patch", session.ID, session.Cwd, session.Epoch
		event.Status, event.ContextUsage = status, agyContextUsage(session)
		event.Sequence, event.EventID, event.PrevEventID = session.Sequence+1, session.ChatEventID+1, session.ChatEventID
		if event.Messages == nil {
			event.Messages = []protocol.PiChatMessage{}
		}
		body, err := json.Marshal(event)
		if err != nil || len(body) > protocol.MaxPiEventBytes || event.Validate() != nil {
			r.logger.Warn("agy chat patch could not be encoded", zap.String("session", session.ID))
			failed = true
			return
		}
		r.bumpLocked(session)
		session.ChatEventID = event.EventID
		r.appendChatJournalLocked(event, body)
		r.broadcastLocked(protocol.Envelope{Event: "pi", ProjectPath: session.Cwd, Body: body})
		emitted = true
	}

	old := make(map[string]protocol.PiChatMessage, len(before))
	for _, msg := range before {
		old[msg.ID] = msg
	}
	for _, msg := range session.Messages {
		previous := old[msg.ID]
		delete(old, msg.ID)
		if reflect.DeepEqual(previous, msg) {
			continue
		}
		// 每帧至多包含一个文本字段或一个工具。单字段保留协议已有上限，组合消息可以大于单帧。
		part := protocol.PiChatMessage{ID: msg.ID, Role: msg.Role, CreatedAt: msg.CreatedAt}
		if msg.Text != previous.Text && msg.Text != "" {
			part.Text = msg.Text
			appendText := msg.Role == "assistant" && previous.Text != "" && strings.HasPrefix(msg.Text, previous.Text)
			if appendText {
				part.Text = msg.Text[len(previous.Text):]
			}
			emit(protocol.PiChatEvent{Messages: []protocol.PiChatMessage{part}, AppendText: appendText})
			part.Text = ""
		}
		if msg.Thinking != previous.Thinking && msg.Thinking != "" {
			part.Thinking = msg.Thinking
			appendThinking := previous.Thinking != "" && strings.HasPrefix(msg.Thinking, previous.Thinking)
			if appendThinking {
				part.Thinking = msg.Thinking[len(previous.Thinking):]
			}
			emit(protocol.PiChatEvent{Messages: []protocol.PiChatMessage{part}, AppendThinking: appendThinking})
			part.Thinking = ""
		}
		for i, tool := range msg.Tools {
			if i < len(previous.Tools) && reflect.DeepEqual(tool, previous.Tools[i]) {
				continue
			}
			part.Tools = []protocol.PiToolCall{tool}
			emit(protocol.PiChatEvent{Messages: []protocol.PiChatMessage{part}})
		}
		part.Tools = nil
		if msg.Error != nil && !reflect.DeepEqual(msg.Error, previous.Error) {
			part.Error = msg.Error
			emit(protocol.PiChatEvent{Messages: []protocol.PiChatMessage{part}})
		}
	}
	if len(old) != 0 {
		removals := make([]string, 0, len(old))
		for _, msg := range before {
			if _, removed := old[msg.ID]; removed {
				removals = append(removals, msg.ID)
			}
		}
		emit(protocol.PiChatEvent{Removals: removals})
	}
	if completed {
		// 空的 idle 帧以上一帧编号为完成边界，浏览器不能跳过该边界前的缺帧。
		status = "idle"
		emit(protocol.PiChatEvent{})
	} else if !emitted {
		emit(protocol.PiChatEvent{})
	}
	if failed {
		r.bumpLocked(session)
		session.ChatEventID++
		event := protocol.PiChatEvent{Type: "chat.resync", SessionID: session.ID, Cwd: session.Cwd, Epoch: session.Epoch,
			Status: status, Sequence: session.Sequence, EventID: session.ChatEventID, PrevEventID: session.ChatEventID - 1, Messages: []protocol.PiChatMessage{}}
		if body, err := json.Marshal(event); err == nil && event.Validate() == nil {
			r.broadcastLocked(protocol.Envelope{Event: "pi", ProjectPath: session.Cwd, Body: body})
		}
	}
	if r.piNotify != nil {
		r.piNotify.ObserveChatStatus(session.Cwd, session.ID, status, session.Epoch, session.Sequence)
	}
}

func (r *AgyRuntime) appendChatJournalLocked(event protocol.PiChatEvent, body json.RawMessage) {
	for len(r.chatJournal) >= agyChatJournalEvents || r.chatJournalBytes+len(body) > agyChatJournalBytes {
		r.chatJournalBytes -= len(r.chatJournal[0].body)
		r.chatJournal[0] = agyChatJournalEntry{}
		r.chatJournal = r.chatJournal[1:]
	}
	r.chatJournal = append(r.chatJournal, agyChatJournalEntry{sessionID: event.SessionID, epoch: event.Epoch, id: event.EventID, body: body})
	r.chatJournalBytes += len(body)
}

func (r *AgyRuntime) chatReplay(id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	r.mu.Lock()
	result := r.chatReplayLocked(cmd.NativeID, cmd.Cwd, *cmd.Replay)
	r.mu.Unlock()
	body, err := json.Marshal(result)
	if err != nil {
		return protocol.Envelope{}, err
	}
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

func (r *AgyRuntime) chatReplayLocked(id, cwd string, cursor protocol.ChatReplayCursor) protocol.ChatReplayResult {
	unavailable := protocol.ChatReplayResult{Events: []protocol.PiChatEvent{}}
	session := r.sessions[id]
	if session == nil || !session.Loaded || (cursor.EventID == session.ChatEventID && session.needsHistoryCheck()) || session.Cwd != cwd || session.Epoch != cursor.Epoch || cursor.EventID > session.ChatEventID {
		return unavailable
	}
	result := protocol.ChatReplayResult{Available: true, Events: []protocol.PiChatEvent{}}
	next := cursor.EventID
	bytes := 0
	for _, record := range r.chatJournal {
		if record.sessionID != id || record.epoch != cursor.Epoch || record.id <= cursor.EventID {
			continue
		}
		if record.id-1 != next {
			return unavailable
		}
		if len(result.Events) == protocol.MaxChatReplayEvents || bytes+len(record.body) > protocol.MaxChatReplayBytes {
			result.More = true
			return result
		}
		var event protocol.PiChatEvent
		if json.Unmarshal(record.body, &event) != nil {
			return unavailable
		}
		result.Events = append(result.Events, event)
		bytes += len(record.body) + 1
		next = event.EventID
	}
	if next != session.ChatEventID {
		return unavailable
	}
	return result
}
