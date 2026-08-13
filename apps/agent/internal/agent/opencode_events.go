package agent

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

type eventSubscriber struct {
	token uint64
	emit  func(protocol.Envelope) error
}

func titleMarkerSessionID(value any) string {
	m, ok := value.(map[string]any)
	if !ok {
		return ""
	}
	for _, key := range []string{"properties", "body", "payload"} {
		if nested, ok := m[key].(map[string]any); ok {
			if id := titleMarkerSessionID(nested); id != "" {
				return id
			}
		}
	}
	if info, ok := m["info"].(map[string]any); ok {
		if metadata, ok := info["metadata"].(map[string]any); ok && metadata["codeMirrorPurpose"] == "title-regeneration" {
			if id, ok := info["id"].(string); ok {
				return id
			}
		}
	}
	return ""
}

type eventFanout struct {
	// barrier serializes an event cursor assignment with a message snapshot.
	// It is deliberately separate from mu so subscriber lifecycle never waits
	// for an upstream snapshot request.
	barrier              sync.Mutex
	mu                   sync.Mutex
	subscribers          map[string]eventSubscriber
	cancel               context.CancelFunc
	running              bool
	ready                chan struct{}
	readyOnce            sync.Once
	readyEver            bool
	nextSubscriberToken  uint64
	nextStreamGeneration uint64
	streamGeneration     uint64
	nextEventSequence    uint64
	eventEpoch           string
}

func (p *OpencodeProxy) SubscribeEvents(ctx context.Context, request protocol.Envelope, emit func(protocol.Envelope) error) error {
	if request.SubscriptionID == "" {
		return fmt.Errorf("event subscription id is required")
	}
	return p.subscribeGlobalEvents(ctx, request, emit)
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
	return p.subscribeEventURL(ctx, request, request.SubscriptionID, baseURL, targetURL, true, emit)
}

func (p *OpencodeProxy) subscribeEventURL(ctx context.Context, request protocol.Envelope, subscriptionID string, baseURL string, targetURL string, globalEvent bool, emit func(protocol.Envelope) error) error {
	key := targetURL
	fanout := p.eventFanoutFor(key)
	fanout.mu.Lock()
	fanout.nextSubscriberToken++
	subscriberToken := fanout.nextSubscriberToken
	fanout.subscribers[subscriptionID] = eventSubscriber{token: subscriberToken, emit: emit}
	if !fanout.running {
		if fanout.readyEver {
			// A stopped fanout has an unobserved interval before this upstream
			// stream. Its cursor must not appear contiguous with the old stream.
			fanout.eventEpoch = newEventEpoch()
			fanout.nextEventSequence = 0
		}
		p.pageCache().clear()
		zap.L().Info("opencode event subscription started",
			zap.String("baseURL", baseURL),
			zap.Bool("globalEvent", globalEvent),
			zap.String("requestDirectory", request.ProjectPath),
			zap.String("subscriptionID", subscriptionID),
			zap.String("targetURL", targetURL),
		)
		streamCtx, cancel := context.WithCancel(context.Background())
		fanout.cancel = cancel
		fanout.running = true
		fanout.nextStreamGeneration++
		streamGeneration := fanout.nextStreamGeneration
		fanout.streamGeneration = streamGeneration
		fanout.ready = make(chan struct{})
		fanout.readyOnce = sync.Once{}
		go p.runEventStream(streamCtx, key, streamGeneration, targetURL, request, func(event protocol.Envelope) error {
			return p.broadcastEvent(key, event)
		}, func() { p.markEventStreamReady(key, streamGeneration) })
	}
	ready := fanout.ready
	fanout.mu.Unlock()
	// Do not acknowledge a subscription until the Agent has accepted the
	// upstream event response. The caller's request context bounds this wait.
	select {
	case <-ready:
	case <-ctx.Done():
		p.unsubscribeEvent(key, subscriptionID, subscriberToken)
		return ctx.Err()
	}

	go func() {
		<-ctx.Done()
		p.unsubscribeEvent(key, subscriptionID, subscriberToken)
	}()
	return nil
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
		p.eventFanouts[key] = &eventFanout{subscribers: map[string]eventSubscriber{}, eventEpoch: newEventEpoch()}
	}
	return p.eventFanouts[key]
}

func (p *OpencodeProxy) unsubscribeEvent(key string, subscriptionID string, token uint64) {
	fanout := p.eventFanoutFor(key)
	if fanout == nil {
		return
	}
	fanout.mu.Lock()
	if subscriber, ok := fanout.subscribers[subscriptionID]; !ok || subscriber.token != token {
		fanout.mu.Unlock()
		return
	}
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
	fanout.barrier.Lock()
	fanout.mu.Lock()
	// Assign once while holding the fanout lock so every transport subscriber
	// observes the same source-event sequence.
	fanout.nextEventSequence++
	headers := make(map[string]string, len(event.Headers)+2)
	for name, value := range event.Headers {
		headers[name] = value
	}
	headers[protocol.OpencodeEventSequenceHeader] = strconv.FormatUint(fanout.nextEventSequence, 10)
	headers[protocol.OpencodeEventEpochHeader] = fanout.eventEpoch
	event.Headers = headers
	subscribers := make([]eventSubscriber, 0, len(fanout.subscribers))
	for _, subscriber := range fanout.subscribers {
		subscribers = append(subscribers, subscriber)
	}
	fanout.mu.Unlock()
	fanout.barrier.Unlock()

	for _, subscriber := range subscribers {
		// A subscriber must not be able to mutate another subscriber's envelope.
		copy := event
		copy.Headers = make(map[string]string, len(event.Headers))
		for name, value := range event.Headers {
			copy.Headers[name] = value
		}
		if err := subscriber.emit(copy); err != nil {
			zap.L().Warn("opencode event subscriber emit failed", zap.Error(err))
		}
	}
	return nil
}

