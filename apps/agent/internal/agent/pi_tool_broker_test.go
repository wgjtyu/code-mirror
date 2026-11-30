package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

type piToolResultSink struct {
	mu    sync.Mutex
	lines chan []byte
}

func newPiToolResultSink() *piToolResultSink {
	return &piToolResultSink{lines: make(chan []byte, 32)}
}

func (s *piToolResultSink) Write(data []byte) (int, error) {
	copyData := append([]byte(nil), data...)
	s.mu.Lock()
	s.lines <- copyData
	s.mu.Unlock()
	return len(data), nil
}

func (s *piToolResultSink) Close() error { return nil }

type testPiToolResult struct {
	Type   string `json:"type"`
	ID     string `json:"id"`
	OK     bool   `json:"ok"`
	Output string `json:"output"`
	Note   string `json:"note"`
	Error  string `json:"error"`
}

func newPiToolTestRuntime(t *testing.T, root, dbPath string) (*PiRuntime, *piToolResultSink, string) {
	t.Helper()
	root, err := filepath.EvalSymlinks(root)
	if err != nil {
		t.Fatal(err)
	}
	rt := NewPiRuntime(Config{WorkspaceRoots: []string{root}, DeviceID: "device-test", PiApprovalDBPath: dbPath}, zap.NewNop())
	sink := newPiToolResultSink()
	rt.mu.Lock()
	rt.procGen = 1
	rt.state = PiStateReady
	rt.caps = &PiRuntimeCapabilities{WorkspaceMutationTools: true, ToolApprovals: true}
	rt.stdin = sink
	rt.mu.Unlock()
	if err := rt.registerToolSession("session-test", root); err != nil {
		t.Fatalf("register session: %v", err)
	}
	t.Cleanup(func() {
		rt.mu.Lock()
		rt.abortToolRequestsLocked()
		rt.mu.Unlock()
		rt.approvalStoreMu.Lock()
		if rt.approvalStore != nil {
			_ = rt.approvalStore.Close()
		}
		rt.approvalStoreMu.Unlock()
	})
	return rt, sink, root
}

func dispatchPiTool(t *testing.T, rt *PiRuntime, req piToolRequest) {
	t.Helper()
	rt.handleToolRequest(req, piGen{gen: 1, ch: &genChannels{}})
}

// enablePiTestReviewer turns on the test reviewer on a live runtime. Saving the
// Agent settings at runtime calls the same entry point, so tests that only need
// a configured reviewer do not have to mutate the runtime config directly.
func enablePiTestReviewer(t *testing.T, rt *PiRuntime) {
	t.Helper()
	if err := rt.SetApprovalReviewer(true, "review-provider", "review-model", DefaultPiApprovalReviewerTimeoutSeconds, DefaultPiApprovalReviewerMaxConcurrent, DefaultPiApprovalReviewerMaxQueued); err != nil {
		t.Fatalf("set approval reviewer: %v", err)
	}
}

func nextPiToolLine(t *testing.T, sink *piToolResultSink) []byte {
	t.Helper()
	select {
	case line := <-sink.lines:
		return line
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for Pi tool line")
		return nil
	}
}

func nextPiToolResult(t *testing.T, sink *piToolResultSink) testPiToolResult {
	t.Helper()
	line := nextPiToolLine(t, sink)
	var result testPiToolResult
	if err := json.Unmarshal(line, &result); err != nil {
		t.Fatalf("decode tool result: %v", err)
	}
	return result
}

func waitPiApproval(t *testing.T, rt *PiRuntime) protocol.PiApproval {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		rt.mu.Lock()
		for _, pending := range rt.approvals {
			approval := pending.approval
			rt.mu.Unlock()
			return approval
		}
		rt.mu.Unlock()
		time.Sleep(5 * time.Millisecond)
	}
	rt.approvalStoreMu.Lock()
	storeErr := rt.approvalStoreErr
	rt.approvalStoreMu.Unlock()
	t.Fatalf("timed out waiting for approval (store error: %v)", storeErr)
	return protocol.PiApproval{}
}

func nextPiApprovalIndex(t *testing.T, events <-chan protocol.Envelope) protocol.PiApprovalIndexEvent {
	t.Helper()
	deadline := time.After(5 * time.Second)
	for {
		select {
		case event := <-events:
			if event.Event != "pi-approval-index" {
				continue
			}
			var index protocol.PiApprovalIndexEvent
			if err := json.Unmarshal(event.Body, &index); err != nil {
				t.Fatal("decode approval index replacement")
			}
			return index
		case <-deadline:
			t.Fatal("timed out waiting for approval index replacement")
			return protocol.PiApprovalIndexEvent{}
		}
	}
}

func TestPiApprovalIndexSeparatesSameNativeSessionByCWD(t *testing.T) {
	rt := NewPiRuntime(Config{}, zap.NewNop())
	events := make(chan protocol.Envelope, 8)
	rt.mu.Lock()
	rt.eventSubscribers["test"] = piEventSubscriber{events: events}
	createdAt := time.Now().UTC()
	for id, cwd := range map[string]string{"pia_one": "/work/one", "pia_two": "/work/two"} {
		rt.approvals[id] = &piPendingApproval{
			approval: protocol.PiApproval{
				ID: id, SessionID: "native-shared", Tool: protocol.PiApprovalToolRead, Path: "/outside/file",
				CreatedAt: createdAt.Format(time.RFC3339Nano), ExpiresAt: createdAt.Add(time.Minute).Format(time.RFC3339Nano),
			},
			cwd: cwd,
		}
		rt.emitApprovalSnapshotLocked("native-shared", cwd)
	}
	rt.emitApprovalIndexSnapshotLocked()
	if len(rt.approvalCursors) != 2 {
		rt.mu.Unlock()
		t.Fatal("approval cursors collided across cwd")
	}
	rt.mu.Unlock()

	seenCWDs := map[string]bool{}
	for range 2 {
		event := <-events
		if event.Event != "pi-approval" {
			t.Fatal("missing per-session approval replacement")
		}
		var replacement protocol.PiApprovalEvent
		if err := json.Unmarshal(event.Body, &replacement); err != nil || replacement.SessionID != "native-shared" || len(replacement.Approvals) != 1 {
			t.Fatal("per-session replacement crossed cwd scope")
		}
		if replacement.Cwd != "" || strings.Contains(string(event.Body), `"cwd"`) {
			t.Fatal("per-session replacement body broke compatibility with strict older Cloud decoders")
		}
		seenCWDs[event.ProjectPath] = true
	}
	if !seenCWDs["/work/one"] || !seenCWDs["/work/two"] {
		t.Fatalf("per-session replacements omitted cwd identity: %#v", seenCWDs)
	}
	index := nextPiApprovalIndex(t, events)
	if len(index.Refs) != 2 || index.Refs[0].PendingCount != 1 || index.Refs[1].PendingCount != 1 {
		t.Fatal("approval index merged cwd scopes")
	}
}

func TestPiApprovalIndexBackpressureKeepsLatestReplacement(t *testing.T) {
	subscriber := piEventSubscriber{events: make(chan protocol.Envelope, 1), index: make(chan protocol.Envelope, 1)}
	enqueueLatestPiIndex(subscriber, protocol.Envelope{Event: "pi-approval-index", Body: []byte(`{"sequence":1}`)})
	for sequence := 2; sequence <= 100; sequence++ {
		enqueuePiEvent(subscriber.events, protocol.Envelope{Event: "pi"})
		enqueueLatestPiIndex(subscriber, protocol.Envelope{Event: "pi-approval-index", Body: []byte(fmt.Sprintf(`{"sequence":%d}`, sequence))})
	}
	if event := <-subscriber.index; !strings.Contains(string(event.Body), `"sequence":100`) {
		t.Fatalf("latest approval index was not retained: %s", event.Body)
	}
}

