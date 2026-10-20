package cloud

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"
	"time"

	_ "modernc.org/sqlite"
)

func TestCloudMigrationsCreateTables(t *testing.T) {
	db := openTestCloudDB(t)
	defer db.Close()

	if err := runCloudMigrations(context.Background(), db); err != nil {
		t.Fatalf("run migrations: %v", err)
	}

	for _, table := range []string{"devices", "auth_sessions", "users", "email_verifications", "registration_invites", "app_settings", "opencode_projects", "opencode_sessions", "pi_sessions", "project_deletion_tombstones", "resource_grants", "session_preferences", "session_preference_revisions", "notifications", "notification_revisions", "web_push_subscriptions", "prompt_watches", "prompt_watch_epochs", "push_outbox", "push_outbox_deliveries", "serverchan_push_configs", "serverchan_push_outbox", "schema_migrations"} {
		if !testTableExists(t, db, table) {
			t.Fatalf("expected table %s to exist", table)
		}
	}

	if count := testMigrationCount(t, db); count != 29 {
		t.Fatalf("expected 29 applied migrations, got %d", count)
	}
	for _, index := range []string{"idx_session_preferences_project", "idx_session_preferences_session", "idx_notifications_user_created", "idx_notifications_user_unread", "idx_notifications_deleted_at", "idx_web_push_subscriptions_user", "idx_web_push_subscriptions_session", "idx_prompt_watches_confirmed_device", "idx_prompt_watches_user_unconfirmed", "idx_prompt_watches_backend_device", "idx_push_outbox_pending", "idx_push_outbox_subscription", "idx_push_outbox_notification", "idx_push_outbox_deliveries_outbox", "idx_prompt_watches_session", "idx_prompt_watches_user", "idx_push_outbox_state_updated", "idx_push_outbox_deliveries_created", "idx_push_outbox_subscription_session", "idx_push_outbox_pending_created", "idx_pi_sessions_device_id", "idx_pi_sessions_project_id", "idx_pi_sessions_native_id", "idx_serverchan_push_outbox_pending", "idx_serverchan_push_outbox_user", "idx_project_deletion_tombstones_device"} {
		if !testIndexExists(t, db, index) {
			t.Fatalf("expected index %s to exist", index)
		}
	}
}

func TestCloudMigrationsAreIdempotent(t *testing.T) {
	db := openTestCloudDB(t)
	defer db.Close()

	if err := runCloudMigrations(context.Background(), db); err != nil {
		t.Fatalf("run migrations: %v", err)
	}
	if err := runCloudMigrations(context.Background(), db); err != nil {
		t.Fatalf("run migrations again: %v", err)
	}

	if count := testMigrationCount(t, db); count != 29 {
		t.Fatalf("expected 29 applied migrations after rerun, got %d", count)
	}
}

func TestSessionPreferenceOrphanRepairMigration(t *testing.T) {
	db := openTestCloudDB(t)
	defer db.Close()
	migrations, err := embeddedCloudMigrations()
	if err != nil {
		t.Fatal(err)
	}
	if err := runCloudMigrationList(context.Background(), db, migrations[:15]); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO session_preferences (user_id, device_id, session_id, project_id, state, state_changed_at, updated_at) VALUES ('user', 'missing', 'session', 'project', 'starred', 'now', 'now'); INSERT INTO session_preference_revisions (user_id, device_id, project_id, revision, updated_at) VALUES ('user', 'missing', 'project', 1, 'now')`); err != nil {
		t.Fatal(err)
	}
	if err := runCloudMigrationList(context.Background(), db, migrations[15:]); err != nil {
		t.Fatal(err)
	}
	for _, table := range []string{"session_preferences", "session_preference_revisions"} {
		var count int
		if err := db.QueryRow("SELECT COUNT(*) FROM " + table).Scan(&count); err != nil || count != 0 {
			t.Fatalf("orphan rows remain in %s: %d, %v", table, count, err)
		}
	}
}

func TestSessionParentColumnMigrationLeavesLegacyRowsUnknown(t *testing.T) {
	db := openTestCloudDB(t)
	defer db.Close()
	migrations, err := embeddedCloudMigrations()
	if err != nil {
		t.Fatal(err)
	}
	if err := runCloudMigrationList(context.Background(), db, migrations[:14]); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO opencode_sessions (id, device_id, owner_user_id, seen_at) VALUES ('pre_015', 'device', 'user', 'now')`); err != nil {
		t.Fatal(err)
	}
	if err := runCloudMigrationList(context.Background(), db, migrations[14:15]); err != nil {
		t.Fatal(err)
	}
	var parent sql.NullString
	if err := db.QueryRow(`SELECT parent_id FROM opencode_sessions WHERE id = 'pre_015'`).Scan(&parent); err != nil {
		t.Fatal(err)
	}
	if parent.Valid {
		t.Fatalf("migration 015 promoted a legacy row to root: %#v", parent)
	}
	store := newResourceStore(db, "test")
	row, err := store.sessionByID("pre_015")
	if err != nil {
		t.Fatal(err)
	}
	if row.ParentState != "unknown" {
		t.Fatalf("legacy row parent state = %q, want unknown", row.ParentState)
	}
}

