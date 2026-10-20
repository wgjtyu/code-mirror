package agent

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
	"unicode/utf8"

	"code-mirror/packages/protocol"
	// 生产路径必须自行注册 SQLite 驱动；此前该导入只存在于已删除的
	// opencode_store.go，导致审批库打开时报 unknown driver，bash 全部失败。
	_ "modernc.org/sqlite"
)

const (
	maxPiApprovalIdentityBytes  = 256
	maxPiApprovalCWDBytes       = 4096
	maxPiApprovalScopeBytes     = 64 << 10
	maxPiWorkspaceIdentityBytes = 1024
	piApprovalHistoryRetention  = 30 * 24 * time.Hour
)

var errPiApprovalStoreClosed = errors.New("pi approval store is closed")

// PiApprovalStore persists exact session grants and bounded approval audit
// history. Grant scopes are hashed; audit history deliberately stores the exact
// command or canonical external path, but never file contents or tool output.
type PiApprovalStore struct {
	db *sql.DB
}

// StateDBPath returns the Agent's shared state database path.
func StateDBPath() (string, error) {
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "code-mirror-agent", "state.db"), nil
}

// OpenPiApprovalStore opens the Agent's shared state database and applies the
// Pi approval migration without changing tables owned by other stores.
func OpenPiApprovalStore() (*PiApprovalStore, error) {
	path, err := StateDBPath()
	if err != nil {
		return nil, err
	}
	return openPiApprovalStore(path)
}

func openPiApprovalStore(path string) (*PiApprovalStore, error) {
	if path == "" || !filepath.IsAbs(path) {
		return nil, errors.New("pi approval database path must be absolute")
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create pi approval config directory: %w", err)
	}
	if err := chmodPiApprovalPath(dir, 0o700); err != nil {
		return nil, fmt.Errorf("secure pi approval config directory: %w", err)
	}
	if info, err := os.Lstat(path); err == nil {
		if !info.Mode().IsRegular() {
			return nil, errors.New("pi approval database path is not a regular file")
		}
		if err := chmodPiApprovalPath(path, 0o600); err != nil {
			return nil, fmt.Errorf("secure pi approval database: %w", err)
		}
	} else if !os.IsNotExist(err) {
		return nil, fmt.Errorf("inspect pi approval database: %w", err)
	}

	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, fmt.Errorf("open pi approval database: %w", err)
	}
	// PRAGMA settings are connection-local. Keeping one connection also
	// serializes concurrent calls and avoids transient SQLITE_BUSY failures.
	db.SetMaxOpenConns(1)
	store := &PiApprovalStore{db: db}
	if err := store.configure(); err != nil {
		_ = db.Close()
		return nil, err
	}
	if err := store.migrate(); err != nil {
		_ = db.Close()
		return nil, err
	}
	if err := chmodPiApprovalPath(path, 0o600); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("secure pi approval database: %w", err)
	}
	return store, nil
}

func chmodPiApprovalPath(path string, mode os.FileMode) error {
	if runtime.GOOS == "windows" {
		return nil
	}
	return os.Chmod(path, mode)
}

func (s *PiApprovalStore) configure() error {
	if err := s.ready(); err != nil {
		return err
	}
	if _, err := s.db.Exec(`PRAGMA busy_timeout = 5000`); err != nil {
		return fmt.Errorf("configure pi approval database busy timeout: %w", err)
	}
	if _, err := s.db.Exec(`PRAGMA synchronous = FULL`); err != nil {
		return fmt.Errorf("configure pi approval database durability: %w", err)
	}
	return nil
}

