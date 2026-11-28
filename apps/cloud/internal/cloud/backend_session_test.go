package cloud

import (
	"encoding/json"
	"testing"
	"time"

	"code-mirror/packages/protocol"
)

func TestBuildAgentCommandCarriesOnlyNonPiBackend(t *testing.T) {
	server := &Server{}
	body := json.RawMessage(`{"operation":"session.get","sessionId":"native_1"}`)
	for name, testCase := range map[string]struct {
		backend string
		want    string
	}{
		"pi omitted":     {backend: protocol.BackendPi, want: ""},
		"empty means pi": {backend: "", want: ""},
		"agy":            {backend: protocol.BackendAgy, want: protocol.BackendAgy},
	} {
		t.Run(name, func(t *testing.T) {
			cmd, err := server.buildAgentCommand(protocol.PiOpSessionGet, piAuthContext{
				projectPath: "/work/proj", nativeID: "native_1", backend: testCase.backend,
			}, body)
			if err != nil {
				t.Fatalf("build command: %v", err)
			}
			if cmd.Backend != testCase.want {
				t.Fatalf("backend = %q, want %q", cmd.Backend, testCase.want)
			}
			if err := cmd.Validate(); err != nil {
				t.Fatalf("validate command: %v", err)
			}
		})
	}
}

