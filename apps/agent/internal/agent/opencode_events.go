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
	if strings.TrimSpace(request.ProjectPath) == "" && p.Manager != nil {
		return p.subscribeMergedEvents(ctx, request, emit)
	}
	return p.subscribeServeEvents(ctx, request, request.SubscriptionID, emit)
}

func (p *OpencodeProxy) subscribeServeEvents(ctx context.Context, request protocol.Envelope, subscriptionID string, emit func(protocol.Envelope) error) error {
	baseURL, err := p.baseURL(ctx, request.ProjectPath)
	if err != nil {
		return err
	}
	targetURL, err := joinURL(baseURL, "/event", "")
	if err != nil {
		return err
	}
	return p.subscribeEventURL(ctx, request, subscriptionID, targetURL, emit)
}

func (p *OpencodeProxy) subscribeEventURL(ctx context.Context, request protocol.Envelope, subscriptionID string, targetURL string, emit func(protocol.Envelope) error) error {
	key := targetURL
	fanout := p.eventFanoutFor(key)
	fanout.mu.Lock()
	fanout.subscribers[subscriptionID] = eventSubscriber{emit: emit}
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
		p.unsubscribeEvent(key, subscriptionID)
	}()
	return nil
}

func (p *OpencodeProxy) subscribeMergedEvents(ctx context.Context, request protocol.Envelope, emit func(protocol.Envelope) error) error {
	subscriptions := map[string]string{}
	subscribeCurrent := func() {
		current := map[string]bool{}
		for _, instance := range p.Manager.ManagedEventServes() {
			if instance == nil || instance.ServeRoot == "" {
				continue
			}
			current[instance.ServeRoot] = true
			targetURL, err := joinURL(instance.BaseURL(), "/event", "")
			if err != nil {
				zap.L().Warn("opencode merged event url failed", zap.String("requestDirectory", instance.ServeRoot), zap.Error(err))
				continue
			}
			childID := subscriptions[instance.ServeRoot]
			if childID != "" && p.eventFanoutRunning(targetURL) {
				continue
			}
			if childID == "" {
				childID = request.SubscriptionID + "\x00" + instance.ServeRoot
			}
			childRequest := request
			childRequest.ProjectID = instance.ProjectID
			childRequest.ProjectPath = instance.ServeRoot
			if err := p.subscribeEventURL(ctx, childRequest, childID, targetURL, emit); err != nil {
				zap.L().Warn("opencode merged event subscribe failed", zap.String("requestDirectory", instance.ServeRoot), zap.Error(err))
				continue
			}
			subscriptions[instance.ServeRoot] = childID
		}
		for serveRoot, childID := range subscriptions {
			if current[serveRoot] {
				continue
			}
			delete(subscriptions, serveRoot)
			p.unsubscribeEventBySubscriptionID(childID)
		}
	}
	changes, releaseChanges := p.Manager.SubscribeServeChanges()
	subscribeCurrent()
	go func() {
		defer releaseChanges()
		for {
			select {
			case <-ctx.Done():
				return
			case _, ok := <-changes:
				if !ok {
					return
				}
				subscribeCurrent()
			}
		}
	}()
	return nil
}

func (p *OpencodeProxy) unsubscribeEventBySubscriptionID(subscriptionID string) {
	p.eventFanoutMu.Lock()
	keys := make([]string, 0, len(p.eventFanouts))
	for key := range p.eventFanouts {
		keys = append(keys, key)
	}
	p.eventFanoutMu.Unlock()
	for _, key := range keys {
		p.unsubscribeEvent(key, subscriptionID)
	}
}

func (p *OpencodeProxy) eventFanoutRunning(key string) bool {
	fanout := p.eventFanoutFor(key)
	fanout.mu.Lock()
	defer fanout.mu.Unlock()
	return fanout.running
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
		debug := opencodeEventDebug(body)
		if shouldLogOpencodeEventDebug(debug.EventType) {
			zap.L().Info("opencode event received",
				zap.String("eventType", debug.EventType),
				zap.String("sessionID", debug.SessionID),
				zap.String("messageID", debug.MessageID),
				zap.String("partID", debug.PartID),
				zap.String("projectPath", requestDirectory),
				zap.String("projectID", request.ProjectID),
				zap.Bool("hasPartSessionID", debug.HasPartSessionID),
				zap.Bool("hasPartMessageID", debug.HasPartMessageID),
			)
		}
		compressedBody, compression, err := compressImportantFieldsInRawJSON(body)
		if err != nil {
			zap.L().Warn("opencode event compression failed", zap.String("requestDirectory", request.ProjectPath), zap.Error(err))
			compressedBody = body
		}
		if compression.Fields > 0 {
			body = compressedBody
			zap.L().Info("opencode event compressed",
				zap.String("eventType", debug.EventType),
				zap.String("sessionID", debug.SessionID),
				zap.String("messageID", debug.MessageID),
				zap.String("partID", debug.PartID),
				zap.Int("compressionFields", compression.Fields),
				zap.Int("compressionInputBytes", compression.InputBytes),
				zap.Int("compressionOutputBytes", compression.CompressedBytes),
				zap.Duration("compressionDuration", compression.Duration),
			)
		}
		err = emit(protocol.Envelope{Event: eventName, ProjectID: request.ProjectID, ProjectPath: requestDirectory, Body: body})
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

type opencodeEventDebugInfo struct {
	EventType        string
	SessionID        string
	MessageID        string
	PartID           string
	HasPartSessionID bool
	HasPartMessageID bool
}

func opencodeEventDebug(body json.RawMessage) opencodeEventDebugInfo {
	var value any
	if len(body) == 0 || json.Unmarshal(body, &value) != nil {
		return opencodeEventDebugInfo{}
	}
	return opencodeEventDebugInfo{
		EventType:        stringFromAny(value, "type"),
		SessionID:        firstStringFromAny(value, []string{"sessionID", "sessionId"}, []string{"properties", "sessionID"}, []string{"properties", "sessionId"}, []string{"properties", "part", "sessionID"}, []string{"properties", "part", "sessionId"}),
		MessageID:        firstStringFromAny(value, []string{"messageID", "messageId"}, []string{"properties", "messageID"}, []string{"properties", "messageId"}, []string{"properties", "info", "id"}, []string{"properties", "part", "messageID"}, []string{"properties", "part", "messageId"}),
		PartID:           firstStringFromAny(value, []string{"partID", "partId"}, []string{"properties", "partID"}, []string{"properties", "partId"}, []string{"properties", "part", "id"}),
		HasPartSessionID: firstStringFromAny(value, []string{"properties", "part", "sessionID"}, []string{"properties", "part", "sessionId"}) != "",
		HasPartMessageID: firstStringFromAny(value, []string{"properties", "part", "messageID"}, []string{"properties", "part", "messageId"}) != "",
	}
}

func shouldLogOpencodeEventDebug(eventType string) bool {
	switch eventType {
	case "message.updated", "message.part.updated", "message.part.removed", "session.idle", "session.status":
		return true
	default:
		return false
	}
}

func firstStringFromAny(value any, paths ...[]string) string {
	for _, path := range paths {
		if text := stringFromAny(value, path...); text != "" {
			return text
		}
	}
	return ""
}

func stringFromAny(value any, path ...string) string {
	current := value
	for _, key := range path {
		object, ok := current.(map[string]any)
		if !ok {
			return ""
		}
		current = object[key]
	}
	if text, ok := current.(string); ok {
		return text
	}
	return ""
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