func (s *PiApprovalStore) migrate() error {
	if err := s.ready(); err != nil {
		return err
	}
	ctx := context.Background()
	conn, err := s.db.Conn(ctx)
	if err != nil {
		return fmt.Errorf("open pi approval migration connection: %w", err)
	}
	defer conn.Close()
	if _, err := conn.ExecContext(ctx, `BEGIN IMMEDIATE`); err != nil {
		return fmt.Errorf("begin pi approval migration: %w", err)
	}
	committed := false
	defer func() {
		if !committed {
			_, _ = conn.ExecContext(ctx, `ROLLBACK`)
		}
	}()
	var legacyTableExists bool
	if err := conn.QueryRowContext(ctx, `
SELECT EXISTS(
  SELECT 1 FROM sqlite_master
  WHERE type = 'table' AND name = 'pi_session_approval_rules'
)`).Scan(&legacyTableExists); err != nil {
		return fmt.Errorf("inspect legacy pi approval rules: %w", err)
	}
	// The versioned table prevents an older binary, which does not constrain
	// workspace identity, from honoring new rules after a rollback. If the
	// legacy table reappears, an older binary has opened the database and may
	// have cleared grants without knowing about v2, so invalidate v2 as well.
	if _, err := conn.ExecContext(ctx, `DROP TABLE IF EXISTS pi_session_approval_rules`); err != nil {
		return fmt.Errorf("invalidate legacy pi approval rules: %w", err)
	}
	_, err = conn.ExecContext(ctx, `
CREATE TABLE IF NOT EXISTS pi_session_approval_rules_v2 (
  device_id TEXT NOT NULL,
  native_session_id TEXT NOT NULL,
  canonical_cwd TEXT NOT NULL,
  workspace_digest BLOB NOT NULL CHECK(length(workspace_digest) = 32),
  tool_kind TEXT NOT NULL,
  scope_digest BLOB NOT NULL CHECK(length(scope_digest) = 32),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, native_session_id, canonical_cwd, workspace_digest, tool_kind, scope_digest)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_pi_session_approval_rules_v2_device_session
  ON pi_session_approval_rules_v2(device_id, native_session_id, canonical_cwd);
CREATE TABLE IF NOT EXISTS pi_approval_history_v1 (
  device_id TEXT NOT NULL,
  native_session_id TEXT NOT NULL,
  canonical_cwd TEXT NOT NULL,
  request_id TEXT NOT NULL,
  tool_kind TEXT NOT NULL,
  path TEXT NOT NULL DEFAULT '',
  command TEXT NOT NULL DEFAULT '',
  decision TEXT NOT NULL DEFAULT '',
  decision_source TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  error_code TEXT NOT NULL DEFAULT '',
  requested_at INTEGER NOT NULL,
  decided_at INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL DEFAULT 0,
  finished_at INTEGER NOT NULL DEFAULT 0,
  provider_id TEXT NOT NULL DEFAULT '',
  model_id TEXT NOT NULL DEFAULT '',
  policy TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  reviewer_outcome TEXT NOT NULL DEFAULT '',
  reviewer_duration_ms INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (device_id, request_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_pi_approval_history_v1_session_time
  ON pi_approval_history_v1(device_id, native_session_id, canonical_cwd, requested_at DESC, request_id DESC);
`)
	if err != nil {
		return fmt.Errorf("migrate pi approval database: %w", err)
	}
	if err := ensurePiApprovalHistoryReviewerColumns(ctx, conn); err != nil {
		return err
	}
	if legacyTableExists {
		if _, err := conn.ExecContext(ctx, `DELETE FROM pi_session_approval_rules_v2`); err != nil {
			return fmt.Errorf("invalidate pi approval rules after rollback: %w", err)
		}
	}
	if _, err := conn.ExecContext(ctx, `COMMIT`); err != nil {
		return fmt.Errorf("commit pi approval migration: %w", err)
	}
	committed = true
	return nil
}

