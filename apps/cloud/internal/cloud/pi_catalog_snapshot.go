package cloud

import (
	"context"
	"sort"
	"strings"
	"time"

	"code-mirror/packages/protocol"
)

// piCatalogSnapshot 是设备最近一次推送的完整 Pi 会话索引。
// Cloud 用它组装项目目录，不再为每次目录请求经隧道读取设备（ADR-0113）。
type piCatalogSnapshot struct {
	Epoch     string
	Sequence  uint64
	AppliedAt time.Time
	Refs      []protocol.PiSessionStatusIndexRef
}

type piCatalogRowFallback struct {
	title      string
	createdAt  string
	modifiedAt string
}

// piCatalogMaxAge 限制快照可以替代实时读取的时间。桥接在订阅建立和内容变化
// 时都会推送，超过这个时间说明推送链路可能已经中断，回退到隧道读取。
const piCatalogMaxAge = 2 * time.Minute

func (s *Server) storePiCatalogSnapshot(deviceID string, event protocol.PiSessionStatusIndexEvent) {
	if s == nil || deviceID == "" || len(event.Refs) > protocol.MaxPiStatusIndexEntries {
		return
	}
	refs := make([]protocol.PiSessionStatusIndexRef, len(event.Refs))
	copy(refs, event.Refs)
	s.piCatalogMu.Lock()
	defer s.piCatalogMu.Unlock()
	if s.piCatalog == nil {
		s.piCatalog = map[string]piCatalogSnapshot{}
	}
	if previous, ok := s.piCatalog[deviceID]; ok && previous.Epoch == event.Epoch && previous.Sequence >= event.Sequence {
		return
	}
	s.piCatalog[deviceID] = piCatalogSnapshot{
		Epoch:     event.Epoch,
		Sequence:  event.Sequence,
		AppliedAt: time.Now().UTC(),
		Refs:      refs,
	}
}

func (s *Server) clearPiCatalogSnapshot(deviceID string) {
	if s == nil || deviceID == "" {
		return
	}
	s.piCatalogMu.Lock()
	defer s.piCatalogMu.Unlock()
	delete(s.piCatalog, deviceID)
}

func (s *Server) cachedPiCatalogSnapshot(deviceID string) (piCatalogSnapshot, bool) {
	if s == nil || deviceID == "" {
		return piCatalogSnapshot{}, false
	}
	s.piCatalogMu.RLock()
	snapshot, ok := s.piCatalog[deviceID]
	s.piCatalogMu.RUnlock()
	if !ok || time.Since(snapshot.AppliedAt) > piCatalogMaxAge {
		return piCatalogSnapshot{}, false
	}
	return snapshot, true
}

// applyPiCatalogIndex 把推送的会话索引落库，并更新设备快照。
// 已存在的行只更新标题和时间戳：active、message_count 等字段由实时读取维护，
// 推送不覆盖它们。新行沿用索引补建逻辑，删除墓碑仍然阻止重建。
func (s *Server) applyPiCatalogIndex(deviceID string, event protocol.PiSessionStatusIndexEvent, scope piInteractionScope) {
	if s == nil || s.resources == nil || s.resources.db == nil || deviceID == "" {
		return
	}
	s.storePiCatalogSnapshot(deviceID, event)
	deviceBackend := string(s.devices.backendKind(deviceID))
	ownerUserID := s.devices.ownerUserID(deviceID)
	if ownerUserID == "" {
		return
	}
	now := time.Now().UTC()
	for _, ref := range event.Refs {
		project, ok := s.piCatalogProject(deviceID, deviceBackend, ownerUserID, ref.Cwd, scope)
		if !ok {
			continue
		}
		// 状态索引可能来自旧版 bridge，或来自索引扫描完成前的首次推送。
		// 缺少标题或时间时保留已落库的值，不能用空值和当前时间覆盖。
		title := strings.TrimSpace(ref.Title)
		modified := now
		modifiedText := ""
		if ref.ModifiedAt != "" {
			if parsed, err := time.Parse(time.RFC3339Nano, ref.ModifiedAt); err == nil {
				modified = parsed
				modifiedText = modified.Format(time.RFC3339Nano)
			}
		}
		if _, err := s.resources.db.Exec(`
UPDATE pi_sessions SET
  title = CASE WHEN ? <> '' THEN ? ELSE title END,
  modified_at = CASE WHEN ? <> '' THEN ? ELSE modified_at END,
  seen_at = ?
WHERE device_id = ? AND cwd = ? AND native_id = ?`,
			title, title, modifiedText, modifiedText, now.Format(time.RFC3339Nano),
			deviceID, ref.Cwd, ref.SessionID); err != nil {
			continue
		}
		var existing int
		if err := s.resources.db.QueryRow(`SELECT 1 FROM pi_sessions WHERE device_id = ? AND cwd = ? AND native_id = ?`,
			deviceID, ref.Cwd, ref.SessionID).Scan(&existing); err == nil {
			continue
		}
		created := now
		createdAuthoritative := false
		if ref.CreatedAt != "" {
			if parsed, err := time.Parse(time.RFC3339Nano, ref.CreatedAt); err == nil {
				created = parsed
				createdAuthoritative = true
			}
		}
		insertTitle := title
		if insertTitle == "" {
			insertTitle = "Pi session"
		}
		_ = s.upsertPiSession(&piSessionRow{
			ID:                     PiSessionID(deviceID, ref.Cwd, ref.SessionID, s.resources.hmacSecret),
			DeviceID:               deviceID,
			ProjectID:              project.ID,
			OwnerUserID:            ownerUserID,
			NativeID:               ref.SessionID,
			Cwd:                    ref.Cwd,
			Title:                  insertTitle,
			Active:                 true,
			CreatedAt:              created,
			CreatedAtAuthoritative: createdAuthoritative,
			ModifiedAt:             modified,
			SeenAt:                 now,
		})
	}
}