func TestPiApprovalIndexReplacesOnAddRespondAndCancelWithoutExpiry(t *testing.T) {
	rt := NewPiRuntime(Config{}, zap.NewNop())
	events := make(chan protocol.Envelope, 16)
	rt.mu.Lock()
	rt.eventSubscribers["test"] = piEventSubscriber{events: events}
	rt.mu.Unlock()

	request := piToolRequest{ID: "pitr_index", SessionID: "native-index", CWD: "/work/project", Tool: protocol.PiApprovalToolRead}
	result := make(chan piApprovalAnswer, 1)
	go func() {
		decision, _ := rt.waitForToolApproval(context.Background(), request, "workspace", "/outside/file", "/outside/file", "")
		result <- decision
	}()
	approval := waitPiApproval(t, rt)
	added := nextPiApprovalIndex(t, events)
	if len(added.Refs) != 1 || added.Refs[0].PendingCount != 1 {
		t.Fatal("add replacement did not contain pending scope")
	}
	if approval.ExpiresAt != "" {
		t.Fatalf("human approval unexpectedly expires at %q", approval.ExpiresAt)
	}
	if status, err := rt.respondApproval(request.SessionID, request.CWD, approval.ID, protocol.PiApprovalDecisionOnce, ""); err != nil || status != 200 {
		t.Fatal("approval response failed")
	}
	responded := nextPiApprovalIndex(t, events)
	if len(responded.Refs) != 0 || responded.Sequence <= added.Sequence {
		t.Fatal("response replacement did not clear pending scope")
	}
	if answer := <-result; answer.decision != protocol.PiApprovalDecisionOnce {
		t.Fatal("approval decision was not delivered")
	}

	request.ID = "pitr_cancel"
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		decision, _ := rt.waitForToolApproval(ctx, request, "workspace", "/outside/file", "/outside/file", "")
		result <- decision
	}()
	pending := waitPiApproval(t, rt)
	createdAgain := nextPiApprovalIndex(t, events)
	if pending.ExpiresAt != "" {
		t.Fatalf("human approval unexpectedly expires at %q", pending.ExpiresAt)
	}
	rt.mu.Lock()
	listed := rt.approvalListLocked(request.SessionID, request.CWD)
	rt.mu.Unlock()
	if len(listed.Approvals) != 1 || listed.Approvals[0].ID != pending.ID {
		t.Fatal("pending approval disappeared without a decision or cancellation")
	}
	cancel()
	canceled := nextPiApprovalIndex(t, events)
	if len(canceled.Refs) != 0 || canceled.Sequence <= createdAgain.Sequence {
		t.Fatal("cancellation replacement did not clear pending scope")
	}
	if answer := <-result; answer.decision != "" {
		t.Fatalf("canceled approval delivered decision %q", answer.decision)
	}
}

func TestPiToolBrokerInsideWriteBypassesApproval(t *testing.T) {
	root := t.TempDir()
	rt, sink, root := newPiToolTestRuntime(t, root, filepath.Join(t.TempDir(), "state.db"))
	dispatchPiTool(t, rt, piToolRequest{ID: "pitr_inside", SessionID: "session-test", CWD: root, Tool: "write", Input: piToolInput{Path: "nested/file.txt", Content: "inside"}})
	result := nextPiToolResult(t, sink)
	if !result.OK || result.Output != "ok" {
		t.Fatalf("result = %#v", result)
	}
	data, err := os.ReadFile(filepath.Join(root, "nested", "file.txt"))
	if err != nil || string(data) != "inside" {
		t.Fatalf("written file = %q, %v", data, err)
	}
	rt.mu.Lock()
	pending := len(rt.approvals)
	rt.mu.Unlock()
	if pending != 0 {
		t.Fatalf("inside write created %d approvals", pending)
	}
}

func TestPiToolBrokerExternalOnceSessionRejectAndPersistence(t *testing.T) {
	root := t.TempDir()
	dbPath := filepath.Join(t.TempDir(), "state.db")
	rt, sink, root := newPiToolTestRuntime(t, root, dbPath)
	external := filepath.Join(t.TempDir(), "external.txt")

	dispatchPiTool(t, rt, piToolRequest{ID: "pitr_once", SessionID: "session-test", CWD: root, Tool: "write", Input: piToolInput{Path: external, Content: "once"}})
	once := waitPiApproval(t, rt)
	if status, err := rt.respondApproval("session-test", root, once.ID, protocol.PiApprovalDecisionOnce, ""); err != nil || status != 200 {
		t.Fatalf("respond once = %d, %v", status, err)
	}
	if result := nextPiToolResult(t, sink); !result.OK {
		t.Fatalf("once result = %#v", result)
	}

	dispatchPiTool(t, rt, piToolRequest{ID: "pitr_session", SessionID: "session-test", CWD: root, Tool: "write", Input: piToolInput{Path: external, Content: "session"}})
	session := waitPiApproval(t, rt)
	if session.ID == once.ID {
		t.Fatal("once approval was reused")
	}
	if status, err := rt.respondApproval("session-test", root, session.ID, protocol.PiApprovalDecisionSession, ""); err != nil || status != 200 {
		t.Fatalf("respond session = %d, %v", status, err)
	}
	if result := nextPiToolResult(t, sink); !result.OK {
		t.Fatalf("session result = %#v", result)
	}

	rejectPath := filepath.Join(t.TempDir(), "rejected.txt")
	dispatchPiTool(t, rt, piToolRequest{ID: "pitr_reject", SessionID: "session-test", CWD: root, Tool: "write", Input: piToolInput{Path: rejectPath, Content: "no"}})
	reject := waitPiApproval(t, rt)
	if status, err := rt.respondApproval("session-test", root, reject.ID, protocol.PiApprovalDecisionReject, ""); err != nil || status != 200 {
		t.Fatalf("respond reject = %d, %v", status, err)
	}
	if result := nextPiToolResult(t, sink); result.OK || result.Error != "approval_rejected" {
		t.Fatalf("reject result = %#v", result)
	}
	if _, err := os.Stat(rejectPath); !os.IsNotExist(err) {
		t.Fatalf("rejected target exists: %v", err)
	}

	rt2, sink2, root2 := newPiToolTestRuntime(t, root, dbPath)
	dispatchPiTool(t, rt2, piToolRequest{ID: "pitr_persisted", SessionID: "session-test", CWD: root2, Tool: "write", Input: piToolInput{Path: external, Content: "persisted"}})
	if result := nextPiToolResult(t, sink2); !result.OK {
		t.Fatalf("persisted result = %#v", result)
	}
	store, err := rt2.ensurePiApprovalStore()
	if err != nil {
		t.Fatal(err)
	}
	history, err := store.ListHistory("device-test", "session-test", root2, 0, 10)
	if err != nil || history.Total != 4 {
		t.Fatalf("approval history = %+v, %v", history, err)
	}
	var automatic *protocol.PiApprovalHistoryItem
	for index := range history.Items {
		if history.Items[index].ID == "pitr_persisted" {
			automatic = &history.Items[index]
		}
	}
	if automatic == nil || automatic.DecisionSource != protocol.PiApprovalSourceSessionRule || automatic.Decision != protocol.PiApprovalDecisionSession || automatic.Status != protocol.PiApprovalStatusSucceeded {
		t.Fatalf("session-rule audit = %+v", automatic)
	}
}

func TestPiToolBrokerApprovalNoteReachesToolResult(t *testing.T) {
	root := t.TempDir()
	rt, sink, root := newPiToolTestRuntime(t, root, filepath.Join(t.TempDir(), "state.db"))
	note := "Keep the output short."

	external := filepath.Join(t.TempDir(), "allowed-with-note.txt")
	dispatchPiTool(t, rt, piToolRequest{ID: "pitr_note_allow", SessionID: "session-test", CWD: root, Tool: "write", Input: piToolInput{Path: external, Content: "allowed"}})
	allowed := waitPiApproval(t, rt)
	if status, err := rt.respondApproval("session-test", root, allowed.ID, protocol.PiApprovalDecisionOnce, note); err != nil || status != 200 {
		t.Fatalf("respond with note = %d, %v", status, err)
	}
	result := nextPiToolResult(t, sink)
	if !result.OK || result.Output != "ok" || result.Note != note {
		t.Fatalf("allowed result = %#v", result)
	}

	rejected := filepath.Join(t.TempDir(), "rejected-with-note.txt")
	dispatchPiTool(t, rt, piToolRequest{ID: "pitr_note_reject", SessionID: "session-test", CWD: root, Tool: "write", Input: piToolInput{Path: rejected, Content: "rejected"}})
	reject := waitPiApproval(t, rt)
	if status, err := rt.respondApproval("session-test", root, reject.ID, protocol.PiApprovalDecisionReject, note); err != nil || status != 200 {
		t.Fatalf("reject with note = %d, %v", status, err)
	}
	result = nextPiToolResult(t, sink)
	if result.OK || result.Error != "approval_rejected" || result.Output != "" || result.Note != note {
		t.Fatalf("rejected result = %#v", result)
	}
	if _, err := os.Stat(rejected); !os.IsNotExist(err) {
		t.Fatalf("rejected target exists: %v", err)
	}

	dispatchPiTool(t, rt, piToolRequest{ID: "pitr_note_too_long", SessionID: "session-test", CWD: root, Tool: "write", Input: piToolInput{Path: external, Content: "invalid note"}})
	pending := waitPiApproval(t, rt)
	if status, err := rt.respondApproval("session-test", root, pending.ID, protocol.PiApprovalDecisionOnce, strings.Repeat("n", protocol.MaxPiApprovalNoteBytes+1)); err == nil || status != http.StatusBadRequest {
		t.Fatalf("oversized note = %d, %v", status, err)
	}
	if status, err := rt.respondApproval("session-test", root, pending.ID, protocol.PiApprovalDecisionOnce, ""); err != nil || status != 200 {
		t.Fatalf("respond after invalid note = %d, %v", status, err)
	}
	if result := nextPiToolResult(t, sink); !result.OK {
		t.Fatalf("result after invalid note = %#v", result)
	}
}

