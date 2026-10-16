package cloud

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf16"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

// This file makes Cloud the delivery source for Inbox interaction pushes
// (ADR-0082). While any user has phone push enabled, Cloud keeps its own Agent
// event subscription open, so approvals and questions reach ServerChan³ even
// when no browser page is connected. Notification source keys mirror the
// browser keys, so an open page and Cloud converge on one durable row and one
// phone push per interaction.

const serverChanInteractionReconcileInterval = 30 * time.Second

// jsURIComponentUnescaped mirrors the characters JavaScript encodeURIComponent
// leaves untouched.
const jsURIComponentUnescaped = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()"

// jsEncodeURIComponent mirrors JavaScript encodeURIComponent, including its
// UTF-8 percent escapes, so Cloud-built keys match the browser keys.
func jsEncodeURIComponent(value string) string {
	var builder strings.Builder
	builder.Grow(len(value))
	for index := 0; index < len(value); index++ {
		char := value[index]
		if strings.IndexByte(jsURIComponentUnescaped, char) >= 0 {
			builder.WriteByte(char)
			continue
		}
		builder.WriteByte('%')
		builder.WriteByte("0123456789ABCDEF"[char>>4])
		builder.WriteByte("0123456789ABCDEF"[char&0x0f])
	}
	return builder.String()
}

// interactionPushCompositeKey mirrors interactionCompositeKey() from the web
// client's interactionIdentity module.
func interactionPushCompositeKey(backend, deviceID, projectPath, sessionID, kind, id string) string {
	parts := []string{backend, deviceID, projectPath, sessionID, kind, id}
	encoded := make([]string, 0, len(parts))
	for _, part := range parts {
		if part == "" {
			part = "_"
		}
		encoded = append(encoded, jsEncodeURIComponent(part))
	}
	return strings.Join(encoded, ":")
}

// interactionPushSourceKey mirrors notificationSourceKey() from the web
// client's useNotifications module.
func interactionPushSourceKey(parts ...string) string {
	filtered := make([]string, 0, len(parts))
	for _, part := range parts {
		if part != "" {
			filtered = append(filtered, part)
		}
	}
	raw := strings.Join(filtered, ":")
	if notificationKeyPattern.MatchString(raw) {
		return raw
	}
	normalized := sanitizeInteractionPushSourceKey(raw)
	suffix := "-" + stableInteractionPushHash(raw)
	limit := 128 - len(suffix)
	if limit < 0 {
		limit = 0
	}
	if len(normalized) > limit {
		normalized = normalized[:limit]
	}
	return normalized + suffix
}

// sanitizeInteractionPushSourceKey mirrors the client-side replacement of
// characters outside [A-Za-z0-9._:-]. Iteration is per UTF-16 code unit so an
// astral character produces the same two replacement characters as JavaScript.
func sanitizeInteractionPushSourceKey(value string) string {
	const allowed = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._:-"
	var builder strings.Builder
	builder.Grow(len(value))
	for _, unit := range utf16.Encode([]rune(value)) {
		if unit < 128 && strings.IndexByte(allowed, byte(unit)) >= 0 {
			builder.WriteByte(byte(unit))
			continue
		}
		builder.WriteByte('_')
	}
	return builder.String()
}

// stableInteractionPushHash mirrors the client-side FNV-1a 32-bit hash over
// UTF-16 code units, rendered as a zero-padded base36 string.
func stableInteractionPushHash(value string) string {
	hash := uint32(0x811c9dc5)
	for _, unit := range utf16.Encode([]rune(value)) {
		hash ^= uint32(unit)
		hash *= 0x01000193
	}
	encoded := strconv.FormatUint(uint64(hash), 36)
	for len(encoded) < 7 {
		encoded = "0" + encoded
	}
	return encoded
}

type serverChanInteractionCoordinator struct {
	server *Server

	mu        sync.Mutex
	started   bool
	stop      chan struct{}
	stopped   chan struct{}
	wake      chan struct{}
	observers map[accountInteractionSourceKey]*serverChanInteractionObserver
	scopes    *serverChanInteractionScopes
}

type serverChanInteractionObserver struct {
	tunnel *agentTunnel
	cancel context.CancelFunc

	mu        sync.Mutex
	releaseFn func()
	released  bool
}

