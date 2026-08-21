package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"go.uber.org/zap"
)

// restoredPortWaitTimeout bounds how long invalidation/stop waits for a retired
// restored process to release its port before giving up.
const restoredPortWaitTimeout = 5 * time.Second

type OpencodeManager struct {
	config           Config
	logger           *zap.Logger
	healthy          func(context.Context, string) (bool, error)
	store            *OpencodeServeStore
	onStatusChange   func()
	statusMu         sync.Mutex
	lifecycleMu      sync.Mutex
	mu               sync.Mutex
	serves           map[string]*ServeInstance
	processes        map[string]*exec.Cmd
	processDone      map[string]chan struct{}
	restored         map[string]restoredProcess
	serveEpochs      map[string]uint64
	runtime          map[string]opencodeRuntimeState
	sessionProjects  map[string]string
	projectIDsByPath map[string]string
	envReader        processEnvReader
	// retireRetired kills a verified restored process and boundedly waits for
	// its port. Overridable for tests to simulate kill/wait failures.
	retireRetired func(proc restoredProcess, host string, port int) error
	// newServeCmd builds the command for a managed serve, including the
	// ownership token. Overridable for tests to launch a helper process.
	newServeCmd func(instance *ServeInstance, token string) *exec.Cmd
	// killProcess kills a directly-managed process. Overridable for tests to
	// simulate kill failures without signaling a live process.
	killProcess func(cmd *exec.Cmd) error
	// processAlive reports whether a restored process is still running. A dead
	// restored process is trivially safe to retire without ownership proof, so
	// callers use this to avoid trusting a stale endpoint forever. Overridable
	// for tests to simulate a live or dead restored process.
	processAlive func(pid int) bool
	// managedTokens maps each live managed serve to its ownership token so a
	// managed process that cannot be retired can be converted to a restored
	// record instead of being orphaned.
	managedTokens map[string]string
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
	m := &OpencodeManager{
		config:           config,
		logger:           logger,
		healthy:          opencodeHealthy,
		serves:           make(map[string]*ServeInstance),
		processes:        make(map[string]*exec.Cmd),
		processDone:      make(map[string]chan struct{}),
		restored:         make(map[string]restoredProcess),
		serveEpochs:      make(map[string]uint64),
		runtime:          make(map[string]opencodeRuntimeState),
		sessionProjects:  make(map[string]string),
		projectIDsByPath: make(map[string]string),
		envReader:        readProcessEnv,
		processAlive:     processAlive,
	}
	m.retireRetired = func(proc restoredProcess, host string, port int) error {
		if !m.killRestored(proc) {
			return fmt.Errorf("kill restored pid %d", proc.PID)
		}
		if err := waitPortAvailable(context.Background(), host, port, restoredPortWaitTimeout); err != nil {
			return err
		}
		return nil
	}
	m.newServeCmd = func(instance *ServeInstance, token string) *exec.Cmd {
		cmd := m.BuildServeCommand(instance)
		cmd.Env = envWithOwnershipToken(os.Environ(), token)
		return cmd
	}
	m.killProcess = func(cmd *exec.Cmd) error {
		if cmd.Process == nil {
			return nil
		}
		return cmd.Process.Kill()
	}
	m.managedTokens = make(map[string]string)
	return m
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
			// Not a workspace this agent will ever manage: the agent will never
			// start a serve for this root, so the stale record can be dropped.
			_ = store.delete(serve.ServeRoot)
			continue
		}
		instance := &ServeInstance{ServeRoot: absolutePath, Host: serve.Host, Port: serve.Port, ProjectID: m.projectIDsByPath[absolutePath]}
		ready, err := m.healthy(ctx, instance.BaseURL())
		if err == nil && ready {
			m.registerRestored(absolutePath, instance, serve)
			continue
		}
		// Unhealthy. A persisted process that no longer exists is trivially safe
		// to retire: there is nothing to kill and its port is free, so the stale
		// record can be dropped and EnsureRunning will start a fresh serve.
		// Only a live process needs verified ownership before retirement, so an
		// unrelated process that reused the PID is never killed.
		proc := restoredProcess{PID: serve.PID, Token: serve.OwnershipToken}
		if !m.processAlive(serve.PID) {
			if err := m.retireRetired(proc, serve.Host, serve.Port); err == nil {
				_ = store.delete(serve.ServeRoot)
				m.logger.Info("opencode serve retired on restore; process gone",
					zap.String("serveRoot", absolutePath),
					zap.String("baseURL", instance.BaseURL()),
					zap.Int("pid", serve.PID),
				)
				continue
			}
			m.logger.Warn("opencode serve retirement failed on restore; preserved",
				zap.String("serveRoot", absolutePath),
				zap.String("baseURL", instance.BaseURL()),
				zap.Int("pid", serve.PID),
			)
			m.registerRestored(absolutePath, instance, serve)
			continue
		}
		if m.verifyRestoredOwnership(proc) && m.retireRetired(proc, serve.Host, serve.Port) == nil {
			_ = store.delete(serve.ServeRoot)
			m.logger.Info("opencode serve retired on restore",
				zap.String("serveRoot", absolutePath),
				zap.String("baseURL", instance.BaseURL()),
				zap.Int("pid", serve.PID),
			)
			continue
		}
		m.registerRestored(absolutePath, instance, serve)
		if proc.Token == "" {
			m.logger.Warn("opencode serve restored without verifiable ownership; preserved",
				zap.String("serveRoot", absolutePath),
				zap.String("baseURL", instance.BaseURL()),
				zap.Int("pid", serve.PID),
			)
		} else {
			m.logger.Warn("opencode serve retirement failed on restore; preserved",
				zap.String("serveRoot", absolutePath),
				zap.String("baseURL", instance.BaseURL()),
				zap.Int("pid", serve.PID),
			)
		}
	}
	m.notifyServeChange()
	return nil
}

