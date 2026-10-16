package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

const (
	sessionDeleteMaxAttempts = 3
	sessionDeleteRetryDelay  = 150 * time.Millisecond
	sessionChildrenListLimit = 1000
	// sessionDeleteBatchSize 限制单批状态检查与删除的会话数量。
	// 大树删除按此批量分批推进，避免单批操作占用过长时间。
	sessionDeleteBatchSize = 64
	// sessionTreeMaxNodes 是会话树遍历的安全上限，防止异常树（如循环引用
	// 或无限膨胀）耗尽资源。正常删除不再受此上限拦截，只有遍历阶段会检查。
	sessionTreeMaxNodes = 1024
)

var errSessionBusy = errors.New("session is busy or retrying; refuse permanent delete")
var errSessionGated = errors.New("session is being deleted or already deleted")

type pendingCleanup struct {
	sessionID   string
	projectPath string
}

type sessionDeleteGate struct {
	mu sync.Mutex
	// Each process-lifetime session ID keeps one mutex. Safe reference-counted
	// reclamation would add more synchronization complexity than this bounded
	// per-session state warrants.
	keys     map[string]*sync.Mutex
	deleted  map[string]bool
	inFlight map[string]bool
	pending  []pendingCleanup
}

func (g *sessionDeleteGate) keyFor(id string) *sync.Mutex {
	if g.keys == nil {
		g.keys = make(map[string]*sync.Mutex)
	}
	mu, ok := g.keys[id]
	if !ok {
		mu = &sync.Mutex{}
		g.keys[id] = mu
	}
	return mu
}

func (g *sessionDeleteGate) acquireMutation(sessionID string) (func(), error) {
	g.mu.Lock()
	if g.deleted[sessionID] || g.inFlight[sessionID] {
		g.mu.Unlock()
		return nil, errSessionGated
	}
	sessionMu := g.keyFor(sessionID)
	g.mu.Unlock()

	sessionMu.Lock()

	g.mu.Lock()
	gated := g.deleted[sessionID] || g.inFlight[sessionID]
	g.mu.Unlock()
	if gated {
		sessionMu.Unlock()
		return nil, errSessionGated
	}

	return func() { sessionMu.Unlock() }, nil
}

func (g *sessionDeleteGate) acquireDelete(ids []string) (func(), error) {
	sorted := uniqueSortedStrings(ids)

	g.mu.Lock()
	if g.inFlight == nil {
		g.inFlight = make(map[string]bool)
	}
	for _, id := range sorted {
		if g.inFlight[id] {
			g.mu.Unlock()
			return nil, errSessionGated
		}
	}
	mutexes := make([]*sync.Mutex, len(sorted))
	for i, id := range sorted {
		mutexes[i] = g.keyFor(id)
	}
	marked := make([]string, 0, len(sorted))
	for _, id := range sorted {
		if !g.deleted[id] {
			g.inFlight[id] = true
			marked = append(marked, id)
		}
	}
	g.mu.Unlock()

	for _, mu := range mutexes {
		mu.Lock()
	}

	g.mu.Lock()
	for _, id := range sorted {
		if g.deleted[id] {
			delete(g.inFlight, id)
		}
	}
	g.mu.Unlock()

	release := func() {
		g.mu.Lock()
		for _, id := range marked {
			if !g.deleted[id] {
				delete(g.inFlight, id)
			}
		}
		g.mu.Unlock()
		for i := len(mutexes) - 1; i >= 0; i-- {
			mutexes[i].Unlock()
		}
	}

	return release, nil
}

func (g *sessionDeleteGate) confirmDeleted(id string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.deleted == nil {
		g.deleted = make(map[string]bool)
	}
	delete(g.inFlight, id)
	g.deleted[id] = true
}

func (g *sessionDeleteGate) isDeleted(id string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.deleted[id]
}

func (g *sessionDeleteGate) addPendingCleanup(sessionID, projectPath string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, p := range g.pending {
		if p.sessionID == sessionID && p.projectPath == projectPath {
			return
		}
	}
	g.pending = append(g.pending, pendingCleanup{sessionID: sessionID, projectPath: projectPath})
}

func (g *sessionDeleteGate) clearPendingCleanup(sessionID, projectPath string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	filtered := g.pending[:0]
	for _, p := range g.pending {
		if p.sessionID == sessionID && p.projectPath == projectPath {
			continue
		}
		filtered = append(filtered, p)
	}
	g.pending = filtered
}

