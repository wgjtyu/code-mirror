package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"go.uber.org/zap"
)

type OpencodeManager struct {
	config          Config
	logger          *zap.Logger
	healthy         func(context.Context, string) (bool, error)
	store           *OpencodeServeStore
	OnStatusChange  func()
	mu              sync.Mutex
	instances       map[string]*ProjectInstance
	processes       map[string]*exec.Cmd
	restored        map[string]int
	runtime         map[string]opencodeRuntimeState
	sessionProjects map[string]string
}

type ProjectInstance struct {
	ProjectPath string
	Host        string
	Port        int
}

type OpencodeServeStatus struct {
	ProjectPath      string `json:"projectPath"`
	BaseURL          string `json:"baseURL"`
	Host             string `json:"host"`
	Port             int    `json:"port"`
	Running          bool   `json:"running"`
	PID              int    `json:"pid,omitempty"`
	Restored         bool   `json:"restored,omitempty"`
	RuntimeStatus    string `json:"runtimeStatus"`
	BusySessionCount int    `json:"busySessionCount"`
	LastRequestAt    string `json:"lastRequestAt,omitempty"`
	LastEventAt      string `json:"lastEventAt,omitempty"`
	StatusError      string `json:"statusError,omitempty"`
}

type opencodeRuntimeState struct {
	Status       string
	BusySessions map[string]bool
	LastRequest  time.Time
	LastEvent    time.Time
	StatusError  string
}

type opencodeEventPayload struct {
	Type      string                `json:"type"`
	SessionID string                `json:"sessionID"`
	Status    string                `json:"status"`
	Body      *opencodeEventPayload `json:"body"`
}

func NewOpencodeManager(config Config, loggers ...*zap.Logger) *OpencodeManager {
	logger := zap.L()
	if len(loggers) > 0 && loggers[0] != nil {
		logger = loggers[0]
	}
	return &OpencodeManager{
		config:          config,
		logger:          logger,
		healthy:         opencodeHealthy,
		instances:       make(map[string]*ProjectInstance),
		processes:       make(map[string]*exec.Cmd),
		restored:        make(map[string]int),
		runtime:         make(map[string]opencodeRuntimeState),
		sessionProjects: make(map[string]string),
	}
}

func (m *OpencodeManager) AttachStore(store *OpencodeServeStore) error {
	m.store = store
	if store == nil {
		return nil
	}
	serves, err := store.list()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	serveRoot, err := m.serveRoot()
	if err != nil {
		_ = store.deleteAll()
		m.notifyStatusChange()
		return nil
	}
	restoredShared := false
	for _, serve := range serves {
		absolutePath, err := filepath.Abs(serve.ProjectPath)
		if err != nil || !m.isWorkspaceAllowed(absolutePath) || restoredShared {
			_ = store.delete(serve.ProjectPath)
			continue
		}
		instance := &ProjectInstance{ProjectPath: serveRoot, Host: serve.Host, Port: serve.Port}
		ready, err := m.healthy(ctx, instance.BaseURL())
		if err != nil || !ready {
			_ = store.delete(serve.ProjectPath)
			continue
		}
		m.mu.Lock()
		m.instances[serveRoot] = instance
		m.restored[serveRoot] = serve.PID
		m.mu.Unlock()
		if serve.ProjectPath != serveRoot {
			_ = store.delete(serve.ProjectPath)
		}
		_ = store.upsert(persistedOpencodeServe{ProjectPath: serveRoot, Host: serve.Host, Port: serve.Port, PID: serve.PID, StartedAt: serve.StartedAt})
		restoredShared = true
		m.logger.Info("opencode serve restored",
			zap.String("projectPath", serveRoot),
			zap.String("baseURL", instance.BaseURL()),
			zap.Int("pid", serve.PID),
		)
	}
	m.notifyStatusChange()
	return nil
}

