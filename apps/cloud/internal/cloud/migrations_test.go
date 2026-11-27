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

	for _, table := range []string{"devices", "auth_sessions", "users", "email_verifications", "registration_invites", "app_settings", "projects", "coding_sessions", "project_deletion_tombstones", "resource_grants", "session_preferences", "session_preference_revisions", "notifications", "notification_revisions", "web_push_subscriptions", "push_outbox", "push_outbox_deliveries", "serverchan_push_configs", "serverchan_push_outbox", "web_clients", "schema_migrations"} {
		if !testTableExists(t, db, table) {
			t.Fatalf("expected table %s to exist", table)
		}
	}

	if testTableExists(t, db, "pi_sessions") {
		t.Fatal("pi_sessions must be renamed to coding_sessions")
	}

	if count := testMigrationCount(t, db); count != 34 {
		t.Fatalf("expected 34 applied migrations, got %d", count)
	}
	for _, index := range []string{"idx_session_preferences_project", "idx_session_preferences_session", "idx_notifications_user_created", "idx_notifications_user_unread", "idx_notifications_deleted_at", "idx_web_push_subscriptions_user", "idx_web_push_subscriptions_session", "idx_push_outbox_pending", "idx_push_outbox_subscription", "idx_push_outbox_notification", "idx_push_outbox_deliveries_outbox", "idx_push_outbox_state_updated", "idx_push_outbox_deliveries_created", "idx_push_outbox_subscription_session", "idx_push_outbox_pending_created", "idx_projects_owner_user_id", "idx_projects_device_id", "idx_pi_sessions_device_id", "idx_pi_sessions_project_id", "idx_pi_sessions_native_id", "idx_serverchan_push_outbox_pending", "idx_serverchan_push_outbox_user", "idx_project_deletion_tombstones_device", "idx_web_clients_connected", "idx_web_push_subscriptions_client"} {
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

	if count := testMigrationCount(t, db); count != 34 {
		t.Fatalf("expected 34 applied migrations after rerun, got %d", count)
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

// TestOpenCloudDBReadThenWriteTransactionWaitsForWriter 验证先读后写的事务会在
// BEGIN 阶段等待写锁，而不是在写入时立即返回 SQLITE_BUSY。
func TestOpenCloudDBReadThenWriteTransactionWaitsForWriter(t *testing.T) {
	db, err := openCloudDB(filepath.Join(t.TempDir(), "code-mirror.db"))
	if err != nil {
		t.Fatalf("open cloud db: %v", err)
	}
	defer db.Close()
	db.SetMaxOpenConns(2)
	db.SetMaxIdleConns(2)

	ctx := context.Background()
	if _, err := db.ExecContext(ctx, `CREATE TABLE tx_probe (id INTEGER PRIMARY KEY, value TEXT)`); err != nil {
		t.Fatalf("create probe table: %v", err)
	}

	holder, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("begin holder transaction: %v", err)
	}
	if _, err := holder.ExecContext(ctx, `INSERT INTO tx_probe (value) VALUES ('holder')`); err != nil {
		t.Fatalf("insert holder row: %v", err)
	}
	released := make(chan struct{})
	go func() {
		// 给读后写事务留出进入等待的时间，再释放写锁。
		time.Sleep(200 * time.Millisecond)
		_ = holder.Commit()
		close(released)
	}()

	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("begin read-then-write transaction: %v", err)
	}
	defer tx.Rollback()
	var count int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM tx_probe`).Scan(&count); err != nil {
		t.Fatalf("read probe table: %v", err)
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO tx_probe (value) VALUES ('reader')`); err != nil {
		t.Fatalf("read-then-write transaction failed instead of waiting: %v", err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatalf("commit read-then-write transaction: %v", err)
	}
	<-released
}

