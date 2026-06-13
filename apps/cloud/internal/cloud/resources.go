package cloud

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"path/filepath"
	"strings"
	"time"
)

type resourceStore struct {
	db *sql.DB
}

func newResourceStore(db *sql.DB) *resourceStore {
	return &resourceStore{db: db}
}

func (s *resourceStore) upsertProjects(ownerUserID string, deviceID string, body json.RawMessage) {
	if s == nil || s.db == nil || ownerUserID == "" || deviceID == "" || len(body) == 0 {
		return
	}
	var projects []struct {
		ID       string `json:"id"`
		Worktree string `json:"worktree"`
		VCS      string `json:"vcs"`
	}
	if err := json.Unmarshal(body, &projects); err != nil {
		return
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	for _, project := range projects {
		directory := cleanDirectory(project.Worktree)
		if directory == "" {
			continue
		}
		id := projectMetadataID(deviceID, directory)
		title := filepath.Base(directory)
		_, _ = s.db.Exec(`
INSERT INTO opencode_projects (id, device_id, owner_user_id, directory, opencode_project_id, title, vcs, created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(device_id, directory) DO UPDATE SET
  owner_user_id = excluded.owner_user_id,
  opencode_project_id = excluded.opencode_project_id,
  title = excluded.title,
  vcs = excluded.vcs,
  updated_at = excluded.updated_at`,
			id, deviceID, ownerUserID, directory, nullString(project.ID), title, nullString(project.VCS), now, now)
	}
}

func (s *resourceStore) upsertSessions(ownerUserID string, deviceID string, fallbackDirectory string, body json.RawMessage) {
	if s == nil || s.db == nil || ownerUserID == "" || deviceID == "" || len(body) == 0 {
		return
	}
	var sessions []sessionMetadata
	if err := json.Unmarshal(body, &sessions); err != nil {
		var session sessionMetadata
		if err := json.Unmarshal(body, &session); err != nil || session.ID == "" {
			return
		}
		sessions = []sessionMetadata{session}
	}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	for _, session := range sessions {
		if session.ID == "" {
			continue
		}
		directory := cleanDirectory(session.Directory)
		if directory == "" {
			directory = cleanDirectory(fallbackDirectory)
		}
		projectID := ""
		if directory != "" {
			projectID = projectMetadataID(deviceID, directory)
		}
		_, _ = s.db.Exec(`
INSERT INTO opencode_sessions (id, device_id, project_id, owner_user_id, directory, title, updated_at, seen_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
  device_id = excluded.device_id,
  project_id = excluded.project_id,
  owner_user_id = excluded.owner_user_id,
  directory = excluded.directory,
  title = excluded.title,
  updated_at = excluded.updated_at,
  seen_at = excluded.seen_at`,
			session.ID, deviceID, nullString(projectID), ownerUserID, nullString(directory), nullString(session.Title), nullString(session.UpdatedAt), now)
	}
}

type sessionMetadata struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	Directory string `json:"directory"`
	UpdatedAt string `json:"updatedAt"`
}

func projectMetadataID(deviceID string, directory string) string {
	sum := sha256.Sum256([]byte(deviceID + "\x00" + directory))
	return "projmeta_" + hex.EncodeToString(sum[:16])
}

func cleanDirectory(value string) string {
	return strings.TrimSpace(value)
}