func (m *OpencodeManager) InstanceForProject(projectPath string) (*ProjectInstance, error) {
	if projectPath != "" {
		absolutePath, err := filepath.Abs(projectPath)
		if err != nil {
			return nil, fmt.Errorf("resolve project path: %w", err)
		}
		if !m.isWorkspaceAllowed(absolutePath) {
			return nil, fmt.Errorf("project path is outside allowed workspace roots")
		}
	}
	serveRoot, err := m.serveRoot()
	if err != nil {
		return nil, err
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	if instance, ok := m.instances[serveRoot]; ok {
		return instance, nil
	}

	port, err := m.allocatePortLocked()
	if err != nil {
		return nil, err
	}
	instance := &ProjectInstance{
		ProjectPath: serveRoot,
		Host:        m.config.OpencodeHost,
		Port:        port,
	}
	m.instances[serveRoot] = instance
	return instance, nil
}

func (m *OpencodeManager) serveRoot() (string, error) {
	if len(m.config.WorkspaceRoots) == 0 || strings.TrimSpace(m.config.WorkspaceRoots[0]) == "" {
		return "", fmt.Errorf("workspace root is not configured")
	}
	absoluteRoot, err := filepath.Abs(m.config.WorkspaceRoots[0])
	if err != nil {
		return "", fmt.Errorf("resolve workspace root: %w", err)
	}
	return absoluteRoot, nil
}

func (m *OpencodeManager) allocatePortLocked() (int, error) {
	for port := m.config.PortBase; port < m.config.PortBase+1000; port++ {
		if m.portManagedLocked(port) {
			continue
		}
		if portAvailable(m.config.OpencodeHost, port) {
			return port, nil
		}
		m.logger.Warn("opencode port occupied by unmanaged process", zap.String("host", m.config.OpencodeHost), zap.Int("port", port))
	}
	return 0, fmt.Errorf("no available opencode port starting at %d", m.config.PortBase)
}

func (m *OpencodeManager) portManagedLocked(port int) bool {
	for _, instance := range m.instances {
		if instance.Port == port && instance.Host == m.config.OpencodeHost {
			return true
		}
	}
	return false
}

func portAvailable(host string, port int) bool {
	listener, err := net.Listen("tcp", net.JoinHostPort(host, fmt.Sprintf("%d", port)))
	if err != nil {
		return false
	}
	_ = listener.Close()
	return true
}

func (m *OpencodeManager) isWorkspaceAllowed(projectPath string) bool {
	if len(m.config.WorkspaceRoots) == 0 {
		return false
	}
	for _, root := range m.config.WorkspaceRoots {
		absoluteRoot, err := filepath.Abs(root)
		if err != nil {
			continue
		}
		relative, err := filepath.Rel(absoluteRoot, projectPath)
		if err != nil {
			continue
		}
		if relative == "." || (!strings.HasPrefix(relative, "..") && !filepath.IsAbs(relative)) {
			return true
		}
	}
	return false
}

func (m *OpencodeManager) BuildServeCommand(instance *ProjectInstance) *exec.Cmd {
	cmd := exec.Command(
		m.config.OpencodePath,
		"serve",
		"--hostname", instance.Host,
		"--port", fmt.Sprintf("%d", instance.Port),
	)
	cmd.Dir = instance.ProjectPath
	return cmd
}

func (m *OpencodeManager) EnsureRunning(ctx context.Context, projectPath string) (*ProjectInstance, error) {
	instance, err := m.InstanceForProject(projectPath)
	if err != nil {
		return nil, err
	}

	m.mu.Lock()
	cmd := m.processes[instance.ProjectPath]
	if cmd != nil && cmd.Process != nil && cmd.ProcessState == nil {
		m.mu.Unlock()
		return instance, nil
	}
	if _, ok := m.restored[instance.ProjectPath]; ok {
		m.mu.Unlock()
		return instance, nil
	}
	m.mu.Unlock()

	cmd = m.BuildServeCommand(instance)
	m.logger.Info("opencode serve starting",
		zap.String("projectPath", instance.ProjectPath),
		zap.String("host", instance.Host),
		zap.Int("port", instance.Port),
		zap.String("opencodePath", m.config.OpencodePath),
	)
	if err := cmd.Start(); err != nil {
		m.logger.Error("opencode serve readiness failed",
			zap.String("projectPath", instance.ProjectPath),
			zap.String("baseURL", instance.BaseURL()),
			zap.Error(err),
		)
		return nil, fmt.Errorf("start opencode serve: %w", err)
	}

	m.mu.Lock()
	m.processes[instance.ProjectPath] = cmd
	delete(m.restored, instance.ProjectPath)
	m.mu.Unlock()
	m.persist(instance, cmd.Process.Pid)
	m.notifyStatusChange()

	go func() {
		err := cmd.Wait()
		m.mu.Lock()
		if m.processes[instance.ProjectPath] == cmd {
			delete(m.processes, instance.ProjectPath)
		}
		m.mu.Unlock()
		m.deletePersisted(instance.ProjectPath)
		m.logger.Info("opencode serve exited",
			zap.String("projectPath", instance.ProjectPath),
			zap.String("baseURL", instance.BaseURL()),
			zap.Error(err),
		)
		m.notifyStatusChange()
	}()

	if err := m.waitReady(instance, cmd); err != nil {
		m.logger.Error("opencode serve readiness failed",
			zap.String("projectPath", instance.ProjectPath),
			zap.String("baseURL", instance.BaseURL()),
			zap.Error(err),
		)
		return nil, err
	}
	m.logger.Info("opencode serve ready",
		zap.String("projectPath", instance.ProjectPath),
		zap.String("baseURL", instance.BaseURL()),
	)

	return instance, nil
}

func (m *OpencodeManager) Forget(projectPath string) {
	absolutePath, err := m.serveRoot()
	if err != nil {
		absolutePath = projectPath
	}
	m.mu.Lock()
	delete(m.processes, absolutePath)
	delete(m.restored, absolutePath)
	delete(m.instances, absolutePath)
	delete(m.runtime, absolutePath)
	m.mu.Unlock()
	m.deletePersisted(absolutePath)
	m.notifyStatusChange()
}

func (m *OpencodeManager) MarkRequest(projectPath string, method string, path string) {
	if !isTaskStartRequest(method, path) {
		return
	}
	absolutePath, err := filepath.Abs(projectPath)
	if err != nil {
		absolutePath = projectPath
	}
	sessionID := sessionIDFromPath(path)

	m.mu.Lock()
	state := m.runtimeStateLocked(absolutePath)
	state.Status = "busy"
	state.LastRequest = time.Now()
	state.StatusError = ""
	if sessionID != "" {
		state.BusySessions[sessionID] = true
	}
	m.runtime[absolutePath] = state
	m.mu.Unlock()
	m.notifyStatusChange()
}

func (m *OpencodeManager) ApplyEvent(projectPath string, body json.RawMessage) {
	absolutePath, err := filepath.Abs(projectPath)
	if err != nil {
		absolutePath = projectPath
	}
	var event opencodeEventPayload
	if err := json.Unmarshal(body, &event); err != nil {
		return
	}
	if event.Body != nil {
		event = *event.Body
	}
	if event.Type == "" {
		return
	}

	m.mu.Lock()
	state := m.runtimeStateLocked(absolutePath)
	state.LastEvent = time.Now()
	state.StatusError = ""
	switch event.Type {
	case "session.status":
		if event.Status == "busy" {
			state.Status = "busy"
			if event.SessionID != "" {
				state.BusySessions[event.SessionID] = true
			}
		} else if event.Status == "idle" {
			if event.SessionID != "" {
				delete(state.BusySessions, event.SessionID)
			} else {
				state.BusySessions = map[string]bool{}
			}
			if len(state.BusySessions) == 0 {
				state.Status = "idle"
			}
		} else if event.Status == "retry" {
			state.Status = "retry"
		}
	case "session.idle":
		if event.SessionID != "" {
			delete(state.BusySessions, event.SessionID)
		} else {
			state.BusySessions = map[string]bool{}
		}
		if len(state.BusySessions) == 0 {
			state.Status = "idle"
		}
	}
	m.runtime[absolutePath] = state
	m.mu.Unlock()
	m.notifyStatusChange()
}

func (m *OpencodeManager) MarkRuntimeError(projectPath string, err error) {
	if err == nil {
		return
	}
	absolutePath, absErr := filepath.Abs(projectPath)
	if absErr != nil {
		absolutePath = projectPath
	}
	m.mu.Lock()
	state := m.runtimeStateLocked(absolutePath)
	state.Status = "error"
	state.StatusError = err.Error()
	m.runtime[absolutePath] = state
	m.mu.Unlock()
	m.notifyStatusChange()
}

func (m *OpencodeManager) runtimeStateLocked(projectPath string) opencodeRuntimeState {
	state := m.runtime[projectPath]
	if state.Status == "" {
		state.Status = "unknown"
	}
	if state.BusySessions == nil {
		state.BusySessions = map[string]bool{}
	}
	return state
}

func (m *OpencodeManager) aggregateRuntimeStateLocked() opencodeRuntimeState {
	aggregated := opencodeRuntimeState{Status: "unknown", BusySessions: map[string]bool{}}
	for _, state := range m.runtime {
		if state.StatusError != "" && aggregated.StatusError == "" {
			aggregated.StatusError = state.StatusError
		}
		if state.LastRequest.After(aggregated.LastRequest) {
			aggregated.LastRequest = state.LastRequest
		}
		if state.LastEvent.After(aggregated.LastEvent) {
			aggregated.LastEvent = state.LastEvent
		}
		for sessionID := range state.BusySessions {
			aggregated.BusySessions[sessionID] = true
		}
		switch state.Status {
		case "busy":
			aggregated.Status = "busy"
		case "error":
			if aggregated.Status != "busy" {
				aggregated.Status = "error"
			}
		case "retry":
			if aggregated.Status != "busy" && aggregated.Status != "error" {
				aggregated.Status = "retry"
			}
		case "idle":
			if aggregated.Status == "unknown" {
				aggregated.Status = "idle"
			}
		}
	}
	if len(aggregated.BusySessions) > 0 {
		aggregated.Status = "busy"
	}
	return aggregated
}

func isTaskStartRequest(method string, path string) bool {
	if method != http.MethodPost || !strings.HasPrefix(path, "/session/") {
		return false
	}
	return strings.HasSuffix(path, "/prompt_async") || strings.HasSuffix(path, "/message")
}

func sessionIDFromPath(path string) string {
	parts := strings.Split(strings.Trim(path, "/"), "/")
	if len(parts) >= 2 && parts[0] == "session" {
		return parts[1]
	}
	return ""
}

func (m *OpencodeManager) IsRestored(projectPath string) bool {
	absolutePath, err := m.serveRoot()
	if err != nil {
		absolutePath = projectPath
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	_, ok := m.restored[absolutePath]
	return ok
}

func (m *OpencodeManager) RememberSessions(projectPath string, body json.RawMessage) {
	absolutePath, err := filepath.Abs(projectPath)
	if err != nil || absolutePath == "" {
		return
	}
	var sessions []struct {
		ID        string `json:"id"`
		Directory string `json:"directory"`
	}
	if err := json.Unmarshal(body, &sessions); err == nil {
		m.mu.Lock()
		for _, session := range sessions {
			if session.ID == "" {
				continue
			}
			mappedPath := absolutePath
			if session.Directory != "" {
				if sessionPath, err := filepath.Abs(session.Directory); err == nil && m.isWorkspaceAllowed(sessionPath) {
					mappedPath = sessionPath
				}
			}
			m.sessionProjects[session.ID] = mappedPath
		}
		m.mu.Unlock()
		return
	}
	var session struct {
		ID        string `json:"id"`
		Directory string `json:"directory"`
	}
	if err := json.Unmarshal(body, &session); err != nil || session.ID == "" {
		return
	}
	mappedPath := absolutePath
	if session.Directory != "" {
		if sessionPath, err := filepath.Abs(session.Directory); err == nil && m.isWorkspaceAllowed(sessionPath) {
			mappedPath = sessionPath
		}
	}
	m.mu.Lock()
	m.sessionProjects[session.ID] = mappedPath
	m.mu.Unlock()
}

func (m *OpencodeManager) ProjectPathForEvent(fallbackProjectPath string, body json.RawMessage) string {
	sessionID := eventSessionID(body)
	m.mu.Lock()
	mappedPath := m.sessionProjects[sessionID]
	m.mu.Unlock()
	if mappedPath != "" {
		return mappedPath
	}
	if sessionID != "" {
		return ""
	}
	if fallbackProjectPath != "" {
		return fallbackProjectPath
	}
	if serveRoot, err := m.serveRoot(); err == nil {
		return serveRoot
	}
	return fallbackProjectPath
}

func eventSessionID(body json.RawMessage) string {
	var value any
	if err := json.Unmarshal(body, &value); err != nil {
		return ""
	}
	return findSessionID(value)
}

func findSessionID(value any) string {
	switch typed := value.(type) {
	case map[string]any:
		for _, key := range []string{"sessionID", "sessionId"} {
			if raw, ok := typed[key].(string); ok && raw != "" {
				return raw
			}
		}
		for _, key := range []string{"body", "properties", "permission", "question"} {
			if nested, ok := typed[key]; ok {
				if sessionID := findSessionID(nested); sessionID != "" {
					return sessionID
				}
			}
		}
	case []any:
		for _, item := range typed {
			if sessionID := findSessionID(item); sessionID != "" {
				return sessionID
			}
		}
	}
	return ""
}

func (m *OpencodeManager) persist(instance *ProjectInstance, pid int) {
	if m.store == nil || pid == 0 {
		return
	}
	if err := m.store.upsert(persistedOpencodeServe{ProjectPath: instance.ProjectPath, Host: instance.Host, Port: instance.Port, PID: pid}); err != nil {
		m.logger.Warn("persist opencode serve failed", zap.String("projectPath", instance.ProjectPath), zap.Error(err))
	}
}

func (m *OpencodeManager) deletePersisted(projectPath string) {
	if m.store == nil {
		return
	}
	if err := m.store.delete(projectPath); err != nil {
		m.logger.Warn("delete persisted opencode serve failed", zap.String("projectPath", projectPath), zap.Error(err))
	}
}

func (m *OpencodeManager) waitReady(instance *ProjectInstance, cmd *exec.Cmd) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()

	for {
		if cmd.ProcessState != nil {
			return fmt.Errorf("opencode serve exited before ready")
		}
		if ready, err := m.healthy(ctx, instance.BaseURL()); ready {
			return nil
		} else if err != nil && ctx.Err() != nil {
			return ctx.Err()
		}

		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
	}
}

func opencodeHealthy(ctx context.Context, baseURL string) (bool, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+"/global/health", nil)
	if err != nil {
		return false, err
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return false, err
	}
	defer response.Body.Close()
	return response.StatusCode >= 200 && response.StatusCode < 300, nil
}

