package agent

import (
	"bytes"
	"crypto/sha256"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"code-mirror/packages/protocol"
)

func TestPiApprovalStoreDriverRegistered(t *testing.T) {
	// 回归用例：驱动只能由生产代码注册，测试文件不得自行导入。
	// 删除 opencode_store.go 时曾丢失该导入，导致所有 bash 工具返回
	// tool_broker_unavailable。
	for _, driver := range sql.Drivers() {
		if driver == "sqlite" {
			return
		}
	}
	t.Fatalf("sqlite driver is not registered; openPiApprovalStore will fail with unknown driver")
}

func TestPiApprovalStoreDoesNotPersistPlaintextScope(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config", "state.db")
	store := openTestPiApprovalStore(t, path)
	cwd := canonicalPiApprovalTestDir(t, t.TempDir())
	externalPath := filepath.Join(string(filepath.Separator), "private", "pi-secret-path-sentinel-84391")
	command := "printf pi-command-sentinel-75820"
	workspaceIdentity := "workspace-identity-sentinel-91347"

	if err := store.AllowSession("device-a", "session-a", cwd, workspaceIdentity, "read", externalPath); err != nil {
		t.Fatalf("allow path: %v", err)
	}
	if err := store.AllowSession("device-a", "session-a", cwd, workspaceIdentity, "bash", command); err != nil {
		t.Fatalf("allow command: %v", err)
	}

	rows, err := store.db.Query(`SELECT device_id, native_session_id, canonical_cwd, tool_kind, typeof(workspace_digest), length(workspace_digest), typeof(scope_digest), length(scope_digest), created_at, updated_at FROM pi_session_approval_rules_v2`)
	if err != nil {
		t.Fatalf("query rules: %v", err)
	}
	defer rows.Close()
	for rows.Next() {
		var device, session, rowCWD, tool, workspaceDigestType, scopeDigestType string
		var workspaceDigestLength, scopeDigestLength int
		var createdAt, updatedAt int64
		if err := rows.Scan(&device, &session, &rowCWD, &tool, &workspaceDigestType, &workspaceDigestLength, &scopeDigestType, &scopeDigestLength, &createdAt, &updatedAt); err != nil {
			t.Fatalf("scan rule: %v", err)
		}
		joined := strings.Join([]string{device, session, rowCWD, tool, workspaceDigestType, scopeDigestType}, "\x00")
		if strings.Contains(joined, externalPath) || strings.Contains(joined, command) || strings.Contains(joined, workspaceIdentity) {
			t.Fatal("plaintext scope was returned from persisted columns")
		}
		if workspaceDigestType != "blob" || workspaceDigestLength != 32 || scopeDigestType != "blob" || scopeDigestLength != 32 {
			t.Fatalf("digests = workspace %s/%d scope %s/%d, want blob/32", workspaceDigestType, workspaceDigestLength, scopeDigestType, scopeDigestLength)
		}
		if createdAt <= 0 || updatedAt < createdAt {
			t.Fatalf("invalid timestamps: created=%d updated=%d", createdAt, updatedAt)
		}
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("iterate rules: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}

	databaseBytes, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read database: %v", err)
	}
	for _, plaintext := range []string{externalPath, command, workspaceIdentity} {
		if bytes.Contains(databaseBytes, []byte(plaintext)) {
			t.Fatalf("database contains plaintext scope %q", plaintext)
		}
	}
}

func TestPiApprovalStorePersistsPaginatedAuditLifecycle(t *testing.T) {
	store := openTestPiApprovalStore(t, filepath.Join(t.TempDir(), "state.db"))
	cwd := canonicalPiApprovalTestDir(t, t.TempDir())
	requested := time.Now().UTC().Add(-time.Second)
	for index, command := range []string{"first command", "second command"} {
		item := protocol.PiApprovalHistoryItem{
			ID: fmt.Sprintf("pitr_%d", index), SessionID: "session-a", Tool: protocol.PiApprovalToolBash,
			Command: command, Status: protocol.PiApprovalStatusPending, RequestedAt: requested.Add(time.Duration(index) * time.Millisecond).Format(time.RFC3339Nano),
		}
		if err := store.RecordHistory("device-a", "session-a", cwd, item); err != nil {
			t.Fatalf("record history: %v", err)
		}
		decided := requested.Add(100 * time.Millisecond)
		if err := store.DecideHistory("device-a", item.ID, protocol.PiApprovalDecisionOnce, protocol.PiApprovalSourceUser, decided); err != nil {
			t.Fatalf("decide history: %v", err)
		}
		if err := store.CompleteHistory("device-a", item.ID, protocol.PiApprovalStatusSucceeded, "", decided.Add(25*time.Millisecond)); err != nil {
			t.Fatalf("complete history: %v", err)
		}
	}

	first, err := store.ListHistory("device-a", "session-a", cwd, 0, 1)
	if err != nil || first.Total != 2 || len(first.Items) != 1 || first.Items[0].Command != "second command" {
		t.Fatalf("first audit page = %+v, %v", first, err)
	}
	if first.Items[0].DecisionSource != protocol.PiApprovalSourceUser || first.Items[0].Status != protocol.PiApprovalStatusSucceeded || first.Items[0].DurationMs != 25 {
		t.Fatalf("audit lifecycle = %+v", first.Items[0])
	}
	second, err := store.ListHistory("device-a", "session-a", cwd, 1, 1)
	if err != nil || len(second.Items) != 1 || second.Items[0].Command != "first command" {
		t.Fatalf("second audit page = %+v, %v", second, err)
	}
	if _, err := store.ClearSession("device-a", "session-a", cwd); err != nil {
		t.Fatal(err)
	}
	preserved, err := store.ListHistory("device-a", "session-a", cwd, 0, 10)
	if err != nil || preserved.Total != 2 {
		t.Fatalf("clear removed audit history: %+v, %v", preserved, err)
	}
	if _, err := store.DeleteSession("device-a", "session-a", cwd); err != nil {
		t.Fatal(err)
	}
	deleted, err := store.ListHistory("device-a", "session-a", cwd, 0, 10)
	if err != nil || deleted.Total != 0 {
		t.Fatalf("session deletion retained audit history: %+v, %v", deleted, err)
	}
}

func TestPiApprovalStoreRecordsLLMReviewAndHumanEscalation(t *testing.T) {
	store := openTestPiApprovalStore(t, filepath.Join(t.TempDir(), "state.db"))
	cwd := canonicalPiApprovalTestDir(t, t.TempDir())
	now := time.Now().UTC().Add(-time.Second)
	for _, id := range []string{"pitr_llm", "pitr_escalated"} {
		if err := store.RecordHistory("device-a", "session-a", cwd, protocol.PiApprovalHistoryItem{
			ID: id, SessionID: "session-a", Tool: protocol.PiApprovalToolBash, Command: "go test ./...",
			Status: protocol.PiApprovalStatusPending, RequestedAt: now.Format(time.RFC3339Nano),
		}); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.RecordReview("device-a", "pitr_llm", protocol.PiApprovalReviewAllow, "anthropic", "review-model", "balanced-v1", "Focused test command is relevant.", 1234, now.Add(time.Millisecond)); err != nil {
		t.Fatal(err)
	}
	if err := store.CompleteHistory("device-a", "pitr_llm", protocol.PiApprovalStatusSucceeded, "", now.Add(2*time.Millisecond)); err != nil {
		t.Fatal(err)
	}
	if err := store.RecordReview("device-a", "pitr_escalated", protocol.PiApprovalReviewEscalate, "anthropic", "review-model", "balanced-v1", "Command scope is ambiguous.", 2345, now.Add(time.Millisecond)); err != nil {
		t.Fatal(err)
	}
	if err := store.DecideHistory("device-a", "pitr_escalated", protocol.PiApprovalDecisionOnce, protocol.PiApprovalSourceUser, now.Add(2*time.Millisecond)); err != nil {
		t.Fatal(err)
	}
	if err := store.CompleteHistory("device-a", "pitr_escalated", protocol.PiApprovalStatusSucceeded, "", now.Add(3*time.Millisecond)); err != nil {
		t.Fatal(err)
	}
	history, err := store.ListHistory("device-a", "session-a", cwd, 0, 10)
	if err != nil || len(history.Items) != 2 {
		t.Fatalf("history = %+v, %v", history, err)
	}
	byID := map[string]protocol.PiApprovalHistoryItem{}
	for _, item := range history.Items {
		byID[item.ID] = item
	}
	if item := byID["pitr_llm"]; item.DecisionSource != protocol.PiApprovalSourceLLM || item.Decision != protocol.PiApprovalDecisionOnce || item.ReviewerOutcome != protocol.PiApprovalReviewAllow || item.ReviewerDurationMs != 1234 {
		t.Fatalf("LLM item = %+v", item)
	}
	if item := byID["pitr_escalated"]; item.DecisionSource != protocol.PiApprovalSourceUser || item.ReviewerOutcome != protocol.PiApprovalReviewEscalate || item.ProviderID != "anthropic" || item.ReviewerDurationMs != 2345 {
		t.Fatalf("escalated item = %+v", item)
	}
}

func TestPiApprovalStoreBalancedV2RejectIsInvalid(t *testing.T) {
	store := openTestPiApprovalStore(t, filepath.Join(t.TempDir(), "state.db"))
	cwd := canonicalPiApprovalTestDir(t, t.TempDir())
	now := time.Now().UTC()
	if err := store.RecordHistory("device-a", "session-a", cwd, protocol.PiApprovalHistoryItem{
		ID: "pitr_v2_reject", SessionID: "session-a", Tool: protocol.PiApprovalToolBash, Command: "rm -rf build",
		Status: protocol.PiApprovalStatusPending, RequestedAt: now.Format(time.RFC3339Nano),
	}); err != nil {
		t.Fatal(err)
	}
	if err := store.RecordReview("device-a", "pitr_v2_reject", protocol.PiApprovalReviewReject, "anthropic", "review-model", "balanced-v2", "Destructive command.", 10, now); err == nil {
		t.Fatal("balanced-v2 reviewer rejection was recorded")
	}
	history, err := store.ListHistory("device-a", "session-a", cwd, 0, 10)
	if err != nil || len(history.Items) != 1 {
		t.Fatalf("history = %+v, %v", history, err)
	}
	if item := history.Items[0]; item.Decision != "" || item.ReviewerOutcome != "" || item.Status != protocol.PiApprovalStatusPending {
		t.Fatalf("invalid rejection mutated history = %+v", item)
	}
}

func TestPiApprovalStoreExactMatchSurvivesReopen(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	cwd := canonicalPiApprovalTestDir(t, t.TempDir())
	otherCWD := canonicalPiApprovalTestDir(t, t.TempDir())
	store := openTestPiApprovalStore(t, path)
	if err := store.AllowSession("device-a", "session-a", cwd, "workspace-a", "bash", "go test ./..."); err != nil {
		t.Fatalf("allow: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}

	store = openTestPiApprovalStore(t, path)
	assertPiApprovalAllowed(t, store, "device-a", "session-a", cwd, "bash", "go test ./...", true)
	if allowed, err := store.IsAllowed("device-a", "session-a", cwd, "workspace-b", "bash", "go test ./..."); err != nil || allowed {
		t.Fatalf("replacement workspace inherited approval: allowed=%t err=%v", allowed, err)
	}
	for _, mismatch := range []struct {
		device, session, cwd, tool, scope string
	}{
		{"device-b", "session-a", cwd, "bash", "go test ./..."},
		{"device-a", "session-b", cwd, "bash", "go test ./..."},
		{"device-a", "session-a", otherCWD, "bash", "go test ./..."},
		{"device-a", "session-a", cwd, "read", "go test ./..."},
		{"device-a", "session-a", cwd, "bash", "go test ./... "},
	} {
		assertPiApprovalAllowed(t, store, mismatch.device, mismatch.session, mismatch.cwd, mismatch.tool, mismatch.scope, false)
	}
}

func TestPiApprovalStoreInvalidatesLegacyShellScopeDigest(t *testing.T) {
	store := openTestPiApprovalStore(t, filepath.Join(t.TempDir(), "state.db"))
	cwd := canonicalPiApprovalTestDir(t, t.TempDir())
	workspaceIdentity := "workspace-a"
	command := "go test ./..."
	workspaceDigest := sha256.Sum256([]byte(workspaceIdentity))
	legacyScopeDigest := sha256.Sum256([]byte(command))
	now := piApprovalTimestamp()

	if _, err := store.db.Exec(`
INSERT INTO pi_session_approval_rules_v2
  (device_id, native_session_id, canonical_cwd, workspace_digest, tool_kind, scope_digest, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		"device-a", "session-a", cwd, workspaceDigest[:], protocol.PiApprovalToolBash, legacyScopeDigest[:], now, now,
	); err != nil {
		t.Fatalf("insert legacy shell approval: %v", err)
	}

	assertPiApprovalAllowed(t, store, "device-a", "session-a", cwd, protocol.PiApprovalToolBash, command, false)
	if err := store.AllowSession("device-a", "session-a", cwd, workspaceIdentity, protocol.PiApprovalToolBash, command); err != nil {
		t.Fatalf("allow versioned shell approval: %v", err)
	}
	assertPiApprovalAllowed(t, store, "device-a", "session-a", cwd, protocol.PiApprovalToolBash, command, true)
}

func TestPiApprovalStoreInvalidatesRulesWithoutWorkspaceIdentity(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`
CREATE TABLE pi_session_approval_rules (
  device_id TEXT NOT NULL,
  native_session_id TEXT NOT NULL,
  canonical_cwd TEXT NOT NULL,
  tool_kind TEXT NOT NULL,
  scope_digest BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, native_session_id, canonical_cwd, tool_kind, scope_digest)
) WITHOUT ROWID;
INSERT INTO pi_session_approval_rules VALUES ('device-a', 'session-a', '/workspace', 'bash', zeroblob(32), 1, 1);`); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	store := openTestPiApprovalStore(t, path)
	defer store.Close()
	var count int
	if err := store.db.QueryRow(`SELECT COUNT(*) FROM pi_session_approval_rules_v2`).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("legacy approval count = %d, want 0", count)
	}
	if err := store.db.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'pi_session_approval_rules'`).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatal("legacy approval table remained readable after migration")
	}
}

func TestPiApprovalStoreInvalidatesV2RulesAfterLegacyRollback(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	cwd := canonicalPiApprovalTestDir(t, t.TempDir())
	store := openTestPiApprovalStore(t, path)
	if err := store.AllowSession("device-a", "session-a", cwd, "workspace-a", "bash", "go test ./..."); err != nil {
		t.Fatalf("allow: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}

	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE pi_session_approval_rules (
  device_id TEXT NOT NULL,
  native_session_id TEXT NOT NULL,
  canonical_cwd TEXT NOT NULL,
  tool_kind TEXT NOT NULL,
  scope_digest BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, native_session_id, canonical_cwd, tool_kind, scope_digest)
) WITHOUT ROWID`); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	store = openTestPiApprovalStore(t, path)
	defer store.Close()
	assertPiApprovalAllowed(t, store, "device-a", "session-a", cwd, "bash", "go test ./...", false)
}

func TestPiApprovalStoreConcurrentMigration(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE pi_session_approval_rules (
  device_id TEXT NOT NULL,
  native_session_id TEXT NOT NULL,
  canonical_cwd TEXT NOT NULL,
  tool_kind TEXT NOT NULL,
  scope_digest BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, native_session_id, canonical_cwd, tool_kind, scope_digest)
) WITHOUT ROWID`); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	start := make(chan struct{})
	errs := make(chan error, 2)
	for range 2 {
		go func() {
			<-start
			store, err := openPiApprovalStore(path)
			if err == nil {
				err = store.Close()
			}
			errs <- err
		}()
	}
	close(start)
	for range 2 {
		if err := <-errs; err != nil {
			t.Fatal(err)
		}
	}
}

func TestPiApprovalStoreDeleteAndClearSession(t *testing.T) {
	store := openTestPiApprovalStore(t, filepath.Join(t.TempDir(), "state.db"))
	cwd := canonicalPiApprovalTestDir(t, t.TempDir())
	for _, scope := range []string{"command one", "command two"} {
		if err := store.AllowSession("device-a", "session-a", cwd, "workspace-a", "bash", scope); err != nil {
			t.Fatalf("allow session-a: %v", err)
		}
	}
	if err := store.AllowSession("device-a", "session-b", cwd, "workspace-a", "bash", "command three"); err != nil {
		t.Fatalf("allow session-b: %v", err)
	}

	deleted, err := store.DeleteSession("device-a", "session-a", cwd)
	if err != nil {
		t.Fatalf("delete session: %v", err)
	}
	if deleted != 2 {
		t.Fatalf("deleted %d rules, want 2", deleted)
	}
	assertPiApprovalAllowed(t, store, "device-a", "session-a", cwd, "bash", "command one", false)
	assertPiApprovalAllowed(t, store, "device-a", "session-b", cwd, "bash", "command three", true)

	cleared, err := store.ClearSession("device-a", "session-b", cwd)
	if err != nil {
		t.Fatalf("clear session: %v", err)
	}
	if cleared != 1 {
		t.Fatalf("cleared %d rules, want 1", cleared)
	}
	cleared, err = store.ClearSession("device-a", "session-b", cwd)
	if err != nil || cleared != 0 {
		t.Fatalf("second clear = %d, %v; want 0, nil", cleared, err)
	}
}

func TestPiApprovalStorePrunesOtherDevices(t *testing.T) {
	store := openTestPiApprovalStore(t, filepath.Join(t.TempDir(), "state.db"))
	cwd := canonicalPiApprovalTestDir(t, t.TempDir())
	for _, device := range []string{"device-current", "device-old-a", "device-old-b"} {
		if err := store.AllowSession(device, "session-a", cwd, "workspace-a", "write", "/outside/file"); err != nil {
			t.Fatalf("allow %s: %v", device, err)
		}
	}

	pruned, err := store.PruneOtherDevices("device-current")
	if err != nil {
		t.Fatalf("prune: %v", err)
	}
	if pruned != 2 {
		t.Fatalf("pruned %d rules, want 2", pruned)
	}
	assertPiApprovalAllowed(t, store, "device-current", "session-a", cwd, "write", "/outside/file", true)
	assertPiApprovalAllowed(t, store, "device-old-a", "session-a", cwd, "write", "/outside/file", false)
}

func TestPiApprovalStoreRejectsInvalidAndCorruptInputs(t *testing.T) {
	store := openTestPiApprovalStore(t, filepath.Join(t.TempDir(), "state.db"))
	cwd := canonicalPiApprovalTestDir(t, t.TempDir())
	file := filepath.Join(t.TempDir(), "file")
	if err := os.WriteFile(file, []byte("x"), 0o600); err != nil {
		t.Fatalf("write test file: %v", err)
	}
	symlink := filepath.Join(t.TempDir(), "cwd-link")
	if err := os.Symlink(cwd, symlink); err != nil {
		t.Fatalf("create symlink: %v", err)
	}

	tests := []struct {
		name, device, session, cwd, tool, scope string
	}{
		{"empty device", "", "session-a", cwd, "bash", "true"},
		{"invalid device", "device/a", "session-a", cwd, "bash", "true"},
		{"invalid session", "device-a", "session a", cwd, "bash", "true"},
		{"long session", "device-a", strings.Repeat("a", maxPiApprovalIdentityBytes+1), cwd, "bash", "true"},
		{"relative cwd", "device-a", "session-a", ".", "bash", "true"},
		{"root cwd", "device-a", "session-a", filepath.VolumeName(cwd) + string(filepath.Separator), "bash", "true"},
		{"unclean cwd", "device-a", "session-a", cwd + string(filepath.Separator) + ".." + string(filepath.Separator) + filepath.Base(cwd), "bash", "true"},
		{"symlink cwd", "device-a", "session-a", symlink, "bash", "true"},
		{"missing cwd", "device-a", "session-a", filepath.Join(cwd, "missing"), "bash", "true"},
		{"file cwd", "device-a", "session-a", file, "bash", "true"},
		{"invalid tool", "device-a", "session-a", cwd, "shell", "true"},
		{"empty scope", "device-a", "session-a", cwd, "bash", ""},
		{"blank scope", "device-a", "session-a", cwd, "bash", " \t\n"},
		{"nul scope", "device-a", "session-a", cwd, "bash", "a\x00b"},
		{"invalid utf8 scope", "device-a", "session-a", cwd, "bash", string([]byte{0xff})},
		{"long scope", "device-a", "session-a", cwd, "bash", strings.Repeat("x", maxPiApprovalScopeBytes+1)},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if err := store.AllowSession(test.device, test.session, test.cwd, "workspace-a", test.tool, test.scope); err == nil {
				t.Fatal("AllowSession accepted invalid input")
			}
			allowed, err := store.IsAllowed(test.device, test.session, test.cwd, "workspace-a", test.tool, test.scope)
			if err == nil || allowed {
				t.Fatalf("IsAllowed = %v, %v; want false and error", allowed, err)
			}
		})
	}
	if err := store.AllowSession("device-a", "session-a", cwd, "", "bash", "true"); err == nil {
		t.Fatal("AllowSession accepted an empty workspace identity")
	}
	if _, err := store.DeleteSession("", "session-a", cwd); err == nil {
		t.Fatal("DeleteSession accepted invalid device")
	}
	if _, err := store.PruneOtherDevices(""); err == nil {
		t.Fatal("PruneOtherDevices accepted empty device")
	}

	var nilStore *PiApprovalStore
	if err := nilStore.AllowSession("device-a", "session-a", cwd, "workspace-a", "bash", "true"); err == nil {
		t.Fatal("nil store accepted write")
	}
	if allowed, err := nilStore.IsAllowed("device-a", "session-a", cwd, "workspace-a", "bash", "true"); err == nil || allowed {
		t.Fatalf("nil store check = %v, %v; want false and error", allowed, err)
	}
	if err := store.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	if err := store.AllowSession("device-a", "session-a", cwd, "workspace-a", "bash", "true"); err == nil {
		t.Fatal("closed store accepted write")
	}

	corruptPath := filepath.Join(t.TempDir(), "state.db")
	if err := os.WriteFile(corruptPath, []byte("not a sqlite database"), 0o600); err != nil {
		t.Fatalf("write corrupt database: %v", err)
	}
	if corruptStore, err := openPiApprovalStore(corruptPath); err == nil {
		_ = corruptStore.Close()
		t.Fatal("opened corrupt database")
	}
}

