package cloud

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"code-mirror/packages/protocol"
)

const (
	accountInteractionScopeRefreshInterval = 2 * time.Second
	accountInteractionSourceRetryInterval  = 2 * time.Second
	accountInteractionKeepaliveInterval    = 20 * time.Second
	accountInteractionQueueSize            = 64
	accountInteractionMaxSnapshotProjects  = 512
	accountInteractionMaxSnapshotBytes     = 16 << 20
	accountInteractionMaxProjectListBytes  = 4 << 20
	accountInteractionMaxSnapshotItems     = 4096
)

// accountInteractionBackend 是收件箱交互流的后端标识。产品只保留 Pi。
const accountInteractionPi = "pi"

type accountInteractionSourceKey struct {
	DeviceID string
	Backend  string
}

type accountInteractionSource struct {
	key        accountInteractionSourceKey
	generation uint64
	running    bool
	state      string
	cancel     context.CancelFunc
}

type accountInteractionIncoming struct {
	source     accountInteractionSourceKey
	generation uint64
	kind       string
	envelope   protocol.Envelope
	snapshots  []protocol.Envelope
}

type accountInteractionScope struct {
	sources        map[accountInteractionSourceKey]bool
	authorizations map[string]accountInteractionPublicScope
}

type accountInteractionScopeSource struct {
	DeviceID string   `json:"deviceId"`
	Backends []string `json:"backends"`
}

type accountInteractionPublicScope struct {
	Backend    string `json:"backend"`
	DeviceID   string `json:"deviceId"`
	ProjectID  string `json:"projectId,omitempty"`
	SessionID  string `json:"sessionId,omitempty"`
	FullDevice bool   `json:"fullDevice,omitempty"`
}

type piInteractionScope struct {
	FullDevice bool
	ProjectIDs map[string]bool
	ByExact    map[piInteractionExactKey]*piSessionRow
	ByNative   map[string][]*piSessionRow
}

type piInteractionExactKey struct {
	Cwd      string
	NativeID string
}

func (s piInteractionScope) Allowed() bool {
	return s.FullDevice || len(s.ProjectIDs) > 0 || len(s.ByExact) > 0
}

type canonicalPiApprovalIndexReplacement struct {
	Type     string                        `json:"type"`
	Epoch    string                        `json:"epoch"`
	Sequence uint64                        `json:"sequence"`
	Refs     []canonicalPiApprovalIndexRef `json:"refs"`
}

type canonicalPiApprovalIndexRef struct {
	Backend      string `json:"backend"`
	DeviceID     string `json:"deviceId"`
	ProjectID    string `json:"projectId"`
	ProjectPath  string `json:"projectPath"`
	SessionID    string `json:"sessionId"`
	PendingCount int    `json:"pendingCount"`
}

type canonicalPiSessionStatusIndexReplacement struct {
	Backend        string                             `json:"backend"`
	SessionBackend string                             `json:"sessionBackend"`
	DeviceID       string                             `json:"deviceId"`
	Type           string                             `json:"type"`
	Epoch          string                             `json:"epoch"`
	Sequence       uint64                             `json:"sequence"`
	Refs           []canonicalPiSessionStatusIndexRef `json:"refs"`
}

type canonicalPiSessionStatusIndexRef struct {
	Backend     string `json:"backend"`
	DeviceID    string `json:"deviceId"`
	ProjectID   string `json:"projectId"`
	ProjectPath string `json:"projectPath"`
	SessionID   string `json:"sessionId"`
	Status      string `json:"status"`
	// Title, CreatedAt and ModifiedAt let the browser update an existing session
	// card in place from the pushed index instead of refetching the catalog
	// (ADR-0137). They are already scoped by piInteractionScope.
	Title      string `json:"title,omitempty"`
	CreatedAt  string `json:"createdAt,omitempty"`
	ModifiedAt string `json:"modifiedAt,omitempty"`
}

type canonicalPiSessionActivity struct {
	Backend     string `json:"backend"`
	DeviceID    string `json:"deviceId"`
	ProjectID   string `json:"projectId"`
	ProjectPath string `json:"projectPath"`
	SessionID   string `json:"sessionId"`
	Epoch       string `json:"epoch"`
	Sequence    uint64 `json:"sequence"`
	Status      string `json:"status"`
}

