package agent

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"code-mirror/apps/agent/internal/acp"
	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

// Antigravity（agy）后端状态。与 Pi 的状态机保持同样的语义，便于 Cloud 与
// 桌面端复用健康检查（ADR-0164）。
type AgyState string

const (
	AgyStateStopped       AgyState = "stopped"
	AgyStateStarting      AgyState = "starting"
	AgyStateReady         AgyState = "ready"
	AgyStateUnhealthy     AgyState = "unhealthy"
	AgyStateNotConfigured AgyState = "not_configured"
)

// agyTurnStart 是轮次启动看门狗。测试会覆盖它。
// agyTurnStall 是轮次停摆阈值：会话仍为 busy，但超过该时间没有任何 ACP
// 更新时取消轮次。它按状态判断，不是整轮时长上限。
var agyTurnStall = 5 * time.Minute

const (
	agyReadyTimeout  = 30 * time.Second
	agyTurnTimeout   = 30 * time.Minute
	agyApprovalLimit = 30 * time.Minute
	agyEmitInterval  = 80 * time.Millisecond
	agyMaxMessages   = protocol.MaxPiHistoryMessages
)

// AgyStatus 是设备健康页与创建弹窗读取的后端状态快照。
type AgyStatus struct {
	State      AgyState `json:"state"`
	Version    string   `json:"version,omitempty"`
	PID        int      `json:"pid,omitempty"`
	Configured bool     `json:"configured"`
	Tier       string   `json:"tier,omitempty"`
	Error      string   `json:"error,omitempty"`
}

// AgyCapabilities 声明 Antigravity 后端支持的操作。字段与 Pi 的能力文档保
// 持同名，Web 可以用同一套渲染逻辑。
type AgyCapabilities struct {
	Health          bool   `json:"health"`
	Chat            bool   `json:"chat"`
	Events          bool   `json:"events"`
	Direct          bool   `json:"direct"`
	ModelCatalog    bool   `json:"modelCatalog"`
	ModelSelection  bool   `json:"modelSelection"`
	ModelInvocation bool   `json:"modelInvocation"`
	ToolApprovals   bool   `json:"toolApprovals"`
	Projects        bool   `json:"projects"`
	SessionCatalog  bool   `json:"sessionCatalog"`
	SessionCreate   bool   `json:"sessionCreate"`
	SessionClose    bool   `json:"sessionClose"`
	MultiProject    bool   `json:"multiProject"`
	SessionFork     bool   `json:"sessionFork"`
	SessionClone    bool   `json:"sessionClone"`
	SessionDelete   bool   `json:"sessionDelete"`
	Backend         string `json:"backend"`
	Version         string `json:"version,omitempty"`
}

type agyClient interface {
	Initialize(ctx context.Context) (*acp.InitializeResult, error)
	NewSession(ctx context.Context, cwd string, additionalDirs []string, systemPromptAppend string) (*acp.NewSessionResult, error)
	LoadSession(ctx context.Context, sessionID, cwd string) (*acp.NewSessionResult, error)
	ListSessions(ctx context.Context) ([]acp.SessionSummary, error)
	CloseSession(ctx context.Context, sessionID string) error
	Prompt(ctx context.Context, sessionID string, content []acp.ContentBlock) (*acp.PromptResult, error)
	Cancel(ctx context.Context, sessionID string) error
	SetModel(ctx context.Context, sessionID, modelID string) error
	SetMode(ctx context.Context, sessionID, modeID string) error
	Authenticate(ctx context.Context, methodID string) error
	Logout(ctx context.Context) error
	Close() error
	SetHandlers(onRequest acp.RequestHandler, onNotification acp.NotificationHandler)
	OnExit(func(error))
	PID() int
	Done() <-chan struct{}
}

type agyToolState struct {
	messageID string
	index     int
}

type agySession struct {
	ID                string
	Cwd               string
	Title             string
	CreatedAt         string
	ModifiedAt        string
	Messages          []protocol.PiChatMessage
	Tools             map[string]agyToolState
	Busy              bool
	Loaded            bool
	restoredOnClient  bool
	nativeStamp       time.Time
	verifiedStamp     time.Time
	verifiedAt        time.Time
	clearBeforePrompt bool
	// 仅临时回放保存窗口外累计长度，便于按原生字节数校验有界历史。
	evicted     *agyTextSizes
	Model       string
	Thought     string
	Mode        string
	Models      []acp.ModelInfo
	Thoughts    []string
	Commands    []protocol.PiCommand
	PlanMessage string
	ContextUsed int64
	ContextSize int64
	Epoch       string
	Sequence    uint64
	ChatEventID uint64
	AssistantID string
	LastEmit    time.Time
}

type agyApprovalReviewRequest struct {
	SessionID  string
	CWD        string
	Tool       string
	Path       string
	Command    string
	Transcript string
}

type agyApprovalReviewResult struct {
	Enabled    bool
	Outcome    string
	Reason     string
	ProviderID string
	ModelID    string
	Policy     string
	DurationMs int64
}

type agyApprovalReviewer interface {
	ReviewExternalApproval(ctx context.Context, req agyApprovalReviewRequest) agyApprovalReviewResult
	ApprovalStore() (*PiApprovalStore, error)
}

type agyApprovalResolution struct {
	response acp.PermissionResponse
	decision string
	canceled bool
}

type agyPendingApproval struct {
	approval protocol.PiApproval
	options  []acp.PermissionOption
	outcome  chan agyApprovalResolution
	session  string
}

type agySubscriber struct {
	token  uint64
	events chan protocol.Envelope
}