func newEventEpoch() string {
	value := make([]byte, 24)
	if _, err := rand.Read(value); err != nil {
		panic(fmt.Sprintf("generate event epoch: %v", err))
	}
	return base64.RawURLEncoding.EncodeToString(value)
}

func (p *OpencodeProxy) markEventStreamReady(key string, generation uint64) {
	fanout := p.eventFanoutFor(key)
	fanout.mu.Lock()
	if fanout.running && fanout.streamGeneration == generation {
		fanout.readyEver = true
		fanout.readyOnce.Do(func() { close(fanout.ready) })
	}
	fanout.mu.Unlock()
}

func (p *OpencodeProxy) rotateEventEpoch(key string) {
	fanout := p.eventFanoutFor(key)
	fanout.barrier.Lock()
	fanout.mu.Lock()
	fanout.eventEpoch = newEventEpoch()
	fanout.nextEventSequence = 0
	fanout.mu.Unlock()
	fanout.barrier.Unlock()
}

func (p *OpencodeProxy) runEventStream(ctx context.Context, fanoutKey string, streamGeneration uint64, targetURL string, request protocol.Envelope, emit func(protocol.Envelope) error, ready ...func()) {
	defer p.markEventStreamStopped(fanoutKey, streamGeneration)
	defer p.pageCache().clear()
	p.pageCache().clear()
	backoff := 200 * time.Millisecond
	for ctx.Err() == nil && p.eventFanoutHasSubscribers(fanoutKey) {
		err := p.streamEventsOnce(ctx, targetURL, request, emit, ready...)
		if ctx.Err() != nil || !p.eventFanoutHasSubscribers(fanoutKey) {
			return
		}
		// A clean EOF can also lose events between the last frame and reconnect.
		p.pageCache().clear()
		p.rotateEventEpoch(fanoutKey)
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

func (p *OpencodeProxy) streamEventsOnce(ctx context.Context, targetURL string, request protocol.Envelope, emit func(protocol.Envelope) error, ready ...func()) error {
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
	if len(ready) > 0 && ready[0] != nil {
		ready[0]()
	}
	p.pageCache().clear()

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
		normalized := normalizeOpencodeEvent(body)
		if p.prepareTitleEvent(normalized) {
			eventName = "message"
			dataLines = nil
			return true
		}
		requestDirectory := request.ProjectPath
		if p.Manager != nil {
			if eventDirectory := p.Manager.validatedEventDirectory(normalized.Directory); eventDirectory != "" {
				requestDirectory = eventDirectory
			} else {
				requestDirectory = p.Manager.ServeRootForEvent(request.ProjectPath, normalized.Body)
			}
			p.Manager.ApplyEvent(requestDirectory, normalized.Body)
		}
		debug := opencodeEventDebug(normalized.Body)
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
			permissionDebug := opencodePermissionEventDebug(normalized.Body)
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
		if debug.EventType == "message.part.updated" && debug.SessionID != "" {
			p.bindAttachmentTokensFromEvent(normalized.Body, debug.SessionID)
		}
		if strings.HasPrefix(debug.EventType, "message.") && debug.SessionID != "" {
			p.pageCache().invalidate(requestDirectory, debug.SessionID)
		}
		if debug.EventType == "session.deleted" && debug.SessionID != "" {
			if p.Manager != nil {
				p.Manager.ForgetSession(debug.SessionID)
			}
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
		projectID := request.ProjectID
		if normalized.ProjectID != "" {
			projectID = normalized.ProjectID
		}
		err = emit(protocol.Envelope{Event: eventName, ProjectID: projectID, ProjectPath: requestDirectory, Body: body})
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

func (p *OpencodeProxy) prepareTitleEvent(normalized normalizedOpencodeEvent) bool {
	if markerID := titleMarkerSessionID(normalized.value); markerID != "" {
		p.suppressTitleSession(markerID)
	}
	return p.isTitleSessionSuppressed(eventSessionID(normalized.Body))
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
	if payload := objectAtAny(value, "payload"); payload != nil {
		value = payload
	} else if stringFromAny(value, "type") == "" {
		if nestedBody := objectAtAny(value, "body"); nestedBody != nil {
			value = nestedBody
		}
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
	if payload := objectAtAny(value, "payload"); payload != nil {
		value = payload
	} else if stringFromAny(value, "type") == "" {
		if nestedBody := objectAtAny(value, "body"); nestedBody != nil {
			value = nestedBody
		}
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

func (p *OpencodeProxy) markEventStreamStopped(key string, streamGeneration uint64) {
	fanout := p.eventFanoutFor(key)
	if fanout == nil {
		return
	}
	fanout.mu.Lock()
	if fanout.streamGeneration != streamGeneration {
		fanout.mu.Unlock()
		return
	}
	fanout.running = false
	fanout.cancel = nil
	fanout.mu.Unlock()
}