// TestOpenCloudDBReadOnlyTransactionStaysDeferred 验证只读事务不会因为
// _txlock=immediate 而等待其他写事务。
func TestOpenCloudDBReadOnlyTransactionStaysDeferred(t *testing.T) {
	db, err := openCloudDB(filepath.Join(t.TempDir(), "code-mirror.db"))
	if err != nil {
		t.Fatalf("open cloud db: %v", err)
	}
	defer db.Close()
	db.SetMaxOpenConns(2)
	db.SetMaxIdleConns(2)

	ctx := context.Background()
	if _, err := db.ExecContext(ctx, `CREATE TABLE read_probe (id INTEGER PRIMARY KEY, value TEXT)`); err != nil {
		t.Fatalf("create probe table: %v", err)
	}

	holder, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("begin holder transaction: %v", err)
	}
	if _, err := holder.ExecContext(ctx, `INSERT INTO read_probe (value) VALUES ('holder')`); err != nil {
		t.Fatalf("insert holder row: %v", err)
	}

	start := time.Now()
	tx, err := db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		t.Fatalf("begin read-only transaction: %v", err)
	}
	var count int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM read_probe`).Scan(&count); err != nil {
		t.Fatalf("read probe table: %v", err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatalf("commit read-only transaction: %v", err)
	}
	if elapsed := time.Since(start); elapsed > 150*time.Millisecond {
		t.Fatalf("read-only transaction waited for the writer: %v", elapsed)
	}
	if err := holder.Commit(); err != nil {
		t.Fatalf("commit holder transaction: %v", err)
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
	valid := `INSERT INTO coding_sessions (id, device_id, project_id, owner_user_id, native_id, cwd, message_count, persisted, active, created_at, modified_at, seen_at) VALUES ('native_1', 'dev_1', 'proj_1', 'usr_1', 'native_1', '/workspace/app', 0, 0, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`
	if _, err := db.Exec(valid); err != nil {
		t.Fatalf("valid insert should succeed: %v", err)
	}
	if _, err := db.Exec(`INSERT INTO coding_sessions (id, device_id, project_id, owner_user_id, native_id, cwd, message_count, persisted, active, created_at, modified_at, seen_at) VALUES ('native_null_project', 'dev_1', NULL, 'usr_1', 'native_2', '/workspace/app', 0, 0, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`); err == nil {
		t.Fatal("null project_id should fail")
	}
	if _, err := db.Exec(`INSERT INTO coding_sessions (id, device_id, project_id, owner_user_id, native_id, cwd, message_count, persisted, active, created_at, modified_at, seen_at) VALUES ('native_neg_count', 'dev_1', 'proj_1', 'usr_1', 'native_3', '/workspace/app', -1, 0, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`); err == nil {
		t.Fatal("negative message_count should fail")
	}
	if _, err := db.Exec(`INSERT INTO coding_sessions (id, device_id, project_id, owner_user_id, native_id, cwd, message_count, persisted, active, created_at, modified_at, seen_at) VALUES ('native_bad_active', 'dev_1', 'proj_1', 'usr_1', 'native_4', '/workspace/app', 0, 0, 2, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`); err == nil {
		t.Fatal("active=2 should fail")
	}
	if _, err := db.Exec(`INSERT INTO coding_sessions (id, device_id, project_id, owner_user_id, native_id, cwd, message_count, persisted, active, created_at, modified_at, seen_at) VALUES ('native_valid2', 'dev_1', 'proj_1', 'usr_1', 'native_1', '/workspace/app', 0, 0, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`); err == nil {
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

// TestNativePiSessionIDMigration rewrites the retired pis_ HMAC session ids in
// pi_sessions and every dependent table, and leaves tombstones for sessions
// that were already deleted untouched because their native id is unknowable.
func TestNativePiSessionIDMigration(t *testing.T) {
	db := openTestCloudDB(t)
	defer db.Close()
	migrations, err := embeddedCloudMigrations()
	if err != nil {
		t.Fatal(err)
	}
	if len(migrations) != 34 {
		t.Fatalf("expected 34 migrations, got %d", len(migrations))
	}
	if err := runCloudMigrationList(context.Background(), db, migrations[:31]); err != nil {
		t.Fatal(err)
	}
	now := "2026-01-01T00:00:00Z"
	if _, err := db.Exec(`
INSERT INTO pi_sessions (id, device_id, project_id, owner_user_id, native_id, cwd, message_count, persisted, active, created_at, modified_at, seen_at)
VALUES ('pis_old_a', 'dev_1', 'proj_1', 'usr_1', 'native_a', '/work', 0, 0, 1, ?, ?, ?),
       ('pis_old_b', 'dev_1', 'proj_1', 'usr_1', 'native_b', '/work', 0, 0, 1, ?, ?, ?);
INSERT INTO resource_grants (id, resource_type, resource_id, user_id, role, created_at) VALUES ('grant_1', 'session', 'pis_old_a', 'usr_2', 'viewer', ?);
INSERT INTO session_preferences (user_id, device_id, session_id, project_id, state, state_changed_at, updated_at) VALUES ('usr_1', 'dev_1', 'pis_old_a', 'proj_1', 'starred', ?, ?);
INSERT INTO notifications (id, user_id, source_key, kind, title, message, session_id, created_revision, created_at) VALUES ('notif_1', 'usr_1', 'task:pi-notify:dev_1:pis_old_a:epoch:1', 'success', 't', 'm', 'pis_old_a', 1, ?);
INSERT INTO session_deletion_tombstones (session_id, device_id, deleted_by_user_id, deleted_at) VALUES ('pis_old_b', 'dev_1', 'usr_1', ?), ('pis_deleted', 'dev_1', 'usr_1', ?)`,
		now, now, now, now, now, now, now, now, now, now, now); err != nil {
		t.Fatal(err)
	}
	if err := runCloudMigrationList(context.Background(), db, migrations[31:]); err != nil {
		t.Fatal(err)
	}
	var sessionIDs string
	if err := db.QueryRow(`SELECT group_concat(id, ',') FROM (SELECT id FROM coding_sessions ORDER BY id)`).Scan(&sessionIDs); err != nil || sessionIDs != "native_a,native_b" {
		t.Fatalf("coding_sessions ids = %q, err=%v", sessionIDs, err)
	}
	var grantID, preferenceID, notificationSession, sourceKey string
	if err := db.QueryRow(`SELECT resource_id FROM resource_grants WHERE id = 'grant_1'`).Scan(&grantID); err != nil || grantID != "native_a" {
		t.Fatalf("grant resource_id = %q, err=%v", grantID, err)
	}
	if err := db.QueryRow(`SELECT session_id FROM session_preferences WHERE user_id = 'usr_1'`).Scan(&preferenceID); err != nil || preferenceID != "native_a" {
		t.Fatalf("preference session_id = %q, err=%v", preferenceID, err)
	}
	if err := db.QueryRow(`SELECT session_id, source_key FROM notifications WHERE id = 'notif_1'`).Scan(&notificationSession, &sourceKey); err != nil || notificationSession != "native_a" || sourceKey != "task:pi-notify:dev_1:native_a:epoch:1" {
		t.Fatalf("notification = (%q, %q), err=%v", notificationSession, sourceKey, err)
	}
	var tombstoneIDs string
	if err := db.QueryRow(`SELECT group_concat(session_id, ',') FROM (SELECT session_id FROM session_deletion_tombstones ORDER BY session_id)`).Scan(&tombstoneIDs); err != nil || tombstoneIDs != "native_b,pis_deleted" {
		t.Fatalf("tombstone ids = %q, err=%v", tombstoneIDs, err)
	}
}