// AgyRuntime supervises one `agy acp` child and serves the same coding-agent
// operation surface as Pi. Events reuse the Pi envelope names because native
// session ids are unique across backends.
type AgyRuntime struct {
	config      Config
	logger      *zap.Logger
	piNotify    *PiNotifyEmitter
	newClient   func(ctx context.Context) (agyClient, error)
	newReader   func(context.Context) (agyClient, error)
	readerSlots chan struct{}
	workspace   []string
	workspaceOK bool

	mu               sync.Mutex
	reviewer         agyApprovalReviewer
	state            AgyState
	lastErr          error
	client           agyClient
	version          string
	tier             string
	sessions         map[string]*agySession
	deleted          map[string]bool
	approvals        map[string]*agyPendingApproval
	reviewCancels    map[string]map[string]context.CancelFunc
	loadLocks        map[string]*sync.Mutex
	cancelTurns      map[string]context.CancelFunc
	subscribers      map[string]*agySubscriber
	nextSub          uint64
	nextMsg          uint64
	chatJournal      []agyChatJournalEntry
	chatJournalBytes int
	indexEpoch       string
	indexSeq         uint64
	doneCh           chan struct{}
	stopped          bool
}

// NewAgyRuntime builds the Antigravity runtime. Binary discovery is deferred to
// Start so the Agent can report a clear not_configured state.
func NewAgyRuntime(config Config, logger *zap.Logger, piNotify *PiNotifyEmitter) *AgyRuntime {
	if logger == nil {
		logger = zap.L()
	}
	roots := make([]string, 0, len(config.WorkspaceRoots))
	ok := len(config.WorkspaceRoots) > 0
	for _, root := range config.WorkspaceRoots {
		resolved, err := filepath.Abs(root)
		if err != nil {
			ok = false
			continue
		}
		// canonicalizeContained 先解析符号链接，根目录也必须先解析，否则 macOS
		// 的 /var → /private/var 会让合法目录被判为越界。
		if evaluated, evalErr := filepath.EvalSymlinks(resolved); evalErr == nil {
			resolved = evaluated
		}
		roots = append(roots, resolved)
	}
	return &AgyRuntime{
		config:        config,
		logger:        logger,
		piNotify:      piNotify,
		workspace:     roots,
		workspaceOK:   ok,
		state:         AgyStateStopped,
		readerSlots:   make(chan struct{}, 2),
		doneCh:        make(chan struct{}),
		sessions:      map[string]*agySession{},
		deleted:       map[string]bool{},
		approvals:     map[string]*agyPendingApproval{},
		reviewCancels: map[string]map[string]context.CancelFunc{},
		loadLocks:     map[string]*sync.Mutex{},
		cancelTurns:   map[string]context.CancelFunc{},
		subscribers:   map[string]*agySubscriber{},
	}
}

// SetApprovalReviewer 绑定独立审批审查器与本地审计库。
func (r *AgyRuntime) SetApprovalReviewer(reviewer agyApprovalReviewer) {
	r.mu.Lock()
	r.reviewer = reviewer
	r.mu.Unlock()
}

func (r *AgyRuntime) binaryPath() string {
	if path := strings.TrimSpace(r.config.AgyBinaryPath); path != "" {
		return path
	}
	if path, err := exec.LookPath("agy"); err == nil {
		return path
	}
	return ""
}

// Start launches the ACP server and completes the initialize handshake.
func (r *AgyRuntime) Start(ctx context.Context) error {
	r.mu.Lock()
	if r.stopped {
		r.mu.Unlock()
		return errors.New("agy runtime is stopped")
	}
	if r.state == AgyStateReady && r.client != nil {
		r.mu.Unlock()
		return nil
	}
	r.state = AgyStateStarting
	r.mu.Unlock()

	path := r.binaryPath()
	if path == "" {
		r.mu.Lock()
		r.state = AgyStateNotConfigured
		r.lastErr = errors.New("agy binary not found")
		r.mu.Unlock()
		return r.lastErr
	}

	client, err := r.makeClient(ctx, path)
	if err != nil {
		r.mu.Lock()
		r.state = AgyStateUnhealthy
		r.lastErr = err
		r.mu.Unlock()
		return err
	}
	client.SetHandlers(r.handlePermissionRequest, r.handleNotification)
	readyCtx, cancel := context.WithTimeout(ctx, agyReadyTimeout)
	defer cancel()
	info, err := client.Initialize(readyCtx)
	if err != nil {
		_ = client.Close()
		r.mu.Lock()
		r.state = AgyStateUnhealthy
		r.lastErr = err
		r.mu.Unlock()
		return err
	}
	if info.ProtocolVersion != acp.ProtocolVersion {
		_ = client.Close()
		err := fmt.Errorf("agy ACP protocol %d is not supported", info.ProtocolVersion)
		r.mu.Lock()
		r.state = AgyStateUnhealthy
		r.lastErr = err
		r.mu.Unlock()
		return err
	}

	r.mu.Lock()
	// 新的 ACP 连接不继承旧进程的会话和历史基线。
	for _, s := range r.sessions {
		s.Loaded = false
		s.restoredOnClient = false
	}
	r.client = client
	r.version = info.AgentInfo.Version
	r.indexEpoch = newAgyEpoch()
	r.state = AgyStateReady
	r.lastErr = nil
	r.mu.Unlock()
	client.OnExit(r.handleExit)
	go r.initialIndex()
	go r.refreshLoop()
	r.logger.Info("agy backend ready", zap.String("version", info.AgentInfo.Version), zap.Int("pid", client.PID()))
	return nil
}

func (r *AgyRuntime) makeClient(ctx context.Context, path string) (agyClient, error) {
	if r.newClient != nil {
		return r.newClient(ctx)
	}
	return r.startACP(path, r.handlePermissionRequest, r.handleNotification)
}

