package acp

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"sync/atomic"
)

// fakeAgentEnv switches the test binary into fake-ACP-server mode. Using the
// test binary itself avoids shipping a separate fixture executable.
const fakeAgentEnv = "CM_ACP_FAKE_AGENT"
const fakeAgentStringPermissionIDEnv = "CM_ACP_FAKE_AGENT_STRING_PERMISSION_ID"

// runFakeAgent serves a minimal but protocol-shaped ACP agent on stdio.
func runFakeAgent() {
	reader := bufio.NewReaderSize(os.Stdin, 1<<20)
	writer := bufio.NewWriter(os.Stdout)
	defer writer.Flush()

	sessions := map[string]bool{}
	var nextID int64
	cancelled := atomic.Bool{}
	permissionOutcome := ""

	send := func(value any) {
		payload, _ := json.Marshal(value)
		_, _ = writer.Write(append(payload, '\n'))
		writer.Flush()
	}
	respond := func(id json.RawMessage, result any) {
		send(map[string]any{"jsonrpc": "2.0", "id": json.RawMessage(id), "result": result})
	}
	fail := func(id json.RawMessage, code int, message string) {
		send(map[string]any{"jsonrpc": "2.0", "id": json.RawMessage(id), "error": map[string]any{"code": code, "message": message}})
	}

	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			return
		}
		var message struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
			Result json.RawMessage `json:"result"`
			Error  *RPCError       `json:"error"`
		}
		if json.Unmarshal([]byte(strings.TrimSpace(line)), &message) != nil {
			continue
		}
		if message.ID != nil && message.Method == "" {
			// Response to our permission request.
			permissionOutcome = string(message.Result)
			continue
		}
		switch message.Method {
		case "initialize":
			respond(message.ID, map[string]any{
				"protocolVersion": ProtocolVersion,
				"agentInfo":       map[string]any{"name": "Fake ACP", "version": "1.0.0"},
				"agentCapabilities": map[string]any{
					"loadSession":         true,
					"promptCapabilities":  map[string]any{"image": true, "audio": false, "embeddedContext": true},
					"sessionCapabilities": map[string]any{"list": map[string]any{}, "close": map[string]any{}, "load": map[string]any{}},
				},
				"authMethods": []map[string]any{{"id": "oauth-personal", "name": "Log in with Google"}},
			})
		case "session/new":
			id := fmt.Sprintf("sess-%d", len(sessions)+1)
			sessions[id] = true
			respond(message.ID, map[string]any{
				"sessionId": id,
				"models": map[string]any{
					"currentModelId":  "gemini-4-hydrogen",
					"availableModels": []map[string]any{{"modelId": "gemini-4-hydrogen", "name": "Gemini 4 Hydrogen"}},
				},
				"modes": map[string]any{
					"currentModeId":  "default",
					"availableModes": []map[string]any{{"id": "default", "name": "Default"}},
				},
			})
		case "session/list":
			list := make([]map[string]any, 0, len(sessions))
			for id := range sessions {
				list = append(list, map[string]any{"sessionId": id, "cwd": "/work/proj", "title": "Fake session", "updatedAt": "2026-01-01T00:00:00Z"})
			}
			respond(message.ID, map[string]any{"sessions": list})
		case "session/load":
			respond(message.ID, map[string]any{"sessionId": "sess-1"})
			send(map[string]any{"jsonrpc": "2.0", "method": "session/update", "params": map[string]any{
				"sessionId": "sess-1",
				"update":    map[string]any{"sessionUpdate": "user_message_chunk", "content": map[string]any{"type": "text", "text": "hello"}},
			}})
		case "session/close":
			respond(message.ID, map[string]any{})
		case "session/set_model", "session/set_mode":
			respond(message.ID, map[string]any{})
		case "authenticate":
			respond(message.ID, map[string]any{})
		case "logout":
			respond(message.ID, map[string]any{})
		case "session/prompt":
			var params struct {
				SessionID string         `json:"sessionId"`
				Prompt    []ContentBlock `json:"prompt"`
			}
			_ = json.Unmarshal(message.Params, &params)
			if !sessions[params.SessionID] {
				fail(message.ID, -32002, "unknown session")
				continue
			}
			permissionOutcome = ""
			cancelled.Store(false)
			send(map[string]any{"jsonrpc": "2.0", "method": "session/update", "params": map[string]any{
				"sessionId": params.SessionID,
				"update":    map[string]any{"sessionUpdate": "agent_thought_chunk", "content": map[string]any{"type": "text", "text": "thinking"}},
			}})
			send(map[string]any{"jsonrpc": "2.0", "method": "session/update", "params": map[string]any{
				"sessionId": params.SessionID,
				"update": map[string]any{
					"sessionUpdate": "tool_call",
					"toolCall": map[string]any{
						"toolCallId": "call-1", "title": "Write probe.txt", "kind": "edit", "status": "pending",
						"rawInput": map[string]any{"Path": "/work/proj/probe.txt"},
					},
				},
			}})
			nextID++
			var id any = nextID
			if os.Getenv(fakeAgentStringPermissionIDEnv) == "1" {
				id = fmt.Sprintf("permission-%d", nextID)
			}
			encodedID, _ := json.Marshal(id)
			permissionID := json.RawMessage(encodedID)
			send(map[string]any{"jsonrpc": "2.0", "id": permissionID, "method": "session/request_permission", "params": map[string]any{
				"sessionId": params.SessionID,
				"toolCall":  map[string]any{"toolCallId": "call-1", "title": "Write probe.txt", "kind": "edit", "status": "pending"},
				"options": []map[string]any{
					{"optionId": "allow", "name": "Allow", "kind": "allow_once"},
					{"optionId": "deny", "name": "Deny", "kind": "reject_once"},
				},
			}})
			// 只有回复保留了原请求 ID 和类型，模拟审批才会结束。
			for permissionOutcome == "" {
				line, err := reader.ReadString('\n')
				if err != nil {
					return
				}
				var reply struct {
					ID     json.RawMessage `json:"id"`
					Method string          `json:"method"`
					Result json.RawMessage `json:"result"`
				}
				if json.Unmarshal([]byte(strings.TrimSpace(line)), &reply) == nil {
					if reply.Method == "session/cancel" {
						cancelled.Store(true)
						break
					}
					if reply.Method == "" && string(reply.ID) == string(permissionID) {
						permissionOutcome = string(reply.Result)
					}
				}
			}
			if cancelled.Load() {
				respond(message.ID, map[string]any{"stopReason": "cancelled"})
				continue
			}
			send(map[string]any{"jsonrpc": "2.0", "method": "session/update", "params": map[string]any{
				"sessionId": params.SessionID,
				"update": map[string]any{
					"sessionUpdate": "tool_call_update",
					"toolCallId":    "call-1", "title": "Write probe.txt", "kind": "edit", "status": "completed",
				},
			}})
			send(map[string]any{"jsonrpc": "2.0", "method": "session/update", "params": map[string]any{
				"sessionId": params.SessionID,
				"update":    map[string]any{"sessionUpdate": "agent_message_chunk", "content": map[string]any{"type": "text", "text": "done"}},
			}})
			send(map[string]any{"jsonrpc": "2.0", "method": "session/update", "params": map[string]any{
				"sessionId": params.SessionID,
				"update":    map[string]any{"sessionUpdate": "usage_update", "used": 100, "size": 1000},
			}})
			respond(message.ID, map[string]any{"stopReason": "end_turn", "usage": map[string]any{"inputTokens": 10, "outputTokens": 2, "totalTokens": 12}})
		case "session/cancel":
			cancelled.Store(true)
		default:
			if message.ID != nil {
				fail(message.ID, -32601, "method not found: "+message.Method)
			}
		}
	}
}