func (s *Server) handleAccountInteractionEvents(w http.ResponseWriter, r *http.Request) {
	user, ok := s.currentUser(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, "streaming_unavailable", "streaming is not supported")
		return
	}
	cookie, err := r.Cookie(sessionCookieName)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "unauthorized", "authentication required")
		return
	}

	// 客户端身份（ADR-0117）。客户端 id 由浏览器生成，同一浏览器的所有标签页
	// 共用。账号级事件流是「客户端是否在线」的来源：iOS 的 PWA 切后台会被
	// 系统挂起，连接断开，客户端随之判为离线。
	clientID := strings.TrimSpace(r.URL.Query().Get("clientId"))
	if validWebClientID(clientID) {
		s.webClients.add(user.ID, clientID)
		defer s.webClients.remove(user.ID, clientID)
		sessionToken, ok := s.authSessionTokenForRequest(r)
		if ok {
			s.recordWebClientConnection(user.ID, sessionToken, clientID)
		}
	}

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	incoming := make(chan accountInteractionIncoming, accountInteractionQueueSize)
	slow := make(chan struct{}, 1)
	sources := map[accountInteractionSourceKey]*accountInteractionSource{}
	var nextGeneration uint64
	defer func() {
		for _, source := range sources {
			if source.cancel != nil {
				source.cancel()
			}
		}
	}()

	grantEvents, releaseGrantEvents := s.grantEvents.subscribe(user.ID)
	defer releaseGrantEvents()
	refreshScope := time.NewTicker(accountInteractionScopeRefreshInterval)
	defer refreshScope.Stop()
	retrySources := time.NewTicker(accountInteractionSourceRetryInterval)
	defer retrySources.Stop()
	keepalive := time.NewTicker(accountInteractionKeepaliveInterval)
	defer keepalive.Stop()

	writeAccountInteractionSSE(w, "connected", map[string]any{})
	flusher.Flush()
	// 活动事件去重游标只属于这条 SSE 连接，连接结束时自然释放。
	activityCursors := map[string]uint64{}
	currentScope := accountInteractionScope{sources: map[accountInteractionSourceKey]bool{}, authorizations: map[string]accountInteractionPublicScope{}}
	replaceScope := func(nextUser User, force bool) {
		next := s.accountInteractionScope(nextUser)
		changed := !sameAccountInteractionScope(currentScope, next)
		for key, source := range sources {
			if next.sources[key] {
				continue
			}
			if source.cancel != nil {
				source.cancel()
			}
			delete(sources, key)
		}
		for key := range next.sources {
			if sources[key] == nil {
				sources[key] = &accountInteractionSource{key: key}
			}
		}
		if changed {
			for _, source := range sources {
				if source.cancel != nil {
					source.cancel()
				}
				source.running = false
				source.cancel = nil
			}
		}
		currentScope = next
		if changed || force {
			writeAccountInteractionSSE(w, "scope_replaced", map[string]any{"scopes": next.publicAuthorizations(), "sources": next.publicSources()})
			flusher.Flush()
		}
	}
	startSources := func() {
		for _, source := range sources {
			if source.running {
				continue
			}
			tunnel := s.tunnels.get(source.key.DeviceID)
			if tunnel == nil {
				if source.state != "offline" {
					source.state = "offline"
					writeAccountInteractionSSE(w, "source_offline", accountInteractionSourceStatus(source.key, "device_offline"))
					flusher.Flush()
				}
				continue
			}
			nextGeneration++
			source.generation = nextGeneration
			source.running = true
			attemptCtx, attemptCancel := context.WithCancel(ctx)
			source.cancel = attemptCancel
			go runAccountInteractionSource(attemptCtx, source.key, source.generation, tunnel, s.piEventBridges, s.events, incoming, slow)
		}
	}
	validateUser := func() (User, bool) {
		validation := s.auth.validateSession(cookie.Value)
		return validation.User, validation.OK && validation.User.ID == user.ID
	}

	replaceScope(user, true)
	startSources()
	for {
		select {
		case <-ctx.Done():
			return
		case <-slow:
			// Once the account fan-in drops an event there is no safe cursor shared
			// by every source. End the response so the browser reconnects and
			// rebuilds all interaction snapshots.
			return
		case <-keepalive.C:
			writeAccountInteractionSSE(w, "keepalive", map[string]any{})
			flusher.Flush()
		case <-retrySources.C:
			startSources()
		case <-refreshScope.C:
			nextUser, valid := validateUser()
			if !valid {
				return
			}
			user = nextUser
			replaceScope(user, false)
			startSources()
		case _, open := <-grantEvents:
			if !open {
				grantEvents = nil
				continue
			}
			nextUser, valid := validateUser()
			if !valid {
				return
			}
			user = nextUser
			replaceScope(user, false)
			startSources()
		case message := <-incoming:
			source := sources[message.source]
			if source == nil || source.generation != message.generation {
				continue
			}
			switch message.kind {
			case "online":
				previous := source.state
				source.state = "online"
				if previous != "" && previous != "online" {
					writeAccountInteractionSSE(w, "source_resync", accountInteractionSourceStatus(source.key, "source_connected"))
				}
				flusher.Flush()
			case "closed", "failed":
				source.running = false
				if source.cancel != nil {
					source.cancel()
				}
				source.cancel = nil
				if s.tunnels.get(source.key.DeviceID) == nil {
					source.state = "offline"
					writeAccountInteractionSSE(w, "source_offline", accountInteractionSourceStatus(source.key, "source_closed"))
				} else {
					source.state = "resync"
					writeAccountInteractionSSE(w, "source_resync", accountInteractionSourceStatus(source.key, "source_closed"))
				}
				flusher.Flush()
			case "event":
				nextUser, valid := validateUser()
				if !valid {
					return
				}
				user = nextUser
				if !s.writeAccountInteractionEnvelope(w, user, source.key, message.envelope, accountInteractionWriteOptions{ActivityCursors: activityCursors}) {
					continue
				}
				flusher.Flush()
				if source.key.Backend == accountInteractionPi && message.envelope.Event == "pi.reset" {
					if source.cancel != nil {
						source.cancel()
					}
					source.cancel = nil
					source.running = false
					source.state = "resync"
				}
			case "snapshots":
				nextUser, valid := validateUser()
				if !valid {
					return
				}
				user = nextUser
				for _, snapshot := range message.snapshots {
					s.writeAccountInteractionEnvelope(w, user, source.key, snapshot)
				}
				flusher.Flush()
			}
		}
	}
}