func TestFixOpencodeMetadataOwnerMigration(t *testing.T) {
	db := openTestCloudDB(t)
	defer db.Close()

	migrations, err := embeddedCloudMigrations()
	if err != nil {
		t.Fatalf("load embedded migrations: %v", err)
	}
	if len(migrations) != 29 {
		t.Fatalf("expected 29 embedded migrations, got %d", len(migrations))
	}
	if err := runCloudMigrationList(context.Background(), db, migrations[:11]); err != nil {
		t.Fatalf("run base migrations: %v", err)
	}

	_, err = db.Exec(`
INSERT INTO users (id, username, password_hash, role, email, disabled, created_at, updated_at) VALUES
  ('usr_owner', 'owner', 'hash', 'admin', 'owner@example.com', 0, '2026-06-14T00:00:00Z', '2026-06-14T00:00:00Z'),
  ('usr_shared', 'shared', 'hash', 'member', 'shared@example.com', 0, '2026-06-14T00:00:00Z', '2026-06-14T00:00:00Z');
INSERT INTO devices (id, name, token, owner_user_id, revoked, created_at) VALUES
  ('dev_owned', 'Owned Mac', 'token', 'usr_owner', 0, '2026-06-14T00:00:00Z'),
  ('dev_legacy', 'Legacy Mac', 'token', '', 0, '2026-06-14T00:00:00Z');
INSERT INTO opencode_projects (id, device_id, owner_user_id, directory, opencode_project_id, title, vcs, created_at, updated_at) VALUES
  ('proj_dirty', 'dev_owned', 'usr_shared', '/workspace/app', 'proj_raw', 'app', 'git', '2026-06-14T00:00:00Z', '2026-06-14T00:00:00Z'),
  ('proj_clean', 'dev_owned', 'usr_owner', '/workspace/clean', 'proj_clean_raw', 'clean', 'git', '2026-06-14T00:00:00Z', '2026-06-14T00:00:00Z'),
  ('proj_legacy', 'dev_legacy', 'usr_shared', '/workspace/legacy', 'proj_legacy_raw', 'legacy', 'git', '2026-06-14T00:00:00Z', '2026-06-14T00:00:00Z');
INSERT INTO opencode_sessions (id, device_id, project_id, owner_user_id, directory, title, updated_at, seen_at) VALUES
  ('ses_dirty', 'dev_owned', 'proj_dirty', 'usr_shared', '/workspace/app', 'dirty', '2026-06-14T00:00:00Z', '2026-06-14T00:00:00Z'),
  ('ses_clean', 'dev_owned', 'proj_clean', 'usr_owner', '/workspace/clean', 'clean', '2026-06-14T00:00:00Z', '2026-06-14T00:00:00Z'),
  ('ses_legacy', 'dev_legacy', 'proj_legacy', 'usr_shared', '/workspace/legacy', 'legacy', '2026-06-14T00:00:00Z', '2026-06-14T00:00:00Z');`)
	if err != nil {
		t.Fatalf("seed dirty metadata: %v", err)
	}

	if err := runCloudMigrationList(context.Background(), db, migrations[11:12]); err != nil {
		t.Fatalf("run owner fix migration: %v", err)
	}

	assertOwner := func(table string, id string, want string) {
		t.Helper()
		var got string
		if err := db.QueryRow("SELECT owner_user_id FROM "+table+" WHERE id = ?", id).Scan(&got); err != nil {
			t.Fatalf("query %s owner for %s: %v", table, id, err)
		}
		if got != want {
			t.Fatalf("expected %s owner for %s to be %q, got %q", table, id, want, got)
		}
	}
	assertOwner("opencode_projects", "proj_dirty", "usr_owner")
	assertOwner("opencode_projects", "proj_clean", "usr_owner")
	assertOwner("opencode_projects", "proj_legacy", "usr_shared")
	assertOwner("opencode_sessions", "ses_dirty", "usr_owner")
	assertOwner("opencode_sessions", "ses_clean", "usr_owner")
	assertOwner("opencode_sessions", "ses_legacy", "usr_shared")
}

