package cloud

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

type promptWatch struct {
	ID                 string
	UserID             string
	AuthSessionID      string
	DeviceID           string
	ProjectID          string
	SessionID          string
	OpencodeSessionID  string
	BackendKind        protocol.BackendKind
	RuntimeProjectPath string
	RunObserved        bool
	IdleObserved       bool
	// SessionTitle is the sanitized, bounded snapshot of the Cloud session
	// resource title taken when the watch was created (ADR-0041). It survives
	// restart with the confirmed watch and is used as the completion title
	// when no fresher durable resource title is available.
	SessionTitle string
	Confirmed    bool
	CreatedAt    time.Time
	ExpiresAt    time.Time
	ConfirmedAt  *time.Time
	CompletedAt  *time.Time
	SourceKey    string
}

type promptWatchStore struct {
	db *sql.DB
}

func newPromptWatchStore(db *sql.DB) *promptWatchStore {
	return &promptWatchStore{db: db}
}

func (s *promptWatchStore) insert(watch promptWatch) error {
	if s.db == nil {
		return errors.New("watch store unavailable")
	}
	// Defensively bound the snapshot so a hand-crafted or legacy value can
	// never exceed the durable title budget (ADR-0041).
	watch.SessionTitle = boundedTitleSnapshot(watch.SessionTitle)
	_, err := s.db.Exec(`INSERT INTO prompt_watches (id, user_id, auth_session_token, device_id, project_id, session_id, opencode_session_id, confirmed, created_at, expires_at, source_key, session_title, backend_kind, runtime_project_path, run_observed, idle_observed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		watch.ID, watch.UserID, watch.AuthSessionID, watch.DeviceID, watch.ProjectID, watch.SessionID, watch.OpencodeSessionID,
		boolToInt(watch.Confirmed), watch.CreatedAt.UTC().Format(time.RFC3339Nano), watch.ExpiresAt.UTC().Format(time.RFC3339Nano), watch.SourceKey, watch.SessionTitle,
		watchBackendKind(watch), watch.RuntimeProjectPath, boolToInt(watch.RunObserved), boolToInt(watch.IdleObserved))
	return err
}

func (s *promptWatchStore) confirm(watchID string) error {
	if s.db == nil {
		return errors.New("watch store unavailable")
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	res, err := s.db.Exec("UPDATE prompt_watches SET confirmed = 1, confirmed_at = ? WHERE id = ? AND confirmed = 0", now, watchID)
	if err != nil {
		return err
	}
	affected, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if affected == 0 {
		return errors.New("watch already confirmed or removed")
	}
	return nil
}

func (s *promptWatchStore) discardUnconfirmed() error {
	if s.db == nil {
		return nil
	}
	_, err := s.db.Exec("DELETE FROM prompt_watches WHERE confirmed = 0")
	return err
}

func (s *promptWatchStore) deleteUnconfirmed(watchID string) error {
	if s.db == nil {
		return nil
	}
	_, err := s.db.Exec("DELETE FROM prompt_watches WHERE id = ? AND confirmed = 0", watchID)
	return err
}

func (s *promptWatchStore) deleteUnconfirmedForUser(userID string) error {
	if s.db == nil {
		return nil
	}
	_, err := s.db.Exec("DELETE FROM prompt_watches WHERE user_id = ? AND confirmed = 0", userID)
	return err
}

const promptWatchSelectColumns = `id, user_id, auth_session_token, device_id, project_id, session_id, opencode_session_id, confirmed, created_at, expires_at, confirmed_at, completed_at, source_key, session_title, backend_kind, runtime_project_path, run_observed, idle_observed`

func watchBackendKind(watch promptWatch) protocol.BackendKind {
	if watch.BackendKind == protocol.BackendKindPi {
		return protocol.BackendKindPi
	}
	return protocol.BackendKindOpencode
}

func (s *promptWatchStore) confirmed(deviceID string) ([]promptWatch, error) {
	if s.db == nil {
		return nil, nil
	}
	rows, err := s.db.Query(`SELECT `+promptWatchSelectColumns+` FROM prompt_watches WHERE confirmed = 1 AND completed_at IS NULL AND expires_at > ? AND device_id = ? ORDER BY created_at`, time.Now().UTC().Format(time.RFC3339Nano), deviceID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var watches []promptWatch
	for rows.Next() {
		watch, err := scanPromptWatch(rows)
		if err != nil {
			return nil, err
		}
		watches = append(watches, watch)
	}
	return watches, rows.Err()
}

func (s *promptWatchStore) allConfirmed() ([]promptWatch, error) {
	if s.db == nil {
		return nil, nil
	}
	rows, err := s.db.Query(`SELECT `+promptWatchSelectColumns+` FROM prompt_watches WHERE confirmed = 1 AND completed_at IS NULL AND expires_at > ? ORDER BY created_at`, time.Now().UTC().Format(time.RFC3339Nano))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var watches []promptWatch
	for rows.Next() {
		watch, err := scanPromptWatch(rows)
		if err != nil {
			return nil, err
		}
		watches = append(watches, watch)
	}
	return watches, rows.Err()
}

func (s *promptWatchStore) allActive() ([]promptWatch, error) {
	if s.db == nil {
		return nil, nil
	}
	rows, err := s.db.Query(`SELECT `+promptWatchSelectColumns+` FROM prompt_watches WHERE completed_at IS NULL AND expires_at > ? ORDER BY created_at`, time.Now().UTC().Format(time.RFC3339Nano))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var watches []promptWatch
	for rows.Next() {
		watch, err := scanPromptWatch(rows)
		if err != nil {
			return nil, err
		}
		watches = append(watches, watch)
	}
	return watches, rows.Err()
}

func (s *promptWatchStore) hasActive(deviceID string) (bool, error) {
	if s.db == nil {
		return false, nil
	}
	var count int
	err := s.db.QueryRow("SELECT COUNT(*) FROM prompt_watches WHERE device_id = ? AND completed_at IS NULL AND expires_at > ?", deviceID, time.Now().UTC().Format(time.RFC3339Nano)).Scan(&count)
	return count > 0, err
}

func (s *promptWatchStore) hasActiveBackend(deviceID string, backend protocol.BackendKind) (bool, error) {
	if s.db == nil {
		return false, nil
	}
	var count int
	err := s.db.QueryRow("SELECT COUNT(*) FROM prompt_watches WHERE device_id = ? AND backend_kind = ? AND completed_at IS NULL AND expires_at > ?", deviceID, backend, time.Now().UTC().Format(time.RFC3339Nano)).Scan(&count)
	return count > 0, err
}

func (s *promptWatchStore) observePiStatus(watchID string, status string) error {
	if s.db == nil {
		return nil
	}
	switch status {
	case "busy":
		_, err := s.db.Exec("UPDATE prompt_watches SET run_observed = 1 WHERE id = ? AND backend_kind = 'pi' AND completed_at IS NULL", watchID)
		return err
	case "idle":
		_, err := s.db.Exec("UPDATE prompt_watches SET idle_observed = 1 WHERE id = ? AND backend_kind = 'pi' AND (run_observed = 1 OR confirmed = 1) AND completed_at IS NULL", watchID)
		return err
	default:
		return nil
	}
}

func (s *promptWatchStore) complete(watchIDs []string) error {
	if s.db == nil || len(watchIDs) == 0 {
		return nil
	}
	placeholders := strings.Repeat("?,", len(watchIDs))
	placeholders = placeholders[:len(placeholders)-1]
	args := make([]any, 0, len(watchIDs)+1)
	now := time.Now().UTC().Format(time.RFC3339Nano)
	args = append(args, now)
	for _, id := range watchIDs {
		args = append(args, id)
	}
	_, err := s.db.Exec("UPDATE prompt_watches SET completed_at = ? WHERE completed_at IS NULL AND id IN ("+placeholders+")", args...)
	return err
}

func (s *promptWatchStore) findByID(watchID string) (promptWatch, bool, error) {
	if s.db == nil {
		return promptWatch{}, false, errors.New("watch store unavailable")
	}
	row := s.db.QueryRow(`SELECT `+promptWatchSelectColumns+` FROM prompt_watches WHERE id = ?`, watchID)
	watch, err := scanPromptWatch(row)
	if errors.Is(err, sql.ErrNoRows) {
		return promptWatch{}, false, nil
	}
	if err != nil {
		return promptWatch{}, false, err
	}
	return watch, true, nil
}

func scanPromptWatch(scanner interface{ Scan(dest ...any) error }) (promptWatch, error) {
	var watch promptWatch
	var confirmed, runObserved, idleObserved int
	var backendKind string
	var createdAt, expiresAt, confirmedAt, completedAt sql.NullString
	if err := scanner.Scan(&watch.ID, &watch.UserID, &watch.AuthSessionID, &watch.DeviceID, &watch.ProjectID, &watch.SessionID, &watch.OpencodeSessionID, &confirmed, &createdAt, &expiresAt, &confirmedAt, &completedAt, &watch.SourceKey, &watch.SessionTitle, &backendKind, &watch.RuntimeProjectPath, &runObserved, &idleObserved); err != nil {
		return promptWatch{}, err
	}
	// Normalize the scanned snapshot so downstream code never sees an
	// oversized or unsanitized value from a legacy or hand-crafted row.
	watch.SessionTitle = boundedTitleSnapshot(watch.SessionTitle)
	watch.BackendKind = protocol.BackendKind(backendKind)
	watch.Confirmed = confirmed != 0
	watch.RunObserved = runObserved != 0
	watch.IdleObserved = idleObserved != 0
	if createdAt.Valid && createdAt.String != "" {
		watch.CreatedAt, _ = time.Parse(time.RFC3339Nano, createdAt.String)
	}
	if expiresAt.Valid && expiresAt.String != "" {
		watch.ExpiresAt, _ = time.Parse(time.RFC3339Nano, expiresAt.String)
	}
	if confirmedAt.Valid && confirmedAt.String != "" {
		parsed, err := time.Parse(time.RFC3339Nano, confirmedAt.String)
		if err == nil {
			watch.ConfirmedAt = &parsed
		}
	}
	if completedAt.Valid && completedAt.String != "" {
		parsed, err := time.Parse(time.RFC3339Nano, completedAt.String)
		if err == nil {
			watch.CompletedAt = &parsed
		}
	}
	return watch, nil
}

func (s *promptWatchStore) removeForDevice(deviceID string) error {
	if s.db == nil {
		return nil
	}
	_, err := s.db.Exec("DELETE FROM prompt_watches WHERE device_id = ?", deviceID)
	return err
}

// cursor returns the last observed Agent event cursor for a device. It lets a
// fresh observer know whether the resumed event stream is contiguous with the
// pre-restart stream or started over.
func (s *promptWatchStore) cursor(deviceID string) (string, uint64, bool, error) {
	if s == nil || s.db == nil {
		return "", 0, false, nil
	}
	var epoch string
	var sequence int64
	err := s.db.QueryRow("SELECT epoch, sequence FROM prompt_watch_epochs WHERE device_id = ?", deviceID).Scan(&epoch, &sequence)
	if errors.Is(err, sql.ErrNoRows) {
		return "", 0, false, nil
	}
	if err != nil {
		return "", 0, false, err
	}
	return epoch, uint64(sequence), true, nil
}

func (s *promptWatchStore) updateCursor(deviceID string, epoch string, sequence uint64) error {
	if s == nil || s.db == nil {
		return nil
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	_, err := s.db.Exec(`INSERT INTO prompt_watch_epochs (device_id, epoch, sequence, updated_at) VALUES (?, ?, ?, ?)
ON CONFLICT(device_id) DO UPDATE SET epoch = excluded.epoch, sequence = excluded.sequence, updated_at = excluded.updated_at`,
		deviceID, epoch, sequence, now)
	return err
}

func isSessionIdleEvent(event protocol.Envelope) (string, bool) {
	debug := opencodeEventDebug(event)
	if debug.EventType != "session.idle" && debug.EventType != "session.status" {
		return "", false
	}
	sessionID := debug.SessionID
	if sessionID == "" {
		return "", false
	}
	if debug.EventType == "session.idle" {
		return sessionID, true
	}
	if hasIdleStatus(event) {
		return sessionID, true
	}
	return "", false
}

func hasIdleStatus(event protocol.Envelope) bool {
	var body any
	if len(event.Body) == 0 || json.Unmarshal(event.Body, &body) != nil {
		return false
	}
	status := firstStringFromNested(
		body,
		[]string{"status"},
		[]string{"status", "type"},
		[]string{"properties", "status"},
		[]string{"properties", "status", "type"},
	)
	return strings.EqualFold(strings.TrimSpace(status), "idle")
}

type promptWatchCoordinator struct {
	server       *Server
	mu           sync.Mutex
	stop         chan struct{}
	stopped      chan struct{}
	reconcileNow chan string
	observers    map[string]*promptWatchObserver
	piObservers  map[string]*promptWatchObserver
	// piBaselinePending identifies watches created while this Cloud process is
	// running whose first matching Pi status replacement may still be the
	// subscription's pre-prompt baseline. A first idle replacement is consumed
	// without completing the watch; a first busy replacement arms the normal
	// busy-to-idle completion path. Recovered watches are intentionally absent
	// so restart reconciliation can still trust an authoritative idle snapshot.
	piBaselinePending map[string]time.Time
	// recovering tracks devices whose Agent event stream lost continuity (a
	// detected sequence gap, an epoch rotation, or a failed observer
	// establishment). They are reconciled against authoritative session status
	// with bounded backoff until the reconciliation actually succeeds; live
	// events are not trusted across an unresolved gap.
	recovering map[string]time.Time
	// recoveryActivity tracks, per recovering device, a monotonic generation of
	// activity (observed events and detected discontinuities) on its stream
	// since the device entered recovery. A reconciliation captures this
	// generation before its authoritative status read and may clear recovery
	// only if the read succeeded and no activity arrived across that boundary.
	// Activity that arrives during a status read is therefore never lost:
	// either a later reconciliation's read reflects it, or it is processed live
	// once recovery clears after that read. The generation is only ever
	// incremented, never reset, so a repeated discontinuity cannot collide with
	// a generation a reconciliation already captured.
	recoveryActivity map[string]uint64
	// recoveryBackoff is the minimum interval between reconciliation attempts
	// for a recovering device. It is a field so tests can shorten it.
	recoveryBackoff time.Duration
	// cursors holds the per-device last observed Agent event cursor so a
	// sequence gap or epoch rotation can be detected from the stream itself.
	cursors map[string]*deviceEventCursor
	started bool
}

type deviceEventCursor struct {
	epoch    string
	sequence uint64
	// seen is reset on observer attach; the first event of a fresh epoch after
	// an attach is a baseline, not a gap.
	seen           bool
	persistEpoch   string
	persistSeq     uint64
	persistCounter int
}

type promptWatchObserver struct {
	tunnel  *agentTunnel
	release func()
}

func newPromptWatchCoordinator(server *Server) *promptWatchCoordinator {
	return &promptWatchCoordinator{
		server:            server,
		stop:              make(chan struct{}),
		stopped:           make(chan struct{}),
		reconcileNow:      make(chan string, 64),
		observers:         make(map[string]*promptWatchObserver),
		piObservers:       make(map[string]*promptWatchObserver),
		piBaselinePending: make(map[string]time.Time),
		recovering:        make(map[string]time.Time),
		recoveryActivity:  make(map[string]uint64),
		recoveryBackoff:   recoveryBackoff,
		cursors:           make(map[string]*deviceEventCursor),
	}
}

func (c *promptWatchCoordinator) armPiWatchBaseline(watchID string) {
	if c == nil || watchID == "" {
		return
	}
	c.mu.Lock()
	c.piBaselinePending[watchID] = time.Now()
	c.mu.Unlock()
}

func (c *promptWatchCoordinator) clearPiWatchBaseline(watchID string) {
	if c == nil || watchID == "" {
		return
	}
	c.mu.Lock()
	delete(c.piBaselinePending, watchID)
	c.mu.Unlock()
}

// consumePiWatchBaseline reports whether an idle replacement is the first
// matching status observed for a newly created watch and must therefore be
// treated as the pre-prompt baseline instead of completion.
func (c *promptWatchCoordinator) consumePiWatchBaseline(watchID, status string) bool {
	if c == nil || watchID == "" || (status != "busy" && status != "idle") {
		return false
	}
	c.mu.Lock()
	_, pending := c.piBaselinePending[watchID]
	if pending {
		delete(c.piBaselinePending, watchID)
	}
	c.mu.Unlock()
	return pending && status == "idle"
}

func (c *promptWatchCoordinator) start() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.started {
		return
	}
	c.started = true
	go c.run()
}

func (c *promptWatchCoordinator) stopCoordinator() {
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

func (c *promptWatchCoordinator) scheduleReconciliation(deviceID string) {
	select {
	case c.reconcileNow <- deviceID:
	default:
	}
}

func (c *promptWatchCoordinator) run() {
	defer func() {
		c.mu.Lock()
		observers := c.observers
		piObservers := c.piObservers
		c.observers = make(map[string]*promptWatchObserver)
		c.piObservers = make(map[string]*promptWatchObserver)
		c.mu.Unlock()
		for _, observer := range observers {
			observer.release()
		}
		for _, observer := range piObservers {
			observer.release()
		}
		close(c.stopped)
	}()
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-c.stop:
			return
		case deviceID := <-c.reconcileNow:
			if deviceID != "" {
				c.ensureCurrentDevice(deviceID)
				reconciled, generation := c.reconcileDevice(deviceID, "scheduled")
				c.resolveRecovery(deviceID, reconciled, generation)
				c.releaseIfUnused(deviceID)
			}
		case <-ticker.C:
			c.maintainObservers()
			c.reconcileRecovering()
		}
	}
}

// markDiscontinuity records that a device's event stream lost continuity and
// schedules an immediate reconciliation. The ticker retries at a bounded rate
// until a live observer resumes. The recovery activity generation is bumped,
// never reset: a reconciliation that captured an earlier generation while its
// status read was in flight must not clear recovery, because the new gap may
// hide events the snapshot did not reflect. Resetting the counter would let a
// second discontinuity collide with the captured generation and clear recovery
// across an unresolved gap.
func (c *promptWatchCoordinator) markDiscontinuity(deviceID string) {
	if c == nil || deviceID == "" {
		return
	}
	c.mu.Lock()
	if c.recovering == nil {
		c.recovering = make(map[string]time.Time)
	}
	if c.recoveryActivity == nil {
		c.recoveryActivity = make(map[string]uint64)
	}
	c.recovering[deviceID] = time.Time{}
	c.recoveryActivity[deviceID]++
	c.mu.Unlock()
	c.scheduleReconciliation(deviceID)
}

// resolveRecovery clears a device's recovery flag once the authoritative
// reconciliation succeeded with no event observed across the generation
// boundary (the gap is covered, whether or not a live observer is attached
// again) or once the device has no watches left to reconcile. A failed
// reconciliation keeps the device in recovery so the ticker retries it with
// bounded backoff; merely attaching an observer no longer resolves it. The
// generation captured before the status read is compared under the lock so an
// event that arrived across the read boundary cannot be lost: recovery stays
// set and the event is accounted for by another reconciliation.
func (c *promptWatchCoordinator) resolveRecovery(deviceID string, reconciled bool, generation uint64) {
	if c == nil || c.server == nil || deviceID == "" {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, ok := c.recovering[deviceID]; !ok {
		return
	}
	if reconciled && c.recoveryActivity[deviceID] == generation {
		delete(c.recovering, deviceID)
		return
	}
	if active, err := c.server.promptWatchStore.hasActive(deviceID); err == nil && !active {
		delete(c.recovering, deviceID)
	}
}

// reconcileRecovering retries reconciliation for devices in recovery, bounded
// to at most one attempt per device per backoff interval. It never polls
// healthy devices: status reads only happen for devices that detected a
// continuity loss or could not establish an observer.
func (c *promptWatchCoordinator) reconcileRecovering() {
	if c == nil || c.server == nil || c.server.promptWatchStore == nil {
		return
	}
	c.mu.Lock()
	var pending []string
	now := time.Now()
	for deviceID, lastAttempt := range c.recovering {
		if now.Sub(lastAttempt) < c.recoveryBackoff {
			continue
		}
		c.recovering[deviceID] = now
		pending = append(pending, deviceID)
	}
	c.mu.Unlock()
	for _, deviceID := range pending {
		c.ensureCurrentDevice(deviceID)
		reconciled, generation := c.reconcileDevice(deviceID, "recovery")
		c.resolveRecovery(deviceID, reconciled, generation)
	}
}

const recoveryBackoff = 15 * time.Second

// observeEvent tracks the per-device Agent event cursor. The Agent exposes an
// epoch plus a per-fanout monotonic sequence on every event (see
// opencodeEventCursor); an epoch rotation or a sequence jump means events were
// lost, so the device is reconciled against authoritative session status
// before subsequent live events are relied on. Events without a cursor cannot
// be checked and are handled by the observer-attach reconciliation instead.
func (c *promptWatchCoordinator) observeEvent(deviceID string, event protocol.Envelope) {
	cursor := opencodeEventCursor(event)
	if cursor == nil {
		return
	}
	c.mu.Lock()
	cur := c.cursors[deviceID]
	if cur == nil {
		cur = &deviceEventCursor{}
		c.cursors[deviceID] = cur
	}
	discontinuity := false
	if !cur.seen {
		discontinuity = cur.epoch != "" && cur.epoch != cursor.Epoch
		cur.epoch = cursor.Epoch
		cur.sequence = cursor.Sequence
		cur.seen = true
	} else if cursor.Epoch != cur.epoch {
		cur.epoch = cursor.Epoch
		cur.sequence = cursor.Sequence
		discontinuity = true
	} else if cursor.Sequence > cur.sequence+1 {
		cur.sequence = cursor.Sequence
		discontinuity = true
	} else if cursor.Sequence > cur.sequence {
		cur.sequence = cursor.Sequence
	}
	_, isIdle := isSessionIdleEvent(event)
	cur.persistCounter++
	persist := discontinuity || isIdle || cur.persistCounter >= cursorPersistEvery ||
		cur.persistEpoch == "" || cur.epoch != cur.persistEpoch
	if persist {
		cur.persistEpoch = cur.epoch
		cur.persistSeq = cur.sequence
		cur.persistCounter = 0
	}
	epoch, sequence := cur.epoch, cur.sequence
	c.mu.Unlock()
	if persist && c.server != nil && c.server.promptWatchStore != nil {
		_ = c.server.promptWatchStore.updateCursor(deviceID, epoch, sequence)
	}
	if discontinuity {
		c.markDiscontinuity(deviceID)
	}
}

// cursorPersistEvery bounds durable cursor writes on busy event streams while
// still persisting the baseline, idle events, and discontinuities.
const cursorPersistEvery = 64

// resetObserverCursor loads the durable cursor before a new observer starts
// consuming so a fresh epoch is recognized as a discontinuity rather than a
// silent baseline. seen is cleared so the first event of the new epoch is not
// treated as a gap.
func (c *promptWatchCoordinator) resetObserverCursor(deviceID string) {
	if c == nil || c.server == nil || c.server.promptWatchStore == nil {
		return
	}
	epoch, sequence, found, _ := c.server.promptWatchStore.cursor(deviceID)
	c.mu.Lock()
	defer c.mu.Unlock()
	cur := c.cursors[deviceID]
	if cur == nil {
		cur = &deviceEventCursor{}
		c.cursors[deviceID] = cur
	}
	if found {
		cur.epoch = epoch
		cur.sequence = sequence
		cur.persistEpoch = epoch
		cur.persistSeq = sequence
	} else {
		cur.epoch = ""
		cur.sequence = 0
		cur.persistEpoch = ""
		cur.persistSeq = 0
	}
	cur.seen = false
	cur.persistCounter = 0
}

func (c *promptWatchCoordinator) ensureDevice(ctx context.Context, deviceID string, tunnel *agentTunnel) error {
	if c == nil || c.server == nil || tunnel == nil {
		return errors.New("idle watch observer unavailable")
	}
	c.mu.Lock()
	existing := c.observers[deviceID]
	if existing != nil && existing.tunnel == tunnel {
		c.mu.Unlock()
		return nil
	}
	c.mu.Unlock()

	events, release, err := c.server.eventBridges.subscribe(ctx, deviceID, tunnel, c.server.events)
	if err != nil {
		return err
	}
	observer := &promptWatchObserver{tunnel: tunnel, release: release}
	c.mu.Lock()
	stale := c.observers[deviceID]
	c.observers[deviceID] = observer
	c.mu.Unlock()
	if stale != nil {
		stale.release()
	}
	go c.consumeObserver(deviceID, observer, events)
	return nil
}

func (c *promptWatchCoordinator) ensurePiDevice(ctx context.Context, deviceID string, tunnel *agentTunnel) error {
	if c == nil || c.server == nil || tunnel == nil {
		return errors.New("Pi idle watch observer unavailable")
	}
	c.mu.Lock()
	existing := c.piObservers[deviceID]
	if existing != nil && existing.tunnel == tunnel {
		c.mu.Unlock()
		return nil
	}
	c.mu.Unlock()

	events, release, err := c.server.piEventBridges.subscribe(ctx, deviceID, tunnel, c.server.events)
	if err != nil {
		return err
	}
	observer := &promptWatchObserver{tunnel: tunnel, release: release}
	c.mu.Lock()
	stale := c.piObservers[deviceID]
	c.piObservers[deviceID] = observer
	c.mu.Unlock()
	if stale != nil {
		stale.release()
	}
	go c.consumePiObserver(deviceID, observer, events)
	return nil
}

func (c *promptWatchCoordinator) consumePiObserver(deviceID string, observer *promptWatchObserver, events <-chan protocol.Envelope) {
	for event := range events {
		c.server.observePiStatusIndex(deviceID, event)
	}
	c.mu.Lock()
	if c.piObservers[deviceID] == observer {
		delete(c.piObservers, deviceID)
	}
	c.mu.Unlock()
	active, err := c.server.promptWatchStore.hasActiveBackend(deviceID, protocol.BackendKindPi)
	if err == nil && active {
		c.scheduleReconciliation(deviceID)
	}
}

func (c *promptWatchCoordinator) consumeObserver(deviceID string, observer *promptWatchObserver, events <-chan protocol.Envelope) {
	c.resetObserverCursor(deviceID)
	// The attach reconciliation is authoritative; if it fails transiently (or an
	// event arrived across its status-read boundary) the device enters recovery
	// and is retried with bounded backoff, and live events are not trusted
	// until it succeeds.
	if reconciled, _ := c.reconcileDevice(deviceID, "observer-attached"); !reconciled {
		c.markDiscontinuity(deviceID)
	}
	for event := range events {
		c.server.observeIdleEvent(deviceID, event)
	}
	c.mu.Lock()
	if c.observers[deviceID] == observer {
		delete(c.observers, deviceID)
	}
	c.mu.Unlock()
	// The observer's stream closed: either the last subscriber released the
	// bridge (e.g. the final watch completed) or the bridge was torn down
	// (tunnel replaced, restart). Only re-establish when watches remain;
	// otherwise releasing would immediately close the new bridge and loop.
	active, err := c.server.promptWatchStore.hasActive(deviceID)
	if err == nil && active {
		c.scheduleReconciliation(deviceID)
	}
}

func (c *promptWatchCoordinator) ensureCurrentDevice(deviceID string) {
	if c == nil || c.server == nil || c.server.tunnels == nil {
		return
	}
	tunnel := c.server.tunnels.get(deviceID)
	if tunnel == nil {
		return
	}
	// Cloud-owned Agent event subscribers exist only while their backend has a
	// live watch. Hybrid devices may need both streams at once.
	openCodeActive, openCodeErr := c.server.promptWatchStore.hasActiveBackend(deviceID, protocol.BackendKindOpencode)
	piActive, piErr := c.server.promptWatchStore.hasActiveBackend(deviceID, protocol.BackendKindPi)
	if openCodeErr != nil || piErr != nil || (!openCodeActive && !piActive) {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if openCodeActive {
		if err := c.ensureDevice(ctx, deviceID, tunnel); err != nil {
			zap.L().Warn("could not establish idle watch observer", zap.String("deviceID", deviceID), zap.Error(err))
		}
	}
	if piActive {
		if err := c.ensurePiDevice(ctx, deviceID, tunnel); err != nil {
			zap.L().Warn("could not establish Pi idle watch observer", zap.String("deviceID", deviceID), zap.Error(err))
		}
	}
}

func (c *promptWatchCoordinator) maintainObservers() {
	if c == nil || c.server == nil || c.server.promptWatchStore == nil {
		return
	}
	watches, err := c.server.promptWatchStore.allActive()
	if err != nil {
		return
	}
	openCodeActive := make(map[string]struct{}, len(watches))
	piActive := make(map[string]struct{}, len(watches))
	devices := make(map[string]struct{}, len(watches))
	for _, watch := range watches {
		devices[watch.DeviceID] = struct{}{}
		if watchBackendKind(watch) == protocol.BackendKindPi {
			piActive[watch.DeviceID] = struct{}{}
		} else {
			openCodeActive[watch.DeviceID] = struct{}{}
		}
	}
	for deviceID := range devices {
		c.ensureCurrentDevice(deviceID)
	}
	c.mu.Lock()
	baselineCutoff := time.Now().Add(-promptWatchTTL)
	for watchID, armedAt := range c.piBaselinePending {
		if armedAt.Before(baselineCutoff) {
			delete(c.piBaselinePending, watchID)
		}
	}
	var stale []*promptWatchObserver
	for deviceID, observer := range c.observers {
		if _, ok := openCodeActive[deviceID]; !ok {
			delete(c.observers, deviceID)
			stale = append(stale, observer)
		}
	}
	for deviceID, observer := range c.piObservers {
		if _, ok := piActive[deviceID]; !ok {
			delete(c.piObservers, deviceID)
			stale = append(stale, observer)
		}
	}
	c.mu.Unlock()
	for _, observer := range stale {
		observer.release()
	}
}

func (c *promptWatchCoordinator) releaseIfUnused(deviceID string) {
	if c == nil || c.server == nil || c.server.promptWatchStore == nil {
		return
	}
	openCodeActive, openCodeErr := c.server.promptWatchStore.hasActiveBackend(deviceID, protocol.BackendKindOpencode)
	piActive, piErr := c.server.promptWatchStore.hasActiveBackend(deviceID, protocol.BackendKindPi)
	if openCodeErr != nil || piErr != nil {
		return
	}
	c.mu.Lock()
	var stale []*promptWatchObserver
	if !openCodeActive {
		if observer := c.observers[deviceID]; observer != nil {
			stale = append(stale, observer)
		}
		delete(c.observers, deviceID)
	}
	if !piActive {
		if observer := c.piObservers[deviceID]; observer != nil {
			stale = append(stale, observer)
		}
		delete(c.piObservers, deviceID)
	}
	c.mu.Unlock()
	for _, observer := range stale {
		observer.release()
	}
}

func (c *promptWatchCoordinator) reconcileAll(reason string) {
	if c.server == nil || c.server.promptWatchStore == nil {
		return
	}
	watches, err := c.server.promptWatchStore.allConfirmed()
	if err != nil {
		zap.L().Warn("could not list confirmed prompt watches", zap.String("reason", reason), zap.Error(err))
		return
	}
	for _, watch := range watches {
		c.reconcileWatch(watch, reason)
	}
}

// reconcileDevice reconciles every confirmed watch for the device against
// authoritative Agent session status. It reports whether the reconciliation
// actually succeeded and the recovery activity generation captured before the
// status reads. A transient status-read failure, a failed completion, or an
// event observed across the generation boundary returns false so the caller
// can keep the device in recovery and retry with bounded backoff; live events
// are not trusted across an unresolved gap.
func (c *promptWatchCoordinator) reconcileDevice(deviceID string, reason string) (bool, uint64) {
	if c.server == nil || c.server.promptWatchStore == nil {
		return false, c.captureRecoveryGeneration(deviceID)
	}
	watches, err := c.server.promptWatchStore.confirmed(deviceID)
	if err != nil {
		zap.L().Warn("could not list prompt watches for device", zap.String("deviceID", deviceID), zap.String("reason", reason), zap.Error(err))
		return false, c.captureRecoveryGeneration(deviceID)
	}
	// Capture the recovery activity generation before the authoritative status
	// reads. If an event arrives on the device's stream while the reads are in
	// flight, the counter advances and the reconciliation must not resolve
	// recovery: the event may not be reflected in the status snapshot, and it
	// must be accounted for by another reconciliation (or processed live once
	// recovery clears after that one).
	generation := c.captureRecoveryGeneration(deviceID)
	ok := true
	for _, watch := range watches {
		if !c.reconcileWatch(watch, reason) {
			ok = false
		}
	}
	if ok && c.recoveryActivityAdvanced(deviceID, generation) {
		// An event arrived across the status-read boundary: the snapshot may not
		// reflect it, so recovery stays set. The event itself already enqueued a
		// reconciliation (markRecoveryActivity), and the ticker is the backstop,
		// so no extra scheduling is needed here.
		ok = false
	}
	return ok, generation
}

// captureRecoveryGeneration returns the device's recovery activity generation,
// the number of events observed on its stream while it was recovering. A
// reconciliation uses it as the boundary for its authoritative status read.
func (c *promptWatchCoordinator) captureRecoveryGeneration(deviceID string) uint64 {
	if c == nil {
		return 0
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.recoveryActivity[deviceID]
}

// recoveryActivityAdvanced reports whether the device's recovery activity
// generation advanced past the captured boundary, meaning an event arrived on
// its stream while the reconciliation was in flight.
func (c *promptWatchCoordinator) recoveryActivityAdvanced(deviceID string, generation uint64) bool {
	if c == nil {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	_, recovering := c.recovering[deviceID]
	return recovering && c.recoveryActivity[deviceID] != generation
}

// markRecoveryActivity increments the recovery activity generation for a device
// that is currently recovering and reports whether the event must be
// suppressed. The increment and the recovery check happen atomically so an
// event observed while recovering can never pass the boundary without being
// counted: a reconciliation can only clear recovery once a status read that
// reflects the event has succeeded.
func (c *promptWatchCoordinator) markRecoveryActivity(deviceID string) bool {
	if c == nil {
		return false
	}
	c.mu.Lock()
	_, ok := c.recovering[deviceID]
	if !ok {
		c.mu.Unlock()
		return false
	}
	c.recoveryActivity[deviceID]++
	c.mu.Unlock()
	// The event that kept the device in recovery must not be left to the slow
	// ticker alone: enqueue a reconciliation so its effect is accounted for
	// promptly (bounded by the buffered channel and the run loop).
	c.scheduleReconciliation(deviceID)
	return true
}

func (c *promptWatchCoordinator) reconcileWatch(watch promptWatch, reason string) bool {
	if c.server == nil {
		return false
	}
	if watchBackendKind(watch) == protocol.BackendKindPi {
		if watch.IdleObserved {
			return c.completeConfirmedWatch(watch, reason)
		}
		return true
	}
	status, ok := c.server.sessionStatusForWatch(watch)
	if !ok {
		return false
	}
	if status == "idle" || status == "completed" {
		return c.completeConfirmedWatch(watch, reason)
	}
	return true
}

func (c *promptWatchCoordinator) completeConfirmedWatch(watch promptWatch, reason string) bool {
	if c.server == nil {
		return false
	}
	_, err := c.server.completeWatchAndNotify(watch, reason)
	if err != nil {
		zap.L().Warn("could not complete prompt watch",
			zap.String("watchID", watch.ID),
			zap.String("deviceID", watch.DeviceID),
			zap.String("userID", watch.UserID),
			zap.String("reason", reason),
			zap.Error(err))
		return false
	}
	return true
}

func (s *Server) sessionStatusForWatch(watch promptWatch) (string, bool) {
	if s == nil || s.tunnels == nil {
		return "", false
	}
	tunnel := s.tunnels.get(watch.DeviceID)
	if tunnel == nil {
		return "", false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	response, err := tunnel.request(ctx, protocol.Envelope{
		Method:      http.MethodGet,
		Path:        "/session/status",
		ProjectPath: watch.ProjectID,
		Query:       "cmSessionIds=" + watch.OpencodeSessionID,
		Target:      protocol.RouteTargetOpencode,
	})
	if err != nil {
		return "", false
	}
	if !response.OK {
		return "", false
	}
	var payload map[string]any
	if len(response.Body) > 0 && json.Unmarshal(response.Body, &payload) == nil {
		if entry, found := payload[watch.OpencodeSessionID]; found {
			if status, ok := entry.(string); ok {
				return strings.ToLower(status), true
			}
			if status := strings.ToLower(strings.TrimSpace(stringFromNested(entry, "type", "status"))); status != "" {
				return status, true
			}
		}
	}
	// The status read succeeded but reported no status for the watched session
	// (for example an empty status map). That is a definitive "not idle right
	// now", not a transient failure: the gap is covered by the successful read
	// even though the watch stays pending.
	return "", true
}

func (s *Server) completeWatchAndNotify(watch promptWatch, reason string) (bool, error) {
	if s == nil || s.pushDB == nil || s.notifications == nil {
		return false, errors.New("push store unavailable")
	}
	s.deviceLifecycleMu.Lock()
	defer s.deviceLifecycleMu.Unlock()
	// The outbox rows enqueued below are bound to the watch's session's
	// subscriptions; lock those subscriptions so the completion and enqueue
	// cannot race an in-flight send or a reassociation on any of them. A
	// lock-discovery failure fails closed: the completion is refused rather
	// than running unlocked.
	ids, err := s.subscriptionIDsForSession(watch.AuthSessionID)
	if err != nil {
		return false, err
	}
	unlock := s.deliveryLocks.lockMany(ids)
	defer unlock()
	user, err := s.lookupWatchUser(watch)
	if err != nil {
		return false, err
	}
	if user.Disabled {
		return s.removeWatchAfterDenied(watch)
	}
	// The completion access decision and the latest session label come from a
	// single durable session-resource fetch (ADR-0041), so a metadata upsert
	// cannot swap resource scope between the authorization check and the title
	// selection. This replaces the previous canAccessOpencodeResource
	// revalidation plus a separate title re-fetch.
	allowed, latestTitle := s.completionAccessAndTitle(user, watch)
	if !allowed {
		return s.removeWatchAfterDenied(watch)
	}
	s.notifications.mu.Lock()
	defer s.notifications.mu.Unlock()
	tx, err := s.pushDB.Begin()
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	// Revalidate the initiating session inside the same transaction as the
	// completion, so a session invalidated (logout, expiry, revocation,
	// password change) after the watch was created can never let a later
	// completion notify a different identity. An invalid session removes the
	// watch without notifying.
	if !s.authSessionValidTx(tx, watch.UserID, watch.AuthSessionID) {
		return s.removeWatchAfterDeniedTx(tx, watch)
	}
	result, err := tx.Exec("DELETE FROM prompt_watches WHERE user_id = ? AND device_id = ? AND backend_kind = ? AND runtime_project_path = ? AND opencode_session_id = ? AND confirmed = 1 AND completed_at IS NULL", watch.UserID, watch.DeviceID, watchBackendKind(watch), watch.RuntimeProjectPath, watch.OpencodeSessionID)
	if err != nil {
		return false, err
	}
	affected, err := result.RowsAffected()
	if err != nil || affected == 0 {
		return false, err
	}
	request := createNotificationRequest{
		SourceKey: "task:" + watch.ID,
		Kind:      "success",
		Title:     idleWatchNotificationTitle(watch, latestTitle),
		Message:   "",
		Color:     "green",
		Target: &notificationTarget{
			DeviceID:    truncateRunes(watch.DeviceID, 256),
			ProjectPath: truncateRunes(watch.ProjectID, 1024),
			SessionID:   truncateRunes(watch.SessionID, 256),
		},
	}
	notification, created, _, err := s.notifications.createTx(tx, watch.UserID, request, createNotificationOptions{})
	if err != nil {
		return false, err
	}
	var outboxEntries []string
	// The Cloud history notification is always created, but push outbox rows are
	// only enqueued while Web Push delivery is enabled. A disabled deployment
	// (no VAPID keys) would otherwise accumulate pending rows that can never be
	// dispatched; retention reclaims any stale rows enqueued before the policy
	// changed.
	if created && s.config.WebPushEnabled() {
		outboxEntries, err = s.enqueueOutboxTx(tx, watch, notification)
		if err != nil {
			return false, err
		}
	}
	if err := tx.Commit(); err != nil {
		return false, err
	}
	if created {
		s.notificationEvents.publish(watch.UserID)
	}
	s.wakeDispatcher()
	s.wakeServerChanDispatcher()
	zap.L().Info("idle watch completed",
		zap.String("watchID", watch.ID),
		zap.String("deviceID", watch.DeviceID),
		zap.String("userID", watch.UserID),
		zap.String("reason", reason),
		zap.Bool("notificationCreated", created),
		zap.Int("outboxEntries", len(outboxEntries)),
	)
	return true, nil
}

// removeWatchAfterDeniedTx removes the matching confirmed watch within the
// caller's transaction after a completion was denied, without notifying.
func (s *Server) removeWatchAfterDeniedTx(tx *sql.Tx, watch promptWatch) (bool, error) {
	if tx == nil {
		return false, nil
	}
	result, err := tx.Exec("DELETE FROM prompt_watches WHERE user_id = ? AND device_id = ? AND backend_kind = ? AND runtime_project_path = ? AND opencode_session_id = ? AND confirmed = 1 AND completed_at IS NULL", watch.UserID, watch.DeviceID, watchBackendKind(watch), watch.RuntimeProjectPath, watch.OpencodeSessionID)
	if err != nil {
		return false, err
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return false, err
	}
	return affected > 0, tx.Commit()
}

// idleWatchNotificationTitle builds the completion notification title in the
// established `projectName / sessionName is idle` format, or
// `sessionName is idle` when the watch has no project label. The session
// label prefers the latest durable Cloud session-resource title, then the
// persisted watch snapshot, then the shortened session ID fallback
// (ADR-0041). The project label keeps the ADR-0039 path-basename semantics.
// Both fields go through boundedTitleField, which sanitizes, byte-truncates
// within a fixed UTF-8-safe budget, and trims boundary whitespace, so the
// complete title always fits the 200-byte notification validation, never
// splits a multi-byte character, and never gains doubled separator or suffix
// spaces.
func idleWatchNotificationTitle(watch promptWatch, latestTitle string) string {
	projectSource := watch.ProjectID
	if watchBackendKind(watch) == protocol.BackendKindPi {
		// Pi's ProjectID is an opaque navigation key (`pi-project:projmeta_*`),
		// not a user-facing label. The runtime path remains Cloud-private; only
		// its sanitized basename is used in the generic completion title.
		projectSource = watch.RuntimeProjectPath
	}
	projectLabel := boundedTitleField(projectBasename(projectSource), idleProjectLabelMaxBytes)
	sessionLabel := boundedTitleField(resolveSessionLabel(watch, latestTitle), idleSessionLabelMaxBytes)
	title := sessionLabel + idleTitleSuffix
	if projectLabel != "" {
		title = projectLabel + idleTitleSeparator + title
	}
	return title
}

const (
	idleTitleMaxBytes        = 200
	idleTitleSuffix          = " is idle"
	idleTitleSeparator       = " / "
	idleProjectLabelMaxBytes = 96
	// 200 bytes minus the suffix, separator, and the project label budget.
	idleSessionLabelMaxBytes = idleTitleMaxBytes - len(idleTitleSuffix) - len(idleTitleSeparator) - idleProjectLabelMaxBytes
)

// boundedTitleField reduces a title source to a single sanitized line that
// fits the fixed UTF-8 byte budget: control/format characters become safe
// spaces, whitespace collapses, the value is byte-truncated without splitting
// a multi-byte character, and boundary whitespace is trimmed so the rendered
// title never has doubled separator or suffix spaces.
func boundedTitleField(value string, maxBytes int) string {
	value = sanitizeTitleLine(value)
	value = truncateUTF8Bytes(value, maxBytes)
	return strings.TrimSpace(value)
}

// boundedTitleSnapshot bounds a session-resource title for durable persistence
// on the watch (ADR-0041). The bound is the session label budget, so the
// persisted snapshot can never exceed the rendered title limit and is always
// valid UTF-8.
func boundedTitleSnapshot(value string) string {
	return boundedTitleField(value, idleSessionLabelMaxBytes)
}

// completionAccessAndTitle resolves the completion access decision and the
// latest session label from a single durable session-resource fetch, so a
// metadata upsert cannot swap resource scope between the authorization check
// and the title selection. When the resource exists it must still belong to
// the watch's device and pass the existing viewer authorization on that same
// resource value; when the resource is missing (only a real sql.ErrNoRows) the
// watch keeps the device-access fallback with an empty latest title, matching
// the previous canAccessOpencodeResource completion revalidation exactly. Any
// other resource-store error fails closed.
func (s *Server) completionAccessAndTitle(user User, watch promptWatch) (bool, string) {
	if s == nil || s.resources == nil || s.devices == nil || !s.devices.active(watch.DeviceID) {
		return false, ""
	}
	session, err := s.resources.sessionByID(watch.SessionID)
	if err == nil {
		if session.DeviceID != watch.DeviceID {
			return false, ""
		}
		if !s.canAccessSessionResource(user, session, resourceRoleViewer) {
			return false, ""
		}
		return true, sanitizeTitleLine(session.Title)
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return false, ""
	}
	if !s.canAccessDevice(user, watch.DeviceID, resourceRoleViewer) {
		return false, ""
	}
	return true, ""
}

// resolveSessionLabel picks the session label for an idle notification: the
// latest durable Cloud session-resource title when available, else the
// sanitized persisted watch snapshot, else the shortened session ID fallback.
// A title source that degrades to empty falls back down the chain, so the
// result is never empty and a malformed `projectName /  is idle` title is
// impossible.
func resolveSessionLabel(watch promptWatch, latestTitle string) string {
	if sanitizeTitleLine(latestTitle) != "" {
		return latestTitle
	}
	if sanitizeTitleLine(watch.SessionTitle) != "" {
		return watch.SessionTitle
	}
	return "Session " + shortSessionID(watch.SessionID)
}

// shortSessionID mirrors the frontend shortSessionID semantics: IDs of at most
// 12 characters are unchanged, longer IDs keep the first 8 and last 4
// characters separated by an ellipsis, and an empty ID reads "unknown".
// Truncation is rune-safe, so accepted Unicode session IDs stay valid UTF-8
// without splitting a multi-byte character.
func shortSessionID(sessionID string) string {
	if sessionID == "" {
		return "unknown"
	}
	runes := []rune(sessionID)
	if len(runes) <= 12 {
		return sessionID
	}
	return string(runes[:8]) + "..." + string(runes[len(runes)-4:])
}

// sanitizeTitleLine reduces a title source to a single trimmed line: C0/C1
// control characters (including CR/LF/tab) and Unicode format controls
// (bidi overrides/isolates/embeddings, zero-width marks, and other general
// category Cf characters) become safe spaces, and whitespace runs collapse to
// a single space, while normal Unicode content is preserved.
func sanitizeTitleLine(value string) string {
	value = strings.Map(func(r rune) rune {
		if r <= 0x1F || (r >= 0x7F && r <= 0x9F) || unicode.Is(unicode.Cf, r) {
			return ' '
		}
		return r
	}, value)
	return strings.Join(strings.Fields(value), " ")
}

// projectBasename derives the notification project label from the project path
// exactly as before ADR-0041: the final path segment, with surrounding slashes
// trimmed.
func projectBasename(projectPath string) string {
	projectName := strings.Trim(strings.TrimSpace(projectPath), "/")
	if index := strings.LastIndex(projectName, "/"); index >= 0 {
		projectName = projectName[index+1:]
	}
	return projectName
}

// truncateUTF8Bytes truncates value to at most maxBytes UTF-8 bytes without
// splitting a multi-byte character, so the result is always valid UTF-8.
func truncateUTF8Bytes(value string, maxBytes int) string {
	if maxBytes <= 0 {
		return ""
	}
	if len(value) <= maxBytes {
		return value
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(value[cut]) {
		cut--
	}
	return value[:cut]
}

// truncateRunes safely truncates a string to a rune budget without splitting
// a multi-byte character.
func truncateRunes(value string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	runes := []rune(value)
	if len(runes) <= maxRunes {
		return value
	}
	return string(runes[:maxRunes])
}

func (s *Server) lookupWatchUser(watch promptWatch) (User, error) {
	if s == nil || s.auth == nil {
		return User{}, errors.New("auth unavailable")
	}
	if watch.UserID == "" {
		return User{}, errors.New("watch missing user id")
	}
	return s.auth.getUser(watch.UserID)
}

func (s *Server) removeWatchAfterDenied(watch promptWatch) (bool, error) {
	if s == nil || s.pushDB == nil {
		return false, nil
	}
	result, err := s.pushDB.Exec("DELETE FROM prompt_watches WHERE user_id = ? AND device_id = ? AND backend_kind = ? AND runtime_project_path = ? AND opencode_session_id = ? AND confirmed = 1 AND completed_at IS NULL", watch.UserID, watch.DeviceID, watchBackendKind(watch), watch.RuntimeProjectPath, watch.OpencodeSessionID)
	if err != nil {
		return false, err
	}
	affected, err := result.RowsAffected()
	return affected > 0, err
}

func (s *Server) enqueueOutboxTx(tx *sql.Tx, watch promptWatch, notification Notification) ([]string, error) {
	// Completion pushes target every subscription of the account, not only the
	// initiating session's (ADR-0084): a phone or second browser must learn
	// about a task it did not start. Each row carries its subscription's own
	// auth session token, so delivery still revalidates that session. Only
	// subscriptions still below the unopened-push suppression threshold are
	// included: a suppressed subscription keeps its durable Cloud notification
	// history but enqueues no new pending row (ADR-0040). The count is read
	// inside the caller's transaction under the subscriptions' delivery locks,
	// so an enqueue that races the third success either enqueues while still
	// under the threshold (the row is then pre-send revalidated and possibly
	// cleaned by activity) or observes the suppressed state here and enqueues
	// nothing.
	rows, err := tx.Query(`SELECT id, auth_session_token, endpoint_prefix FROM web_push_subscriptions WHERE user_id = ? AND accepted_since_last_activity < ?`, watch.UserID, pushSuppressionThreshold)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type subRow struct {
		ID            string
		AuthSessionID string
		EndpointPref  string
	}
	var subs []subRow
	for rows.Next() {
		var r subRow
		if err := rows.Scan(&r.ID, &r.AuthSessionID, &r.EndpointPref); err != nil {
			return nil, err
		}
		subs = append(subs, r)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	payload := pushPayloadFromNotification(notification)
	payloadJSON, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	topic := pushTopicFromSourceKey(notification.SourceKey)
	ids := make([]string, 0, len(subs))
	now := time.Now().UTC().Format(time.RFC3339Nano)
	for _, sub := range subs {
		token, err := randomToken()
		if err != nil {
			return nil, err
		}
		outboxID := "pushout_" + token[:16]
		if _, err := tx.Exec(`INSERT INTO push_outbox (id, notification_id, user_id, subscription_id, watch_id, auth_session_token, endpoint_prefix, topic, kind, payload_json, ttl_seconds, attempt_count, next_attempt_at, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
			outboxID, notification.ID, watch.UserID, sub.ID, watch.ID, sub.AuthSessionID, sub.EndpointPref, topic, pushOutboxKindIdle, string(payloadJSON), pushOutboxTTLSeconds, now, string(pushOutboxPending), now, now); err != nil {
			return nil, err
		}
		ids = append(ids, outboxID)
	}
	return ids, nil
}