func TestPiToolBrokerSessionNoteAppliesOnlyToCurrentCall(t *testing.T) {
	root := t.TempDir()
	rt, sink, root := newPiToolTestRuntime(t, root, filepath.Join(t.TempDir(), "state.db"))
	external := filepath.Join(t.TempDir(), "session-note.txt")
	note := "This note applies to the first call only."

	dispatchPiTool(t, rt, piToolRequest{ID: "pitr_session_note_first", SessionID: "session-test", CWD: root, Tool: "write", Input: piToolInput{Path: external, Content: "first"}})
	approval := waitPiApproval(t, rt)
	if status, err := rt.respondApproval("session-test", root, approval.ID, protocol.PiApprovalDecisionSession, note); err != nil || status != 200 {
		t.Fatalf("respond session with note = %d, %v", status, err)
	}
	if result := nextPiToolResult(t, sink); !result.OK || result.Note != note {
		t.Fatalf("session first result = %#v", result)
	}

	dispatchPiTool(t, rt, piToolRequest{ID: "pitr_session_note_second", SessionID: "session-test", CWD: root, Tool: "write", Input: piToolInput{Path: external, Content: "second"}})
	if result := nextPiToolResult(t, sink); !result.OK || result.Note != "" {
		t.Fatalf("session second result = %#v", result)
	}
}

func TestPiToolBrokerLLMReviewerAllowsOnceAndRecordsDecision(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell assertion is POSIX-specific")
	}
	root := t.TempDir()
	rt, sink, root := newPiToolTestRuntime(t, root, filepath.Join(t.TempDir(), "state.db"))
	enablePiTestReviewer(t, rt)
	rt.mu.Lock()
	rt.caps.ModelInvocation = true
	rt.mu.Unlock()

	dispatchPiTool(t, rt, piToolRequest{ID: "pitr_llm_allow", SessionID: "session-test", CWD: root, Tool: protocol.PiApprovalToolBash, Input: piToolInput{Command: "printf reviewed"}})
	line := nextPiToolLine(t, sink)
	var reviewRequest struct {
		ID        string `json:"id"`
		Operation string `json:"operation"`
		Params    struct {
			Policy string `json:"policy"`
		} `json:"params"`
	}
	if err := json.Unmarshal(line, &reviewRequest); err != nil || reviewRequest.Operation != "approval.review" || reviewRequest.ID == "" || reviewRequest.Params.Policy != "balanced-v2" {
		t.Fatalf("review request = %s, %v", line, err)
	}
	body, _ := json.Marshal(piApprovalReviewResult{Decision: protocol.PiApprovalReviewAllow, Reason: "Command matches the requested output.", ProviderID: "review-provider", ModelID: "review-model", Policy: piApprovalReviewPolicy})
	time.Sleep(5 * time.Millisecond)
	rt.deliverPending(reviewRequest.ID, piFrame{Kind: "result", ID: reviewRequest.ID, Ok: true, Status: http.StatusOK, Body: body}, 1)
	if result := nextPiToolResult(t, sink); !result.OK || result.Output != "reviewed" {
		t.Fatalf("reviewed result = %#v", result)
	}
	rt.mu.Lock()
	pending := len(rt.approvals)
	rt.mu.Unlock()
	if pending != 0 {
		t.Fatalf("LLM allow created %d user approvals", pending)
	}
	store, err := rt.ensurePiApprovalStore()
	if err != nil {
		t.Fatal(err)
	}
	history, err := store.ListHistory("device-test", "session-test", root, 0, 10)
	if err != nil || len(history.Items) != 1 {
		t.Fatalf("history = %+v, %v", history, err)
	}
	item := history.Items[0]
	if item.DecisionSource != protocol.PiApprovalSourceLLM || item.Decision != protocol.PiApprovalDecisionOnce || item.ReviewerOutcome != protocol.PiApprovalReviewAllow || item.ProviderID != "review-provider" || item.Status != protocol.PiApprovalStatusSucceeded || item.ReviewerDurationMs < 5 {
		t.Fatalf("LLM approval history = %+v", item)
	}
}

func TestPiToolBrokerLLMReviewerUnavailableEscalatesToUser(t *testing.T) {
	root := t.TempDir()
	rt, sink, root := newPiToolTestRuntime(t, root, filepath.Join(t.TempDir(), "state.db"))
	enablePiTestReviewer(t, rt)

	target := filepath.Join(t.TempDir(), "escalated.txt")
	dispatchPiTool(t, rt, piToolRequest{ID: "pitr_llm_escalate", SessionID: "session-test", CWD: root, Tool: protocol.PiApprovalToolWrite, Input: piToolInput{Path: target, Content: "approved by user"}})
	approval := waitPiApproval(t, rt)
	if approval.ReviewerFeedback != "" {
		t.Fatalf("reviewer error leaked as model feedback: %q", approval.ReviewerFeedback)
	}
	if _, err := rt.respondApproval("session-test", root, approval.ID, protocol.PiApprovalDecisionOnce, ""); err != nil {
		t.Fatal(err)
	}
	if result := nextPiToolResult(t, sink); !result.OK {
		t.Fatalf("escalated result = %#v", result)
	}
	store, err := rt.ensurePiApprovalStore()
	if err != nil {
		t.Fatal(err)
	}
	history, err := store.ListHistory("device-test", "session-test", root, 0, 10)
	if err != nil || len(history.Items) != 1 {
		t.Fatalf("history = %+v, %v", history, err)
	}
	item := history.Items[0]
	if item.DecisionSource != protocol.PiApprovalSourceUser || item.ReviewerOutcome != protocol.PiApprovalReviewError || item.Reason != "reviewer_unavailable" {
		t.Fatalf("escalated history = %+v", item)
	}
}

func TestPiToolBrokerLLMReviewerInvalidResponseIsRecorded(t *testing.T) {
	root := t.TempDir()
	rt, sink, root := newPiToolTestRuntime(t, root, filepath.Join(t.TempDir(), "state.db"))
	enablePiTestReviewer(t, rt)
	rt.mu.Lock()
	rt.caps.ModelInvocation = true
	rt.mu.Unlock()

	target := filepath.Join(t.TempDir(), "invalid-review.txt")
	dispatchPiTool(t, rt, piToolRequest{ID: "pitr_llm_invalid", SessionID: "session-test", CWD: root, Tool: protocol.PiApprovalToolWrite, Input: piToolInput{Path: target, Content: "requires user review"}})
	line := nextPiToolLine(t, sink)
	var reviewRequest struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(line, &reviewRequest); err != nil || reviewRequest.ID == "" {
		t.Fatalf("review request = %s, %v", line, err)
	}
	body, _ := json.Marshal(map[string]string{"error": "reviewer_invalid_response"})
	rt.deliverPending(reviewRequest.ID, piFrame{Kind: "result", ID: reviewRequest.ID, Ok: false, Status: http.StatusBadGateway, Body: body}, 1)
	approval := waitPiApproval(t, rt)
	if approval.ReviewerFeedback != "" {
		t.Fatalf("reviewer error leaked as model feedback: %q", approval.ReviewerFeedback)
	}
	if _, err := rt.respondApproval("session-test", root, approval.ID, protocol.PiApprovalDecisionReject, ""); err != nil {
		t.Fatal(err)
	}
	if result := nextPiToolResult(t, sink); result.OK || result.Error != "approval_rejected" {
		t.Fatalf("result after invalid review = %#v", result)
	}
	store, err := rt.ensurePiApprovalStore()
	if err != nil {
		t.Fatal(err)
	}
	history, err := store.ListHistory("device-test", "session-test", root, 0, 10)
	if err != nil || len(history.Items) != 1 {
		t.Fatalf("history = %+v, %v", history, err)
	}
	if item := history.Items[0]; item.ReviewerOutcome != protocol.PiApprovalReviewError || item.Reason != "reviewer_invalid_response" {
		t.Fatalf("invalid reviewer history = %+v", item)
	}
}

