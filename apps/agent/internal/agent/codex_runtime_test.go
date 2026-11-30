package agent

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"code-mirror/apps/agent/internal/codexrpc"
	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

type fakeCodexClient struct {
	mu             sync.Mutex
	onRequest      codexrpc.RequestHandler
	onNotification codexrpc.NotificationHandler
	onExit         func(error)
	done           chan struct{}

	threads          map[string]codexrpc.Thread
	models           []codexrpc.Model
	skills           []codexrpc.Skill
	lastStartTurn    codexrpc.TurnStartParams
	lastForkParams   codexrpc.ThreadForkParams
	deletedThreads   []string
	interruptedTurns []string
	compactedThreads []string
	createdSeq       int
	forkedSeq        int
}

func newFakeCodexClient() *fakeCodexClient {
	return &fakeCodexClient{
		done:    make(chan struct{}),
		threads: map[string]codexrpc.Thread{},
		models: []codexrpc.Model{
			{ID: "gpt-6.2-sol", DisplayName: "GPT-6.2-Sol", IsDefault: true, DefaultReasoningEffort: "high"},
		},
		skills: []codexrpc.Skill{
			{Name: "code-review", ShortDescription: "Review changes", Enabled: true},
		},
	}
}

func (f *fakeCodexClient) Initialize(ctx context.Context, info codexrpc.ClientInfo) (*codexrpc.InitializeResult, error) {
	return &codexrpc.InitializeResult{UserAgent: "codex/0.172.0", PlatformOs: "macos"}, nil
}

func (f *fakeCodexClient) AccountRead(ctx context.Context) (*codexrpc.AccountReadResult, error) {
	return &codexrpc.AccountReadResult{
		Account:            &codexrpc.Account{Type: "chatgpt", PlanType: "prolite"},
		RequiresOpenaiAuth: true,
	}, nil
}

func (f *fakeCodexClient) ListModels(ctx context.Context) ([]codexrpc.Model, error) {
	return f.models, nil
}

func (f *fakeCodexClient) ListSkills(ctx context.Context, cwd string) ([]codexrpc.Skill, error) {
	return f.skills, nil
}

func (f *fakeCodexClient) ListThreads(ctx context.Context, cwd string) ([]codexrpc.Thread, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]codexrpc.Thread, 0, len(f.threads))
	for _, t := range f.threads {
		out = append(out, t)
	}
	return out, nil
}

func (f *fakeCodexClient) ConfiguredMCPServers(context.Context, string) ([]string, error) {
	return nil, nil
}

func (f *fakeCodexClient) StartThread(ctx context.Context, params codexrpc.ThreadStartParams) (*codexrpc.ThreadStartResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.createdSeq++
	id := "th_new_" + string(rune('0'+f.createdSeq))
	t := codexrpc.Thread{
		ID:              id,
		Ephemeral:       params.Ephemeral,
		Cwd:             params.Cwd,
		Model:           "gpt-6.2-sol",
		ReasoningEffort: "high",
		CreatedAt:       time.Now().Unix(),
		UpdatedAt:       time.Now().Unix(),
	}
	f.threads[id] = t
	return &codexrpc.ThreadStartResult{Thread: t, Model: t.Model, ReasoningEffort: t.ReasoningEffort, Cwd: t.Cwd}, nil
}

func (f *fakeCodexClient) ResumeThread(ctx context.Context, params codexrpc.ThreadResumeParams) (*codexrpc.ThreadResumeResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	t := f.threads[params.ThreadID]
	return &codexrpc.ThreadResumeResult{Thread: t, Model: t.Model, ReasoningEffort: t.ReasoningEffort, Cwd: t.Cwd}, nil
}

func (f *fakeCodexClient) ReadThread(ctx context.Context, threadID string, includeTurns bool) (*codexrpc.Thread, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	t, ok := f.threads[threadID]
	if !ok {
		return nil, &codexrpc.RPCError{Code: -32001, Message: "thread not found"}
	}
	return &t, nil
}

