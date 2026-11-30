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
	"unicode/utf8"

	"code-mirror/apps/agent/internal/codexrpc"
	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

// CodexState 描述 Codex App Server 后端运行状态，与 Pi/Agy 保持一致（ADR-0172）。
type CodexState string

const (
	CodexStateStopped       CodexState = "stopped"
	CodexStateStarting      CodexState = "starting"
	CodexStateReady         CodexState = "ready"
	CodexStateUnhealthy     CodexState = "unhealthy"
	CodexStateNotConfigured CodexState = "not_configured"
)

var codexTurnStall = 5 * time.Minute

const (
	codexReadyTimeout  = 30 * time.Second
	codexApprovalLimit = 30 * time.Minute
	codexMaxMessages   = protocol.MaxPiHistoryMessages
)

// CodexStatus 是桌面端健康页与状态接口返回的快照。
type CodexStatus struct {
	State      CodexState `json:"state"`
	Version    string     `json:"version,omitempty"`
	PID        int        `json:"pid,omitempty"`
	Configured bool       `json:"configured"`
	Tier       string     `json:"tier,omitempty"`
	Error      string     `json:"error,omitempty"`
}

// CodexCapabilities 声明 Codex 后端支持的操作能力。
type CodexCapabilities struct {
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

type codexClient interface {
	Initialize(ctx context.Context, info codexrpc.ClientInfo) (*codexrpc.InitializeResult, error)
	AccountRead(ctx context.Context) (*codexrpc.AccountReadResult, error)
	ListModels(ctx context.Context) ([]codexrpc.Model, error)
	ListSkills(ctx context.Context, cwd string) ([]codexrpc.Skill, error)
	ListThreads(ctx context.Context, cwd string) ([]codexrpc.Thread, error)
	ConfiguredMCPServers(ctx context.Context, cwd string) ([]string, error)
	StartThread(ctx context.Context, params codexrpc.ThreadStartParams) (*codexrpc.ThreadStartResult, error)
	ResumeThread(ctx context.Context, params codexrpc.ThreadResumeParams) (*codexrpc.ThreadResumeResult, error)
	ReadThread(ctx context.Context, threadID string, includeTurns bool) (*codexrpc.Thread, error)
	ForkThread(ctx context.Context, params codexrpc.ThreadForkParams) (*codexrpc.ThreadForkResult, error)
	UnsubscribeThread(ctx context.Context, threadID string) error
	DeleteThread(ctx context.Context, threadID string) error
	ArchiveThread(ctx context.Context, threadID string) error
	SetThreadName(ctx context.Context, threadID, name string) error
	CompactThread(ctx context.Context, threadID string) error
	StartTurn(ctx context.Context, params codexrpc.TurnStartParams) (*codexrpc.TurnStartResult, error)
	InterruptTurn(ctx context.Context, threadID, turnID string) error
	Close() error
	SetHandlers(onRequest codexrpc.RequestHandler, onNotification codexrpc.NotificationHandler)
	OnExit(func(error))
	PID() int
	Done() <-chan struct{}
}

type codexToolState struct {
	messageID string
	index     int
}

type codexTurnAnchor struct {
	TurnID     string
	PrevTurnID string
	Text       string
}

type codexSession struct {
	ID                string
	Cwd               string
	Title             string
	Named             bool
	naming            bool
	CreatedAt         string
	ModifiedAt        string
	Messages          []protocol.PiChatMessage
	Tools             map[string]codexToolState
	ToolOutputs       map[string]string
	StreamedItems     map[string]bool
	MessageTurns      map[string]codexTurnAnchor
	Busy              bool
	Loaded            bool
	Resumed           bool
	ActiveTurnID      string
	LastTurnID        string
	PendingPrevTurnID string
	Model             string
	Effort            string
	Commands          []protocol.PiCommand
	PlanMessage       string
	ContextUsed       int64
	ContextSize       int64
	Epoch             string
	Sequence          uint64
	ChatEventID       uint64
	AssistantID       string
	LastEmit          time.Time
	tempFiles         []string
	cancelWatchdog    context.CancelFunc
}

type codexApprovalResolution struct {
	decision string
	note     string
	answers  map[string][]string
	canceled bool
}

type codexPendingApproval struct {
	approval protocol.PiApproval
	outcome  chan codexApprovalResolution
	session  string
}

type codexSubscriber struct {
	token  uint64
	events chan protocol.Envelope
}

// CodexRuntime 监督单个 `codex app-server --stdio` 子进程并对外提供统一编码后端接口（ADR-0172）。
type CodexRuntime struct {
	config      Config
	logger      *zap.Logger
	piNotify    *PiNotifyEmitter
	workspace   []string
	workspaceOK bool
	tempDir     string

	newClient func(ctx context.Context) (codexClient, error)

	mu               sync.Mutex
	client           codexClient
	state            CodexState
	version          string
	tier             string
	lastErr          error
	models           []codexrpc.Model
	sessions         map[string]*codexSession
	deleted          map[string]bool
	loadLocks        map[string]*sync.Mutex
	approvals        map[string]*codexPendingApproval
	reviewCancels    map[string]map[string]context.CancelFunc
	reviewer         agyApprovalReviewer
	subscribers      map[string]*codexSubscriber
	chatJournal      []codexChatJournalEntry
	chatJournalBytes int
	titleThreads     map[string]*codexTitleThread
	nextSub          uint64
	indexEpoch       string
	indexSeq         uint64
	msgSeq           atomic.Uint64
	stopped          bool
	doneCh           chan struct{}
}

func NewCodexRuntime(config Config, logger *zap.Logger, piNotify *PiNotifyEmitter) *CodexRuntime {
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
		if evaluated, evalErr := filepath.EvalSymlinks(resolved); evalErr == nil {
			resolved = evaluated
		}
		roots = append(roots, resolved)
	}
	return &CodexRuntime{
		config:        config,
		logger:        logger,
		piNotify:      piNotify,
		workspace:     roots,
		workspaceOK:   ok,
		state:         CodexStateStopped,
		sessions:      map[string]*codexSession{},
		deleted:       map[string]bool{},
		loadLocks:     map[string]*sync.Mutex{},
		approvals:     map[string]*codexPendingApproval{},
		reviewCancels: map[string]map[string]context.CancelFunc{},
		subscribers:   map[string]*codexSubscriber{},
		titleThreads:  map[string]*codexTitleThread{},
		indexEpoch:    newAgyEpoch(),
		doneCh:        make(chan struct{}),
	}
}

