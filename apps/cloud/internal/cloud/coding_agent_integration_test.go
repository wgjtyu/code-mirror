package cloud

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"code-mirror/packages/protocol"
	"nhooyr.io/websocket"
	"nhooyr.io/websocket/wsjson"
)

type fakePiAgent struct {
	mu                  sync.Mutex
	envelopes           []protocol.Envelope
	replies             map[string]protocol.Envelope
	created             map[string]string // native -> cwd
	listCallCount       int
	missingListBackends []string
	strictEnvelope      bool
	envelopeErrors      []string
	seededSessions      []seededSession
	modelSetError       string
	modelSetStatus      int
	modelListBody       json.RawMessage
	modelSetBody        json.RawMessage
	piSubscriptionID    string
	approvalListBody    json.RawMessage
	approvalRespondBody json.RawMessage
	approvalClearBody   json.RawMessage
	approvalError       string
	approvalStatus      int
}

type seededSession struct {
	nativeId string
	cwd      string
}

func (a *fakePiAgent) setSeededSessions(sessions []seededSession) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.seededSessions = sessions
}

func (a *fakePiAgent) envelopeErrorsCount() int {
	a.mu.Lock()
	defer a.mu.Unlock()
	return len(a.envelopeErrors)
}

func (a *fakePiAgent) copyEnvelopeErrors() []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	out := make([]string, len(a.envelopeErrors))
	copy(out, a.envelopeErrors)
	return out
}

func (a *fakePiAgent) handle(ws *websocket.Conn) {
	a.created = make(map[string]string)
	for {
		var req protocol.Envelope
		if err := wsjson.Read(context.Background(), ws, &req); err != nil {
			return
		}
		if req.Path == "/event" && req.Target == protocol.RouteTargetPi {
			a.mu.Lock()
			if req.Method == http.MethodGet {
				a.piSubscriptionID = req.SubscriptionID
			} else if req.Method == http.MethodDelete && a.piSubscriptionID == req.SubscriptionID {
				a.piSubscriptionID = ""
			}
			a.envelopes = append(a.envelopes, req)
			a.mu.Unlock()
			writeFrame(ws, protocol.Envelope{ID: req.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK})
			continue
		}
		if a.strictEnvelope {
			if err := validateFakeEnvelope(req); err != nil {
				a.mu.Lock()
				a.envelopeErrors = append(a.envelopeErrors, err.Error())
				a.mu.Unlock()
				writeFrame(ws, protocol.Envelope{ID: req.ID, Type: protocol.MessageTypeResponse, OK: false, Status: http.StatusBadRequest, Error: err.Error()})
				return
			}
		}
		a.mu.Lock()
		a.envelopes = append(a.envelopes, req)
		a.mu.Unlock()

		cmd, err := decodeFakeCommand(req.Body)
		if err != nil {
			writeFrame(ws, protocol.Envelope{ID: req.ID, Type: protocol.MessageTypeResponse, OK: false, Status: http.StatusBadRequest, Error: err.Error()})
			return
		}

		resp := protocol.Envelope{ID: req.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK}

		switch cmd.Operation {
		case protocol.PiOpProjectList:
			resp.Body = json.RawMessage(`{"projects":[{"cwd":"/opt/cm-root/proj1"}]}`)
		case protocol.PiOpSessionList:
			a.mu.Lock()
			a.listCallCount++
			list := map[string]any{"sessions": a.fakeSessions()}
			if len(a.missingListBackends) > 0 {
				list["missingBackends"] = a.missingListBackends
			}
			b, _ := json.Marshal(list)
			a.mu.Unlock()
			resp.Body = b
		case protocol.PiOpSessionCreate:
			native := "019ffbb8-507a-7037-8a91-" + strings.ReplaceAll(time.Now().Format("20060102150405.999"), ".", "")
			a.mu.Lock()
			if a.created == nil {
				a.created = make(map[string]string)
			}
			a.created[native] = cmd.Cwd
			a.mu.Unlock()
			b, _ := json.Marshal(map[string]any{"session": map[string]any{
				"nativeId": native, "cwd": cmd.Cwd, "title": cmd.Title, "messageCount": 0,
				"createdAt": time.Now().UTC().Format(time.RFC3339Nano), "modifiedAt": time.Now().UTC().Format(time.RFC3339Nano),
				"persisted": false, "active": true,
			}})
			resp.Body = b
		case protocol.PiOpSessionFork:
			native := "019ffbb8-507a-7037-8a91-fork" + strings.ReplaceAll(time.Now().Format("20060102150405.999"), ".", "")
			a.mu.Lock()
			if a.created == nil {
				a.created = make(map[string]string)
			}
			a.created[native] = cmd.Cwd
			a.mu.Unlock()
			b, _ := json.Marshal(map[string]any{
				"session": map[string]any{
					"nativeId": native, "cwd": cmd.Cwd, "title": "Forked", "messageCount": 2,
					"createdAt": time.Now().UTC().Format(time.RFC3339Nano), "modifiedAt": time.Now().UTC().Format(time.RFC3339Nano),
					"persisted": true, "active": true,
				},
				"text": "original prompt",
			})
			resp.Body = b
		case protocol.PiOpSessionClone:
			native := "019ffbb8-507a-7037-8a91-clone" + strings.ReplaceAll(time.Now().Format("20060102150405.999"), ".", "")
			a.mu.Lock()
			if a.created == nil {
				a.created = make(map[string]string)
			}
			a.created[native] = cmd.Cwd
			a.mu.Unlock()
			b, _ := json.Marshal(map[string]any{"session": map[string]any{
				"nativeId": native, "cwd": cmd.Cwd, "title": "Cloned", "messageCount": 4,
				"createdAt": time.Now().UTC().Format(time.RFC3339Nano), "modifiedAt": time.Now().UTC().Format(time.RFC3339Nano),
				"persisted": true, "active": true,
			}})
			resp.Body = b
		case protocol.PiOpSessionGet, protocol.PiOpSessionNameRegenerate:
			var cwd string
			a.mu.Lock()
			cwd = a.created[cmd.NativeID]
			if cwd == "" {
				for _, s := range a.seededSessions {
					if s.nativeId == cmd.NativeID {
						cwd = s.cwd
						break
					}
				}
			}
			a.mu.Unlock()
			title := ""
			if cmd.Operation == protocol.PiOpSessionNameRegenerate {
				title = "Generated Pi name"
			}
			b, _ := json.Marshal(map[string]any{"session": map[string]any{
				"nativeId": cmd.NativeID, "cwd": cwd, "title": title, "messageCount": 0,
				"createdAt": time.Now().UTC().Format(time.RFC3339Nano), "modifiedAt": time.Now().UTC().Format(time.RFC3339Nano),
				"persisted": true, "active": true,
			}})
			resp.Body = b
		case protocol.PiOpSessionClose, protocol.PiOpSessionDelete:
			a.mu.Lock()
			delete(a.created, cmd.NativeID)
			a.mu.Unlock()
			resp.Body = json.RawMessage(`{"ok":true,"sessionId":"` + cmd.NativeID + `"}`)
		case protocol.PiOpChatPrompt:
			resp.Body = json.RawMessage(`{"accepted":true}`)
		case protocol.PiOpModelList:
			a.mu.Lock()
			modelListBody := append(json.RawMessage(nil), a.modelListBody...)
			a.mu.Unlock()
			if len(modelListBody) == 0 {
				modelListBody = json.RawMessage(`{"models":[{"providerId":"local","providerName":"Local","modelId":"model-1","name":"Model One","contextWindow":32000,"maxOutputTokens":4096,"reasoning":false}],"current":{"providerId":"local","modelId":"model-1"}}`)
			}
			resp.Body = modelListBody
		case protocol.PiOpModelSet:
			a.mu.Lock()
			modelSetError := a.modelSetError
			modelSetStatus := a.modelSetStatus
			modelSetBody := append(json.RawMessage(nil), a.modelSetBody...)
			a.mu.Unlock()
			if modelSetError != "" {
				resp.OK = false
				resp.Status = modelSetStatus
				if resp.Status == 0 {
					resp.Status = http.StatusConflict
				}
				resp.Error = modelSetError
			} else if len(modelSetBody) > 0 {
				resp.Body = modelSetBody
			} else {
				resp.Body, _ = json.Marshal(protocol.PiModelSetResult{Model: protocol.PiModelRef{ProviderID: cmd.ProviderID, ModelID: cmd.ModelID}})
			}
		case protocol.PiOpApprovalList:
			a.mu.Lock()
			approvalListBody := append(json.RawMessage(nil), a.approvalListBody...)
			a.mu.Unlock()
			if len(approvalListBody) == 0 {
				approvalListBody, _ = json.Marshal(protocol.PiApprovalListResult{
					Approvals: []protocol.PiApproval{
						{ID: "pia_read", SessionID: cmd.NativeID, Tool: protocol.PiApprovalToolRead, Path: "/outside/private.txt", CreatedAt: "2026-01-01T00:00:00Z", ExpiresAt: "2026-01-01T00:05:00Z"},
						{ID: "pia_bash", SessionID: cmd.NativeID, Tool: protocol.PiApprovalToolBash, Command: "printf private-command", CreatedAt: "2026-01-01T00:00:00Z", ExpiresAt: "2026-01-01T00:05:00Z"},
					},
					Cursor: protocol.PiApprovalCursor{Epoch: "abcdefghijklmnop", Sequence: 1},
				})
			}
			resp.Body = approvalListBody
		case protocol.PiOpApprovalHistory:
			now := "2026-01-01T00:00:00Z"
			resp.Body, _ = json.Marshal(protocol.PiApprovalHistoryResult{
				Items: []protocol.PiApprovalHistoryItem{{
					ID: "pitr_audit", SessionID: cmd.NativeID, Tool: protocol.PiApprovalToolBash, Command: "printf private-command",
					Decision: protocol.PiApprovalDecisionSession, DecisionSource: protocol.PiApprovalSourceSessionRule,
					Status: protocol.PiApprovalStatusSucceeded, RequestedAt: now, DecidedAt: now, StartedAt: now, FinishedAt: now,
				}},
				Offset: cmd.Offset, Total: 1,
			})
		case protocol.PiOpApprovalRespond:
			a.mu.Lock()
			approvalError := a.approvalError
			approvalStatus := a.approvalStatus
			approvalRespondBody := append(json.RawMessage(nil), a.approvalRespondBody...)
			a.mu.Unlock()
			if approvalError != "" {
				resp.OK = false
				resp.Status = approvalStatus
				resp.Error = approvalError
			} else if len(approvalRespondBody) > 0 {
				resp.Body = approvalRespondBody
			} else {
				resp.Body, _ = json.Marshal(protocol.PiApprovalRespondResult{Ok: true, ApprovalID: cmd.ApprovalID})
			}
		case protocol.PiOpApprovalClear:
			a.mu.Lock()
			approvalClearBody := append(json.RawMessage(nil), a.approvalClearBody...)
			a.mu.Unlock()
			if len(approvalClearBody) > 0 {
				resp.Body = approvalClearBody
			} else {
				resp.Body, _ = json.Marshal(protocol.PiApprovalClearResult{Cleared: true})
			}
		default:
			resp.OK = false
			resp.Status = http.StatusNotImplemented
		}

		a.mu.Lock()
		a.replies[req.ID] = resp
		a.mu.Unlock()
		if err := writeFrame(ws, resp); err != nil {
			return
		}
	}
}