func (g *sessionDeleteGate) takePendingForProject(projectPath string) []pendingCleanup {
	g.mu.Lock()
	defer g.mu.Unlock()
	var taken []pendingCleanup
	remaining := g.pending[:0]
	for _, p := range g.pending {
		if p.projectPath == projectPath {
			taken = append(taken, p)
			continue
		}
		remaining = append(remaining, p)
	}
	g.pending = remaining
	return taken
}

func (g *sessionDeleteGate) restorePending(entries []pendingCleanup) {
	if len(entries) == 0 {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	for _, e := range entries {
		found := false
		for _, p := range g.pending {
			if p.sessionID == e.sessionID && p.projectPath == e.projectPath {
				found = true
				break
			}
		}
		if !found {
			g.pending = append(g.pending, e)
		}
	}
}

func uniqueSortedStrings(input []string) []string {
	seen := make(map[string]bool, len(input))
	out := make([]string, 0, len(input))
	for _, s := range input {
		if s != "" && !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	sort.Strings(out)
	return out
}

type sessionDeleteResult struct {
	deletedSessionIDs []string
}

type sessionConflictError struct {
	sessionID string
	status    string
}

func (e *sessionConflictError) Error() string {
	return fmt.Sprintf("session %s is %s; refuse permanent delete", e.sessionID, e.status)
}

func (p *OpencodeProxy) retryPendingCleanups(projectPath string) {
	entries := p.sessionDeleteGate.takePendingForProject(projectPath)
	if len(entries) == 0 {
		return
	}
	var failed []pendingCleanup
	for _, entry := range entries {
		if err := p.purgeSessionLocalState(entry.projectPath, entry.sessionID); err != nil {
			failed = append(failed, entry)
			continue
		}
	}
	if len(failed) > 0 {
		p.sessionDeleteGate.restorePending(failed)
	}
}

func (p *OpencodeProxy) handleSessionDelete(ctx context.Context, request protocol.Envelope, sessionID string) (protocol.Envelope, error) {
	if strings.TrimSpace(request.ProjectPath) == "" {
		zap.L().Warn("opencode session delete rejected: project path is required",
			zap.String("sessionID", sessionID),
		)
		return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: "project path is required"}, nil
	}
	if p.Manager == nil {
		zap.L().Warn("opencode session delete rejected: opencode manager is not configured",
			zap.String("sessionID", sessionID),
			zap.String("projectPath", request.ProjectPath),
		)
		return protocol.Envelope{OK: false, Status: http.StatusBadGateway, Error: "opencode manager is not configured"}, nil
	}
	if _, err := p.Manager.validateRequestDirectory(request.ProjectPath); err != nil {
		zap.L().Warn("opencode session delete rejected: project path is outside allowed workspace roots",
			zap.String("sessionID", sessionID),
			zap.String("projectPath", request.ProjectPath),
			zap.Error(err),
		)
		return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: "project path is outside allowed workspace roots"}, nil
	}
	if status, ok := p.Manager.SessionRuntimeStatus(sessionID); ok {
		switch status {
		case "busy", "retry":
			zap.L().Warn("opencode session delete rejected: session is busy or retrying",
				zap.String("sessionID", sessionID),
				zap.String("projectPath", request.ProjectPath),
				zap.String("status", status),
			)
			return protocol.Envelope{
				OK:     false,
				Status: http.StatusConflict,
				Error:  (&sessionConflictError{sessionID: sessionID, status: status}).Error(),
			}, nil
		}
	}
	p.retryPendingCleanups(request.ProjectPath)
	orderedIDs, err := p.collectSessionTree(ctx, request, sessionID)
	if err == nil {
		err = p.assertSessionsIdleUpstream(ctx, request, orderedIDs)
	}
	if err != nil {
		var ce *sessionConflictError
		switch {
		case errors.As(err, &ce):
			zap.L().Warn("opencode session delete rejected: session is busy or retrying",
				zap.String("sessionID", sessionID),
				zap.String("projectPath", request.ProjectPath),
				zap.Error(ce),
			)
			return protocol.Envelope{OK: false, Status: http.StatusConflict, Error: ce.Error()}, nil
		case errors.Is(err, errSessionBusy):
			zap.L().Warn("opencode session delete rejected: session is busy or retrying",
				zap.String("sessionID", sessionID),
				zap.String("projectPath", request.ProjectPath),
				zap.Error(err),
			)
			return protocol.Envelope{OK: false, Status: http.StatusConflict, Error: err.Error()}, nil
		default:
			zap.L().Warn("opencode session delete failed: session tree preflight failed",
				zap.String("sessionID", sessionID),
				zap.String("projectPath", request.ProjectPath),
				zap.Error(err),
			)
			return protocol.Envelope{OK: false, Status: http.StatusBadGateway, Error: err.Error()}, nil
		}
	}
	if err := p.ensureMessageBlobStore(); err != nil {
		zap.L().Warn("opencode session delete failed: message blob store is not available",
			zap.String("sessionID", sessionID),
			zap.String("projectPath", request.ProjectPath),
			zap.Error(err),
		)
		return protocol.Envelope{OK: false, Status: http.StatusBadGateway, Error: "session deletion is not available"}, nil
	}
	for _, id := range orderedIDs {
		if status, ok := p.Manager.SessionRuntimeStatus(id); ok {
			switch status {
			case "busy", "retry":
				zap.L().Warn("opencode session delete rejected: session is busy or retrying",
					zap.String("sessionID", sessionID),
					zap.String("projectPath", request.ProjectPath),
					zap.String("conflictSessionID", id),
					zap.String("status", status),
				)
				return protocol.Envelope{
					OK:     false,
					Status: http.StatusConflict,
					Error:  (&sessionConflictError{sessionID: id, status: status}).Error(),
				}, nil
			}
		}
	}
	mutation := p.pageCache().beginMutation(request.ProjectPath, sessionID)
	defer p.pageCache().endMutation(mutation)
	release, err := p.sessionDeleteGate.acquireDelete(orderedIDs)
	if err != nil {
		zap.L().Warn("opencode session delete rejected: session deletion is already in progress",
			zap.String("sessionID", sessionID),
			zap.String("projectPath", request.ProjectPath),
			zap.Error(err),
		)
		return protocol.Envelope{OK: false, Status: http.StatusConflict, Error: "session deletion is already in progress"}, nil
	}
	defer release()
	result := &sessionDeleteResult{}
	if err := p.deleteSessionTreeBatched(ctx, request, orderedIDs, result); err != nil {
		zap.L().Warn("opencode session delete failed: batched tree delete failed",
			zap.String("sessionID", sessionID),
			zap.String("projectPath", request.ProjectPath),
			zap.Int("deletedCount", len(result.deletedSessionIDs)),
			zap.Error(err),
		)
		return protocol.Envelope{OK: false, Status: http.StatusBadGateway, Error: err.Error()}, nil
	}
	zap.L().Info("opencode session delete completed",
		zap.String("sessionID", sessionID),
		zap.String("projectPath", request.ProjectPath),
		zap.Int("deletedCount", len(result.deletedSessionIDs)),
	)
	body, _ := json.Marshal(map[string]any{"ok": true, "deletedSessionIds": result.deletedSessionIDs})
	return protocol.Envelope{OK: true, Status: http.StatusOK, Body: body}, nil
}