func runAccountInteractionSource(ctx context.Context, key accountInteractionSourceKey, generation uint64, tunnel *agentTunnel, bridges *deviceEventBridges, hub *eventHub, output chan<- accountInteractionIncoming, slow chan<- struct{}) {
	events, release, err := bridges.subscribe(ctx, key.DeviceID, tunnel, hub)
	if err != nil {
		enqueueAccountInteractionStatus(ctx, output, accountInteractionIncoming{source: key, generation: generation, kind: "failed"})
		return
	}
	defer release()
	if !enqueueAccountInteractionStatus(ctx, output, accountInteractionIncoming{source: key, generation: generation, kind: "online"}) {
		return
	}
	for {
		select {
		case <-ctx.Done():
			return
		case envelope, open := <-events:
			if !open {
				enqueueAccountInteractionStatus(ctx, output, accountInteractionIncoming{source: key, generation: generation, kind: "closed"})
				return
			}
			if !enqueueAccountInteraction(output, slow, accountInteractionIncoming{source: key, generation: generation, kind: "event", envelope: envelope}) {
				return
			}
		}
	}
}

func enqueueAccountInteractionStatus(ctx context.Context, output chan<- accountInteractionIncoming, message accountInteractionIncoming) bool {
	select {
	case output <- message:
		return true
	case <-ctx.Done():
		return false
	}
}

func enqueueAccountInteraction(output chan<- accountInteractionIncoming, slow chan<- struct{}, message accountInteractionIncoming) bool {
	select {
	case output <- message:
		return true
	default:
		select {
		case slow <- struct{}{}:
		default:
		}
		return false
	}
}