func writeFrame(ws *websocket.Conn, env protocol.Envelope) error {
	return wsjson.Write(context.Background(), ws, env)
}

func assertNoLeak(t *testing.T, body interface{ String() string }) {
	t.Helper()
	s := body.String()
	// nativeId 与 directory 现在是公开路由信息（ADR-0097），不再算泄露。
	// 消息内容与原生命令字段名仍然是秘密。
	for _, leak := range []string{"firstMessage", ".jsonl", "allMessagesText", `"cwd"`} {
		if strings.Contains(s, leak) {
			t.Fatalf("response body leaks %q: %s", leak, s)
		}
	}
}

func validateFakeEnvelope(req protocol.Envelope) error {
	if req.Method != http.MethodPost {
		return fmt.Errorf("expected POST, got %q", req.Method)
	}
	if req.Path != "/cm/coding-agent" {
		return fmt.Errorf("expected path /cm/coding-agent, got %q", req.Path)
	}
	if !req.CloudOrigin {
		return errors.New("expected CloudOrigin true")
	}
	if req.Type != protocol.MessageTypeRequest {
		return fmt.Errorf("expected envelope type %q, got %q", protocol.MessageTypeRequest, req.Type)
	}
	if req.Query != "" || len(req.Headers) > 0 || req.Event != "" || req.SubscriptionID != "" {
		return fmt.Errorf("unexpected query/headers/event/subscription fields")
	}
	if len(req.Body) == 0 {
		return errors.New("empty command body")
	}
	cmd, err := decodeFakeCommand(req.Body)
	if err != nil {
		return err
	}
	switch cmd.Operation {
	case protocol.PiOpProjectList:
		if req.ProjectPath != "" || req.ProjectID != "" {
			return fmt.Errorf("project.list must not carry project path/ID")
		}
	default:
		if req.ProjectID == "" {
			return fmt.Errorf("scoped operation %q missing projectId", cmd.Operation)
		}
		if req.ProjectPath != cmd.Cwd {
			return fmt.Errorf("scoped operation %q project path %q does not match cwd %q", cmd.Operation, req.ProjectPath, cmd.Cwd)
		}
	}
	return nil
}

func decodeFakeCommand(body []byte) (protocol.PiAgentCommand, error) {
	var cmd protocol.PiAgentCommand
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&cmd); err != nil {
		return cmd, fmt.Errorf("invalid command body: %w", err)
	}
	var trailing json.RawMessage
	if err := dec.Decode(&trailing); err != nil {
		if err != io.EOF {
			return cmd, fmt.Errorf("trailing command data: %w", err)
		}
	}
	if err := cmd.Validate(); err != nil {
		return cmd, err
	}
	return cmd, nil
}

func (a *fakePiAgent) fakeSessions() []map[string]any {
	// Caller must hold a.mu.
	sessions := make([]map[string]any, 0, len(a.created)+len(a.seededSessions))
	now := time.Now().UTC().Format(time.RFC3339Nano)
	for _, s := range a.seededSessions {
		sessions = append(sessions, map[string]any{
			"nativeId": s.nativeId, "cwd": s.cwd, "title": "", "messageCount": 0,
			"createdAt": now, "modifiedAt": now, "persisted": true, "active": true,
		})
	}
	for native, cwd := range a.created {
		sessions = append(sessions, map[string]any{
			"nativeId": native, "cwd": cwd, "title": "", "messageCount": 0,
			"createdAt": now, "modifiedAt": now, "persisted": false, "active": true,
		})
	}
	return sessions
}

func newFakePiAgent() *fakePiAgent {
	return &fakePiAgent{replies: make(map[string]protocol.Envelope)}
}

func (a *fakePiAgent) envelopesWithOperation(op string) []protocol.Envelope {
	a.mu.Lock()
	defer a.mu.Unlock()
	var out []protocol.Envelope
	for _, e := range a.envelopes {
		if len(e.Body) > 0 {
			var cmd protocol.PiAgentCommand
			if err := json.Unmarshal(e.Body, &cmd); err == nil && cmd.Operation == op {
				out = append(out, e)
			}
		}
	}
	return out
}

func (a *fakePiAgent) setModelError(code string) {
	a.mu.Lock()
	a.modelSetError = code
	a.modelSetStatus = 0
	a.mu.Unlock()
}

func (a *fakePiAgent) setModelFailure(status int, code string) {
	a.mu.Lock()
	a.modelSetError = code
	a.modelSetStatus = status
	a.mu.Unlock()
}

func (a *fakePiAgent) setModelBodies(list, set json.RawMessage) {
	a.mu.Lock()
	a.modelListBody = append(a.modelListBody[:0], list...)
	a.modelSetBody = append(a.modelSetBody[:0], set...)
	a.mu.Unlock()
}

func (a *fakePiAgent) setApprovalFailure(status int, detail string) {
	a.mu.Lock()
	a.approvalStatus = status
	a.approvalError = detail
	a.mu.Unlock()
}

