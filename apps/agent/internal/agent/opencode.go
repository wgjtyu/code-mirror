package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"go.uber.org/zap"
)

type OpencodeManager struct {
	config                 Config
	logger                 *zap.Logger
	healthy                func(context.Context, string) (bool, error)
	store                  *OpencodeServeStore
	OnStatusChange         func()
	mu                     sync.Mutex
	serves                 map[string]*ServeInstance
	processes              map[string]*exec.Cmd
	restored               map[string]int
	runtime                map[string]opencodeRuntimeState
	sessionProjects        map[string]string
	projectIDsByPath       map[string]string
	serveChangeSubscribers map[chan struct{}]bool
}

type ServeInstance struct {
	ServeRoot string
	Host      string
	Port      int
	ProjectID string
}

type OpencodeServeStatus struct {
	ServeRoot        string `json:"serveRoot"`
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

type OpencodeRestartResult struct {
	ServeRoot string `json:"serveRoot"`
	BaseURL   string `json:"baseURL"`
	Host      string `json:"host"`
	Port      int    `json:"port"`
	PID       int    `json:"pid,omitempty"`
	Restarted bool   `json:"restarted"`
}

func NewOpencodeManager(config Config, loggers ...*zap.Logger) *OpencodeManager {
	logger := zap.L()
	if len(loggers) > 0 && loggers[0] != nil {
		logger = loggers[0]
	}
	return &OpencodeManager{
		config:                 config,
		logger:                 logger,
		healthy:                opencodeHealthy,
		serves:                 make(map[string]*ServeInstance),
		processes:              make(map[string]*exec.Cmd),
		restored:               make(map[string]int),
		runtime:                make(map[string]opencodeRuntimeState),
		sessionProjects:        make(map[string]string),
		projectIDsByPath:       make(map[string]string),
		serveChangeSubscribers: make(map[chan struct{}]bool),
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
	for _, serve := range serves {
		absolutePath, err := filepath.Abs(serve.ServeRoot)
		serveRoot, rootErr := m.serveRoot()
		if err != nil || rootErr != nil || absolutePath != serveRoot || !m.isWorkspaceAllowed(absolutePath) {
			_ = store.delete(serve.ServeRoot)
			continue
		}
		instance := &ServeInstance{ServeRoot: absolutePath, Host: serve.Host, Port: serve.Port, ProjectID: m.projectIDsByPath[absolutePath]}
		ready, err := m.healthy(ctx, instance.BaseURL())
		if err != nil || !ready {
			_ = store.delete(serve.ServeRoot)
			continue
		}
		m.mu.Lock()
		m.serves[absolutePath] = instance
		m.restored[absolutePath] = serve.PID
		m.mu.Unlock()
		if serve.ServeRoot != absolutePath {
			_ = store.delete(serve.ServeRoot)
			_ = store.upsert(persistedOpencodeServe{ServeRoot: absolutePath, Host: serve.Host, Port: serve.Port, PID: serve.PID, StartedAt: serve.StartedAt})
		}
		m.logger.Info("opencode serve restored",
			zap.String("serveRoot", absolutePath),
			zap.String("baseURL", instance.BaseURL()),
			zap.Int("pid", serve.PID),
		)
	}
	m.notifyServeChange()
	return nil
}

func (m *OpencodeManager) InstanceForRequest(requestDirectory string) (*ServeInstance, error) {
	if _, err := m.validateRequestDirectory(requestDirectory); err != nil {
		return nil, err
	}
	serveRoot, err := m.serveRoot()
	if err != nil {
		return nil, err
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	if instance, ok := m.serves[serveRoot]; ok {
		return instance, nil
	}

	port, err := m.allocatePortLocked()
	if err != nil {
		return nil, err
	}
	instance := &ServeInstance{
		ServeRoot: serveRoot,
		Host:      m.config.OpencodeHost,
		Port:      port,
		ProjectID: m.projectIDsByPath[serveRoot],
	}
	m.serves[serveRoot] = instance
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

func (m *OpencodeManager) serveRootForRequest(requestDirectory string) (string, error) {
	if _, err := m.validateRequestDirectory(requestDirectory); err != nil {
		return "", err
	}
	return m.serveRoot()
}

func (m *OpencodeManager) validateRequestDirectory(requestDirectory string) (string, error) {
	if strings.TrimSpace(requestDirectory) == "" {
		return "", nil
	}
	absolutePath, err := filepath.Abs(requestDirectory)
	if err != nil {
		return "", fmt.Errorf("resolve request directory: %w", err)
	}
	if !m.isWorkspaceAllowed(absolutePath) {
		return "", fmt.Errorf("request directory is outside allowed workspace roots")
	}
	return absolutePath, nil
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
	for _, instance := range m.serves {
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

func waitPortAvailable(ctx context.Context, host string, port int, timeout time.Duration) error {
	deadlineCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for {
		if portAvailable(host, port) {
			return nil
		}
		select {
		case <-deadlineCtx.Done():
			return fmt.Errorf("wait for opencode port %s to become available: %w", net.JoinHostPort(host, fmt.Sprintf("%d", port)), deadlineCtx.Err())
		case <-ticker.C:
		}
	}
}

func (m *OpencodeManager) isWorkspaceAllowed(requestDirectory string) bool {
	if len(m.config.WorkspaceRoots) == 0 {
		return false
	}
	for _, root := range m.config.WorkspaceRoots {
		absoluteRoot, err := filepath.Abs(root)
		if err != nil {
			continue
		}
		relative, err := filepath.Rel(absoluteRoot, requestDirectory)
		if err != nil {
			continue
		}
		if relative == "." || (!strings.HasPrefix(relative, "..") && !filepath.IsAbs(relative)) {
			return true
		}
	}
	return false
}

func (m *OpencodeManager) BuildServeCommand(instance *ServeInstance) *exec.Cmd {
	cmd := exec.Command(
		m.config.OpencodePath,
		"serve",
		"--hostname", instance.Host,
		"--port", fmt.Sprintf("%d", instance.Port),
	)
	cmd.Dir = instance.ServeRoot
	return cmd
}

func (m *OpencodeManager) EnsureRunning(ctx context.Context, requestDirectory string) (*ServeInstance, error) {
	instance, err := m.InstanceForRequest(requestDirectory)
	if err != nil {
		return nil, err
	}

	m.mu.Lock()
	cmd := m.processes[instance.ServeRoot]
	if cmd != nil && cmd.Process != nil && cmd.ProcessState == nil {
		m.mu.Unlock()
		return instance, nil
	}
	if _, ok := m.restored[instance.ServeRoot]; ok {
		m.mu.Unlock()
		return instance, nil
	}
	m.mu.Unlock()

	cmd, err = m.startInstance(ctx, instance)
	if err != nil {
		return nil, err
	}
	return instance, nil
}

func (m *OpencodeManager) startInstance(ctx context.Context, instance *ServeInstance) (*exec.Cmd, error) {
	cmd := m.BuildServeCommand(instance)
	m.logger.Info("opencode serve starting",
		zap.String("serveRoot", instance.ServeRoot),
		zap.String("host", instance.Host),
		zap.Int("port", instance.Port),
		zap.String("opencodePath", m.config.OpencodePath),
	)
	if err := cmd.Start(); err != nil {
		m.logger.Error("opencode serve readiness failed",
			zap.String("serveRoot", instance.ServeRoot),
			zap.String("baseURL", instance.BaseURL()),
			zap.Error(err),
		)
		return nil, fmt.Errorf("start opencode serve: %w", err)
	}

	m.mu.Lock()
	m.processes[instance.ServeRoot] = cmd
	delete(m.restored, instance.ServeRoot)
	m.mu.Unlock()
	m.persist(instance, cmd.Process.Pid)
	m.notifyServeChange()

	go func() {
		err := cmd.Wait()
		m.mu.Lock()
		if m.processes[instance.ServeRoot] == cmd {
			delete(m.processes, instance.ServeRoot)
		}
		m.mu.Unlock()
		m.deletePersisted(instance.ServeRoot)
		m.logger.Info("opencode serve exited",
			zap.String("serveRoot", instance.ServeRoot),
			zap.String("baseURL", instance.BaseURL()),
			zap.Error(err),
		)
		m.notifyServeChange()
	}()

	if err := m.waitReady(instance, cmd); err != nil {
		m.logger.Error("opencode serve readiness failed",
			zap.String("serveRoot", instance.ServeRoot),
			zap.String("baseURL", instance.BaseURL()),
			zap.Error(err),
		)
		return nil, err
	}
	m.logger.Info("opencode serve ready",
		zap.String("serveRoot", instance.ServeRoot),
		zap.String("baseURL", instance.BaseURL()),
	)

	return cmd, nil
}

func (m *OpencodeManager) Restart(ctx context.Context, requestDirectory string) (OpencodeRestartResult, error) {
	instance, err := m.InstanceForRequest(requestDirectory)
	if err != nil {
		return OpencodeRestartResult{}, err
	}

	m.mu.Lock()
	cmd := m.processes[instance.ServeRoot]
	restoredPID, restored := m.restored[instance.ServeRoot]
	wasRunning := cmd != nil && cmd.Process != nil && cmd.ProcessState == nil || restored
	delete(m.processes, instance.ServeRoot)
	delete(m.restored, instance.ServeRoot)
	delete(m.runtime, instance.ServeRoot)
	m.mu.Unlock()
	m.deletePersisted(instance.ServeRoot)
	m.notifyServeChange()

	if cmd != nil && cmd.Process != nil && cmd.ProcessState == nil {
		_ = cmd.Process.Kill()
	}
	if restored && restoredPID != 0 {
		if process, err := os.FindProcess(restoredPID); err == nil {
			_ = process.Kill()
		}
	}
	if err := waitPortAvailable(ctx, instance.Host, instance.Port, 5*time.Second); err != nil {
		return OpencodeRestartResult{}, err
	}

	cmd, err = m.startInstance(ctx, instance)
	if err != nil {
		return OpencodeRestartResult{}, err
	}
	return OpencodeRestartResult{
		ServeRoot: instance.ServeRoot,
		BaseURL:   instance.BaseURL(),
		Host:      instance.Host,
		Port:      instance.Port,
		PID:       cmd.Process.Pid,
		Restarted: wasRunning,
	}, nil
}

func (m *OpencodeManager) Forget(requestDirectory string) {
	absolutePath, err := m.serveRootForRequest(requestDirectory)
	if err != nil {
		absolutePath = requestDirectory
	}
	m.mu.Lock()
	delete(m.processes, absolutePath)
	delete(m.restored, absolutePath)
	delete(m.serves, absolutePath)
	delete(m.runtime, absolutePath)
	m.mu.Unlock()
	m.deletePersisted(absolutePath)
	m.notifyServeChange()
}

func (m *OpencodeManager) IsRestored(requestDirectory string) bool {
	absolutePath, err := m.serveRootForRequest(requestDirectory)
	if err != nil {
		absolutePath = requestDirectory
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	_, ok := m.restored[absolutePath]
	return ok
}

func (m *OpencodeManager) persist(instance *ServeInstance, pid int) {
	if m.store == nil || pid == 0 {
		return
	}
	if err := m.store.upsert(persistedOpencodeServe{ServeRoot: instance.ServeRoot, Host: instance.Host, Port: instance.Port, PID: pid}); err != nil {
		m.logger.Warn("persist opencode serve failed", zap.String("serveRoot", instance.ServeRoot), zap.Error(err))
	}
}

func (m *OpencodeManager) deletePersisted(serveRoot string) {
	if m.store == nil {
		return
	}
	if err := m.store.delete(serveRoot); err != nil {
		m.logger.Warn("delete persisted opencode serve failed", zap.String("serveRoot", serveRoot), zap.Error(err))
	}
}

func (m *OpencodeManager) waitReady(instance *ServeInstance, cmd *exec.Cmd) error {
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
	m.serves = make(map[string]*ServeInstance)
	m.runtime = make(map[string]opencodeRuntimeState)
	m.sessionProjects = make(map[string]string)
	m.projectIDsByPath = make(map[string]string)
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

	statuses := make([]OpencodeServeStatus, 0, len(m.serves))
	for serveRoot, instance := range m.serves {
		cmd := m.processes[serveRoot]
		running := cmd != nil && cmd.Process != nil && cmd.ProcessState == nil
		pid := 0
		restored := false
		if running {
			pid = cmd.Process.Pid
		} else if restoredPID, ok := m.restored[serveRoot]; ok {
			running = true
			restored = true
			pid = restoredPID
		}
		status := OpencodeServeStatus{
			ServeRoot:        instance.ServeRoot,
			ProjectPath:      instance.ServeRoot,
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

func (m *OpencodeManager) aggregateRuntimeStateLocked() opencodeRuntimeState {
	aggregated := opencodeRuntimeState{Status: "unknown", BusySessions: map[string]bool{}}
	for _, state := range m.runtime {
		if state.Status == "" {
			continue
		}
		switch {
		case state.Status == "busy":
			aggregated.Status = "busy"
		case aggregated.Status == "unknown":
			aggregated.Status = state.Status
		case aggregated.Status == "idle" && (state.Status == "retry" || state.Status == "error"):
			aggregated.Status = state.Status
		}
		for sessionID := range state.BusySessions {
			aggregated.BusySessions[sessionID] = true
		}
		if state.LastRequest.After(aggregated.LastRequest) {
			aggregated.LastRequest = state.LastRequest
		}
		if state.LastEvent.After(aggregated.LastEvent) {
			aggregated.LastEvent = state.LastEvent
		}
		if state.StatusError != "" {
			aggregated.StatusError = state.StatusError
		}
	}
	if len(aggregated.BusySessions) > 0 {
		aggregated.Status = "busy"
	}
	return aggregated
}

func (m *OpencodeManager) ManagedEventServes() []*ServeInstance {
	m.mu.Lock()
	defer m.mu.Unlock()
	instances := make([]*ServeInstance, 0, len(m.serves))
	discoveryRoot, _ := m.serveRoot()
	for serveRoot, instance := range m.serves {
		if discoveryRoot != "" && serveRoot == discoveryRoot {
			continue
		}
		cmd := m.processes[serveRoot]
		if _, restored := m.restored[serveRoot]; !restored && (cmd == nil || cmd.Process == nil || cmd.ProcessState != nil) {
			continue
		}
		copy := *instance
		instances = append(instances, &copy)
	}
	return instances
}

func (m *OpencodeManager) SubscribeServeChanges() (<-chan struct{}, func()) {
	ch := make(chan struct{}, 1)
	m.mu.Lock()
	m.serveChangeSubscribers[ch] = true
	m.mu.Unlock()
	release := func() {
		m.mu.Lock()
		if m.serveChangeSubscribers[ch] {
			delete(m.serveChangeSubscribers, ch)
			close(ch)
		}
		m.mu.Unlock()
	}
	return ch, release
}

func (m *OpencodeManager) RememberProjects(body json.RawMessage) {
	var projects []struct {
		ID       string `json:"id"`
		Worktree string `json:"worktree"`
	}
	if err := json.Unmarshal(body, &projects); err != nil {
		return
	}
	changed := false
	m.mu.Lock()
	for _, project := range projects {
		if project.ID == "" || project.Worktree == "" {
			continue
		}
		path, err := filepath.Abs(project.Worktree)
		if err != nil || !m.isWorkspaceAllowed(path) {
			continue
		}
		if m.projectIDsByPath[path] != project.ID {
			m.projectIDsByPath[path] = project.ID
			changed = true
		}
		if instance := m.serves[path]; instance != nil && instance.ProjectID != project.ID {
			instance.ProjectID = project.ID
			changed = true
		}
	}
	m.mu.Unlock()
	if changed {
		m.notifyServeChange()
	}
}

func (m *OpencodeManager) notifyStatusChange() {
	if m.OnStatusChange != nil {
		m.OnStatusChange()
	}
}

func (m *OpencodeManager) notifyServeChange() {
	m.notifyStatusChange()
	m.mu.Lock()
	for ch := range m.serveChangeSubscribers {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
	m.mu.Unlock()
}

func (i *ServeInstance) BaseURL() string {
	return (&url.URL{
		Scheme: "http",
		Host:   fmt.Sprintf("%s:%d", i.Host, i.Port),
	}).String()
}
