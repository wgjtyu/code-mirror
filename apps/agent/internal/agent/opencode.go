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
	config           Config
	logger           *zap.Logger
	healthy          func(context.Context, string) (bool, error)
	store            *OpencodeServeStore
	OnStatusChange   func()
	lifecycleMu      sync.Mutex
	mu               sync.Mutex
	serves           map[string]*ServeInstance
	processes        map[string]*exec.Cmd
	processDone      map[string]chan struct{}
	restored         map[string]int
	serveEpochs      map[string]uint64
	runtime          map[string]opencodeRuntimeState
	sessionProjects  map[string]string
	projectIDsByPath map[string]string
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
		config:           config,
		logger:           logger,
		healthy:          opencodeHealthy,
		serves:           make(map[string]*ServeInstance),
		processes:        make(map[string]*exec.Cmd),
		processDone:      make(map[string]chan struct{}),
		restored:         make(map[string]int),
		serveEpochs:      make(map[string]uint64),
		runtime:          make(map[string]opencodeRuntimeState),
		sessionProjects:  make(map[string]string),
		projectIDsByPath: make(map[string]string),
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
		if m.serveEpochs == nil {
			m.serveEpochs = make(map[string]uint64)
		}
		m.serveEpochs[absolutePath]++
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
	m.lifecycleMu.Lock()
	instance, err := m.InstanceForRequest(requestDirectory)
	if err != nil {
		m.lifecycleMu.Unlock()
		return nil, err
	}

	m.mu.Lock()
	cmd := m.processes[instance.ServeRoot]
	done := m.processDone[instance.ServeRoot]
	if cmd != nil && cmd.Process != nil && !completed(done) {
		m.mu.Unlock()
		m.lifecycleMu.Unlock()
		return instance, nil
	}
	if cmd != nil && completed(done) {
		delete(m.processes, instance.ServeRoot)
		delete(m.processDone, instance.ServeRoot)
		m.mu.Unlock()
		m.deletePersisted(instance.ServeRoot)
		m.mu.Lock()
	}
	if _, ok := m.restored[instance.ServeRoot]; ok {
		m.mu.Unlock()
		m.lifecycleMu.Unlock()
		return instance, nil
	}
	m.mu.Unlock()

	cmd, err = m.startInstance(ctx, instance)
	m.lifecycleMu.Unlock()
	m.notifyServeChange()
	if err != nil {
		return nil, err
	}
	return instance, nil
}

func completed(done chan struct{}) bool {
	if done == nil {
		return false
	}
	select {
	case <-done:
		return true
	default:
		return false
	}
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
	if m.serveEpochs == nil {
		m.serveEpochs = make(map[string]uint64)
	}
	m.serveEpochs[instance.ServeRoot]++
	done := make(chan struct{})
	m.processDone[instance.ServeRoot] = done
	delete(m.restored, instance.ServeRoot)
	m.mu.Unlock()
	m.persist(instance, cmd.Process.Pid)

	go func() {
		err := cmd.Wait()
		close(done)
		m.lifecycleMu.Lock()
		m.mu.Lock()
		current := m.processes[instance.ServeRoot] == cmd
		if current {
			delete(m.processes, instance.ServeRoot)
			delete(m.processDone, instance.ServeRoot)
		}
		m.mu.Unlock()
		if current {
			m.deletePersisted(instance.ServeRoot)
		}
		m.lifecycleMu.Unlock()
		m.logger.Info("opencode serve exited",
			zap.String("serveRoot", instance.ServeRoot),
			zap.String("baseURL", instance.BaseURL()),
			zap.Error(err),
		)
		if current {
			m.notifyServeChange()
		}
	}()

	if err := m.waitReady(instance, done); err != nil {
		m.logger.Error("opencode serve readiness failed",
			zap.String("serveRoot", instance.ServeRoot),
			zap.String("baseURL", instance.BaseURL()),
			zap.Error(err),
		)
		m.mu.Lock()
		if m.processes[instance.ServeRoot] == cmd {
			delete(m.processes, instance.ServeRoot)
			delete(m.processDone, instance.ServeRoot)
			delete(m.restored, instance.ServeRoot)
			m.mu.Unlock()
			m.deletePersisted(instance.ServeRoot)
			_ = cmd.Process.Kill()
		} else {
			m.mu.Unlock()
		}
		return nil, err
	}
	m.logger.Info("opencode serve ready",
		zap.String("serveRoot", instance.ServeRoot),
		zap.String("baseURL", instance.BaseURL()),
	)

	return cmd, nil
}