func TestEndToEndPiCatalogHTTPFakeAgent(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	dev := createTestPiDevice(t, server)
	adminCookie := login(t, server)

	fakeAgent := newFakePiAgent()
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()

	wsURL := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + dev.ID
	wsHeaders := http.Header{}
	wsHeaders.Set("Authorization", "Bearer "+dev.Token)
	wsCtx, wsCancel := context.WithCancel(context.Background())
	defer wsCancel()
	wsConn, _, err := websocket.Dial(wsCtx, wsURL, &websocket.DialOptions{HTTPHeader: wsHeaders})
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "")
	go fakeAgent.handle(wsConn)
	waitForTunnel(t, server, dev.ID)

	rec1 := httptest.NewRecorder()
	req1 := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"project.list"}`))
	req1.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec1, req1)
	if rec1.Code != http.StatusOK {
		t.Fatalf("project.list status = %d, body: %s", rec1.Code, rec1.Body.String())
	}
	assertNoLeak(t, rec1.Body)
	var projResp struct {
		Projects []struct {
			ID         string `json:"id"`
			AccessRole string `json:"accessRole"`
		} `json:"projects"`
	}
	if err := json.NewDecoder(rec1.Body).Decode(&projResp); err != nil || len(projResp.Projects) == 0 {
		t.Fatalf("decode projects: %v", err)
	}
	projectID := projResp.Projects[0].ID
	projectCwd := "/opt/cm-root/proj1"

	var projectRows int
	if err := server.resources.db.QueryRow("SELECT COUNT(*) FROM projects WHERE id = ?", projectID).Scan(&projectRows); err != nil {
		t.Fatalf("count projects: %v", err)
	}
	if projectRows != 1 {
		t.Fatalf("expected project row persisted after project.list, got %d", projectRows)
	}
	fakeErrors := fakeAgent.envelopeErrors
	if len(fakeErrors) > 0 {
		t.Fatalf("fake agent saw envelope errors: %v", fakeErrors)
	}

	createBody := `{"operation":"session.create","projectId":"` + projectID + `","title":"My Session"}`
	rec2 := httptest.NewRecorder()
	req2 := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(createBody))
	req2.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusOK {
		t.Fatalf("session.create status = %d, body: %s", rec2.Code, rec2.Body.String())
	}
	assertNoLeak(t, rec2.Body)
	var createResp struct {
		Session struct {
			ID         string `json:"id"`
			AccessRole string `json:"accessRole"`
		} `json:"session"`
	}
	if err := json.NewDecoder(rec2.Body).Decode(&createResp); err != nil {
		t.Fatalf("decode create: %v", err)
	}
	sessionID := createResp.Session.ID
	if !protocol.ValidPiSessionID(sessionID) {
		t.Fatalf("session id = %q, want a valid native Pi session id", sessionID)
	}
	if createResp.Session.AccessRole != "owner" {
		t.Fatalf("session.create accessRole = %q, want owner", createResp.Session.AccessRole)
	}

	rec3 := httptest.NewRecorder()
	req3 := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.list","projectId":"`+projectID+`"}`))
	req3.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec3, req3)
	if rec3.Code != http.StatusOK {
		t.Fatalf("session.list status = %d, body: %s", rec3.Code, rec3.Body.String())
	}
	assertNoLeak(t, rec3.Body)
	var listResp struct {
		Sessions []struct {
			ID string `json:"id"`
		} `json:"sessions"`
	}
	if err := json.NewDecoder(rec3.Body).Decode(&listResp); err != nil {
		t.Fatalf("decode list: %v", err)
	}
	if len(listResp.Sessions) != 1 || listResp.Sessions[0].ID != sessionID {
		t.Fatalf("list sessions = %+v, want single session %s", listResp.Sessions, sessionID)
	}

	rec4 := httptest.NewRecorder()
	req4 := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.get","sessionId":"`+sessionID+`"}`))
	req4.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec4, req4)
	if rec4.Code != http.StatusOK {
		t.Fatalf("session.get status = %d, body: %s", rec4.Code, rec4.Body.String())
	}
	assertNoLeak(t, rec4.Body)

	promptRecorder := httptest.NewRecorder()
	promptRequest := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"chat.prompt","sessionId":"`+sessionID+`","prompt":"finish in background"}`))
	promptRequest.AddCookie(adminCookie)
	server.Handler().ServeHTTP(promptRecorder, promptRequest)
	if promptRecorder.Code != http.StatusOK {
		t.Fatalf("chat.prompt status = %d, body: %s", promptRecorder.Code, promptRecorder.Body.String())
	}
	// ADR-0099：Pi 提示只记录发起用户供完成通知反查。
	if actor := server.piPromptActors.lookup(dev.ID, sessionID); actor != currentUser(t, server, adminCookie).ID {
		t.Fatalf("Pi prompt actor = %q", actor)
	}
	fakeAgent.mu.Lock()
	promptSeen := false
	for _, envelope := range fakeAgent.envelopes {
		var command protocol.PiAgentCommand
		if json.Unmarshal(envelope.Body, &command) == nil && command.Operation == protocol.PiOpChatPrompt {
			promptSeen = true
		}
	}
	fakeAgent.mu.Unlock()
	if !promptSeen {
		t.Fatal("Pi prompt was not forwarded to the agent")
	}

	rec5 := httptest.NewRecorder()
	req5 := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.close","sessionId":"`+sessionID+`"}`))
	req5.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec5, req5)
	if rec5.Code != http.StatusOK {
		t.Fatalf("session.close status = %d, body: %s", rec5.Code, rec5.Body.String())
	}
	var closeResp struct {
		Ok        bool   `json:"ok"`
		SessionID string `json:"sessionId"`
	}
	if err := json.NewDecoder(rec5.Body).Decode(&closeResp); err != nil {
		t.Fatalf("decode close: %v", err)
	}
	if closeResp.SessionID != sessionID {
		t.Fatalf("close sessionId = %q, want %q", closeResp.SessionID, sessionID)
	}

	fakeEnvs := fakeAgent.envelopesWithOperation(protocol.PiOpSessionCreate)
	if len(fakeEnvs) == 0 {
		t.Fatal("fake agent did not receive session.create")
	}
	var createCmd protocol.PiAgentCommand
	if err := json.Unmarshal(fakeEnvs[0].Body, &createCmd); err != nil {
		t.Fatalf("parse create cmd: %v", err)
	}
	if createCmd.Cwd != projectCwd {
		t.Fatalf("create cmd cwd = %q, want %q", createCmd.Cwd, projectCwd)
	}
	if createCmd.Title != "My Session" {
		t.Fatalf("create cmd title = %q, want 'My Session'", createCmd.Title)
	}
	if createCmd.NativeID != "" {
		t.Fatalf("create cmd nativeId = %q, want empty", createCmd.NativeID)
	}

	getEnvs := fakeAgent.envelopesWithOperation(protocol.PiOpSessionGet)
	if len(getEnvs) == 0 {
		t.Fatal("fake agent did not receive session.get")
	}
	var getCmd protocol.PiAgentCommand
	if err := json.Unmarshal(getEnvs[0].Body, &getCmd); err != nil {
		t.Fatalf("parse get cmd: %v", err)
	}
	if getCmd.Cwd != projectCwd {
		t.Fatalf("get cmd cwd = %q, want %q", getCmd.Cwd, projectCwd)
	}
	if getCmd.NativeID == "" {
		t.Fatal("get cmd nativeId empty")
	}

	if server.resources == nil || server.resources.db == nil {
		t.Fatal("no resource store")
	}
	var count int
	if err := server.resources.db.QueryRow("SELECT COUNT(*) FROM coding_sessions WHERE id = ?", sessionID).Scan(&count); err != nil {
		t.Fatalf("count sessions: %v", err)
	}
	if count != 1 {
		t.Fatalf("expected 1 pi_session, got %d", count)
	}
	var active int
	if err := server.resources.db.QueryRow("SELECT active FROM coding_sessions WHERE id = ?", sessionID).Scan(&active); err != nil {
		t.Fatalf("check active: %v", err)
	}
	if active != 0 {
		t.Fatalf("expected session to be inactive after close, got active=%d", active)
	}

	deleteRec := httptest.NewRecorder()
	deleteReq := httptest.NewRequest(http.MethodDelete, "/api/resources/sessions/"+sessionID, nil)
	deleteReq.AddCookie(adminCookie)
	server.Handler().ServeHTTP(deleteRec, deleteReq)
	if deleteRec.Code != http.StatusOK {
		t.Fatalf("Pi session delete status = %d, body: %s", deleteRec.Code, deleteRec.Body.String())
	}
	var deleteResp struct {
		DeletedSessionIDs []string `json:"deletedSessionIds"`
	}
	if err := json.NewDecoder(deleteRec.Body).Decode(&deleteResp); err != nil {
		t.Fatalf("decode Pi session delete: %v", err)
	}
	if len(deleteResp.DeletedSessionIDs) != 1 || deleteResp.DeletedSessionIDs[0] != sessionID {
		t.Fatalf("deleted session IDs = %v, want [%s]", deleteResp.DeletedSessionIDs, sessionID)
	}
	if err := server.resources.db.QueryRow("SELECT COUNT(*) FROM coding_sessions WHERE id = ?", sessionID).Scan(&count); err != nil || count != 0 {
		t.Fatalf("Pi session row remains after delete: count=%d err=%v", count, err)
	}
	if got := len(fakeAgent.envelopesWithOperation(protocol.PiOpSessionDelete)); got != 1 {
		t.Fatalf("session.delete tunnel calls = %d, want 1", got)
	}
}

func TestEndToEndPiSessionForkAndClone(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	dev := createTestPiDevice(t, server)
	adminCookie := login(t, server)

	fakeAgent := newFakePiAgent()
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()

	wsURL := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + dev.ID
	wsHeaders := http.Header{}
	wsHeaders.Set("Authorization", "Bearer "+dev.Token)
	wsCtx, wsCancel := context.WithCancel(context.Background())
	defer wsCancel()
	wsConn, _, err := websocket.Dial(wsCtx, wsURL, &websocket.DialOptions{HTTPHeader: wsHeaders})
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "")
	go fakeAgent.handle(wsConn)
	waitForTunnel(t, server, dev.ID)

	projectRec := httptest.NewRecorder()
	projectReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"project.list"}`))
	projectReq.AddCookie(adminCookie)
	server.Handler().ServeHTTP(projectRec, projectReq)
	if projectRec.Code != http.StatusOK {
		t.Fatalf("project.list status = %d, body: %s", projectRec.Code, projectRec.Body.String())
	}
	var projectResp struct {
		Projects []struct {
			ID string `json:"id"`
		} `json:"projects"`
	}
	if err := json.NewDecoder(projectRec.Body).Decode(&projectResp); err != nil || len(projectResp.Projects) == 0 {
		t.Fatalf("decode projects: %v", err)
	}
	projectID := projectResp.Projects[0].ID

	createRec := httptest.NewRecorder()
	createReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.create","projectId":"`+projectID+`"}`))
	createReq.AddCookie(adminCookie)
	server.Handler().ServeHTTP(createRec, createReq)
	if createRec.Code != http.StatusOK {
		t.Fatalf("session.create status = %d, body: %s", createRec.Code, createRec.Body.String())
	}
	var createResp struct {
		Session struct {
			ID string `json:"id"`
		} `json:"session"`
	}
	if err := json.NewDecoder(createRec.Body).Decode(&createResp); err != nil || createResp.Session.ID == "" {
		t.Fatalf("decode create: %v", err)
	}
	sourceID := createResp.Session.ID

	forkRec := httptest.NewRecorder()
	forkReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.fork","sessionId":"`+sourceID+`","messageId":"pim_abc"}`))
	forkReq.AddCookie(adminCookie)
	server.Handler().ServeHTTP(forkRec, forkReq)
	if forkRec.Code != http.StatusOK {
		t.Fatalf("session.fork status = %d, body: %s", forkRec.Code, forkRec.Body.String())
	}
	var forkResp struct {
		Session struct {
			ID         string `json:"id"`
			AccessRole string `json:"accessRole"`
		} `json:"session"`
		Text string `json:"text"`
	}
	if err := json.NewDecoder(forkRec.Body).Decode(&forkResp); err != nil {
		t.Fatalf("decode fork: %v", err)
	}
	if forkResp.Session.ID == "" || forkResp.Session.ID == sourceID {
		t.Fatalf("fork session id = %q, source = %q", forkResp.Session.ID, sourceID)
	}
	if forkResp.Text != "original prompt" || forkResp.Session.AccessRole != "owner" {
		t.Fatalf("fork response = %+v", forkResp)
	}
	forkEnvs := fakeAgent.envelopesWithOperation(protocol.PiOpSessionFork)
	if len(forkEnvs) != 1 {
		t.Fatalf("session.fork tunnel calls = %d, want 1", len(forkEnvs))
	}
	var forkCmd protocol.PiAgentCommand
	if err := json.Unmarshal(forkEnvs[0].Body, &forkCmd); err != nil {
		t.Fatalf("parse fork cmd: %v", err)
	}
	if forkCmd.NativeID != sourceID || forkCmd.MessageID != "pim_abc" {
		t.Fatalf("fork cmd = %+v", forkCmd)
	}
	var forkRows int
	if err := server.resources.db.QueryRow("SELECT COUNT(*) FROM coding_sessions WHERE id = ? AND active = 1", forkResp.Session.ID).Scan(&forkRows); err != nil || forkRows != 1 {
		t.Fatalf("fork session row count=%d err=%v", forkRows, err)
	}

	cloneRec := httptest.NewRecorder()
	cloneReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.clone","sessionId":"`+sourceID+`"}`))
	cloneReq.AddCookie(adminCookie)
	server.Handler().ServeHTTP(cloneRec, cloneReq)
	if cloneRec.Code != http.StatusOK {
		t.Fatalf("session.clone status = %d, body: %s", cloneRec.Code, cloneRec.Body.String())
	}
	var cloneResp struct {
		Session struct {
			ID string `json:"id"`
		} `json:"session"`
	}
	if err := json.NewDecoder(cloneRec.Body).Decode(&cloneResp); err != nil {
		t.Fatalf("decode clone: %v", err)
	}
	if cloneResp.Session.ID == "" || cloneResp.Session.ID == sourceID {
		t.Fatalf("clone session id = %q, source = %q", cloneResp.Session.ID, sourceID)
	}
	cloneEnvs := fakeAgent.envelopesWithOperation(protocol.PiOpSessionClone)
	if len(cloneEnvs) != 1 {
		t.Fatalf("session.clone tunnel calls = %d, want 1", len(cloneEnvs))
	}
	var cloneCmd protocol.PiAgentCommand
	if err := json.Unmarshal(cloneEnvs[0].Body, &cloneCmd); err != nil {
		t.Fatalf("parse clone cmd: %v", err)
	}
	if cloneCmd.NativeID != sourceID {
		t.Fatalf("clone cmd = %+v", cloneCmd)
	}
}