func (r *CodexRuntime) SetApprovalReviewer(reviewer agyApprovalReviewer) {
	r.mu.Lock()
	r.reviewer = reviewer
	r.mu.Unlock()
}

func (r *CodexRuntime) binaryPath() string {
	if path := strings.TrimSpace(r.config.CodexBinaryPath); path != "" {
		return path
	}
	found, err := exec.LookPath("codex")
	if err != nil {
		return ""
	}
	return found
}

func (r *CodexRuntime) sandboxMode() string {
	switch strings.TrimSpace(r.config.CodexSandbox) {
	case "read-only":
		return "read-only"
	case "danger-full-access":
		return "danger-full-access"
	default:
		return "workspace-write"
	}
}

// Start 启动 Codex App Server 子进程、握手并检查登录态和模型目录。
func (r *CodexRuntime) Start(ctx context.Context) error {
	r.mu.Lock()
	if r.stopped {
		r.mu.Unlock()
		return errors.New("codex runtime stopped")
	}
	if r.state == CodexStateReady && r.client != nil {
		r.mu.Unlock()
		return nil
	}
	r.state = CodexStateStarting
	r.lastErr = nil
	r.mu.Unlock()

	if r.newClient == nil {
		path := r.binaryPath()
		if path == "" {
			r.mu.Lock()
			r.state = CodexStateNotConfigured
			r.lastErr = errors.New("codex binary not found in PATH")
			r.mu.Unlock()
			return nil
		}
		if ver := readCodexVersion(path); ver != "" {
			r.mu.Lock()
			r.version = ver
			r.mu.Unlock()
		}
	}

	startCtx, cancel := context.WithTimeout(ctx, codexReadyTimeout)
	defer cancel()

	client, err := r.openClient(startCtx)
	if err != nil {
		r.setUnhealthy(err)
		return err
	}
	client.SetHandlers(r.handleServerRequest, r.handleNotification)

	initRes, err := client.Initialize(startCtx, codexrpc.ClientInfo{Name: "code-mirror-agent", Version: Version})
	if err != nil {
		_ = client.Close()
		r.setUnhealthy(err)
		return err
	}
	if r.version == "" && initRes != nil && initRes.UserAgent != "" {
		r.mu.Lock()
		r.version = extractCodexVersionFromUA(initRes.UserAgent)
		r.mu.Unlock()
	}

	tier := ""
	if acc, accErr := client.AccountRead(startCtx); accErr == nil && acc != nil {
		if acc.RequiresOpenaiAuth && acc.Account == nil {
			_ = client.Close()
			authErr := errors.New("codex is not signed in; run codex login")
			r.setUnhealthy(authErr)
			return authErr
		}
		if acc.Account != nil {
			tier = acc.Account.Type
			if acc.Account.PlanType != "" {
				tier = acc.Account.Type + " · " + acc.Account.PlanType
			}
		}
	}

	models, _ := client.ListModels(startCtx)

	r.mu.Lock()
	if r.stopped {
		r.mu.Unlock()
		_ = client.Close()
		return errors.New("codex runtime stopped")
	}
	r.client = client
	r.tier = tier
	if len(models) > 0 {
		r.models = models
	}
	r.state = CodexStateReady
	r.lastErr = nil
	r.mu.Unlock()

	client.OnExit(r.handleExit)
	go r.initialIndex()
	go r.refreshLoop()
	return nil
}

func (r *CodexRuntime) openClient(ctx context.Context) (codexClient, error) {
	if r.newClient != nil {
		return r.newClient(ctx)
	}
	path := r.binaryPath()
	if path == "" {
		return nil, errors.New("codex binary not found in PATH")
	}
	return codexrpc.Start(codexrpc.Options{
		BinaryPath:     path,
		Args:           []string{"app-server", "--stdio"},
		WorkDir:        agyWorkDir(r.workspace),
		Env:            os.Environ(),
		OnRequest:      r.handleServerRequest,
		OnNotification: r.handleNotification,
	})
}

func (r *CodexRuntime) setUnhealthy(err error) {
	r.mu.Lock()
	r.state = CodexStateUnhealthy
	r.lastErr = err
	r.mu.Unlock()
}

func (r *CodexRuntime) handleExit(err error) {
	r.mu.Lock()
	if r.stopped {
		r.mu.Unlock()
		return
	}
	r.state = CodexStateUnhealthy
	r.lastErr = err
	client := r.client
	r.client = nil
	r.cancelAllReviewsLocked()
	var cleanupPaths []string
	for _, s := range r.sessions {
		if s.cancelWatchdog != nil {
			s.cancelWatchdog()
			s.cancelWatchdog = nil
		}
		s.Busy = false
		s.Resumed = false
		cleanupPaths = append(cleanupPaths, s.tempFiles...)
		s.tempFiles = nil
	}
	for id, pending := range r.approvals {
		select {
		case pending.outcome <- codexApprovalResolution{canceled: true}:
		default:
		}
		delete(r.approvals, id)
	}
	r.mu.Unlock()
	removeCodexTempFiles(cleanupPaths)
	if client != nil {
		_ = client.Close()
	}
	r.logger.Warn("codex backend exited", zap.Error(err))
}

func (r *CodexRuntime) Stop() {
	r.mu.Lock()
	if r.stopped {
		r.mu.Unlock()
		return
	}
	r.stopped = true
	close(r.doneCh)
	client := r.client
	r.client = nil
	r.state = CodexStateStopped
	r.cancelAllReviewsLocked()
	var cleanupPaths []string
	for _, s := range r.sessions {
		if s.cancelWatchdog != nil {
			s.cancelWatchdog()
			s.cancelWatchdog = nil
		}
		cleanupPaths = append(cleanupPaths, s.tempFiles...)
		s.tempFiles = nil
	}
	tempDir := r.tempDir
	r.tempDir = ""
	for id, pending := range r.approvals {
		select {
		case pending.outcome <- codexApprovalResolution{canceled: true}:
		default:
		}
		delete(r.approvals, id)
	}
	r.sessions = map[string]*codexSession{}
	r.chatJournal = nil
	r.chatJournalBytes = 0
	subscribers := make([]*codexSubscriber, 0, len(r.subscribers))
	for _, sub := range r.subscribers {
		subscribers = append(subscribers, sub)
	}
	r.subscribers = map[string]*codexSubscriber{}
	r.mu.Unlock()

	removeCodexTempFiles(cleanupPaths)
	if tempDir != "" {
		_ = os.RemoveAll(tempDir)
	}
	for _, sub := range subscribers {
		close(sub.events)
	}
	if client != nil {
		_ = client.Close()
	}
}