func ensurePiApprovalHistoryReviewerColumns(ctx context.Context, conn *sql.Conn) error {
	rows, err := conn.QueryContext(ctx, `PRAGMA table_info(pi_approval_history_v1)`)
	if err != nil {
		return fmt.Errorf("inspect pi approval history columns: %w", err)
	}
	found := map[string]bool{}
	for rows.Next() {
		var cid, notNull, primaryKey int
		var name, columnType string
		var defaultValue any
		if err := rows.Scan(&cid, &name, &columnType, &notNull, &defaultValue, &primaryKey); err != nil {
			rows.Close()
			return fmt.Errorf("scan pi approval history columns: %w", err)
		}
		found[name] = true
	}
	if err := rows.Close(); err != nil {
		return fmt.Errorf("close pi approval history columns: %w", err)
	}
	if !found["reviewer_outcome"] {
		if _, err := conn.ExecContext(ctx, `ALTER TABLE pi_approval_history_v1 ADD COLUMN reviewer_outcome TEXT NOT NULL DEFAULT ''`); err != nil {
			return fmt.Errorf("add pi approval reviewer outcome: %w", err)
		}
	}
	if !found["reviewer_duration_ms"] {
		if _, err := conn.ExecContext(ctx, `ALTER TABLE pi_approval_history_v1 ADD COLUMN reviewer_duration_ms INTEGER NOT NULL DEFAULT 0`); err != nil {
			return fmt.Errorf("add pi approval reviewer duration: %w", err)
		}
	}
	return nil
}

func (s *PiApprovalStore) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.Close()
}

// AllowSession durably records approval for one exact raw scope. Existing
// approvals retain their creation time and refresh their update time.
func (s *PiApprovalStore) AllowSession(deviceID, nativeSessionID, canonicalCWD, workspaceIdentity, toolKind, scope string) error {
	workspaceDigest, scopeDigest, err := validatePiApprovalRule(deviceID, nativeSessionID, canonicalCWD, workspaceIdentity, toolKind, scope)
	if err != nil {
		return err
	}
	if err := s.ready(); err != nil {
		return err
	}
	now := piApprovalTimestamp()
	_, err = s.db.Exec(`
INSERT INTO pi_session_approval_rules_v2
  (device_id, native_session_id, canonical_cwd, workspace_digest, tool_kind, scope_digest, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(device_id, native_session_id, canonical_cwd, workspace_digest, tool_kind, scope_digest)
DO UPDATE SET updated_at = excluded.updated_at`,
		deviceID, nativeSessionID, canonicalCWD, workspaceDigest[:], toolKind, scopeDigest[:], now, now,
	)
	if err != nil {
		return fmt.Errorf("persist pi session approval: %w", err)
	}
	return nil
}

// IsAllowed reports whether an approval exists for the exact supplied tuple.
// Validation and database failures are returned with false so callers fail closed.
func (s *PiApprovalStore) IsAllowed(deviceID, nativeSessionID, canonicalCWD, workspaceIdentity, toolKind, scope string) (bool, error) {
	workspaceDigest, scopeDigest, err := validatePiApprovalRule(deviceID, nativeSessionID, canonicalCWD, workspaceIdentity, toolKind, scope)
	if err != nil {
		return false, err
	}
	if err := s.ready(); err != nil {
		return false, err
	}
	var present int
	err = s.db.QueryRow(`
SELECT 1 FROM pi_session_approval_rules_v2
WHERE device_id = ? AND native_session_id = ? AND canonical_cwd = ?
  AND workspace_digest = ? AND tool_kind = ? AND scope_digest = ?`,
		deviceID, nativeSessionID, canonicalCWD, workspaceDigest[:], toolKind, scopeDigest[:],
	).Scan(&present)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("check pi session approval: %w", err)
	}
	return present == 1, nil
}

// ClearSession removes session grants but deliberately preserves audit history.
func (s *PiApprovalStore) ClearSession(deviceID, nativeSessionID, canonicalCWD string) (int64, error) {
	if err := validatePiApprovalSession(deviceID, nativeSessionID, canonicalCWD); err != nil {
		return 0, err
	}
	if err := s.ready(); err != nil {
		return 0, err
	}
	result, err := s.db.Exec(`DELETE FROM pi_session_approval_rules_v2 WHERE device_id = ? AND native_session_id = ? AND canonical_cwd = ?`, deviceID, nativeSessionID, canonicalCWD)
	if err != nil {
		return 0, fmt.Errorf("clear pi session approvals: %w", err)
	}
	return result.RowsAffected()
}

