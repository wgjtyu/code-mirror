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

	for _, table := range []string{"devices", "auth_sessions", "users", "email_verifications", "registration_invites", "app_settings", "opencode_projects", "opencode_sessions", "resource_grants", "schema_migrations"} {
		if !testTableExists(t, db, table) {
			t.Fatalf("expected table %s to exist", table)
		}
	}

	if count := testMigrationCount(t, db); count != 11 {
		t.Fatalf("expected 11 applied migrations, got %d", count)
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

	if count := testMigrationCount(t, db); count != 11 {
		t.Fatalf("expected 11 applied migrations after rerun, got %d", count)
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
