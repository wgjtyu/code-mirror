package agent

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"code-mirror/apps/agent/internal/acp"
	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

type stubAgyClient struct {
	mu          sync.Mutex
	onRequest   acp.RequestHandler
	onNotify    acp.NotificationHandler
	onExit      func(error)
	sessions    []acp.SessionSummary
	nextID      string
	loadReplay  bool
	loadCount   int
	cancelCount int
	cancelAt    time.Time
	promptFn    func(ctx context.Context, sessionID string, content []acp.ContentBlock) (*acp.PromptResult, error)
	closed      bool
}

func (s *stubAgyClient) Initialize(ctx context.Context) (*acp.InitializeResult, error) {
	return &acp.InitializeResult{
		ProtocolVersion: acp.ProtocolVersion,
		AgentInfo:       acp.AgentInfo{Name: "Stub", Version: "1.5.17"},
		AgentCapabilities: acp.Capabilities{
			LoadSession: true,
			Prompt:      acp.PromptCapabilities{Image: true, EmbeddedContext: true},
			Session:     acp.SessionCapabilities{List: json.RawMessage(`{}`), Close: json.RawMessage(`{}`)},
		},
	}, nil
}
func (s *stubAgyClient) NewSession(ctx context.Context, cwd string, _ []string, _ string) (*acp.NewSessionResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sessions = append(s.sessions, acp.SessionSummary{SessionID: s.nextID, Cwd: cwd, Title: "Stub session"})
	return &acp.NewSessionResult{
		SessionID: s.nextID,
		Models:    &acp.SessionModelState{CurrentModelID: "gemini-4-hydrogen", AvailableModels: []acp.ModelInfo{{ModelID: "gemini-4-hydrogen", Name: "Gemini 4 Hydrogen"}}},
		Modes:     &acp.SessionModeState{CurrentModeID: "default", AvailableModes: []acp.SessionMode{{ID: "default", Name: "Default"}}},
	}, nil
}
func (s *stubAgyClient) LoadSession(ctx context.Context, sessionID, cwd string) (*acp.NewSessionResult, error) {
	s.mu.Lock()
	s.loadCount++
	replay := s.loadReplay
	onNotify := s.onNotify
	s.mu.Unlock()
	time.Sleep(100 * time.Millisecond)
	if replay && onNotify != nil {
		onNotify("session/update", json.RawMessage(`{"sessionId":"`+sessionID+`","update":{"sessionUpdate":"user_message_chunk","content":{"type":"text","text":"replayed"}}}`))
	}
	return &acp.NewSessionResult{
		SessionID: sessionID,
		Models:    &acp.SessionModelState{CurrentModelID: "gemini-4-hydrogen", AvailableModels: []acp.ModelInfo{{ModelID: "gemini-4-hydrogen", Name: "Gemini 4 Hydrogen"}}},
	}, nil
}
func (s *stubAgyClient) ListSessions(ctx context.Context) ([]acp.SessionSummary, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]acp.SessionSummary(nil), s.sessions...), nil
}
func (s *stubAgyClient) CloseSession(ctx context.Context, sessionID string) error { return nil }
func (s *stubAgyClient) Prompt(ctx context.Context, sessionID string, content []acp.ContentBlock) (*acp.PromptResult, error) {
	if s.promptFn != nil {
		return s.promptFn(ctx, sessionID, content)
	}
	return &acp.PromptResult{StopReason: "end_turn"}, nil
}
func (s *stubAgyClient) Cancel(ctx context.Context, sessionID string) error {
	s.mu.Lock()
	s.cancelCount++
	s.cancelAt = time.Now()
	s.mu.Unlock()
	return nil
}
func (s *stubAgyClient) SetModel(ctx context.Context, sessionID, modelID string) error {
	return nil
}
func (s *stubAgyClient) SetMode(ctx context.Context, sessionID, modeID string) error { return nil }
func (s *stubAgyClient) Authenticate(ctx context.Context, methodID string) error     { return nil }
func (s *stubAgyClient) Logout(ctx context.Context) error                            { return nil }
func (s *stubAgyClient) Close() error {
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
	return nil
}
func (s *stubAgyClient) SetHandlers(onRequest acp.RequestHandler, onNotification acp.NotificationHandler) {
	s.mu.Lock()
	s.onRequest, s.onNotify = onRequest, onNotification
	s.mu.Unlock()
}
func (s *stubAgyClient) OnExit(fn func(error)) {
	s.mu.Lock()
	s.onExit = fn
	s.mu.Unlock()
}
func (s *stubAgyClient) PID() int              { return 4242 }
func (s *stubAgyClient) Done() <-chan struct{} { return nil }

func newTestAgyRuntime(t *testing.T, stub *stubAgyClient, roots ...string) *AgyRuntime {
	t.Helper()
	runtime := NewAgyRuntime(Config{WorkspaceRoots: roots}, nil, nil)
	runtime.newReader = func(context.Context) (agyClient, error) { return &stubAgyClient{loadReplay: stub.loadReplay}, nil }
	runtime.newClient = func(ctx context.Context) (agyClient, error) { return stub, nil }
	if err := runtime.Start(context.Background()); err != nil {
		t.Fatalf("start agy runtime: %v", err)
	}
	t.Cleanup(runtime.Stop)
	return runtime
}

func agyEnvelope(t *testing.T, body string) protocol.Envelope {
	t.Helper()
	if len(body) == 0 {
		t.Fatal("empty body")
	}
	return protocol.Envelope{ID: "req-1", Type: protocol.MessageTypeRequest, Method: http.MethodPost, Path: "/cm/coding-agent", CloudOrigin: true, Body: []byte(body)}
}