// DeleteSession removes both grants and audit history when the session itself
// is deleted. Both removals commit atomically.
func (s *PiApprovalStore) DeleteSession(deviceID, nativeSessionID, canonicalCWD string) (int64, error) {
	if err := validatePiApprovalSession(deviceID, nativeSessionID, canonicalCWD); err != nil {
		return 0, err
	}
	if err := s.ready(); err != nil {
		return 0, err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return 0, fmt.Errorf("begin pi session approval deletion: %w", err)
	}
	defer tx.Rollback()
	result, err := tx.Exec(`DELETE FROM pi_session_approval_rules_v2 WHERE device_id = ? AND native_session_id = ? AND canonical_cwd = ?`, deviceID, nativeSessionID, canonicalCWD)
	if err != nil {
		return 0, fmt.Errorf("delete pi session approvals: %w", err)
	}
	if _, err := tx.Exec(`DELETE FROM pi_approval_history_v1 WHERE device_id = ? AND native_session_id = ? AND canonical_cwd = ?`, deviceID, nativeSessionID, canonicalCWD); err != nil {
		return 0, fmt.Errorf("delete pi approval history: %w", err)
	}
	deleted, err := result.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("count deleted pi session approvals: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return 0, fmt.Errorf("commit pi session approval deletion: %w", err)
	}
	return deleted, nil
}