// registerRestored records an unhealthy or healthy restored serve in memory and,
// if the persisted path differs from the absolute workspace root, rewrites the
// persisted row to the absolute path.
func (m *OpencodeManager) registerRestored(absolutePath string, instance *ServeInstance, serve persistedOpencodeServe) {
	m.mu.Lock()
	m.serves[absolutePath] = instance
	m.restored[absolutePath] = restoredProcess{PID: serve.PID, Token: serve.OwnershipToken}
	if m.serveEpochs == nil {
		m.serveEpochs = make(map[string]uint64)
	}
	m.serveEpochs[absolutePath]++
	m.mu.Unlock()
	if serve.ServeRoot != absolutePath && m.store != nil {
		if err := m.store.delete(serve.ServeRoot); err != nil {
			m.logger.Warn("delete persisted opencode serve failed", zap.String("serveRoot", serve.ServeRoot), zap.Error(err))
		}
		_ = m.store.upsert(persistedOpencodeServe{ServeRoot: absolutePath, Host: serve.Host, Port: serve.Port, PID: serve.PID, StartedAt: serve.StartedAt, OwnershipToken: serve.OwnershipToken})
	}
	m.logger.Info("opencode serve restored",
		zap.String("serveRoot", absolutePath),
		zap.String("baseURL", instance.BaseURL()),
		zap.Int("pid", serve.PID),
	)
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
	token, err := generateOwnershipToken()
	if err != nil {
		return nil, err
	}
	cmd := m.newServeCmd(instance, token)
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
	m.managedTokens[instance.ServeRoot] = token
	m.mu.Unlock()
	m.persist(instance, cmd.Process.Pid, token)

	go func() {
		err := cmd.Wait()
		close(done)
		m.lifecycleMu.Lock()
		m.mu.Lock()
		current := m.processes[instance.ServeRoot] == cmd
		if current {
			delete(m.processes, instance.ServeRoot)
			delete(m.processDone, instance.ServeRoot)
			delete(m.managedTokens, instance.ServeRoot)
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
	restoredProc, restored := m.restored[instance.ServeRoot]
	managedToken := m.managedTokens[instance.ServeRoot]
	wasRunning := cmd != nil && cmd.Process != nil || restored
	m.mu.Unlock()

	// Retire the directly-managed process (we launched it). The entry is left in
	// the maps while the kill runs so the wait goroutine can coordinate cleanup:
	// on success we remove the entry ourselves (the goroutine then sees it absent
	// and skips), on failure we leave it (process still running, still tracked).
	if cmd != nil && cmd.Process != nil {
		if err := m.killProcess(cmd); err != nil && !isProcessGone(err) {
			// Kill failed: the entry is still present and the process is still
			// running, so EnsureRunning keeps referencing it. Nothing to restore.
			m.lifecycleMu.Unlock()
			m.notifyServeChange()
			return OpencodeRestartResult{}, fmt.Errorf("restart %s: kill managed process: %w", instance.ServeRoot, err)
		}
		// Kill succeeded (or process already gone): retire tracking so the wait
		// goroutine treats it as externally retired and skips its own cleanup.
		m.mu.Lock()
		delete(m.processes, instance.ServeRoot)
		delete(m.processDone, instance.ServeRoot)
		delete(m.managedTokens, instance.ServeRoot)
		m.mu.Unlock()
		if err := waitPortAvailable(ctx, instance.Host, instance.Port, 5*time.Second); err != nil {
			// Port not freed: convert managed -> restored so EnsureRunning won't
			// start a duplicate on the occupied port.
			m.mu.Lock()
			m.restored[instance.ServeRoot] = restoredProcess{PID: cmd.Process.Pid, Token: managedToken}
			m.mu.Unlock()
			m.lifecycleMu.Unlock()
			m.notifyServeChange()
			return OpencodeRestartResult{}, err
		}
		m.deletePersisted(instance.ServeRoot)
	}

	// Retire the restored process only after it is dead or ownership is verified
	// and the port is released. On any failure preserve restored+serve+store and
	// return an error so the old serve is never orphaned.
	if restored && restoredProc.PID != 0 {
		if m.processAlive(restoredProc.PID) && !m.verifyRestoredOwnership(restoredProc) {
			return m.abortRestartLocked(instance.ServeRoot, restoredProc,
				fmt.Errorf("restart %s: cannot verify ownership of restored pid %d", instance.ServeRoot, restoredProc.PID))
		}
		if err := m.retireRetired(restoredProc, instance.Host, instance.Port); err != nil {
			return m.abortRestartLocked(instance.ServeRoot, restoredProc,
				fmt.Errorf("restart %s: cannot retire restored pid %d: %w", instance.ServeRoot, restoredProc.PID, err))
		}
	}

	// Retirement confirmed: clear volatile runtime state and restored tracking.
	m.mu.Lock()
	delete(m.restored, instance.ServeRoot)
	m.runtime = make(map[string]opencodeRuntimeState)
	m.mu.Unlock()
	if restored {
		m.deletePersisted(instance.ServeRoot)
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

// abortRestartLocked restores the restored record that Restart had cleared,
// releases the lifecycle mutex, and bails with err so the serve is left in its
// pre-restart state instead of being orphaned.
func (m *OpencodeManager) abortRestartLocked(serveRoot string, proc restoredProcess, err error) (OpencodeRestartResult, error) {
	m.mu.Lock()
	m.restored[serveRoot] = proc
	m.mu.Unlock()
	m.lifecycleMu.Unlock()
	m.notifyServeChange()
	return OpencodeRestartResult{}, err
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
//
// To avoid killing an unrelated process that reused a stale PID, a restored
// process is retired only when it is dead or the live target PID's environment
// proves the ownership token we persisted when we launched it. A dead process
// is trivially safe to retire; a verified live match kills the process,
// boundedly waits for the port, then removes tracking and the store row. An
// alive-but-unverifiable process, token absence, mismatch, unverifiable env,
// kill failure, or wait timeout preserves tracking and the store row and
// returns false, so the proxy does not retry into a duplicate serve.
func (m *OpencodeManager) InvalidateRestored(requestDirectory string) bool {
	m.lifecycleMu.Lock()
	absolutePath, err := m.serveRootForRequest(requestDirectory)
	if err != nil {
		absolutePath = requestDirectory
	}
	m.mu.Lock()
	restoredProc, restored := m.restored[absolutePath]
	m.mu.Unlock()
	if !restored {
		m.lifecycleMu.Unlock()
		return false
	}

	if m.processAlive(restoredProc.PID) && !m.verifyRestoredOwnership(restoredProc) {
		m.lifecycleMu.Unlock()
		return false
	}
	m.mu.Lock()
	instance := m.serves[absolutePath]
	m.mu.Unlock()
	if instance == nil {
		m.lifecycleMu.Unlock()
		return false
	}
	if err := m.retireRetired(restoredProc, instance.Host, instance.Port); err != nil {
		m.lifecycleMu.Unlock()
		return false
	}

	m.mu.Lock()
	delete(m.restored, absolutePath)
	delete(m.serves, absolutePath)
	delete(m.runtime, absolutePath)
	m.mu.Unlock()
	m.deletePersisted(absolutePath)
	m.lifecycleMu.Unlock()
	m.notifyServeChange()
	return true
}

// verifyRestoredOwnership reports whether the live target PID's environment
// carries the ownership token we persisted. A missing/unverifiable token or a
// mismatch returns false so callers fail closed.
func (m *OpencodeManager) verifyRestoredOwnership(proc restoredProcess) bool {
	if proc.PID == 0 || proc.Token == "" || m.envReader == nil {
		return false
	}
	env, err := m.envReader(proc.PID)
	if err != nil {
		return false
	}
	return env[ownershipEnvVar] == proc.Token
}

// killRestored sends SIGKILL to a restored process. A missing process is not an
// error: the process may have already exited.
func (m *OpencodeManager) killRestored(proc restoredProcess) bool {
	if proc.PID == 0 {
		return true
	}
	process, err := os.FindProcess(proc.PID)
	if err != nil {
		return false
	}
	if err := process.Kill(); err != nil {
		if !isProcessGone(err) {
			m.logger.Warn("kill restored opencode serve failed",
				zap.Int("pid", proc.PID),
				zap.Error(err),
			)
			return false
		}
	}
	return true
}

// isProcessGone reports whether an error from killing a process means the
// process no longer exists, which is a successful no-op for retirement.
func isProcessGone(err error) bool {
	if err == nil {
		return true
	}
	if strings.Contains(err.Error(), "process already finished") {
		return true
	}
	return errors.Is(err, syscall.ESRCH)
}

// processAlive reports whether a process with the given PID is running. A dead
// or never-existing process returns false; a live process (even one that cannot
// be signaled due to permissions) returns true so callers fail closed rather
// than retire a process they cannot prove is gone.
func processAlive(pid int) bool {
	if pid <= 0 {
		return false
	}
	process, err := os.FindProcess(pid)
	if err != nil {
		return false
	}
	if err := process.Signal(syscall.Signal(0)); err != nil {
		return !isProcessGone(err)
	}
	return true
}

func (m *OpencodeManager) persist(instance *ServeInstance, pid int, token string) {
	if m.store == nil || pid == 0 {
		return
	}
	if err := m.store.upsert(persistedOpencodeServe{ServeRoot: instance.ServeRoot, Host: instance.Host, Port: instance.Port, PID: pid, OwnershipToken: token}); err != nil {
		m.logger.Warn("persist opencode serve failed", zap.String("serveRoot", instance.ServeRoot), zap.Error(err))
	}
}

func (m *OpencodeManager) deletePersisted(serveRoot string) {
	m.mu.Lock()
	delete(m.managedTokens, serveRoot)
	m.mu.Unlock()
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

// StopAll retires every directly-managed process and every restored process
// whose ownership can be verified. Restored processes whose ownership cannot be
// verified (legacy record without a token, mismatched token, unverifiable
// environment, or unsupported platform) are preserved: their tracking and store
// row are left intact so the agent does not kill an unrelated process that
// reused a stale PID.
//
// A restored process is removed from tracking and its store row is deleted only
// after it has been killed and its port released successfully; a failed
// retirement leaves the record restored+served+persistent. Store rows for
// directly-managed serves are always safe to delete because the agent launched
// them.
func (m *OpencodeManager) StopAll() {
	m.lifecycleMu.Lock()
	m.mu.Lock()
	// Snapshot directly-managed processes to kill.
	type managedCmd struct {
		root  string
		cmd   *exec.Cmd
		done  chan struct{}
		token string
	}
	managed := make([]managedCmd, 0, len(m.processes))
	for root, cmd := range m.processes {
		managed = append(managed, managedCmd{root: root, cmd: cmd, done: m.processDone[root], token: m.managedTokens[root]})
	}
	// Snapshot serves before clearing, so retired restored processes can wait
	// for their port after being removed from tracking.
	serves := make(map[string]*ServeInstance, len(m.serves))
	for root, instance := range m.serves {
		serves[root] = instance
	}
	// Partition restored processes: retire verified or dead ones, preserve only
	// live-but-unverifiable records (and their store rows) so an unrelated
	// process that reused the PID is never killed.
	retire := make(map[string]restoredProcess)
	preserve := make(map[string]restoredProcess)
	for root, proc := range m.restored {
		if m.processAlive(proc.PID) && !m.verifyRestoredOwnership(proc) {
			preserve[root] = proc
		} else {
			retire[root] = proc
		}
	}
	m.processes = make(map[string]*exec.Cmd)
	m.processDone = make(map[string]chan struct{})
	m.serves = make(map[string]*ServeInstance)
	m.runtime = make(map[string]opencodeRuntimeState)
	m.sessionProjects = make(map[string]string)
	m.projectIDsByPath = make(map[string]string)
	m.restored = preserve
	for root, instance := range serves {
		if _, ok := preserve[root]; ok {
			m.serves[root] = instance
		}
	}
	m.mu.Unlock()

	// Kill directly-managed processes and boundedly wait for their ports so an
	// immediate restart does not land on a port still held by the old process.
	// A failed kill preserves the managed tracking/store row so EnsureRunning
	// cannot start a duplicate serve. A successful kill whose port is not freed
	// is converted to a restored (blocking) record for the same reason. A clean
	// successful kill drops the entry from the maps; the wait goroutine then sees
	// an absent entry and skips its own cleanup, so we delete managedTokens here.
	failedManaged := make(map[string]struct{})
	blockedManaged := make(map[string]restoredProcess)
	for _, mc := range managed {
		if err := m.killProcess(mc.cmd); err != nil && !isProcessGone(err) {
			// Keep tracking only while the process is still alive. The maps were
			// cleared at the start, so a process that already exited saw an absent
			// entry and the wait goroutine skipped its cleanup; drop it here too.
			if completed(mc.done) {
				m.deletePersisted(mc.root)
				continue
			}
			m.logger.Warn("kill managed opencode serve failed",
				zap.String("serveRoot", mc.root),
				zap.Int("pid", mc.cmd.Process.Pid),
				zap.Error(err),
			)
			failedManaged[mc.root] = struct{}{}
			continue
		}
		// Kill succeeded (or process already gone): the maps entry was already
		// cleared at the start, so delete managedTokens here because the wait
		// goroutine will see an absent entry and skip its own cleanup.
		m.mu.Lock()
		delete(m.managedTokens, mc.root)
		m.mu.Unlock()
		if instance := serves[mc.root]; instance != nil {
			if err := waitPortAvailable(context.Background(), instance.Host, instance.Port, restoredPortWaitTimeout); err != nil {
				m.logger.Warn("wait for managed opencode port failed",
					zap.String("serveRoot", mc.root),
					zap.Error(err),
				)
				blockedManaged[mc.root] = restoredProcess{PID: mc.cmd.Process.Pid, Token: mc.token}
			}
		}
	}

	// Retire verified restored processes. A failure to kill or release the port
	// means the record must remain restored+served+persistent, so we only delete
	// the store row for processes we retired cleanly.
	failed := make(map[string]restoredProcess)
	for root, proc := range retire {
		host, port := "", 0
		if instance := serves[root]; instance != nil {
			host, port = instance.Host, instance.Port
		}
		if err := m.retireRetired(proc, host, port); err != nil {
			failed[root] = proc
		}
	}

	// Restore managed processes whose kill failed so tracking, serves, and the
	// store row remain consistent.
	if len(failedManaged) > 0 {
		m.mu.Lock()
		for _, mc := range managed {
			if _, ok := failedManaged[mc.root]; !ok {
				continue
			}
			m.processes[mc.root] = mc.cmd
			m.processDone[mc.root] = mc.done
			m.managedTokens[mc.root] = mc.token
			if instance, ok := serves[mc.root]; ok {
				m.serves[mc.root] = instance
			}
		}
		m.mu.Unlock()
	}

	// Convert managed processes whose port was not freed into restored
	// (blocking) records so EnsureRunning keeps referencing the endpoint and
	// never starts a duplicate on the occupied port.
	if len(blockedManaged) > 0 {
		m.mu.Lock()
		for root, proc := range blockedManaged {
			delete(m.managedTokens, root)
			m.restored[root] = proc
			if instance, ok := serves[root]; ok {
				m.serves[root] = instance
			}
		}
		m.mu.Unlock()
	}

	// Delete store rows for cleanly-killed managed serves and cleanly retired
	// restored serves. Preserve rows for unverified restored serves, any restored
	// serve whose retirement failed, any managed serve whose kill failed, and any
	// managed serve whose port was not freed.
	if m.store != nil {
		if rows, err := m.store.list(); err == nil {
			for _, row := range rows {
				if _, keep := preserve[row.ServeRoot]; keep {
					continue
				}
				if _, keep := failed[row.ServeRoot]; keep {
					continue
				}
				if _, keep := failedManaged[row.ServeRoot]; keep {
					continue
				}
				if _, keep := blockedManaged[row.ServeRoot]; keep {
					continue
				}
				if err := m.store.delete(row.ServeRoot); err != nil {
					m.logger.Warn("delete opencode serve row failed",
						zap.String("serveRoot", row.ServeRoot),
						zap.Error(err),
					)
				}
			}
		}
	}

	// Re-add restored processes whose retirement failed so tracking, serves, and
	// the store row remain consistent.
	if len(failed) > 0 {
		m.mu.Lock()
		for root, proc := range failed {
			m.restored[root] = proc
			if instance, ok := serves[root]; ok {
				m.serves[root] = instance
			}
		}
		m.mu.Unlock()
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
		} else if restoredProc, ok := m.restored[serveRoot]; ok {
			running = true
			restored = true
			pid = restoredProc.PID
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

// SetStatusChange sets the status-change callback under a dedicated mutex so
// concurrent invocation cannot race with assignment. The callback is invoked
// outside the lock (see InvokeStatusChange) so a slow or reentrant callback
// cannot deadlock the manager.
func (m *OpencodeManager) SetStatusChange(fn func()) {
	m.statusMu.Lock()
	m.onStatusChange = fn
	m.statusMu.Unlock()
}

// InvokeStatusChange copies the current callback under the status mutex and
// invokes it outside the lock. This decouples the callback's execution from
// the manager's internal locking and makes concurrent Set/Invoke safe.
func (m *OpencodeManager) InvokeStatusChange() {
	m.statusMu.Lock()
	fn := m.onStatusChange
	m.statusMu.Unlock()
	if fn != nil {
		fn()
	}
}

func (m *OpencodeManager) notifyStatusChange() {
	m.InvokeStatusChange()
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
