package cloud

import (
	"database/sql"
	"testing"
	"time"

	"code-mirror/packages/protocol"
)

func TestSessionResourceParentStates(t *testing.T) {
	db := openTestCloudDB(t)
	defer db.Close()
	if err := runCloudMigrations(t.Context(), db); err != nil {
		t.Fatal(err)
	}
	store := newResourceStore(db, "test")
	_, err := db.Exec(`INSERT INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, title, created_at, updated_at) VALUES ('project', 'device', 'opencode', 'user', '/app', 'App', 'now', 'now')`)
	if err != nil {
		t.Fatal(err)
	}
	store.upsertSessions("user", "device", string(protocol.BackendKindOpencode), "/app", []byte(`[{"id":"child","parentId":"root"},{"id":"child2","parent_id":"root"},{"id":"child3","parentID":"root"}]`))
	store.upsertSessions("user", "device", string(protocol.BackendKindOpencode), "/app", []byte(`[{"id":"root"}]`), true)
	store.upsertSessions("user", "device", string(protocol.BackendKindOpencode), "/app", []byte(`[{"id":"child","title":"sparse"}]`))
	rows, err := store.listSessions()
	if err != nil {
		t.Fatal(err)
	}
	states := map[string]string{}
	for _, row := range rows {
		states[row.ID] = row.ParentState
	}
	if states["child"] != "child" || states["child2"] != "child" || states["child3"] != "child" || states["root"] != "root" {
		t.Fatalf("parent states: %#v", states)
	}
	var parent sql.NullString
	if err := db.QueryRow(`SELECT parent_id FROM opencode_sessions WHERE id = 'child'`).Scan(&parent); err != nil {
		t.Fatal(err)
	}
	if !parent.Valid || parent.String != "root" {
		t.Fatalf("sparse update erased child: %#v", parent)
	}
}

func TestSessionResourceMigrationRowsRemainUnknown(t *testing.T) {
	db := openTestCloudDB(t)
	defer db.Close()
	if err := runCloudMigrations(t.Context(), db); err != nil {
		t.Fatal(err)
	}
	store := newResourceStore(db, "test")
	_, err := db.Exec(`INSERT INTO opencode_sessions (id, device_id, owner_user_id, seen_at) VALUES ('legacy', 'device', 'user', 'now')`)
	if err != nil {
		t.Fatal(err)
	}
	row, err := store.sessionByID("legacy")
	if err != nil {
		t.Fatal(err)
	}
	if row.ParentState != "unknown" {
		t.Fatalf("expected unknown, got %q", row.ParentState)
	}
}

func TestSessionResourceListAllIncludesPiSessions(t *testing.T) {
	db := openTestCloudDB(t)
	defer db.Close()
	if err := runCloudMigrations(t.Context(), db); err != nil {
		t.Fatal(err)
	}
	store := newResourceStore(db, "test")
	if _, err := db.Exec(`INSERT INTO opencode_projects (id, device_id, backend_kind, owner_user_id, directory, title, created_at, updated_at) VALUES ('pi-project', 'device', 'pi', 'user', '/native/app', 'App', '2026-08-23T08:00:00Z', '2026-08-23T08:00:00Z')`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`INSERT INTO pi_sessions (id, device_id, project_id, owner_user_id, native_id, cwd, title, active, created_at, modified_at, seen_at) VALUES
('pis_active', 'device', 'pi-project', 'user', 'native-active', '/native/app', 'Active', 1, '2026-08-23T08:00:00Z', '2026-08-23T08:33:18.493Z', '2026-08-23T08:34:00Z'),
('pis_inactive', 'device', 'pi-project', 'user', 'native-inactive', '/native/app', 'Inactive', 0, '2026-08-23T08:00:00Z', '2026-08-23T08:30:00Z', '2026-08-23T08:34:00Z')`); err != nil {
		t.Fatal(err)
	}

	opencodeOnly, err := store.listSessions()
	if err != nil {
		t.Fatal(err)
	}
	if len(opencodeOnly) != 0 {
		t.Fatalf("listSessions returned Pi rows: %#v", opencodeOnly)
	}

	all, err := store.listSessionsAll()
	if err != nil {
		t.Fatal(err)
	}
	if len(all) != 2 {
		t.Fatalf("listSessionsAll returned %d rows, want 2: %#v", len(all), all)
	}
	wantActivity := time.Date(2026, time.August, 23, 8, 33, 18, 493000000, time.UTC).UnixMilli()
	if all[0].ID != "pis_active" || all[0].ProjectID != "pi-project" || all[0].LastActivityTime != wantActivity || all[0].ParentState != "root" {
		t.Fatalf("first Pi session = %#v", all[0])
	}
	if all[1].ID != "pis_inactive" || all[1].ParentState != "root" {
		t.Fatalf("second Pi session = %#v", all[1])
	}
}