func TestAgyRuntimeCreateAndList(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "proj")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	stub := &stubAgyClient{nextID: "sess-1"}
	runtime := newTestAgyRuntime(t, stub, root)

	response, err := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"session.create","cwd":"`+project+`","backend":"agy"}`))
	if err != nil || !response.OK {
		t.Fatalf("create: err=%v response=%+v", err, response)
	}
	var created protocol.PiSessionResult
	if err := json.Unmarshal(response.Body, &created); err != nil {
		t.Fatalf("decode create: %v", err)
	}
	if created.Session.Backend != protocol.BackendAgy || created.Session.NativeID != "sess-1" {
		t.Fatalf("created session = %+v", created.Session)
	}

	response, err = runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"session.list","cwd":"`+project+`","backend":"agy"}`))
	if err != nil || !response.OK {
		t.Fatalf("list: err=%v response=%+v", err, response)
	}
	var listed protocol.PiSessionListResults
	if err := json.Unmarshal(response.Body, &listed); err != nil {
		t.Fatalf("decode list: %v", err)
	}
	if len(listed.Sessions) != 1 || listed.Sessions[0].Backend != protocol.BackendAgy {
		t.Fatalf("listed sessions = %+v", listed.Sessions)
	}

	response, err = runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"model.list","cwd":"`+project+`","nativeId":"sess-1","backend":"agy"}`))
	if err != nil || !response.OK {
		t.Fatalf("model list: err=%v response=%+v", err, response)
	}
	var models protocol.PiModelListResult
	if err := json.Unmarshal(response.Body, &models); err != nil {
		t.Fatalf("decode models: %v", err)
	}
	if len(models.Models) != 1 || models.Models[0].ProviderID != "antigravity" || models.Models[0].ModelID != "gemini-4-hydrogen" {
		t.Fatalf("models = %+v", models.Models)
	}
	if models.Current == nil || models.Current.ModelID != "gemini-4-hydrogen" {
		t.Fatalf("current model = %+v", models.Current)
	}
}

func TestAgyRuntimePromptStreamsAndApproval(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "proj")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	stub := &stubAgyClient{nextID: "sess-1"}
	runtime := newTestAgyRuntime(t, stub, root)

	events := make(chan protocol.Envelope, 32)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		_ = runtime.SubscribeEvents(ctx, protocol.Envelope{
			Method: http.MethodGet, Path: "/event", SubscriptionID: "sub-1",
			Target: protocol.RouteTargetPi,
		}, func(event protocol.Envelope) error {
			events <- event
			return nil
		})
	}()
	time.Sleep(50 * time.Millisecond)

	response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"session.create","cwd":"`+project+`","backend":"agy"}`))
	if !response.OK {
		t.Fatalf("create failed: %+v", response)
	}

	var permissionOption string
	turnDone := make(chan struct{})
	stub.mu.Lock()
	stub.promptFn = func(ctx context.Context, sessionID string, content []acp.ContentBlock) (*acp.PromptResult, error) {
		defer close(turnDone)
		stub.mu.Lock()
		onNotify, onRequest := stub.onNotify, stub.onRequest
		stub.mu.Unlock()
		onNotify("session/update", json.RawMessage(`{"sessionId":"sess-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"hello"}}}`))
		onNotify("session/update", json.RawMessage(`{"sessionId":"sess-1","update":{"sessionUpdate":"tool_call","toolCall":{"toolCallId":"call-1","title":"Edit probe.txt","kind":"edit","status":"pending","rawInput":{"Path":"`+project+`/probe.txt"}}}}`))
		result, err := onRequest("session/request_permission", json.RawMessage(`{"sessionId":"sess-1","toolCall":{"toolCallId":"call-1","title":"Edit probe.txt","kind":"edit","status":"pending","rawInput":{"Path":"`+project+`/probe.txt"}},"options":[{"optionId":"allow","name":"Allow","kind":"allow_once"},{"optionId":"deny","name":"Deny","kind":"reject_once"}]}`))
		if err != nil {
			return nil, err
		}
		permissionOption = result.(acp.PermissionResponse).Outcome.OptionID
		onNotify("session/update", json.RawMessage(`{"sessionId":"sess-1","update":{"sessionUpdate":"usage_update","used":123,"size":1000}}`))
		return &acp.PromptResult{StopReason: "end_turn", Usage: &acp.Usage{TotalTokens: 123}}, nil
	}
	stub.mu.Unlock()

	start, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"chat.prompt","cwd":"`+project+`","nativeId":"sess-1","prompt":"hi","backend":"agy"}`))
	if !start.OK {
		t.Fatalf("prompt start failed: %+v", start)
	}

	var approval protocol.PiApprovalEvent
	deadline := time.After(5 * time.Second)
	for approval.Approvals == nil {
		select {
		case event := <-events:
			if event.Event == "pi-approval" {
				if err := json.Unmarshal(event.Body, &approval); err != nil {
					t.Fatalf("decode approval: %v", err)
				}
			}
		case <-deadline:
			t.Fatal("approval event not received")
		}
	}
	if len(approval.Approvals) != 1 || approval.Approvals[0].Tool != "edit" || approval.Approvals[0].Backend != protocol.BackendAgy || approval.Approvals[0].Path != filepath.Join(project, "probe.txt") {
		t.Fatalf("approval = %+v", approval.Approvals)
	}
	respond, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"approval.respond","cwd":"`+project+`","nativeId":"sess-1","approvalId":"`+approval.Approvals[0].ID+`","decision":"once","backend":"agy"}`))
	if !respond.OK {
		t.Fatalf("respond failed: %+v", respond)
	}
	select {
	case <-turnDone:
	case <-time.After(5 * time.Second):
		t.Fatal("turn did not finish")
	}
	if permissionOption != "allow" {
		t.Fatalf("permission option = %q", permissionOption)
	}

	history, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"chat.history","cwd":"`+project+`","nativeId":"sess-1","backend":"agy"}`))
	if !history.OK {
		t.Fatalf("history failed: %+v", history)
	}
	var snapshot protocol.PiChatHistoryResult
	if err := json.Unmarshal(history.Body, &snapshot); err != nil {
		t.Fatalf("decode history: %v", err)
	}
	if len(snapshot.Messages) != 2 || snapshot.Messages[1].Text != "hello" || len(snapshot.Messages[1].Tools) != 1 {
		t.Fatalf("history = %+v", snapshot.Messages)
	}
	if snapshot.ContextUsage == nil || snapshot.ContextUsage.ContextWindow != 1000 {
		t.Fatalf("context usage = %+v", snapshot.ContextUsage)
	}
}

func TestAgyRuntimeRejectsWrongBackendAndOutsideRoots(t *testing.T) {
	root := t.TempDir()
	stub := &stubAgyClient{nextID: "sess-1"}
	runtime := newTestAgyRuntime(t, stub, root)

	wrong, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"session.list","cwd":"`+root+`","backend":"pi"}`))
	if wrong.Status != http.StatusBadRequest {
		t.Fatalf("wrong backend status = %d", wrong.Status)
	}
	outside, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"session.list","cwd":"/etc","backend":"agy"}`))
	if outside.Status != http.StatusBadRequest {
		t.Fatalf("outside roots status = %d", outside.Status)
	}
}

func TestAgyRuntimeGetLoadsSession(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "proj")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	stub := &stubAgyClient{nextID: "sess-2", loadReplay: true, sessions: []acp.SessionSummary{{SessionID: "sess-2", Cwd: project, Title: "Replayed"}}}
	runtime := newTestAgyRuntime(t, stub, root)

	response, err := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"session.get","cwd":"`+project+`","nativeId":"sess-2","backend":"agy"}`))
	if err != nil || !response.OK {
		t.Fatalf("get: err=%v response=%+v", err, response)
	}
	history, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"chat.history","cwd":"`+project+`","nativeId":"sess-2","backend":"agy"}`))
	var snapshot protocol.PiChatHistoryResult
	if err := json.Unmarshal(history.Body, &snapshot); err != nil {
		t.Fatalf("decode history: %v", err)
	}
	if len(snapshot.Messages) != 1 || snapshot.Messages[0].Text != "replayed" {
		t.Fatalf("history = %+v", snapshot.Messages)
	}
}

func TestAgyRuntimeEmitsSessionIndex(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "proj")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	stub := &stubAgyClient{nextID: "sess-1"}
	runtime := newTestAgyRuntime(t, stub, root)

	events := make(chan protocol.Envelope, 16)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		_ = runtime.SubscribeEvents(ctx, protocol.Envelope{
			Method: http.MethodGet, Path: "/event", SubscriptionID: "sub-index",
			Target: protocol.RouteTargetPi,
		}, func(event protocol.Envelope) error {
			events <- event
			return nil
		})
	}()
	time.Sleep(50 * time.Millisecond)

	if response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"session.create","cwd":"`+project+`","backend":"agy"}`)); !response.OK {
		t.Fatalf("create failed: %+v", response)
	}
	deadline := time.After(5 * time.Second)
	for {
		select {
		case event := <-events:
			if event.Event != "pi-session-status-index" {
				continue
			}
			var index protocol.PiSessionStatusIndexEvent
			if err := json.Unmarshal(event.Body, &index); err != nil {
				t.Fatalf("decode index: %v", err)
			}
			if protocol.NormalizeBackend(index.Backend) != protocol.BackendAgy {
				t.Fatalf("index backend = %q", index.Backend)
			}
			// 启动索引可能先到达且为空；继续等待包含会话的事件。
			if len(index.Refs) == 0 {
				continue
			}
			canonical, _ := filepath.EvalSymlinks(project)
			if len(index.Refs) != 1 || index.Refs[0].SessionID != "sess-1" || index.Refs[0].Cwd != canonical {
				t.Fatalf("index refs = %+v", index.Refs)
			}
			return
		case <-deadline:
			t.Fatal("session index not received")
		}
	}
}