func TestPiApprovalStoreConcurrentAllowAndCheck(t *testing.T) {
	store := openTestPiApprovalStore(t, filepath.Join(t.TempDir(), "state.db"))
	cwd := canonicalPiApprovalTestDir(t, t.TempDir())
	const workers = 48
	errs := make(chan error, workers)
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			scope := fmt.Sprintf("command-%d", i)
			if err := store.AllowSession("device-a", "session-a", cwd, "workspace-a", "bash", scope); err != nil {
				errs <- fmt.Errorf("allow %d: %w", i, err)
				return
			}
			allowed, err := store.IsAllowed("device-a", "session-a", cwd, "workspace-a", "bash", scope)
			if err != nil {
				errs <- fmt.Errorf("check %d: %w", i, err)
			} else if !allowed {
				errs <- fmt.Errorf("check %d was not allowed", i)
			}
		}(i)
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Error(err)
	}
}

func TestPiApprovalStoreMigratesReviewerColumns(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE pi_approval_history_v1 (
  device_id TEXT NOT NULL, native_session_id TEXT NOT NULL, canonical_cwd TEXT NOT NULL,
  request_id TEXT NOT NULL, tool_kind TEXT NOT NULL, path TEXT NOT NULL DEFAULT '', command TEXT NOT NULL DEFAULT '',
  decision TEXT NOT NULL DEFAULT '', decision_source TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
  error_code TEXT NOT NULL DEFAULT '', requested_at INTEGER NOT NULL, decided_at INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL DEFAULT 0, finished_at INTEGER NOT NULL DEFAULT 0, provider_id TEXT NOT NULL DEFAULT '',
  model_id TEXT NOT NULL DEFAULT '', policy TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '',
  reviewer_outcome TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (device_id, request_id)
) WITHOUT ROWID`); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	store := openTestPiApprovalStore(t, path)
	rows, err := store.db.Query(`PRAGMA table_info(pi_approval_history_v1)`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	found := map[string]bool{}
	for rows.Next() {
		var cid, notNull, primaryKey int
		var name, columnType string
		var defaultValue any
		if err := rows.Scan(&cid, &name, &columnType, &notNull, &defaultValue, &primaryKey); err != nil {
			t.Fatal(err)
		}
		found[name] = true
	}
	for _, name := range []string{"reviewer_outcome", "reviewer_duration_ms"} {
		if !found[name] {
			t.Fatalf("%s column was not added", name)
		}
	}
}

func TestPiApprovalStoreMigrationIsIdempotentAndCoexists(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.db")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatalf("open seed database: %v", err)
	}
	if _, err := db.Exec(`CREATE TABLE opencode_serves (project_path TEXT PRIMARY KEY); INSERT INTO opencode_serves VALUES ('/kept');`); err != nil {
		t.Fatalf("seed opencode table: %v", err)
	}
	if err := db.Close(); err != nil {
		t.Fatalf("close seed database: %v", err)
	}

	store := openTestPiApprovalStore(t, path)
	if err := store.migrate(); err != nil {
		t.Fatalf("second migration: %v", err)
	}
	if err := store.Close(); err != nil {
		t.Fatalf("close first store: %v", err)
	}
	store = openTestPiApprovalStore(t, path)
	var kept string
	if err := store.db.QueryRow(`SELECT project_path FROM opencode_serves`).Scan(&kept); err != nil {
		t.Fatalf("read coexisting table: %v", err)
	}
	if kept != "/kept" {
		t.Fatalf("coexisting row = %q, want /kept", kept)
	}
	var tableCount int
	if err := store.db.QueryRow(`SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'pi_session_approval_rules_v2'`).Scan(&tableCount); err != nil {
		t.Fatalf("check migration table: %v", err)
	}
	if tableCount != 1 {
		t.Fatalf("approval table count = %d, want 1", tableCount)
	}
}

func TestPiApprovalStoreSecuresDirectoryAndDatabaseModes(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX modes are not supported on Windows")
	}
	dir := filepath.Join(t.TempDir(), "agent-config")
	if err := os.Mkdir(dir, 0o777); err != nil {
		t.Fatalf("create config directory: %v", err)
	}
	path := filepath.Join(dir, "state.db")
	store := openTestPiApprovalStore(t, path)

	dirInfo, err := os.Stat(dir)
	if err != nil {
		t.Fatalf("stat config directory: %v", err)
	}
	if got := dirInfo.Mode().Perm(); got != 0o700 {
		t.Fatalf("config directory mode = %o, want 700", got)
	}
	dbInfo, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat database: %v", err)
	}
	if got := dbInfo.Mode().Perm(); got != 0o600 {
		t.Fatalf("database mode = %o, want 600", got)
	}

	if err := store.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	if err := os.Chmod(dir, 0o755); err != nil {
		t.Fatalf("loosen config directory: %v", err)
	}
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatalf("loosen database: %v", err)
	}
	store = openTestPiApprovalStore(t, path)
	dirInfo, _ = os.Stat(dir)
	dbInfo, _ = os.Stat(path)
	if dirInfo.Mode().Perm() != 0o700 || dbInfo.Mode().Perm() != 0o600 {
		t.Fatalf("reopen modes = dir %o db %o, want 700/600", dirInfo.Mode().Perm(), dbInfo.Mode().Perm())
	}
}

func openTestPiApprovalStore(t *testing.T, path string) *PiApprovalStore {
	t.Helper()
	store, err := openPiApprovalStore(path)
	if err != nil {
		t.Fatalf("open pi approval store: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	return store
}

func canonicalPiApprovalTestDir(t *testing.T, path string) string {
	t.Helper()
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		t.Fatalf("canonicalize test directory: %v", err)
	}
	return filepath.Clean(resolved)
}

func assertPiApprovalAllowed(t *testing.T, store *PiApprovalStore, device, session, cwd, tool, scope string, want bool) {
	t.Helper()
	allowed, err := store.IsAllowed(device, session, cwd, "workspace-a", tool, scope)
	if err != nil {
		t.Fatalf("check approval: %v", err)
	}
	if allowed != want {
		t.Fatalf("allowed = %v, want %v for device=%q session=%q cwd=%q tool=%q", allowed, want, device, session, cwd, tool)
	}
}