func TestPushActivityMigrationAddsDurableState(t *testing.T) {
	db := openTestCloudDB(t)
	defer db.Close()
	migrations, err := embeddedCloudMigrations()
	if err != nil {
		t.Fatal(err)
	}
	if err := runCloudMigrationList(context.Background(), db, migrations[:19]); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO web_push_subscriptions (id, user_id, auth_session_token, endpoint, endpoint_prefix, p256dh_key, auth_key, created_at, updated_at) VALUES ('pushsub_pre020', 'usr_1', 'ses_1', 'https://push.example.com/sub/pre020', 'https://push.example.com', 'p256', 'auth', 'now', 'now')`); err != nil {
		t.Fatal(err)
	}
	if err := runCloudMigrationList(context.Background(), db, migrations[19:20]); err != nil {
		t.Fatal(err)
	}
	// The pre-existing row starts at zero with no activity timestamp.
	var accepted int
	var lastActivity sql.NullString
	if err := db.QueryRow(`SELECT accepted_since_last_activity, last_activity_at FROM web_push_subscriptions WHERE id = 'pushsub_pre020'`).Scan(&accepted, &lastActivity); err != nil {
		t.Fatal(err)
	}
	if accepted != 0 {
		t.Fatalf("legacy row accepted count = %d, want 0", accepted)
	}
	if lastActivity.Valid {
		t.Fatalf("legacy row last_activity_at = %q, want NULL", lastActivity.String)
	}
	// The CHECK constraint bounds the accepted-since-activity count to 0..3.
	for _, value := range []int{-1, 4, 5} {
		if _, err := db.Exec(`UPDATE web_push_subscriptions SET accepted_since_last_activity = ? WHERE id = 'pushsub_pre020'`, value); err == nil {
			t.Fatalf("CHECK constraint accepted count %d", value)
		}
	}
	for _, value := range []int{0, 1, 3} {
		if _, err := db.Exec(`UPDATE web_push_subscriptions SET accepted_since_last_activity = ? WHERE id = 'pushsub_pre020'`, value); err != nil {
			t.Fatalf("CHECK constraint rejected count %d: %v", value, err)
		}
	}
}

func TestPromptWatchSessionTitleMigrationDefaultsLegacyWatchesEmpty(t *testing.T) {
	db := openTestCloudDB(t)
	defer db.Close()
	migrations, err := embeddedCloudMigrations()
	if err != nil {
		t.Fatal(err)
	}
	if err := runCloudMigrationList(context.Background(), db, migrations[:20]); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO prompt_watches (id, user_id, auth_session_token, device_id, project_id, session_id, opencode_session_id, confirmed, created_at, expires_at, source_key) VALUES ('watch_pre021', 'usr_1', 'ses_1', 'dev_1', '/workspace/app', 'ses_id', 'ses_id', 1, 'now', 'now', 'task:watch_pre021')`); err != nil {
		t.Fatal(err)
	}
	if err := runCloudMigrationList(context.Background(), db, migrations[20:21]); err != nil {
		t.Fatal(err)
	}
	var title string
	if err := db.QueryRow(`SELECT session_title FROM prompt_watches WHERE id = 'watch_pre021'`).Scan(&title); err != nil {
		t.Fatal(err)
	}
	if title != "" {
		t.Fatalf("legacy watch session_title = %q, want empty snapshot", title)
	}
	// The column is NOT NULL with a default, so inserts without it stay empty
	// and the legacy default remains reachable through the schema.
	if _, err := db.Exec(`INSERT INTO prompt_watches (id, user_id, auth_session_token, device_id, project_id, session_id, opencode_session_id, confirmed, created_at, expires_at, source_key) VALUES ('watch_post021', 'usr_1', 'ses_1', 'dev_1', '/workspace/app', 'ses_2', 'ses_2', 1, 'now', 'now', 'task:watch_post021')`); err != nil {
		t.Fatal(err)
	}
	var defaultTitle string
	if err := db.QueryRow(`SELECT session_title FROM prompt_watches WHERE id = 'watch_post021'`).Scan(&defaultTitle); err != nil || defaultTitle != "" {
		t.Fatalf("post-migration insert session_title = %q, err=%v", defaultTitle, err)
	}
	// A NULL assignment is rejected by the NOT NULL constraint.
	if _, err := db.Exec(`UPDATE prompt_watches SET session_title = NULL WHERE id = 'watch_post021'`); err == nil {
		t.Fatal("NOT NULL constraint accepted a NULL session_title")
	}
}