func (o *serverChanInteractionObserver) setRelease(release func()) {
	o.mu.Lock()
	if o.released {
		o.mu.Unlock()
		release()
		return
	}
	o.releaseFn = release
	o.mu.Unlock()
}

func (o *serverChanInteractionObserver) release() {
	o.mu.Lock()
	if o.released {
		o.mu.Unlock()
		return
	}
	o.released = true
	release := o.releaseFn
	o.releaseFn = nil
	o.mu.Unlock()
	if release != nil {
		release()
	}
}

// serverChanInteractionScopes is one immutable reconcile snapshot of the
// access every phone-push-enabled user has, plus the upstream sources Cloud
// must observe for them.
type serverChanInteractionScopes struct {
	users        []serverChanInteractionUser
	sources      map[accountInteractionSourceKey]bool
	projectPaths map[accountInteractionSourceKey][]string
}

type serverChanInteractionUser struct {
	user     User
	opencode map[string]opencodeEventScope
	pi       map[string]piInteractionScope
}

func newServerChanInteractionCoordinator(server *Server) *serverChanInteractionCoordinator {
	return &serverChanInteractionCoordinator{
		server:    server,
		stop:      make(chan struct{}),
		stopped:   make(chan struct{}),
		wake:      make(chan struct{}, 1),
		observers: map[accountInteractionSourceKey]*serverChanInteractionObserver{},
	}
}

func (c *serverChanInteractionCoordinator) start() {
	if c == nil {
		return
	}
	c.mu.Lock()
	if c.started {
		c.mu.Unlock()
		return
	}
	c.started = true
	c.mu.Unlock()
	go c.run()
}

func (c *serverChanInteractionCoordinator) stopCoordinator() {
	if c == nil {
		return
	}
	c.mu.Lock()
	if !c.started {
		c.mu.Unlock()
		return
	}
	c.mu.Unlock()
	select {
	case <-c.stop:
		return
	default:
	}
	close(c.stop)
	<-c.stopped
}

func (c *serverChanInteractionCoordinator) wakeCoordinator() {
	if c == nil {
		return
	}
	select {
	case c.wake <- struct{}{}:
	default:
	}
}

func (c *serverChanInteractionCoordinator) run() {
	defer func() {
		c.mu.Lock()
		observers := make([]*serverChanInteractionObserver, 0, len(c.observers))
		for key, observer := range c.observers {
			delete(c.observers, key)
			observers = append(observers, observer)
		}
		c.mu.Unlock()
		for _, observer := range observers {
			observer.cancel()
			observer.release()
		}
		close(c.stopped)
	}()
	ticker := time.NewTicker(serverChanInteractionReconcileInterval)
	defer ticker.Stop()
	c.reconcile()
	for {
		select {
		case <-c.stop:
			return
		case <-c.wake:
		case <-ticker.C:
		}
		c.reconcile()
	}
}

func (c *serverChanInteractionCoordinator) reconcile() {
	if c == nil || c.server == nil {
		return
	}
	scopes := c.buildScopes()
	c.mu.Lock()
	c.scopes = scopes
	releases := make([]*serverChanInteractionObserver, 0)
	for key, observer := range c.observers {
		if scopes.sources[key] {
			continue
		}
		delete(c.observers, key)
		observer.cancel()
		releases = append(releases, observer)
	}
	for key := range scopes.sources {
		if c.observers[key] != nil {
			continue
		}
		tunnel := c.server.tunnels.get(key.DeviceID)
		if tunnel == nil {
			continue
		}
		ctx, cancel := context.WithCancel(context.Background())
		observer := &serverChanInteractionObserver{tunnel: tunnel, cancel: cancel}
		c.observers[key] = observer
		go c.consumeSource(ctx, key, observer)
	}
	c.mu.Unlock()
	for _, observer := range releases {
		observer.release()
	}
}