func (s *Server) accountInteractionScope(user User) accountInteractionScope {
	scope := accountInteractionScope{
		sources:        map[accountInteractionSourceKey]bool{},
		authorizations: map[string]accountInteractionPublicScope{},
	}
	visibleRoles := s.resources.visibleDeviceRoles(user.ID)
	for _, device := range s.devices.list(user, visibleRoles) {
		if device.Revoked || !s.devices.active(device.ID) {
			continue
		}
		// Pi 的交互观察只服务浏览器收件箱流（ADR-0105 修订 ADR-0099 第 6 条）：
		// 审批发现、会话运行状态仍需 Cloud 转发索引事件，而推送仍由 Agent
		// 主动上报（interaction_push.go 不消费 Pi 源）。
		piScope, err := s.piInteractionScope(user, device.ID)
		if err == nil && piScope.Allowed() {
			scope.sources[accountInteractionSourceKey{DeviceID: device.ID, Backend: accountInteractionPi}] = true
			scope.addPiAuthorizations(device.ID, piScope)
		}
	}
	return scope
}

func sameAccountInteractionScope(left, right accountInteractionScope) bool {
	if len(left.sources) != len(right.sources) || len(left.authorizations) != len(right.authorizations) {
		return false
	}
	for key := range left.sources {
		if !right.sources[key] {
			return false
		}
	}
	for key := range left.authorizations {
		if _, ok := right.authorizations[key]; !ok {
			return false
		}
	}
	return true
}

func (s *accountInteractionScope) addAuthorization(scope accountInteractionPublicScope) {
	key := strings.Join([]string{scope.Backend, scope.DeviceID, scope.ProjectID, scope.SessionID, fmt.Sprint(scope.FullDevice)}, "\x00")
	s.authorizations[key] = scope
}

func (s *accountInteractionScope) addPiAuthorizations(deviceID string, scope piInteractionScope) {
	if scope.FullDevice {
		s.addAuthorization(accountInteractionPublicScope{Backend: string(accountInteractionPi), DeviceID: deviceID, FullDevice: true})
		return
	}
	for projectID := range scope.ProjectIDs {
		s.addAuthorization(accountInteractionPublicScope{Backend: string(accountInteractionPi), DeviceID: deviceID, ProjectID: projectID})
	}
	for _, meta := range scope.ByExact {
		s.addAuthorization(accountInteractionPublicScope{Backend: string(accountInteractionPi), DeviceID: deviceID, ProjectID: meta.ProjectID, SessionID: meta.ID})
	}
}