func TestPiPromptWatchMigrationDefaultsLegacyRows(t *testing.T) {
	db := openTestCloudDB(t)
	defer db.Close()
	migrations, err := embeddedCloudMigrations()
	if err != nil {
		t.Fatal(err)
	}
	if err := runCloudMigrationList(context.Background(), db, migrations[:25]); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO prompt_watches (id, user_id, auth_session_token, device_id, project_id, session_id, opencode_session_id, confirmed, created_at, expires_at, source_key) VALUES ('watch_pre026', 'usr_1', 'ses_1', 'dev_1', '/workspace/app', 'ses_id', 'ses_id', 1, 'now', 'later', 'task:watch_pre026')`); err != nil {
		t.Fatal(err)
	}
	if err := runCloudMigrationList(context.Background(), db, migrations[25:26]); err != nil {
		t.Fatal(err)
	}
	var backend, runtimePath string
	var runObserved, idleObserved int
	if err := db.QueryRow(`SELECT backend_kind, runtime_project_path, run_observed, idle_observed FROM prompt_watches WHERE id = 'watch_pre026'`).Scan(&backend, &runtimePath, &runObserved, &idleObserved); err != nil {
		t.Fatal(err)
	}
	if backend != "opencode" || runtimePath != "" || runObserved != 0 || idleObserved != 0 {
		t.Fatalf("legacy watch defaults = backend %q path %q run %d idle %d", backend, runtimePath, runObserved, idleObserved)
	}
	if _, err := db.Exec(`INSERT INTO prompt_watches (id, user_id, auth_session_token, device_id, project_id, session_id, opencode_session_id, confirmed, created_at, expires_at, source_key, backend_kind) VALUES ('watch_bad026', 'usr_1', 'ses_1', 'dev_1', '/workspace/app', 'ses_bad', 'ses_bad', 1, 'now', 'later', 'task:watch_bad026', 'hybrid')`); err == nil {
		t.Fatal("invalid prompt watch backend accepted")
	}
}

func TestCloudMigrationsRejectChecksumDrift(t *testing.T) {
	db := openTestCloudDB(t)
	defer db.Close()
	migrations := []cloudMigration{{Name: "001_test.sql", SQL: "CREATE TABLE test_migration (id TEXT);"}}
	if err := runCloudMigrationList(context.Background(), db, migrations); err != nil {
		t.Fatalf("run migration: %v", err)
	}
	migrations[0].SQL = "CREATE TABLE test_migration (id TEXT, name TEXT);"
	if err := runCloudMigrationList(context.Background(), db, migrations); err == nil {
		t.Fatal("expected checksum drift error")
	}
}

func TestDeviceBackendKindMigrationDefaultsLegacyRows(t *testing.T) {
	db := openTestCloudDB(t)
	defer db.Close()
	migrations, err := embeddedCloudMigrations()
	if err != nil {
		t.Fatal(err)
	}
	if len(migrations) != 29 {
		t.Fatalf("expected 29 embedded migrations, got %d", len(migrations))
	}

	if err := runCloudMigrationList(context.Background(), db, migrations[:22]); err != nil {
		t.Fatalf("run pre-023 migrations: %v", err)
	}
	if _, err := db.Exec(`INSERT INTO devices (id, name, token, owner_user_id, revoked, created_at) VALUES ('dev_legacy', 'Legacy Mac', 'token', '', 0, '2026-06-14T00:00:00Z')`); err != nil {
		t.Fatalf("insert legacy device: %v", err)
	}

	if err := runCloudMigrationList(context.Background(), db, migrations[22:23]); err != nil {
		t.Fatalf("run migration 023: %v", err)
	}

	var backendKind string
	if err := db.QueryRow(`SELECT backend_kind FROM devices WHERE id = 'dev_legacy'`).Scan(&backendKind); err != nil {
		t.Fatalf("query backend_kind: %v", err)
	}
	if backendKind != "opencode" {
		t.Fatalf("legacy row backend_kind = %q, want opencode", backendKind)
	}

	if _, err := db.Exec(`INSERT INTO devices (id, name, token, owner_user_id, backend_kind, revoked, created_at) VALUES ('dev_bad', 'Bad', 'token', '', 'bogus', 0, '2026-06-14T00:00:00Z')`); err == nil {
		t.Fatal("expected CHECK constraint to reject invalid backend_kind")
	}
}

func TestOpenCloudDBConfiguresSQLitePragmas(t *testing.T) {
	db, err := openCloudDB(filepath.Join(t.TempDir(), "code-mirror.db"))
	if err != nil {
		t.Fatalf("open cloud db: %v", err)
	}
	defer db.Close()

	// 关闭空闲连接，强制下面的查询使用连接池新建的连接，验证 busy_timeout
	// 不只作用于打开数据库时使用的那一条连接。
	db.SetMaxIdleConns(0)

	var busyTimeout int
	if err := db.QueryRow("PRAGMA busy_timeout").Scan(&busyTimeout); err != nil {
		t.Fatalf("query busy_timeout: %v", err)
	}
	if busyTimeout != cloudSQLiteBusyTimeoutMS {
		t.Fatalf("expected busy_timeout %d, got %d", cloudSQLiteBusyTimeoutMS, busyTimeout)
	}

	var journalMode string
	if err := db.QueryRow("PRAGMA journal_mode").Scan(&journalMode); err != nil {
		t.Fatalf("query journal_mode: %v", err)
	}
	if journalMode != "wal" {
		t.Fatalf("expected journal_mode wal, got %q", journalMode)
	}
}

// TestOpenCloudDBWaitsForConcurrentWriter 验证并发写入会在 busy_timeout 内
// 等待写锁，而不是立刻返回 SQLITE_BUSY。
func TestOpenCloudDBWaitsForConcurrentWriter(t *testing.T) {
	db, err := openCloudDB(filepath.Join(t.TempDir(), "code-mirror.db"))
	if err != nil {
		t.Fatalf("open cloud db: %v", err)
	}
	defer db.Close()
	db.SetMaxOpenConns(2)
	db.SetMaxIdleConns(2)

	ctx := context.Background()
	if _, err := db.ExecContext(ctx, `CREATE TABLE busy_probe (id INTEGER PRIMARY KEY, value TEXT)`); err != nil {
		t.Fatalf("create probe table: %v", err)
	}

	writer, err := db.Conn(ctx)
	if err != nil {
		t.Fatalf("reserve writer connection: %v", err)
	}
	defer writer.Close()
	if _, err := writer.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
		t.Fatalf("begin write transaction: %v", err)
	}

	inserted := make(chan error, 1)
	go func() {
		_, err := db.ExecContext(ctx, `INSERT INTO busy_probe (value) VALUES ('waiter')`)
		inserted <- err
	}()

	// 让第二个连接先进入等待，再释放写锁。
	time.Sleep(200 * time.Millisecond)
	if _, err := writer.ExecContext(ctx, "ROLLBACK"); err != nil {
		t.Fatalf("release write transaction: %v", err)
	}

	select {
	case err := <-inserted:
		if err != nil {
			t.Fatalf("concurrent writer failed instead of waiting for the lock: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("concurrent writer did not finish after the lock was released")
	}
}

func openTestCloudDB(t *testing.T) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "code-mirror.db"))
	if err != nil {
		t.Fatalf("open test db: %v", err)
	}
	return db
}

func testTableExists(t *testing.T, db *sql.DB, table string) bool {
	t.Helper()
	var name string
	err := db.QueryRow("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", table).Scan(&name)
	if err == sql.ErrNoRows {
		return false
	}
	if err != nil {
		t.Fatalf("query table %s: %v", table, err)
	}
	return name == table
}

func testMigrationCount(t *testing.T, db *sql.DB) int {
	t.Helper()
	var count int
	if err := db.QueryRow("SELECT COUNT(*) FROM schema_migrations").Scan(&count); err != nil {
		t.Fatalf("count migrations: %v", err)
	}
	return count
}

func testIndexExists(t *testing.T, db *sql.DB, index string) bool {
	t.Helper()
	var name string
	err := db.QueryRow("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?", index).Scan(&name)
	if err == sql.ErrNoRows {
		return false
	}
	if err != nil {
		t.Fatalf("query index %s: %v", index, err)
	}
	return name == index
}

func TestPiSessionMigrationConstraints(t *testing.T) {
	db := openTestCloudDB(t)
	defer db.Close()
	if err := runCloudMigrations(context.Background(), db); err != nil {
		t.Fatalf("run migrations: %v", err)
	}
	valid := `INSERT INTO pi_sessions (id, device_id, project_id, owner_user_id, native_id, cwd, message_count, persisted, active, created_at, modified_at, seen_at) VALUES ('pis_valid', 'dev_1', 'proj_1', 'usr_1', 'native_1', '/workspace/app', 0, 0, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`
	if _, err := db.Exec(valid); err != nil {
		t.Fatalf("valid insert should succeed: %v", err)
	}
	if _, err := db.Exec(`INSERT INTO pi_sessions (id, device_id, project_id, owner_user_id, native_id, cwd, message_count, persisted, active, created_at, modified_at, seen_at) VALUES ('pis_null_project', 'dev_1', NULL, 'usr_1', 'native_2', '/workspace/app', 0, 0, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`); err == nil {
		t.Fatal("null project_id should fail")
	}
	if _, err := db.Exec(`INSERT INTO pi_sessions (id, device_id, project_id, owner_user_id, native_id, cwd, message_count, persisted, active, created_at, modified_at, seen_at) VALUES ('pis_neg_count', 'dev_1', 'proj_1', 'usr_1', 'native_3', '/workspace/app', -1, 0, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`); err == nil {
		t.Fatal("negative message_count should fail")
	}
	if _, err := db.Exec(`INSERT INTO pi_sessions (id, device_id, project_id, owner_user_id, native_id, cwd, message_count, persisted, active, created_at, modified_at, seen_at) VALUES ('pis_bad_active', 'dev_1', 'proj_1', 'usr_1', 'native_4', '/workspace/app', 0, 0, 2, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`); err == nil {
		t.Fatal("active=2 should fail")
	}
	if _, err := db.Exec(`INSERT INTO pi_sessions (id, device_id, project_id, owner_user_id, native_id, cwd, message_count, persisted, active, created_at, modified_at, seen_at) VALUES ('pis_valid2', 'dev_1', 'proj_1', 'usr_1', 'native_1', '/workspace/app', 0, 0, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`); err == nil {
		t.Fatal("duplicate (device_id, cwd, native_id) should fail")
	}
}

// TestHybridBackendMigrationPreservesSeededData constructs and applies
// migrations through 024, seeds opencode and pi devices, projects with
// non-derived IDs, opencode sessions, pi_sessions and resource grants, then
// applies 025 and verifies every row/ID/grant/session is preserved, project
// backend is backfilled correctly, indexes/constraints are restored, same-cwd
// hybrid backend rows are possible afterward, and invalid backend/provenance is
// rejected (req #5).
func TestHybridBackendMigrationPreservesSeededData(t *testing.T) {
	db := openTestCloudDB(t)
	defer db.Close()
	migrations, err := embeddedCloudMigrations()
	if err != nil {
		t.Fatal(err)
	}
	if len(migrations) != 29 {
		t.Fatalf("expected 29 embedded migrations, got %d", len(migrations))
	}

	// Apply migrations through 024 (index 23, 0-based).
	if err := runCloudMigrationList(context.Background(), db, migrations[:24]); err != nil {
		t.Fatalf("run pre-025 migrations: %v", err)
	}

	// Seed opencode and pi devices (pre-025 devices table has no backend_kind
	// column yet; migration 023 added it as DEFAULT 'opencode').
	seedDevices := `
INSERT INTO users (id, username, password_hash, role, email, disabled, created_at, updated_at) VALUES
  ('usr_owner', 'owner', 'hash', 'admin', 'owner@example.com', 0, '2026-06-14T00:00:00Z', '2026-06-14T00:00:00Z'),
  ('usr_viewer', 'viewer', 'hash', 'member', 'viewer@example.com', 0, '2026-06-14T00:00:00Z', '2026-06-14T00:00:00Z');
INSERT INTO devices (id, name, token, owner_user_id, backend_kind, revoked, created_at) VALUES
  ('dev_oc', 'OC Box', 'tok_oc', 'usr_owner', 'opencode', 0, '2026-06-14T00:00:00Z'),
  ('dev_pi', 'Pi Box', 'tok_pi', 'usr_owner', 'pi', 0, '2026-06-14T00:00:00Z');
INSERT INTO opencode_projects (id, device_id, owner_user_id, directory, opencode_project_id, title, vcs, created_at, updated_at) VALUES
  ('projmeta_oc_manual', 'dev_oc', 'usr_owner', '/workspace/oc-app', 'raw_oc', 'oc-app', 'git', '2026-06-14T00:00:00Z', '2026-06-14T00:00:00Z'),
  ('projmeta_pi_manual', 'dev_pi', 'usr_owner', '/workspace/pi-app', 'raw_pi', 'pi-app', 'git', '2026-06-14T00:00:00Z', '2026-06-14T00:00:00Z');
INSERT INTO opencode_sessions (id, device_id, project_id, owner_user_id, directory, title, updated_at, seen_at) VALUES
  ('ses_oc_1', 'dev_oc', 'projmeta_oc_manual', 'usr_owner', '/workspace/oc-app', 'OC Session', '2026-06-14T00:00:00Z', '2026-06-14T00:00:00Z');
INSERT INTO pi_sessions (id, device_id, project_id, owner_user_id, native_id, cwd, message_count, persisted, active, created_at, modified_at, seen_at) VALUES
  ('pis_pi_1', 'dev_pi', 'projmeta_pi_manual', 'usr_owner', 'native_pi_1', '/workspace/pi-app', 3, 1, 1, '2026-06-14T00:00:00Z', '2026-06-14T00:00:00Z', '2026-06-14T00:00:00Z');
INSERT INTO resource_grants (id, resource_type, resource_id, user_id, role, created_by, created_at) VALUES
  ('grant_oc_proj', 'project', 'projmeta_oc_manual', 'usr_viewer', 'viewer', 'usr_owner', '2026-06-14T00:00:00Z'),
  ('grant_pi_sess', 'session', 'pis_pi_1', 'usr_viewer', 'operator', 'usr_owner', '2026-06-14T00:00:00Z');`
	if _, err := db.Exec(seedDevices); err != nil {
		t.Fatalf("seed pre-025 data: %v", err)
	}

	// Capture pre-025 row counts/IDs to verify preservation.
	type before struct {
		devices    map[string]string // id -> backendKind
		projects   map[string]string // id -> directory
		ocSessions map[string]string // id -> projectID
		piSessions map[string]string // id -> projectID
		grants     map[string]string // id -> resourceID
	}
	readBefore := func() before {
		b := before{
			devices:    map[string]string{},
			projects:   map[string]string{},
			ocSessions: map[string]string{},
			piSessions: map[string]string{},
			grants:     map[string]string{},
		}
		rows, err := db.Query("SELECT id, backend_kind FROM devices")
		if err != nil {
			t.Fatalf("read devices: %v", err)
		}
		for rows.Next() {
			var id, bk string
			if err := rows.Scan(&id, &bk); err != nil {
				rows.Close()
				t.Fatalf("scan device: %v", err)
			}
			b.devices[id] = bk
		}
		rows.Close()
		rows, err = db.Query("SELECT id, directory FROM opencode_projects")
		if err != nil {
			t.Fatalf("read projects: %v", err)
		}
		for rows.Next() {
			var id, dir string
			if err := rows.Scan(&id, &dir); err != nil {
				rows.Close()
				t.Fatalf("scan project: %v", err)
			}
			b.projects[id] = dir
		}
		rows.Close()
		rows, err = db.Query("SELECT id, project_id FROM opencode_sessions")
		if err != nil {
			t.Fatalf("read oc sessions: %v", err)
		}
		for rows.Next() {
			var id, pid string
			if err := rows.Scan(&id, &pid); err != nil {
				rows.Close()
				t.Fatalf("scan oc session: %v", err)
			}
			b.ocSessions[id] = pid
		}
		rows.Close()
		rows, err = db.Query("SELECT id, project_id FROM pi_sessions")
		if err != nil {
			t.Fatalf("read pi sessions: %v", err)
		}
		for rows.Next() {
			var id, pid string
			if err := rows.Scan(&id, &pid); err != nil {
				rows.Close()
				t.Fatalf("scan pi session: %v", err)
			}
			b.piSessions[id] = pid
		}
		rows.Close()
		rows, err = db.Query("SELECT id, resource_id FROM resource_grants")
		if err != nil {
			t.Fatalf("read grants: %v", err)
		}
		for rows.Next() {
			var id, rid string
			if err := rows.Scan(&id, &rid); err != nil {
				rows.Close()
				t.Fatalf("scan grant: %v", err)
			}
			b.grants[id] = rid
		}
		rows.Close()
		return b
	}
	b := readBefore()

	// Apply migration 025.
	if err := runCloudMigrationList(context.Background(), db, migrations[24:25]); err != nil {
		t.Fatalf("run migration 025: %v", err)
	}

	// Verify migration count.
	if count := testMigrationCount(t, db); count != 25 {
		t.Fatalf("expected 25 applied migrations after 025, got %d", count)
	}

	// Every device preserved with correct backend_kind.
	for id, wantBK := range b.devices {
		var got string
		if err := db.QueryRow("SELECT backend_kind FROM devices WHERE id = ?", id).Scan(&got); err != nil {
			t.Fatalf("device %s missing after 025: %v", id, err)
		}
		if got != wantBK {
			t.Fatalf("device %s backend_kind = %q, want %q", id, got, wantBK)
		}
	}

	// Devices table now admits hybrid.
	if _, err := db.Exec(`INSERT INTO devices (id, name, token, owner_user_id, backend_kind, revoked, created_at) VALUES ('dev_hyb', 'Hyb Box', 'tok_hyb', 'usr_owner', 'hybrid', 0, '2026-06-14T00:00:00Z')`); err != nil {
		t.Fatalf("insert hybrid device after 025: %v", err)
	}
	// Invalid backend_kind rejected.
	if _, err := db.Exec(`INSERT INTO devices (id, name, token, owner_user_id, backend_kind, revoked, created_at) VALUES ('dev_bad', 'Bad Box', 'tok_bad', 'usr_owner', 'bogus', 0, '2026-06-14T00:00:00Z')`); err == nil {
		t.Fatal("invalid backend_kind should be rejected after 025")
	}

	// Every project preserved with correct (non-derived) ID and directory.
	for id, wantDir := range b.projects {
		var gotDir, gotBK string
		if err := db.QueryRow("SELECT directory, backend_kind FROM opencode_projects WHERE id = ?", id).Scan(&gotDir, &gotBK); err != nil {
			t.Fatalf("project %s missing after 025: %v", id, err)
		}
		if gotDir != wantDir {
			t.Fatalf("project %s directory = %q, want %q", id, gotDir, wantDir)
		}
		// Backfill: opencode device -> opencode, pi device -> pi.
		if id == "projmeta_oc_manual" && gotBK != "opencode" {
			t.Fatalf("project %s backend_kind = %q, want opencode (backfill)", id, gotBK)
		}
		if id == "projmeta_pi_manual" && gotBK != "pi" {
			t.Fatalf("project %s backend_kind = %q, want pi (backfill)", id, gotBK)
		}
	}

	// Same-cwd hybrid backend rows possible afterward: same directory, two rows.
	if _, err := db.Exec(`INSERT INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, created_at, updated_at) VALUES ('projmeta_hyb_oc', 'dev_hyb', 'opencode', 'usr_owner', '/workspace/hyb-app', '2026-06-14T00:00:00Z', '2026-06-14T00:00:00Z')`); err != nil {
		t.Fatalf("insert hybrid oc project: %v", err)
	}
	if _, err := db.Exec(`INSERT INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, created_at, updated_at) VALUES ('projmeta_hyb_pi', 'dev_hyb', 'pi', 'usr_owner', '/workspace/hyb-app', '2026-06-14T00:00:00Z', '2026-06-14T00:00:00Z')`); err != nil {
		t.Fatalf("insert hybrid pi project (same cwd): %v", err)
	}
	// Duplicate (device_id, backend_kind, directory) rejected.
	if _, err := db.Exec(`INSERT INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, created_at, updated_at) VALUES ('projmeta_hyb_dup', 'dev_hyb', 'opencode', 'usr_owner', '/workspace/hyb-app', '2026-06-14T00:00:00Z', '2026-06-14T00:00:00Z')`); err == nil {
		t.Fatal("duplicate (device_id, backend_kind, directory) should be rejected after 025")
	}
	// Invalid project backend_kind (hybrid is a device capability, not project provenance).
	if _, err := db.Exec(`INSERT INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, created_at, updated_at) VALUES ('projmeta_hyb_bad', 'dev_hyb', 'hybrid', 'usr_owner', '/workspace/other', '2026-06-14T00:00:00Z', '2026-06-14T00:00:00Z')`); err == nil {
		t.Fatal("project backend_kind=hybrid should be rejected after 025")
	}

	// OpenCode sessions preserved.
	for id, wantPID := range b.ocSessions {
		var gotPID string
		if err := db.QueryRow("SELECT project_id FROM opencode_sessions WHERE id = ?", id).Scan(&gotPID); err != nil {
			t.Fatalf("oc session %s missing after 025: %v", id, err)
		}
		if gotPID != wantPID {
			t.Fatalf("oc session %s project_id = %q, want %q", id, gotPID, wantPID)
		}
	}

	// Pi sessions preserved.
	for id, wantPID := range b.piSessions {
		var gotPID string
		if err := db.QueryRow("SELECT project_id FROM pi_sessions WHERE id = ?", id).Scan(&gotPID); err != nil {
			t.Fatalf("pi session %s missing after 025: %v", id, err)
		}
		if gotPID != wantPID {
			t.Fatalf("pi session %s project_id = %q, want %q", id, gotPID, wantPID)
		}
	}

	// Resource grants preserved.
	for id, wantRID := range b.grants {
		var gotRID string
		if err := db.QueryRow("SELECT resource_id FROM resource_grants WHERE id = ?", id).Scan(&gotRID); err != nil {
			t.Fatalf("grant %s missing after 025: %v", id, err)
		}
		if gotRID != wantRID {
			t.Fatalf("grant %s resource_id = %q, want %q", id, gotRID, wantRID)
		}
	}

	// Indexes/constraints restored.
	for _, index := range []string{"idx_opencode_projects_owner_user_id", "idx_opencode_projects_device_id", "idx_devices_owner_user_id"} {
		if !testIndexExists(t, db, index) {
			t.Fatalf("expected index %s to exist after 025", index)
		}
	}
}
