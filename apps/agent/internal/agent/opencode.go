package agent

import (
	"context"
	"fmt"
	"net/url"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
)

type OpencodeManager struct {
	config    Config
	mu        sync.Mutex
	instances map[string]*ProjectInstance
	processes map[string]*exec.Cmd
}

type ProjectInstance struct {
	ProjectPath string
	Host        string
	Port        int
}

func NewOpencodeManager(config Config) *OpencodeManager {
	return &OpencodeManager{
		config:    config,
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

func (m *OpencodeManager) BuildServeCommand(ctx context.Context, instance *ProjectInstance) *exec.Cmd {
	cmd := exec.CommandContext(
		ctx,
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

	cmd = m.BuildServeCommand(ctx, instance)
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("start opencode serve: %w", err)
	}

	m.mu.Lock()
	m.processes[instance.ProjectPath] = cmd
	m.mu.Unlock()

	go func() {
		_ = cmd.Wait()
		m.mu.Lock()
		if m.processes[instance.ProjectPath] == cmd {
			delete(m.processes, instance.ProjectPath)
		}
		m.mu.Unlock()
	}()

	return instance, nil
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

func (i *ProjectInstance) BaseURL() string {
	return (&url.URL{
		Scheme: "http",
		Host:   fmt.Sprintf("%s:%d", i.Host, i.Port),
	}).String()
}