func TestPiApprovalReviewErrorCodePreservesSafeCategories(t *testing.T) {
	for _, code := range []string{
		"reviewer_invalid_response", "reviewer_runtime_unavailable", "reviewer_model_unavailable",
		"reviewer_model_conflict", "reviewer_auth_failed", "reviewer_rate_limited",
		"reviewer_provider_unavailable", "reviewer_provider_timed_out", "reviewer_network_failed",
		"reviewer_extension_failed", "reviewer_provider_failed", "reviewer_capacity_limited",
	} {
		if !isPiApprovalReviewerErrorCode(code) {
			t.Errorf("isPiApprovalReviewerErrorCode(%q) = false", code)
		}
		if got := piApprovalReviewErrorCode(errors.New(code)); got != code {
			t.Errorf("piApprovalReviewErrorCode(%q) = %q", code, got)
		}
	}
	if got := piApprovalReviewErrorCode(errors.New("private provider failure detail")); got != "reviewer_transport_failed" {
		t.Fatalf("unknown error category = %q", got)
	}
	if got := piApprovalReviewErrorCode(context.DeadlineExceeded); got != "reviewer_timed_out" {
		t.Fatalf("deadline category = %q", got)
	}
}

func TestPiToolBrokerLLMReviewerUsesConfiguredTimeout(t *testing.T) {
	root := t.TempDir()
	rt, sink, root := newPiToolTestRuntime(t, root, filepath.Join(t.TempDir(), "state.db"))
	enablePiTestReviewer(t, rt)
	rt.reviewerMu.Lock()
	rt.reviewer.Timeout = 25 * time.Millisecond
	rt.reviewerMu.Unlock()
	rt.mu.Lock()
	rt.caps.ModelInvocation = true
	rt.mu.Unlock()

	target := filepath.Join(t.TempDir(), "timed-out-review.txt")
	dispatchPiTool(t, rt, piToolRequest{ID: "pitr_llm_timeout", SessionID: "session-test", CWD: root, Tool: protocol.PiApprovalToolWrite, Input: piToolInput{Path: target, Content: "requires user review"}})
	_ = nextPiToolLine(t, sink)
	approval := waitPiApproval(t, rt)
	if approval.ReviewerFeedback != "" {
		t.Fatalf("reviewer timeout leaked as model feedback: %q", approval.ReviewerFeedback)
	}
	if canceled := nextPiToolResult(t, sink); canceled.Type != "cancel" {
		t.Fatalf("review timeout cancel = %#v", canceled)
	}
	if _, err := rt.respondApproval("session-test", root, approval.ID, protocol.PiApprovalDecisionReject, ""); err != nil {
		t.Fatal(err)
	}
	if result := nextPiToolResult(t, sink); result.OK || result.Error != "approval_rejected" {
		t.Fatalf("result after timed-out review = %#v", result)
	}
	store, err := rt.ensurePiApprovalStore()
	if err != nil {
		t.Fatal(err)
	}
	history, err := store.ListHistory("device-test", "session-test", root, 0, 10)
	if err != nil || len(history.Items) != 1 {
		t.Fatalf("history = %+v, %v", history, err)
	}
	if item := history.Items[0]; item.DecisionSource != protocol.PiApprovalSourceUser || item.ReviewerOutcome != protocol.PiApprovalReviewError || item.Reason != "reviewer_timed_out" || item.ReviewerDurationMs < 20 {
		t.Fatalf("timed-out review history = %+v", item)
	}
}

func TestPiToolBrokerLLMReviewerEscalatesWithFeedback(t *testing.T) {
	root := t.TempDir()
	rt, sink, root := newPiToolTestRuntime(t, root, filepath.Join(t.TempDir(), "state.db"))
	enablePiTestReviewer(t, rt)
	rt.mu.Lock()
	rt.caps.ModelInvocation = true
	rt.mu.Unlock()

	target := filepath.Join(t.TempDir(), "needs-user-review.txt")
	dispatchPiTool(t, rt, piToolRequest{ID: "pitr_llm_feedback", SessionID: "session-test", CWD: root, Tool: protocol.PiApprovalToolWrite, Input: piToolInput{Path: target, Content: "approved by user"}})
	line := nextPiToolLine(t, sink)
	var reviewRequest struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(line, &reviewRequest); err != nil || reviewRequest.ID == "" {
		t.Fatalf("review request = %s, %v", line, err)
	}
	feedback := "The target is outside the workspace and its relationship to the request is unclear."
	body, _ := json.Marshal(piApprovalReviewResult{Decision: protocol.PiApprovalReviewEscalate, Reason: feedback, ProviderID: "review-provider", ModelID: "review-model", Policy: piApprovalReviewPolicy})
	rt.deliverPending(reviewRequest.ID, piFrame{Kind: "result", ID: reviewRequest.ID, Ok: true, Status: http.StatusOK, Body: body}, 1)

	approval := waitPiApproval(t, rt)
	if approval.ReviewerFeedback != feedback {
		t.Fatalf("reviewer feedback = %q, want %q", approval.ReviewerFeedback, feedback)
	}
	if _, err := rt.respondApproval("session-test", root, approval.ID, protocol.PiApprovalDecisionOnce, ""); err != nil {
		t.Fatal(err)
	}
	if result := nextPiToolResult(t, sink); !result.OK {
		t.Fatalf("escalated result = %#v", result)
	}
	store, err := rt.ensurePiApprovalStore()
	if err != nil {
		t.Fatal(err)
	}
	history, err := store.ListHistory("device-test", "session-test", root, 0, 10)
	if err != nil || len(history.Items) != 1 {
		t.Fatalf("history = %+v, %v", history, err)
	}
	item := history.Items[0]
	if item.DecisionSource != protocol.PiApprovalSourceUser || item.ReviewerOutcome != protocol.PiApprovalReviewEscalate || item.Reason != feedback {
		t.Fatalf("escalated history = %+v", item)
	}
}

func TestPiToolBrokerLegacyLLMRejectEscalatesToUser(t *testing.T) {
	root := t.TempDir()
	rt, sink, root := newPiToolTestRuntime(t, root, filepath.Join(t.TempDir(), "state.db"))
	enablePiTestReviewer(t, rt)
	rt.mu.Lock()
	rt.caps.ModelInvocation = true
	rt.mu.Unlock()

	target := filepath.Join(t.TempDir(), "user-rejected.txt")
	dispatchPiTool(t, rt, piToolRequest{ID: "pitr_legacy_llm_reject", SessionID: "session-test", CWD: root, Tool: protocol.PiApprovalToolWrite, Input: piToolInput{Path: target, Content: "blocked by user"}})
	line := nextPiToolLine(t, sink)
	var request struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(line, &request); err != nil || request.ID == "" {
		t.Fatalf("review request = %s", line)
	}
	feedback := "Target is unrelated to the workspace request."
	body, _ := json.Marshal(piApprovalReviewResult{Decision: protocol.PiApprovalReviewReject, Reason: feedback, ProviderID: "review-provider", ModelID: "review-model", Policy: piApprovalReviewPolicy})
	rt.deliverPending(request.ID, piFrame{Kind: "result", ID: request.ID, Ok: true, Status: http.StatusOK, Body: body}, 1)

	approval := waitPiApproval(t, rt)
	if approval.ReviewerFeedback != feedback {
		t.Fatalf("legacy reject feedback = %q, want %q", approval.ReviewerFeedback, feedback)
	}
	if _, err := os.Stat(target); !os.IsNotExist(err) {
		t.Fatalf("target exists before user decision: %v", err)
	}
	if _, err := rt.respondApproval("session-test", root, approval.ID, protocol.PiApprovalDecisionReject, ""); err != nil {
		t.Fatal(err)
	}
	if result := nextPiToolResult(t, sink); result.OK || result.Error != "approval_rejected" {
		t.Fatalf("user-rejected result = %#v", result)
	}
	if _, err := os.Stat(target); !os.IsNotExist(err) {
		t.Fatalf("user-rejected target exists: %v", err)
	}
	store, err := rt.ensurePiApprovalStore()
	if err != nil {
		t.Fatal(err)
	}
	history, err := store.ListHistory("device-test", "session-test", root, 0, 10)
	if err != nil || len(history.Items) != 1 {
		t.Fatalf("history = %+v, %v", history, err)
	}
	item := history.Items[0]
	if item.DecisionSource != protocol.PiApprovalSourceUser || item.Decision != protocol.PiApprovalDecisionReject || item.ReviewerOutcome != protocol.PiApprovalReviewEscalate || item.Reason != feedback {
		t.Fatalf("legacy reject escalation history = %+v", item)
	}
}

