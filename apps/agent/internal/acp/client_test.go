package acp

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestMain(m *testing.M) {
	if os.Getenv(fakeAgentEnv) == "1" {
		runFakeAgent()
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func startFakeClient(t *testing.T, onRequest RequestHandler, onNotification NotificationHandler) *Client {
	t.Helper()
	client, err := Start(Options{
		BinaryPath:     os.Args[0],
		Env:            append(os.Environ(), fakeAgentEnv+"=1"),
		OnRequest:      onRequest,
		OnNotification: onNotification,
	})
	if err != nil {
		t.Fatalf("start fake agent: %v", err)
	}
	t.Cleanup(func() { _ = client.Close() })
	return client
}

func TestInitialize(t *testing.T) {
	client := startFakeClient(t, nil, nil)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	result, err := client.Initialize(ctx)
	if err != nil {
		t.Fatalf("initialize: %v", err)
	}
	if result.ProtocolVersion != ProtocolVersion {
		t.Fatalf("protocol version = %d", result.ProtocolVersion)
	}
	if result.AgentInfo.Name != "Fake ACP" {
		t.Fatalf("agent info = %+v", result.AgentInfo)
	}
	if !result.AgentCapabilities.LoadSession || !result.AgentCapabilities.Prompt.Image {
		t.Fatalf("capabilities = %+v", result.AgentCapabilities)
	}
	if len(result.AuthMethods) != 1 || result.AuthMethods[0].ID != "oauth-personal" {
		t.Fatalf("auth methods = %+v", result.AuthMethods)
	}
	if client.PID() == 0 {
		t.Fatal("expected child pid")
	}
}

func TestSessionLifecycle(t *testing.T) {
	client := startFakeClient(t, nil, nil)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	created, err := client.NewSession(ctx, "/work/proj", nil, "append this")
	if err != nil {
		t.Fatalf("new session: %v", err)
	}
	if created.SessionID == "" || created.Models == nil || created.Modes == nil {
		t.Fatalf("session = %+v", created)
	}
	if created.Models.CurrentModelID != "gemini-4-hydrogen" {
		t.Fatalf("model state = %+v", created.Models)
	}

	sessions, err := client.ListSessions(ctx)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(sessions) != 1 || sessions[0].SessionID != created.SessionID {
		t.Fatalf("sessions = %+v", sessions)
	}

	if err := client.SetModel(ctx, created.SessionID, "gemini-4-hydrogen"); err != nil {
		t.Fatalf("set model: %v", err)
	}
	if err := client.SetMode(ctx, created.SessionID, "default"); err != nil {
		t.Fatalf("set mode: %v", err)
	}
	if err := client.CloseSession(ctx, created.SessionID); err != nil {
		t.Fatalf("close: %v", err)
	}
	if err := client.Logout(ctx); err != nil {
		t.Fatalf("logout: %v", err)
	}
}

func TestPromptStreamsAndRequestsPermission(t *testing.T) {
	t.Run("numeric ID", func(t *testing.T) {
		t.Setenv(fakeAgentStringPermissionIDEnv, "0")
		assertPromptStreamsAndRequestsPermission(t)
	})
	t.Run("string ID", func(t *testing.T) {
		t.Setenv(fakeAgentStringPermissionIDEnv, "1")
		assertPromptStreamsAndRequestsPermission(t)
	})
}

func assertPromptStreamsAndRequestsPermission(t *testing.T) {
	t.Helper()
	var mu sync.Mutex
	var updates []string
	var permission *PermissionRequest

	client := startFakeClient(t, func(method string, params json.RawMessage) (any, error) {
		if method != "session/request_permission" {
			return nil, errors.New("unexpected request " + method)
		}
		var request PermissionRequest
		if err := json.Unmarshal(params, &request); err != nil {
			return nil, err
		}
		mu.Lock()
		permission = &request
		mu.Unlock()
		return PermissionResponse{Outcome: PermissionOutcome{Outcome: "selected", OptionID: "allow"}}, nil
	}, func(method string, params json.RawMessage) {
		var notification struct {
			Update Update `json:"update"`
		}
		if err := json.Unmarshal(params, &notification); err != nil {
			return
		}
		mu.Lock()
		updates = append(updates, notification.Update.SessionUpdate)
		mu.Unlock()
	})

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := client.Initialize(ctx); err != nil {
		t.Fatalf("initialize: %v", err)
	}
	created, err := client.NewSession(ctx, "/work/proj", nil, "")
	if err != nil {
		t.Fatalf("new session: %v", err)
	}
	result, err := client.Prompt(ctx, created.SessionID, []ContentBlock{{Type: "text", Text: "write a file"}})
	if err != nil {
		t.Fatalf("prompt: %v", err)
	}
	if result.StopReason != "end_turn" || result.Usage == nil || result.Usage.TotalTokens != 12 {
		t.Fatalf("prompt result = %+v", result)
	}
	mu.Lock()
	defer mu.Unlock()
	if permission == nil || len(permission.Options) != 2 {
		t.Fatalf("permission = %+v", permission)
	}
	if permission.Options[0].Kind != "allow_once" || permission.Options[0].OptionID != "allow" {
		t.Fatalf("permission options = %+v", permission.Options)
	}
	want := []string{"agent_thought_chunk", "tool_call", "tool_call_update", "agent_message_chunk", "usage_update"}
	if strings.Join(updates, ",") != strings.Join(want, ",") {
		t.Fatalf("updates = %v, want %v", updates, want)
	}
}

func TestCancelDuringPermission(t *testing.T) {
	permissionSeen := make(chan struct{})
	client := startFakeClient(t, func(method string, params json.RawMessage) (any, error) {
		close(permissionSeen)
		// Never answer: the turn must be cancelled by session/cancel instead.
		select {}
	}, nil)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := client.Initialize(ctx); err != nil {
		t.Fatalf("initialize: %v", err)
	}
	created, err := client.NewSession(ctx, "/work/proj", nil, "")
	if err != nil {
		t.Fatalf("new session: %v", err)
	}

	type promptOutcome struct {
		result *PromptResult
		err    error
	}
	done := make(chan promptOutcome, 1)
	go func() {
		result, err := client.Prompt(context.Background(), created.SessionID, []ContentBlock{{Type: "text", Text: "go"}})
		done <- promptOutcome{result: result, err: err}
	}()
	select {
	case <-permissionSeen:
	case <-time.After(3 * time.Second):
		t.Fatal("permission request not observed")
	}
	if err := client.Cancel(ctx, created.SessionID); err != nil {
		t.Fatalf("cancel: %v", err)
	}
	select {
	case outcome := <-done:
		if outcome.err != nil {
			t.Fatalf("prompt after cancel: %v", outcome.err)
		}
		if outcome.result.StopReason != "cancelled" {
			t.Fatalf("stop reason = %q", outcome.result.StopReason)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("prompt did not return after cancel")
	}
}

func TestUnknownMethodReturnsRPCError(t *testing.T) {
	client := startFakeClient(t, nil, nil)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, err := client.Call(ctx, "session/does-not-exist", map[string]any{})
	var rpcErr *RPCError
	if !errors.As(err, &rpcErr) || rpcErr.Code != -32601 {
		t.Fatalf("err = %v, want -32601", err)
	}
}

func TestCloseIsIdempotent(t *testing.T) {
	client := startFakeClient(t, nil, nil)
	if err := client.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	if err := client.Close(); err != nil {
		t.Fatalf("second close: %v", err)
	}
	select {
	case <-client.Done():
	case <-time.After(3 * time.Second):
		t.Fatal("done channel not closed")
	}
}

func TestCallAfterCloseFails(t *testing.T) {
	client := startFakeClient(t, nil, nil)
	_ = client.Close()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if _, err := client.Initialize(ctx); err == nil {
		t.Fatal("expected call after close to fail")
	}
}
