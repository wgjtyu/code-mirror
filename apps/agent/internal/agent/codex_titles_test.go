package agent

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"code-mirror/apps/agent/internal/codexrpc"
	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

type codexTitleTestClient struct {
	*fakeCodexClient
	started chan codexrpc.TurnStartParams
}

func (c *codexTitleTestClient) StartTurn(ctx context.Context, params codexrpc.TurnStartParams) (*codexrpc.TurnStartResult, error) {
	c.started <- params
	return c.fakeCodexClient.StartTurn(ctx, params)
}

func TestCodexTitleUsesCompletedConversation(t *testing.T) {
	for _, manualRename := range []bool{false, true} {
		name := "automatic"
		if manualRename {
			name = "preserve native rename"
		}
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			root := t.TempDir()
			client := &codexTitleTestClient{fakeCodexClient: newFakeCodexClient(), started: make(chan codexrpc.TurnStartParams, 2)}
			rt := NewCodexRuntime(Config{WorkspaceRoots: []string{root}}, zap.NewNop(), nil)
			rt.client = client
			t.Cleanup(rt.Stop)

			const threadID = "existing"
			client.threads[threadID] = codexrpc.Thread{ID: threadID, Cwd: root, Preview: "A long preview"}
			rt.mergeListedThreads([]codexrpc.Thread{client.threads[threadID]})
			session := rt.sessions[threadID]
			session.Loaded = true
			session.Busy = true
			session.Messages = []protocol.PiChatMessage{
				{Role: "compaction", Text: "Unrelated old summary"},
				{Role: "user", Text: "为 Codex 会话生成简短标题"},
				{Role: "assistant", Text: "首次成功回复后提炼任务名称", Thinking: "Private reasoning"},
			}

			notify := func(method string, notification any) {
				t.Helper()
				data, err := json.Marshal(notification)
				if err != nil {
					t.Fatal(err)
				}
				rt.handleNotification(method, data)
			}
			for _, status := range []string{"interrupted", "failed", "completed", "completed"} {
				notify("turn/completed", codexrpc.TurnNotification{ThreadID: threadID, Turn: codexrpc.Turn{ID: "turn", Status: status}})
				if status != "completed" && session.naming {
					t.Fatalf("%s turn started title generation", status)
				}
			}

			var generation codexrpc.TurnStartParams
			select {
			case generation = <-client.started:
			case <-time.After(3 * time.Second):
				t.Fatal("title generation did not start")
			}
			input := generation.Input[0].Text
			if generation.ThreadID == threadID || generation.ApprovalPolicy != "never" ||
				!strings.Contains(input, session.Messages[1].Text) || !strings.Contains(input, session.Messages[2].Text) ||
				strings.Contains(input, "Private reasoning") || strings.Contains(input, "Unrelated old summary") {
				t.Fatalf("unexpected title request: %+v", generation)
			}
			if manualRename {
				_ = client.SetThreadName(ctx, threadID, "手动命名")
			}
			notify("item/completed", codexrpc.ItemNotification{ThreadID: generation.ThreadID,
				Item: codexrpc.ThreadItem{Type: "agentMessage", Text: "“生成 Codex 会话标题。”"}})
			notify("turn/completed", codexrpc.TurnNotification{ThreadID: generation.ThreadID,
				Turn: codexrpc.Turn{Status: "completed"}})

			want := "生成 Codex 会话标题"
			if manualRename {
				want = "手动命名"
			}
			deadline := time.Now().Add(3 * time.Second)
			for {
				rt.mu.Lock()
				naming, title := session.naming, session.Title
				rt.mu.Unlock()
				if !naming {
					if title != want {
						t.Fatalf("display name = %q, want %q", title, want)
					}
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("title generation did not finish")
				}
				time.Sleep(time.Millisecond)
			}
			thread, err := client.ReadThread(ctx, threadID, false)
			if err != nil || thread.Name != want {
				t.Fatalf("stored thread name = %v, err = %v", thread, err)
			}
			rt.mergeListedThreads([]codexrpc.Thread{{ID: threadID, Cwd: root, Preview: "A stale preview"}})
			if session.Title != want || len(session.Messages) != 3 || len(rt.sessions) != 1 || len(client.started) != 0 {
				t.Fatal("naming changed chat history, lost the name, or spawned another visible session")
			}
		})
	}
}