func TestPiToolBrokerCreatesNestedExternalWrite(t *testing.T) {
	root := t.TempDir()
	rt, sink, root := newPiToolTestRuntime(t, root, filepath.Join(t.TempDir(), "state.db"))
	target := filepath.Join(t.TempDir(), "nested", "deeper", "file.txt")
	dispatchPiTool(t, rt, piToolRequest{ID: "pitr_nested_external", SessionID: "session-test", CWD: root, Tool: "write", Input: piToolInput{Path: target, Content: "external"}})
	approval := waitPiApproval(t, rt)
	if status, err := rt.respondApproval("session-test", root, approval.ID, protocol.PiApprovalDecisionOnce, ""); err != nil || status != 200 {
		t.Fatalf("respond once = %d, %v", status, err)
	}
	if result := nextPiToolResult(t, sink); !result.OK {
		t.Fatalf("nested external write = %#v", result)
	}
	data, err := os.ReadFile(target)
	if err != nil || string(data) != "external" {
		t.Fatalf("written file = %q, %v", data, err)
	}
}

func TestPiToolBrokerRelativePathsOutsideWorkspaceUseApproval(t *testing.T) {
	parent, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	workspace := filepath.Join(parent, "workspace")
	if err := os.Mkdir(workspace, 0o755); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(parent, "outside.txt")
	if err := os.WriteFile(target, []byte("outside"), 0o600); err != nil {
		t.Fatal(err)
	}
	rt, sink, root := newPiToolTestRuntime(t, workspace, filepath.Join(t.TempDir(), "state.db"))
	relative := filepath.Join("..", filepath.Base(target))

	dispatchPiTool(t, rt, piToolRequest{ID: "pitr_relative_read", SessionID: "session-test", CWD: root, Tool: "read", Input: piToolInput{Path: relative}})
	readApproval := waitPiApproval(t, rt)
	if readApproval.Path != target {
		t.Fatalf("read approval path = %q, want %q", readApproval.Path, target)
	}
	if status, err := rt.respondApproval("session-test", root, readApproval.ID, protocol.PiApprovalDecisionOnce, ""); err != nil || status != 200 {
		t.Fatalf("approve relative read = %d, %v", status, err)
	}
	if result := nextPiToolResult(t, sink); !result.OK || result.Output != "outside" {
		t.Fatalf("relative read result = %#v", result)
	}

	dispatchPiTool(t, rt, piToolRequest{ID: "pitr_relative_edit", SessionID: "session-test", CWD: root, Tool: "edit", Input: piToolInput{Path: relative, Edits: []piToolEdit{{OldText: "outside", NewText: "edited"}}}})
	editApproval := waitPiApproval(t, rt)
	if editApproval.Path != target {
		t.Fatalf("edit approval path = %q, want %q", editApproval.Path, target)
	}
	if status, err := rt.respondApproval("session-test", root, editApproval.ID, protocol.PiApprovalDecisionOnce, ""); err != nil || status != 200 {
		t.Fatalf("approve relative edit = %d, %v", status, err)
	}
	if result := nextPiToolResult(t, sink); !result.OK {
		t.Fatalf("relative edit result = %#v", result)
	}
	if data, err := os.ReadFile(target); err != nil || string(data) != "edited" {
		t.Fatalf("edited external file = %q, %v", data, err)
	}

	created := filepath.Join(parent, "created.txt")
	dispatchPiTool(t, rt, piToolRequest{ID: "pitr_relative_write", SessionID: "session-test", CWD: root, Tool: "write", Input: piToolInput{Path: filepath.Join("..", filepath.Base(created)), Content: "created"}})
	writeApproval := waitPiApproval(t, rt)
	if writeApproval.Path != created {
		t.Fatalf("write approval path = %q, want %q", writeApproval.Path, created)
	}
	if status, err := rt.respondApproval("session-test", root, writeApproval.ID, protocol.PiApprovalDecisionOnce, ""); err != nil || status != 200 {
		t.Fatalf("approve relative write = %d, %v", status, err)
	}
	if result := nextPiToolResult(t, sink); !result.OK {
		t.Fatalf("relative write result = %#v", result)
	}
	if data, err := os.ReadFile(created); err != nil || string(data) != "created" {
		t.Fatalf("created external file = %q, %v", data, err)
	}
}

func TestPiToolBrokerBashPendingAndCancel(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell assertion is POSIX-specific")
	}
	root := t.TempDir()
	rt, sink, root := newPiToolTestRuntime(t, root, filepath.Join(t.TempDir(), "state.db"))
	dispatchPiTool(t, rt, piToolRequest{ID: "pitr_bash", SessionID: "session-test", CWD: root, Tool: "bash", Input: piToolInput{Command: "pwd"}})
	approval := waitPiApproval(t, rt)
	if approval.Tool != protocol.PiApprovalToolBash || approval.Command != "pwd" {
		t.Fatalf("bash approval = %#v", approval)
	}
	if _, err := rt.respondApproval("session-test", root, approval.ID, protocol.PiApprovalDecisionOnce, ""); err != nil {
		t.Fatal(err)
	}
	result := nextPiToolResult(t, sink)
	if !result.OK || strings.TrimSpace(result.Output) != root {
		t.Fatalf("bash result = %#v, cwd = %q", result, root)
	}

	external := filepath.Join(t.TempDir(), "cancel.txt")
	dispatchPiTool(t, rt, piToolRequest{ID: "pitr_cancel", SessionID: "session-test", CWD: root, Tool: "write", Input: piToolInput{Path: external, Content: "no"}})
	_ = waitPiApproval(t, rt)
	rt.handleToolCancel("pitr_cancel", 1)
	if result := nextPiToolResult(t, sink); result.OK || result.Error != "tool_canceled" {
		t.Fatalf("cancel result = %#v", result)
	}
}

func TestPiToolShellTimeoutDefaultAndDecode(t *testing.T) {
	if piToolShellDefaultTimeout != 120*time.Second {
		t.Fatalf("default shell timeout = %v, want 120s", piToolShellDefaultTimeout)
	}

	input, err := decodePiToolInput(protocol.PiApprovalToolBash, json.RawMessage(`{"command":"sleep 1","timeout":180000}`))
	if err != nil || input.Timeout == nil || *input.Timeout != 180000 {
		t.Fatalf("decode caller timeout = %#v, %v", input.Timeout, err)
	}
}

func TestPiToolBrokerShellTimeoutClassification(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell assertion is POSIX-specific")
	}
	root := t.TempDir()
	rt, sink, root := newPiToolTestRuntime(t, root, filepath.Join(t.TempDir(), "state.db"))

	timeoutMS := 25
	dispatchPiTool(t, rt, piToolRequest{ID: "pitr_timeout", SessionID: "session-test", CWD: root, Tool: protocol.PiApprovalToolBash, Input: piToolInput{Command: "sleep 5", Timeout: &timeoutMS}})
	approval := waitPiApproval(t, rt)
	if _, err := rt.respondApproval("session-test", root, approval.ID, protocol.PiApprovalDecisionOnce, ""); err != nil {
		t.Fatal(err)
	}
	if result := nextPiToolResult(t, sink); result.OK || result.Error != "tool_timed_out" {
		t.Fatalf("deadline result = %#v", result)
	}

	dispatchPiTool(t, rt, piToolRequest{ID: "pitr_running_cancel", SessionID: "session-test", CWD: root, Tool: protocol.PiApprovalToolBash, Input: piToolInput{Command: "printf started > started; sleep 5"}})
	approval = waitPiApproval(t, rt)
	if _, err := rt.respondApproval("session-test", root, approval.ID, protocol.PiApprovalDecisionOnce, ""); err != nil {
		t.Fatal(err)
	}
	started := filepath.Join(root, "started")
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := os.Stat(started); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("shell command did not start")
		}
		time.Sleep(5 * time.Millisecond)
	}
	rt.handleToolCancel("pitr_running_cancel", 1)
	if result := nextPiToolResult(t, sink); result.OK || result.Error != "tool_canceled" {
		t.Fatalf("cancel result = %#v", result)
	}
}