func (f *fakeCodexClient) ForkThread(ctx context.Context, params codexrpc.ThreadForkParams) (*codexrpc.ThreadForkResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.lastForkParams = params
	f.forkedSeq++
	id := "th_fork_" + string(rune('0'+f.forkedSeq))
	src := f.threads[params.ThreadID]
	var turns []codexrpc.Turn
	for _, turn := range src.Turns {
		turns = append(turns, turn)
		if params.LastTurnID != nil && turn.ID == *params.LastTurnID {
			break
		}
	}
	forked := codexrpc.Thread{
		ID:              id,
		Cwd:             params.Cwd,
		Name:            src.Name,
		Model:           src.Model,
		ReasoningEffort: src.ReasoningEffort,
		CreatedAt:       time.Now().Unix(),
		UpdatedAt:       time.Now().Unix(),
		Turns:           turns,
	}
	f.threads[id] = forked
	return &codexrpc.ThreadForkResult{Thread: forked, Model: forked.Model, ReasoningEffort: forked.ReasoningEffort, Cwd: forked.Cwd}, nil
}

func (f *fakeCodexClient) UnsubscribeThread(ctx context.Context, threadID string) error { return nil }
func (f *fakeCodexClient) DeleteThread(ctx context.Context, threadID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.deletedThreads = append(f.deletedThreads, threadID)
	delete(f.threads, threadID)
	return nil
}
func (f *fakeCodexClient) ArchiveThread(ctx context.Context, threadID string) error { return nil }
func (f *fakeCodexClient) SetThreadName(ctx context.Context, threadID, name string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if t, ok := f.threads[threadID]; ok {
		t.Name = name
		f.threads[threadID] = t
	}
	return nil
}
func (f *fakeCodexClient) CompactThread(ctx context.Context, threadID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.compactedThreads = append(f.compactedThreads, threadID)
	return nil
}
func (f *fakeCodexClient) StartTurn(ctx context.Context, params codexrpc.TurnStartParams) (*codexrpc.TurnStartResult, error) {
	f.mu.Lock()
	f.lastStartTurn = params
	f.mu.Unlock()
	return &codexrpc.TurnStartResult{Turn: codexrpc.Turn{ID: "turn_1", Status: "inProgress"}}, nil
}
func (f *fakeCodexClient) InterruptTurn(ctx context.Context, threadID, turnID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.interruptedTurns = append(f.interruptedTurns, threadID+":"+turnID)
	return nil
}
func (f *fakeCodexClient) Close() error { return nil }
func (f *fakeCodexClient) SetHandlers(onRequest codexrpc.RequestHandler, onNotification codexrpc.NotificationHandler) {
	f.mu.Lock()
	f.onRequest = onRequest
	f.onNotification = onNotification
	f.mu.Unlock()
}
func (f *fakeCodexClient) OnExit(fn func(error)) {
	f.mu.Lock()
	f.onExit = fn
	f.mu.Unlock()
}
func (f *fakeCodexClient) PID() int              { return 4242 }
func (f *fakeCodexClient) Done() <-chan struct{} { return f.done }

type stubCodexReviewer struct {
	outcome string
	reason  string
	calls   int
}

func (s *stubCodexReviewer) ReviewExternalApproval(ctx context.Context, req agyApprovalReviewRequest) agyApprovalReviewResult {
	s.calls++
	return agyApprovalReviewResult{
		Enabled: true,
		Outcome: s.outcome,
		Reason:  s.reason,
	}
}

func (s *stubCodexReviewer) ApprovalStore() (*PiApprovalStore, error) { return nil, nil }

func codexTestEnvelope(cmd protocol.PiAgentCommand) protocol.Envelope {
	body, _ := json.Marshal(cmd)
	return protocol.Envelope{
		ID:          "req-1",
		Method:      http.MethodPost,
		Path:        "/cm/coding-agent",
		Target:      protocol.RouteTargetPi,
		CloudOrigin: true,
		Body:        body,
	}
}

