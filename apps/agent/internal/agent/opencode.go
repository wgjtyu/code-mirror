package agent

import (
	"context"
	"fmt"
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
	config    Config
	logger    *zap.Logger
	healthy   func(context.Context, string) (bool, error)
	mu        sync.Mutex
	instances map[string]*ProjectInstance
	processes map[string]*exec.Cmd
}

type ProjectInstance struct {
	ProjectPath string
	Host        string
	Port        int
}

type OpencodeServeStatus struct {
	ProjectPath string `json:"projectPath"`
	BaseURL     string `json:"baseURL"`
	Host        string `json:"host"`
	Port        int    `json:"port"`
	Running     bool   `json:"running"`
	PID         int    `json:"pid,omitempty"`
}

func NewOpencodeManager(config Config, loggers ...*zap.Logger) *OpencodeManager {
	logger := zap.L()
	if len(loggers) > 0 && loggers[0] != nil {
		logger = loggers[0]
	}
	return &OpencodeManager{
		config:    config,
		logger:    logger,
		healthy:   opencodeHealthy,
		instances: make(map[string]*ProjectInstance),
		processes: make(map[string]*exec.Cmd),
	}
}

func (m *OpencodeManager) InstanceForProject(projectPath string) (*ProjectInstance, error) {
	absolutePath, err := filepath.Abs(projectPath)
	if err != nil {
		return nil, fmt.Errorf("resolve project path: %w", err)
	}
	if !m.isWorkspaceAllowed(absolutePath) {
		return nil, fmt.Errorf("project path is outside allowed workspace roots")
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	if instance, ok := m.instances[absolutePath]; ok {
		return instance, nil
	}

	instance := &ProjectInstance{
		ProjectPath: absolutePath,
		Host:        m.config.OpencodeHost,
		Port:        m.config.PortBase + len(m.instances),
	}
	m.instances[absolutePath] = instance
	return instance, nil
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
	m.mu.Unlock()

	go func() {
		err := cmd.Wait()
		m.mu.Lock()
		if m.processes[instance.ProjectPath] == cmd {
			delete(m.processes, instance.ProjectPath)
		}
		m.mu.Unlock()
		m.logger.Info("opencode serve exited",
			zap.String("projectPath", instance.ProjectPath),
			zap.String("baseURL", instance.BaseURL()),
			zap.Error(err),
		)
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
	m.mu.Unlock()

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
		status := OpencodeServeStatus{
			ProjectPath: instance.ProjectPath,
			BaseURL:     instance.BaseURL(),
			Host:        instance.Host,
			Port:        instance.Port,
			Running:     running,
		}
		if running {
			status.PID = cmd.Process.Pid
		}
		statuses = append(statuses, status)
	}
	return statuses
}

func (i *ProjectInstance) BaseURL() string {
	return (&url.URL{
		Scheme: "http",
		Host:   fmt.Sprintf("%s:%d", i.Host, i.Port),
	}).String()
}