func TestAgyRuntimeHistoryLoadsSession(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "proj")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	stub := &stubAgyClient{nextID: "sess-3", loadReplay: true, sessions: []acp.SessionSummary{{SessionID: "sess-3", Cwd: project, Title: "Replayed"}}}
	runtime := newTestAgyRuntime(t, stub, root)

	history, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"chat.history","cwd":"`+project+`","nativeId":"sess-3","backend":"agy"}`))
	if !history.OK {
		t.Fatalf("history failed: %+v", history)
	}
	var snapshot protocol.PiChatHistoryResult
	if err := json.Unmarshal(history.Body, &snapshot); err != nil {
		t.Fatalf("decode history: %v", err)
	}
	if len(snapshot.Messages) != 1 || snapshot.Messages[0].Text != "replayed" {
		t.Fatalf("history = %+v", snapshot.Messages)
	}
}

func TestAgyRuntimeLoadsSessionOnce(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "proj")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	stub := &stubAgyClient{nextID: "sess-4", sessions: []acp.SessionSummary{{SessionID: "sess-4", Cwd: project, Title: "Concurrent"}}}
	runtime := newTestAgyRuntime(t, stub, root)

	var wg sync.WaitGroup
	for _, body := range []string{
		`{"operation":"session.get","cwd":"` + project + `","nativeId":"sess-4","backend":"agy"}`,
		`{"operation":"model.list","cwd":"` + project + `","nativeId":"sess-4","backend":"agy"}`,
	} {
		wg.Add(1)
		go func(payload string) {
			defer wg.Done()
			_, _ = runtime.Handle(context.Background(), agyEnvelope(t, payload))
		}(body)
	}
	wg.Wait()
	stub.mu.Lock()
	count := stub.loadCount
	stub.mu.Unlock()
	if count != 1 {
		t.Fatalf("load calls = %d, want 1", count)
	}
}

func TestAgyRuntimeListMatchesSymlinkedCwd(t *testing.T) {
	root := t.TempDir()
	real := filepath.Join(root, "real")
	if err := os.MkdirAll(real, 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(root, "link")
	if err := os.Symlink(real, link); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	// agy 记录的 cwd 是符号链接形式，Cloud 的项目路径是真实路径。
	stub := &stubAgyClient{nextID: "sess-link", sessions: []acp.SessionSummary{{SessionID: "sess-link", Cwd: link, Title: "Linked"}}}
	runtime := newTestAgyRuntime(t, stub, root)

	response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"session.list","cwd":"`+real+`","backend":"agy"}`))
	if !response.OK {
		t.Fatalf("list failed: %+v", response)
	}
	var listed protocol.PiSessionListResults
	if err := json.Unmarshal(response.Body, &listed); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(listed.Sessions) != 1 || listed.Sessions[0].NativeID != "sess-link" {
		t.Fatalf("sessions = %+v", listed.Sessions)
	}
	canonical, _ := filepath.EvalSymlinks(real)
	if listed.Sessions[0].Cwd != canonical {
		t.Fatalf("cwd = %q, want %q", listed.Sessions[0].Cwd, canonical)
	}
}

func TestAgyRuntimeStartupIndexesSessions(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "proj")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	stub := &stubAgyClient{
		nextID:   "sess-start",
		sessions: []acp.SessionSummary{{SessionID: "sess-start", Cwd: project, Title: "Startup"}},
	}
	runtime := newTestAgyRuntime(t, stub, root)

	events := make(chan protocol.Envelope, 16)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		_ = runtime.SubscribeEvents(ctx, protocol.Envelope{
			Method: http.MethodGet, Path: "/event", SubscriptionID: "sub-start",
			Target: protocol.RouteTargetPi,
		}, func(event protocol.Envelope) error {
			events <- event
			return nil
		})
	}()
	time.Sleep(50 * time.Millisecond)
	runtime.initialIndex()

	deadline := time.After(5 * time.Second)
	for {
		select {
		case event := <-events:
			if event.Event != "pi-session-status-index" {
				continue
			}
			var index protocol.PiSessionStatusIndexEvent
			if err := json.Unmarshal(event.Body, &index); err != nil {
				t.Fatalf("decode index: %v", err)
			}
			if protocol.NormalizeBackend(index.Backend) != protocol.BackendAgy {
				t.Fatalf("index backend = %q", index.Backend)
			}
			if len(index.Refs) == 0 {
				continue
			}
			if len(index.Refs) != 1 || index.Refs[0].SessionID != "sess-start" {
				t.Fatalf("index = %+v", index)
			}
			return
		case <-deadline:
			t.Fatal("startup index not received")
		}
	}
}

func TestAgyRuntimeSubscribeEmitsIndex(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "proj")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	stub := &stubAgyClient{nextID: "sess-sub"}
	runtime := newTestAgyRuntime(t, stub, root)
	runtime.mu.Lock()
	session := runtime.newSessionLocked("sess-sub", project)
	session.Loaded = true
	runtime.mu.Unlock()

	events := make(chan protocol.Envelope, 16)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		_ = runtime.SubscribeEvents(ctx, protocol.Envelope{
			Method: http.MethodGet, Path: "/event", SubscriptionID: "sub-index",
			Target: protocol.RouteTargetPi,
		}, func(event protocol.Envelope) error {
			events <- event
			return nil
		})
	}()

	deadline := time.After(5 * time.Second)
	for {
		select {
		case event := <-events:
			if event.Event != "pi-session-status-index" {
				continue
			}
			var index protocol.PiSessionStatusIndexEvent
			if err := json.Unmarshal(event.Body, &index); err != nil {
				t.Fatalf("decode index: %v", err)
			}
			if len(index.Refs) == 0 || index.Refs[0].SessionID != "sess-sub" {
				continue
			}
			return
		case <-deadline:
			t.Fatal("subscription did not emit a session index")
		}
	}
}