func (s accountInteractionScope) publicAuthorizations() []accountInteractionPublicScope {
	keys := make([]string, 0, len(s.authorizations))
	for key := range s.authorizations {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	result := make([]accountInteractionPublicScope, 0, len(keys))
	for _, key := range keys {
		result = append(result, s.authorizations[key])
	}
	return result
}

func (s accountInteractionScope) publicSources() []accountInteractionScopeSource {
	byDevice := map[string][]string{}
	for key := range s.sources {
		byDevice[key.DeviceID] = append(byDevice[key.DeviceID], string(key.Backend))
	}
	deviceIDs := make([]string, 0, len(byDevice))
	for deviceID := range byDevice {
		deviceIDs = append(deviceIDs, deviceID)
	}
	sort.Strings(deviceIDs)
	result := make([]accountInteractionScopeSource, 0, len(deviceIDs))
	for _, deviceID := range deviceIDs {
		backends := byDevice[deviceID]
		sort.Strings(backends)
		result = append(result, accountInteractionScopeSource{DeviceID: deviceID, Backends: backends})
	}
	return result
}

// accountInteractionWriteOptions 携带单条 SSE 连接上的转发状态。
type accountInteractionWriteOptions struct {
	// ActivityCursors 记录每条（设备, 会话, epoch）已转发的最大活动序列。
	// 上游重复投递同一聊天事件时，这里保证只写一次。
	ActivityCursors map[string]uint64
}

func (s *Server) writeAccountInteractionEnvelope(w http.ResponseWriter, user User, source accountInteractionSourceKey, envelope protocol.Envelope, options ...accountInteractionWriteOptions) bool {
	var activityCursors map[string]uint64
	if len(options) > 0 {
		activityCursors = options[0].ActivityCursors
	}
	scope, err := s.piInteractionScope(user, source.DeviceID)
	if err != nil || !scope.Allowed() {
		return false
	}
	switch envelope.Event {
	case "pi":
		return s.writeAccountPiSessionActivity(w, user, source, scope, envelope, activityCursors)
	case "pi-approval-index":
		if event, ok := decodePiApprovalIndex(envelope.Body); ok {
			s.materializePiIndexSessions(source.DeviceID, piApprovalIndexKeys(event), scope)
			scope, err = s.piInteractionScope(user, source.DeviceID)
			if err != nil {
				return false
			}
		}
		event, unknown, ok := canonicalPiApprovalIndex(scope, source.DeviceID, envelope)
		if !ok {
			return false
		}
		writeAccountInteractionSSE(w, "pi_approval_index", map[string]any{
			"backend": accountInteractionPi, "deviceId": source.DeviceID,
			"type": event.Type, "epoch": event.Epoch, "sequence": event.Sequence, "refs": event.Refs,
		})
		if unknown && scope.FullDevice {
			writeAccountInteractionSSE(w, "source_resync", accountInteractionSourceStatus(source, "unknown_pi_session"))
		}
		return true
	case "pi-session-status-index":
		if event, ok := decodePiSessionStatusIndex(envelope.Body); ok {
			s.applyPiCatalogIndex(source.DeviceID, event, scope)
			scope, err = s.piInteractionScope(user, source.DeviceID)
			if err != nil {
				return false
			}
		}
		event, unknown, ok := canonicalPiSessionStatusIndex(scope, source.DeviceID, envelope)
		if !ok {
			return false
		}
		writeAccountInteractionSSE(w, "pi_session_status", event)
		if unknown && scope.FullDevice {
			writeAccountInteractionSSE(w, "source_resync", accountInteractionSourceStatus(source, "unknown_pi_session_status"))
		}
		return true
	case "pi-approval":
		event, ok := s.canonicalPiApprovalForInteractionScope(scope, envelope)
		if !ok {
			return false
		}
		payload := map[string]any{
			"backend": accountInteractionPi, "deviceId": source.DeviceID,
			"sessionId": event.SessionID, "body": event,
		}
		if meta, err := s.piSessionByID(event.SessionID); err == nil && meta.DeviceID == source.DeviceID {
			payload["projectId"] = meta.ProjectID
			payload["projectPath"] = "pi-project:" + meta.ProjectID
		}
		writeAccountInteractionSSE(w, "pi_approval", payload)
		return true
	case "pi.reset":
		// 运行时重置后旧快照不再可信，下一次索引推送会重新建立。
		s.clearPiCatalogSnapshot(source.DeviceID)
		writeAccountInteractionSSE(w, "source_resync", accountInteractionSourceStatus(source, "pi_runtime_reset"))
		return true
	}
	return false
}

func (s *Server) piInteractionScope(user User, deviceID string) (piInteractionScope, error) {
	scope := piInteractionScope{
		FullDevice: s.canAccessDevice(user, deviceID, resourceRoleViewer),
		ProjectIDs: map[string]bool{},
		ByExact:    map[piInteractionExactKey]*piSessionRow{},
		ByNative:   map[string][]*piSessionRow{},
	}
	if !s.devices.active(deviceID) || s.resources == nil || s.resources.db == nil {
		return scope, nil
	}
	projects, err := s.resources.listProjects()
	if err != nil {
		return scope, err
	}
	for _, project := range projects {
		if project.DeviceID == deviceID && s.canAccessProject(user, project.ID, resourceRoleViewer) {
			scope.ProjectIDs[project.ID] = true
		}
	}
	rows, err := s.resources.db.Query(`
SELECT ps.id, ps.device_id, ps.project_id, ps.owner_user_id, ps.native_id, ps.cwd
FROM coding_sessions ps
JOIN projects p ON p.id = ps.project_id
  AND p.device_id = ps.device_id
  AND p.directory = ps.cwd
  AND p.owner_user_id = ps.owner_user_id
WHERE ps.device_id = ?`, deviceID)
	if err != nil {
		return scope, err
	}
	var metas []*piSessionRow
	for rows.Next() {
		meta := &piSessionRow{}
		if err := rows.Scan(&meta.ID, &meta.DeviceID, &meta.ProjectID, &meta.OwnerUserID, &meta.NativeID, &meta.Cwd); err != nil {
			rows.Close()
			return scope, err
		}
		metas = append(metas, meta)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return scope, err
	}
	if err := rows.Close(); err != nil {
		return scope, err
	}
	for _, meta := range metas {
		if !s.canAccessPiSession(user, meta, resourceRoleViewer) {
			continue
		}
		key := piInteractionExactKey{Cwd: meta.Cwd, NativeID: meta.NativeID}
		if scope.ByExact[key] != nil {
			delete(scope.ByExact, key)
			continue
		}
		scope.ByExact[key] = meta
		scope.ByNative[meta.NativeID] = append(scope.ByNative[meta.NativeID], meta)
	}
	return scope, nil
}

func decodePiApprovalIndex(body []byte) (protocol.PiApprovalIndexEvent, bool) {
	var event protocol.PiApprovalIndexEvent
	if len(body) == 0 || hasDuplicateJSONKeys(body) || decodeJSONStrict(&event, body) != nil || event.Validate() != nil {
		return event, false
	}
	return event, true
}

func decodePiSessionStatusIndex(body []byte) (protocol.PiSessionStatusIndexEvent, bool) {
	var event protocol.PiSessionStatusIndexEvent
	if len(body) == 0 || len(body) > protocol.MaxPiStatusIndexBytes || hasDuplicateJSONKeys(body) || decodeJSONStrict(&event, body) != nil || event.Validate() != nil {
		return event, false
	}
	return event, true
}

func (s *Server) writeAccountPiSessionActivity(w http.ResponseWriter, user User, source accountInteractionSourceKey, scope piInteractionScope, envelope protocol.Envelope, activityCursors map[string]uint64) bool {
	var event protocol.PiChatEvent
	if len(envelope.Body) == 0 || len(envelope.Body) > protocol.MaxPiEventBytes || !utf8.Valid(envelope.Body) || !json.Valid(envelope.Body) || hasDuplicateJSONKeys(envelope.Body) || decodeJSONStrict(&event, envelope.Body) != nil {
		return false
	}
	// encoding/json accepts case-insensitive struct keys, including conflicting
	// aliases. Identity and cursor fields must use the exact wire spelling.
	var fields map[string]json.RawMessage
	if json.Unmarshal(envelope.Body, &fields) != nil {
		return false
	}
	for key := range fields {
		switch key {
		case "type", "sessionId", "cwd", "epoch", "sequence", "status", "messages", "removals", "baseMessageId", "contextUsage", "eventId", "prevEventId", "appendText", "appendThinking":
		default:
			return false
		}
	}
	if event.Cwd != "" && envelope.ProjectPath != "" && event.Cwd != envelope.ProjectPath {
		return false
	}
	if event.Cwd == "" {
		event.Cwd = envelope.ProjectPath
	}
	if event.Validate() != nil || strings.ContainsAny(event.SessionID, "\x00\n\r\t /\\") || ((event.Type == "chat.replaced" || event.Type == "chat.delta") && event.Messages == nil) {
		return false
	}
	messageIDs := make(map[string]bool, len(event.Messages))
	for _, message := range event.Messages {
		if messageIDs[message.ID] {
			return false
		}
		messageIDs[message.ID] = true
	}
	// 同一序列已经转发过时直接跳过：上游会重复投递同一聊天事件，
	// 重复写只会多一次网络唤醒。
	cursorKey := source.DeviceID + "\x00" + event.SessionID + "\x00" + event.Epoch
	if activityCursors != nil {
		if previous, ok := activityCursors[cursorKey]; ok && previous >= event.Sequence {
			return true
		}
	}

	key := piInteractionExactKey{Cwd: event.Cwd, NativeID: event.SessionID}
	meta := scope.ByExact[key]
	discovered := false
	if event.Cwd == "" {
		candidates := scope.ByNative[event.SessionID]
		if len(candidates) != 1 || !s.uniquePiNativeSession(candidates[0]) {
			return false
		}
		meta = candidates[0]
	} else if meta == nil {
		// Reuse index discovery's device/project authorization. A session grant
		// must never authorize a new sibling session, even in the same cwd.
		s.materializePiIndexSessions(source.DeviceID, []piInteractionExactKey{key}, scope)
		nextScope, err := s.piInteractionScope(user, source.DeviceID)
		if err != nil {
			return false
		}
		meta = nextScope.ByExact[key]
		if meta == nil {
			if nextScope.FullDevice {
				writeAccountInteractionSSE(w, "source_resync", accountInteractionSourceStatus(source, "unknown_pi_session_activity"))
				return true
			}
			return false
		}
		discovered = true
	}
	if meta == nil {
		return false
	}
	if activityCursors != nil {
		activityCursors[cursorKey] = event.Sequence
	}
	writeAccountInteractionSSE(w, "pi_session_activity", canonicalPiSessionActivity{
		Backend: string(accountInteractionPi), DeviceID: source.DeviceID,
		ProjectID: meta.ProjectID, ProjectPath: "pi-project:" + meta.ProjectID, SessionID: meta.ID,
		Epoch: event.Epoch, Sequence: event.Sequence, Status: event.Status,
	})
	if discovered {
		writeAccountInteractionSSE(w, "source_refresh", accountInteractionSourceStatus(source, "pi_session_discovered"))
	}
	return true
}

func canonicalPiApprovalIndex(scope piInteractionScope, deviceID string, envelope protocol.Envelope) (canonicalPiApprovalIndexReplacement, bool, bool) {
	result := canonicalPiApprovalIndexReplacement{Refs: []canonicalPiApprovalIndexRef{}}
	if envelope.Event != "pi-approval-index" {
		return result, false, false
	}
	raw, ok := decodePiApprovalIndex(envelope.Body)
	if !ok {
		return result, false, false
	}
	result.Type = raw.Type
	result.Epoch = raw.Epoch
	result.Sequence = raw.Sequence
	unknown := false
	for _, ref := range raw.Refs {
		meta := scope.ByExact[piInteractionExactKey{Cwd: ref.Cwd, NativeID: ref.SessionID}]
		if meta == nil {
			unknown = true
			continue
		}
		result.Refs = append(result.Refs, canonicalPiApprovalIndexRef{
			Backend: string(accountInteractionPi), DeviceID: deviceID, ProjectID: meta.ProjectID,
			ProjectPath: "pi-project:" + meta.ProjectID, SessionID: meta.ID, PendingCount: ref.PendingCount,
		})
	}
	return result, unknown, true
}

func canonicalPiSessionStatusIndex(scope piInteractionScope, deviceID string, envelope protocol.Envelope) (canonicalPiSessionStatusIndexReplacement, bool, bool) {
	result := canonicalPiSessionStatusIndexReplacement{Backend: string(accountInteractionPi), DeviceID: deviceID, Refs: []canonicalPiSessionStatusIndexRef{}}
	if envelope.Event != "pi-session-status-index" {
		return result, false, false
	}
	raw, ok := decodePiSessionStatusIndex(envelope.Body)
	if !ok {
		return result, false, false
	}
	// 保留账户事件的路由类型，同时标出这份快照实际覆盖的后端。
	result.SessionBackend = protocol.NormalizeBackend(raw.Backend)
	result.Type = raw.Type
	result.Epoch = raw.Epoch
	result.Sequence = raw.Sequence
	unknown := false
	for _, ref := range raw.Refs {
		meta := scope.ByExact[piInteractionExactKey{Cwd: ref.Cwd, NativeID: ref.SessionID}]
		if meta == nil {
			unknown = true
			continue
		}
		result.Refs = append(result.Refs, canonicalPiSessionStatusIndexRef{
			Backend: string(accountInteractionPi), DeviceID: deviceID, ProjectID: meta.ProjectID,
			ProjectPath: "pi-project:" + meta.ProjectID, SessionID: meta.ID, Status: ref.Status,
			Title: ref.Title, CreatedAt: ref.CreatedAt, ModifiedAt: ref.ModifiedAt,
		})
	}
	return result, unknown, true
}

func piApprovalIndexKeys(event protocol.PiApprovalIndexEvent) []piInteractionExactKey {
	keys := make([]piInteractionExactKey, 0, len(event.Refs))
	for _, ref := range event.Refs {
		keys = append(keys, piInteractionExactKey{Cwd: ref.Cwd, NativeID: ref.SessionID})
	}
	return keys
}

func piSessionStatusIndexKeys(event protocol.PiSessionStatusIndexEvent) []piInteractionExactKey {
	keys := make([]piInteractionExactKey, 0, len(event.Refs))
	for _, ref := range event.Refs {
		keys = append(keys, piInteractionExactKey{Cwd: ref.Cwd, NativeID: ref.SessionID})
	}
	return keys
}

func (s *Server) materializePiIndexSessions(deviceID string, refs []piInteractionExactKey, scope piInteractionScope) {
	ownerUserID := s.devices.ownerUserID(deviceID)
	if ownerUserID == "" {
		return
	}
	for _, ref := range refs {
		var existing int
		err := s.resources.db.QueryRow("SELECT 1 FROM coding_sessions WHERE device_id = ? AND cwd = ? AND native_id = ?", deviceID, ref.Cwd, ref.NativeID).Scan(&existing)
		if err == nil {
			continue
		}
		if !errors.Is(err, sql.ErrNoRows) {
			continue
		}
		project, err := s.resources.projectByDirectory(deviceID, ref.Cwd)
		if err != nil {
			if !scope.FullDevice {
				continue
			}
			projectID := s.resources.projectMetadataID(deviceID, ref.Cwd)
			if err := s.resources.upsertPiProjectBatch(context.Background(), ownerUserID, deviceID, []projectMetadata{{ID: projectID, Worktree: ref.Cwd}}); err != nil {
				continue
			}
			project, err = s.resources.projectByDirectory(deviceID, ref.Cwd)
			if err != nil {
				continue
			}
		}
		if project.OwnerUserID != ownerUserID || (!scope.FullDevice && !scope.ProjectIDs[project.ID]) {
			continue
		}
		now := time.Now().UTC()
		_ = s.upsertPiSession(&piSessionRow{
			ID: ref.NativeID, DeviceID: deviceID,
			ProjectID: project.ID, OwnerUserID: ownerUserID, NativeID: ref.NativeID, Cwd: ref.Cwd,
			Active: true, CreatedAt: now, ModifiedAt: now, SeenAt: now,
		})
	}
}

func (s *Server) canonicalPiApprovalForInteractionScope(scope piInteractionScope, envelope protocol.Envelope) (protocol.PiApprovalEvent, bool) {
	if envelope.Event != "pi-approval" || len(envelope.Body) == 0 || len(envelope.Body) > protocol.MaxPiApprovalSnapshotBytes || hasDuplicateJSONKeys(envelope.Body) {
		return protocol.PiApprovalEvent{}, false
	}
	var raw protocol.PiApprovalEvent
	if decodeJSONStrict(&raw, envelope.Body) != nil {
		return protocol.PiApprovalEvent{}, false
	}
	cwd := raw.Cwd
	if cwd != "" && envelope.ProjectPath != "" && cwd != envelope.ProjectPath {
		return protocol.PiApprovalEvent{}, false
	}
	if cwd == "" {
		cwd = envelope.ProjectPath
	}
	if cwd != "" {
		candidate := scope.ByExact[piInteractionExactKey{Cwd: cwd, NativeID: raw.SessionID}]
		if candidate == nil {
			return protocol.PiApprovalEvent{}, false
		}
		event, ok, _ := s.canonicalPiApprovalEvent(candidate, envelope)
		return event, ok
	}
	candidates := scope.ByNative[raw.SessionID]
	if len(candidates) != 1 {
		return protocol.PiApprovalEvent{}, false
	}
	event, ok, _ := s.canonicalPiApprovalEvent(candidates[0], envelope)
	return event, ok
}

func accountInteractionSourceStatus(source accountInteractionSourceKey, reason string) map[string]string {
	return map[string]string{"deviceId": source.DeviceID, "backend": string(source.Backend), "reason": reason}
}

func writeAccountInteractionSSE(w http.ResponseWriter, name string, body any) {
	payload, err := json.Marshal(body)
	if err != nil {
		return
	}
	_, _ = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", name, payload)
}