func (r *CodexRuntime) Status() CodexStatus {
	r.mu.Lock()
	defer r.mu.Unlock()
	status := CodexStatus{
		State:      r.state,
		Configured: r.newClient != nil || r.binaryPath() != "",
		Version:    r.version,
		Tier:       r.tier,
	}
	if r.client != nil {
		status.PID = r.client.PID()
	}
	if r.lastErr != nil {
		status.Error = r.lastErr.Error()
	}
	return status
}

func (r *CodexRuntime) Capabilities() CodexCapabilities {
	status := r.Status()
	ready := status.State == CodexStateReady
	return CodexCapabilities{
		Health:          true,
		Chat:            ready,
		Events:          ready,
		Direct:          ready,
		ModelCatalog:    ready,
		ModelSelection:  ready,
		ModelInvocation: ready,
		ToolApprovals:   ready,
		Projects:        ready,
		SessionCatalog:  ready,
		SessionCreate:   ready,
		SessionClose:    ready,
		MultiProject:    ready,
		SessionFork:     ready,
		SessionClone:    ready,
		SessionDelete:   ready,
		Backend:         protocol.BackendCodex,
		Version:         status.Version,
	}
}

func (r *CodexRuntime) Handle(ctx context.Context, request protocol.Envelope) (protocol.Envelope, error) {
	if request.Method != http.MethodPost || request.Path != "/cm/coding-agent" {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusNotFound, OK: false, Error: "unknown codex path"}, nil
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
	if protocol.NormalizeBackend(cmd.Backend) != protocol.BackendCodex {
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: "unsupported backend"}, nil
	}
	if r.Status().State != CodexStateReady {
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
	case protocol.PiOpSessionFork:
		return r.forkSession(ctx, request.ID, cmd)
	case protocol.PiOpSessionClone:
		return r.cloneSession(ctx, request.ID, cmd)
	case protocol.PiOpSessionNameRegenerate:
		return r.getSession(ctx, request.ID, cmd)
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
	case protocol.PiOpApprovalHistory:
		return r.approvalHistory(request.ID, cmd)
	default:
		return protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: "unknown operation"}, nil
	}
}

func (r *CodexRuntime) canonicalCwd(cwd string) (string, bool) {
	if !r.workspaceOK {
		return "", false
	}
	return canonicalizeContained(cwd, r.workspace)
}

func (r *CodexRuntime) currentClient() (codexClient, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.stopped || r.state != CodexStateReady || r.client == nil {
		return nil, errors.New("codex backend is not available")
	}
	return r.client, nil
}

func (r *CodexRuntime) loadLock(id string) *sync.Mutex {
	r.mu.Lock()
	defer r.mu.Unlock()
	lock := r.loadLocks[id]
	if lock == nil {
		lock = &sync.Mutex{}
		r.loadLocks[id] = lock
	}
	return lock
}

func (r *CodexRuntime) newSessionLocked(id, cwd string) *codexSession {
	now := agyTimestamp()
	s := &codexSession{
		ID:            id,
		Cwd:           cwd,
		CreatedAt:     now,
		ModifiedAt:    now,
		Tools:         map[string]codexToolState{},
		ToolOutputs:   map[string]string{},
		StreamedItems: map[string]bool{},
		MessageTurns:  map[string]codexTurnAnchor{},
		Epoch:         newAgyEpoch(),
		LastEmit:      time.Now(),
	}
	r.sessions[id] = s
	return s
}

func (r *CodexRuntime) ensureSession(ctx context.Context, id, cwd string) (*codexSession, error) {
	lock := r.loadLock(id)
	lock.Lock()
	defer lock.Unlock()

	r.mu.Lock()
	if r.deleted[id] {
		r.mu.Unlock()
		return nil, errors.New("session was deleted")
	}
	if s := r.sessions[id]; s != nil && s.Loaded {
		r.mu.Unlock()
		return s, nil
	}
	r.mu.Unlock()

	client, err := r.currentClient()
	if err != nil {
		return nil, err
	}
	readCtx, cancel := context.WithTimeout(ctx, codexReadyTimeout)
	defer cancel()

	thread, err := client.ReadThread(readCtx, id, true)
	if err != nil {
		return nil, err
	}
	skills, _ := client.ListSkills(readCtx, cwd)

	r.mu.Lock()
	if r.deleted[id] || r.stopped {
		r.mu.Unlock()
		return nil, errors.New("codex session no longer current")
	}
	s := r.sessions[id]
	if s == nil {
		resolvedCwd := cwd
		if thread.Cwd != "" {
			if canonical, ok := r.canonicalCwd(thread.Cwd); ok {
				resolvedCwd = canonical
			}
		}
		s = r.newSessionLocked(id, resolvedCwd)
	}
	r.hydrateThreadLocked(s, thread)
	if len(skills) > 0 {
		s.Commands = codexSkillsToCommands(skills)
	}
	r.mu.Unlock()
	return s, nil
}

func (r *CodexRuntime) ensureResumed(ctx context.Context, client codexClient, s *codexSession) error {
	r.mu.Lock()
	resumed := s.Resumed
	model := s.Model
	cwd := s.Cwd
	id := s.ID
	r.mu.Unlock()
	if resumed {
		return nil
	}
	res, err := client.ResumeThread(ctx, codexrpc.ThreadResumeParams{
		ThreadID:          id,
		Cwd:               cwd,
		Model:             model,
		ApprovalPolicy:    "on-request",
		ApprovalsReviewer: "user",
		Sandbox:           r.sandboxMode(),
		ExcludeTurns:      true,
	})
	if err != nil {
		return err
	}
	r.mu.Lock()
	s.Resumed = true
	if res != nil {
		if res.Model != "" && s.Model == "" {
			s.Model = res.Model
		}
		if res.ReasoningEffort != "" && s.Effort == "" {
			s.Effort = res.ReasoningEffort
		}
	}
	r.mu.Unlock()
	return nil
}

