package cloud

import (
	"database/sql"
	"testing"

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