func TestAgyRuntimeStreamsAndReplaysLargeUpdate(t *testing.T) {
	root := t.TempDir()
	runtime := newTestAgyRuntime(t, &stubAgyClient{}, root)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	events := make(chan protocol.Envelope, 64)
	for _, sub := range []string{"relay", "direct"} {
		if err := runtime.SubscribeEvents(ctx, protocol.Envelope{
			Method: http.MethodGet, Path: "/event", SubscriptionID: sub, Target: protocol.RouteTargetPi,
		}, func(event protocol.Envelope) error {
			select {
			case events <- event:
			case <-ctx.Done():
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	}
	runtime.mu.Lock()
	session := runtime.newSessionLocked("sess-large", root)
	session.Loaded = true
	session.Busy = true
	session.Messages = []protocol.PiChatMessage{{ID: "old", Role: "user", Text: "not changed", CreatedAt: agyTimestamp()}}
	before := append([]protocol.PiChatMessage(nil), session.Messages...)
	reply := protocol.PiChatMessage{ID: "reply", Role: "assistant", Text: "start", CreatedAt: agyTimestamp()}
	for i := range 12 {
		reply.Tools = append(reply.Tools, protocol.PiToolCall{
			ID: "tool_" + string(rune('a'+i)), Name: "bash", Status: "completed",
			Input: map[string]any{"command": "echo test"}, Output: strings.Repeat("x", 28<<10),
		})
	}
	session.Messages = append(session.Messages, reply)
	runtime.publishChatLocked(session, before, false)
	before = append([]protocol.PiChatMessage(nil), session.Messages...)
	session.Messages[1].Text += " more"
	session.Busy = false
	runtime.publishChatLocked(session, before, true)
	end, epoch := session.ChatEventID, session.Epoch
	runtime.mu.Unlock()
	if end != 15 {
		t.Fatalf("expected 15 frames, got %d", end)
	}
	seen := map[uint64]int{}
	deadline := time.After(5 * time.Second)
	for seen[end] < 2 {
		select {
		case envelope := <-events:
			if envelope.Event != "pi" {
				continue
			}
			var event protocol.PiChatEvent
			if err := json.Unmarshal(envelope.Body, &event); err != nil || event.Validate() != nil || len(envelope.Body) > protocol.MaxPiEventBytes {
				t.Fatalf("invalid frame: %v size %d", err, len(envelope.Body))
			}
			if event.Type != "chat.patch" || event.PrevEventID != event.EventID-1 || (event.Status == "idle") != (event.EventID == end) {
				t.Fatalf("frame %d: %s %s", event.EventID, event.Type, event.Status)
			}
			for _, msg := range event.Messages {
				if msg.ID != "reply" {
					t.Fatal("retransmitted unchanged message")
				}
			}
			if event.EventID == end-1 && (!event.AppendText || event.Messages[0].Text != " more") {
				t.Fatal("expected a text suffix before completion")
			}
			seen[event.EventID]++
		case <-deadline:
			t.Fatalf("did not receive final frame on both streams: %v", seen)
		}
	}
	for id := uint64(1); id <= end; id++ {
		if seen[id] != 2 {
			t.Fatalf("frame %d seen %d times", id, seen[id])
		}
	}
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	page := runtime.chatReplayLocked("sess-large", root, protocol.ChatReplayCursor{Epoch: epoch, EventID: 6})
	if !page.Available || page.More || len(page.Events) != int(end-6) || page.Events[0].EventID != 7 || page.Events[len(page.Events)-1].Status != "idle" {
		t.Fatalf("bad replay: available %v, more %v, frames %d", page.Available, page.More, len(page.Events))
	}
	runtime.chatJournal = nil
	if runtime.chatReplayLocked("sess-large", root, protocol.ChatReplayCursor{Epoch: epoch, EventID: 6}).Available {
		t.Fatal("evicted range must not be reported available")
	}
}

func TestAgyRuntimeStatus(t *testing.T) {
	stub := &stubAgyClient{nextID: "sess-1"}
	runtime := newTestAgyRuntime(t, stub, t.TempDir())
	status := runtime.Status()
	if status.State != AgyStateReady || status.Version != "1.5.17" || !status.Configured {
		t.Fatalf("status = %+v", status)
	}
	capabilities := runtime.Capabilities()
	if !capabilities.Chat || capabilities.SessionFork || !capabilities.ToolApprovals {
		t.Fatalf("capabilities = %+v", capabilities)
	}
}

func TestAgyWirePathNormalization(t *testing.T) {
	if got := agyWirePath("file:///work/proj/a.txt"); got != "/work/proj/a.txt" {
		t.Fatalf("wire path = %q", got)
	}
	if got := agyWirePath("/work/proj/a.txt"); got != "/work/proj/a.txt" {
		t.Fatalf("plain path = %q", got)
	}
}

func TestAgyToolInputPrefersRawPath(t *testing.T) {
	call := acp.ToolCall{
		Kind:      "edit",
		Locations: []acp.ToolLocation{{Path: "file:///work/proj/other.txt"}},
		RawInput:  json.RawMessage(`{"Path":"/work/proj/a.txt"}`),
	}
	input := agyToolInput(call, "/work/proj")
	if input["path"] != "a.txt" {
		t.Fatalf("tool input = %+v", input)
	}
}

func TestAgyApprovalScopeNormalizesFileURI(t *testing.T) {
	path, command := agyApprovalScope(acp.ToolCall{
		Kind:      "edit",
		Locations: []acp.ToolLocation{{Path: "file:///work/proj/a.txt"}},
	})
	if path != "/work/proj/a.txt" || command != "" {
		t.Fatalf("scope = (%q, %q)", path, command)
	}
}

func TestAgyPartialToolUpdateKeepsFields(t *testing.T) {
	runtime := NewAgyRuntime(Config{}, nil, nil)
	session := runtime.newSessionLocked("sess-tool", "/work/proj")
	runtime.mu.Lock()
	index := runtime.assistantIndexLocked(session)
	runtime.applyToolCallLocked(session, index, acp.ToolCall{
		ToolCallID: "call-1", Kind: "edit", Status: "pending",
		RawInput: json.RawMessage(`{"Path":"/work/proj/a.txt"}`),
	})
	runtime.applyToolCallLocked(session, index, acp.ToolCall{ToolCallID: "call-1", Status: "completed"})
	tool := session.Messages[index].Tools[0]
	runtime.mu.Unlock()

	if tool.Name != "write" || tool.Status != "completed" {
		t.Fatalf("tool = %+v", tool)
	}
	if tool.Input["path"] != "a.txt" {
		t.Fatalf("tool input = %+v", tool.Input)
	}
	if len(session.Messages[index].Tools) != 1 {
		t.Fatalf("tools = %+v", session.Messages[index].Tools)
	}
}

func TestAgyApprovalUnknownKindUsesCommand(t *testing.T) {
	approval, err := agyApproval(acp.PermissionRequest{
		SessionID: "sess-1",
		ToolCall:  &acp.ToolCall{Kind: "fetch", Title: "Fetch URL"},
	}, "/work/proj")
	if err != nil {
		t.Fatalf("approval: %v", err)
	}
	if approval.Tool != "bash" || approval.Command != "antigravity:FetchURL" || approval.Path != "" {
		t.Fatalf("approval = %+v", approval)
	}
}

func TestAgyRuntimeEmitsCompletionNotify(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "proj")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	emitter := NewPiNotifyEmitter(zap.NewNop())
	stub := &stubAgyClient{nextID: "sess-1"}
	runtime := NewAgyRuntime(Config{WorkspaceRoots: []string{root}}, zap.NewNop(), emitter)
	runtime.newClient = func(context.Context) (agyClient, error) { return stub, nil }
	if err := runtime.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer runtime.Stop()

	if response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"session.create","cwd":"`+project+`","backend":"agy"}`)); !response.OK {
		t.Fatalf("create: %+v", response)
	}
	if response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"chat.prompt","cwd":"`+project+`","nativeId":"sess-1","prompt":"hi","backend":"agy"}`)); !response.OK {
		t.Fatalf("prompt: %+v", response)
	}
	waitForAgyIdle(t, runtime, project, "sess-1")

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	event, ok := emitter.next(ctx)
	if !ok || event.Kind != protocol.PiNotifyCompleted {
		t.Fatalf("notify event = %+v ok=%t", event, ok)
	}
	if event.NativeSessionID != "sess-1" {
		t.Fatalf("notify session = %q", event.NativeSessionID)
	}
}