func (s *PiApprovalStore) RecordHistory(deviceID, nativeSessionID, canonicalCWD string, item protocol.PiApprovalHistoryItem) error {
	if err := validatePiApprovalSession(deviceID, nativeSessionID, canonicalCWD); err != nil {
		return err
	}
	if err := item.Validate(); err != nil || item.SessionID != nativeSessionID {
		return errors.New("invalid pi approval history item")
	}
	requested, _ := time.Parse(time.RFC3339Nano, item.RequestedAt)
	decided := parsePiHistoryTime(item.DecidedAt)
	started := parsePiHistoryTime(item.StartedAt)
	finished := parsePiHistoryTime(item.FinishedAt)
	_, err := s.db.Exec(`INSERT INTO pi_approval_history_v1
(device_id,native_session_id,canonical_cwd,request_id,tool_kind,path,command,decision,decision_source,status,error_code,requested_at,decided_at,started_at,finished_at,provider_id,model_id,policy,reason,reviewer_outcome,reviewer_duration_ms)
VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, deviceID, nativeSessionID, canonicalCWD, item.ID, item.Tool, item.Path, item.Command, item.Decision, item.DecisionSource, item.Status, item.Error, requested.UnixNano(), decided, started, finished, item.ProviderID, item.ModelID, item.Policy, item.Reason, item.ReviewerOutcome, item.ReviewerDurationMs)
	if err != nil {
		return fmt.Errorf("record pi approval history: %w", err)
	}
	return s.pruneHistory(deviceID)
}

func (s *PiApprovalStore) DecideHistory(deviceID, requestID, decision, source string, at time.Time) error {
	started, finished := at.UnixNano(), int64(0)
	status := protocol.PiApprovalStatusRunning
	if decision == protocol.PiApprovalDecisionReject {
		started, finished, status = 0, at.UnixNano(), protocol.PiApprovalStatusRejected
	}
	result, err := s.db.Exec(`UPDATE pi_approval_history_v1 SET decision=?, decision_source=?, decided_at=?, started_at=?, finished_at=?, status=? WHERE device_id=? AND request_id=?`, decision, source, at.UnixNano(), started, finished, status, deviceID, requestID)
	if err != nil {
		return fmt.Errorf("update pi approval decision history: %w", err)
	}
	if rows, _ := result.RowsAffected(); rows != 1 {
		return errors.New("pi approval history item not found")
	}
	return nil
}

func (s *PiApprovalStore) RecordReview(deviceID, requestID, outcome, providerID, modelID, policy, reason string, durationMs int64, at time.Time) error {
	if err := validatePiApprovalIdentity("device ID", deviceID); err != nil {
		return err
	}
	if err := (protocol.PiModelRef{ProviderID: providerID, ModelID: modelID}).Validate(); err != nil {
		return err
	}
	if outcome != protocol.PiApprovalReviewAllow && outcome != protocol.PiApprovalReviewReject && outcome != protocol.PiApprovalReviewEscalate && outcome != protocol.PiApprovalReviewError {
		return errors.New("invalid pi approval review outcome")
	}
	if outcome == protocol.PiApprovalReviewReject && policy != "balanced-v1" {
		return errors.New("pi approval reviewer cannot reject under this policy")
	}
	if policy == "" || len(policy) > 1024 || len(reason) > 1024 || strings.ContainsRune(policy, '\x00') || strings.ContainsRune(reason, '\x00') || durationMs < 0 {
		return errors.New("invalid pi approval review metadata")
	}
	query := `UPDATE pi_approval_history_v1 SET provider_id=?,model_id=?,policy=?,reason=?,reviewer_outcome=?,reviewer_duration_ms=? WHERE device_id=? AND request_id=?`
	args := []any{providerID, modelID, policy, reason, outcome, durationMs, deviceID, requestID}
	if outcome == protocol.PiApprovalReviewAllow {
		query = `UPDATE pi_approval_history_v1 SET provider_id=?,model_id=?,policy=?,reason=?,reviewer_outcome=?,reviewer_duration_ms=?,decision=?,decision_source=?,decided_at=?,started_at=?,status=? WHERE device_id=? AND request_id=?`
		args = []any{providerID, modelID, policy, reason, outcome, durationMs, protocol.PiApprovalDecisionOnce, protocol.PiApprovalSourceLLM, at.UnixNano(), at.UnixNano(), protocol.PiApprovalStatusRunning, deviceID, requestID}
	} else if outcome == protocol.PiApprovalReviewReject {
		query = `UPDATE pi_approval_history_v1 SET provider_id=?,model_id=?,policy=?,reason=?,reviewer_outcome=?,reviewer_duration_ms=?,decision=?,decision_source=?,decided_at=?,finished_at=?,status=? WHERE device_id=? AND request_id=?`
		args = []any{providerID, modelID, policy, reason, outcome, durationMs, protocol.PiApprovalDecisionReject, protocol.PiApprovalSourceLLM, at.UnixNano(), at.UnixNano(), protocol.PiApprovalStatusRejected, deviceID, requestID}
	}
	result, err := s.db.Exec(query, args...)
	if err != nil {
		return fmt.Errorf("record pi approval review: %w", err)
	}
	if rows, _ := result.RowsAffected(); rows != 1 {
		return errors.New("pi approval history item not found")
	}
	return nil
}

func (s *PiApprovalStore) CompleteHistory(deviceID, requestID, status, errorCode string, at time.Time) error {
	result, err := s.db.Exec(`UPDATE pi_approval_history_v1 SET status=?, error_code=?, finished_at=? WHERE device_id=? AND request_id=?`, status, errorCode, at.UnixNano(), deviceID, requestID)
	if err != nil {
		return fmt.Errorf("complete pi approval history: %w", err)
	}
	if rows, _ := result.RowsAffected(); rows != 1 {
		return errors.New("pi approval history item not found")
	}
	return nil
}

func (s *PiApprovalStore) ListHistory(deviceID, nativeSessionID, canonicalCWD string, offset, limit int) (protocol.PiApprovalHistoryResult, error) {
	if err := validatePiApprovalSession(deviceID, nativeSessionID, canonicalCWD); err != nil {
		return protocol.PiApprovalHistoryResult{}, err
	}
	if offset < 0 || limit < 1 || limit > protocol.MaxPiApprovalHistoryItems {
		return protocol.PiApprovalHistoryResult{}, errors.New("invalid pi approval history page")
	}
	var total int
	if err := s.db.QueryRow(`SELECT count(*) FROM pi_approval_history_v1 WHERE device_id=? AND native_session_id=? AND canonical_cwd=?`, deviceID, nativeSessionID, canonicalCWD).Scan(&total); err != nil {
		return protocol.PiApprovalHistoryResult{}, fmt.Errorf("count pi approval history: %w", err)
	}
	rows, err := s.db.Query(`SELECT request_id,tool_kind,path,command,decision,decision_source,status,error_code,requested_at,decided_at,started_at,finished_at,provider_id,model_id,policy,reason,reviewer_outcome,reviewer_duration_ms FROM pi_approval_history_v1 WHERE device_id=? AND native_session_id=? AND canonical_cwd=? ORDER BY requested_at DESC, request_id DESC LIMIT ? OFFSET ?`, deviceID, nativeSessionID, canonicalCWD, limit, offset)
	if err != nil {
		return protocol.PiApprovalHistoryResult{}, fmt.Errorf("list pi approval history: %w", err)
	}
	defer rows.Close()
	items := make([]protocol.PiApprovalHistoryItem, 0, limit)
	for rows.Next() {
		var item protocol.PiApprovalHistoryItem
		var requested, decided, started, finished int64
		item.SessionID = nativeSessionID
		if err := rows.Scan(&item.ID, &item.Tool, &item.Path, &item.Command, &item.Decision, &item.DecisionSource, &item.Status, &item.Error, &requested, &decided, &started, &finished, &item.ProviderID, &item.ModelID, &item.Policy, &item.Reason, &item.ReviewerOutcome, &item.ReviewerDurationMs); err != nil {
			return protocol.PiApprovalHistoryResult{}, err
		}
		item.RequestedAt = formatPiHistoryTime(requested)
		item.DecidedAt, item.StartedAt, item.FinishedAt = formatPiHistoryTime(decided), formatPiHistoryTime(started), formatPiHistoryTime(finished)
		if started > 0 && finished >= started {
			item.DurationMs = (finished - started) / int64(time.Millisecond)
		}
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		return protocol.PiApprovalHistoryResult{}, err
	}
	return protocol.PiApprovalHistoryResult{Items: items, Offset: offset, Total: total}, nil
}

func (s *PiApprovalStore) pruneHistory(deviceID string) error {
	cutoff := time.Now().UTC().Add(-piApprovalHistoryRetention).UnixNano()
	if _, err := s.db.Exec(`DELETE FROM pi_approval_history_v1 WHERE device_id=? AND requested_at<?`, deviceID, cutoff); err != nil {
		return err
	}
	_, err := s.db.Exec(`DELETE FROM pi_approval_history_v1 WHERE device_id=? AND request_id IN (SELECT request_id FROM pi_approval_history_v1 WHERE device_id=? ORDER BY requested_at DESC, request_id DESC LIMIT -1 OFFSET ?)`, deviceID, deviceID, protocol.MaxPiApprovalHistoryTotal)
	return err
}

func parsePiHistoryTime(value string) int64 {
	if value == "" {
		return 0
	}
	parsed, _ := time.Parse(time.RFC3339Nano, value)
	return parsed.UnixNano()
}

func formatPiHistoryTime(value int64) string {
	if value == 0 {
		return ""
	}
	return time.Unix(0, value).UTC().Format(time.RFC3339Nano)
}

// PruneOtherDevices removes approvals belonging to every device identity other
// than currentDeviceID and returns the number of deleted rules.
func (s *PiApprovalStore) PruneOtherDevices(currentDeviceID string) (int64, error) {
	if err := validatePiApprovalIdentity("device ID", currentDeviceID); err != nil {
		return 0, err
	}
	if err := s.ready(); err != nil {
		return 0, err
	}
	tx, err := s.db.Begin()
	if err != nil {
		return 0, fmt.Errorf("begin pi approval pruning: %w", err)
	}
	defer tx.Rollback()
	result, err := tx.Exec(`DELETE FROM pi_session_approval_rules_v2 WHERE device_id <> ?`, currentDeviceID)
	if err != nil {
		return 0, fmt.Errorf("prune pi approvals for other devices: %w", err)
	}
	if _, err := tx.Exec(`DELETE FROM pi_approval_history_v1 WHERE device_id <> ?`, currentDeviceID); err != nil {
		return 0, fmt.Errorf("prune pi approval history for other devices: %w", err)
	}
	deleted, err := result.RowsAffected()
	if err != nil {
		return 0, fmt.Errorf("count pruned pi approvals: %w", err)
	}
	if err := tx.Commit(); err != nil {
		return 0, fmt.Errorf("commit pi approval pruning: %w", err)
	}
	return deleted, nil
}

func (s *PiApprovalStore) ready() error {
	if s == nil || s.db == nil {
		return errPiApprovalStoreClosed
	}
	return nil
}

func validatePiApprovalRule(deviceID, nativeSessionID, canonicalCWD, workspaceIdentity, toolKind, scope string) ([sha256.Size]byte, [sha256.Size]byte, error) {
	if err := validatePiApprovalSession(deviceID, nativeSessionID, canonicalCWD); err != nil {
		return [sha256.Size]byte{}, [sha256.Size]byte{}, err
	}
	if workspaceIdentity == "" || len(workspaceIdentity) > maxPiWorkspaceIdentityBytes || !utf8.ValidString(workspaceIdentity) || strings.ContainsRune(workspaceIdentity, '\x00') {
		return [sha256.Size]byte{}, [sha256.Size]byte{}, errors.New("invalid pi workspace identity")
	}
	if !validPiApprovalTool(toolKind) {
		return [sha256.Size]byte{}, [sha256.Size]byte{}, errors.New("invalid pi approval tool kind")
	}
	if scope == "" || len(scope) > maxPiApprovalScopeBytes || !utf8.ValidString(scope) || strings.ContainsRune(scope, '\x00') || strings.TrimSpace(scope) == "" {
		return [sha256.Size]byte{}, [sha256.Size]byte{}, errors.New("invalid pi approval scope")
	}
	if toolKind == protocol.PiApprovalToolBash {
		// Shell 身份参与摘要，避免解释器语义变化后复用旧的会话授权。
		scope = platformPiShellScopeIdentity() + "\x00" + scope
	}
	return sha256.Sum256([]byte(workspaceIdentity)), sha256.Sum256([]byte(scope)), nil
}

func validatePiApprovalSession(deviceID, nativeSessionID, canonicalCWD string) error {
	if err := validatePiApprovalIdentity("device ID", deviceID); err != nil {
		return err
	}
	if err := validatePiApprovalIdentity("native session ID", nativeSessionID); err != nil {
		return err
	}
	if canonicalCWD == "" || len(canonicalCWD) > maxPiApprovalCWDBytes || !utf8.ValidString(canonicalCWD) || strings.ContainsRune(canonicalCWD, '\x00') {
		return errors.New("invalid canonical cwd")
	}
	if !filepath.IsAbs(canonicalCWD) || filepath.Clean(canonicalCWD) != canonicalCWD {
		return errors.New("canonical cwd must be a clean absolute path")
	}
	if canonicalCWD == filepath.Clean(filepath.VolumeName(canonicalCWD)+string(filepath.Separator)) {
		return errors.New("canonical cwd cannot be a filesystem root")
	}
	resolved, err := filepath.EvalSymlinks(canonicalCWD)
	if err != nil || filepath.Clean(resolved) != canonicalCWD {
		return errors.New("canonical cwd must be an existing symlink-resolved path")
	}
	info, err := os.Stat(canonicalCWD)
	if err != nil || !info.IsDir() {
		return errors.New("canonical cwd must be an existing directory")
	}
	return nil
}

func validatePiApprovalIdentity(name, value string) error {
	if value == "" || len(value) > maxPiApprovalIdentityBytes || !utf8.ValidString(value) {
		return fmt.Errorf("invalid pi approval %s", name)
	}
	for _, r := range value {
		if (r < 'a' || r > 'z') && (r < 'A' || r > 'Z') && (r < '0' || r > '9') && r != '_' && r != '-' && r != '.' && r != ':' {
			return fmt.Errorf("invalid pi approval %s", name)
		}
	}
	return nil
}

func validPiApprovalTool(toolKind string) bool {
	switch toolKind {
	case "read", "write", "edit", "bash":
		return true
	default:
		return false
	}
}

func piApprovalTimestamp() int64 {
	return time.Now().UTC().UnixNano()
}