func (r *AgyRuntime) startACP(path string, request acp.RequestHandler, notify acp.NotificationHandler) (agyClient, error) {
	env := append(os.Environ(),
		// 后台自动更新会换掉后端行为；版本由 Agent 与用户安装流程负责（ADR-0165）。
		"AGY_CLI_DISABLE_AUTO_UPDATE=1",
	)
	args := []string{"acp", "--disable-telemetry"}
	if r.config.AgySandbox {
		args = append(args, "--sandbox")
	}
	return acp.Start(acp.Options{
		BinaryPath:     path,
		Args:           args,
		WorkDir:        agyWorkDir(r.workspace),
		Env:            env,
		OnRequest:      request,
		OnNotification: notify,
	})
}

func agyWorkDir(roots []string) string {
	if len(roots) > 0 {
		return roots[0]
	}
	return ""
}

func (r *AgyRuntime) handleExit(err error) {
	r.mu.Lock()
	if r.stopped {
		r.mu.Unlock()
		return
	}
	r.state = AgyStateUnhealthy
	r.lastErr = err
	client := r.client
	r.mu.Unlock()
	if client != nil {
		_ = client.Close()
	}
	// 待审批请求、在途自动审查与进行中的轮次随进程结束一起取消，避免 Web 永远等待。
	r.mu.Lock()
	for _, cancel := range r.cancelTurns {
		cancel()
	}
	r.cancelTurns = map[string]context.CancelFunc{}
	r.cancelAllReviewsLocked()
	for id, pending := range r.approvals {
		select {
		case pending.outcome <- agyApprovalResolution{response: acp.PermissionResponse{Outcome: acp.PermissionOutcome{Outcome: "cancelled"}}, canceled: true}:
		default:
		}
		delete(r.approvals, id)
	}
	r.mu.Unlock()
	r.logger.Warn("agy backend exited", zap.Error(err))
}

// Stop terminates the ACP child and releases sessions.
func (r *AgyRuntime) Stop() {
	r.mu.Lock()
	if r.stopped {
		r.mu.Unlock()
		return
	}
	r.stopped = true
	close(r.doneCh)
	client := r.client
	r.client = nil
	r.state = AgyStateStopped
	for _, cancel := range r.cancelTurns {
		cancel()
	}
	r.cancelTurns = map[string]context.CancelFunc{}
	r.cancelAllReviewsLocked()
	for approvalID, pending := range r.approvals {
		select {
		case pending.outcome <- agyApprovalResolution{response: acp.PermissionResponse{Outcome: acp.PermissionOutcome{Outcome: "cancelled"}}, canceled: true}:
		default:
		}
		delete(r.approvals, approvalID)
	}
	r.sessions = map[string]*agySession{}
	r.chatJournal = nil
	r.chatJournalBytes = 0
	subscribers := make([]*agySubscriber, 0, len(r.subscribers))
	for _, sub := range r.subscribers {
		subscribers = append(subscribers, sub)
	}
	r.subscribers = map[string]*agySubscriber{}
	r.mu.Unlock()
	for _, sub := range subscribers {
		close(sub.events)
	}
	if client != nil {
		_ = client.Close()
	}
}

// Status returns a snapshot of the backend state.
func (r *AgyRuntime) Status() AgyStatus {
	r.mu.Lock()
	defer r.mu.Unlock()
	status := AgyStatus{State: r.state, Configured: r.binaryPath() != "", Version: r.version, Tier: r.tier}
	if r.client != nil {
		status.PID = r.client.PID()
	}
	if r.lastErr != nil {
		status.Error = r.lastErr.Error()
	}
	return status
}

// Capabilities reports the operations the Antigravity backend exposes.
func (r *AgyRuntime) Capabilities() AgyCapabilities {
	status := r.Status()
	ready := status.State == AgyStateReady
	return AgyCapabilities{
		Health: true, Chat: ready, Events: ready, Direct: false,
		ModelCatalog: ready, ModelSelection: ready, ModelInvocation: false,
		ToolApprovals: ready, Projects: false, SessionCatalog: ready,
		SessionCreate: ready, SessionClose: ready, MultiProject: ready,
		SessionFork: false, SessionClone: false, SessionDelete: false,
		Backend: protocol.BackendAgy, Version: status.Version,
	}
}

func (r *AgyRuntime) unavailable(id string) protocol.Envelope {
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, Status: http.StatusServiceUnavailable, OK: false, Error: "agy backend is not available"}
}

// currentClient 返回稳定的客户端引用；后台轮次必须持有它，不能每步重读
// r.client，否则 Stop 后的 goroutine 会解引用 nil。
func (r *AgyRuntime) currentClient() (agyClient, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.stopped || r.client == nil {
		return nil, errors.New("agy backend is not available")
	}
	return r.client, nil
}

