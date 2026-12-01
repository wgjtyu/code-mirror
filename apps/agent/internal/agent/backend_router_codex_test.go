package agent

import (
	"context"
	"encoding/json"
	"net/http"
	"path/filepath"
	"slices"
	"testing"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

func TestBackendRouterRoutesCodexRelayDirectAndCapabilities(t *testing.T) {
	root := t.TempDir()
	root, _ = filepath.EvalSymlinks(root)
	fake := newFakeCodexClient()

	router := NewBackendRouter(Config{WorkspaceRoots: []string{root}}, zap.NewNop())
	router.codex.newClient = func(ctx context.Context) (codexClient, error) { return fake, nil }
	if err := router.StartCodex(context.Background()); err != nil {
		t.Fatalf("StartCodex: %v", err)
	}
	defer func() {
		if pi := router.Stop(); pi != nil {
			pi.Stop()
		}
	}()

	// 1) 能力聚合包含 codex 且声明 fork/clone/delete/direct。
	capResp, err := router.Handle(context.Background(), protocol.Envelope{
		ID: "cap-1", Method: http.MethodGet, Path: "/cm/backend-capabilities", Target: protocol.RouteTargetAgent,
	})
	if err != nil || !capResp.OK {
		t.Fatalf("capabilities failed: err=%v resp=%+v", err, capResp)
	}
	var caps backendCapabilities
	if err := json.Unmarshal(capResp.Body, &caps); err != nil {
		t.Fatalf("decode capabilities: %v", err)
	}
	if !slices.Contains(caps.Backends, protocol.BackendCodex) || caps.Codex == nil || !caps.Codex.SessionFork || !caps.Codex.Direct {
		t.Fatalf("unexpected codex capabilities: %+v", caps)
	}

	// 2) 中继请求创建 Codex 会话。
	createResp, err := router.Handle(context.Background(), codexTestEnvelope(protocol.PiAgentCommand{
		Operation: protocol.PiOpSessionCreate, Backend: protocol.BackendCodex, Cwd: root, Title: "Via Router",
	}))
	if err != nil || !createResp.OK {
		t.Fatalf("relay session.create failed: err=%v resp=%+v", err, createResp)
	}
	var created protocol.PiSessionResult
	_ = json.Unmarshal(createResp.Body, &created)

	// Codex 能完成列表时，仍需报告启动失败的 Antigravity。
	router.agy.mu.Lock()
	router.agy.state = AgyStateUnhealthy
	router.agy.mu.Unlock()
	listReq := codexTestEnvelope(protocol.PiAgentCommand{Operation: protocol.PiOpSessionList, Cwd: root})
	listResp, err := router.handleSessionListMerged(context.Background(), listReq, nil)
	var list protocol.PiSessionListResults
	if err != nil || !listResp.OK || json.Unmarshal(listResp.Body, &list) != nil ||
		!slices.Equal(list.MissingBackends, []string{protocol.BackendAgy}) {
		t.Fatalf("partial catalog: err=%v response=%+v result=%+v", err, listResp, list)
	}

	// 3) 直连请求读取 Codex 模型目录（CloudOrigin 未设，HandleDirect 必须补设）。
	modelBody, _ := json.Marshal(protocol.PiAgentCommand{
		Operation: protocol.PiOpModelList, Backend: protocol.BackendCodex, Cwd: root, NativeID: created.Session.NativeID,
	})
	directResp, err := router.HandleDirect(context.Background(), protocol.Envelope{
		ID: "direct-1", Method: http.MethodPost, Path: "/cm/coding-agent", Target: protocol.RouteTargetPi, Body: modelBody,
	})
	if err != nil || !directResp.OK {
		t.Fatalf("direct model.list failed: err=%v resp=%+v", err, directResp)
	}
}