func TestPiToolBrokerShellExitKeepsOutput(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell assertion is POSIX-specific")
	}
	root := t.TempDir()
	rt, sink, root := newPiToolTestRuntime(t, root, filepath.Join(t.TempDir(), "state.db"))
	dispatchPiTool(t, rt, piToolRequest{ID: "pitr_exit", SessionID: "session-test", CWD: root, Tool: protocol.PiApprovalToolBash, Input: piToolInput{Command: "printf 'partial-out'; exit 3"}})
	approval := waitPiApproval(t, rt)
	if _, err := rt.respondApproval("session-test", root, approval.ID, protocol.PiApprovalDecisionOnce, ""); err != nil {
		t.Fatal(err)
	}
	result := nextPiToolResult(t, sink)
	if result.OK || result.Error != "tool_failed" {
		t.Fatalf("exit result = %#v", result)
	}
	// 非零退出仍要返回输出和退出码，否则模型只能看到 tool_failed。
	if !strings.Contains(result.Output, "partial-out") || !strings.Contains(result.Output, "Command exited with code 3") {
		t.Fatalf("exit output = %q", result.Output)
	}
}

func TestPiToolBrokerShellTimeoutKeepsOutput(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell assertion is POSIX-specific")
	}
	root := t.TempDir()
	rt, sink, root := newPiToolTestRuntime(t, root, filepath.Join(t.TempDir(), "state.db"))
	timeoutMS := 50
	dispatchPiTool(t, rt, piToolRequest{ID: "pitr_timeout_output", SessionID: "session-test", CWD: root, Tool: protocol.PiApprovalToolBash, Input: piToolInput{Command: "printf 'before-timeout'; sleep 5", Timeout: &timeoutMS}})
	approval := waitPiApproval(t, rt)
	if _, err := rt.respondApproval("session-test", root, approval.ID, protocol.PiApprovalDecisionOnce, ""); err != nil {
		t.Fatal(err)
	}
	result := nextPiToolResult(t, sink)
	if result.OK || result.Error != "tool_timed_out" {
		t.Fatalf("timeout result = %#v", result)
	}
	if !strings.Contains(result.Output, "before-timeout") || !strings.Contains(result.Output, "Command timed out") {
		t.Fatalf("timeout output = %q", result.Output)
	}
}

func TestPiToolBrokerShellTimeoutStartsAfterApproval(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell assertion is POSIX-specific")
	}
	root := t.TempDir()
	rt, sink, root := newPiToolTestRuntime(t, root, filepath.Join(t.TempDir(), "state.db"))
	timeoutMS := 250
	dispatchPiTool(t, rt, piToolRequest{ID: "pitr_approval_delay", SessionID: "session-test", CWD: root, Tool: protocol.PiApprovalToolBash, Input: piToolInput{Command: "printf approved", Timeout: &timeoutMS}})
	approval := waitPiApproval(t, rt)
	time.Sleep(2 * time.Duration(timeoutMS) * time.Millisecond)
	if _, err := rt.respondApproval("session-test", root, approval.ID, protocol.PiApprovalDecisionOnce, ""); err != nil {
		t.Fatal(err)
	}
	if result := nextPiToolResult(t, sink); !result.OK || result.Output != "approved" {
		t.Fatalf("delayed approval result = %#v", result)
	}
}

