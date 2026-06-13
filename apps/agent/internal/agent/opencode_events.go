package agent

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

type eventSubscriber struct {
	projectPath string
	emit        func(protocol.Envelope) error
}

type eventFanout struct {
	mu          sync.Mutex
	subscribers map[string]eventSubscriber
	cancel      context.CancelFunc
	running     bool
}

func (p *OpencodeProxy) SubscribeEvents(ctx context.Context, request protocol.Envelope, emit func(protocol.Envelope) error) error {
	if request.SubscriptionID == "" {
		return fmt.Errorf("event subscription id is required")
	}
	baseURL, err := p.baseURL(ctx, request.ProjectPath)
	if err != nil {
		return err
	}
	targetURL, err := joinURL(baseURL, "/event", "")
	if err != nil {
		return err
	}
	p.ensureEventFanout()
	p.eventFanout.mu.Lock()
	p.eventFanout.subscribers[request.SubscriptionID] = eventSubscriber{projectPath: request.ProjectPath, emit: emit}
	if !p.eventFanout.running {
		streamCtx, cancel := context.WithCancel(context.Background())
		p.eventFanout.cancel = cancel
		p.eventFanout.running = true
		go p.streamEvents(streamCtx, targetURL, request, p.broadcastEvent)
	}
	p.eventFanout.mu.Unlock()

	go func() {
		<-ctx.Done()
		p.unsubscribeEvent(request.SubscriptionID)
	}()
	return nil
}

func (p *OpencodeProxy) ensureEventFanout() {
	if p.eventFanout != nil {
		return
	}
	p.eventFanout = &eventFanout{subscribers: map[string]eventSubscriber{}}
}

func (p *OpencodeProxy) unsubscribeEvent(subscriptionID string) {
	if p.eventFanout == nil {
		return
	}
	p.eventFanout.mu.Lock()
	delete(p.eventFanout.subscribers, subscriptionID)
	if len(p.eventFanout.subscribers) == 0 && p.eventFanout.cancel != nil {
		p.eventFanout.cancel()
		p.eventFanout.cancel = nil
		p.eventFanout.running = false
	}
	p.eventFanout.mu.Unlock()
}

func (p *OpencodeProxy) broadcastEvent(event protocol.Envelope) error {
	if p.eventFanout == nil {
		return nil
	}
	p.eventFanout.mu.Lock()
	subscribers := make([]eventSubscriber, 0, len(p.eventFanout.subscribers))
	for _, subscriber := range p.eventFanout.subscribers {
		subscribers = append(subscribers, subscriber)
	}
	p.eventFanout.mu.Unlock()

	for _, subscriber := range subscribers {
		if event.ProjectPath != "" && subscriber.projectPath != "" && event.ProjectPath != subscriber.projectPath {
			continue
		}
		if err := subscriber.emit(event); err != nil {
			zap.L().Warn("opencode event subscriber emit failed", zap.String("projectPath", subscriber.projectPath), zap.Error(err))
		}
	}
	return nil
}

func (p *OpencodeProxy) streamEvents(ctx context.Context, targetURL string, request protocol.Envelope, emit func(protocol.Envelope) error) {
	defer p.markEventStreamStopped()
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

func (p *OpencodeProxy) markEventStreamStopped() {
	if p.eventFanout == nil {
		return
	}
	p.eventFanout.mu.Lock()
	p.eventFanout.running = false
	p.eventFanout.cancel = nil
	p.eventFanout.mu.Unlock()
}