func TestAgyRuntimeCancelClearsApproval(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "proj")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	emitter := NewPiNotifyEmitter(zap.NewNop())
	stub := &stubAgyClient{nextID: "sess-1"}
	runtime := NewAgyRuntime(Config{WorkspaceRoots: []string{root}}, zap.NewNop(), emitter)
	runtime.newClient = func(context.Context) (agyClient, error) { return stub, nil }
	if err := runtime.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer runtime.Stop()
	if response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"session.create","cwd":"`+project+`","backend":"agy"}`)); !response.OK {
		t.Fatalf("create: %+v", response)
	}

	var permissionOutcome acp.PermissionOutcome
	turnDone := make(chan struct{})
	stub.mu.Lock()
	stub.promptFn = func(ctx context.Context, sessionID string, content []acp.ContentBlock) (*acp.PromptResult, error) {
		defer close(turnDone)
		stub.mu.Lock()
		onNotify, onRequest := stub.onNotify, stub.onRequest
		stub.mu.Unlock()
		onNotify("session/update", json.RawMessage(`{"sessionId":"sess-1","update":{"sessionUpdate":"tool_call","toolCall":{"toolCallId":"call-1","title":"Edit","kind":"edit","status":"pending"}}}`))
		result, err := onRequest("session/request_permission", json.RawMessage(`{"sessionId":"sess-1","toolCall":{"toolCallId":"call-1","title":"Edit","kind":"edit","status":"pending"},"options":[{"optionId":"allow","name":"Allow","kind":"allow_once"},{"optionId":"deny","name":"Deny","kind":"reject_once"}]}`))
		if err != nil {
			return nil, err
		}
		permissionOutcome = result.(acp.PermissionResponse).Outcome
		return &acp.PromptResult{StopReason: "cancelled"}, nil
	}
	stub.mu.Unlock()

	if response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"chat.prompt","cwd":"`+project+`","nativeId":"sess-1","prompt":"go","backend":"agy"}`)); !response.OK {
		t.Fatalf("prompt: %+v", response)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	event, ok := emitter.next(ctx)
	if !ok || event.Kind != protocol.PiNotifyApprovalPending {
		t.Fatalf("approval notify = %+v ok=%t", event, ok)
	}

	if response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"chat.cancel","cwd":"`+project+`","nativeId":"sess-1","backend":"agy"}`)); !response.OK {
		t.Fatalf("cancel: %+v", response)
	}
	select {
	case <-turnDone:
	case <-time.After(3 * time.Second):
		t.Fatal("turn did not finish after cancel")
	}
	if permissionOutcome.Outcome != "cancelled" || permissionOutcome.OptionID != "" {
		t.Fatalf("permission outcome = %+v", permissionOutcome)
	}
	runtime.mu.Lock()
	pending := len(runtime.approvals)
	runtime.mu.Unlock()
	if pending != 0 {
		t.Fatalf("pending approvals = %d", pending)
	}
}

func TestAgyRuntimeChatCancelStopsTurnWithoutTimeoutError(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "proj")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{})
	stub := &stubAgyClient{nextID: "sess-cancel"}
	stub.promptFn = func(ctx context.Context, sessionID string, content []acp.ContentBlock) (*acp.PromptResult, error) {
		close(started)
		<-ctx.Done()
		return nil, ctx.Err()
	}
	runtime := NewAgyRuntime(Config{WorkspaceRoots: []string{root}}, zap.NewNop(), nil)
	runtime.newClient = func(context.Context) (agyClient, error) { return stub, nil }
	if err := runtime.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer runtime.Stop()
	if response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"session.create","cwd":"`+project+`","backend":"agy"}`)); !response.OK {
		t.Fatalf("create: %+v", response)
	}
	if response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"chat.prompt","cwd":"`+project+`","nativeId":"sess-cancel","prompt":"go","backend":"agy"}`)); !response.OK {
		t.Fatalf("prompt: %+v", response)
	}
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("turn did not start")
	}
	if response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"chat.cancel","cwd":"`+project+`","nativeId":"sess-cancel","backend":"agy"}`)); !response.OK {
		t.Fatalf("cancel: %+v", response)
	}
	waitForAgyIdle(t, runtime, project, "sess-cancel")
	runtime.mu.Lock()
	messages := append([]protocol.PiChatMessage(nil), runtime.sessions["sess-cancel"].Messages...)
	runtime.mu.Unlock()
	for _, message := range messages {
		if message.Error != nil {
			t.Fatalf("cancel added error message: %+v", message.Error)
		}
	}
}

func waitForAgyIdle(t *testing.T, runtime *AgyRuntime, cwd, sessionID string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		history, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"chat.history","cwd":"`+cwd+`","nativeId":"`+sessionID+`","backend":"agy"}`))
		var snapshot protocol.PiChatHistoryResult
		if history.OK && json.Unmarshal(history.Body, &snapshot) == nil && snapshot.Status == "idle" {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("session did not become idle")
}

func TestAgyRuntimePlanAndCommands(t *testing.T) {
	runtime := NewAgyRuntime(Config{}, nil, nil)
	session := runtime.newSessionLocked("sess-plan", "/work/proj")
	session.Loaded = true

	runtime.handleNotification("session/update", json.RawMessage(`{"sessionId":"sess-plan","update":{"sessionUpdate":"plan","entries":[{"content":"Step one","status":"completed"},{"content":"Step two","status":"in_progress"}]}}`))
	runtime.handleNotification("session/update", json.RawMessage(`{"sessionId":"sess-plan","update":{"sessionUpdate":"available_commands_update","availableCommands":[{"name":"compact","description":"Compact the conversation"},{"name":"goal","description":"Run to a goal"}]}}`))
	runtime.handleNotification("session/update", json.RawMessage(`{"sessionId":"sess-plan","update":{"sessionUpdate":"plan","entries":[{"content":"Step one","status":"completed"}]}}`))

	runtime.mu.Lock()
	messages := append([]protocol.PiChatMessage(nil), session.Messages...)
	commands := append([]protocol.PiCommand(nil), session.Commands...)
	runtime.mu.Unlock()
	if len(messages) != 1 {
		t.Fatalf("plan message count = %d", len(messages))
	}
	if !strings.Contains(messages[0].Text, "Step one") || strings.Contains(messages[0].Text, "Step two") {
		t.Fatalf("plan text = %q", messages[0].Text)
	}
	if !strings.Contains(messages[0].Text, "- [x] Step one") {
		t.Fatalf("plan text = %q", messages[0].Text)
	}
	if len(commands) != 2 || commands[0].Name != "compact" || commands[1].Name != "goal" {
		t.Fatalf("commands = %+v", commands)
	}
	public := agyPublicSession(session)
	if len(public.Commands) != 2 {
		t.Fatalf("public commands = %+v", public.Commands)
	}
}

func TestAgyToolInputSubagent(t *testing.T) {
	call := acp.ToolCall{Name: "invoke_subagent", Title: "Researcher", Kind: ""}
	if name := agyToolName(call); name != "bash" {
		t.Fatalf("tool name = %q", name)
	}
	input := agyToolInput(call, "/work/proj")
	if input["command"] != "subagent: Researcher" {
		t.Fatalf("input = %+v", input)
	}
}

func TestAgyRuntimeTurnFailureShowsError(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "proj")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	stub := &stubAgyClient{nextID: "sess-1"}
	stub.promptFn = func(context.Context, string, []acp.ContentBlock) (*acp.PromptResult, error) {
		return nil, context.DeadlineExceeded
	}
	runtime := NewAgyRuntime(Config{WorkspaceRoots: []string{root}}, zap.NewNop(), nil)
	runtime.newClient = func(context.Context) (agyClient, error) { return stub, nil }
	if err := runtime.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer runtime.Stop()
	if response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"session.create","cwd":"`+project+`","backend":"agy"}`)); !response.OK {
		t.Fatalf("create: %+v", response)
	}
	if response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"chat.prompt","cwd":"`+project+`","nativeId":"sess-1","prompt":"hi","backend":"agy"}`)); !response.OK {
		t.Fatalf("prompt: %+v", response)
	}
	waitForAgyIdle(t, runtime, project, "sess-1")

	history, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"chat.history","cwd":"`+project+`","nativeId":"sess-1","backend":"agy"}`))
	var snapshot protocol.PiChatHistoryResult
	if err := json.Unmarshal(history.Body, &snapshot); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(snapshot.Messages) < 2 {
		t.Fatalf("messages = %+v", snapshot.Messages)
	}
	last := snapshot.Messages[len(snapshot.Messages)-1]
	if last.Role != "assistant" || last.Error == nil || last.Error.Reason != "error" {
		t.Fatalf("last message = %+v", last)
	}
	stub.mu.Lock()
	cancels := stub.cancelCount
	stub.mu.Unlock()
	if cancels == 0 {
		t.Fatal("failed turn did not cancel the agent turn")
	}
}