func TestPiBoundToolPathRejectsRetargeting(t *testing.T) {
	root := t.TempDir()
	info, err := os.Stat(root)
	if err != nil {
		t.Fatal(err)
	}
	externalDir := t.TempDir()
	target := filepath.Join(externalDir, "target.txt")
	secret := filepath.Join(externalDir, "secret.txt")
	if err := os.WriteFile(target, []byte("approved"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(secret, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	resolved, err := resolvePiToolPath(root, target, false)
	if err != nil {
		t.Fatal(err)
	}
	bound, err := bindPiToolPath(piToolSessionScope{cwd: root, info: info}, resolved, protocol.PiApprovalToolRead, true)
	if err != nil {
		t.Fatal(err)
	}
	defer bound.Close()
	if err := os.Remove(target); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(secret, target); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	rechecked, err := resolvePiToolPath(root, target, false)
	if err != nil {
		t.Fatal(err)
	}
	if err := bound.revalidate(rechecked); err == nil {
		t.Fatal("retargeted read remained valid")
	}
	output, err := executePiRead(bound.file, nil, nil)
	if err != nil || output != "approved" {
		t.Fatalf("bound read = %q, %v", output, err)
	}
}

func TestPiEditUsesPinnedFileAfterPathReplacement(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("renaming an open file is platform-specific")
	}
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(root)
	if err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(root, "target.txt")
	original := filepath.Join(root, "original.txt")
	if err := os.WriteFile(target, []byte("old content"), 0o600); err != nil {
		t.Fatal(err)
	}
	resolved, err := resolvePiToolPath(root, target, true)
	if err != nil {
		t.Fatal(err)
	}
	bound, err := bindPiToolPath(piToolSessionScope{cwd: root, info: info}, resolved, protocol.PiApprovalToolEdit, false)
	if err != nil {
		t.Fatal(err)
	}
	defer bound.Close()
	if err := bound.revalidate(resolved); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(target, original); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, []byte("replacement"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := executePiEdit(bound, []piToolEdit{{OldText: "old", NewText: "new"}}); err == nil {
		t.Fatal("edit replaced a different directory entry")
	}
	if data, err := os.ReadFile(target); err != nil || string(data) != "replacement" {
		t.Fatalf("replacement file = %q, %v", data, err)
	}
	if data, err := os.ReadFile(original); err != nil || string(data) != "old content" {
		t.Fatalf("pinned file = %q, %v", data, err)
	}
}

func TestPiEditDoesNotModifyHardLinkAliases(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	external := filepath.Join(t.TempDir(), "alias.txt")
	target := filepath.Join(root, "target.txt")
	if err := os.WriteFile(external, []byte("old content"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(external, target); err != nil {
		t.Skipf("hard links unavailable: %v", err)
	}
	info, err := os.Stat(root)
	if err != nil {
		t.Fatal(err)
	}
	resolved, err := resolvePiToolPath(root, target, true)
	if err != nil {
		t.Fatal(err)
	}
	bound, err := bindPiToolPath(piToolSessionScope{cwd: root, info: info}, resolved, protocol.PiApprovalToolEdit, false)
	if err != nil {
		t.Fatal(err)
	}
	defer bound.Close()
	if err := executePiEdit(bound, []piToolEdit{{OldText: "old", NewText: "new"}}); err != nil {
		t.Fatal(err)
	}
	if data, err := os.ReadFile(target); err != nil || string(data) != "new content" {
		t.Fatalf("edited path = %q, %v", data, err)
	}
	if data, err := os.ReadFile(external); err != nil || string(data) != "old content" {
		t.Fatalf("external alias = %q, %v", data, err)
	}
}

func TestPiRootedWriteDoesNotFollowInsertedSymlinks(t *testing.T) {
	root := t.TempDir()
	root, err := filepath.EvalSymlinks(root)
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(root)
	if err != nil {
		t.Fatal(err)
	}
	external := t.TempDir()
	secret := filepath.Join(external, "secret.txt")
	if err := os.WriteFile(secret, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(root, "target.txt")
	if err := os.WriteFile(target, []byte("inside"), 0o600); err != nil {
		t.Fatal(err)
	}
	resolved, err := resolvePiToolPath(root, target, true)
	if err != nil {
		t.Fatal(err)
	}
	bound, err := bindPiToolPath(piToolSessionScope{cwd: root, info: info}, resolved, protocol.PiApprovalToolWrite, false)
	if err != nil {
		t.Fatal(err)
	}
	defer bound.Close()
	if err := os.Remove(target); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(secret, target); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	if err := atomicPiWrite(bound.root, bound.name, []byte("changed"), 0, resolved.info); err == nil {
		t.Fatal("rooted write followed a replacement symlink")
	}
	data, err := os.ReadFile(secret)
	if err != nil || string(data) != "secret" {
		t.Fatalf("external target changed: %q, %v", data, err)
	}

	nested, err := resolvePiToolPath(root, "nested/file.txt", true)
	if err != nil {
		t.Fatal(err)
	}
	nestedBound, err := bindPiToolPath(piToolSessionScope{cwd: root, info: info}, nested, protocol.PiApprovalToolWrite, false)
	if err != nil {
		t.Fatal(err)
	}
	defer nestedBound.Close()
	if err := os.Symlink(external, filepath.Join(root, "nested")); err != nil {
		t.Skipf("directory symlink unavailable: %v", err)
	}
	if err := atomicPiWrite(nestedBound.root, nestedBound.name, []byte("escape"), 0, nil); err == nil {
		t.Fatal("rooted nested write escaped through a symlink")
	}
	if _, err := os.Stat(filepath.Join(external, "file.txt")); !os.IsNotExist(err) {
		t.Fatalf("escaped file exists: %v", err)
	}

	sibling := filepath.Join(root, "sibling")
	if err := os.Mkdir(sibling, 0o755); err != nil {
		t.Fatal(err)
	}
	internal, err := resolvePiToolPath(root, "nested-internal/file.txt", true)
	if err != nil {
		t.Fatal(err)
	}
	internalBound, err := bindPiToolPath(piToolSessionScope{cwd: root, info: info}, internal, protocol.PiApprovalToolWrite, false)
	if err != nil {
		t.Fatal(err)
	}
	defer internalBound.Close()
	if err := os.Symlink(sibling, filepath.Join(root, "nested-internal")); err != nil {
		t.Skipf("directory symlink unavailable: %v", err)
	}
	if err := atomicPiWrite(internalBound.root, internalBound.name, []byte("redirect"), 0, nil); err == nil {
		t.Fatal("rooted nested write followed an internal symlink")
	}
	if _, err := os.Stat(filepath.Join(sibling, "file.txt")); !os.IsNotExist(err) {
		t.Fatalf("redirected file exists: %v", err)
	}
}

func TestRegisterToolSessionClearsRulesWhenWorkspaceIdentityChanges(t *testing.T) {
	root := t.TempDir()
	root, err := filepath.EvalSymlinks(root)
	if err != nil {
		t.Fatal(err)
	}
	cwd := filepath.Join(root, "project")
	if err := os.Mkdir(cwd, 0o755); err != nil {
		t.Fatal(err)
	}
	dbPath := filepath.Join(t.TempDir(), "state.db")
	rt := NewPiRuntime(Config{WorkspaceRoots: []string{root}, DeviceID: "device-test", PiApprovalDBPath: dbPath}, zap.NewNop())
	if err := rt.registerToolSession("session-test", cwd); err != nil {
		t.Fatal(err)
	}
	store, err := rt.ensurePiApprovalStore()
	if err != nil {
		t.Fatal(err)
	}
	rt.mu.Lock()
	workspaceID := rt.sessionScopes[newPiApprovalSessionKey("session-test", cwd)].identity
	rt.mu.Unlock()
	if err := store.AllowSession("device-test", "session-test", cwd, workspaceID, protocol.PiApprovalToolBash, "pwd"); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(cwd, cwd+"-old"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(cwd, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := rt.registerToolSession("session-test", cwd); err == nil {
		t.Fatal("replacement workspace retained the session scope")
	}
	allowed, err := store.IsAllowed("device-test", "session-test", cwd, workspaceID, protocol.PiApprovalToolBash, "pwd")
	if err != nil || allowed {
		t.Fatalf("replacement workspace retained approval: allowed=%t err=%v", allowed, err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestPiToolReverseFrameStrictness(t *testing.T) {
	valid := `{"kind":"tool_request","id":"pitr_abc","sessionId":"session-test","cwd":"/tmp/work","tool":"write","input":{"path":"file.txt","content":"x"}}`
	frame, err := decodeFrameStrict([]byte(valid))
	if err != nil || frame.Kind != "tool_request" || frame.ToolRequest == nil {
		t.Fatalf("valid reverse frame = %#v, %v", frame, err)
	}
	for _, malformed := range []string{
		`{"kind":"tool_request","id":"pitr_a","id":"pitr_b","sessionId":"s","cwd":"/tmp/work","tool":"read","input":{"path":"x"}}`,
		`{"kind":"tool_request","id":"pitr_a","sessionId":"s","cwd":"/tmp/work","tool":"read","input":null}`,
		`{"kind":"tool_request","id":"pitr_a","sessionId":"s","cwd":"/tmp/work","tool":"read","input":{"path":"x","unknown":true}}`,
		`{"Kind":"tool_request","id":"pitr_a","sessionId":"s","cwd":"/tmp/work","tool":"read","input":{"path":"x"}}`,
		`{"type":"tool_cancel","id":"pitr_a","extra":true}`,
	} {
		if _, err := decodeFrameStrict([]byte(malformed)); err == nil {
			t.Fatalf("accepted malformed reverse frame: %s", malformed)
		}
	}
}

func TestPiRuntimeBrokerCapabilitiesByProtocol(t *testing.T) {
	v11, err := decodeFrameStrict([]byte(readyFrame()))
	if err != nil || !v11.Capabilities.WorkspaceMutationTools || !v11.Capabilities.ToolApprovals || !v11.Capabilities.ModelInvocation || !newTestRuntime(t, Config{}).validateReadyLocked(v11) {
		t.Fatalf("v11 capabilities = %#v, %v", v11.Capabilities, err)
	}
	v10Raw := strings.ReplaceAll(readyFrame(), piProtocolVersion, piContextUsageProtocolVersion)
	v10, err := decodeFrameStrict([]byte(v10Raw))
	if err != nil || !v10.Capabilities.WorkspaceMutationTools || !v10.Capabilities.ToolApprovals || !v10.Capabilities.ModelInvocation || !newTestRuntime(t, Config{}).validateReadyLocked(v10) {
		t.Fatalf("v10 capabilities = %#v, %v", v10.Capabilities, err)
	}
	v9Raw := strings.ReplaceAll(readyFrame(), piProtocolVersion, piModelInvocationProtocolVersion)
	v9, err := decodeFrameStrict([]byte(v9Raw))
	if err != nil || !v9.Capabilities.WorkspaceMutationTools || !v9.Capabilities.ToolApprovals || !v9.Capabilities.ModelInvocation || !newTestRuntime(t, Config{}).validateReadyLocked(v9) {
		t.Fatalf("v9 capabilities = %#v, %v", v9.Capabilities, err)
	}
	v8Raw := strings.ReplaceAll(readyFrame(), piProtocolVersion, piBrokerProtocolVersion)
	v8Raw = strings.Replace(v8Raw, `"modelInvocation":true`, `"modelInvocation":false`, 1)
	v8, err := decodeFrameStrict([]byte(v8Raw))
	if err != nil || !v8.Capabilities.WorkspaceMutationTools || !v8.Capabilities.ToolApprovals || !newTestRuntime(t, Config{}).validateReadyLocked(v8) {
		t.Fatalf("v8 capabilities = %#v, %v", v8.Capabilities, err)
	}
	v7Raw := strings.ReplaceAll(readyFrame(), piProtocolVersion, piDiagnosticsProtocolVersion)
	v7Raw = strings.Replace(v7Raw, `"modelInvocation":true`, `"modelInvocation":false`, 1)
	v7Raw = strings.ReplaceAll(v7Raw, `,"workspaceMutationTools":true,"toolApprovals":true`, "")
	v7, err := decodeFrameStrict([]byte(v7Raw))
	if err != nil || v7.Capabilities.WorkspaceMutationTools || v7.Capabilities.ToolApprovals {
		t.Fatalf("v7 capabilities = %#v, %v", v7.Capabilities, err)
	}
	if !newTestRuntime(t, Config{}).validateReadyLocked(v7) {
		t.Fatal("v7 ready frame was not accepted")
	}
}

var _ io.WriteCloser = (*piToolResultSink)(nil)

func TestPiRuntimeSetApprovalReviewerValidatesAndReplaces(t *testing.T) {
	seeded := NewPiRuntime(Config{PiApprovalReviewerEnabled: true, PiApprovalReviewerProviderID: "provider", PiApprovalReviewerModelID: "model", PiApprovalReviewerTimeoutSeconds: 45, PiApprovalReviewerMaxConcurrent: 6, PiApprovalReviewerMaxQueued: 12}, zap.NewNop())
	if got := seeded.approvalReviewer(); !got.Enabled || got.ProviderID != "provider" || got.ModelID != "model" || got.Timeout != 45*time.Second || got.MaxConcurrent != 6 || got.MaxQueued != 12 {
		t.Fatalf("constructor reviewer = %+v", got)
	}

	rt := NewPiRuntime(Config{}, zap.NewNop())
	if got := rt.approvalReviewer(); got.Enabled || got.Timeout != DefaultPiApprovalReviewerTimeoutSeconds*time.Second || got.MaxConcurrent != DefaultPiApprovalReviewerMaxConcurrent || got.MaxQueued != DefaultPiApprovalReviewerMaxQueued {
		t.Fatalf("reviewer without configuration = %+v", got)
	}
	if err := rt.SetApprovalReviewer(true, "bad provider", "model", 30, 10, 32); err == nil {
		t.Fatal("expected an invalid provider to be rejected")
	}
	if err := rt.SetApprovalReviewer(true, "provider", "", 30, 10, 32); err == nil {
		t.Fatal("expected a missing model to be rejected")
	}
	if err := rt.SetApprovalReviewer(true, "provider", "model", MaxPiApprovalReviewerTimeoutSeconds+1, 10, 32); err == nil {
		t.Fatal("expected an invalid timeout to be rejected")
	}
	if err := rt.SetApprovalReviewer(true, "provider", "model", 30, MaxPiApprovalReviewerMaxConcurrent+1, 32); err == nil {
		t.Fatal("expected an invalid concurrency to be rejected")
	}
	if err := rt.SetApprovalReviewer(true, "provider", "model", 30, 10, MaxPiApprovalReviewerMaxQueued+1); err == nil {
		t.Fatal("expected an invalid queue length to be rejected")
	}
	if got := rt.approvalReviewer(); got.Enabled || got.ProviderID != "" || got.ModelID != "" || got.Timeout != DefaultPiApprovalReviewerTimeoutSeconds*time.Second || got.MaxConcurrent != DefaultPiApprovalReviewerMaxConcurrent || got.MaxQueued != DefaultPiApprovalReviewerMaxQueued {
		t.Fatalf("invalid update mutated the reviewer: %+v", got)
	}
	if err := rt.SetApprovalReviewer(true, "provider", "model", 60, 20, 40); err != nil {
		t.Fatal(err)
	}
	if got := rt.approvalReviewer(); !got.Enabled || got.ProviderID != "provider" || got.ModelID != "model" || got.Timeout != time.Minute || got.MaxConcurrent != 20 || got.MaxQueued != 40 {
		t.Fatalf("reviewer = %+v", got)
	}
	// Zero values normalize to the defaults instead of an error.
	if err := rt.SetApprovalReviewer(false, "", "", 15, 0, 0); err != nil {
		t.Fatal(err)
	}
	if got := rt.approvalReviewer(); got.Enabled || got.Timeout != 15*time.Second || got.MaxConcurrent != DefaultPiApprovalReviewerMaxConcurrent || got.MaxQueued != DefaultPiApprovalReviewerMaxQueued {
		t.Fatalf("reviewer not disabled: %+v", got)
	}
}

func TestPiToolBrokerLLMReviewerAppliesLiveWithoutRestart(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell assertion is POSIX-specific")
	}
	root := t.TempDir()
	rt, sink, root := newPiToolTestRuntime(t, root, filepath.Join(t.TempDir(), "state.db"))

	// Without a reviewer the first command needs a person.
	dispatchPiTool(t, rt, piToolRequest{ID: "pitr_live_before", SessionID: "session-test", CWD: root, Tool: protocol.PiApprovalToolBash, Input: piToolInput{Command: "printf before"}})
	approval := waitPiApproval(t, rt)
	if _, err := rt.respondApproval("session-test", root, approval.ID, protocol.PiApprovalDecisionOnce, ""); err != nil {
		t.Fatal(err)
	}
	if result := nextPiToolResult(t, sink); !result.OK || result.Output != "before" {
		t.Fatalf("unreviewed result = %#v", result)
	}

	// Enabling the reviewer on this same runtime, as saving Agent settings does,
	// must change the next approval without restarting the sidecar or session.
	enablePiTestReviewer(t, rt)
	rt.mu.Lock()
	rt.caps.ModelInvocation = true
	rt.mu.Unlock()

	dispatchPiTool(t, rt, piToolRequest{ID: "pitr_live_after", SessionID: "session-test", CWD: root, Tool: protocol.PiApprovalToolBash, Input: piToolInput{Command: "printf after"}})
	line := nextPiToolLine(t, sink)
	var reviewRequest struct {
		ID        string `json:"id"`
		Operation string `json:"operation"`
	}
	if err := json.Unmarshal(line, &reviewRequest); err != nil || reviewRequest.Operation != "approval.review" || reviewRequest.ID == "" {
		t.Fatalf("review request = %s, %v", line, err)
	}
	body, _ := json.Marshal(piApprovalReviewResult{Decision: protocol.PiApprovalReviewAllow, Reason: "Command matches the requested output.", ProviderID: "review-provider", ModelID: "review-model", Policy: piApprovalReviewPolicy})
	rt.deliverPending(reviewRequest.ID, piFrame{Kind: "result", ID: reviewRequest.ID, Ok: true, Status: http.StatusOK, Body: body}, 1)
	if result := nextPiToolResult(t, sink); !result.OK || result.Output != "after" {
		t.Fatalf("reviewed result = %#v", result)
	}
	rt.mu.Lock()
	pending := len(rt.approvals)
	rt.mu.Unlock()
	if pending != 0 {
		t.Fatalf("live reviewer created %d user approvals", pending)
	}
}

func TestPiRuntimeReviewExternalApprovalSendsTranscriptAndAppliesLiveSettings(t *testing.T) {
	root := t.TempDir()
	rt, sink, root := newPiToolTestRuntime(t, root, filepath.Join(t.TempDir(), "state.db"))

	// 审查器未启用时直接返回 Enabled=false，不向 sidecar 发请求。
	if disabled := rt.ReviewExternalApproval(context.Background(), agyApprovalReviewRequest{
		SessionID: "agy-1", CWD: root, Tool: protocol.PiApprovalToolBash, Command: "go test ./...", Transcript: "user: run tests",
	}); disabled.Enabled {
		t.Fatalf("disabled review = %+v, want Enabled=false", disabled)
	}

	// 动态开启审查器，无需重启 sidecar 即可对外部后端生效。
	enablePiTestReviewer(t, rt)
	rt.mu.Lock()
	rt.caps.ModelInvocation = true
	rt.mu.Unlock()

	done := make(chan agyApprovalReviewResult, 1)
	go func() {
		done <- rt.ReviewExternalApproval(context.Background(), agyApprovalReviewRequest{
			SessionID: "agy-1", CWD: root, Tool: protocol.PiApprovalToolBash, Command: "go test ./...", Transcript: "user: run tests",
		})
	}()
	line := nextPiToolLine(t, sink)
	var reviewReq struct {
		ID        string `json:"id"`
		Operation string `json:"operation"`
		Params    struct {
			SessionID  string `json:"sessionId"`
			CWD        string `json:"cwd"`
			ProviderID string `json:"providerId"`
			ModelID    string `json:"modelId"`
			Tool       string `json:"tool"`
			Command    string `json:"command"`
			Policy     string `json:"policy"`
			Transcript string `json:"transcript"`
		} `json:"params"`
	}
	if err := json.Unmarshal(line, &reviewReq); err != nil {
		t.Fatalf("decode external review request: %v (%s)", err, line)
	}
	if reviewReq.Operation != "approval.review" || reviewReq.Params.SessionID != "agy-1" || reviewReq.Params.Command != "go test ./..." || reviewReq.Params.Transcript != "user: run tests" || reviewReq.Params.Policy != piApprovalReviewPolicy {
		t.Fatalf("external review request = %+v", reviewReq)
	}
	body, _ := json.Marshal(piApprovalReviewResult{
		Decision:   protocol.PiApprovalReviewAllow,
		Reason:     "Safe workspace test command.",
		ProviderID: "review-provider",
		ModelID:    "review-model",
		Policy:     piApprovalReviewPolicy,
	})
	rt.deliverPending(reviewReq.ID, piFrame{Kind: "result", ID: reviewReq.ID, Ok: true, Status: http.StatusOK, Body: body}, 1)

	got := <-done
	if !got.Enabled || got.Outcome != protocol.PiApprovalReviewAllow || got.Reason != "Safe workspace test command." || got.ProviderID != "review-provider" || got.ModelID != "review-model" {
		t.Fatalf("external review result = %+v", got)
	}
}