func TestCodexRuntimeLifecyclePromptImagesForkAndDelete(t *testing.T) {
	root := t.TempDir()
	root, _ = filepath.EvalSymlinks(root)
	fake := newFakeCodexClient()

	rt := NewCodexRuntime(Config{WorkspaceRoots: []string{root}}, zap.NewNop(), nil)
	rt.newClient = func(ctx context.Context) (codexClient, error) { return fake, nil }
	if err := rt.Start(context.Background()); err != nil {
		t.Fatalf("start codex: %v", err)
	}
	defer rt.Stop()

	if status := rt.Status(); status.State != CodexStateReady || status.Tier != "chatgpt · prolite" {
		t.Fatalf("unexpected status: %+v", status)
	}

	// 创建会话。
	resp, err := rt.Handle(context.Background(), codexTestEnvelope(protocol.PiAgentCommand{
		Operation: protocol.PiOpSessionCreate,
		Backend:   protocol.BackendCodex,
		Cwd:       root,
		Title:     "Codex Demo",
	}))
	if err != nil || !resp.OK {
		t.Fatalf("session.create failed: err=%v resp=%+v", err, resp)
	}
	var created protocol.PiSessionResult
	if err := json.Unmarshal(resp.Body, &created); err != nil {
		t.Fatalf("decode created: %v", err)
	}
	sessionID := created.Session.NativeID
	if created.Session.Backend != protocol.BackendCodex || len(created.Session.Commands) != 1 {
		t.Fatalf("unexpected created session: %+v", created.Session)
	}

	// 发送带图片与文本附件的提示。
	pngBytes := []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a}
	resp, err = rt.Handle(context.Background(), codexTestEnvelope(protocol.PiAgentCommand{
		Operation: protocol.PiOpChatPrompt,
		Backend:   protocol.BackendCodex,
		Cwd:       root,
		NativeID:  sessionID,
		Prompt:    "Describe this screenshot",
		Attachments: []protocol.PiPromptAttachment{
			{Name: "shot.png", MIME: protocol.PiAttachmentMIMEImagePNG, DataBase64: base64.StdEncoding.EncodeToString(pngBytes)},
			{Name: "note.txt", MIME: protocol.PiAttachmentMIMETextPlain, DataBase64: base64.StdEncoding.EncodeToString([]byte("hello note"))},
		},
	}))
	if err != nil || !resp.OK {
		t.Fatalf("chat.prompt failed: err=%v resp=%+v", err, resp)
	}
	fake.mu.Lock()
	inputs := fake.lastStartTurn.Input
	fake.mu.Unlock()
	if len(inputs) != 2 || inputs[0].Type != "text" || !strings.Contains(inputs[0].Text, "hello note") || inputs[1].Type != "localImage" {
		t.Fatalf("unexpected turn/start inputs: %+v", inputs)
	}
	tempImgPath := inputs[1].Path
	if _, statErr := os.Stat(tempImgPath); statErr != nil {
		t.Fatalf("expected temp image to exist during turn: %v", statErr)
	}

	// 模拟流式增量与轮次完成，验证 chat.replay 与临时图片清理。
	notify := func(method string, payload any) {
		raw, _ := json.Marshal(payload)
		fake.onNotification(method, raw)
	}
	notify("item/reasoning/summaryTextDelta", codexrpc.DeltaNotification{ThreadID: sessionID, TurnID: "turn_1", ItemID: "r1", Delta: "thinking..."})
	notify("item/agentMessage/delta", codexrpc.DeltaNotification{ThreadID: sessionID, TurnID: "turn_1", ItemID: "a1", Delta: "Looks good!"})
	notify("turn/completed", codexrpc.TurnNotification{ThreadID: sessionID, Turn: codexrpc.Turn{ID: "turn_1", Status: "completed"}})

	if _, statErr := os.Stat(tempImgPath); !os.IsNotExist(statErr) {
		t.Fatalf("expected temp image to be cleaned up after turn completion")
	}

	histResp, _ := rt.Handle(context.Background(), codexTestEnvelope(protocol.PiAgentCommand{
		Operation: protocol.PiOpChatHistory,
		Backend:   protocol.BackendCodex,
		Cwd:       root,
		NativeID:  sessionID,
	}))
	var hist protocol.PiChatHistoryResult
	_ = json.Unmarshal(histResp.Body, &hist)
	if !hist.PatchStream || len(hist.Messages) != 2 || hist.Messages[1].Text != "Looks good!" || hist.Messages[1].Thinking != "thinking..." {
		t.Fatalf("unexpected history: %+v", hist)
	}

	replayResp, _ := rt.Handle(context.Background(), codexTestEnvelope(protocol.PiAgentCommand{
		Operation: protocol.PiOpChatReplay,
		Backend:   protocol.BackendCodex,
		Cwd:       root,
		NativeID:  sessionID,
		Replay:    &protocol.ChatReplayCursor{Epoch: hist.Cursor.Epoch, EventID: 0},
	}))
	var replay protocol.ChatReplayResult
	_ = json.Unmarshal(replayResp.Body, &replay)
	if !replay.Available || len(replay.Events) == 0 {
		t.Fatalf("expected replay events, got %+v", replay)
	}

	// 准备多轮线程用于测试 session.fork 与 session.clone。
	u1, _ := json.Marshal([]codexrpc.UserInput{{Type: "text", Text: "first prompt"}})
	u2, _ := json.Marshal([]codexrpc.UserInput{{Type: "text", Text: "second prompt"}})
	fake.mu.Lock()
	fake.threads["th_multi"] = codexrpc.Thread{
		ID: "th_multi", Cwd: root, Name: "Multi", Model: "gpt-6.2-sol", ReasoningEffort: "high",
		Turns: []codexrpc.Turn{
			{ID: "t1", Status: "completed", Items: []codexrpc.ThreadItem{{Type: "userMessage", Content: u1}, {Type: "agentMessage", Text: "ans1"}}},
			{ID: "t2", Status: "completed", Items: []codexrpc.ThreadItem{{Type: "userMessage", Content: u2}, {Type: "agentMessage", Text: "ans2"}}},
		},
	}
	fake.mu.Unlock()

	multiHistResp, _ := rt.Handle(context.Background(), codexTestEnvelope(protocol.PiAgentCommand{
		Operation: protocol.PiOpChatHistory, Backend: protocol.BackendCodex, Cwd: root, NativeID: "th_multi",
	}))
	var multiHist protocol.PiChatHistoryResult
	_ = json.Unmarshal(multiHistResp.Body, &multiHist)
	if len(multiHist.Messages) != 4 {
		t.Fatalf("expected 4 messages in multi thread, got %d", len(multiHist.Messages))
	}
	secondUserID := multiHist.Messages[2].ID
	forkResp, err := rt.Handle(context.Background(), codexTestEnvelope(protocol.PiAgentCommand{
		Operation: protocol.PiOpSessionFork, Backend: protocol.BackendCodex, Cwd: root, NativeID: "th_multi", MessageID: secondUserID,
	}))
	if err != nil || !forkResp.OK {
		t.Fatalf("session.fork failed: err=%v resp=%+v", err, forkResp)
	}
	var forkRes protocol.PiSessionForkResult
	_ = json.Unmarshal(forkResp.Body, &forkRes)
	if forkRes.Text != "second prompt" || fake.lastForkParams.LastTurnID == nil || *fake.lastForkParams.LastTurnID != "t1" {
		t.Fatalf("unexpected fork result=%+v params=%+v", forkRes, fake.lastForkParams)
	}

	cloneResp, err := rt.Handle(context.Background(), codexTestEnvelope(protocol.PiAgentCommand{
		Operation: protocol.PiOpSessionClone, Backend: protocol.BackendCodex, Cwd: root, NativeID: "th_multi",
	}))
	if err != nil || !cloneResp.OK {
		t.Fatalf("session.clone failed: err=%v resp=%+v", err, cloneResp)
	}
	if fake.lastForkParams.LastTurnID != nil {
		t.Fatalf("clone must omit lastTurnId, got %v", *fake.lastForkParams.LastTurnID)
	}

	// 原生删除会话。
	delResp, err := rt.Handle(context.Background(), codexTestEnvelope(protocol.PiAgentCommand{
		Operation: protocol.PiOpSessionDelete, Backend: protocol.BackendCodex, Cwd: root, NativeID: sessionID,
	}))
	if err != nil || !delResp.OK || len(fake.deletedThreads) != 1 || fake.deletedThreads[0] != sessionID {
		t.Fatalf("session.delete failed: err=%v resp=%+v deleted=%v", err, delResp, fake.deletedThreads)
	}
}