func TestAgyRuntimeFirstPromptClearsStaleTurnButLoadDoesNot(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "proj")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	stub := &stubAgyClient{nextID: "sess-load", sessions: []acp.SessionSummary{{SessionID: "sess-load", Cwd: project, Title: "Loaded"}}}
	runtime := newTestAgyRuntime(t, stub, root)
	if response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"session.get","cwd":"`+project+`","nativeId":"sess-load","backend":"agy"}`)); !response.OK {
		t.Fatalf("get: %+v", response)
	}
	stub.mu.Lock()
	cancels := stub.cancelCount
	stub.mu.Unlock()
	if cancels != 0 {
		t.Fatal("reading history cancelled a turn")
	}
	if response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"chat.prompt","cwd":"`+project+`","nativeId":"sess-load","backend":"agy","prompt":"hello"}`)); !response.OK {
		t.Fatal("prompt failed")
	}
	stub.mu.Lock()
	defer stub.mu.Unlock()
	if stub.cancelCount != 1 {
		t.Fatal("first explicit prompt did not clear stale turn")
	}
}

func TestAgyRuntimeTurnStartWatchdog(t *testing.T) {
	previous := agyTurnStall
	agyTurnStall = 100 * time.Millisecond
	defer func() { agyTurnStall = previous }()

	root := t.TempDir()
	project := filepath.Join(root, "proj")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	stub := &stubAgyClient{nextID: "sess-watch"}
	stub.promptFn = func(ctx context.Context, sessionID string, content []acp.ContentBlock) (*acp.PromptResult, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	runtime := NewAgyRuntime(Config{WorkspaceRoots: []string{root}}, zap.NewNop(), nil)
	runtime.newClient = func(context.Context) (agyClient, error) { return stub, nil }
	if err := runtime.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer runtime.Stop()
	if response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"session.create","cwd":"`+project+`","backend":"agy"}`)); !response.OK {
		t.Fatalf("create: %+v", response)
	}
	if response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"chat.prompt","cwd":"`+project+`","nativeId":"sess-watch","prompt":"hi","backend":"agy"}`)); !response.OK {
		t.Fatalf("prompt: %+v", response)
	}
	waitForAgyIdle(t, runtime, project, "sess-watch")
	history, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"chat.history","cwd":"`+project+`","nativeId":"sess-watch","backend":"agy"}`))
	var snapshot protocol.PiChatHistoryResult
	if err := json.Unmarshal(history.Body, &snapshot); err != nil {
		t.Fatalf("decode: %v", err)
	}
	last := snapshot.Messages[len(snapshot.Messages)-1]
	if last.Error == nil || last.Error.Message != "Antigravity turn timed out" {
		t.Fatalf("last message = %+v", last)
	}
	stub.mu.Lock()
	cancels := stub.cancelCount
	stub.mu.Unlock()
	if cancels == 0 {
		t.Fatal("watchdog did not cancel the stuck turn")
	}
}

func TestAgyRuntimeSubscribeReturnsImmediately(t *testing.T) {
	root := t.TempDir()
	stub := &stubAgyClient{nextID: "sess-sub"}
	runtime := newTestAgyRuntime(t, stub, root)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	start := time.Now()
	err := runtime.SubscribeEvents(ctx, protocol.Envelope{
		Method: http.MethodGet, Path: "/event", SubscriptionID: "sub-fast",
		Target: protocol.RouteTargetPi,
	}, func(protocol.Envelope) error { return nil })
	if err != nil {
		t.Fatalf("subscribe: %v", err)
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("subscribe blocked for %s", elapsed)
	}
}

func TestAgyRuntimeDeletedSessionHidden(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "proj")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	stub := &stubAgyClient{nextID: "sess-delete", sessions: []acp.SessionSummary{{SessionID: "sess-delete", Cwd: project, Title: "Delete me"}}}
	runtime := newTestAgyRuntime(t, stub, root)
	if response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"session.delete","cwd":"`+project+`","nativeId":"sess-delete","backend":"agy"}`)); !response.OK {
		t.Fatalf("delete: %+v", response)
	}
	response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"session.list","cwd":"`+project+`","backend":"agy"}`))
	var listed protocol.PiSessionListResults
	if err := json.Unmarshal(response.Body, &listed); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(listed.Sessions) != 0 {
		t.Fatalf("deleted session still listed: %+v", listed.Sessions)
	}
}

func TestAgyRuntimeWatchdogSkipsPendingApproval(t *testing.T) {
	previous := agyTurnStall
	agyTurnStall = 3 * time.Second
	defer func() { agyTurnStall = previous }()

	root := t.TempDir()
	project := filepath.Join(root, "proj")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	stub := &stubAgyClient{nextID: "sess-approval"}
	stub.promptFn = func(ctx context.Context, sessionID string, content []acp.ContentBlock) (*acp.PromptResult, error) {
		stub.mu.Lock()
		onRequest := stub.onRequest
		stub.mu.Unlock()
		if _, err := onRequest("session/request_permission", json.RawMessage(`{"sessionId":"sess-approval","toolCall":{"toolCallId":"call-1","title":"Run","kind":"execute","status":"pending","rawInput":{"CommandLine":"echo hi"}},"options":[{"optionId":"allow","name":"Allow","kind":"allow_once"},{"optionId":"deny","name":"Deny","kind":"reject_once"}]}`)); err != nil {
			return nil, err
		}
		return &acp.PromptResult{StopReason: "end_turn"}, nil
	}
	runtime := NewAgyRuntime(Config{WorkspaceRoots: []string{root}}, zap.NewNop(), nil)
	runtime.newClient = func(context.Context) (agyClient, error) { return stub, nil }
	if err := runtime.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer runtime.Stop()
	if response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"session.create","cwd":"`+project+`","backend":"agy"}`)); !response.OK {
		t.Fatalf("create: %+v", response)
	}
	if response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"chat.prompt","cwd":"`+project+`","nativeId":"sess-approval","prompt":"go","backend":"agy"}`)); !response.OK {
		t.Fatalf("prompt: %+v", response)
	}

	var approvalID string
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && approvalID == "" {
		runtime.mu.Lock()
		for id := range runtime.approvals {
			approvalID = id
		}
		runtime.mu.Unlock()
		time.Sleep(20 * time.Millisecond)
	}
	if approvalID == "" {
		t.Fatal("approval was not registered")
	}
	time.Sleep(3200 * time.Millisecond)
	stub.mu.Lock()
	cancels := stub.cancelCount
	stub.mu.Unlock()
	if cancels != 0 {
		t.Fatalf("watchdog canceled a turn waiting for approval (%d)", cancels)
	}
	if response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"approval.respond","cwd":"`+project+`","nativeId":"sess-approval","approvalId":"`+approvalID+`","decision":"once","backend":"agy"}`)); !response.OK {
		t.Fatalf("respond: %+v", response)
	}
	waitForAgyIdle(t, runtime, project, "sess-approval")
}

type stubAgyReviewer struct {
	mu       sync.Mutex
	requests []agyApprovalReviewRequest
	store    *PiApprovalStore
	reviewFn func(ctx context.Context, req agyApprovalReviewRequest) agyApprovalReviewResult
}

func (s *stubAgyReviewer) ReviewExternalApproval(ctx context.Context, req agyApprovalReviewRequest) agyApprovalReviewResult {
	s.mu.Lock()
	s.requests = append(s.requests, req)
	fn := s.reviewFn
	s.mu.Unlock()
	if fn != nil {
		return fn(ctx, req)
	}
	return agyApprovalReviewResult{Enabled: false}
}

