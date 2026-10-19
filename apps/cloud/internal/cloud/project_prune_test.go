package cloud

import (
	"context"
	"testing"

	"code-mirror/packages/protocol"
)

func openProjectPruneStore(t *testing.T) (*resourceStore, *testing.T) {
	t.Helper()
	db := openTestCloudDB(t)
	t.Cleanup(func() { db.Close() })
	if err := runCloudMigrations(t.Context(), db); err != nil {
		t.Fatal(err)
	}
	return newResourceStore(db, "test"), t
}

func mustUpsertProjects(t *testing.T, store *resourceStore, deviceID string, body string) {
	t.Helper()
	store.upsertProjects("user", deviceID, string(protocol.BackendKindOpencode), []byte(body))
}

func projectDirectories(t *testing.T, store *resourceStore, deviceID string) map[string]string {
	t.Helper()
	rows, err := store.listProjects()
	if err != nil {
		t.Fatal(err)
	}
	found := map[string]string{}
	for _, row := range rows {
		if row.DeviceID == deviceID {
			found[row.Directory] = row.ID
		}
	}
	return found
}

func TestPruneProjectsRemovesRowsMissingFromCatalog(t *testing.T) {
	store, _ := openProjectPruneStore(t)
	ctx := context.Background()
	mustUpsertProjects(t, store, "dev_1", `[
		{"id":"p_app","worktree":"/app"},
		{"id":"p_agents","worktree":"/Users/ztyu/.agents"},
		{"id":"p_root","worktree":"/"}
	]`)

	// 手工补一条会话和一条项目授权，验证清理项目行不会连带删除它们。
	staleID := store.projectMetadataID("dev_1", string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), "/Users/ztyu/.agents")
	if _, err := store.db.Exec(`INSERT INTO opencode_sessions (id, device_id, project_id, owner_user_id, directory, seen_at) VALUES ('ses_stale', 'dev_1', ?, 'user', '/Users/ztyu/.agents', 'now')`, staleID); err != nil {
		t.Fatal(err)
	}
	if _, err := store.db.Exec(`INSERT INTO resource_grants (id, resource_type, resource_id, user_id, role, created_at) VALUES ('grant_stale', 'project', ?, 'user', 'owner', 'now')`, staleID); err != nil {
		t.Fatal(err)
	}

	store.pruneProjectsFromCatalog(ctx, "dev_1", []byte(`[{"id":"p_app","worktree":"/app"}]`))

	remaining := projectDirectories(t, store, "dev_1")
	if len(remaining) != 1 || remaining["/app"] == "" {
		t.Fatalf("remaining projects = %#v, want only /app", remaining)
	}

	var sessionProject string
	if err := store.db.QueryRow(`SELECT COALESCE(project_id, '') FROM opencode_sessions WHERE id = 'ses_stale'`).Scan(&sessionProject); err != nil {
		t.Fatal(err)
	}
	if sessionProject != staleID {
		t.Fatalf("session project = %q, want %q", sessionProject, staleID)
	}
	var grantCount int
	if err := store.db.QueryRow(`SELECT COUNT(*) FROM resource_grants WHERE id = 'grant_stale'`).Scan(&grantCount); err != nil {
		t.Fatal(err)
	}
	if grantCount != 1 {
		t.Fatalf("project grant was removed")
	}

	// 目录重新出现时 upsert 写回同一个项目 id，会话因此自动重新关联。
	mustUpsertProjects(t, store, "dev_1", `[{"id":"p_agents","worktree":"/Users/ztyu/.agents"}]`)
	restored := projectDirectories(t, store, "dev_1")
	if restored["/Users/ztyu/.agents"] != staleID {
		t.Fatalf("restored id = %q, want %q", restored["/Users/ztyu/.agents"], staleID)
	}
}

