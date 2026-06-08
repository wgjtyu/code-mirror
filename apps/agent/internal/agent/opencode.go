package agent

import (
	"context"
	"fmt"
	"net/url"
	"os/exec"
	"path/filepath"
	"sync"
)

type OpencodeManager struct {
	config    Config
	mu        sync.Mutex
	instances map[string]*ProjectInstance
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
	}
}

func (m *OpencodeManager) InstanceForProject(projectPath string) (*ProjectInstance, error) {
	absolutePath, err := filepath.Abs(projectPath)
	if err != nil {
		return nil, fmt.Errorf("resolve project path: %w", err)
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

func (i *ProjectInstance) BaseURL() string {
	return (&url.URL{
		Scheme: "http",
		Host:   fmt.Sprintf("%s:%d", i.Host, i.Port),
	}).String()
}