func (s *stubAgyReviewer) ApprovalStore() (*PiApprovalStore, error) {
	return s.store, nil
}

func TestAgyRuntimeAutoApprovesWithLLMReviewerAndAuditsHistory(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "proj")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	store, err := openPiApprovalStore(filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatalf("open approval store: %v", err)
	}
	defer store.Close()

	var permissionReply acp.PermissionResponse
	stub := &stubAgyClient{nextID: "sess-auto"}
	stub.promptFn = func(ctx context.Context, sessionID string, content []acp.ContentBlock) (*acp.PromptResult, error) {
		stub.mu.Lock()
		onRequest := stub.onRequest
		stub.mu.Unlock()
		answer, reqErr := onRequest("session/request_permission", json.RawMessage(`{"sessionId":"sess-auto","toolCall":{"toolCallId":"call-auto","title":"Run tests","kind":"execute","status":"pending","rawInput":{"CommandLine":"go test ./..."}},"options":[{"optionId":"allow-1","name":"Allow once","kind":"allow_once"},{"optionId":"deny-1","name":"Reject once","kind":"reject_once"}]}`))
		if reqErr != nil {
			return nil, reqErr
		}
		permissionReply = answer.(acp.PermissionResponse)
		return &acp.PromptResult{StopReason: "end_turn"}, nil
	}

	notify := NewPiNotifyEmitter(zap.NewNop())
	reviewer := &stubAgyReviewer{
		store: store,
		reviewFn: func(ctx context.Context, req agyApprovalReviewRequest) agyApprovalReviewResult {
			return agyApprovalReviewResult{
				Enabled:    true,
				Outcome:    protocol.PiApprovalReviewAllow,
				Reason:     "Safe workspace test execution.",
				ProviderID: "review-provider",
				ModelID:    "review-model",
				Policy:     piApprovalReviewPolicy,
				DurationMs: 42,
			}
		},
	}
	runtime := NewAgyRuntime(Config{DeviceID: "device-test", WorkspaceRoots: []string{root}}, zap.NewNop(), notify)
	runtime.SetApprovalReviewer(reviewer)
	runtime.newClient = func(context.Context) (agyClient, error) { return stub, nil }
	if err := runtime.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer runtime.Stop()

	if response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"session.create","cwd":"`+project+`","backend":"agy"}`)); !response.OK {
		t.Fatalf("create: %+v", response)
	}
	if response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"chat.prompt","cwd":"`+project+`","nativeId":"sess-auto","prompt":"please run go tests","backend":"agy"}`)); !response.OK {
		t.Fatalf("prompt: %+v", response)
	}
	waitForAgyIdle(t, runtime, project, "sess-auto")

	if permissionReply.Outcome.Outcome != "selected" || permissionReply.Outcome.OptionID != "allow-1" {
		t.Fatalf("permission reply = %+v, want selected allow-1", permissionReply)
	}
	reviewer.mu.Lock()
	if len(reviewer.requests) != 1 {
		reviewer.mu.Unlock()
		t.Fatalf("review requests = %d, want 1", len(reviewer.requests))
	}
	req := reviewer.requests[0]
	reviewer.mu.Unlock()
	if req.Tool != protocol.PiApprovalToolBash || req.Command != "go test ./..." || !strings.Contains(req.Transcript, "user: please run go tests") {
		t.Fatalf("review request = %+v", req)
	}
	notifyCtx, notifyCancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer notifyCancel()
	for {
		ev, ok := notify.next(notifyCtx)
		if !ok {
			break
		}
		notify.processed()
		if ev.Kind == protocol.PiNotifyApprovalPending {
			t.Fatalf("auto-approved request should not emit pending notification: %+v", ev)
		}
	}

	historyResp, err := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"approval.history","cwd":"`+project+`","nativeId":"sess-auto","offset":0,"limit":10,"backend":"agy"}`))
	if err != nil || !historyResp.OK {
		t.Fatalf("approval.history: err=%v resp=%+v", err, historyResp)
	}
	var history protocol.PiApprovalHistoryResult
	if err := json.Unmarshal(historyResp.Body, &history); err != nil {
		t.Fatalf("decode history: %v", err)
	}
	if len(history.Items) != 1 {
		t.Fatalf("history items = %+v, want 1", history.Items)
	}
	item := history.Items[0]
	if item.Decision != protocol.PiApprovalDecisionOnce || item.DecisionSource != protocol.PiApprovalSourceLLM || item.ReviewerOutcome != protocol.PiApprovalReviewAllow || item.Status != protocol.PiApprovalStatusSucceeded || item.ProviderID != "review-provider" || item.ModelID != "review-model" {
		t.Fatalf("history item = %+v", item)
	}

	// 删除会话必须同步清理本地审批历史。
	if delResp, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"session.delete","cwd":"`+project+`","nativeId":"sess-auto","backend":"agy"}`)); !delResp.OK {
		t.Fatalf("delete: %+v", delResp)
	}
	canonicalProject, _ := filepath.EvalSymlinks(project)
	afterDelete, err := store.ListHistory("device-test", "sess-auto", canonicalProject, 0, 10)
	if err != nil {
		t.Fatalf("list after delete: %v", err)
	}
	if len(afterDelete.Items) != 0 {
		t.Fatalf("history not deleted: %+v", afterDelete.Items)
	}
}

