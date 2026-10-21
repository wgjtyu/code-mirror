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
	"strconv"
	"strings"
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
	db, err := sql.Open("sqlite", cloudSQLiteDSN(dbPath))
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

// cloudSQLiteBusyTimeoutMS 是单条连接等待写锁的最长时间。
const cloudSQLiteBusyTimeoutMS = 5000

// cloudSQLiteDSN 把 busy_timeout 和写事务锁模式放进 DSN。PRAGMA 是连接级
// 设置，只在打开数据库时执行一次只会影响连接池里的那一条连接；连接池后续
// 新建的连接仍为 0，并发写入会立刻返回 SQLITE_BUSY。DSN 参数由驱动在每次
// 建立连接时应用。
// _txlock=immediate 让写事务在 BEGIN 时获取写锁。默认的 deferred 事务如果
// 先读后写，遇到其他写事务会立即返回 SQLITE_BUSY，busy_timeout 不会生效。
func cloudSQLiteDSN(dbPath string) string {
	separator := "?"
	if strings.Contains(dbPath, "?") {
		separator = "&"
	}
	return dbPath + separator +
		"_pragma=busy_timeout(" + strconv.Itoa(cloudSQLiteBusyTimeoutMS) + ")" +
		"&_txlock=immediate"
}

func configureCloudDB(db *sql.DB) error {
	// journal_mode 是数据库文件里的持久设置，执行一次即可。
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
