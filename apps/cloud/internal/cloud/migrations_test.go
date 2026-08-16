package cloud

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"

	_ "modernc.org/sqlite"
)

func TestCloudMigrationsCreateTables(t *testing.T) {
	db := openTestCloudDB(t)
	defer db.Close()

	if err := runCloudMigrations(context.Background(), db); err != nil {
		t.Fatalf("run migrations: %v", err)
	}

	for _, table := range []string{"devices", "auth_sessions", "users", "email_verifications", "registration_invites", "app_settings", "opencode_projects", "opencode_sessions", "pi_sessions", "resource_grants", "session_preferences", "session_preference_revisions", "notifications", "notification_revisions", "web_push_subscriptions", "prompt_watches", "prompt_watch_epochs", "push_outbox", "push_outbox_deliveries", "schema_migrations"} {
		if !testTableExists(t, db, table) {
			t.Fatalf("expected table %s to exist", table)
		}
	}

	if count := testMigrationCount(t, db); count != 24 {
		t.Fatalf("expected 24 applied migrations, got %d", count)
	}
	for _, index := range []string{"idx_session_preferences_project", "idx_session_preferences_session", "idx_notifications_user_created", "idx_notifications_user_unread", "idx_notifications_deleted_at", "idx_web_push_subscriptions_user", "idx_web_push_subscriptions_session", "idx_prompt_watches_confirmed_device", "idx_prompt_watches_user_unconfirmed", "idx_push_outbox_pending", "idx_push_outbox_subscription", "idx_push_outbox_notification", "idx_push_outbox_deliveries_outbox", "idx_prompt_watches_session", "idx_prompt_watches_user", "idx_push_outbox_state_updated", "idx_push_outbox_deliveries_created", "idx_push_outbox_subscription_session", "idx_push_outbox_pending_created", "idx_pi_sessions_device_id", "idx_pi_sessions_project_id", "idx_pi_sessions_native_id"} {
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

	if count := testMigrationCount(t, db); count != 24 {
		t.Fatalf("expected 24 applied migrations after rerun, got %d", count)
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
	if len(migrations) != 24 {
		t.Fatalf("expected 24 embedded migrations, got %d", len(migrations))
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
	if len(migrations) != 24 {
		t.Fatalf("expected 24 embedded migrations, got %d", len(migrations))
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

	var busyTimeout int
	if err := db.QueryRow("PRAGMA busy_timeout").Scan(&busyTimeout); err != nil {
		t.Fatalf("query busy_timeout: %v", err)
	}
	if busyTimeout != 5000 {
		t.Fatalf("expected busy_timeout 5000, got %d", busyTimeout)
	}

	var journalMode string
	if err := db.QueryRow("PRAGMA journal_mode").Scan(&journalMode); err != nil {
		t.Fatalf("query journal_mode: %v", err)
	}
	if journalMode != "wal" {
		t.Fatalf("expected journal_mode wal, got %q", journalMode)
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