// interactionObservedUserIDs lists every user with at least one enabled push
// channel: a ServerChan³ phone push configuration (ADR-0082) or a browser Web
// Push subscription (ADR-0083). Only these users need Cloud-side upstream
// observers for interaction notifications. The union is safe against a user
// present in both tables (OR semantics).
func (s *Server) interactionObservedUserIDs() ([]string, error) {
	if s == nil || s.pushDB == nil {
		return nil, errors.New("push store unavailable")
	}
	rows, err := s.pushDB.Query(`SELECT user_id FROM serverchan_push_configs WHERE enabled = 1 UNION SELECT user_id FROM web_push_subscriptions ORDER BY user_id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	userIDs := make([]string, 0)
	for rows.Next() {
		var userID string
		if err := rows.Scan(&userID); err != nil {
			return nil, err
		}
		userIDs = append(userIDs, userID)
	}
	return userIDs, rows.Err()
}

// buildScopes resolves the enabled users, their per-device interaction access,
// and the upstream sources Cloud must observe. It runs on the reconcile
// goroutine only, so event handling always reads a consistent snapshot.
func (c *serverChanInteractionCoordinator) buildScopes() *serverChanInteractionScopes {
	result := &serverChanInteractionScopes{
		sources:      map[accountInteractionSourceKey]bool{},
		projectPaths: map[accountInteractionSourceKey][]string{},
	}
	if c.server.serverChan == nil || c.server.auth == nil {
		return result
	}
	// Observe for every user with an enabled push channel: ServerChan³ phone
	// push (ADR-0082) or a browser Web Push subscription (ADR-0083).
	enabledUserIDs, err := c.server.interactionObservedUserIDs()
	if err != nil {
		zap.L().Warn("interaction push observed users unavailable", zap.Error(err))
		return result
	}
	if len(enabledUserIDs) == 0 {
		return result
	}
	users, err := c.server.auth.listUsers()
	if err != nil {
		zap.L().Warn("serverchan interaction users unavailable", zap.Error(err))
		return result
	}
	byID := map[string]User{}
	for _, user := range users {
		if !user.Disabled {
			byID[user.ID] = user
		}
	}
	for _, userID := range enabledUserIDs {
		user, ok := byID[userID]
		if !ok {
			continue
		}
		entry := serverChanInteractionUser{
			user:     user,
			opencode: map[string]opencodeEventScope{},
			pi:       map[string]piInteractionScope{},
		}
		for key := range c.server.accountInteractionScope(user).sources {
			switch key.Backend {
			case accountInteractionOpencode:
				entry.opencode[key.DeviceID] = c.server.opencodeEventScope(user, key.DeviceID, resourceRoleViewer)
			case accountInteractionPi:
				scope, err := c.server.piInteractionScope(user, key.DeviceID)
				if err != nil || !scope.Allowed() {
					continue
				}
				entry.pi[key.DeviceID] = scope
			default:
				continue
			}
			if !result.sources[key] {
				result.sources[key] = true
				if key.Backend == accountInteractionOpencode {
					result.projectPaths[key] = c.server.opencodeInteractionProjectPaths(user, key.DeviceID)
				}
				continue
			}
			if key.Backend == accountInteractionOpencode {
				result.projectPaths[key] = mergeInteractionProjectPaths(result.projectPaths[key], c.server.opencodeInteractionProjectPaths(user, key.DeviceID))
			}
		}
		result.users = append(result.users, entry)
	}
	return result
}

func mergeInteractionProjectPaths(left, right []string) []string {
	unique := map[string]bool{}
	for _, path := range append(append([]string(nil), left...), right...) {
		if path != "" {
			unique[path] = true
		}
	}
	result := make([]string, 0, len(unique))
	for path := range unique {
		result = append(result, path)
	}
	sort.Strings(result)
	return result
}

func (c *serverChanInteractionCoordinator) consumeSource(ctx context.Context, key accountInteractionSourceKey, observer *serverChanInteractionObserver) {
	if c.server == nil {
		return
	}
	bridges := c.server.eventBridges
	if key.Backend == accountInteractionPi {
		bridges = c.server.piEventBridges
	}
	events, release, err := bridges.subscribe(ctx, key.DeviceID, observer.tunnel, c.server.events)
	if err != nil {
		zap.L().Debug("serverchan interaction observer failed to subscribe",
			zap.String("deviceID", key.DeviceID), zap.String("backend", string(key.Backend)), zap.Error(err))
		c.finishObserver(key, observer)
		return
	}
	observer.setRelease(release)
	if key.Backend == accountInteractionOpencode {
		c.runOpencodeSnapshots(ctx, key, observer.tunnel)
	}
	for {
		select {
		case <-ctx.Done():
			c.finishObserver(key, observer)
			return
		case envelope, open := <-events:
			if !open {
				c.finishObserver(key, observer)
				return
			}
			c.handleEnvelope(key, envelope)
		}
	}
}

func (c *serverChanInteractionCoordinator) finishObserver(key accountInteractionSourceKey, observer *serverChanInteractionObserver) {
	observer.release()
	c.mu.Lock()
	if c.observers[key] == observer {
		delete(c.observers, key)
	}
	c.mu.Unlock()
	// A closed upstream stream must be re-established promptly; the next
	// reconcile picks the source up again when the tunnel is available.
	c.wakeCoordinator()
}

// runOpencodeSnapshots performs the attach snapshot for one OpenCode source so
// interactions that appeared before the subscription started still notify.
func (c *serverChanInteractionCoordinator) runOpencodeSnapshots(ctx context.Context, key accountInteractionSourceKey, tunnel *agentTunnel) {
	paths := c.sourceProjectPaths(key)
	totalBytes := 0
	for _, path := range paths {
		if ctx.Err() != nil {
			return
		}
		remaining := accountInteractionMaxSnapshotBytes - totalBytes
		if remaining <= 0 {
			return
		}
		snapshot, ok := loadOpencodeInteractionSnapshot(ctx, tunnel, path, remaining)
		if !ok {
			continue
		}
		totalBytes += len(snapshot.Body)
		c.handleEnvelope(key, snapshot)
	}
}

func (c *serverChanInteractionCoordinator) sourceProjectPaths(key accountInteractionSourceKey) []string {
	c.mu.Lock()
	scopes := c.scopes
	c.mu.Unlock()
	if scopes == nil {
		return nil
	}
	return scopes.projectPaths[key]
}

func (c *serverChanInteractionCoordinator) currentScopes() *serverChanInteractionScopes {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.scopes
}

func (c *serverChanInteractionCoordinator) handleEnvelope(key accountInteractionSourceKey, envelope protocol.Envelope) {
	scopes := c.currentScopes()
	if scopes == nil {
		return
	}
	switch key.Backend {
	case accountInteractionOpencode:
		c.handleOpencodeEnvelope(scopes, key.DeviceID, envelope)
	case accountInteractionPi:
		c.handlePiEnvelope(scopes, key.DeviceID, envelope)
	}
}

func (c *serverChanInteractionCoordinator) handleOpencodeEnvelope(scopes *serverChanInteractionScopes, deviceID string, envelope protocol.Envelope) {
	if envelope.Event == "opencode-interaction-snapshot" {
		c.handleOpencodeSnapshot(scopes, deviceID, envelope)
		return
	}
	parsed, ok := c.server.parseOpencodeInteractionResource(deviceID, envelope)
	if !ok {
		return
	}
	kind, ok := opencodeInteractionNotificationKind(parsed.EventType)
	if !ok {
		return
	}
	c.notifyOpencodeInteraction(scopes, deviceID, parsed, kind)
}

func (c *serverChanInteractionCoordinator) handleOpencodeSnapshot(scopes *serverChanInteractionScopes, deviceID string, envelope protocol.Envelope) {
	if len(envelope.Body) == 0 || hasDuplicateJSONKeys(envelope.Body) {
		return
	}
	var raw struct {
		Permissions []json.RawMessage `json:"permissions"`
		Questions   []json.RawMessage `json:"questions"`
	}
	if decodeJSONStrict(&raw, envelope.Body) != nil || raw.Permissions == nil || raw.Questions == nil {
		return
	}
	for _, item := range raw.Permissions {
		c.handleOpencodeSnapshotItem(scopes, deviceID, envelope.ProjectPath, "permission.asked", "permission", item)
	}
	for _, item := range raw.Questions {
		c.handleOpencodeSnapshotItem(scopes, deviceID, envelope.ProjectPath, "question.asked", "question", item)
	}
}

func (c *serverChanInteractionCoordinator) handleOpencodeSnapshotItem(scopes *serverChanInteractionScopes, deviceID, projectPath, eventType, field string, item json.RawMessage) {
	body, err := json.Marshal(map[string]any{"type": eventType, "properties": map[string]any{field: item}})
	if err != nil {
		return
	}
	parsed, ok := c.server.parseOpencodeInteractionResource(deviceID, protocol.Envelope{Event: "opencode", ProjectPath: projectPath, Body: body})
	if !ok {
		return
	}
	kind, ok := opencodeInteractionNotificationKind(parsed.EventType)
	if !ok {
		return
	}
	c.notifyOpencodeInteraction(scopes, deviceID, parsed, kind)
}

func opencodeInteractionNotificationKind(eventType string) (string, bool) {
	switch eventType {
	case "permission.asked", "permission.updated":
		return "permission", true
	case "question.asked", "question.updated":
		return "question", true
	default:
		return "", false
	}
}

// notifyOpencodeInteraction creates one durable notification per enabled user
// who can see the interaction. The source key matches the browser key, so a
// connected page and Cloud never create two rows or two pushes.
func (c *serverChanInteractionCoordinator) notifyOpencodeInteraction(scopes *serverChanInteractionScopes, deviceID string, parsed opencodeInteractionParse, kind string) {
	sessionID := parsed.Resource.SessionID
	projectPath := parsed.Resource.ProjectPath
	if sessionID == "" {
		return
	}
	id := opencodeInteractionNotificationID(kind, parsed.Interaction)
	if id == "" {
		return
	}
	sourceKey := interactionPushSourceKey(interactionPushCompositeKey("opencode", deviceID, projectPath, sessionID, kind, id))
	title := "opencode needs approval"
	if kind == "question" {
		title = "opencode needs input"
	}
	message := c.server.interactionNotificationSubject(sessionID, projectPath) + ": " + opencodeInteractionNotificationText(kind, parsed.Interaction)
	target := &notificationTarget{DeviceID: deviceID, ProjectPath: projectPath, SessionID: sessionID}
	if messageID := opencodeInteractionMessageID(kind, parsed.Interaction); messageID != "" {
		target.MessageID = messageID
	}
	identityBody, _ := json.Marshal(map[string]string{"sessionID": sessionID})
	for _, entry := range scopes.users {
		scope, ok := entry.opencode[deviceID]
		if !ok || !scope.Allowed() {
			continue
		}
		if !c.server.canSendOpencodeEvent(scope, protocol.Envelope{ProjectID: parsed.Resource.ProjectID, ProjectPath: projectPath, Body: identityBody}) {
			continue
		}
		c.createInteractionNotification(entry.user.ID, createNotificationRequest{
			SourceKey: sourceKey,
			Kind:      "warning",
			Title:     title,
			Message:   message,
			Color:     "orange",
			Target:    target,
		})
	}
}

func opencodeInteractionNotificationID(kind string, interaction map[string]any) string {
	if kind == "question" {
		return firstJSString(interaction, "id", "requestID", "questionID")
	}
	return firstJSString(interaction, "id", "permissionID", "requestID")
}

func opencodeInteractionNotificationText(kind string, interaction map[string]any) string {
	if kind == "question" {
		title := "Question requested"
		if questions, ok := interaction["questions"].([]any); ok && len(questions) > 0 {
			if first, ok := questions[0].(map[string]any); ok {
				if header := jsStringValue(first["header"]); header != "" {
					title = header
				}
			}
		}
		return title + " needs your input."
	}
	title := jsStringValue(interaction["title"])
	if title == "" {
		title = jsStringValue(interaction["type"])
	}
	if title == "" {
		title = "Permission requested"
	}
	return title + " needs approval."
}

func opencodeInteractionMessageID(kind string, interaction map[string]any) string {
	if kind == "question" {
		if tool, ok := interaction["tool"].(map[string]any); ok {
			return firstJSString(tool, "messageID", "messageId")
		}
		return ""
	}
	return firstJSString(interaction, "messageID", "messageId")
}

func firstJSString(value map[string]any, keys ...string) string {
	for _, key := range keys {
		if text := jsStringValue(value[key]); text != "" {
			return text
		}
	}
	return ""
}

// jsStringValue mirrors the client-side stringPartValue() conversion.
func jsStringValue(value any) string {
	switch typed := value.(type) {
	case string:
		return typed
	case float64:
		return strconv.FormatFloat(typed, 'f', -1, 64)
	case bool:
		if typed {
			return "true"
		}
		return "false"
	default:
		return ""
	}
}

func (c *serverChanInteractionCoordinator) handlePiEnvelope(scopes *serverChanInteractionScopes, deviceID string, envelope protocol.Envelope) {
	switch envelope.Event {
	case "pi-approval":
		for _, entry := range scopes.users {
			scope, ok := entry.pi[deviceID]
			if !ok || !scope.Allowed() {
				continue
			}
			event, ok := c.server.canonicalPiApprovalForInteractionScope(scope, envelope)
			if !ok {
				continue
			}
			for _, approval := range event.Approvals {
				c.notifyPiApproval(entry.user.ID, deviceID, event.SessionID, approval.ID)
			}
		}
	case "pi-approval-index":
		c.handlePiApprovalIndex(scopes, deviceID, envelope)
	}
}

// handlePiApprovalIndex materializes indexed sessions and refreshes pending
// approvals, so already-pending Pi approvals still notify after a reconnect.
func (c *serverChanInteractionCoordinator) handlePiApprovalIndex(scopes *serverChanInteractionScopes, deviceID string, envelope protocol.Envelope) {
	if len(envelope.Body) == 0 || hasDuplicateJSONKeys(envelope.Body) {
		return
	}
	var event protocol.PiApprovalIndexEvent
	if decodeJSONStrict(&event, envelope.Body) != nil || event.Validate() != nil {
		return
	}
	keys := piApprovalIndexKeys(event)
	for _, entry := range scopes.users {
		if scope, ok := entry.pi[deviceID]; ok && scope.Allowed() {
			c.server.materializePiIndexSessions(deviceID, keys, scope)
		}
	}
	for _, ref := range event.Refs {
		if ref.PendingCount <= 0 {
			continue
		}
		c.refreshPiApprovals(scopes, deviceID, PiSessionID(deviceID, ref.Cwd, ref.SessionID, c.server.resources.hmacSecret))
	}
}

func (c *serverChanInteractionCoordinator) refreshPiApprovals(scopes *serverChanInteractionScopes, deviceID, sessionID string) {
	meta, err := c.server.piSessionByID(sessionID)
	if err != nil || meta.DeviceID != deviceID {
		return
	}
	eligible := make([]serverChanInteractionUser, 0)
	for _, entry := range scopes.users {
		scope, ok := entry.pi[deviceID]
		if !ok || !piInteractionScopeAllowsMeta(scope, meta) {
			continue
		}
		eligible = append(eligible, entry)
	}
	if len(eligible) == 0 {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	approvals, ok := c.server.piApprovalListForPush(ctx, eligible[0].user, deviceID, sessionID)
	cancel()
	if !ok {
		return
	}
	for _, entry := range eligible {
		for _, approval := range approvals {
			c.notifyPiApproval(entry.user.ID, deviceID, sessionID, approval.ID)
		}
	}
}

func piInteractionScopeAllowsMeta(scope piInteractionScope, meta *piSessionRow) bool {
	if scope.FullDevice {
		return true
	}
	if meta == nil {
		return false
	}
	if exact := scope.ByExact[piInteractionExactKey{Cwd: meta.Cwd, NativeID: meta.NativeID}]; exact != nil && exact.ID == meta.ID {
		return true
	}
	for _, candidate := range scope.ByNative[meta.NativeID] {
		if candidate.ID == meta.ID {
			return true
		}
	}
	return false
}

func (c *serverChanInteractionCoordinator) notifyPiApproval(userID, deviceID, sessionID, approvalID string) {
	if userID == "" || sessionID == "" || approvalID == "" {
		return
	}
	projectPath := c.server.piInteractionPushProjectPath(sessionID)
	sourceKey := interactionPushSourceKey(interactionPushCompositeKey("pi", deviceID, projectPath, sessionID, "pi-approval", approvalID))
	c.createInteractionNotification(userID, createNotificationRequest{
		SourceKey: sourceKey,
		Kind:      "warning",
		Title:     "Pi needs approval",
		Message:   c.server.interactionNotificationSubject(sessionID, projectPath) + ": Pi needs tool approval.",
		Color:     "orange",
		Target:    &notificationTarget{DeviceID: deviceID, ProjectPath: projectPath, SessionID: sessionID},
	})
}

// piApprovalListForPush performs the internal approval.list tunnel request so
// the observer can seed pending approvals without an HTTP client.
func (s *Server) piApprovalListForPush(ctx context.Context, user User, deviceID, sessionID string) ([]protocol.PiApproval, bool) {
	body, err := json.Marshal(map[string]string{"operation": protocol.PiOpApprovalList, "sessionId": sessionID})
	if err != nil {
		return nil, false
	}
	authCtx, err := s.authorizeAndResolve(user, deviceID, protocol.PiOpApprovalList, body)
	if err != nil {
		return nil, false
	}
	command, err := s.buildAgentCommand(protocol.PiOpApprovalList, authCtx, body)
	if err != nil {
		return nil, false
	}
	commandBody, err := json.Marshal(command)
	if err != nil {
		return nil, false
	}
	tunnel := s.tunnels.get(deviceID)
	if tunnel == nil {
		return nil, false
	}
	response, err := tunnel.request(ctx, protocol.Envelope{
		Type:        protocol.MessageTypeRequest,
		Method:      http.MethodPost,
		Path:        "/cm/coding-agent",
		CloudOrigin: true,
		Target:      protocol.RouteTargetPi,
		ProjectPath: authCtx.projectPath,
		ProjectID:   authCtx.projectID,
		Body:        commandBody,
		TimeoutMS:   30000,
	})
	if err != nil || !response.OK || response.Status < 200 || response.Status >= 300 {
		return nil, false
	}
	var result protocol.PiApprovalListResult
	if decodeSidecarResponse(&result, response.Body) != nil || result.Validate(authCtx.nativeID) != nil {
		return nil, false
	}
	approvals := make([]protocol.PiApproval, 0, len(result.Approvals))
	for _, approval := range result.Approvals {
		approval.SessionID = sessionID
		approvals = append(approvals, approval)
	}
	return approvals, true
}

func (c *serverChanInteractionCoordinator) createInteractionNotification(userID string, request createNotificationRequest) {
	if !validNotificationRequest(&request) {
		zap.L().Warn("serverchan interaction notification rejected", zap.String("sourceKey", request.SourceKey))
		return
	}
	notification, created, _, err := c.server.notifications.create(userID, request, createNotificationOptions{interactionWebPush: c.server.config.WebPushEnabled()})
	if err != nil {
		zap.L().Warn("serverchan interaction notification failed", zap.String("userID", userID), zap.Error(err))
		return
	}
	if created {
		c.server.notificationEvents.publish(userID)
		c.server.wakeServerChanDispatcher()
		c.server.wakeDispatcher()
		return
	}
	// 行可能由在线浏览器创建且抑制了推送（ADR-0099）；这里补推，保持
	// OpenCode 观察路径的推送行为不变。
	c.server.ensureNotificationPushEnqueued(userID, notification, false)
}

// interactionNotificationSubject mirrors the browser notification subject:
// "<project title> / <session title>" with the same fallbacks.
func (s *Server) interactionNotificationSubject(sessionID, projectPath string) string {
	parts := make([]string, 0, 2)
	if projectName := s.interactionNotificationProjectName(projectPath); projectName != "" {
		parts = append(parts, projectName)
	}
	parts = append(parts, s.interactionNotificationSessionName(sessionID))
	return strings.Join(parts, " / ")
}

func (s *Server) interactionNotificationSessionName(sessionID string) string {
	if s.resources != nil {
		if session, err := s.resources.sessionByID(sessionID); err == nil {
			if title := strings.TrimSpace(session.Title); title != "" {
				return title
			}
		}
	}
	return "Session " + shortSessionIDJS(sessionID)
}

func (s *Server) interactionNotificationProjectName(projectPath string) string {
	projectPath = strings.TrimSpace(projectPath)
	if projectPath == "" || projectPath == "pi-project:" {
		return ""
	}
	if s.resources != nil {
		if projects, err := s.resources.listProjects(); err == nil {
			for _, project := range projects {
				if strings.TrimSpace(project.Directory) == projectPath {
					if title := strings.TrimSpace(project.Title); title != "" {
						return title
					}
					break
				}
			}
		}
	}
	segments := strings.Split(projectPath, "/")
	for index := len(segments) - 1; index >= 0; index-- {
		if segment := strings.TrimSpace(segments[index]); segment != "" {
			return segment
		}
	}
	return projectPath
}

// piInteractionPushProjectPath mirrors the browser fallback for Pi approvals:
// a canonical "pi-project:<id>" path when the session has a project.
func (s *Server) piInteractionPushProjectPath(sessionID string) string {
	if s.resources != nil {
		if meta, err := s.piSessionByID(sessionID); err == nil && meta.ProjectID != "" {
			return "pi-project:" + meta.ProjectID
		}
	}
	return ""
}

func shortSessionIDJS(sessionID string) string {
	if sessionID == "" {
		return "unknown"
	}
	runes := []rune(sessionID)
	if len(runes) > 12 {
		return string(runes[:8]) + "..." + string(runes[len(runes)-4:])
	}
	return sessionID
}