func TestAgyRuntimeEscalatesAndFailsClosedToHumanApproval(t *testing.T) {
	root := t.TempDir()
	project := filepath.Join(root, "proj")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	store, err := openPiApprovalStore(filepath.Join(t.TempDir(), "state.db"))
	if err != nil {
		t.Fatalf("open approval store: %v", err)
	}
	defer store.Close()

	var results []acp.PermissionResponse
	stub := &stubAgyClient{nextID: "sess-escalate"}
	stub.promptFn = func(ctx context.Context, sessionID string, content []acp.ContentBlock) (*acp.PromptResult, error) {
		stub.mu.Lock()
		onRequest := stub.onRequest
		stub.mu.Unlock()
		first, err := onRequest("session/request_permission", json.RawMessage(`{"sessionId":"sess-escalate","toolCall":{"toolCallId":"call-1","title":"Delete","kind":"execute","status":"pending","rawInput":{"CommandLine":"rm -rf build"}},"options":[{"optionId":"allow-1","name":"Allow once","kind":"allow_once"},{"optionId":"deny-1","name":"Reject once","kind":"reject_once"}]}`))
		if err != nil {
			return nil, err
		}
		second, err := onRequest("session/request_permission", json.RawMessage(`{"sessionId":"sess-escalate","toolCall":{"toolCallId":"call-2","title":"Network","kind":"execute","status":"pending","rawInput":{"CommandLine":"curl https://example.com"}},"options":[{"optionId":"allow-2","name":"Allow once","kind":"allow_once"},{"optionId":"deny-2","name":"Reject once","kind":"reject_once"}]}`))
		if err != nil {
			return nil, err
		}
		results = append(results, first.(acp.PermissionResponse), second.(acp.PermissionResponse))
		return &acp.PromptResult{StopReason: "end_turn"}, nil
	}

	callNum := 0
	reviewer := &stubAgyReviewer{
		store: store,
		reviewFn: func(ctx context.Context, req agyApprovalReviewRequest) agyApprovalReviewResult {
			callNum++
			if callNum == 1 {
				return agyApprovalReviewResult{
					Enabled:    true,
					Outcome:    protocol.PiApprovalReviewEscalate,
					Reason:     "Deleting files requires human confirmation.",
					ProviderID: "review-provider",
					ModelID:    "review-model",
					Policy:     piApprovalReviewPolicy,
					DurationMs: 18,
				}
			}
			return agyApprovalReviewResult{
				Enabled:    true,
				Outcome:    protocol.PiApprovalReviewError,
				Reason:     "reviewer_provider_unavailable",
				ProviderID: "review-provider",
				ModelID:    "review-model",
				Policy:     piApprovalReviewPolicy,
				DurationMs: 9,
			}
		},
	}

	runtime := NewAgyRuntime(Config{DeviceID: "device-test", WorkspaceRoots: []string{root}}, zap.NewNop(), nil)
	runtime.SetApprovalReviewer(reviewer)
	runtime.newClient = func(context.Context) (agyClient, error) { return stub, nil }
	if err := runtime.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer runtime.Stop()

	if response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"session.create","cwd":"`+project+`","backend":"agy"}`)); !response.OK {
		t.Fatalf("create: %+v", response)
	}
	if response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"chat.prompt","cwd":"`+project+`","nativeId":"sess-escalate","prompt":"clean up","backend":"agy"}`)); !response.OK {
		t.Fatalf("prompt: %+v", response)
	}

	waitPending := func() protocol.PiApproval {
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			runtime.mu.Lock()
			for _, pending := range runtime.approvals {
				approval := pending.approval
				runtime.mu.Unlock()
				return approval
			}
			runtime.mu.Unlock()
			time.Sleep(15 * time.Millisecond)
		}
		t.Fatal("pending approval did not arrive")
		return protocol.PiApproval{}
	}

	firstApproval := waitPending()
	if firstApproval.ReviewerFeedback != "Deleting files requires human confirmation." || firstApproval.Backend != protocol.BackendAgy {
		t.Fatalf("first approval = %+v", firstApproval)
	}
	if resp, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"approval.respond","cwd":"`+project+`","nativeId":"sess-escalate","approvalId":"`+firstApproval.ID+`","decision":"reject","backend":"agy"}`)); !resp.OK {
		t.Fatalf("reject first: %+v", resp)
	}

	secondApproval := waitPending()
	if secondApproval.ReviewerFeedback != "" {
		t.Fatalf("reviewer error must not populate reviewerFeedback: %q", secondApproval.ReviewerFeedback)
	}
	if resp, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"approval.respond","cwd":"`+project+`","nativeId":"sess-escalate","approvalId":"`+secondApproval.ID+`","decision":"once","backend":"agy"}`)); !resp.OK {
		t.Fatalf("allow second: %+v", resp)
	}
	waitForAgyIdle(t, runtime, project, "sess-escalate")

	if len(results) != 2 || results[0].Outcome.OptionID != "deny-1" || results[1].Outcome.OptionID != "allow-2" {
		t.Fatalf("permission replies = %+v", results)
	}

	historyResp, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"approval.history","cwd":"`+project+`","nativeId":"sess-escalate","offset":0,"limit":10,"backend":"agy"}`))
	var history protocol.PiApprovalHistoryResult
	if err := json.Unmarshal(historyResp.Body, &history); err != nil {
		t.Fatalf("decode history: %v", err)
	}
	if len(history.Items) != 2 {
		t.Fatalf("history = %+v", history.Items)
	}
	byCmd := map[string]protocol.PiApprovalHistoryItem{}
	for _, item := range history.Items {
		byCmd[item.Command] = item
	}
	if item := byCmd["rm -rf build"]; item.Decision != protocol.PiApprovalDecisionReject || item.DecisionSource != protocol.PiApprovalSourceUser || item.ReviewerOutcome != protocol.PiApprovalReviewEscalate || item.Status != protocol.PiApprovalStatusRejected {
		t.Fatalf("escalated history item = %+v", item)
	}
	if item := byCmd["curl https://example.com"]; item.Decision != protocol.PiApprovalDecisionOnce || item.DecisionSource != protocol.PiApprovalSourceUser || item.ReviewerOutcome != protocol.PiApprovalReviewError || item.Reason != "reviewer_provider_unavailable" || item.Status != protocol.PiApprovalStatusSucceeded {
		t.Fatalf("error history item = %+v", item)
	}
}

func TestAgyRuntimeWatchdogAndCancelDuringLLMReview(t *testing.T) {
	previous := agyTurnStall
	agyTurnStall = 150 * time.Millisecond
	defer func() { agyTurnStall = previous }()

	root := t.TempDir()
	project := filepath.Join(root, "proj")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}

	reviewStarted := make(chan struct{})
	reviewCanceled := make(chan struct{})
	var reply acp.PermissionResponse
	stub := &stubAgyClient{nextID: "sess-review-cancel"}
	stub.promptFn = func(ctx context.Context, sessionID string, content []acp.ContentBlock) (*acp.PromptResult, error) {
		stub.mu.Lock()
		onRequest := stub.onRequest
		stub.mu.Unlock()
		ans, err := onRequest("session/request_permission", json.RawMessage(`{"sessionId":"sess-review-cancel","toolCall":{"toolCallId":"call-1","title":"Run","kind":"execute","status":"pending","rawInput":{"CommandLine":"echo slow"}},"options":[{"optionId":"allow","name":"Allow","kind":"allow_once"}]}`))
		if err != nil {
			return nil, err
		}
		reply = ans.(acp.PermissionResponse)
		return &acp.PromptResult{StopReason: "cancelled"}, nil
	}
	reviewer := &stubAgyReviewer{
		reviewFn: func(ctx context.Context, req agyApprovalReviewRequest) agyApprovalReviewResult {
			close(reviewStarted)
			<-ctx.Done()
			close(reviewCanceled)
			return agyApprovalReviewResult{Enabled: true, Outcome: protocol.PiApprovalReviewError, Reason: "reviewer_canceled"}
		},
	}

	runtime := NewAgyRuntime(Config{WorkspaceRoots: []string{root}}, zap.NewNop(), nil)
	runtime.SetApprovalReviewer(reviewer)
	runtime.newClient = func(context.Context) (agyClient, error) { return stub, nil }
	if err := runtime.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer runtime.Stop()

	if response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"session.create","cwd":"`+project+`","backend":"agy"}`)); !response.OK {
		t.Fatalf("create: %+v", response)
	}
	if response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"chat.prompt","cwd":"`+project+`","nativeId":"sess-review-cancel","prompt":"go","backend":"agy"}`)); !response.OK {
		t.Fatalf("prompt: %+v", response)
	}

	<-reviewStarted
	// 等待超过停摆阈值，确认看门狗不会在自动审查进行中误杀轮次。
	time.Sleep(350 * time.Millisecond)
	stub.mu.Lock()
	cancelsBefore := stub.cancelCount
	stub.mu.Unlock()
	if cancelsBefore != 0 {
		t.Fatalf("watchdog canceled a turn while LLM review was running (%d)", cancelsBefore)
	}

	// 用户取消轮次必须立即中断在途审查，不得再生成人工审批卡片。
	if response, _ := runtime.Handle(context.Background(), agyEnvelope(t, `{"operation":"chat.cancel","cwd":"`+project+`","nativeId":"sess-review-cancel","backend":"agy"}`)); !response.OK {
		t.Fatalf("cancel: %+v", response)
	}
	select {
	case <-reviewCanceled:
	case <-time.After(2 * time.Second):
		t.Fatal("in-flight review was not canceled by chat.cancel")
	}
	waitForAgyIdle(t, runtime, project, "sess-review-cancel")
	if reply.Outcome.Outcome != "cancelled" {
		t.Fatalf("permission reply after cancel = %+v, want cancelled", reply)
	}
	runtime.mu.Lock()
	pending := len(runtime.approvals)
	runtime.mu.Unlock()
	if pending != 0 {
		t.Fatalf("canceled review leaked %d pending approvals", pending)
	}
}