func TestCodexRuntimeApprovalsSessionAllowAndQuestions(t *testing.T) {
	root := t.TempDir()
	root, _ = filepath.EvalSymlinks(root)
	fake := newFakeCodexClient()
	reviewer := &stubCodexReviewer{outcome: protocol.PiApprovalReviewAllow, reason: "safe"}

	rt := NewCodexRuntime(Config{WorkspaceRoots: []string{root}}, zap.NewNop(), nil)
	rt.newClient = func(ctx context.Context) (codexClient, error) { return fake, nil }
	rt.SetApprovalReviewer(reviewer)
	if err := rt.Start(context.Background()); err != nil {
		t.Fatalf("start codex: %v", err)
	}
	defer rt.Stop()

	// 先建会话。
	createResp, _ := rt.Handle(context.Background(), codexTestEnvelope(protocol.PiAgentCommand{
		Operation: protocol.PiOpSessionCreate, Backend: protocol.BackendCodex, Cwd: root,
	}))
	var created protocol.PiSessionResult
	_ = json.Unmarshal(createResp.Body, &created)
	sessionID := created.Session.NativeID

	// 1) LLM 自动放行。
	cmdParams, _ := json.Marshal(codexrpc.CommandExecutionApprovalParams{
		ThreadID: sessionID, TurnID: "t1", ItemID: "i1", Command: "git status",
	})
	autoRes, err := fake.onRequest("item/commandExecution/requestApproval", cmdParams)
	if err != nil {
		t.Fatalf("auto approval failed: %v", err)
	}
	if autoRes.(codexrpc.CommandExecutionApprovalResponse).Decision != "accept" {
		t.Fatalf("expected auto accept, got %+v", autoRes)
	}

	// 2) LLM 升级人工 -> 用户点击本会话总是允许 -> acceptForSession。
	reviewer.outcome = protocol.PiApprovalReviewEscalate
	reviewer.reason = "needs human check"
	doneCh := make(chan any, 1)
	go func() {
		res, _ := fake.onRequest("item/commandExecution/requestApproval", cmdParams)
		doneCh <- res
	}()

	var approvalID string
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		listResp, _ := rt.Handle(context.Background(), codexTestEnvelope(protocol.PiAgentCommand{
			Operation: protocol.PiOpApprovalList, Backend: protocol.BackendCodex, Cwd: root, NativeID: sessionID,
		}))
		var list protocol.PiApprovalListResult
		_ = json.Unmarshal(listResp.Body, &list)
		if len(list.Approvals) == 1 {
			approvalID = list.Approvals[0].ID
			if list.Approvals[0].ReviewerFeedback != "needs human check" {
				t.Fatalf("missing reviewer feedback: %+v", list.Approvals[0])
			}
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if approvalID == "" {
		t.Fatal("timed out waiting for pending approval")
	}

	_, _ = rt.Handle(context.Background(), codexTestEnvelope(protocol.PiAgentCommand{
		Operation:  protocol.PiOpApprovalRespond,
		Backend:    protocol.BackendCodex,
		Cwd:        root,
		NativeID:   sessionID,
		ApprovalID: approvalID,
		Decision:   protocol.PiApprovalDecisionSession,
	}))
	res := <-doneCh
	if res.(codexrpc.CommandExecutionApprovalResponse).Decision != "acceptForSession" {
		t.Fatalf("expected acceptForSession, got %+v", res)
	}

	// 3) 模型提问 (item/tool/requestUserInput) 必须跳过 LLM 审查并传回结构化 answers。
	beforeCalls := reviewer.calls
	qParams, _ := json.Marshal(codexrpc.ToolRequestUserInputParams{
		ThreadID:   sessionID,
		TurnID:     "t1",
		ItemID:     "q1",
		IsBlocking: true,
		Questions: []codexrpc.ToolRequestUserInputQuestion{
			{
				ID:       "env",
				Header:   "Target",
				Question: "Which environment?",
				Options:  []codexrpc.ToolRequestUserInputOption{{Label: "staging", Description: "Test env"}},
				IsOther:  true,
			},
		},
	})
	qDone := make(chan any, 1)
	go func() {
		qRes, _ := fake.onRequest("item/tool/requestUserInput", qParams)
		qDone <- qRes
	}()

	var qApprovalID string
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		listResp, _ := rt.Handle(context.Background(), codexTestEnvelope(protocol.PiAgentCommand{
			Operation: protocol.PiOpApprovalList, Backend: protocol.BackendCodex, Cwd: root, NativeID: sessionID,
		}))
		var list protocol.PiApprovalListResult
		_ = json.Unmarshal(listResp.Body, &list)
		if len(list.Approvals) == 1 && list.Approvals[0].Tool == protocol.PiApprovalToolQuestion {
			qApprovalID = list.Approvals[0].ID
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if qApprovalID == "" {
		t.Fatal("timed out waiting for question approval")
	}
	if reviewer.calls != beforeCalls {
		t.Fatal("question request must bypass LLM approval reviewer")
	}

	_, _ = rt.Handle(context.Background(), codexTestEnvelope(protocol.PiAgentCommand{
		Operation:  protocol.PiOpApprovalRespond,
		Backend:    protocol.BackendCodex,
		Cwd:        root,
		NativeID:   sessionID,
		ApprovalID: qApprovalID,
		Decision:   protocol.PiApprovalDecisionOnce,
		Answers:    map[string][]string{"env": {"staging"}},
	}))
	qRes := (<-qDone).(codexrpc.ToolRequestUserInputResponse)
	if len(qRes.Answers["env"].Answers) != 1 || qRes.Answers["env"].Answers[0] != "staging" {
		t.Fatalf("unexpected question response: %+v", qRes)
	}
}
