package agent

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

func (p *OpencodeProxy) SubscribeEvents(ctx context.Context, request protocol.Envelope, emit func(protocol.Envelope) error) error {
	baseURL, err := p.baseURL(ctx, request.ProjectPath)
	if err != nil {
		return err
	}
	targetURL, err := joinURL(baseURL, "/event", "")
	if err != nil {
		return err
	}

	go p.streamEvents(ctx, targetURL, request, emit)
	return nil
}

func (p *OpencodeProxy) streamEvents(ctx context.Context, targetURL string, request protocol.Envelope, emit func(protocol.Envelope) error) {
	httpRequest, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		zap.L().Warn("opencode event request failed", zap.String("projectPath", request.ProjectPath), zap.Error(err))
		return
	}
	client := p.HTTPClient
	if client == nil {
		client = http.DefaultClient
	}
	response, err := client.Do(httpRequest)
	if err != nil {
		if ctx.Err() == nil {
			zap.L().Warn("opencode event stream failed", zap.String("projectPath", request.ProjectPath), zap.String("targetURL", targetURL), zap.Error(err))
		}
		return
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		zap.L().Warn("opencode event stream returned error", zap.String("projectPath", request.ProjectPath), zap.Int("status", response.StatusCode))
		return
	}

	scanner := bufio.NewScanner(response.Body)
	scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	eventName := "message"
	var dataLines []string
	flush := func() bool {
		if len(dataLines) == 0 {
			eventName = "message"
			return true
		}
		data := strings.Join(dataLines, "\n")
		body := json.RawMessage(data)
		if !json.Valid(body) {
			encoded, _ := json.Marshal(data)
			body = encoded
		}
		projectPath := request.ProjectPath
		if p.Manager != nil {
			projectPath = p.Manager.ProjectPathForEvent(request.ProjectPath, body)
			p.Manager.ApplyEvent(projectPath, body)
		}
		err := emit(protocol.Envelope{Event: eventName, ProjectPath: projectPath, Body: body})
		dataLines = nil
		eventName = "message"
		if err != nil {
			if ctx.Err() == nil {
				zap.L().Warn("opencode event emit failed", zap.String("projectPath", request.ProjectPath), zap.Error(err))
			}
			return false
		}
		return true
	}
	for scanner.Scan() {
		line := scanner.Text()
		if line == "" {
			if !flush() {
				return
			}
			continue
		}
		if strings.HasPrefix(line, ":") {
			continue
		}
		field, value, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		value = strings.TrimPrefix(value, " ")
		switch field {
		case "event":
			if value != "" {
				eventName = value
			}
		case "data":
			dataLines = append(dataLines, value)
		}
	}
	if !flush() {
		return
	}
	if err := scanner.Err(); err != nil && ctx.Err() == nil {
		zap.L().Warn("opencode event stream scanner failed", zap.String("projectPath", request.ProjectPath), zap.Error(fmt.Errorf("scan event stream: %w", err)))
	}
}