func (m *OpencodeManager) StopAll() {
	m.mu.Lock()
	processes := make([]*exec.Cmd, 0, len(m.processes))
	for _, cmd := range m.processes {
		processes = append(processes, cmd)
	}
	m.processes = make(map[string]*exec.Cmd)
	m.restored = make(map[string]int)
	m.instances = make(map[string]*ProjectInstance)
	m.runtime = make(map[string]opencodeRuntimeState)
	m.sessionProjects = make(map[string]string)
	m.mu.Unlock()
	if m.store != nil {
		if err := m.store.deleteAll(); err != nil {
			m.logger.Warn("delete persisted opencode serves failed", zap.Error(err))
		}
	}

	for _, cmd := range processes {
		if cmd.Process != nil && cmd.ProcessState == nil {
			_ = cmd.Process.Kill()
		}
	}
}

func (m *OpencodeManager) Status() []OpencodeServeStatus {
	m.mu.Lock()
	defer m.mu.Unlock()

	statuses := make([]OpencodeServeStatus, 0, len(m.instances))
	for projectPath, instance := range m.instances {
		cmd := m.processes[projectPath]
		running := cmd != nil && cmd.Process != nil && cmd.ProcessState == nil
		pid := 0
		restored := false
		if running {
			pid = cmd.Process.Pid
		} else if restoredPID, ok := m.restored[projectPath]; ok {
			running = true
			restored = true
			pid = restoredPID
		}
		status := OpencodeServeStatus{
			ProjectPath:      instance.ProjectPath,
			BaseURL:          instance.BaseURL(),
			Host:             instance.Host,
			Port:             instance.Port,
			Running:          running,
			Restored:         restored,
			RuntimeStatus:    "unknown",
			BusySessionCount: 0,
		}
		runtimeState := m.aggregateRuntimeStateLocked()
		status.RuntimeStatus = runtimeState.Status
		status.BusySessionCount = len(runtimeState.BusySessions)
		status.StatusError = runtimeState.StatusError
		if !runtimeState.LastRequest.IsZero() {
			status.LastRequestAt = runtimeState.LastRequest.Format(time.RFC3339)
		}
		if !runtimeState.LastEvent.IsZero() {
			status.LastEventAt = runtimeState.LastEvent.Format(time.RFC3339)
		}
		if pid != 0 {
			status.PID = pid
		}
		statuses = append(statuses, status)
	}
	return statuses
}

func (m *OpencodeManager) notifyStatusChange() {
	if m.OnStatusChange != nil {
		m.OnStatusChange()
	}
}

func (i *ProjectInstance) BaseURL() string {
	return (&url.URL{
		Scheme: "http",
		Host:   fmt.Sprintf("%s:%d", i.Host, i.Port),
	}).String()
}