// insertWatchValidatingSession inserts a prompt watch and revalidates the
// initiating auth session inside the same transaction. A session invalidated
// between the request check and this point can therefore never register a watch
// under a dead identity: if the session is gone the watch is not inserted.
// The device lock is acquired for the watch's device so a concurrent session
// deletion on the same device either completes before the insert (the session
// is gone, the watch is refused via tombstone check) or blocks until the
// insert commits (the deletion then sweeps the watch in its cleanup
// transaction).
func (s *Server) insertWatchValidatingSession(watch promptWatch) error {
	if s == nil || s.pushDB == nil {
		return errors.New("watch store unavailable")
	}
	if watch.DeviceID != "" && s.deviceLocks != nil {
		release, err := s.deviceLocks.lockContext(context.Background(), watch.DeviceID)
		if err != nil {
			return err
		}
		defer release()
	}
	return s.insertWatchValidatingSessionLocked(watch)
}

// insertWatchValidatingSessionLocked is used by Pi coding-agent operations,
// whose handler already holds the device lock through authorization and RPC.
func (s *Server) insertWatchValidatingSessionLocked(watch promptWatch) error {
	if s == nil || s.pushDB == nil {
		return errors.New("watch store unavailable")
	}
	if s.resources != nil && s.resources.db != nil && watch.SessionID != "" {
		var tombstoned int
		if err := s.resources.db.QueryRow("SELECT COUNT(*) FROM session_deletion_tombstones WHERE session_id = ? AND device_id = ?", watch.SessionID, watch.DeviceID).Scan(&tombstoned); err == nil && tombstoned > 0 {
			return errors.New("session was deleted before watch could be registered")
		}
	}
	tx, err := s.pushDB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if !s.authSessionValidTx(tx, watch.UserID, watch.AuthSessionID) {
		return errors.New("auth session is no longer valid")
	}
	watch.SessionTitle = boundedTitleSnapshot(watch.SessionTitle)
	if _, err := tx.Exec(`INSERT INTO prompt_watches (id, user_id, auth_session_token, device_id, project_id, session_id, opencode_session_id, confirmed, created_at, expires_at, source_key, session_title, backend_kind, runtime_project_path, run_observed, idle_observed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		watch.ID, watch.UserID, watch.AuthSessionID, watch.DeviceID, watch.ProjectID, watch.SessionID, watch.OpencodeSessionID,
		boolToInt(watch.Confirmed), watch.CreatedAt.UTC().Format(time.RFC3339Nano), watch.ExpiresAt.UTC().Format(time.RFC3339Nano), watch.SourceKey, watch.SessionTitle,
		watchBackendKind(watch), watch.RuntimeProjectPath, boolToInt(watch.RunObserved), boolToInt(watch.IdleObserved)); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Server) observePiStatusIndex(deviceID string, envelope protocol.Envelope) {
	if s == nil || s.promptWatchCoordinator == nil || s.promptWatchStore == nil || !validPiSessionStatusIndexEnvelope(envelope) {
		return
	}
	var event protocol.PiSessionStatusIndexEvent
	if err := decodeJSONStrict(&event, envelope.Body); err != nil {
		return
	}
	statuses := make(map[string]string, len(event.Refs))
	for _, ref := range event.Refs {
		statuses[ref.Cwd+"\x00"+ref.SessionID] = ref.Status
	}
	watches, err := s.promptWatchStore.allActive()
	if err != nil {
		zap.L().Warn("could not list Pi prompt watches", zap.String("deviceID", deviceID), zap.Error(err))
		return
	}
	latestByUserAndRuntime := make(map[string]promptWatch)
	for _, watch := range watches {
		if watch.DeviceID != deviceID || watchBackendKind(watch) != protocol.BackendKindPi {
			continue
		}
		status := statuses[watch.RuntimeProjectPath+"\x00"+watch.OpencodeSessionID]
		if status == "" {
			continue
		}
		if s.promptWatchCoordinator.consumePiWatchBaseline(watch.ID, status) {
			continue
		}
		if err := s.promptWatchStore.observePiStatus(watch.ID, status); err != nil {
			zap.L().Warn("could not record Pi prompt watch status", zap.String("watchID", watch.ID), zap.Error(err))
			continue
		}
		if status == "idle" && (watch.Confirmed || watch.RunObserved) {
			watch.IdleObserved = true
			if watch.Confirmed {
				key := watch.UserID + "\x00" + watch.RuntimeProjectPath + "\x00" + watch.OpencodeSessionID
				if current, ok := latestByUserAndRuntime[key]; !ok || watch.CreatedAt.After(current.CreatedAt) {
					latestByUserAndRuntime[key] = watch
				}
			}
		}
	}
	for _, watch := range latestByUserAndRuntime {
		s.promptWatchCoordinator.completeConfirmedWatch(watch, "pi-status-index")
	}
	s.promptWatchCoordinator.releaseIfUnused(deviceID)
}

func (s *Server) observeIdleEvent(deviceID string, event protocol.Envelope) {
	if s == nil || s.promptWatchCoordinator == nil || s.promptWatchStore == nil {
		return
	}
	s.promptWatchCoordinator.observeEvent(deviceID, event)
	sessionID, ok := isSessionIdleEvent(event)
	// Mark the recovery activity atomically with the recovery check. An event
	// observed while the device is recovering is not trusted to complete a
	// watch, but its activity generation is bumped, so a reconciliation can
	// only clear recovery once a status read that reflects the event has
	// succeeded. An event that is observed after recovery cleared is processed
	// live below.
	if s.promptWatchCoordinator.markRecoveryActivity(deviceID) {
		return
	}
	if !ok {
		return
	}
	s.completeMatchingWatches(deviceID, sessionID, "event")
}

// isRecovering reports whether the device has an unresolved event-stream gap
// and must not have watches completed from live events.
func (c *promptWatchCoordinator) isRecovering(deviceID string) bool {
	if c == nil || deviceID == "" {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	_, ok := c.recovering[deviceID]
	return ok
}

func (s *Server) completeMatchingWatches(deviceID, sessionID, reason string) {
	watches, err := s.promptWatchStore.confirmed(deviceID)
	if err != nil {
		zap.L().Warn("could not list confirmed watches", zap.String("deviceID", deviceID), zap.Error(err))
		return
	}
	latestByUser := make(map[string]promptWatch)
	for _, watch := range watches {
		if watchBackendKind(watch) != protocol.BackendKindOpencode || watch.OpencodeSessionID != sessionID {
			continue
		}
		if current, ok := latestByUser[watch.UserID]; !ok || watch.CreatedAt.After(current.CreatedAt) {
			latestByUser[watch.UserID] = watch
		}
	}
	for _, watch := range latestByUser {
		s.promptWatchCoordinator.completeConfirmedWatch(watch, reason)
	}
	s.promptWatchCoordinator.releaseIfUnused(deviceID)
}

func (s *Server) schedulePromptWatchReconciliation(deviceID string) {
	if s == nil || s.promptWatchCoordinator == nil {
		return
	}
	s.promptWatchCoordinator.scheduleReconciliation(deviceID)
}

func (s *Server) discardUnconfirmedPromptWatchesOnStartup() error {
	if s == nil || s.promptWatchStore == nil {
		return nil
	}
	if err := s.promptWatchStore.discardUnconfirmed(); err != nil {
		zap.L().Warn("could not discard unconfirmed prompt watches", zap.Error(err))
		return err
	}
	if s.promptWatchCoordinator == nil {
		return nil
	}
	s.promptWatchCoordinator.reconcileAll("startup")
	return nil
}

func (s *Server) removeWatchesForDevice(deviceID string) {
	if s == nil || s.promptWatchStore == nil {
		return
	}
	if err := s.promptWatchStore.removeForDevice(deviceID); err != nil {
		zap.L().Warn("could not remove prompt watches for device", zap.String("deviceID", deviceID), zap.Error(err))
	}
}