// collectSessionTree 广度优先遍历会话树，返回按深度从深到浅排序的会话 ID
// 列表（子会话始终排在父会话之前），供分批逐层删除使用。遍历本身不再受
// 旧的 64 个总量上限拦截，只受 sessionTreeMaxNodes 安全上限保护。
func (p *OpencodeProxy) collectSessionTree(ctx context.Context, request protocol.Envelope, rootID string) ([]string, error) {
	visited := map[string]bool{rootID: true}
	depth := map[string]int{rootID: 0}
	order := []string{rootID}
	queue := []string{rootID}
	for len(queue) > 0 {
		id := queue[0]
		queue = queue[1:]
		children, err := p.discoverSessionDescendants(ctx, request, id)
		if err != nil {
			return nil, err
		}
		for _, childID := range children {
			// 菱形结构（多父节点）下取最深路径，保证所有父节点都晚于子节点删除。
			if candidate := depth[id] + 1; candidate > depth[childID] {
				depth[childID] = candidate
			}
			if visited[childID] {
				continue
			}
			visited[childID] = true
			if len(visited) > sessionTreeMaxNodes {
				return nil, fmt.Errorf("session tree exceeds maximum size of %d sessions", sessionTreeMaxNodes)
			}
			order = append(order, childID)
			queue = append(queue, childID)
		}
	}
	// 深度降序稳定排序：同层保持发现顺序，子会话永远先于父会话。
	sort.SliceStable(order, func(i, j int) bool { return depth[order[i]] > depth[order[j]] })
	return order, nil
}

