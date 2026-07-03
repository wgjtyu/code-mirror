package agent

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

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
		return p.subscribeGlobalEvents(ctx, request, emit)
	}
	return p.subscribeServeEvents(ctx, request, request.SubscriptionID, emit)
}

func (p *OpencodeProxy) subscribeGlobalEvents(ctx context.Context, request protocol.Envelope, emit func(protocol.Envelope) error) error {
	baseURL, err := p.baseURL(ctx, "")
	if err != nil {
		return err
	}
	targetURL, err := joinURL(baseURL, "/global/event", "")
	if err != nil {
		return err
	}
	return p.subscribeEventURL(ctx, request, request.SubscriptionID, targetURL, emit)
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
		go p.runEventStream(streamCtx, key, targetURL, request, func(event protocol.Envelope) error {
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

func (p *OpencodeProxy) eventFanoutHasSubscribers(key string) bool {
	fanout := p.eventFanoutFor(key)
	fanout.mu.Lock()
	defer fanout.mu.Unlock()
	return len(fanout.subscribers) > 0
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

func (p *OpencodeProxy) runEventStream(ctx context.Context, fanoutKey string, targetURL string, request protocol.Envelope, emit func(protocol.Envelope) error) {
	defer p.markEventStreamStopped(fanoutKey)
	backoff := 200 * time.Millisecond
	for ctx.Err() == nil && p.eventFanoutHasSubscribers(fanoutKey) {
		err := p.streamEventsOnce(ctx, targetURL, request, emit)
		if ctx.Err() != nil || !p.eventFanoutHasSubscribers(fanoutKey) {
			return
		}
		if err != nil {
			zap.L().Warn("opencode event stream failed; retrying",
				zap.String("requestDirectory", request.ProjectPath),
				zap.String("targetURL", targetURL),
				zap.Duration("retryAfter", backoff),
				zap.Error(err),
			)
		} else {
			zap.L().Info("opencode event stream ended; retrying",
				zap.String("requestDirectory", request.ProjectPath),
				zap.String("targetURL", targetURL),
				zap.Duration("retryAfter", backoff),
			)
		}

		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		backoff = minEventRetryBackoff(backoff*2, 5*time.Second)
	}
}

func minEventRetryBackoff(left time.Duration, right time.Duration) time.Duration {
	if left < right {
		return left
	}
	return right
}

func (p *OpencodeProxy) streamEventsOnce(ctx context.Context, targetURL string, request protocol.Envelope, emit func(protocol.Envelope) error) error {
	httpRequest, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return fmt.Errorf("create event request: %w", err)
	}
	client := p.HTTPClient
	if client == nil {
		client = http.DefaultClient
	}
	response, err := client.Do(httpRequest)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return fmt.Errorf("event stream returned status %d", response.StatusCode)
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
		if debug.EventType == "permission.asked" || debug.EventType == "permission.updated" {
			permissionDebug := opencodePermissionEventDebug(body)
			zap.L().Warn("opencode permission event received",
				zap.String("eventType", debug.EventType),
				zap.String("sessionID", debug.SessionID),
				zap.String("projectPath", requestDirectory),
				zap.String("projectID", request.ProjectID),
				zap.Strings("payloadKeys", permissionDebug.PayloadKeys),
				zap.Strings("propertiesKeys", permissionDebug.PropertiesKeys),
				zap.Strings("permissionKeys", permissionDebug.PermissionKeys),
				zap.Strings("metadataKeys", permissionDebug.MetadataKeys),
				zap.Bool("hasPermissionObject", permissionDebug.HasPermissionObject),
				zap.Bool("hasMetadata", permissionDebug.HasMetadata),
				zap.Bool("hasInput", permissionDebug.HasInput),
				zap.Bool("hasTool", permissionDebug.HasTool),
				zap.Bool("hasCall", permissionDebug.HasCall),
				zap.Bool("hasPattern", permissionDebug.HasPattern),
				zap.Bool("hasCommand", permissionDebug.HasCommand),
				zap.String("detailReason", permissionDebug.DetailReason),
				zap.String("payloadPreview", permissionDebug.PayloadPreview),
			)
		}
		sanitizedBody, truncation, err := truncateImportantFieldsInRawJSON(body)
		if err != nil {
			zap.L().Warn("opencode event truncation failed", zap.String("requestDirectory", request.ProjectPath), zap.Error(err))
		} else if truncation.TruncatedFields > 0 {
			body = sanitizedBody
			zap.L().Info("opencode event truncated",
				zap.String("eventType", debug.EventType),
				zap.String("sessionID", debug.SessionID),
				zap.String("messageID", debug.MessageID),
				zap.String("partID", debug.PartID),
				zap.Int("truncatedFields", truncation.TruncatedFields),
				zap.Int("truncatedInputBytes", truncation.TruncatedInputBytes),
				zap.Duration("truncationDuration", truncation.Duration),
			)
		}
		err = emit(protocol.Envelope{Event: eventName, ProjectID: request.ProjectID, ProjectPath: requestDirectory, Body: body})
		dataLines = nil
		eventName = "message"
		if err != nil {
			return false
		}
		return true
	}
	for scanner.Scan() {
		line := scanner.Text()
		if line == "" {
			if !flush() {
				return fmt.Errorf("emit event: %w", err)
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
		return fmt.Errorf("emit event: %w", err)
	}
	if err := scanner.Err(); err != nil {
		return fmt.Errorf("scan event stream: %w", err)
	}
	return nil
}

type opencodeEventDebugInfo struct {
	EventType        string
	SessionID        string
	MessageID        string
	PartID           string
	HasPartSessionID bool
	HasPartMessageID bool
}

type opencodePermissionEventDebugInfo struct {
	PayloadKeys         []string
	PropertiesKeys      []string
	PermissionKeys      []string
	MetadataKeys        []string
	HasPermissionObject bool
	HasMetadata         bool
	HasInput            bool
	HasTool             bool
	HasCall             bool
	HasPattern          bool
	HasCommand          bool
	DetailReason        string
	PayloadPreview      string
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
	case "message.updated", "message.part.updated", "message.part.removed", "permission.asked", "permission.updated", "session.idle", "session.status":
		return true
	default:
		return false
	}
}

func opencodePermissionEventDebug(body json.RawMessage) opencodePermissionEventDebugInfo {
	var value any
	if len(body) == 0 || json.Unmarshal(body, &value) != nil {
		return opencodePermissionEventDebugInfo{DetailReason: "invalid_json"}
	}
	payload := objectFromAny(value)
	properties := objectAtAny(value, "properties")
	permission := objectAtAny(value, "properties", "permission")
	source := properties
	if permission != nil {
		source = permission
	}
	metadata := objectFromAny(source["metadata"])
	info := opencodePermissionEventDebugInfo{
		PayloadKeys:         keysOfMap(payload),
		PropertiesKeys:      keysOfMap(properties),
		PermissionKeys:      keysOfMap(permission),
		MetadataKeys:        keysOfMap(metadata),
		HasPermissionObject: permission != nil,
		HasMetadata:         metadata != nil,
		HasInput:            hasAnyKey(source, "input", "params", "arguments", "arg") || hasAnyKey(properties, "input", "params", "arguments", "arg"),
		HasTool:             hasAnyKey(source, "tool", "toolName", "name") || hasAnyKey(properties, "tool", "toolName", "name"),
		HasCall:             hasAnyKey(source, "call", "callID", "callId") || hasAnyKey(properties, "call", "callID", "callId"),
		HasPattern:          hasAnyKey(source, "pattern") || hasAnyKey(properties, "pattern"),
		HasCommand:          hasAnyKey(source, "command", "cmd") || hasAnyKey(properties, "command", "cmd") || hasAnyKey(metadata, "command", "cmd"),
		PayloadPreview:      sanitizedJSONPreview(value, 2000),
	}
	if len(source) == 0 {
		info.DetailReason = "permission_source_missing"
	} else if !info.HasMetadata && !info.HasInput && !info.HasTool && !info.HasCall && !info.HasPattern && !info.HasCommand {
		info.DetailReason = "permission_event_has_no_detail_fields"
	} else if !info.HasMetadata {
		info.DetailReason = "metadata_missing_but_detail_fields_present"
	} else {
		info.DetailReason = "detail_fields_present"
	}
	return info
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

func objectAtAny(value any, path ...string) map[string]any {
	current := value
	for _, key := range path {
		object, ok := current.(map[string]any)
		if !ok {
			return nil
		}
		current = object[key]
	}
	return objectFromAny(current)
}

func objectFromAny(value any) map[string]any {
	object, ok := value.(map[string]any)
	if !ok {
		return nil
	}
	return object
}

func keysOfMap(value map[string]any) []string {
	if len(value) == 0 {
		return nil
	}
	keys := make([]string, 0, len(value))
	for key := range value {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}

func hasAnyKey(value map[string]any, keys ...string) bool {
	if len(value) == 0 {
		return false
	}
	for _, key := range keys {
		if _, ok := value[key]; ok {
			return true
		}
	}
	return false
}

func sanitizedJSONPreview(value any, limit int) string {
	encoded, err := json.Marshal(sanitizePermissionPreview(value))
	if err != nil {
		return ""
	}
	preview := string(encoded)
	if len(preview) <= limit {
		return preview
	}
	return preview[:limit] + "..."
}

func sanitizePermissionPreview(value any) any {
	switch typed := value.(type) {
	case map[string]any:
		result := make(map[string]any, len(typed))
		for key, entry := range typed {
			lower := strings.ToLower(key)
			if strings.Contains(lower, "token") || strings.Contains(lower, "secret") || strings.Contains(lower, "password") || strings.Contains(lower, "authorization") || strings.Contains(lower, "cookie") {
				result[key] = "[redacted]"
				continue
			}
			result[key] = sanitizePermissionPreview(entry)
		}
		return result
	case []any:
		result := make([]any, len(typed))
		for index, entry := range typed {
			result[index] = sanitizePermissionPreview(entry)
		}
		return result
	case string:
		if len(typed) > 500 {
			return typed[:500] + "..."
		}
		return typed
	default:
		return typed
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