func TestSessionBackendPersistsAndRoutes(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	device := createDeviceForTest(t, server, adminCookie, "pi").Device

	const (
		projectDir = "/opt/cm-root/backend-project"
		nativeID   = "8c1f0f6e-2f0a-4a4f-9c25-4d1e5a0b7c11"
	)
	projectID := server.resources.projectMetadataID(device.ID, projectDir)
	now := time.Now().UTC()
	if _, err := server.resources.db.Exec(`INSERT INTO projects (id, device_id, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
		projectID, device.ID, admin.ID, projectDir, now.Format(time.RFC3339Nano), now.Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("insert project: %v", err)
	}
	row := &piSessionRow{
		ID: nativeID, DeviceID: device.ID, ProjectID: projectID, Backend: protocol.BackendAgy,
		OwnerUserID: admin.ID, NativeID: nativeID, Cwd: projectDir, Title: "Antigravity session",
		CreatedAt: now, ModifiedAt: now, SeenAt: now, Active: true,
	}
	if err := server.upsertPiSession(row); err != nil {
		t.Fatalf("upsert agy session: %v", err)
	}

	stored, err := server.piSessionByID(nativeID)
	if err != nil {
		t.Fatalf("read session: %v", err)
	}
	if stored.Backend != protocol.BackendAgy {
		t.Fatalf("stored backend = %q", stored.Backend)
	}
	if public := toPublicSession(stored); public.Backend != protocol.BackendAgy {
		t.Fatalf("public backend = %q", public.Backend)
	}

	authCtx, err := server.authorizeAndResolve(admin, device.ID, protocol.PiOpSessionGet,
		json.RawMessage(`{"operation":"session.get","sessionId":"`+nativeID+`"}`))
	if err != nil {
		t.Fatalf("authorize: %v", err)
	}
	if authCtx.backend != protocol.BackendAgy {
		t.Fatalf("auth backend = %q", authCtx.backend)
	}
	cmd, err := server.buildAgentCommand(protocol.PiOpSessionGet, authCtx,
		json.RawMessage(`{"operation":"session.get","sessionId":"`+nativeID+`"}`))
	if err != nil {
		t.Fatalf("build command: %v", err)
	}
	if cmd.Backend != protocol.BackendAgy {
		t.Fatalf("agent command backend = %q", cmd.Backend)
	}
}

func TestDefaultSessionBackendIsPi(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	device := createDeviceForTest(t, server, adminCookie, "pi").Device

	const (
		projectDir = "/opt/cm-root/default-backend-project"
		nativeID   = "native_default_backend"
	)
	projectID := server.resources.projectMetadataID(device.ID, projectDir)
	now := time.Now().UTC()
	if _, err := server.resources.db.Exec(`INSERT INTO projects (id, device_id, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
		projectID, device.ID, admin.ID, projectDir, now.Format(time.RFC3339Nano), now.Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("insert project: %v", err)
	}
	// 旧代码不写 backend，读取时必须仍然等价于 pi。
	if _, err := server.resources.db.Exec(`INSERT INTO coding_sessions (id, device_id, project_id, owner_user_id, native_id, cwd, message_count, persisted, active, created_at, modified_at, seen_at) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 1, ?, ?, ?)`,
		nativeID, device.ID, projectID, admin.ID, nativeID, projectDir, now.Format(time.RFC3339Nano), now.Format(time.RFC3339Nano), now.Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("insert legacy session: %v", err)
	}
	stored, err := server.piSessionByID(nativeID)
	if err != nil {
		t.Fatalf("read session: %v", err)
	}
	if protocol.NormalizeBackend(stored.Backend) != protocol.BackendPi {
		t.Fatalf("legacy backend = %q", stored.Backend)
	}
}

func TestDefaultSessionTitleUsesBackend(t *testing.T) {
	if got := defaultSessionTitle(protocol.BackendPi); got != "Pi session" {
		t.Fatalf("pi title = %q", got)
	}
	if got := defaultSessionTitle(protocol.BackendAgy); got != "Antigravity session" {
		t.Fatalf("agy title = %q", got)
	}
	if got := toPublicSession(&piSessionRow{Backend: protocol.BackendAgy, Cwd: "/work/proj"}).Title; got != "Antigravity session" {
		t.Fatalf("public agy title = %q", got)
	}
}

func TestSessionBackendCorrectsLegacyRow(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	device := createDeviceForTest(t, server, adminCookie, "pi").Device

	const (
		projectDir = "/opt/cm-root/legacy-backend"
		nativeID   = "legacy-agy-session"
	)
	projectID := server.resources.projectMetadataID(device.ID, projectDir)
	now := time.Now().UTC()
	if _, err := server.resources.db.Exec(`INSERT INTO projects (id, device_id, owner_user_id, directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
		projectID, device.ID, admin.ID, projectDir, now.Format(time.RFC3339Nano), now.Format(time.RFC3339Nano)); err != nil {
		t.Fatalf("insert project: %v", err)
	}
	row := &piSessionRow{
		ID: nativeID, DeviceID: device.ID, ProjectID: projectID, Backend: protocol.BackendPi,
		OwnerUserID: admin.ID, NativeID: nativeID, Cwd: projectDir, Title: "Legacy",
		CreatedAt: now, ModifiedAt: now, SeenAt: now, Active: true,
	}
	if err := server.upsertPiSession(row); err != nil {
		t.Fatalf("upsert pi: %v", err)
	}
	row.Backend = protocol.BackendAgy
	row.Title = "Corrected"
	if err := server.upsertPiSession(row); err != nil {
		t.Fatalf("upsert agy: %v", err)
	}
	stored, err := server.piSessionByID(nativeID)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if stored.Backend != protocol.BackendAgy {
		t.Fatalf("backend = %q, want agy", stored.Backend)
	}
}

func TestPiSessionFromSidecarUsesReportedBackend(t *testing.T) {
	server := &Server{}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	base := protocol.PiSession{
		NativeID: "sess-1", Cwd: "/work/proj", Title: "t", MessageCount: 1,
		CreatedAt: now, ModifiedAt: now, Persisted: true, Active: true,
	}
	auth := piAuthContext{projectID: "proj_1", projectPath: "/work/proj", deviceOwner: "usr_1"}

	agy := base
	agy.Backend = protocol.BackendAgy
	meta := server.piSessionFromSidecar("dev_1", auth, agy)
	if meta == nil || meta.Backend != protocol.BackendAgy {
		t.Fatalf("agy meta = %+v", meta)
	}

	legacy := base
	meta = server.piSessionFromSidecar("dev_1", auth, legacy)
	if meta == nil || meta.Backend != protocol.BackendPi {
		t.Fatalf("legacy meta = %+v", meta)
	}

	scoped := base
	meta = server.piSessionFromSidecar("dev_1", piAuthContext{projectID: "proj_1", projectPath: "/work/proj", deviceOwner: "usr_1", backend: protocol.BackendAgy}, scoped)
	if meta == nil || meta.Backend != protocol.BackendAgy {
		t.Fatalf("scoped meta = %+v", meta)
	}
}

func TestFilterDeletedSessions(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	device := createDeviceForTest(t, server, cookie, "pi").Device
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if _, err := server.resources.db.Exec(`INSERT INTO session_deletion_tombstones (session_id, device_id, deleted_by_user_id, deleted_at) VALUES (?, ?, ?, ?)`,
		"sess-deleted", device.ID, "usr_1", now); err != nil {
		t.Fatalf("insert tombstone: %v", err)
	}
	metas := []*piSessionRow{{ID: "sess-deleted"}, {ID: "sess-kept"}}
	filtered := server.filterDeletedSessions(device.ID, metas)
	if len(filtered) != 1 || filtered[0].ID != "sess-kept" {
		t.Fatalf("filtered = %+v", filtered)
	}
}