// Handle serves one coding-agent request for the Antigravity backend.
func (r *AgyRuntime) Handle(ctx context.Context, request protocol.Envelope) (protocol.Envelope, error) {
	if request.Method != http.MethodPost || request.Path != "/cm/coding-agent" {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusNotImplemented, OK: false, Error: "agy backend does not support this request"}, nil
	}
	if !request.CloudOrigin {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusForbidden, OK: false, Error: "coding-agent requires cloud origin"}, nil
	}
	if hasDuplicateJSONKeys(request.Body) {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: "duplicate JSON keys"}, nil
	}
	var cmd protocol.PiAgentCommand
	if err := decodeJSONExact(&cmd, request.Body); err != nil {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: "invalid coding-agent body"}, nil
	}
	if err := cmd.Validate(); err != nil {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: err.Error()}, nil
	}
	if protocol.NormalizeBackend(cmd.Backend) != protocol.BackendAgy {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: "unsupported backend"}, nil
	}
	if r.Status().State != AgyStateReady {
		return r.unavailable(request.ID), nil
	}
	if cmd.Cwd != "" {
		canonical, ok := r.canonicalCwd(cmd.Cwd)
		if !ok {
			return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: "path not under configured roots"}, nil
		}
		cmd.Cwd = canonical
	}
	switch cmd.Operation {
	case protocol.PiOpSessionCreate:
		return r.createSession(ctx, request.ID, cmd)
	case protocol.PiOpSessionList:
		return r.listSessions(ctx, request.ID, cmd)
	case protocol.PiOpSessionGet:
		return r.getSession(ctx, request.ID, cmd)
	case protocol.PiOpSessionClose:
		return r.closeSession(ctx, request.ID, cmd)
	case protocol.PiOpSessionDelete:
		return r.deleteSession(ctx, request.ID, cmd)
	case protocol.PiOpChatHistory:
		return r.chatHistory(ctx, request.ID, cmd)
	case protocol.PiOpChatReplay:
		return r.chatReplay(request.ID, cmd)
	case protocol.PiOpChatPrompt:
		return r.chatPrompt(ctx, request.ID, cmd)
	case protocol.PiOpChatCancel:
		return r.chatCancel(ctx, request.ID, cmd)
	case protocol.PiOpChatCompact:
		return r.chatCompact(ctx, request.ID, cmd)
	case protocol.PiOpModelList:
		return r.modelList(ctx, request.ID, cmd)
	case protocol.PiOpModelSet:
		return r.modelSet(ctx, request.ID, cmd)
	case protocol.PiOpApprovalList:
		return r.approvalList(request.ID, cmd)
	case protocol.PiOpApprovalRespond:
		return r.approvalRespond(request.ID, cmd)
	case protocol.PiOpApprovalClear:
		return r.approvalClear(request.ID, cmd)
	case protocol.PiOpSessionNameRegenerate:
		// Antigravity 自动生成标题；接口保留为返回当前快照，避免旧客户端报错。
		return r.getSession(ctx, request.ID, cmd)
	case protocol.PiOpApprovalHistory:
		return r.approvalHistory(request.ID, cmd)
	case protocol.PiOpSessionFork, protocol.PiOpSessionClone:
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusNotImplemented, OK: false, Error: "agy backend does not support this operation"}, nil
	default:
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: "unknown operation"}, nil
	}
}

func (r *AgyRuntime) canonicalCwd(cwd string) (string, bool) {
	if !r.workspaceOK {
		return "", false
	}
	return canonicalizeContained(cwd, r.workspace)
}

func (r *AgyRuntime) ensureSession(id, cwd string) (*agySession, error) {
	// 同一会话的 history 与 model.list 可能并发到达，load 必须串行化，否则
	// 会重复回放消息。
	loadMu := r.loadLock(id)
	loadMu.Lock()
	defer loadMu.Unlock()

	r.mu.Lock()
	if r.deleted[id] {
		r.mu.Unlock()
		return nil, errors.New("session was deleted")
	}
	session := r.sessions[id]
	var stamp time.Time
	var sequence uint64
	opened := false
	if session != nil {
		if session.Loaded && !session.needsHistoryCheck() {
			r.mu.Unlock()
			return session, nil
		}
		opened, stamp, sequence = session.restoredOnClient, session.nativeStamp, session.Sequence
	}
	r.mu.Unlock()
	client, err := r.currentClient()
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), agyReadyTimeout)
	defer cancel()
	// 常驻连接用于后续交互；它的回放可能是旧前缀，不作为完整历史发布。
	if !opened {
		options, err := client.LoadSession(ctx, id, cwd)
		if err != nil {
			return nil, err
		}
		if options == nil || options.SessionID != id {
			return nil, errors.New("agy load session mismatch")
		}
		r.mu.Lock()
		if r.deleted[id] || r.stopped || r.client != client {
			r.mu.Unlock()
			return nil, errors.New("agy session no longer current")
		}
		session = r.sessions[id]
		if session == nil {
			session = r.newSessionLocked(id, cwd)
		}
		stamp = session.nativeStamp
		session.restoredOnClient = true
		session.clearBeforePrompt = true
		r.applySessionOptionsLocked(session, options)
		r.mu.Unlock()
	}
	history, err := r.readNativeHistory(ctx, id, cwd)
	if err != nil {
		return nil, err
	}
	r.mu.Lock()
	if r.deleted[id] || r.stopped || r.client != client || r.sessions[id] != session {
		r.mu.Unlock()
		return nil, errors.New("agy session no longer current")
	}
	// 校验期间开始的新轮次拥有更新的基线，不得被旧快照覆盖。
	if !session.Loaded || (!session.Busy && session.Sequence == sequence) {
		if session.Cwd == "" {
			session.Cwd = cwd
		}
		if !session.Loaded || !sameAgyTranscript(session.Messages, history.Messages) {
			r.commitHistoryLocked(session, history)
		}
		session.verifiedStamp = stamp
		session.verifiedAt = time.Now()
	}
	r.mu.Unlock()
	return session, nil
}

func (r *AgyRuntime) loadLock(id string) *sync.Mutex {
	r.mu.Lock()
	defer r.mu.Unlock()
	lock := r.loadLocks[id]
	if lock == nil {
		lock = &sync.Mutex{}
		r.loadLocks[id] = lock
	}
	return lock
}

func (r *AgyRuntime) newSessionLocked(id, cwd string) *agySession {
	now := agyTimestamp()
	session := &agySession{ID: id, Cwd: cwd, CreatedAt: now, ModifiedAt: now, Epoch: newAgyEpoch(), Tools: map[string]agyToolState{}}
	r.sessions[id] = session
	return session
}