func TestPruneProjectsIgnoresEmptyOrMalformedCatalog(t *testing.T) {
	store, _ := openProjectPruneStore(t)
	ctx := context.Background()
	mustUpsertProjects(t, store, "dev_1", `[{"id":"p_app","worktree":"/app"}]`)

	for _, body := range []string{`[]`, `null`, `{"projects":[]}`, `not-json`, ``} {
		store.pruneProjectsFromCatalog(ctx, "dev_1", []byte(body))
		if _, ok := projectDirectories(t, store, "dev_1")["/app"]; !ok {
			t.Fatalf("body %q removed a project that is still listed", body)
		}
	}
}

func TestPruneProjectsScopesDeviceAndBackend(t *testing.T) {
	store, _ := openProjectPruneStore(t)
	ctx := context.Background()
	mustUpsertProjects(t, store, "dev_1", `[{"id":"p_a","worktree":"/app"}]`)
	mustUpsertProjects(t, store, "dev_2", `[{"id":"p_b","worktree":"/app"}]`)

	// 同设备上的 Pi 项目不属于 OpenCode 目录，不能被清理。
	piID := store.projectMetadataID("dev_1", string(protocol.BackendKindHybrid), string(protocol.BackendKindPi), "pi-project:proj_1")
	if _, err := store.db.Exec(`INSERT INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, title, created_at, updated_at)
VALUES (?, 'dev_1', 'pi', 'user', 'pi-project:proj_1', 'Pi', 'now', 'now')`, piID); err != nil {
		t.Fatal(err)
	}

	store.pruneProjectsFromCatalog(ctx, "dev_1", []byte(`[{"id":"p_other","worktree":"/other"}]`))

	if _, ok := projectDirectories(t, store, "dev_1")["/app"]; ok {
		t.Fatalf("stale opencode project on dev_1 survived")
	}
	if _, ok := projectDirectories(t, store, "dev_2")["/app"]; !ok {
		t.Fatalf("pruning dev_1 removed a project on dev_2")
	}
	if _, ok := projectDirectories(t, store, "dev_1")["pi-project:proj_1"]; !ok {
		t.Fatalf("pruning opencode projects removed a Pi project")
	}
}

func TestCacheOpencodeMetadataPrunesOnlyForCompleteCatalog(t *testing.T) {
	server := newTestServerWithDB(t)
	device := createTestOpencodeDevice(t, server)
	catalog := protocol.Envelope{OK: true, Body: []byte(`[{"id":"p_app","worktree":"/app"},{"id":"p_agents","worktree":"/Users/ztyu/.agents"}]`)}

	server.cacheOpencodeMetadata("usr_owner", device.ID, protocol.Envelope{Method: "GET", Path: "/project"}, catalog)
	if len(projectDirectories(t, server.resources, device.ID)) != 2 {
		t.Fatalf("catalog was not persisted")
	}

	// 项目级请求不是全量目录，不能触发清理。
	server.cacheOpencodeMetadata("usr_owner", device.ID,
		protocol.Envelope{Method: "GET", Path: "/project", ProjectPath: "/app"},
		protocol.Envelope{OK: true, Body: []byte(`[{"id":"p_app","worktree":"/app"}]`)})
	if len(projectDirectories(t, server.resources, device.ID)) != 2 {
		t.Fatalf("project-scoped request pruned the catalog")
	}

	// 失败响应同样不能触发清理。
	server.cacheOpencodeMetadata("usr_owner", device.ID,
		protocol.Envelope{Method: "GET", Path: "/project"},
		protocol.Envelope{OK: false, Body: []byte(`[{"id":"p_app","worktree":"/app"}]`)})
	if len(projectDirectories(t, server.resources, device.ID)) != 2 {
		t.Fatalf("failed response pruned the catalog")
	}

	server.cacheOpencodeMetadata("usr_owner", device.ID,
		protocol.Envelope{Method: "GET", Path: "/project"},
		protocol.Envelope{OK: true, Body: []byte(`[{"id":"p_app","worktree":"/app"}]`)})
	remaining := projectDirectories(t, server.resources, device.ID)
	if len(remaining) != 1 || remaining["/app"] == "" {
		t.Fatalf("remaining projects = %#v, want only /app", remaining)
	}
}