func (m *OpencodeManager) ServeEpoch(requestDirectory string) uint64 {
	root, err := m.serveRootForRequest(requestDirectory)
	if err != nil {
		root = requestDirectory
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.serveEpochs[root]
}

// Restart is device-scoped and project-independent: it restarts the single
// shared serve rooted at the first configured workspace root and clears all
// volatile per-project runtime/busy/error state. Durable identity mappings
// (session->directory and project path->ID) survive the restart. Runtime state
// is cleared at invalidation and again after a successful start to remove any
// writes that occurred during the lifecycle transition.
func (m *OpencodeManager) Restart(ctx context.Context) (OpencodeRestartResult, error) {
	serveRoot, err := m.serveRoot()
	if err != nil {
		return OpencodeRestartResult{}, err
	}
	m.lifecycleMu.Lock()
	instance, err := m.InstanceForRequest(serveRoot)
	if err != nil {
		m.lifecycleMu.Unlock()
		return OpencodeRestartResult{}, err
	}

	m.mu.Lock()
	cmd := m.processes[instance.ServeRoot]
	restoredPID, restored := m.restored[instance.ServeRoot]
	wasRunning := cmd != nil && cmd.Process != nil || restored
	delete(m.processes, instance.ServeRoot)
	delete(m.processDone, instance.ServeRoot)
	delete(m.restored, instance.ServeRoot)
	// sessionProjects and projectIDsByPath are durable identity mappings that
	// survive a serve restart; only volatile runtime state is cleared here.
	m.runtime = make(map[string]opencodeRuntimeState)
	m.mu.Unlock()
	m.deletePersisted(instance.ServeRoot)

	if cmd != nil && cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
	if restored && restoredPID != 0 {
		if process, err := os.FindProcess(restoredPID); err == nil {
			_ = process.Kill()
		}
	}
	if err := waitPortAvailable(ctx, instance.Host, instance.Port, 5*time.Second); err != nil {
		m.lifecycleMu.Unlock()
		m.notifyServeChange()
		return OpencodeRestartResult{}, err
	}

	cmd, err = m.startInstance(ctx, instance)
	if err == nil {
		// Clear runtime again now that the new serve is up; any runtime writes
		// that happened between the invalidation above and this point belong to
		// the old serve and must not leak into the restarted one.
		m.mu.Lock()
		m.runtime = make(map[string]opencodeRuntimeState)
		m.mu.Unlock()
	}
	m.lifecycleMu.Unlock()
	m.notifyServeChange()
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
	m.lifecycleMu.Lock()
	m.forget(requestDirectory)
	m.lifecycleMu.Unlock()
	m.notifyServeChange()
}

func (m *OpencodeManager) forget(requestDirectory string) {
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

// InvalidateRestored removes only an instance restored from persistence. A managed
// process that started concurrently is left untouched.
func (m *OpencodeManager) InvalidateRestored(requestDirectory string) bool {
	m.lifecycleMu.Lock()
	absolutePath, err := m.serveRootForRequest(requestDirectory)
	if err != nil {
		absolutePath = requestDirectory
	}
	m.mu.Lock()
	_, restored := m.restored[absolutePath]
	if restored {
		delete(m.restored, absolutePath)
		delete(m.serves, absolutePath)
		delete(m.runtime, absolutePath)
	}
	m.mu.Unlock()
	if !restored {
		m.lifecycleMu.Unlock()
		return false
	}
	m.deletePersisted(absolutePath)
	m.lifecycleMu.Unlock()
	m.notifyServeChange()
	return true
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

func (m *OpencodeManager) waitReady(instance *ServeInstance, processDone <-chan struct{}) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	ticker := time.NewTicker(200 * time.Millisecond)
	defer ticker.Stop()

	for {
		healthCtx, cancelHealth := context.WithCancel(ctx)
		type healthResult struct {
			ready bool
			err   error
		}
		result := make(chan healthResult, 1)
		go func() {
			ready, err := m.healthy(healthCtx, instance.BaseURL())
			result <- healthResult{ready: ready, err: err}
		}()
		select {
		case <-processDone:
			cancelHealth()
			return fmt.Errorf("opencode serve exited before ready")
		case health := <-result:
			cancelHealth()
			if health.ready {
				return nil
			} else if health.err != nil && ctx.Err() != nil {
				return ctx.Err()
			}
		}

		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-processDone:
			return fmt.Errorf("opencode serve exited before ready")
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
	m.lifecycleMu.Lock()
	m.mu.Lock()
	processes := make([]*exec.Cmd, 0, len(m.processes))
	for _, cmd := range m.processes {
		processes = append(processes, cmd)
	}
	m.processes = make(map[string]*exec.Cmd)
	m.processDone = make(map[string]chan struct{})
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
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
	}
	m.lifecycleMu.Unlock()
	m.notifyServeChange()
}

func (m *OpencodeManager) Status() []OpencodeServeStatus {
	m.mu.Lock()
	defer m.mu.Unlock()

	statuses := make([]OpencodeServeStatus, 0, len(m.serves))
	for serveRoot, instance := range m.serves {
		cmd := m.processes[serveRoot]
		done := m.processDone[serveRoot]
		running := cmd != nil && cmd.Process != nil && !completed(done)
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
}

func (i *ServeInstance) BaseURL() string {
	return (&url.URL{
		Scheme: "http",
		Host:   fmt.Sprintf("%s:%d", i.Host, i.Port),
	}).String()
}