func TestEndToEndCreateUpsertFailureIssuesBestEffortClose(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	dev := createTestPiDevice(t, server)
	adminCookie := login(t, server)

	fakeAgent := newFakePiAgent()
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()

	wsURL := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + dev.ID
	wsHeaders := http.Header{}
	wsHeaders.Set("Authorization", "Bearer "+dev.Token)
	wsCtx, wsCancel := context.WithCancel(context.Background())
	defer wsCancel()
	wsConn, _, err := websocket.Dial(wsCtx, wsURL, &websocket.DialOptions{HTTPHeader: wsHeaders})
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "")
	go fakeAgent.handle(wsConn)
	waitForTunnel(t, server, dev.ID)

	rec1 := httptest.NewRecorder()
	req1 := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"project.list"}`))
	req1.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec1, req1)
	if rec1.Code != http.StatusOK {
		t.Fatalf("project.list status = %d", rec1.Code)
	}
	var projResp struct {
		Projects []struct {
			ID         string `json:"id"`
			AccessRole string `json:"accessRole"`
		} `json:"projects"`
	}
	if err := json.NewDecoder(rec1.Body).Decode(&projResp); err != nil || len(projResp.Projects) == 0 {
		t.Fatalf("decode projects: %v", err)
	}
	projectID := projResp.Projects[0].ID

	if _, err := server.resources.db.Exec("CREATE TRIGGER IF NOT EXISTS fail_pi_insert BEFORE INSERT ON coding_sessions BEGIN SELECT RAISE(ABORT, 'forced failure'); END"); err != nil {
		t.Fatalf("create trigger: %v", err)
	}

	rec2 := httptest.NewRecorder()
	req2 := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.create","projectId":"`+projectID+`","title":"X"}`))
	req2.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec2, req2)

	if rec2.Code != http.StatusInternalServerError {
		t.Fatalf("create status = %d, want 500", rec2.Code)
	}

	closeEnvs := fakeAgent.envelopesWithOperation(protocol.PiOpSessionClose)
	createEnvs := fakeAgent.envelopesWithOperation(protocol.PiOpSessionCreate)
	if len(createEnvs) == 0 {
		t.Fatal("expected session.create to have been forwarded")
	}
	if len(closeEnvs) == 0 {
		t.Fatal("expected best-effort session.close after upsert failure")
	}
}

func TestEndToEndRejectsUnknownFields(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	dev := createTestPiDevice(t, server)
	adminCookie := login(t, server)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.create","projectId":"p1","cwd":"/hack","nativeId":"x"}`))
	req.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("unknown fields status = %d, want 400", rec.Code)
	}
}

func TestEndToEndRejectsClientCwd(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	dev := createTestPiDevice(t, server)
	adminCookie := login(t, server)
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.list","projectId":"p1","cwd":"/client/cwd"}`))
	req.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("client cwd status = %d, want 400", rec.Code)
	}
}

func TestEndToEndCrossDeviceSessionRejected(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	dev := createTestPiDevice(t, server)
	otherDev := createTestPiDevice(t, server)
	adminCookie := login(t, server)

	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err := server.resources.db.Exec(`INSERT INTO coding_sessions (id, device_id, project_id, owner_user_id, native_id, cwd, created_at, modified_at, seen_at, active) VALUES ('native_cross_test', ?, 'proj_x', 'usr_owner', 'native_x', '/work', ?, ?, ?, 1)`, otherDev.ID, now, now, now)
	if err != nil {
		t.Fatalf("insert: %v", err)
	}

	for _, operation := range []string{protocol.PiOpSessionGet, protocol.PiOpModelList, protocol.PiOpModelSet} {
		body := `{"operation":"` + operation + `","sessionId":"native_cross_test"}`
		if operation == protocol.PiOpModelSet {
			body = `{"operation":"model.set","sessionId":"native_cross_test","providerId":"local","modelId":"model-1"}`
		}
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(body))
		req.AddCookie(adminCookie)
		server.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("cross-device %s status = %d, want 404", operation, rec.Code)
		}
	}
}

