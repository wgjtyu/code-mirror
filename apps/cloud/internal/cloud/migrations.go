package cloud

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"embed"
	"encoding/hex"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"time"

	_ "modernc.org/sqlite"
)

//go:embed migrations/*.sql
var cloudMigrationFS embed.FS

type cloudMigration struct {
	Name string
	SQL  string
}

func openCloudDB(dbPath string) (*sql.DB, error) {
	if dbPath == "" {
		return nil, nil
	}
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o755); err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		return nil, err
	}
	if err := configureCloudDB(db); err != nil {
		_ = db.Close()
		return nil, err
	}
	if err := runCloudMigrations(context.Background(), db); err != nil {
		_ = db.Close()
		return nil, err
	}
	return db, nil
}

func configureCloudDB(db *sql.DB) error {
	if _, err := db.Exec("PRAGMA busy_timeout = 5000"); err != nil {
		return err
	}
	if _, err := db.Exec("PRAGMA journal_mode = WAL"); err != nil {
		return err
	}
	return nil
}

func runCloudMigrations(ctx context.Context, db *sql.DB) error {
	migrations, err := embeddedCloudMigrations()
	if err != nil {
		return err
	}
	return runCloudMigrationList(ctx, db, migrations)
}

func embeddedCloudMigrations() ([]cloudMigration, error) {
	paths, err := fs.Glob(cloudMigrationFS, "migrations/*.sql")
	if err != nil {
		return nil, err
	}
	sort.Strings(paths)
	migrations := make([]cloudMigration, 0, len(paths))
	for _, path := range paths {
		body, err := cloudMigrationFS.ReadFile(path)
		if err != nil {
			return nil, err
		}
		migrations = append(migrations, cloudMigration{Name: filepath.Base(path), SQL: string(body)})
	}
	return migrations, nil
}

func runCloudMigrationList(ctx context.Context, db *sql.DB, migrations []cloudMigration) error {
	if db == nil {
		return nil
	}
	if _, err := db.ExecContext(ctx, `
CREATE TABLE IF NOT EXISTS schema_migrations (
  name TEXT PRIMARY KEY,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL
)`); err != nil {
		return err
	}

	for _, migration := range migrations {
		checksum := migrationChecksum(migration.SQL)
		applied, err := cloudMigrationApplied(ctx, db, migration.Name, checksum)
		if err != nil {
			return err
		}
		if applied {
			continue
		}
		if err := applyCloudMigration(ctx, db, migration, checksum); err != nil {
			return err
		}
	}
	return nil
}

func cloudMigrationApplied(ctx context.Context, db *sql.DB, name string, checksum string) (bool, error) {
	var storedChecksum string
	err := db.QueryRowContext(ctx, "SELECT checksum FROM schema_migrations WHERE name = ?", name).Scan(&storedChecksum)
	if err == sql.ErrNoRows {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if storedChecksum != checksum {
		return false, fmt.Errorf("cloud migration %s checksum changed", name)
	}
	return true, nil
}

func applyCloudMigration(ctx context.Context, db *sql.DB, migration cloudMigration, checksum string) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, migration.SQL); err != nil {
		return fmt.Errorf("apply cloud migration %s: %w", migration.Name, err)
	}
	if _, err := tx.ExecContext(ctx,
		"INSERT INTO schema_migrations (name, checksum, applied_at) VALUES (?, ?, ?)",
		migration.Name,
		checksum,
		time.Now().UTC().Format(time.RFC3339Nano),
	); err != nil {
		return err
	}
	return tx.Commit()
}

func migrationChecksum(sqlText string) string {
	sum := sha256.Sum256([]byte(sqlText))
	return hex.EncodeToString(sum[:])
}