func (r *AgyRuntime) createSession(ctx context.Context, id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	client, err := r.currentClient()
	if err != nil {
		return r.unavailable(id), nil
	}
	created, err := client.NewSession(ctx, cmd.Cwd, nil, "")
	if err != nil {
		return r.errorEnvelope(id, err), nil
	}
	r.mu.Lock()
	session := r.newSessionLocked(created.SessionID, cmd.Cwd)
	// session/new 成功即确认空历史；不需要用历史回放打开同一个会话。
	session.Loaded = true
	r.applySessionOptionsLocked(session, created)
	snapshot := agyPublicSession(session)
	r.mu.Unlock()
	r.emitSessionIndex()
	body, _ := json.Marshal(protocol.PiSessionResult{Session: snapshot})
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

func (r *AgyRuntime) listSessions(ctx context.Context, id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	client, err := r.currentClient()
	if err != nil {
		return r.unavailable(id), nil
	}
	listed, err := client.ListSessions(ctx)
	if err != nil {
		return r.errorEnvelope(id, err), nil
	}
	r.mu.Lock()
	for _, summary := range listed {
		session := r.sessions[summary.SessionID]
		if session == nil {
			cwd := summary.Cwd
			if canonical, ok := r.canonicalCwd(cwd); ok {
				cwd = canonical
			}
			session = r.newSessionLocked(summary.SessionID, cwd)
		}
		if summary.Title != "" {
			session.Title = summary.Title
		}
		session.observeNativeStamp(summary.UpdatedAt)
	}
	requestCwd, requestCanonical, requestOK := cmd.Cwd, "", false
	if requestCwd != "" {
		requestCanonical, requestOK = r.canonicalCwd(requestCwd)
	}
	sessions := make([]protocol.PiSession, 0, len(r.sessions))
	for _, session := range r.sessions {
		if r.deleted[session.ID] {
			continue
		}
		canonical, ok := r.canonicalCwd(session.Cwd)
		if !ok {
			continue
		}
		if requestOK && canonical != requestCanonical {
			continue
		}
		public := agyPublicSession(session)
		// 用请求里的项目路径回写，Cloud 的 piSessionFromSidecar 使用字符串相等
		// 校验；agy 的目录形式可能与项目路径不同（符号链接、/var 与 /private/var）。
		if requestOK {
			public.Cwd = requestCwd
		}
		sessions = append(sessions, public)
	}
	r.mu.Unlock()
	r.emitSessionIndex()
	body, _ := json.Marshal(protocol.PiSessionListResults{Sessions: sessions})
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

func (r *AgyRuntime) getSession(ctx context.Context, id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	session, err := r.ensureSession(cmd.NativeID, cmd.Cwd)
	if err != nil {
		return r.errorEnvelope(id, err), nil
	}
	r.mu.Lock()
	snapshot := agyPublicSession(session)
	r.mu.Unlock()
	r.emitSessionIndex()
	body, _ := json.Marshal(protocol.PiSessionResult{Session: snapshot})
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

func (r *AgyRuntime) closeSession(ctx context.Context, id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	lock := r.loadLock(cmd.NativeID)
	lock.Lock()
	defer lock.Unlock()
	client, clientErr := r.currentClient()
	if clientErr != nil {
		return r.unavailable(id), nil
	}
	if err := client.CloseSession(ctx, cmd.NativeID); err != nil && !acp.IsAuthenticationRequired(err) {
		return r.errorEnvelope(id, err), nil
	}
	r.mu.Lock()
	if session := r.sessions[cmd.NativeID]; session != nil {
		session.Loaded = false
		session.restoredOnClient = false
		session.Busy = false
	}
	r.mu.Unlock()
	r.emitSessionIndex()
	body, _ := json.Marshal(protocol.PiSessionCloseResult{Ok: true, SessionID: cmd.NativeID})
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

func (r *AgyRuntime) deleteSession(ctx context.Context, id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	if client, clientErr := r.currentClient(); clientErr == nil {
		_ = client.CloseSession(ctx, cmd.NativeID)
	}
	r.cancelApprovals(cmd.NativeID)
	r.mu.Lock()
	sessionCwd := cmd.Cwd
	if session := r.sessions[cmd.NativeID]; session != nil && sessionCwd == "" {
		sessionCwd = session.Cwd
	}
	reviewer := r.reviewer
	delete(r.sessions, cmd.NativeID)
	delete(r.loadLocks, cmd.NativeID)
	r.deleted[cmd.NativeID] = true
	r.mu.Unlock()
	if reviewer != nil && r.config.DeviceID != "" && sessionCwd != "" {
		if canonical, ok := r.canonicalCwd(sessionCwd); ok {
			if store, err := reviewer.ApprovalStore(); err == nil && store != nil {
				if _, err := store.DeleteSession(r.config.DeviceID, cmd.NativeID, canonical); err != nil {
					r.logger.Debug("agy approval history cleanup failed", zap.String("session", cmd.NativeID), zap.Error(err))
				}
			}
		}
	}
	r.emitSessionIndex()
	body, _ := json.Marshal(protocol.PiSessionCloseResult{Ok: true, SessionID: cmd.NativeID})
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

func (r *AgyRuntime) chatHistory(ctx context.Context, id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	// Agent 重启后内存里没有会话；读取历史前先向 agent 恢复一次（ADR-0163）。
	session, err := r.ensureSession(cmd.NativeID, cmd.Cwd)
	if err != nil {
		return r.errorEnvelope(id, err), nil
	}
	r.mu.Lock()
	messages := append([]protocol.PiChatMessage{}, session.Messages...)
	cursor := protocol.PiChatCursor{Epoch: session.Epoch, Sequence: session.Sequence}
	status := "idle"
	if session.Busy {
		status = "busy"
	}
	usage := agyContextUsage(session)
	eventID := session.ChatEventID
	for i := range messages {
		messages[i].Tools = append([]protocol.PiToolCall(nil), messages[i].Tools...)
	}
	r.mu.Unlock()
	body, _ := json.Marshal(protocol.PiChatHistoryResult{
		Messages: messages, Cursor: cursor, Status: status, ContextUsage: usage,
		AnchorFound: false, Truncated: false, EventID: eventID, PatchStream: true,
	})
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

func (r *AgyRuntime) chatPrompt(ctx context.Context, id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	if len(cmd.Attachments) > 0 {
		return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, Status: http.StatusNotImplemented, OK: false, Error: "agy backend does not support attachments yet"}, nil
	}
	session, err := r.ensureSession(cmd.NativeID, cmd.Cwd)
	if err != nil {
		return r.errorEnvelope(id, err), nil
	}
	r.mu.Lock()
	if session.Busy {
		r.mu.Unlock()
		return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, Status: http.StatusConflict, OK: false, Error: "session is busy"}, nil
	}
	before := append([]protocol.PiChatMessage(nil), session.Messages...)
	session.Messages = append(session.Messages, protocol.PiChatMessage{
		ID: r.nextMessageIDLocked(), Role: "user", Text: cmd.Prompt, CreatedAt: agyTimestamp(),
	})
	r.trimMessagesLocked(session)
	session.Busy = true
	cleanup := session.clearBeforePrompt
	session.clearBeforePrompt = false
	session.AssistantID = ""
	session.Tools = map[string]agyToolState{}
	turnCtx, cancel := context.WithTimeout(context.Background(), agyTurnTimeout)
	r.cancelTurns[cmd.NativeID] = cancel
	r.publishChatLocked(session, before, false)
	r.mu.Unlock()
	r.emitSessionIndex()

	// ACP 的 session/prompt 会阻塞到整轮结束；这里立即返回并把结果留给事件流，
	// 否则 Cloud 的请求超时会中断长任务。
	client, clientErr := r.currentClient()
	if clientErr != nil {
		cancel()
		return r.unavailable(id), nil
	}
	// 只在用户明确提交新轮次时清理恢复会话的残留任务；打开卡片不能取消任务。
	if cleanup {
		ctx, done := context.WithTimeout(turnCtx, 5*time.Second)
		_ = client.Cancel(ctx, cmd.NativeID)
		done()
	}
	go r.runTurn(client, cmd.NativeID, cmd.Prompt, agyTurnStall, turnCtx, cancel)
	body, _ := json.Marshal(protocol.PiChatPromptResult{Accepted: true})
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

func (r *AgyRuntime) runTurn(client agyClient, sessionID, prompt string, stall time.Duration, turnCtx context.Context, cancel context.CancelFunc) {
	defer cancel()
	finished := make(chan struct{})
	defer close(finished)
	var timedOut atomic.Bool
	// 停摆看门狗：会话仍然 busy 且 LastEmit 超过阈值没有推进时取消。
	// LastEmit 在每次 ACP 更新时刷新，因此有输出的长轮次不会被误杀。
	go func() {
		interval := stall / 2
		if interval > 30*time.Second {
			interval = 30 * time.Second
		}
		if interval < 50*time.Millisecond {
			interval = 50 * time.Millisecond
		}
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-finished:
				return
			case <-ticker.C:
			}
			r.mu.Lock()
			session := r.sessions[sessionID]
			busy := session != nil && session.Busy
			last := time.Time{}
			if session != nil {
				last = session.LastEmit
			}
			// 等待自动审查或用户审批时没有 ACP 更新，但这不是停摆。
			waitingApproval := len(r.reviewCancels[sessionID]) > 0
			if !waitingApproval {
				for _, approval := range r.approvals {
					if approval.session == sessionID {
						waitingApproval = true
						break
					}
				}
			}
			r.mu.Unlock()
			if !busy {
				return
			}
			if waitingApproval {
				continue
			}
			if !last.IsZero() && time.Since(last) >= stall {
				timedOut.Store(true)
				cancelCtx, cancelNow := context.WithTimeout(context.Background(), 10*time.Second)
				_ = client.Cancel(cancelCtx, sessionID)
				cancelNow()
				cancel()
				return
			}
		}
	}()
	result, err := client.Prompt(turnCtx, sessionID, []acp.ContentBlock{{Type: "text", Text: prompt}})
	if timedOut.Load() {
		err = context.DeadlineExceeded
	}
	if err != nil && !errors.Is(err, context.Canceled) {
		// 超时或失败后必须让 agent 结束这一轮，否则下一次 prompt 会排在
		// 永不完成的 turn 后面。
		cancelCtx, cancelNow := context.WithTimeout(context.Background(), 10*time.Second)
		_ = client.Cancel(cancelCtx, sessionID)
		cancelNow()
	}
	r.mu.Lock()
	delete(r.cancelTurns, sessionID)
	session := r.sessions[sessionID]
	if session == nil {
		r.mu.Unlock()
		return
	}
	before := append([]protocol.PiChatMessage(nil), session.Messages...)
	session.Busy = false
	if result != nil && result.Usage != nil {
		session.ContextUsed = result.Usage.TotalTokens
	}
	if err != nil && !errors.Is(err, context.Canceled) {
		// 失败也要留下可见的助手消息，避免消息列表只停在用户提问。
		index := r.assistantIndexLocked(session)
		message := "Antigravity turn failed"
		if errors.Is(err, context.DeadlineExceeded) {
			message = "Antigravity turn timed out"
		}
		session.Messages[index].Error = &protocol.PiChatMessageError{Reason: "error", Message: message}
	}
	r.publishChatLocked(session, before, true)
	r.mu.Unlock()
	r.emitSessionIndex()
	if err != nil && !errors.Is(err, context.Canceled) {
		r.logger.Warn("agy turn failed", zap.String("session", sessionID), zap.Error(err))
	}
}

func (r *AgyRuntime) chatCancel(ctx context.Context, id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	client, clientErr := r.currentClient()
	if clientErr != nil {
		return r.unavailable(id), nil
	}
	// 先取消本地轮次上下文，让 runTurn 立即退出；否则 prompt 会一直挂到看门狗，
	// 用户取消后还会补一条超时错误。
	r.mu.Lock()
	cancelTurn := r.cancelTurns[cmd.NativeID]
	r.mu.Unlock()
	if cancelTurn != nil {
		cancelTurn()
	}
	if err := client.Cancel(ctx, cmd.NativeID); err != nil {
		return r.errorEnvelope(id, err), nil
	}
	r.cancelApprovals(cmd.NativeID)
	body, _ := json.Marshal(protocol.PiChatCancelResult{Canceled: true})
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

func (r *AgyRuntime) chatCompact(ctx context.Context, id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	session, err := r.ensureSession(cmd.NativeID, cmd.Cwd)
	if err != nil {
		return r.errorEnvelope(id, err), nil
	}
	r.mu.Lock()
	if session.Busy {
		r.mu.Unlock()
		return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, Status: http.StatusConflict, OK: false, Error: "session is busy"}, nil
	}
	session.Busy = true
	r.bumpLocked(session)
	turnCtx, cancel := context.WithTimeout(context.Background(), agyTurnTimeout)
	r.cancelTurns[cmd.NativeID] = cancel
	r.mu.Unlock()
	client, clientErr := r.currentClient()
	if clientErr != nil {
		cancel()
		return r.unavailable(id), nil
	}
	go r.runTurn(client, cmd.NativeID, "/compact", agyTurnStall, turnCtx, cancel)
	body, _ := json.Marshal(protocol.PiChatCompactResult{Compacted: true})
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

// initialIndex 在启动后立即同步一次会话目录。Pi 重置会清空 Cloud 快照；
// 这里先推送 Antigravity 的 refs，避免重启后目录暂时缺少 agy 会话。
func (r *AgyRuntime) initialIndex() {
	client, err := r.currentClient()
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	listed, err := client.ListSessions(ctx)
	if err != nil {
		return
	}
	r.mergeListedSessions(listed)
	r.emitSessionIndex()
}

// refreshLoop 定期刷新 Antigravity 的会话目录，让终端里新建的会话也能进入
// Cloud 目录。只有存在事件订阅时才扫描，避免空闲时的额外请求。
func (r *AgyRuntime) refreshLoop() {
	ticker := time.NewTicker(20 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-r.doneCh:
			return
		case <-ticker.C:
		}
		r.mu.Lock()
		client := r.client
		hasSubscribers := len(r.subscribers) > 0
		r.mu.Unlock()
		if client == nil || !hasSubscribers {
			continue
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		listed, err := client.ListSessions(ctx)
		cancel()
		if err != nil {
			continue
		}
		if r.mergeListedSessions(listed) {
			r.emitSessionIndex()
		}
	}
}

// mergeListedSessions 把 agent 列出的会话并入本地状态，返回索引是否变化。
func (r *AgyRuntime) mergeListedSessions(listed []acp.SessionSummary) bool {
	changed := false
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, summary := range listed {
		session := r.sessions[summary.SessionID]
		if session == nil {
			session = r.newSessionLocked(summary.SessionID, summary.Cwd)
			changed = true
		}
		if summary.Title != "" && summary.Title != session.Title {
			session.Title = summary.Title
			changed = true
		}
		if session.observeNativeStamp(summary.UpdatedAt) {
			changed = true
		}
	}
	return changed
}

func (r *AgyRuntime) modelList(ctx context.Context, id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	// 模型选择器可能早于历史请求到达；先加载会话才能拿到完整模型目录。
	if _, err := r.ensureSession(cmd.NativeID, cmd.Cwd); err != nil {
		return r.errorEnvelope(id, err), nil
	}
	models := []protocol.PiModel{}
	current := protocol.PiModelRef{ProviderID: "antigravity", ModelID: "gemini-4-hydrogen", ThinkingLevel: "high"}
	r.mu.Lock()
	if session := r.sessions[cmd.NativeID]; session != nil {
		for _, model := range session.Models {
			models = append(models, protocol.PiModel{
				ProviderID: "antigravity", ProviderName: "Antigravity", ModelID: model.ModelID, Name: model.Name,
			})
		}
		if session.Model != "" {
			current.ModelID = session.Model
		}
		if session.Thought != "" {
			current.ThinkingLevel = session.Thought
		}
	}
	r.mu.Unlock()
	if len(models) == 0 {
		models = append(models, protocol.PiModel{ProviderID: "antigravity", ProviderName: "Antigravity", ModelID: current.ModelID, Name: "Gemini 4 Hydrogen"})
	}
	result := protocol.PiModelListResult{Models: models, Current: &current}
	body, _ := json.Marshal(result)
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

func (r *AgyRuntime) applySessionOptionsLocked(session *agySession, result *acp.NewSessionResult) {
	if result == nil {
		return
	}
	if result.Models != nil {
		session.Model = result.Models.CurrentModelID
		session.Models = append([]acp.ModelInfo(nil), result.Models.AvailableModels...)
	}
	if result.Modes != nil {
		session.Mode = result.Modes.CurrentModeID
	}
	for _, option := range result.ConfigOptions {
		switch option.ID {
		case "model":
			session.Model = option.CurrentValue
			models := make([]acp.ModelInfo, 0, len(option.Options))
			for _, value := range option.Options {
				models = append(models, acp.ModelInfo{ModelID: value.Value, Name: value.Name})
			}
			if len(models) > 0 {
				session.Models = models
			}
		case "thought_level":
			session.Thought = option.CurrentValue
			thoughts := make([]string, 0, len(option.Options))
			for _, value := range option.Options {
				thoughts = append(thoughts, value.Value)
			}
			if len(thoughts) > 0 {
				session.Thoughts = thoughts
			}
		}
	}
}

func (r *AgyRuntime) modelSet(ctx context.Context, id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	modelID := cmd.ModelID
	// Antigravity 没有 off / minimal 档位；把它们收敛到 low，避免生成
	// 不存在的模型变体（ADR-0165）。
	level := cmd.ThinkingLevel
	if level == "off" || level == "minimal" {
		level = "low"
	}
	if level != "" {
		modelID = cmd.ModelID + "-" + level
	}
	client, clientErr := r.currentClient()
	if clientErr != nil {
		return r.unavailable(id), nil
	}
	if err := client.SetModel(ctx, cmd.NativeID, modelID); err != nil {
		return r.errorEnvelope(id, err), nil
	}
	r.mu.Lock()
	if session := r.sessions[cmd.NativeID]; session != nil {
		session.Model = cmd.ModelID
		session.Thought = cmd.ThinkingLevel
	}
	r.mu.Unlock()
	body, _ := json.Marshal(protocol.PiModelSetResult{Model: protocol.PiModelRef{ProviderID: "antigravity", ModelID: cmd.ModelID, ThinkingLevel: cmd.ThinkingLevel}})
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

func (r *AgyRuntime) approvalList(id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	r.mu.Lock()
	approvals := make([]protocol.PiApproval, 0)
	for _, pending := range r.approvals {
		if pending.session == cmd.NativeID {
			approvals = append(approvals, pending.approval)
		}
	}
	session := r.sessions[cmd.NativeID]
	cursor := protocol.PiApprovalCursor{Epoch: newAgyEpoch(), Sequence: 1}
	if session != nil {
		cursor = protocol.PiApprovalCursor{Epoch: session.Epoch, Sequence: session.Sequence + 1}
	}
	r.mu.Unlock()
	result := protocol.PiApprovalListResult{Approvals: approvals, Cursor: cursor}
	if err := result.Validate(cmd.NativeID); err != nil {
		return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, Status: http.StatusInternalServerError, OK: false, Error: "approval snapshot invalid"}, nil
	}
	body, _ := json.Marshal(result)
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

func (r *AgyRuntime) approvalRespond(id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	r.mu.Lock()
	pending := r.approvals[cmd.ApprovalID]
	if pending == nil || pending.session != cmd.NativeID {
		r.mu.Unlock()
		return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, Status: http.StatusNotFound, OK: false, Error: "approval not found"}, nil
	}
	delete(r.approvals, cmd.ApprovalID)
	r.mu.Unlock()

	wantKind := "allow_once"
	if cmd.Decision == protocol.PiApprovalDecisionReject {
		wantKind = "reject_once"
	}
	optionID := agyPermissionOptionID(pending.options, wantKind)
	response := acp.PermissionResponse{Outcome: acp.PermissionOutcome{Outcome: "cancelled"}}
	if optionID != "" {
		response.Outcome = acp.PermissionOutcome{Outcome: "selected", OptionID: optionID}
	}
	select {
	case pending.outcome <- agyApprovalResolution{response: response, decision: cmd.Decision}:
	default:
	}
	result := protocol.PiApprovalRespondResult{Ok: true, ApprovalID: cmd.ApprovalID}
	body, _ := json.Marshal(result)
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

func (r *AgyRuntime) approvalHistory(id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	r.mu.Lock()
	reviewer := r.reviewer
	r.mu.Unlock()
	if reviewer != nil && r.config.DeviceID != "" && cmd.Cwd != "" {
		if store, err := reviewer.ApprovalStore(); err == nil && store != nil {
			history, err := store.ListHistory(r.config.DeviceID, cmd.NativeID, cmd.Cwd, cmd.Offset, cmd.Limit)
			if err != nil {
				return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, Status: http.StatusInternalServerError, OK: false, Error: "approval history failed"}, nil
			}
			body, _ := json.Marshal(history)
			return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
		}
	}
	history := protocol.PiApprovalHistoryResult{Items: []protocol.PiApprovalHistoryItem{}, Offset: cmd.Offset, Total: cmd.Offset}
	body, _ := json.Marshal(history)
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

func (r *AgyRuntime) approvalClear(id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	r.cancelApprovals(cmd.NativeID)
	body, _ := json.Marshal(protocol.PiApprovalClearResult{Cleared: true})
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

func (r *AgyRuntime) errorEnvelope(id string, err error) protocol.Envelope {
	status := http.StatusBadGateway
	if acp.IsAuthenticationRequired(err) {
		status = http.StatusUnauthorized
	}
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, Status: status, OK: false, Error: "agy request failed"}
}

func (r *AgyRuntime) nextMessageIDLocked() string {
	r.nextMsg++
	return fmt.Sprintf("pim_agy_%d", r.nextMsg)
}

func (r *AgyRuntime) bumpLocked(session *agySession) {
	session.Sequence++
	if session.Sequence == 0 {
		session.Sequence = 1
	}
	session.LastEmit = time.Now()
	session.ModifiedAt = session.LastEmit.UTC().Format(time.RFC3339Nano)
}

func newAgyEpoch() string {
	buffer := make([]byte, 10)
	if _, err := rand.Read(buffer); err != nil {
		return "agy0000000000000000"
	}
	return "agy" + hex.EncodeToString(buffer)
}

func agyTimestamp() string {
	return time.Now().UTC().Format(time.RFC3339Nano)
}

func agyPublicSession(session *agySession) protocol.PiSession {
	messageCount := len(session.Messages)
	if messageCount > protocol.MaxPiMessageCount {
		messageCount = protocol.MaxPiMessageCount
	}
	createdAt, modifiedAt := session.CreatedAt, session.ModifiedAt
	if createdAt == "" {
		createdAt = agyTimestamp()
	}
	if modifiedAt == "" {
		modifiedAt = createdAt
	}
	return protocol.PiSession{
		NativeID: session.ID, Backend: protocol.BackendAgy, Cwd: session.Cwd,
		Title: session.Title, MessageCount: messageCount,
		CreatedAt: createdAt, ModifiedAt: modifiedAt,
		Persisted: true, Active: session.Loaded,
		Commands: append([]protocol.PiCommand(nil), session.Commands...),
	}
}

func agyContextUsage(session *agySession) *protocol.PiContextUsage {
	if session.ContextSize <= 0 {
		return nil
	}
	used := session.ContextUsed
	return &protocol.PiContextUsage{Tokens: &used, ContextWindow: session.ContextSize}
}