// piCatalogProject 复用索引补建时的项目与授权判断。
func (s *Server) piCatalogProject(deviceID string, deviceBackend string, ownerUserID string, cwd string, scope piInteractionScope) (projectResource, bool) {
	project, err := s.resources.projectByDirectory(deviceID, deviceBackend, string(protocol.BackendKindPi), cwd)
	if err != nil {
		if !scope.FullDevice {
			return projectResource{}, false
		}
		projectID := s.resources.projectMetadataID(deviceID, deviceBackend, string(protocol.BackendKindPi), cwd)
		if err := s.resources.upsertPiProjectBatch(context.Background(), ownerUserID, deviceID, []projectMetadata{{ID: projectID, Worktree: cwd}}); err != nil {
			return projectResource{}, false
		}
		project, err = s.resources.projectByDirectory(deviceID, deviceBackend, string(protocol.BackendKindPi), cwd)
		if err != nil {
			return projectResource{}, false
		}
	}
	if project.OwnerUserID != ownerUserID || (!scope.FullDevice && !scope.ProjectIDs[project.ID]) {
		return projectResource{}, false
	}
	return project, true
}

// piCatalogCards 从设备快照组装某个项目的目录卡片。
// 返回 false 表示没有可用快照，调用方应回退到隧道读取。
func (s *Server) piCatalogCards(deviceID string, project projectResource) ([]protocol.SessionCatalogCard, string, bool) {
	snapshot, ok := s.cachedPiCatalogSnapshot(deviceID)
	if !ok {
		return nil, "", false
	}
	directory := cleanDirectory(project.Directory)
	// 快照来自状态索引，可能缺少标题或时间；用已落库的会话行补齐，
	// 避免目录卡片显示 “Untitled session” 或把快照时间当成最后活动时间。
	fallbacks := map[string]piCatalogRowFallback{}
	if s.resources != nil && s.resources.db != nil {
		rows, err := s.resources.db.Query(`
SELECT cwd, native_id, COALESCE(title, ''), COALESCE(created_at, ''), COALESCE(modified_at, '')
FROM pi_sessions WHERE device_id = ? AND project_id = ?`, deviceID, project.ID)
		if err == nil {
			defer rows.Close()
			for rows.Next() {
				var cwd, nativeID string
				var fallback piCatalogRowFallback
				if rows.Scan(&cwd, &nativeID, &fallback.title, &fallback.createdAt, &fallback.modifiedAt) == nil {
					fallbacks[cleanDirectory(cwd)+"\x00"+nativeID] = fallback
				}
			}
		}
	}
	cards := make([]protocol.SessionCatalogCard, 0)
	for _, ref := range snapshot.Refs {
		if cleanDirectory(ref.Cwd) != directory {
			continue
		}
		fallback := fallbacks[directory+"\x00"+ref.SessionID]
		title := strings.TrimSpace(ref.Title)
		if title == "" {
			title = strings.TrimSpace(fallback.title)
		}
		if title == "" {
			title = "Pi session"
		}
		modifiedText := ref.ModifiedAt
		if modifiedText == "" {
			modifiedText = fallback.modifiedAt
		}
		updated := snapshot.AppliedAt
		if modifiedText != "" {
			if parsed, err := time.Parse(time.RFC3339Nano, modifiedText); err == nil {
				updated = parsed
			}
		}
		createdText := ref.CreatedAt
		if createdText == "" {
			createdText = fallback.createdAt
		}
		created := updated
		if createdText != "" {
			if parsed, err := time.Parse(time.RFC3339Nano, createdText); err == nil {
				created = parsed
			}
		}
		cards = append(cards, protocol.SessionCatalogCard{
			ID:               PiSessionID(deviceID, ref.Cwd, ref.SessionID, s.resources.hmacSecret),
			Title:            title,
			Directory:        "pi-project:" + project.ID,
			ProjectID:        project.ID,
			CreatedAt:        created.Format(time.RFC3339Nano),
			UpdatedAt:        updated.Format(time.RFC3339Nano),
			LastActivityAt:   updated.Format(time.RFC3339Nano),
			LastActivityTime: updated.UnixMilli(),
		})
	}
	sort.SliceStable(cards, func(i, j int) bool {
		if cards[i].LastActivityTime != cards[j].LastActivityTime {
			return cards[i].LastActivityTime > cards[j].LastActivityTime
		}
		if cards[i].Title != cards[j].Title {
			return cards[i].Title < cards[j].Title
		}
		return cards[i].ID < cards[j].ID
	})
	return cards, sessionCatalogPublicRevision(cards), true
}