// assertSessionsIdleUpstream 分批检查会话的上游运行状态（每批不超过
// sessionDeleteBatchSize），发现 busy 或 retry 状态时返回冲突错误拒绝删除。
func (p *OpencodeProxy) assertSessionsIdleUpstream(ctx context.Context, request protocol.Envelope, ids []string) error {
	for start := 0; start < len(ids); start += sessionDeleteBatchSize {
		batch := ids[start:min(start+sessionDeleteBatchSize, len(ids))]
		envelope, err := p.handle(ctx, protocol.Envelope{
			Method:      http.MethodGet,
			Path:        "/session/status",
			ProjectPath: request.ProjectPath,
			ProjectID:   request.ProjectID,
			Headers:     request.Headers,
			Query:       "cmSessionIds=" + strings.Join(batch, ","),
		}, true)
		if err != nil {
			return fmt.Errorf("status check batch: %w", err)
		}
		if !envelope.OK {
			return fmt.Errorf("status check batch: upstream returned status %d", envelope.Status)
		}
		var statuses map[string]struct {
			Type string `json:"type"`
		}
		if err := json.Unmarshal(envelope.Body, &statuses); err != nil {
			return fmt.Errorf("status check batch: invalid response")
		}
		for _, id := range batch {
			if s, ok := statuses[id]; ok && (s.Type == "busy" || s.Type == "retry") {
				return &sessionConflictError{sessionID: id, status: s.Type}
			}
		}
	}
	return nil
}

// deleteSessionTreeBatched 按 collectSessionTree 给出的深度降序列表分批删除
// 会话（每批不超过 sessionDeleteBatchSize）。任一会话删除失败或验证未通过
// 即中止，已删除的会话保持已确认状态，剩余树结构不被破坏。
func (p *OpencodeProxy) deleteSessionTreeBatched(ctx context.Context, request protocol.Envelope, orderedIDs []string, result *sessionDeleteResult) error {
	total := len(orderedIDs)
	for start := 0; start < total; start += sessionDeleteBatchSize {
		batch := orderedIDs[start:min(start+sessionDeleteBatchSize, total)]
		for _, id := range batch {
			survivors, err := p.deleteAndVerifySession(ctx, request, id, result)
			if err != nil {
				return err
			}
			if len(survivors) > 0 {
				return fmt.Errorf("sessions still present after delete: %s", strings.Join(survivors, ", "))
			}
		}
		if start+sessionDeleteBatchSize < total {
			zap.L().Info("opencode session delete batch completed",
				zap.String("projectPath", request.ProjectPath),
				zap.Int("deletedCount", len(result.deletedSessionIDs)),
				zap.Int("totalCount", total),
			)
		}
	}
	return nil
}

func (p *OpencodeProxy) discoverSessionDescendants(ctx context.Context, request protocol.Envelope, sessionID string) ([]string, error) {
	envelope, err := p.handle(ctx, protocol.Envelope{
		Method:      http.MethodGet,
		Path:        "/session/" + sessionID + "/children",
		ProjectPath: request.ProjectPath,
		ProjectID:   request.ProjectID,
		Headers:     request.Headers,
	}, true)
	if err != nil {
		return nil, err
	}
	if envelope.Status == http.StatusNotFound {
		return nil, nil
	}
	if !envelope.OK {
		return nil, fmt.Errorf("children list for session %s: upstream returned status %d", sessionID, envelope.Status)
	}
	body := envelope.Body
	if len(body) == 0 || string(body) == "null" {
		return nil, nil
	}
	var entries []json.RawMessage
	if err := json.Unmarshal(body, &entries); err == nil {
		return extractSessionChildIDs(entries)
	}
	var asObject map[string]json.RawMessage
	if err := json.Unmarshal(body, &asObject); err != nil {
		return nil, fmt.Errorf("children list for session %s: malformed response", sessionID)
	}
	if raw, ok := asObject["children"]; ok {
		if err := json.Unmarshal(raw, &entries); err != nil {
			return nil, fmt.Errorf("children list for session %s: malformed children field", sessionID)
		}
		return extractSessionChildIDs(entries)
	}
	if raw, ok := asObject["sessions"]; ok {
		if err := json.Unmarshal(raw, &entries); err != nil {
			return nil, fmt.Errorf("children list for session %s: malformed sessions field", sessionID)
		}
		return extractSessionChildIDs(entries)
	}
	return nil, fmt.Errorf("children list for session %s: unrecognized response shape", sessionID)
}

