package agent

import (
	"database/sql"
	"os"
	"path/filepath"
	"time"

	_ "modernc.org/sqlite"
)

type OpencodeServeStore struct {
	db *sql.DB
}

type persistedOpencodeServe struct {
	ProjectPath string
	Host        string
	Port        int
	PID         int
	StartedAt   time.Time
	UpdatedAt   time.Time
}

func OpenOpencodeServeStore() (*OpencodeServeStore, error) {
	path, err := StateDBPath()
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, err
	}
	store := &OpencodeServeStore{db: db}
	if err := store.migrate(); err != nil {
		_ = db.Close()
		return nil, err
	}
	return store, nil
}

func StateDBPath() (string, error) {
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "code-mirror-agent", "state.db"), nil
}

func (s *OpencodeServeStore) Close() error {
	if s == nil || s.db == nil {
		return nil
	}
	return s.db.Close()
}

func (s *OpencodeServeStore) migrate() error {
	_, err := s.db.Exec(`
CREATE TABLE IF NOT EXISTS opencode_serves (
  project_path TEXT PRIMARY KEY,
  host TEXT NOT NULL,
  port INTEGER NOT NULL,
  base_url TEXT NOT NULL,
  pid INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_opencode_serves_host_port ON opencode_serves(host, port);
`)
	return err
}

func (s *OpencodeServeStore) list() ([]persistedOpencodeServe, error) {
	rows, err := s.db.Query("SELECT project_path, host, port, pid, started_at, updated_at FROM opencode_serves ORDER BY started_at")
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var serves []persistedOpencodeServe
	for rows.Next() {
		var serve persistedOpencodeServe
		var startedAtText, updatedAtText string
		if err := rows.Scan(&serve.ProjectPath, &serve.Host, &serve.Port, &serve.PID, &startedAtText, &updatedAtText); err != nil {
			return nil, err
		}
		serve.StartedAt, _ = time.Parse(time.RFC3339Nano, startedAtText)
		serve.UpdatedAt, _ = time.Parse(time.RFC3339Nano, updatedAtText)
		serves = append(serves, serve)
	}
	return serves, rows.Err()
}

func (s *OpencodeServeStore) upsert(serve persistedOpencodeServe) error {
	now := time.Now().UTC()
	startedAt := serve.StartedAt
	if startedAt.IsZero() {
		startedAt = now
	}
	_, err := s.db.Exec(`
INSERT INTO opencode_serves (project_path, host, port, base_url, pid, started_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(project_path) DO UPDATE SET
  host = excluded.host,
  port = excluded.port,
  base_url = excluded.base_url,
  pid = excluded.pid,
  updated_at = excluded.updated_at`,
		serve.ProjectPath,
		serve.Host,
		serve.Port,
		((&ProjectInstance{ProjectPath: serve.ProjectPath, Host: serve.Host, Port: serve.Port}).BaseURL()),
		serve.PID,
		startedAt.Format(time.RFC3339Nano),
		now.Format(time.RFC3339Nano),
	)
	return err
}

func (s *OpencodeServeStore) delete(projectPath string) error {
	_, err := s.db.Exec("DELETE FROM opencode_serves WHERE project_path = ?", projectPath)
	return err
}

func (s *OpencodeServeStore) deleteAll() error {
	_, err := s.db.Exec("DELETE FROM opencode_serves")
	return err
}