func (r *CodexRuntime) createSession(ctx context.Context, id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	client, err := r.currentClient()
	if err != nil {
		return r.unavailable(id), nil
	}
	res, err := client.StartThread(ctx, codexrpc.ThreadStartParams{
		Cwd:               cmd.Cwd,
		ApprovalPolicy:    "on-request",
		ApprovalsReviewer: "user",
		Sandbox:           r.sandboxMode(),
	})
	if err != nil {
		return r.errorEnvelope(id, err), nil
	}
	if cmd.Title != "" {
		_ = client.SetThreadName(ctx, res.Thread.ID, cmd.Title)
	}
	skills, _ := client.ListSkills(ctx, cmd.Cwd)

	r.mu.Lock()
	delete(r.deleted, res.Thread.ID)
	s := r.newSessionLocked(res.Thread.ID, cmd.Cwd)
	s.Title = sanitizeTitle(cmd.Title)
	s.Named = s.Title != ""
	s.Model = res.Model
	if s.Model == "" {
		s.Model = res.Thread.Model
	}
	s.Effort = res.ReasoningEffort
	if s.Effort == "" {
		s.Effort = res.Thread.ReasoningEffort
	}
	s.Loaded = true
	s.Resumed = true
	if len(skills) > 0 {
		s.Commands = codexSkillsToCommands(skills)
	}
	snapshot := codexPublicSession(s)
	r.mu.Unlock()

	r.emitSessionIndex()
	body, _ := json.Marshal(protocol.PiSessionResult{Session: snapshot})
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

func (r *CodexRuntime) listSessions(ctx context.Context, id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	client, err := r.currentClient()
	if err != nil {
		return r.unavailable(id), nil
	}
	listed, err := client.ListThreads(ctx, "")
	if err != nil {
		return r.errorEnvelope(id, err), nil
	}
	r.mergeListedThreads(listed)

	requestCwd, requestCanonical, requestOK := cmd.Cwd, "", false
	if requestCwd != "" {
		requestCanonical, requestOK = r.canonicalCwd(requestCwd)
	}

	r.mu.Lock()
	sessions := make([]protocol.PiSession, 0, len(r.sessions))
	for _, s := range r.sessions {
		if r.deleted[s.ID] {
			continue
		}
		canonical, ok := r.canonicalCwd(s.Cwd)
		if !ok {
			continue
		}
		if requestOK && canonical != requestCanonical {
			continue
		}
		public := codexPublicSession(s)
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

func (r *CodexRuntime) getSession(ctx context.Context, id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	s, err := r.ensureSession(ctx, cmd.NativeID, cmd.Cwd)
	if err != nil {
		return r.errorEnvelope(id, err), nil
	}
	r.mu.Lock()
	snapshot := codexPublicSession(s)
	r.mu.Unlock()
	r.emitSessionIndex()
	body, _ := json.Marshal(protocol.PiSessionResult{Session: snapshot})
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

func (r *CodexRuntime) closeSession(ctx context.Context, id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	lock := r.loadLock(cmd.NativeID)
	lock.Lock()
	defer lock.Unlock()

	client, err := r.currentClient()
	if err != nil {
		return r.unavailable(id), nil
	}
	_ = client.UnsubscribeThread(ctx, cmd.NativeID)

	r.mu.Lock()
	if s := r.sessions[cmd.NativeID]; s != nil {
		s.Loaded = false
		s.Resumed = false
		s.Busy = false
	}
	r.mu.Unlock()
	r.emitSessionIndex()
	body, _ := json.Marshal(protocol.PiSessionCloseResult{Ok: true, SessionID: cmd.NativeID})
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

func (r *CodexRuntime) deleteSession(ctx context.Context, id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	r.cancelApprovals(cmd.NativeID)
	if client, err := r.currentClient(); err == nil {
		// 优先调用原生 thread/delete 真正删除本地线程；老版本不支持时降级归档。
		if delErr := client.DeleteThread(ctx, cmd.NativeID); delErr != nil {
			_ = client.ArchiveThread(ctx, cmd.NativeID)
		}
	}
	r.mu.Lock()
	sessionCwd := cmd.Cwd
	var cleanupPaths []string
	if s := r.sessions[cmd.NativeID]; s != nil {
		if sessionCwd == "" {
			sessionCwd = s.Cwd
		}
		if s.cancelWatchdog != nil {
			s.cancelWatchdog()
			s.cancelWatchdog = nil
		}
		cleanupPaths = append(cleanupPaths, s.tempFiles...)
	}
	reviewer := r.reviewer
	delete(r.sessions, cmd.NativeID)
	delete(r.loadLocks, cmd.NativeID)
	r.deleted[cmd.NativeID] = true
	r.mu.Unlock()

	removeCodexTempFiles(cleanupPaths)
	if reviewer != nil && r.config.DeviceID != "" && sessionCwd != "" {
		if canonical, ok := r.canonicalCwd(sessionCwd); ok {
			if store, err := reviewer.ApprovalStore(); err == nil && store != nil {
				_, _ = store.DeleteSession(r.config.DeviceID, cmd.NativeID, canonical)
			}
		}
	}
	r.emitSessionIndex()
	body, _ := json.Marshal(protocol.PiSessionCloseResult{Ok: true, SessionID: cmd.NativeID})
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

// forkSession 在指定用户消息处创建分支：有前序 turn 时调用 thread/fork(lastTurnId)，
// 第一条用户消息则新建空白线程并把该消息正文交还给前端输入框（ADR-0172）。
func (r *CodexRuntime) forkSession(ctx context.Context, id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	source, err := r.ensureSession(ctx, cmd.NativeID, cmd.Cwd)
	if err != nil {
		return r.errorEnvelope(id, err), nil
	}
	r.mu.Lock()
	if source.Busy {
		r.mu.Unlock()
		return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, Status: http.StatusConflict, OK: false, Error: "session is busy"}, nil
	}
	anchor, ok := source.MessageTurns[cmd.MessageID]
	sourceModel := source.Model
	sourceEffort := source.Effort
	sourceCwd := source.Cwd
	sourceSkills := append([]protocol.PiCommand(nil), source.Commands...)
	r.mu.Unlock()
	if !ok {
		return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: "message cannot be forked"}, nil
	}

	client, err := r.currentClient()
	if err != nil {
		return r.unavailable(id), nil
	}

	var forkedSession *codexSession
	if anchor.PrevTurnID != "" {
		lastTurn := anchor.PrevTurnID
		res, err := client.ForkThread(ctx, codexrpc.ThreadForkParams{
			ThreadID:          cmd.NativeID,
			LastTurnID:        &lastTurn,
			Cwd:               sourceCwd,
			Model:             sourceModel,
			ApprovalPolicy:    "on-request",
			ApprovalsReviewer: "user",
			Sandbox:           r.sandboxMode(),
		})
		if err != nil {
			return r.errorEnvelope(id, err), nil
		}
		r.mu.Lock()
		delete(r.deleted, res.Thread.ID)
		forkedSession = r.newSessionLocked(res.Thread.ID, sourceCwd)
		r.hydrateThreadLocked(forkedSession, &res.Thread)
		if res.Model != "" {
			forkedSession.Model = res.Model
		}
		if res.ReasoningEffort != "" {
			forkedSession.Effort = res.ReasoningEffort
		}
		forkedSession.Resumed = true
		forkedSession.Commands = sourceSkills
		snapshot := codexPublicSession(forkedSession)
		r.mu.Unlock()
		r.emitSessionIndex()
		body, _ := json.Marshal(protocol.PiSessionForkResult{Session: snapshot, Text: anchor.Text})
		return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
	}

	// 从首条用户消息分叉时没有前序 turn，新建同配置空白线程并回填原文。
	res, err := client.StartThread(ctx, codexrpc.ThreadStartParams{
		Cwd:               sourceCwd,
		Model:             sourceModel,
		ApprovalPolicy:    "on-request",
		ApprovalsReviewer: "user",
		Sandbox:           r.sandboxMode(),
	})
	if err != nil {
		return r.errorEnvelope(id, err), nil
	}
	r.mu.Lock()
	delete(r.deleted, res.Thread.ID)
	forkedSession = r.newSessionLocked(res.Thread.ID, sourceCwd)
	forkedSession.Model = res.Model
	if forkedSession.Model == "" {
		forkedSession.Model = sourceModel
	}
	forkedSession.Effort = sourceEffort
	forkedSession.Loaded = true
	forkedSession.Resumed = true
	forkedSession.Commands = sourceSkills
	snapshot := codexPublicSession(forkedSession)
	r.mu.Unlock()
	r.emitSessionIndex()
	body, _ := json.Marshal(protocol.PiSessionForkResult{Session: snapshot, Text: anchor.Text})
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

// cloneSession 复制完整会话历史（调用不带 lastTurnId 的 thread/fork）。
func (r *CodexRuntime) cloneSession(ctx context.Context, id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	source, err := r.ensureSession(ctx, cmd.NativeID, cmd.Cwd)
	if err != nil {
		return r.errorEnvelope(id, err), nil
	}
	r.mu.Lock()
	if source.Busy {
		r.mu.Unlock()
		return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, Status: http.StatusConflict, OK: false, Error: "session is busy"}, nil
	}
	sourceModel := source.Model
	sourceCwd := source.Cwd
	sourceSkills := append([]protocol.PiCommand(nil), source.Commands...)
	r.mu.Unlock()

	client, err := r.currentClient()
	if err != nil {
		return r.unavailable(id), nil
	}
	res, err := client.ForkThread(ctx, codexrpc.ThreadForkParams{
		ThreadID:          cmd.NativeID,
		Cwd:               sourceCwd,
		Model:             sourceModel,
		ApprovalPolicy:    "on-request",
		ApprovalsReviewer: "user",
		Sandbox:           r.sandboxMode(),
	})
	if err != nil {
		return r.errorEnvelope(id, err), nil
	}
	r.mu.Lock()
	delete(r.deleted, res.Thread.ID)
	cloned := r.newSessionLocked(res.Thread.ID, sourceCwd)
	r.hydrateThreadLocked(cloned, &res.Thread)
	if res.Model != "" {
		cloned.Model = res.Model
	}
	if res.ReasoningEffort != "" {
		cloned.Effort = res.ReasoningEffort
	}
	cloned.Resumed = true
	cloned.Commands = sourceSkills
	snapshot := codexPublicSession(cloned)
	r.mu.Unlock()
	r.emitSessionIndex()
	body, _ := json.Marshal(protocol.PiSessionResult{Session: snapshot})
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

func (r *CodexRuntime) chatHistory(ctx context.Context, id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	s, err := r.ensureSession(ctx, cmd.NativeID, cmd.Cwd)
	if err != nil {
		return r.errorEnvelope(id, err), nil
	}
	r.mu.Lock()
	messages := cloneCodexMessages(s.Messages)
	for i := range messages {
		messages[i].Tools = append([]protocol.PiToolCall(nil), messages[i].Tools...)
	}
	cursor := protocol.PiChatCursor{Epoch: s.Epoch, Sequence: s.Sequence}
	status := "idle"
	if s.Busy {
		status = "busy"
	}
	usage := codexContextUsage(s)
	eventID := s.ChatEventID
	r.mu.Unlock()

	body, _ := json.Marshal(protocol.PiChatHistoryResult{
		Messages: messages, Cursor: cursor, Status: status, ContextUsage: usage,
		AnchorFound: false, Truncated: false, EventID: eventID, PatchStream: true,
	})
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

func (r *CodexRuntime) chatPrompt(ctx context.Context, id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	s, err := r.ensureSession(ctx, cmd.NativeID, cmd.Cwd)
	if err != nil {
		return r.errorEnvelope(id, err), nil
	}
	client, err := r.currentClient()
	if err != nil {
		return r.unavailable(id), nil
	}

	inputs, tempFiles, displayText, err := r.buildUserInputs(cmd.Prompt, cmd.Attachments)
	if err != nil {
		return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, Status: http.StatusBadRequest, OK: false, Error: err.Error()}, nil
	}

	if err := r.ensureResumed(ctx, client, s); err != nil {
		removeCodexTempFiles(tempFiles)
		return r.errorEnvelope(id, err), nil
	}

	r.mu.Lock()
	if s.Busy {
		r.mu.Unlock()
		removeCodexTempFiles(tempFiles)
		return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, Status: http.StatusConflict, OK: false, Error: "session is busy"}, nil
	}
	before := cloneCodexMessages(s.Messages)
	s.PendingPrevTurnID = s.LastTurnID
	userMsgID := r.appendUserMessageLocked(s, displayText, 0)
	s.Busy = true
	s.AssistantID = ""
	s.PlanMessage = ""
	s.LastEmit = time.Now()
	s.tempFiles = append(s.tempFiles, tempFiles...)
	model := s.Model
	effort := s.Effort
	cwd := s.Cwd
	r.publishChatLocked(s, before, false)
	r.mu.Unlock()

	turnRes, err := client.StartTurn(ctx, codexrpc.TurnStartParams{
		ThreadID:          cmd.NativeID,
		Input:             inputs,
		Cwd:               cwd,
		Model:             model,
		Effort:            effort,
		ApprovalPolicy:    "on-request",
		ApprovalsReviewer: "user",
	})
	if err != nil {
		r.mu.Lock()
		beforeErr := cloneCodexMessages(s.Messages)
		s.Busy = false
		idx := r.assistantIndexLocked(s)
		s.Messages[idx].Error = &protocol.PiChatMessageError{
			Reason:  "error",
			Message: truncateText(strings.ReplaceAll(err.Error(), "\x00", ""), protocol.MaxPiMessageErrorBytes),
		}
		cleanup := s.tempFiles
		s.tempFiles = nil
		r.publishChatLocked(s, beforeErr, true)
		r.mu.Unlock()
		removeCodexTempFiles(cleanup)
		return r.errorEnvelope(id, err), nil
	}

	r.mu.Lock()
	if turnRes != nil && turnRes.Turn.ID != "" {
		s.ActiveTurnID = turnRes.Turn.ID
		if userMsgID != "" {
			s.MessageTurns[userMsgID] = codexTurnAnchor{
				TurnID:     turnRes.Turn.ID,
				PrevTurnID: s.PendingPrevTurnID,
				Text:       displayText,
			}
		}
	}
	if s.cancelWatchdog != nil {
		s.cancelWatchdog()
	}
	watchCtx, watchCancel := context.WithCancel(context.Background())
	s.cancelWatchdog = watchCancel
	r.mu.Unlock()

	go r.watchTurnStall(watchCtx, cmd.NativeID)
	r.emitSessionIndex()

	body, _ := json.Marshal(protocol.PiChatPromptResult{Accepted: true})
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

func (r *CodexRuntime) watchTurnStall(ctx context.Context, sessionID string) {
	interval := codexTurnStall / 4
	if interval < 20*time.Millisecond {
		interval = 20 * time.Millisecond
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-r.doneCh:
			return
		case <-ticker.C:
		}
		r.mu.Lock()
		s := r.sessions[sessionID]
		if s == nil || !s.Busy {
			r.mu.Unlock()
			return
		}
		waiting := r.hasPendingInteractionLocked(sessionID)
		stalled := !waiting && time.Since(s.LastEmit) >= codexTurnStall
		turnID := s.ActiveTurnID
		client := r.client
		r.mu.Unlock()
		if !stalled {
			continue
		}
		if client != nil && turnID != "" {
			cancelCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			_ = client.InterruptTurn(cancelCtx, sessionID, turnID)
			cancel()
		}
		r.cancelApprovals(sessionID)
		r.mu.Lock()
		if s := r.sessions[sessionID]; s != nil && s.Busy {
			before := cloneCodexMessages(s.Messages)
			s.Busy = false
			s.ActiveTurnID = ""
			idx := r.assistantIndexLocked(s)
			s.Messages[idx].Error = &protocol.PiChatMessageError{Reason: "error", Message: "Codex turn stalled"}
			r.publishChatLocked(s, before, true)
		}
		r.mu.Unlock()
		r.emitSessionIndex()
		return
	}
}

func (r *CodexRuntime) hasPendingInteractionLocked(sessionID string) bool {
	if len(r.reviewCancels[sessionID]) > 0 {
		return true
	}
	for _, pending := range r.approvals {
		if pending.session == sessionID {
			return true
		}
	}
	return false
}

func (r *CodexRuntime) chatCancel(ctx context.Context, id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	client, err := r.currentClient()
	if err != nil {
		return r.unavailable(id), nil
	}
	r.mu.Lock()
	s := r.sessions[cmd.NativeID]
	turnID := ""
	if s != nil {
		turnID = s.ActiveTurnID
		if s.cancelWatchdog != nil {
			s.cancelWatchdog()
			s.cancelWatchdog = nil
		}
	}
	r.mu.Unlock()

	r.cancelApprovals(cmd.NativeID)
	if turnID != "" {
		_ = client.InterruptTurn(ctx, cmd.NativeID, turnID)
	}

	r.mu.Lock()
	if s := r.sessions[cmd.NativeID]; s != nil && s.Busy {
		before := cloneCodexMessages(s.Messages)
		s.Busy = false
		s.ActiveTurnID = ""
		r.publishChatLocked(s, before, true)
	}
	r.mu.Unlock()
	r.emitSessionIndex()

	body, _ := json.Marshal(protocol.PiChatCancelResult{Canceled: true})
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

func (r *CodexRuntime) chatCompact(ctx context.Context, id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	s, err := r.ensureSession(ctx, cmd.NativeID, cmd.Cwd)
	if err != nil {
		return r.errorEnvelope(id, err), nil
	}
	client, err := r.currentClient()
	if err != nil {
		return r.unavailable(id), nil
	}
	if err := r.ensureResumed(ctx, client, s); err != nil {
		return r.errorEnvelope(id, err), nil
	}
	if err := client.CompactThread(ctx, cmd.NativeID); err != nil {
		return r.errorEnvelope(id, err), nil
	}
	body, _ := json.Marshal(protocol.PiChatCompactResult{Compacted: true})
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

func (r *CodexRuntime) modelList(ctx context.Context, id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	client, err := r.currentClient()
	if err != nil {
		return r.unavailable(id), nil
	}
	if _, err := r.ensureSession(ctx, cmd.NativeID, cmd.Cwd); err != nil {
		return r.errorEnvelope(id, err), nil
	}

	r.mu.Lock()
	cached := append([]codexrpc.Model(nil), r.models...)
	r.mu.Unlock()
	if len(cached) == 0 {
		if fetched, fetchErr := client.ListModels(ctx); fetchErr == nil && len(fetched) > 0 {
			cached = fetched
			r.mu.Lock()
			r.models = fetched
			r.mu.Unlock()
		}
	}

	models := make([]protocol.PiModel, 0, len(cached))
	defaultModelID := "gpt-6.2-sol"
	defaultEffort := "medium"
	for _, m := range cached {
		if m.Hidden {
			continue
		}
		name := m.DisplayName
		if name == "" {
			name = m.ID
		}
		models = append(models, protocol.PiModel{
			ProviderID:   "codex",
			ProviderName: "Codex",
			ModelID:      m.ID,
			Name:         name,
		})
		if m.IsDefault {
			defaultModelID = m.ID
			if m.DefaultReasoningEffort != "" {
				defaultEffort = m.DefaultReasoningEffort
			}
		}
	}
	if len(models) == 0 {
		models = append(models, protocol.PiModel{ProviderID: "codex", ProviderName: "Codex", ModelID: defaultModelID, Name: defaultModelID})
	}

	current := protocol.PiModelRef{ProviderID: "codex", ModelID: defaultModelID, ThinkingLevel: normalizeCodexEffortToPi(defaultEffort)}
	r.mu.Lock()
	if s := r.sessions[cmd.NativeID]; s != nil {
		if s.Model != "" {
			current.ModelID = s.Model
		}
		if s.Effort != "" {
			current.ThinkingLevel = normalizeCodexEffortToPi(s.Effort)
		}
	}
	r.mu.Unlock()

	body, _ := json.Marshal(protocol.PiModelListResult{Models: models, Current: &current})
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

func (r *CodexRuntime) modelSet(ctx context.Context, id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	if _, err := r.ensureSession(ctx, cmd.NativeID, cmd.Cwd); err != nil {
		return r.errorEnvelope(id, err), nil
	}
	effort := mapPiThinkingToCodexEffort(cmd.ThinkingLevel)
	r.mu.Lock()
	if s := r.sessions[cmd.NativeID]; s != nil {
		s.Model = cmd.ModelID
		if effort != "" {
			s.Effort = effort
		}
	}
	r.mu.Unlock()
	body, _ := json.Marshal(protocol.PiModelSetResult{
		Model: protocol.PiModelRef{
			ProviderID:    "codex",
			ModelID:       cmd.ModelID,
			ThinkingLevel: cmd.ThinkingLevel,
		},
	})
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

func (r *CodexRuntime) approvalList(id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	r.mu.Lock()
	approvals := make([]protocol.PiApproval, 0)
	for _, pending := range r.approvals {
		if pending.session == cmd.NativeID {
			approvals = append(approvals, pending.approval)
		}
	}
	s := r.sessions[cmd.NativeID]
	cursor := protocol.PiApprovalCursor{Epoch: newAgyEpoch(), Sequence: 1}
	if s != nil {
		cursor = protocol.PiApprovalCursor{Epoch: s.Epoch, Sequence: s.Sequence + 1}
	}
	r.mu.Unlock()
	result := protocol.PiApprovalListResult{Approvals: approvals, Cursor: cursor}
	if err := result.Validate(cmd.NativeID); err != nil {
		return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, Status: http.StatusInternalServerError, OK: false, Error: "approval snapshot invalid"}, nil
	}
	body, _ := json.Marshal(result)
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

func (r *CodexRuntime) approvalRespond(id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	r.mu.Lock()
	pending := r.approvals[cmd.ApprovalID]
	if pending == nil || pending.session != cmd.NativeID {
		r.mu.Unlock()
		return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, Status: http.StatusNotFound, OK: false, Error: "approval not found"}, nil
	}
	delete(r.approvals, cmd.ApprovalID)
	r.mu.Unlock()

	select {
	case pending.outcome <- codexApprovalResolution{
		decision: cmd.Decision,
		note:     cmd.Note,
		answers:  cmd.Answers,
	}:
	default:
	}
	body, _ := json.Marshal(protocol.PiApprovalRespondResult{Ok: true, ApprovalID: cmd.ApprovalID})
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

func (r *CodexRuntime) approvalClear(id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
	r.cancelApprovals(cmd.NativeID)
	body, _ := json.Marshal(protocol.PiApprovalClearResult{Cleared: true})
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

func (r *CodexRuntime) approvalHistory(id string, cmd protocol.PiAgentCommand) (protocol.Envelope, error) {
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
	body, _ := json.Marshal(protocol.PiApprovalHistoryResult{Items: []protocol.PiApprovalHistoryItem{}, Offset: cmd.Offset, Total: 0})
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body}, nil
}

// buildUserInputs 将文本提示与附件（图片、纯文本）组装为 Codex turn/start 的输入项。
func (r *CodexRuntime) buildUserInputs(prompt string, attachments []protocol.PiPromptAttachment) ([]codexrpc.UserInput, []string, string, error) {
	if err := protocol.ValidatePiPromptAttachments(attachments); err != nil {
		return nil, nil, "", err
	}
	inputs := make([]codexrpc.UserInput, 0, 1+len(attachments))
	var tempFiles []string
	var textBlocks []string
	imageCount := 0

	if prompt != "" {
		textBlocks = append(textBlocks, prompt)
	}
	for _, att := range attachments {
		decoded, err := protocol.DecodePiPromptAttachment(att)
		if err != nil {
			removeCodexTempFiles(tempFiles)
			return nil, nil, "", err
		}
		if att.MIME == protocol.PiAttachmentMIMETextPlain {
			if len(decoded) > protocol.MaxPiPromptAttachmentTextBytes || !utf8.Valid(decoded) {
				removeCodexTempFiles(tempFiles)
				return nil, nil, "", errors.New("invalid text attachment")
			}
			textBlocks = append(textBlocks, fmt.Sprintf("<file name=%q>\n%s\n</file>", att.Name, string(decoded)))
			continue
		}
		path, err := r.writeTempImage(att.MIME, decoded)
		if err != nil {
			removeCodexTempFiles(tempFiles)
			return nil, nil, "", err
		}
		tempFiles = append(tempFiles, path)
		imageCount++
		inputs = append(inputs, codexrpc.UserInput{Type: "localImage", Path: path})
	}
	if len(textBlocks) > 0 {
		combined := strings.Join(textBlocks, "\n\n")
		inputs = append([]codexrpc.UserInput{{Type: "text", Text: combined}}, inputs...)
	}
	display := prompt
	if display == "" && imageCount > 0 {
		if imageCount == 1 {
			display = "[image]"
		} else {
			display = fmt.Sprintf("[%d images]", imageCount)
		}
	} else if display == "" && len(textBlocks) > 0 {
		display = textBlocks[0]
	}
	return inputs, tempFiles, display, nil
}

func (r *CodexRuntime) writeTempImage(mime string, data []byte) (string, error) {
	r.mu.Lock()
	dir := r.tempDir
	if dir == "" {
		created, err := os.MkdirTemp("", "code-mirror-codex-*")
		if err != nil {
			r.mu.Unlock()
			return "", err
		}
		r.tempDir = created
		dir = created
	}
	r.mu.Unlock()

	ext := ".bin"
	switch mime {
	case protocol.PiAttachmentMIMEImagePNG:
		ext = ".png"
	case protocol.PiAttachmentMIMEImageJPEG:
		ext = ".jpg"
	case protocol.PiAttachmentMIMEImageWebP:
		ext = ".webp"
	case protocol.PiAttachmentMIMEImageGIF:
		ext = ".gif"
	}
	buf := make([]byte, 8)
	_, _ = rand.Read(buf)
	path := filepath.Join(dir, "img_"+hex.EncodeToString(buf)+ext)
	if err := os.WriteFile(path, data, 0o600); err != nil {
		return "", err
	}
	return path, nil
}

func removeCodexTempFiles(paths []string) {
	for _, p := range paths {
		if p != "" {
			_ = os.Remove(p)
		}
	}
}

func (r *CodexRuntime) initialIndex() {
	client, err := r.currentClient()
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	listed, err := client.ListThreads(ctx, "")
	cancel()
	if err != nil {
		return
	}
	r.mergeListedThreads(listed)
	r.emitSessionIndex()
}

func (r *CodexRuntime) refreshLoop() {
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
		listed, err := client.ListThreads(ctx, "")
		cancel()
		if err != nil {
			continue
		}
		if r.mergeListedThreads(listed) {
			r.emitSessionIndex()
		}
	}
}

func (r *CodexRuntime) mergeListedThreads(listed []codexrpc.Thread) bool {
	changed := false
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, t := range listed {
		if t.ID == "" || t.Ephemeral || r.deleted[t.ID] {
			continue
		}
		cwd := t.Cwd
		if canonical, ok := r.canonicalCwd(cwd); ok {
			cwd = canonical
		} else {
			continue
		}
		s := r.sessions[t.ID]
		if s == nil {
			s = r.newSessionLocked(t.ID, cwd)
			changed = true
		}
		title := sanitizeTitle(t.Name)
		if title != "" {
			s.Named = true
		} else if !s.Named {
			title = sanitizeTitle(t.Preview)
		}
		if title != "" && title != s.Title {
			s.Title = truncateText(title, protocol.MaxPiTitleBytes)
			changed = true
		}
		if t.CreatedAt > 0 {
			s.CreatedAt = time.Unix(t.CreatedAt, 0).UTC().Format(time.RFC3339Nano)
		}
		if t.UpdatedAt > 0 {
			mod := time.Unix(t.UpdatedAt, 0).UTC().Format(time.RFC3339Nano)
			if mod != s.ModifiedAt {
				s.ModifiedAt = mod
				changed = true
			}
		}
		if t.Model != "" && s.Model == "" {
			s.Model = t.Model
		}
		if t.ReasoningEffort != "" && s.Effort == "" {
			s.Effort = t.ReasoningEffort
		}
	}
	return changed
}

func (r *CodexRuntime) bumpLocked(s *codexSession) {
	s.Sequence++
	s.LastEmit = time.Now()
}

func (r *CodexRuntime) nextMessageIDLocked() string {
	return fmt.Sprintf("cdx_%d", r.msgSeq.Add(1))
}

func (r *CodexRuntime) unavailable(id string) protocol.Envelope {
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, Status: http.StatusServiceUnavailable, OK: false, Error: "codex backend is not available"}
}

func (r *CodexRuntime) errorEnvelope(id string, err error) protocol.Envelope {
	status := http.StatusBadGateway
	if errors.Is(err, context.DeadlineExceeded) {
		status = http.StatusGatewayTimeout
	}
	return protocol.Envelope{ID: id, Type: protocol.MessageTypeResponse, Status: status, OK: false, Error: err.Error()}
}

func codexPublicSession(s *codexSession) protocol.PiSession {
	return protocol.PiSession{
		NativeID:     s.ID,
		Backend:      protocol.BackendCodex,
		Cwd:          s.Cwd,
		Title:        s.Title,
		MessageCount: len(s.Messages),
		CreatedAt:    s.CreatedAt,
		ModifiedAt:   s.ModifiedAt,
		Persisted:    true,
		Active:       s.Loaded,
		Commands:     append([]protocol.PiCommand(nil), s.Commands...),
	}
}

func codexContextUsage(s *codexSession) *protocol.PiContextUsage {
	if s.ContextSize <= 0 {
		return nil
	}
	tokens := s.ContextUsed
	return &protocol.PiContextUsage{Tokens: &tokens, ContextWindow: s.ContextSize}
}

func codexSkillsToCommands(skills []codexrpc.Skill) []protocol.PiCommand {
	commands := make([]protocol.PiCommand, 0, len(skills))
	seen := make(map[string]struct{}, len(skills))
	for _, sk := range skills {
		if !sk.Enabled {
			continue
		}
		name := strings.ToLower(strings.ReplaceAll(strings.TrimSpace(sk.Name), ":", "-"))
		desc := sk.ShortDescription
		if desc == "" {
			desc = sk.Description
		}
		desc = truncateText(sanitizeTitle(desc), protocol.MaxPiCommandDescriptionBytes)
		cmd := protocol.PiCommand{Name: name, Description: desc}
		if cmd.Validate() != nil {
			continue
		}
		if _, dup := seen[cmd.Name]; dup {
			continue
		}
		seen[cmd.Name] = struct{}{}
		commands = append(commands, cmd)
		if len(commands) >= protocol.MaxPiCommands {
			break
		}
	}
	return commands
}

func mapPiThinkingToCodexEffort(level string) string {
	switch strings.ToLower(strings.TrimSpace(level)) {
	case "off", "minimal", "low":
		return "low"
	case "medium":
		return "medium"
	case "high":
		return "high"
	case "xhigh":
		return "xhigh"
	case "max":
		return "max"
	default:
		return ""
	}
}

func normalizeCodexEffortToPi(effort string) string {
	switch strings.ToLower(strings.TrimSpace(effort)) {
	case "low":
		return "low"
	case "medium":
		return "medium"
	case "high":
		return "high"
	case "xhigh":
		return "xhigh"
	case "max", "ultra":
		return "max"
	default:
		return "medium"
	}
}

func readCodexVersion(binaryPath string) string {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, binaryPath, "--version").Output()
	if err != nil {
		return ""
	}
	fields := strings.Fields(strings.TrimSpace(string(out)))
	if len(fields) == 0 {
		return ""
	}
	return fields[len(fields)-1]
}

func extractCodexVersionFromUA(ua string) string {
	idx := strings.Index(ua, "/")
	if idx < 0 {
		return ""
	}
	rest := ua[idx+1:]
	if sp := strings.IndexByte(rest, ' '); sp > 0 {
		return rest[:sp]
	}
	return rest
}