func extractSessionChildIDs(entries []json.RawMessage) ([]string, error) {
	out := make([]string, 0, len(entries))
	seen := map[string]bool{}
	for _, raw := range entries {
		var entry struct {
			ID        string            `json:"id"`
			SessionID string            `json:"sessionID"`
			SessionId string            `json:"sessionId"`
			Children  []json.RawMessage `json:"children"`
		}
		if err := json.Unmarshal(raw, &entry); err != nil {
			continue
		}
		id := firstNonEmpty(entry.ID, entry.SessionID, entry.SessionId)
		if id == "" {
			continue
		}
		if _, ok := protocol.IsCanonicalSessionDeletePath("/session/" + id); !ok {
			continue
		}
		if !seen[id] {
			seen[id] = true
			out = append(out, id)
		}
		if len(entry.Children) > 0 {
			nested, err := extractSessionChildIDs(entry.Children)
			if err != nil {
				return nil, err
			}
			for _, child := range nested {
				if !seen[child] {
					seen[child] = true
					out = append(out, child)
				}
			}
		}
	}
	if len(out) > sessionChildrenListLimit {
		return nil, fmt.Errorf("children list exceeds limit of %d", sessionChildrenListLimit)
	}
	return out, nil
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if strings.TrimSpace(value) != "" {
			return value
		}
	}
	return ""
}

func (p *OpencodeProxy) deleteAndVerifySession(ctx context.Context, request protocol.Envelope, sessionID string, result *sessionDeleteResult) ([]string, error) {
	deleteEnvelope, err := p.handle(ctx, protocol.Envelope{
		Method:      http.MethodDelete,
		Path:        "/session/" + sessionID,
		ProjectPath: request.ProjectPath,
		ProjectID:   request.ProjectID,
		Headers:     request.Headers,
		Body:        request.Body,
	}, true)
	if err != nil {
		return nil, fmt.Errorf("delete session %s: %w", sessionID, err)
	}
	if !deleteEnvelope.OK {
		if deleteEnvelope.Status == http.StatusNotFound {
			result.deletedSessionIDs = append(result.deletedSessionIDs, sessionID)
			p.sessionDeleteGate.confirmDeleted(sessionID)
			if purgeErr := p.purgeSessionLocalState(request.ProjectPath, sessionID); purgeErr != nil {
				p.sessionDeleteGate.addPendingCleanup(sessionID, request.ProjectPath)
				return nil, fmt.Errorf("purge local state for session %s: %w", sessionID, purgeErr)
			}
			p.sessionDeleteGate.clearPendingCleanup(sessionID, request.ProjectPath)
			return nil, nil
		}
		return nil, fmt.Errorf("delete session %s: %s", sessionID, deleteEnvelope.Error)
	}
	for attempt := 1; attempt <= sessionDeleteMaxAttempts; attempt++ {
		probe, err := p.handle(ctx, protocol.Envelope{
			Method:      http.MethodGet,
			Path:        "/session/" + sessionID,
			ProjectPath: request.ProjectPath,
			ProjectID:   request.ProjectID,
			Headers:     request.Headers,
		}, true)
		if err != nil {
			return nil, fmt.Errorf("verify session %s: %w", sessionID, err)
		}
		if probe.Status == http.StatusNotFound {
			result.deletedSessionIDs = append(result.deletedSessionIDs, sessionID)
			p.sessionDeleteGate.confirmDeleted(sessionID)
			if purgeErr := p.purgeSessionLocalState(request.ProjectPath, sessionID); purgeErr != nil {
				p.sessionDeleteGate.addPendingCleanup(sessionID, request.ProjectPath)
				return nil, fmt.Errorf("purge local state for session %s: %w", sessionID, purgeErr)
			}
			p.sessionDeleteGate.clearPendingCleanup(sessionID, request.ProjectPath)
			return nil, nil
		}
		if attempt < sessionDeleteMaxAttempts {
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(time.Duration(attempt) * sessionDeleteRetryDelay):
			}
		}
	}
	return []string{sessionID}, nil
}

func (p *OpencodeProxy) purgeSessionLocalState(projectPath, sessionID string) error {
	if p == nil || sessionID == "" {
		return nil
	}
	var errs []error
	if p.Manager != nil {
		p.Manager.ForgetSession(sessionID)
	}
	p.pageCache().invalidateSessionAcrossProjects(sessionID)
	if p.MessageBlobs != nil {
		if err := p.MessageBlobs.PurgeSessionRefs(projectPath, sessionID); err != nil {
			errs = append(errs, fmt.Errorf("message blob purge: %w", err))
		}
	}
	if err := p.PurgeSessionAttachments(sessionID); err != nil && !errors.Is(err, io.EOF) {
		errs = append(errs, fmt.Errorf("attachment purge: %w", err))
	}
	p.suppressTitleSession(sessionID)
	if len(errs) > 0 {
		return errors.Join(errs...)
	}
	return nil
}
