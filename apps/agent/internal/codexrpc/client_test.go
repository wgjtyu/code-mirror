package codexrpc

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"testing"
	"time"
)

func TestCodexRPCHelperProcess(t *testing.T) {
	if os.Getenv("CODEX_RPC_TEST_HELPER") != "1" {
		return
	}
	scanner := bufio.NewScanner(os.Stdin)
	write := func(v any) {
		b, _ := json.Marshal(v)
		fmt.Fprintln(os.Stdout, string(b))
	}
	for scanner.Scan() {
		var msg map[string]json.RawMessage
		if err := json.Unmarshal(scanner.Bytes(), &msg); err != nil {
			continue
		}
		var method string
		_ = json.Unmarshal(msg["method"], &method)
		switch method {
		case "initialize":
			// 刻意省略 jsonrpc 字段，模拟真实 codex app-server 回包格式。
			write(map[string]any{
				"id":     msg["id"],
				"result": map[string]any{"userAgent": "codex-test/0.172.0", "platformOs": "macos"},
			})
		case "initialized":
			write(map[string]any{
				"method": "remoteControl/status/changed",
				"params": map[string]any{"status": "disabled"},
			})
		case "account/read":
			write(map[string]any{
				"id": msg["id"],
				"result": map[string]any{
					"account":            map[string]any{"type": "chatgpt", "planType": "prolite"},
					"requiresOpenaiAuth": true,
				},
			})
		case "turn/start":
			// 先发起一个字符串 ID 的服务端审批请求，再回传 turn/start 响应。
			write(map[string]any{
				"id":     "srv_req_1",
				"method": "item/commandExecution/requestApproval",
				"params": map[string]any{
					"threadId": "th-1",
					"turnId":   "turn-1",
					"itemId":   "item-1",
					"command":  "ls -la",
				},
			})
			// 读取客户端对服务端请求的应答。
			if scanner.Scan() {
				var reply map[string]any
				_ = json.Unmarshal(scanner.Bytes(), &reply)
				write(map[string]any{
					"method": "test/approvalEcho",
					"params": reply,
				})
			}
			write(map[string]any{
				"id":     msg["id"],
				"result": map[string]any{"turn": map[string]any{"id": "turn-1", "status": "inProgress"}},
			})
		}
	}
	os.Exit(0)
}

func TestClientBidirectionalRPC(t *testing.T) {
	notified := make(chan string, 4)
	approvalEcho := make(chan json.RawMessage, 1)

	client, err := Start(Options{
		BinaryPath: os.Args[0],
		Args:       []string{"-test.run=TestCodexRPCHelperProcess"},
		Env:        append(os.Environ(), "CODEX_RPC_TEST_HELPER=1"),
		OnRequest: func(method string, params json.RawMessage) (any, error) {
			if method != "item/commandExecution/requestApproval" {
				return nil, &RPCError{Code: -32601, Message: "unexpected method"}
			}
			return CommandExecutionApprovalResponse{Decision: "acceptForSession"}, nil
		},
		OnNotification: func(method string, params json.RawMessage) {
			notified <- method
			if method == "test/approvalEcho" {
				approvalEcho <- params
			}
		},
	})
	if err != nil {
		t.Fatalf("start client: %v", err)
	}
	defer client.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	initRes, err := client.Initialize(ctx, ClientInfo{Name: "code-mirror", Version: "test"})
	if err != nil {
		t.Fatalf("initialize: %v", err)
	}
	if initRes.PlatformOs != "macos" {
		t.Fatalf("unexpected init result: %+v", initRes)
	}

	acc, err := client.AccountRead(ctx)
	if err != nil {
		t.Fatalf("account/read: %v", err)
	}
	if acc.Account == nil || acc.Account.PlanType != "prolite" {
		t.Fatalf("unexpected account: %+v", acc)
	}

	turnRes, err := client.StartTurn(ctx, TurnStartParams{
		ThreadID: "th-1",
		Input:    []UserInput{{Type: "text", Text: "hello"}},
	})
	if err != nil {
		t.Fatalf("turn/start: %v", err)
	}
	if turnRes.Turn.ID != "turn-1" {
		t.Fatalf("unexpected turn result: %+v", turnRes)
	}

	select {
	case raw := <-approvalEcho:
		var echo struct {
			ID     string `json:"id"`
			Result struct {
				Decision string `json:"decision"`
			} `json:"result"`
		}
		if err := json.Unmarshal(raw, &echo); err != nil {
			t.Fatalf("unmarshal echo: %v", err)
		}
		if echo.ID != "srv_req_1" || echo.Result.Decision != "acceptForSession" {
			t.Fatalf("unexpected server request reply: %+v", echo)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for server request reply echo")
	}
}