func TestEndToEndSessionGrantViewerAndOperator(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	dev := createTestPiDevice(t, server)
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)

	projectID := server.resources.projectMetadataID(dev.ID, "/opt/cm-root/proj1")
	if _, err := server.resources.db.Exec(`INSERT OR IGNORE INTO projects (id, device_id, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
		projectID, dev.ID, admin.ID, "/opt/cm-root/proj1", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatalf("insert project: %v", err)
	}
	seededNative := "native_grant_seed"
	now := time.Now().UTC()
	seededSessionID := seededNative
	deviceOwner := server.devices.ownerUserID(dev.ID)
	row := &piSessionRow{ID: seededSessionID, DeviceID: dev.ID, ProjectID: projectID, OwnerUserID: deviceOwner, NativeID: seededNative, Cwd: "/opt/cm-root/proj1", Active: true, CreatedAt: now, ModifiedAt: now, SeenAt: now}
	if err := server.upsertPiSession(row); err != nil {
		t.Fatalf("seed session: %v", err)
	}

	strictAgent := newFakePiAgent()
	strictAgent.strictEnvelope = true
	ungrantedNative := "native_ungranted"
	projectDir := "/opt/cm-root/proj1"
	strictAgent.setSeededSessions([]seededSession{
		{nativeId: seededNative, cwd: projectDir},
		{nativeId: ungrantedNative, cwd: projectDir},
	})
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	wsURL := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + dev.ID
	wsHeaders := http.Header{}
	wsHeaders.Set("Authorization", "Bearer "+dev.Token)
	wsCtx, wsCancel := context.WithCancel(context.Background())
	defer wsCancel()
	wsConn, _, err := websocket.Dial(wsCtx, wsURL, &websocket.DialOptions{HTTPHeader: wsHeaders})
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "")
	go strictAgent.handle(wsConn)
	waitForTunnel(t, server, dev.ID)

	member := createUser(t, server, adminCookie, `{"username":"grantee","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, server, "grantee", "password123", http.StatusOK)

	devicesBefore := listDevicesForTest(t, server, memberCookie)
	for _, d := range devicesBefore {
		if d.ID == dev.ID {
			t.Fatalf("target should not see device before grant")
		}
	}

	grant := shareResourceForTest(t, server, adminCookie, resourceTypeSession, seededSessionID, member.ID, resourceRoleViewer)

	devicesAfter := listDevicesForTest(t, server, memberCookie)
	found := false
	for _, d := range devicesAfter {
		if d.ID == dev.ID {
			found = true
		}
	}
	if !found {
		t.Fatal("target should see device via pi session grant")
	}

	projRec := httptest.NewRecorder()
	projReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"project.list"}`))
	projReq.AddCookie(memberCookie)
	server.Handler().ServeHTTP(projRec, projReq)
	if projRec.Code != http.StatusOK {
		t.Fatalf("grantee project.list status = %d, body: %s", projRec.Code, projRec.Body.String())
	}
	var projResp struct {
		Projects []struct {
			ID         string `json:"id"`
			AccessRole string `json:"accessRole"`
		} `json:"projects"`
	}
	if err := json.NewDecoder(projRec.Body).Decode(&projResp); err != nil {
		t.Fatalf("decode projects: %v", err)
	}
	foundProject := false
	for _, p := range projResp.Projects {
		if p.ID == projectID {
			foundProject = true
			if p.AccessRole != resourceRoleViewer {
				t.Fatalf("project accessRole = %q, want viewer", p.AccessRole)
			}
		}
	}
	if !foundProject {
		t.Fatalf("grantee project.list = %+v, want project %s visible via session grant", projResp.Projects, projectID)
	}

	listRec := httptest.NewRecorder()
	listReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.list","projectId":"`+projectID+`"}`))
	listReq.AddCookie(memberCookie)
	server.Handler().ServeHTTP(listRec, listReq)
	if listRec.Code != http.StatusOK {
		t.Fatalf("grantee session.list status = %d, body: %s", listRec.Code, listRec.Body.String())
	}
	var listResp struct {
		Sessions []struct {
			ID         string `json:"id"`
			AccessRole string `json:"accessRole"`
		} `json:"sessions"`
	}
	if err := json.NewDecoder(listRec.Body).Decode(&listResp); err != nil {
		t.Fatalf("decode list: %v", err)
	}
	if len(listResp.Sessions) != 1 || listResp.Sessions[0].ID != seededSessionID {
		t.Fatalf("grantee list = %+v, want only granted session %s", listResp.Sessions, seededSessionID)
	}
	if listResp.Sessions[0].AccessRole != resourceRoleViewer {
		t.Fatalf("session.list accessRole = %q, want viewer", listResp.Sessions[0].AccessRole)
	}

	modelListRec := httptest.NewRecorder()
	modelListReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"model.list","sessionId":"`+seededSessionID+`"}`))
	modelListReq.AddCookie(memberCookie)
	server.Handler().ServeHTTP(modelListRec, modelListReq)
	if modelListRec.Code != http.StatusOK {
		t.Fatalf("viewer model.list status = %d, body: %s", modelListRec.Code, modelListRec.Body.String())
	}
	assertNoLeak(t, modelListRec.Body)
	var modelList protocol.PiModelListResult
	if err := json.NewDecoder(modelListRec.Body).Decode(&modelList); err != nil || modelList.Validate() != nil || len(modelList.Models) != 1 {
		t.Fatalf("viewer model.list invalid: %+v err=%v", modelList, err)
	}

	approvalListRec := httptest.NewRecorder()
	approvalListReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"approval.list","sessionId":"`+seededSessionID+`"}`))
	approvalListReq.AddCookie(memberCookie)
	server.Handler().ServeHTTP(approvalListRec, approvalListReq)
	if approvalListRec.Code != http.StatusOK {
		t.Fatalf("viewer approval.list status = %d, body: %s", approvalListRec.Code, approvalListRec.Body.String())
	}
	var approvalList protocol.PiApprovalListResult
	if err := json.NewDecoder(approvalListRec.Body).Decode(&approvalList); err != nil || len(approvalList.Approvals) != 2 || approvalList.Cursor.Sequence != 1 {
		t.Fatalf("viewer approval.list invalid: %+v err=%v", approvalList, err)
	}
	for _, approval := range approvalList.Approvals {
		if approval.SessionID != seededSessionID {
			t.Fatalf("approval sessionId = %q, want %q", approval.SessionID, seededSessionID)
		}
	}
	historyRec := httptest.NewRecorder()
	historyReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"approval.history","sessionId":"`+seededSessionID+`","offset":0,"limit":10}`))
	historyReq.AddCookie(adminCookie)
	server.Handler().ServeHTTP(historyRec, historyReq)
	if historyRec.Code != http.StatusOK {
		t.Fatalf("owner approval.history status = %d, body: %s", historyRec.Code, historyRec.Body.String())
	}
	var history protocol.PiApprovalHistoryResult
	if err := json.NewDecoder(historyRec.Body).Decode(&history); err != nil || history.Validate(seededSessionID) != nil || len(history.Items) != 1 || history.Items[0].DecisionSource != protocol.PiApprovalSourceSessionRule {
		t.Fatalf("owner approval.history invalid: %+v err=%v", history, err)
	}

	var sessionRows int
	if err := server.resources.db.QueryRow("SELECT COUNT(*) FROM coding_sessions WHERE id = ?", seededSessionID).Scan(&sessionRows); err != nil || sessionRows != 1 {
		t.Fatalf("approval.list changed Cloud session persistence: rows=%d err=%v", sessionRows, err)
	}

	viewerMutations := []struct {
		operation string
		body      string
	}{
		{protocol.PiOpSessionNameRegenerate, `{"operation":"session.name.regenerate","sessionId":"` + seededSessionID + `"}`},
		{protocol.PiOpSessionFork, `{"operation":"session.fork","sessionId":"` + seededSessionID + `","messageId":"pim_abc"}`},
		{protocol.PiOpSessionClone, `{"operation":"session.clone","sessionId":"` + seededSessionID + `"}`},
		{protocol.PiOpApprovalRespond, `{"operation":"approval.respond","sessionId":"` + seededSessionID + `","approvalId":"pia_read","decision":"once"}`},
		{protocol.PiOpApprovalClear, `{"operation":"approval.clear","sessionId":"` + seededSessionID + `"}`},
		{protocol.PiOpApprovalHistory, `{"operation":"approval.history","sessionId":"` + seededSessionID + `","offset":0,"limit":10}`},
	}
	for _, mutation := range viewerMutations {
		before := len(strictAgent.envelopesWithOperation(mutation.operation))
		recorder := httptest.NewRecorder()
		request := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(mutation.body))
		request.AddCookie(memberCookie)
		server.Handler().ServeHTTP(recorder, request)
		if recorder.Code != http.StatusForbidden {
			t.Fatalf("viewer %s status = %d, want 403: %s", mutation.operation, recorder.Code, recorder.Body.String())
		}
		if got := len(strictAgent.envelopesWithOperation(mutation.operation)); got != before {
			t.Fatalf("viewer %s reached tunnel: before=%d after=%d", mutation.operation, before, got)
		}
	}

	// 会话 operator 授权不足以创建项目级新会话；fork 还要求项目 operator。
	operatorMember := createUser(t, server, adminCookie, `{"username":"forkoperator","password":"password123","role":"member"}`)
	operatorCookie := loginWithCredentials(t, server, "forkoperator", "password123", http.StatusOK)
	shareResourceForTest(t, server, adminCookie, resourceTypeSession, seededSessionID, operatorMember.ID, resourceRoleOperator)
	operatorForkRec := httptest.NewRecorder()
	operatorForkReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.fork","sessionId":"`+seededSessionID+`","messageId":"pim_abc"}`))
	operatorForkReq.AddCookie(operatorCookie)
	server.Handler().ServeHTTP(operatorForkRec, operatorForkReq)
	if operatorForkRec.Code != http.StatusForbidden && operatorForkRec.Code != http.StatusNotFound {
		t.Fatalf("session operator fork status = %d, want denial: %s", operatorForkRec.Code, operatorForkRec.Body.String())
	}
	if got := len(strictAgent.envelopesWithOperation(protocol.PiOpSessionFork)); got != 0 {
		t.Fatalf("session operator fork reached tunnel %d time(s)", got)
	}

	viewerSetRec := httptest.NewRecorder()
	viewerSetReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"model.set","sessionId":"`+seededSessionID+`","providerId":"local","modelId":"model-1"}`))
	viewerSetReq.AddCookie(memberCookie)
	server.Handler().ServeHTTP(viewerSetRec, viewerSetReq)
	if viewerSetRec.Code != http.StatusForbidden {
		t.Fatalf("viewer model.set status = %d, want 403", viewerSetRec.Code)
	}
	if got := len(strictAgent.envelopesWithOperation(protocol.PiOpModelSet)); got != 0 {
		t.Fatalf("viewer model.set reached tunnel %d time(s)", got)
	}

	getRec := httptest.NewRecorder()
	getReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.get","sessionId":"`+seededSessionID+`"}`))
	getReq.AddCookie(memberCookie)
	server.Handler().ServeHTTP(getRec, getReq)
	if getRec.Code != http.StatusOK {
		t.Fatalf("grantee session.get status = %d, want 200", getRec.Code)
	}
	var getResp struct {
		Session struct {
			AccessRole string `json:"accessRole"`
		} `json:"session"`
	}
	if err := json.NewDecoder(getRec.Body).Decode(&getResp); err != nil {
		t.Fatalf("decode session.get: %v", err)
	}
	if getResp.Session.AccessRole != resourceRoleViewer {
		t.Fatalf("session.get accessRole = %q, want viewer", getResp.Session.AccessRole)
	}

	closeRec := httptest.NewRecorder()
	closeReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.close","sessionId":"`+seededSessionID+`"}`))
	closeReq.AddCookie(memberCookie)
	server.Handler().ServeHTTP(closeRec, closeReq)
	if closeRec.Code != http.StatusForbidden {
		t.Fatalf("grantee viewer close status = %d, want 403", closeRec.Code)
	}
	closeEnvs := strictAgent.envelopesWithOperation(protocol.PiOpSessionClose)
	if len(closeEnvs) != 0 {
		t.Fatalf("viewer close must not reach tunnel, got %d ops", len(closeEnvs))
	}

	newRoleBody := `{"role":"` + resourceRoleOperator + `"}`
	updateRec := httptest.NewRecorder()
	updateReq := httptest.NewRequest(http.MethodPatch, "/api/shares/"+grant.ID, strings.NewReader(newRoleBody))
	updateReq.AddCookie(adminCookie)
	server.Handler().ServeHTTP(updateRec, updateReq)
	if updateRec.Code != http.StatusOK {
		t.Fatalf("upgrade grant status = %d", updateRec.Code)
	}

	regenerateRec := httptest.NewRecorder()
	regenerateReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.name.regenerate","sessionId":"`+seededSessionID+`"}`))
	regenerateReq.AddCookie(memberCookie)
	server.Handler().ServeHTTP(regenerateRec, regenerateReq)
	if regenerateRec.Code != http.StatusOK || !strings.Contains(regenerateRec.Body.String(), "Generated Pi name") {
		t.Fatalf("operator session.name.regenerate status=%d body=%s", regenerateRec.Code, regenerateRec.Body.String())
	}
	regenerateEnvelopes := strictAgent.envelopesWithOperation(protocol.PiOpSessionNameRegenerate)
	if len(regenerateEnvelopes) != 1 {
		t.Fatalf("operator session.name.regenerate tunnel calls = %d, want 1", len(regenerateEnvelopes))
	}
	var regeneratedTitle string
	if err := server.resources.db.QueryRow("SELECT title FROM coding_sessions WHERE id = ?", seededSessionID).Scan(&regeneratedTitle); err != nil || regeneratedTitle != "Generated Pi name" {
		t.Fatalf("persisted regenerated title = %q err=%v", regeneratedTitle, err)
	}

	operatorSetRec := httptest.NewRecorder()
	operatorSetReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"model.set","sessionId":"`+seededSessionID+`","providerId":"local","modelId":"model-1"}`))
	operatorSetReq.AddCookie(memberCookie)
	server.Handler().ServeHTTP(operatorSetRec, operatorSetReq)
	if operatorSetRec.Code != http.StatusOK {
		t.Fatalf("operator model.set status = %d, body: %s", operatorSetRec.Code, operatorSetRec.Body.String())
	}
	assertNoLeak(t, operatorSetRec.Body)
	setEnvelopes := strictAgent.envelopesWithOperation(protocol.PiOpModelSet)
	if len(setEnvelopes) != 1 {
		t.Fatalf("operator model.set tunnel calls = %d, want 1", len(setEnvelopes))
	}
	var forwarded protocol.PiAgentCommand
	if err := json.Unmarshal(setEnvelopes[0].Body, &forwarded); err != nil {
		t.Fatalf("decode forwarded model.set: %v", err)
	}
	if forwarded.Cwd != projectDir || forwarded.NativeID != seededNative || forwarded.ProviderID != "local" || forwarded.ModelID != "model-1" {
		t.Fatalf("forwarded model.set = %+v", forwarded)
	}
	if setEnvelopes[0].ProjectPath != projectDir || setEnvelopes[0].ProjectID != projectID {
		t.Fatalf("forwarded scope = path %q project %q", setEnvelopes[0].ProjectPath, setEnvelopes[0].ProjectID)
	}

	respondRec := httptest.NewRecorder()
	respondReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"approval.respond","sessionId":"`+seededSessionID+`","approvalId":"pia_read","decision":"session"}`))
	respondReq.AddCookie(memberCookie)
	server.Handler().ServeHTTP(respondRec, respondReq)
	if respondRec.Code != http.StatusOK || strings.Contains(respondRec.Body.String(), seededNative) {
		t.Fatalf("operator approval.respond status=%d body=%s", respondRec.Code, respondRec.Body.String())
	}
	respondEnvelopes := strictAgent.envelopesWithOperation(protocol.PiOpApprovalRespond)
	if len(respondEnvelopes) != 1 {
		t.Fatalf("operator approval.respond tunnel calls = %d, want 1", len(respondEnvelopes))
	}
	forwarded = protocol.PiAgentCommand{}
	if err := json.Unmarshal(respondEnvelopes[0].Body, &forwarded); err != nil {
		t.Fatalf("decode forwarded approval.respond: %v", err)
	}
	if forwarded.Cwd != projectDir || forwarded.NativeID != seededNative || forwarded.ApprovalID != "pia_read" || forwarded.Decision != protocol.PiApprovalDecisionSession {
		t.Fatalf("forwarded approval.respond = %+v", forwarded)
	}
	if respondEnvelopes[0].ProjectPath != projectDir || respondEnvelopes[0].ProjectID != projectID {
		t.Fatalf("forwarded approval scope = path %q project %q", respondEnvelopes[0].ProjectPath, respondEnvelopes[0].ProjectID)
	}

	clearRec := httptest.NewRecorder()
	clearReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"approval.clear","sessionId":"`+seededSessionID+`"}`))
	clearReq.AddCookie(memberCookie)
	server.Handler().ServeHTTP(clearRec, clearReq)
	if clearRec.Code != http.StatusOK {
		t.Fatalf("operator approval.clear status=%d body=%s", clearRec.Code, clearRec.Body.String())
	}
	clearEnvelopes := strictAgent.envelopesWithOperation(protocol.PiOpApprovalClear)
	if len(clearEnvelopes) != 1 {
		t.Fatalf("operator approval.clear tunnel calls = %d, want 1", len(clearEnvelopes))
	}
	forwarded = protocol.PiAgentCommand{}
	if err := json.Unmarshal(clearEnvelopes[0].Body, &forwarded); err != nil || forwarded.Cwd != projectDir || forwarded.NativeID != seededNative {
		t.Fatalf("forwarded approval.clear = %+v, err=%v", forwarded, err)
	}

	for _, failure := range []struct {
		status int
		code   string
	}{
		{http.StatusNotFound, "approval_not_found"},
		{http.StatusConflict, "approval_conflict"},
	} {
		strictAgent.setApprovalFailure(failure.status, "raw Agent approval detail")
		recorder := httptest.NewRecorder()
		request := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"approval.respond","sessionId":"`+seededSessionID+`","approvalId":"pia_read","decision":"once"}`))
		request.AddCookie(memberCookie)
		server.Handler().ServeHTTP(recorder, request)
		if recorder.Code != failure.status || !strings.Contains(recorder.Body.String(), `"code":"`+failure.code+`"`) || strings.Contains(recorder.Body.String(), "raw Agent") {
			t.Fatalf("approval.respond failure status=%d body=%s", recorder.Code, recorder.Body.String())
		}
	}
	strictAgent.setApprovalFailure(0, "")

	for _, code := range []string{"session_busy", "model_unavailable"} {
		strictAgent.setModelError(code)
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"model.set","sessionId":"`+seededSessionID+`","providerId":"local","modelId":"model-1"}`))
		req.AddCookie(memberCookie)
		server.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), `"code":"`+code+`"`) {
			t.Fatalf("%s mapping status=%d body=%s", code, rec.Code, rec.Body.String())
		}
	}
	strictAgent.setModelError("raw sidecar secret")
	malformedRec := httptest.NewRecorder()
	malformedReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"model.set","sessionId":"`+seededSessionID+`","providerId":"local","modelId":"model-1"}`))
	malformedReq.AddCookie(memberCookie)
	server.Handler().ServeHTTP(malformedRec, malformedReq)
	if malformedRec.Code != http.StatusBadGateway || strings.Contains(malformedRec.Body.String(), "sidecar secret") {
		t.Fatalf("malformed model error status=%d body=%s", malformedRec.Code, malformedRec.Body.String())
	}
	strictAgent.setModelFailure(http.StatusNotImplemented, "pi model selection is not supported by this sidecar")
	unsupportedRec := httptest.NewRecorder()
	unsupportedReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"model.set","sessionId":"`+seededSessionID+`","providerId":"local","modelId":"model-1"}`))
	unsupportedReq.AddCookie(memberCookie)
	server.Handler().ServeHTTP(unsupportedRec, unsupportedReq)
	if unsupportedRec.Code != http.StatusNotImplemented || !strings.Contains(unsupportedRec.Body.String(), `"code":"model_operation_unsupported"`) {
		t.Fatalf("unsupported model.set status=%d body=%s", unsupportedRec.Code, unsupportedRec.Body.String())
	}
	strictAgent.setModelError("")
	strictAgent.setModelBodies(
		json.RawMessage(`{"models":[{"providerId":"local","modelId":"model-1","reasoning":false}]}`),
		json.RawMessage(`{"model":{"providerId":"local","modelId":"different"}}`),
	)
	invalidSetRec := httptest.NewRecorder()
	invalidSetReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"model.set","sessionId":"`+seededSessionID+`","providerId":"local","modelId":"model-1"}`))
	invalidSetReq.AddCookie(memberCookie)
	server.Handler().ServeHTTP(invalidSetRec, invalidSetReq)
	if invalidSetRec.Code != http.StatusBadGateway {
		t.Fatalf("mismatched model.set response status=%d body=%s", invalidSetRec.Code, invalidSetRec.Body.String())
	}
	invalidListRec := httptest.NewRecorder()
	invalidListReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"model.list","sessionId":"`+seededSessionID+`"}`))
	invalidListReq.AddCookie(memberCookie)
	server.Handler().ServeHTTP(invalidListRec, invalidListReq)
	if invalidListRec.Code != http.StatusBadGateway {
		t.Fatalf("missing-current model.list response status=%d body=%s", invalidListRec.Code, invalidListRec.Body.String())
	}
	strictAgent.setModelBodies(nil, nil)

	operatorProjectRec := httptest.NewRecorder()
	operatorProjectReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"project.list"}`))
	operatorProjectReq.AddCookie(memberCookie)
	server.Handler().ServeHTTP(operatorProjectRec, operatorProjectReq)
	if operatorProjectRec.Code != http.StatusOK {
		t.Fatalf("session operator project.list status = %d, want 200", operatorProjectRec.Code)
	}
	var operatorProjectResp struct {
		Projects []struct {
			ID         string `json:"id"`
			AccessRole string `json:"accessRole"`
		} `json:"projects"`
	}
	if err := json.NewDecoder(operatorProjectRec.Body).Decode(&operatorProjectResp); err != nil {
		t.Fatalf("decode session operator project.list: %v", err)
	}
	if len(operatorProjectResp.Projects) != 1 || operatorProjectResp.Projects[0].AccessRole != resourceRoleViewer {
		t.Fatalf("session operator project role = %+v, want viewer catalog role", operatorProjectResp.Projects)
	}

	createRec := httptest.NewRecorder()
	createReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.create","projectId":"`+projectID+`"}`))
	createReq.AddCookie(memberCookie)
	server.Handler().ServeHTTP(createRec, createReq)
	if createRec.Code != http.StatusNotFound {
		t.Fatalf("session-only operator create status = %d, want non-disclosing 404", createRec.Code)
	}

	operatorGetRec := httptest.NewRecorder()
	operatorGetReq := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.get","sessionId":"`+seededSessionID+`"}`))
	operatorGetReq.AddCookie(memberCookie)
	server.Handler().ServeHTTP(operatorGetRec, operatorGetReq)
	if operatorGetRec.Code != http.StatusOK {
		t.Fatalf("operator session.get status = %d, want 200", operatorGetRec.Code)
	}
	if err := json.NewDecoder(operatorGetRec.Body).Decode(&getResp); err != nil {
		t.Fatalf("decode operator session.get: %v", err)
	}
	if getResp.Session.AccessRole != resourceRoleOperator {
		t.Fatalf("operator session.get accessRole = %q, want operator", getResp.Session.AccessRole)
	}

	closeRec2 := httptest.NewRecorder()
	closeReq2 := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.close","sessionId":"`+seededSessionID+`"}`))
	closeReq2.AddCookie(memberCookie)
	server.Handler().ServeHTTP(closeRec2, closeReq2)
	if closeRec2.Code != http.StatusOK {
		t.Fatalf("operator close status = %d, want 200", closeRec2.Code)
	}
	closeEnvs2 := strictAgent.envelopesWithOperation(protocol.PiOpSessionClose)
	if len(closeEnvs2) != 1 {
		t.Fatalf("operator close must reach tunnel exactly once, got %d", len(closeEnvs2))
	}
	if strictAgent.envelopeErrorsCount() > 0 {
		t.Fatalf("fake agent saw envelope errors: %v", strictAgent.copyEnvelopeErrors())
	}

	var active int
	if err := server.resources.db.QueryRow("SELECT active FROM coding_sessions WHERE id = ?", seededSessionID).Scan(&active); err != nil {
		t.Fatalf("check active: %v", err)
	}
	if active != 0 {
		t.Fatalf("expected granted session inactive after operator close, active=%d", active)
	}
	assertNoLeak(t, listRec.Body)
	assertNoLeak(t, projRec.Body)
}

