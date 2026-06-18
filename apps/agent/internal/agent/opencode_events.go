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
	emit func(protocol.Envelope) error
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
	key := targetURL
	fanout := p.eventFanoutFor(key)
	fanout.mu.Lock()
	fanout.subscribers[request.SubscriptionID] = eventSubscriber{emit: emit}
	if !fanout.running {
		streamCtx, cancel := context.WithCancel(context.Background())
		fanout.cancel = cancel
		fanout.running = true
		go p.streamEvents(streamCtx, key, targetURL, request, func(event protocol.Envelope) error {
			return p.broadcastEvent(key, event)
		})
	}
	fanout.mu.Unlock()

	go func() {
		<-ctx.Done()
		p.unsubscribeEvent(key, request.SubscriptionID)
	}()
	return nil
}

func (p *OpencodeProxy) eventFanoutFor(key string) *eventFanout {
	p.eventFanoutMu.Lock()
	defer p.eventFanoutMu.Unlock()
	if p.eventFanouts == nil {
		p.eventFanouts = map[string]*eventFanout{}
	}
	if p.eventFanouts[key] == nil {
		p.eventFanouts[key] = &eventFanout{subscribers: map[string]eventSubscriber{}}
	}
	return p.eventFanouts[key]
}

func (p *OpencodeProxy) unsubscribeEvent(key string, subscriptionID string) {
	fanout := p.eventFanoutFor(key)
	if fanout == nil {
		return
	}
	fanout.mu.Lock()
	delete(fanout.subscribers, subscriptionID)
	if len(fanout.subscribers) == 0 && fanout.cancel != nil {
		fanout.cancel()
		fanout.cancel = nil
		fanout.running = false
	}
	fanout.mu.Unlock()
}

func (p *OpencodeProxy) broadcastEvent(key string, event protocol.Envelope) error {
	fanout := p.eventFanoutFor(key)
	if fanout == nil {
		return nil
	}
	fanout.mu.Lock()
	subscribers := make([]eventSubscriber, 0, len(fanout.subscribers))
	for _, subscriber := range fanout.subscribers {
		subscribers = append(subscribers, subscriber)
	}
	fanout.mu.Unlock()

	for _, subscriber := range subscribers {
		if err := subscriber.emit(event); err != nil {
			zap.L().Warn("opencode event subscriber emit failed", zap.Error(err))
		}
	}
	return nil
}

func (p *OpencodeProxy) streamEvents(ctx context.Context, fanoutKey string, targetURL string, request protocol.Envelope, emit func(protocol.Envelope) error) {
	defer p.markEventStreamStopped(fanoutKey)
	httpRequest, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		zap.L().Warn("opencode event request failed", zap.String("requestDirectory", request.ProjectPath), zap.Error(err))
		return
	}
	client := p.HTTPClient
	if client == nil {
		client = http.DefaultClient
	}
	response, err := client.Do(httpRequest)
	if err != nil {
		if ctx.Err() == nil {
			zap.L().Warn("opencode event stream failed", zap.String("requestDirectory", request.ProjectPath), zap.String("targetURL", targetURL), zap.Error(err))
		}
		return
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		zap.L().Warn("opencode event stream returned error", zap.String("requestDirectory", request.ProjectPath), zap.Int("status", response.StatusCode))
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
		requestDirectory := request.ProjectPath
		if p.Manager != nil {
			requestDirectory = p.Manager.ServeRootForEvent(request.ProjectPath, body)
			p.Manager.ApplyEvent(requestDirectory, body)
		}
		err := emit(protocol.Envelope{Event: eventName, ProjectPath: requestDirectory, Body: body})
		dataLines = nil
		eventName = "message"
		if err != nil {
			if ctx.Err() == nil {
				zap.L().Warn("opencode event emit failed", zap.String("requestDirectory", request.ProjectPath), zap.Error(err))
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
		zap.L().Warn("opencode event stream scanner failed", zap.String("requestDirectory", request.ProjectPath), zap.Error(fmt.Errorf("scan event stream: %w", err)))
	}
}

func (p *OpencodeProxy) markEventStreamStopped(key string) {
	fanout := p.eventFanoutFor(key)
	if fanout == nil {
		return
	}
	fanout.mu.Lock()
	fanout.running = false
	fanout.cancel = nil
	fanout.mu.Unlock()
}
