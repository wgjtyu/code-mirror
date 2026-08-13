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
)

const (
	sessionDeleteMaxAttempts = 3
	sessionDeleteRetryDelay  = 150 * time.Millisecond
	sessionChildrenListLimit = 1000
	sessionDeleteTotalCap    = 64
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
		return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: "project path is required"}, nil
	}
	if p.Manager == nil {
		return protocol.Envelope{OK: false, Status: http.StatusBadGateway, Error: "opencode manager is not configured"}, nil
	}
	if _, err := p.Manager.validateRequestDirectory(request.ProjectPath); err != nil {
		return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: "project path is outside allowed workspace roots"}, nil
	}
	if status, ok := p.Manager.SessionRuntimeStatus(sessionID); ok {
		switch status {
		case "busy", "retry":
			return protocol.Envelope{
				OK:     false,
				Status: http.StatusConflict,
				Error:  (&sessionConflictError{sessionID: sessionID, status: status}).Error(),
			}, nil
		}
	}
	p.retryPendingCleanups(request.ProjectPath)
	allIDs, err := p.collectAllSessionIDs(ctx, request, sessionID, map[string]bool{})
	if err != nil {
		var ce *sessionConflictError
		if errors.As(err, &ce) {
			return protocol.Envelope{OK: false, Status: http.StatusConflict, Error: ce.Error()}, nil
		}
		if errors.Is(err, errSessionBusy) {
			return protocol.Envelope{OK: false, Status: http.StatusConflict, Error: err.Error()}, nil
		}
		return protocol.Envelope{OK: false, Status: http.StatusBadGateway, Error: err.Error()}, nil
	}
	if err := p.ensureMessageBlobStore(); err != nil {
		return protocol.Envelope{OK: false, Status: http.StatusBadGateway, Error: "session deletion is not available"}, nil
	}
	for _, id := range allIDs {
		if status, ok := p.Manager.SessionRuntimeStatus(id); ok {
			switch status {
			case "busy", "retry":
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
	release, err := p.sessionDeleteGate.acquireDelete(allIDs)
	if err != nil {
		return protocol.Envelope{OK: false, Status: http.StatusConflict, Error: "session deletion is already in progress"}, nil
	}
	defer release()
	result := &sessionDeleteResult{}
	survivors, err := p.collectiveSessionDelete(ctx, request, sessionID, map[string]bool{}, result)
	if err != nil {
		return protocol.Envelope{OK: false, Status: http.StatusBadGateway, Error: err.Error()}, nil
	}
	if len(survivors) > 0 {
		return protocol.Envelope{
			OK:     false,
			Status: http.StatusBadGateway,
			Error:  fmt.Sprintf("sessions still present after delete: %s", strings.Join(survivors, ", ")),
		}, nil
	}
	body, _ := json.Marshal(map[string]any{"ok": true, "deletedSessionIds": result.deletedSessionIDs})
	return protocol.Envelope{OK: true, Status: http.StatusOK, Body: body}, nil
}

func (p *OpencodeProxy) collectAllSessionIDs(ctx context.Context, request protocol.Envelope, sessionID string, visited map[string]bool) ([]string, error) {
	if visited[sessionID] {
		return nil, nil
	}
	visited[sessionID] = true
	if len(visited) > sessionDeleteTotalCap {
		return nil, fmt.Errorf("session tree exceeds maximum depth of %d", sessionDeleteTotalCap)
	}
	envelope, err := p.handle(ctx, protocol.Envelope{
		Method:      http.MethodGet,
		Path:        "/session/status",
		ProjectPath: request.ProjectPath,
		ProjectID:   request.ProjectID,
		Headers:     request.Headers,
		Query:       "cmSessionIds=" + sessionID,
	}, true)
	if err != nil {
		return nil, fmt.Errorf("status check for session %s: %w", sessionID, err)
	}
	if !envelope.OK {
		return nil, fmt.Errorf("status check for session %s: upstream returned status %d", sessionID, envelope.Status)
	}
	var statuses map[string]struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(envelope.Body, &statuses); err != nil {
		return nil, fmt.Errorf("status check for session %s: invalid response", sessionID)
	}
	if s, ok := statuses[sessionID]; ok && (s.Type == "busy" || s.Type == "retry") {
		return nil, &sessionConflictError{sessionID: sessionID, status: s.Type}
	}
	children, err := p.discoverSessionDescendants(ctx, request, sessionID)
	if err != nil {
		return nil, err
	}
	allIDs := []string{sessionID}
	for _, childID := range children {
		childIDs, err := p.collectAllSessionIDs(ctx, request, childID, visited)
		if err != nil {
			return nil, err
		}
		allIDs = append(allIDs, childIDs...)
	}
	return allIDs, nil
}

func (p *OpencodeProxy) collectiveSessionDelete(ctx context.Context, request protocol.Envelope, sessionID string, visited map[string]bool, result *sessionDeleteResult) ([]string, error) {
	children, err := p.discoverSessionDescendants(ctx, request, sessionID)
	if err != nil {
		return nil, err
	}
	for _, childID := range children {
		if visited[childID] {
			continue
		}
		visited[childID] = true
		if len(visited) > sessionDeleteTotalCap {
			return nil, fmt.Errorf("session tree exceeds maximum depth of %d", sessionDeleteTotalCap)
		}
		survivors, err := p.collectiveSessionDelete(ctx, request, childID, visited, result)
		if err != nil {
			return survivors, err
		}
		if len(survivors) > 0 {
			return survivors, nil
		}
	}
	return p.deleteAndVerifySession(ctx, request, sessionID, result)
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