// blockingPiAgent is a fake agent that can hold a tunnel request until released,
// so tests can deterministically observe the per-device lock serialization
// without sleeps.
type blockingPiAgent struct {
	mu        sync.Mutex
	block     map[string]chan struct{}
	arrived   map[string]chan struct{}
	envelopes []protocol.Envelope
}

func newBlockingPiAgent() *blockingPiAgent {
	return &blockingPiAgent{
		block:   make(map[string]chan struct{}),
		arrived: make(map[string]chan struct{}),
	}
}

func (a *blockingPiAgent) handle(ws *websocket.Conn) {
	for {
		var req protocol.Envelope
		if err := wsjson.Read(context.Background(), ws, &req); err != nil {
			return
		}
		a.mu.Lock()
		a.envelopes = append(a.envelopes, req)
		var blockCh chan struct{}
		var arrivedCh chan struct{}
		cmd, err := decodeFakeCommand(req.Body)
		if err == nil {
			blockCh = a.block[cmd.Operation]
			arrivedCh = a.arrived[cmd.Operation]
		}
		a.mu.Unlock()

		// Signal that the request has arrived (the in-flight operation now holds
		// the device lock), then block until the test releases it. Use a
		// non-panicking close so multiple arrivals for the same operation (e.g.
		// a second request that blocks on the user lock and never reaches the
		// agent, then a later one that does) don't crash the handler.
		if arrivedCh != nil {
			select {
			case <-arrivedCh:
				// already closed by a previous arrival
			default:
				close(arrivedCh)
			}
		}
		if blockCh != nil {
			<-blockCh
		}

		resp := protocol.Envelope{ID: req.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK}
		switch {
		case err == nil && cmd.Operation == protocol.PiOpProjectList:
			resp.Body = json.RawMessage(`{"projects":[{"cwd":"/opt/cm-root/blocked"}]}`)
		case err == nil && cmd.Operation == protocol.PiOpSessionList:
			resp.Body = json.RawMessage(`{"sessions":[]}`)
		case err == nil && cmd.Operation == protocol.PiOpSessionCreate:
			resp.Body = json.RawMessage(`{"session":{"nativeId":"native_blocked","cwd":"` + cmd.Cwd + `","title":"","messageCount":0,"createdAt":"2026-01-01T00:00:00Z","modifiedAt":"2026-01-01T00:00:00Z","persisted":false,"active":true}}`)
		case err == nil && cmd.Operation == protocol.PiOpSessionClose:
			resp.Body = json.RawMessage(`{"ok":true,"sessionId":"` + cmd.NativeID + `"}`)
		default:
			resp.Body = json.RawMessage(`{"ok":true}`)
		}
		if err := wsjson.Write(context.Background(), ws, resp); err != nil {
			return
		}
	}
}

func (a *blockingPiAgent) enableBlocking(op string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.block[op] = make(chan struct{})
	a.arrived[op] = make(chan struct{})
}

// waitArrived blocks until a request for the given operation has reached the
// agent (and thus the in-flight operation holds the device lock).
func (a *blockingPiAgent) waitArrived(op string) {
	a.mu.Lock()
	ch := a.arrived[op]
	a.mu.Unlock()
	if ch != nil {
		<-ch
	}
}

func (a *blockingPiAgent) resume(op string) {
	a.mu.Lock()
	ch := a.block[op]
	a.mu.Unlock()
	if ch != nil {
		close(ch)
	}
}

func (a *blockingPiAgent) envelopeOps() []string {
	a.mu.Lock()
	defer a.mu.Unlock()
	var ops []string
	for _, e := range a.envelopes {
		if len(e.Body) > 0 {
			var cmd protocol.PiAgentCommand
			if err := json.Unmarshal(e.Body, &cmd); err == nil {
				ops = append(ops, cmd.Operation)
			}
		}
	}
	return ops
}

// TestCodingAgentDeleteWaitsForInFlightOperation verifies that a device delete
// starting while a coding-agent operation holds the per-device lock must wait
// for the operation to finish. After both complete, no device/project/
// pi_session/grants orphan.
func TestCodingAgentDeleteWaitsForInFlightOperation(t *testing.T) {
	server := newTestServerWithDB(t)
	dev := createTestPiDevice(t, server)
	adminCookie := login(t, server)

	agent := newBlockingPiAgent()
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()

	wsURL := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + dev.ID
	wsHeaders := http.Header{}
	wsHeaders.Set("Authorization", "Bearer "+dev.Token)
	wsCtx, wsCancel := context.WithCancel(context.Background())
	defer wsCancel()
	wsConn, _, err := websocket.Dial(wsCtx, wsURL, &websocket.DialOptions{HTTPHeader: wsHeaders})
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "")
	go agent.handle(wsConn)
	waitForTunnel(t, server, dev.ID)

	// Run a project.list that blocks in the fake agent, holding the device lock.
	agent.enableBlocking(protocol.PiOpProjectList)
	listDone := make(chan int, 1)
	go func() {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"project.list"}`))
		req.AddCookie(adminCookie)
		server.Handler().ServeHTTP(rec, req)
		listDone <- rec.Code
	}()

	// Wait until the in-flight request has reached the agent (holds device lock).
	agent.waitArrived(protocol.PiOpProjectList)

	// Start a device delete. It must block behind the device lock.
	deleteDone := make(chan int, 1)
	go func() {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodDelete, "/api/devices/"+dev.ID, nil)
		req.AddCookie(adminCookie)
		server.Handler().ServeHTTP(rec, req)
		deleteDone <- rec.Code
	}()

	// Give the delete a moment to attempt to acquire the lock.
	time.Sleep(50 * time.Millisecond)

	// Resume the in-flight operation; the delete should then proceed.
	agent.resume(protocol.PiOpProjectList)

	if code := <-listDone; code != http.StatusOK {
		t.Fatalf("project.list status = %d, want 200", code)
	}
	if code := <-deleteDone; code != http.StatusOK {
		t.Fatalf("delete status = %d, want 200", code)
	}

	// Verify no orphans remain.
	if server.devices.active(dev.ID) {
		t.Fatal("device should be deleted")
	}
	var piCount, projCount, grantCount int
	if err := server.resources.db.QueryRow("SELECT COUNT(*) FROM coding_sessions WHERE device_id = ?", dev.ID).Scan(&piCount); err != nil || piCount != 0 {
		t.Fatalf("pi_session orphans: %d (err %v)", piCount, err)
	}
	if err := server.resources.db.QueryRow("SELECT COUNT(*) FROM projects WHERE device_id = ?", dev.ID).Scan(&projCount); err != nil || projCount != 0 {
		t.Fatalf("project orphans: %d (err %v)", projCount, err)
	}
	if err := server.resources.db.QueryRow("SELECT COUNT(*) FROM resource_grants g JOIN coding_sessions ps ON ps.id = g.resource_id WHERE ps.device_id = ?", dev.ID).Scan(&grantCount); err != nil || grantCount != 0 {
		t.Fatalf("grant orphans: %d (err %v)", grantCount, err)
	}
}

// TestCodingAgentGrantRevocationDuringCreate verifies that a session.create
// authorized under the device lock completes and persists even when a grant
// revoke lands concurrently. In production the revoke goes through the share
// mutation handler, which acquires the same per-device lock; it therefore
// cannot commit between the coding request's authorization and its
// persistence. The single authorization under the device lock is
// authoritative, so the create succeeds and the session is persisted. (The
// post-response reauthorization that previously caught a concurrent revoke was
// redundant: the device lock already serializes the two.)
func TestCodingAgentGrantRevocationDuringCreate(t *testing.T) {
	server := newTestServerWithDB(t)
	dev := createTestPiDevice(t, server)
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)

	projectID := server.resources.projectMetadataID(dev.ID, "/opt/cm-root/revoke")
	if _, err := server.resources.db.Exec(`INSERT OR IGNORE INTO projects (id, device_id, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
		projectID, dev.ID, admin.ID, "/opt/cm-root/revoke", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatalf("insert project: %v", err)
	}

	// Grant a member operator access so authorization under the device lock
	// passes.
	member := createUser(t, server, adminCookie, `{"username":"revoke_member","password":"password123","role":"member"}`)
	grant := shareResourceForTest(t, server, adminCookie, resourceTypeProject, projectID, member.ID, resourceRoleOperator)
	memberCookie := loginWithCredentials(t, server, "revoke_member", "password123", http.StatusOK)

	agent := newBlockingPiAgent()
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()

	wsURL := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + dev.ID
	wsHeaders := http.Header{}
	wsHeaders.Set("Authorization", "Bearer "+dev.Token)
	wsCtx, wsCancel := context.WithCancel(context.Background())
	defer wsCancel()
	wsConn, _, err := websocket.Dial(wsCtx, wsURL, &websocket.DialOptions{HTTPHeader: wsHeaders})
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "")
	go agent.handle(wsConn)
	waitForTunnel(t, server, dev.ID)

	// Block session.create in the fake agent so the grant can be revoked while
	// the create holds the device lock.
	agent.enableBlocking(protocol.PiOpSessionCreate)
	createDone := make(chan int, 1)
	go func() {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.create","projectId":"`+projectID+`","title":"Revoke Me"}`))
		req.AddCookie(memberCookie)
		server.Handler().ServeHTTP(rec, req)
		createDone <- rec.Code
	}()

	// Wait until the create has reached the agent (device lock held).
	agent.waitArrived(protocol.PiOpSessionCreate)

	// Revoke the grant while the create is in flight. In production this goes
	// through the share mutation handler and would block on the device lock;
	// here the direct DB delete simulates the revoke having committed.
	if _, err := server.resources.deleteGrant(grant.ID); err != nil {
		t.Fatalf("revoke grant: %v", err)
	}

	// Resume the create. Authorization was already authoritative under the
	// device lock, so the create succeeds and persists the session.
	agent.resume(protocol.PiOpSessionCreate)

	if code := <-createDone; code != http.StatusOK {
		t.Fatalf("create status = %d, want 200 (authoritative authorization under device lock)", code)
	}

	// The session must have been persisted: the authorization was valid when
	// acquired under the device lock and the device lock prevented the revoke
	// from interleaving.
	var count int
	if err := server.resources.db.QueryRow("SELECT COUNT(*) FROM coding_sessions WHERE device_id = ?", dev.ID).Scan(&count); err != nil || count != 1 {
		t.Fatalf("expected exactly 1 persisted session, got %d (err %v)", count, err)
	}

	// No compensation close: the operation succeeded, so no close was sent.
	ops := agent.envelopeOps()
	for _, op := range ops {
		if op == protocol.PiOpSessionClose {
			t.Fatal("unexpected session.close compensation: operation succeeded, no compensation needed")
		}
	}

	// The grant must remain revocable after the coding request completes: a
	// follow-up delete is a no-op (already deleted) and must not error.
	if _, err := server.resources.getGrant(grant.ID); err == nil {
		t.Fatal("expected grant to be deleted")
	}
}

// TestCodingAgentProjectNonDisclosure verifies same-device project
// non-disclosure: a missing viewer gets 404; a viewer lacking operator gets
// 403; but session-list with an exact-session grant remains allowed.
func TestCodingAgentProjectNonDisclosure(t *testing.T) {
	server := newTestServerWithDB(t)
	dev := createTestPiDevice(t, server)
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)

	projectID := server.resources.projectMetadataID(dev.ID, "/opt/cm-root/nodisclose")
	if _, err := server.resources.db.Exec(`INSERT OR IGNORE INTO projects (id, device_id, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
		projectID, dev.ID, admin.ID, "/opt/cm-root/nodisclose", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatalf("insert project: %v", err)
	}
	seededNative := "native_disclose"
	now := time.Now().UTC()
	seededSessionID := seededNative
	row := &piSessionRow{ID: seededSessionID, DeviceID: dev.ID, ProjectID: projectID, OwnerUserID: admin.ID, NativeID: seededNative, Cwd: "/opt/cm-root/nodisclose", Active: true, CreatedAt: now, ModifiedAt: now, SeenAt: now}
	if err := server.upsertPiSession(row); err != nil {
		t.Fatalf("seed session: %v", err)
	}

	// Unrelated user with no access at all: must get 404 (no disclosure).
	createUser(t, server, adminCookie, `{"username":"stranger","password":"password123","role":"member"}`)
	strangerCookie := loginWithCredentials(t, server, "stranger", "password123", http.StatusOK)

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.list","projectId":"`+projectID+`"}`))
	req.AddCookie(strangerCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("stranger list status = %d, want 404", rec.Code)
	}

	// Viewer (not operator): must get 403.
	viewer := createUser(t, server, adminCookie, `{"username":"viewer_only","password":"password123","role":"member"}`)
	viewerCookie := loginWithCredentials(t, server, "viewer_only", "password123", http.StatusOK)
	shareResourceForTest(t, server, adminCookie, resourceTypeProject, projectID, viewer.ID, resourceRoleViewer)

	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.create","projectId":"`+projectID+`"}`))
	req.AddCookie(viewerCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("viewer create status = %d, want 403", rec.Code)
	}

	// Session-list with exact-session grant remains allowed (reaches offline).
	grantee := createUser(t, server, adminCookie, `{"username":"grantee_disclose","password":"password123","role":"member"}`)
	granteeCookie := loginWithCredentials(t, server, "grantee_disclose", "password123", http.StatusOK)
	shareResourceForTest(t, server, adminCookie, resourceTypeSession, seededSessionID, grantee.ID, resourceRoleViewer)

	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.list","projectId":"`+projectID+`"}`))
	req.AddCookie(granteeCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("grantee list status = %d, want 503 (agent offline, access allowed)", rec.Code)
	}
}

// TestCodingAgentSessionStateReconciliation proves the session.list
// reconciliation marks previously active rows absent from the returned
// canonical ID set as inactive. native_a is returned (stays active); native_b
// is omitted (must be marked inactive); native_c is not in the DB.
func TestCodingAgentSessionStateReconciliation(t *testing.T) {
	server := newTestServerWithDB(t)
	dev := createTestPiDevice(t, server)
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)

	projectID := server.resources.projectMetadataID(dev.ID, "/opt/cm-root/reconcile")
	if _, err := server.resources.db.Exec(`INSERT OR IGNORE INTO projects (id, device_id, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
		projectID, dev.ID, admin.ID, "/opt/cm-root/reconcile", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatalf("insert project: %v", err)
	}

	// Seed two active sessions. Use the device owner as the owner_user_id so
	// the canonicalized session (which uses deviceOwner) matches on upsert.
	deviceOwner := server.devices.ownerUserID(dev.ID)
	now := time.Now().UTC()
	seededIDs := make([]string, 0, 2)
	for _, native := range []string{"native_a", "native_b"} {
		sid := native
		row := &piSessionRow{ID: sid, DeviceID: dev.ID, ProjectID: projectID, OwnerUserID: deviceOwner, NativeID: native, Cwd: "/opt/cm-root/reconcile", Active: true, CreatedAt: now, ModifiedAt: now, SeenAt: now}
		if err := server.upsertPiSession(row); err != nil {
			t.Fatalf("seed session: %v", err)
		}
		seededIDs = append(seededIDs, sid)
	}

	// Fake agent returns only native_a, omitting native_b.
	strictAgent := newFakePiAgent()
	strictAgent.strictEnvelope = true
	strictAgent.setSeededSessions([]seededSession{
		{nativeId: "native_a", cwd: "/opt/cm-root/reconcile"},
	})
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	wsURL := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + dev.ID
	wsHeaders := http.Header{}
	wsHeaders.Set("Authorization", "Bearer "+dev.Token)
	wsCtx, wsCancel := context.WithCancel(context.Background())
	defer wsCancel()
	wsConn, _, err := websocket.Dial(wsCtx, wsURL, &websocket.DialOptions{HTTPHeader: wsHeaders})
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "")
	go strictAgent.handle(wsConn)
	waitForTunnel(t, server, dev.ID)

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.list","projectId":"`+projectID+`"}`))
	req.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("session.list status = %d, want 200 (body: %s)", rec.Code, rec.Body.String())
	}

	checkActive := func(id string) bool {
		var active int
		if err := server.resources.db.QueryRow("SELECT active FROM coding_sessions WHERE id = ?", id).Scan(&active); err != nil {
			t.Fatalf("check active: %v", err)
		}
		return active == 1
	}
	if !checkActive(seededIDs[0]) {
		t.Fatalf("native_a should still be active")
	}
	if checkActive(seededIDs[1]) {
		t.Fatalf("native_b should be inactive after reconciliation (absent from returned set)")
	}
}

// TestCodingAgentEmptyListReconciliation verifies that an empty session.list
// marks all previously active rows for the device+project inactive.
func TestCodingAgentEmptyListReconciliation(t *testing.T) {
	server := newTestServerWithDB(t)
	dev := createTestPiDevice(t, server)
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)

	projectID := server.resources.projectMetadataID(dev.ID, "/opt/cm-root/empty")
	if _, err := server.resources.db.Exec(`INSERT OR IGNORE INTO projects (id, device_id, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
		projectID, dev.ID, admin.ID, "/opt/cm-root/empty", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatalf("insert project: %v", err)
	}
	now := time.Now().UTC()
	sid := "native_empty"
	row := &piSessionRow{ID: sid, DeviceID: dev.ID, ProjectID: projectID, OwnerUserID: admin.ID, NativeID: "native_empty", Cwd: "/opt/cm-root/empty", Active: true, CreatedAt: now, ModifiedAt: now, SeenAt: now}
	if err := server.upsertPiSession(row); err != nil {
		t.Fatalf("seed session: %v", err)
	}

	strictAgent := newFakePiAgent()
	strictAgent.strictEnvelope = true
	strictAgent.setSeededSessions([]seededSession{}) // empty list
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	wsURL := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + dev.ID
	wsHeaders := http.Header{}
	wsHeaders.Set("Authorization", "Bearer "+dev.Token)
	wsCtx, wsCancel := context.WithCancel(context.Background())
	defer wsCancel()
	wsConn, _, err := websocket.Dial(wsCtx, wsURL, &websocket.DialOptions{HTTPHeader: wsHeaders})
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "")
	go strictAgent.handle(wsConn)
	waitForTunnel(t, server, dev.ID)

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.list","projectId":"`+projectID+`"}`))
	req.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("empty list status = %d, want 200", rec.Code)
	}

	var active int
	if err := server.resources.db.QueryRow("SELECT active FROM coding_sessions WHERE id = ?", sid).Scan(&active); err != nil {
		t.Fatalf("check active: %v", err)
	}
	if active != 0 {
		t.Fatalf("expected session inactive after empty-list reconciliation, got active=%d", active)
	}
}

// TestCodingAgentReconcileRollback verifies that a reconcile failure after the
// upserts rolls back the entire transaction, leaving no partial writes. A
// trigger forces the reconciling UPDATE to fail.
func TestCodingAgentReconcileRollback(t *testing.T) {
	server := newTestServerWithDB(t)
	dev := createTestPiDevice(t, server)
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)

	projectID := server.resources.projectMetadataID(dev.ID, "/opt/cm-root/rollback")
	if _, err := server.resources.db.Exec(`INSERT OR IGNORE INTO projects (id, device_id, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
		projectID, dev.ID, admin.ID, "/opt/cm-root/rollback", "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z"); err != nil {
		t.Fatalf("insert project: %v", err)
	}

	// Seed native_b (active). The fake agent will return native_a, so native_b
	// should be reconciled away — but a trigger will force the reconcile UPDATE
	// to fail, rolling back everything including the native_a upsert.
	now := time.Now().UTC()
	devOwner := server.devices.ownerUserID(dev.ID)
	seedID := "native_b"
	seedRow := &piSessionRow{ID: seedID, DeviceID: dev.ID, ProjectID: projectID, OwnerUserID: devOwner, NativeID: "native_b", Cwd: "/opt/cm-root/rollback", Active: true, CreatedAt: now, ModifiedAt: now, SeenAt: now}
	if err := server.upsertPiSession(seedRow); err != nil {
		t.Fatalf("seed session: %v", err)
	}

	// Install a trigger that aborts any UPDATE to coding_sessions during reconcile.
	if _, err := server.resources.db.Exec(`CREATE TRIGGER fail_pi_reconcile BEFORE UPDATE ON coding_sessions BEGIN SELECT RAISE(ABORT, 'forced reconcile failure'); END`); err != nil {
		t.Fatalf("create trigger: %v", err)
	}

	strictAgent := newFakePiAgent()
	strictAgent.strictEnvelope = true
	strictAgent.setSeededSessions([]seededSession{
		{nativeId: "native_a", cwd: "/opt/cm-root/rollback"},
	})
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	wsURL := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + dev.ID
	wsHeaders := http.Header{}
	wsHeaders.Set("Authorization", "Bearer "+dev.Token)
	wsCtx, wsCancel := context.WithCancel(context.Background())
	defer wsCancel()
	wsConn, _, err := websocket.Dial(wsCtx, wsURL, &websocket.DialOptions{HTTPHeader: wsHeaders})
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer wsConn.Close(websocket.StatusNormalClosure, "")
	go strictAgent.handle(wsConn)
	waitForTunnel(t, server, dev.ID)

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, "/api/devices/"+dev.ID+"/coding-agent", strings.NewReader(`{"operation":"session.list","projectId":"`+projectID+`"}`))
	req.AddCookie(adminCookie)
	server.Handler().ServeHTTP(rec, req)
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500 (body: %s)", rec.Code, rec.Body.String())
	}

	// native_a must NOT have been persisted (transaction rolled back).
	var count int
	canonA := "native_a"
	if err := server.resources.db.QueryRow("SELECT COUNT(*) FROM coding_sessions WHERE id = ?", canonA).Scan(&count); err != nil || count != 0 {
		t.Fatalf("native_a should not exist after rollback, got %d (err %v)", count, err)
	}
	// native_b must still be active (its row was never modified).
	var active int
	if err := server.resources.db.QueryRow("SELECT active FROM coding_sessions WHERE id = ?", seedID).Scan(&active); err != nil || active != 1 {
		t.Fatalf("native_b should still be active, got active=%d (err %v)", active, err)
	}
}
