package cloud

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"code-mirror/packages/protocol"
	"nhooyr.io/websocket"
	"nhooyr.io/websocket/wsjson"
)

func TestRotateDeviceCredentialsPersistsAndDisconnects(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "cloud.db")
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: dbPath})
	cookie := login(t, server)
	created := createDeviceForTest(t, server, cookie, "macbook")
	oldToken := created.Token
	server.tunnels.set(created.Device.ID, newAgentTunnel(nil))
	server.devices.setOnline(created.Device.ID, true)

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/devices/"+created.Device.ID+"/credentials/rotate", nil)
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("rotate status = %d: %s", recorder.Code, recorder.Body.String())
	}
	if cacheControl := recorder.Header().Get("Cache-Control"); cacheControl != "no-store" {
		t.Fatalf("rotate Cache-Control = %q", cacheControl)
	}
	var response createDeviceResponse
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatal(err)
	}
	if response.Device.ID != created.Device.ID || response.Device.CreatedAt != created.Device.CreatedAt || response.Token == "" || response.Token == oldToken {
		t.Fatalf("unexpected rotate response: %#v", response)
	}
	if server.devices.authenticate(created.Device.ID, oldToken) || !server.devices.authenticate(created.Device.ID, response.Token) || server.tunnels.get(created.Device.ID) != nil {
		t.Fatal("rotation did not replace the credential and disconnect the old tunnel")
	}

	reloaded := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: dbPath})
	if !reloaded.devices.authenticate(created.Device.ID, response.Token) || reloaded.devices.authenticate(created.Device.ID, oldToken) {
		t.Fatal("rotated credential was not persisted")
	}
}

func TestCreateDeviceResponseDoesNotCacheToken(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	cookie := login(t, server)
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/devices", strings.NewReader(`{"name":"macbook"}`))
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusCreated {
		t.Fatalf("create status = %d: %s", recorder.Code, recorder.Body.String())
	}
	if cacheControl := recorder.Header().Get("Cache-Control"); cacheControl != "no-store" {
		t.Fatalf("create Cache-Control = %q", cacheControl)
	}
}

func TestDeleteDeviceRemovesOnlyTargetSubtree(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	cookie := login(t, server)
	target := createDeviceForTest(t, server, cookie, "target").Device
	other := createDeviceForTest(t, server, cookie, "other").Device
	requestMetadata := protocol.Envelope{Method: http.MethodGet, Path: "/project"}
	responseMetadata := protocol.Envelope{OK: true, Body: []byte(`[{"id":"project","worktree":"/workspace/app"}]`)}
	server.cacheOpencodeMetadata(target.OwnerUserID, target.ID, requestMetadata, responseMetadata)
	server.cacheOpencodeMetadata(other.OwnerUserID, other.ID, requestMetadata, responseMetadata)

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/devices/"+target.ID, bytes.NewBuffer(nil))
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("delete status = %d: %s", recorder.Code, recorder.Body.String())
	}
	if server.devices.active(target.ID) || !server.devices.active(other.ID) {
		t.Fatal("delete did not isolate the target device")
	}
	projects, err := server.resources.listProjects()
	if err != nil || len(projects) != 1 || projects[0].DeviceID != other.ID {
		t.Fatalf("unexpected projects after delete: %#v, %v", projects, err)
	}
}

func TestNilDeviceStoreLifecycleOperations(t *testing.T) {
	store, err := newDeviceStore(nil)
	if err != nil {
		t.Fatal(err)
	}
	device, _, err := store.create("owner", "macbook")
	if err != nil {
		t.Fatal(err)
	}
	user := User{ID: "owner"}
	if _, token, err := store.rotate(user, device.ID); err != nil || token == "" {
		t.Fatalf("rotate nil store: %v", err)
	}
	if err := store.revoke(user, device.ID); err != nil {
		t.Fatalf("revoke nil store: %v", err)
	}
	if _, err := store.delete(user, device.ID); err != nil {
		t.Fatalf("delete nil store: %v", err)
	}
}

func TestOwnerlessDeviceKeepsOrdinaryAccessButRestrictsLifecycle(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	adminCookie := login(t, server)
	member := createUser(t, server, adminCookie, `{"username":"member","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, server, "member", "password123", http.StatusOK)
	device, _, err := server.devices.create("", "legacy")
	if err != nil {
		t.Fatal(err)
	}
	if !server.devices.owns(member, device.ID) || !server.canAccessDevice(member, device.ID, resourceRoleOperator) {
		t.Fatal("ownerless device lost ordinary member access")
	}
	if devices := listDevicesForTest(t, server, memberCookie); len(devices) != 1 || devices[0].ID != device.ID {
		t.Fatalf("ownerless device not visible to member: %#v", devices)
	}
	for _, methodPath := range []struct{ method, path string }{
		{http.MethodPost, "/api/devices/" + device.ID + "/revoke"},
		{http.MethodPost, "/api/devices/" + device.ID + "/credentials/rotate"},
		{http.MethodDelete, "/api/devices/" + device.ID},
	} {
		recorder := httptest.NewRecorder()
		request := httptest.NewRequest(methodPath.method, methodPath.path, nil)
		request.AddCookie(memberCookie)
		server.Handler().ServeHTTP(recorder, request)
		if recorder.Code != http.StatusNotFound {
			t.Fatalf("%s %s = %d, want 404", methodPath.method, methodPath.path, recorder.Code)
		}
	}
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/devices/"+device.ID+"/credentials/rotate", nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("admin rotate = %d", recorder.Code)
	}
}

func TestLifecycleFailsWhenDurableDeviceRowIsMissing(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	login(t, server)
	user := User{Role: "admin"}
	for _, operation := range []string{"rotate", "revoke", "delete"} {
		device, token, err := server.devices.create("owner", operation)
		if err != nil {
			t.Fatal(err)
		}
		server.cacheOpencodeMetadata("owner", device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{Body: []byte(`[{"worktree":"/workspace/app"}]`)})
		if _, err := server.devices.db.Exec("DELETE FROM devices WHERE id = ?", device.ID); err != nil {
			t.Fatal(err)
		}
		switch operation {
		case "rotate":
			_, _, err = server.devices.rotate(user, device.ID)
		case "revoke":
			err = server.devices.revoke(user, device.ID)
		case "delete":
			_, err = server.devices.delete(user, device.ID)
		}
		if !errors.Is(err, ErrDeviceStore) || !server.devices.authenticate(device.ID, token) {
			t.Fatalf("%s did not preserve in-memory device after durable divergence: %v", operation, err)
		}
		if operation == "delete" {
			projects, listErr := server.resources.listProjects()
			if listErr != nil || len(projects) == 0 {
				t.Fatalf("delete removed children after failed durable delete: %#v, %v", projects, listErr)
			}
		}
	}
}

func TestDeleteDevicePublishesGrantSnapshotsAndPreventsOrphans(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	adminCookie := login(t, server)
	member := createUser(t, server, adminCookie, `{"username":"member","password":"password123","role":"member"}`)
	target := createDeviceForTest(t, server, adminCookie, "target").Device
	other := createDeviceForTest(t, server, adminCookie, "other").Device
	metadataRequest := protocol.Envelope{Method: http.MethodGet, Path: "/project"}
	metadataResponse := protocol.Envelope{Body: []byte(`[{"worktree":"/workspace/app"}]`)}
	server.cacheOpencodeMetadata(target.OwnerUserID, target.ID, metadataRequest, metadataResponse)
	server.cacheOpencodeMetadata(other.OwnerUserID, other.ID, metadataRequest, metadataResponse)
	projects, _ := server.resources.listProjects()
	var targetProject string
	for _, project := range projects {
		if project.DeviceID == target.ID {
			targetProject = project.ID
		}
	}
	server.resources.upsertSessions(target.OwnerUserID, target.ID, string(protocol.BackendKindOpencode), "/workspace/app", []byte(`[{"id":"ses_target","directory":"/workspace/app"}]`))
	if _, err := server.devices.db.Exec(`INSERT INTO session_preferences (user_id, device_id, session_id, project_id, state, state_changed_at, updated_at) VALUES ('owner', ?, 'ses_target', ?, 'starred', 'now', 'now'); INSERT INTO session_preference_revisions (user_id, device_id, project_id, revision, updated_at) VALUES ('owner', ?, ?, 1, 'now')`, target.ID, targetProject, target.ID, targetProject); err != nil {
		t.Fatal(err)
	}
	if _, err := server.devices.db.Exec(`INSERT INTO pi_sessions (id, device_id, project_id, owner_user_id, native_id, cwd, message_count, persisted, active, created_at, modified_at, seen_at) VALUES ('pis_target', ?, ?, 'owner', 'native_target', '/workspace/app', 0, 0, 0, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`, target.ID, targetProject); err != nil {
		t.Fatal(err)
	}
	for _, resource := range []struct{ kind, id string }{{resourceTypeDevice, target.ID}, {resourceTypeProject, targetProject}, {resourceTypeSession, "ses_target"}, {resourceTypeSession, "pis_target"}} {
		if _, err := server.resources.createGrant(createShareRequest{ResourceType: resource.kind, ResourceID: resource.id, UserID: member.ID, Role: resourceRoleViewer}, target.OwnerUserID); err != nil {
			t.Fatal(err)
		}
	}
	events, release := server.grantEvents.subscribe(member.ID)
	defer release()
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/devices/"+target.ID, nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("delete = %d: %s", recorder.Code, recorder.Body.String())
	}
	select {
	case event := <-events:
		if event.DeviceID != target.ID || event.Action != "device_delete" || event.ResourceType != resourceTypeDevice || event.ResourceID != target.ID {
			t.Fatalf("invalid deletion event: %#v", event)
		}
	case <-time.After(time.Second):
		t.Fatal("missing deletion grant event")
	}
	for _, resource := range []struct{ kind, id string }{{resourceTypeDevice, target.ID}, {resourceTypeProject, targetProject}, {resourceTypeSession, "ses_target"}, {resourceTypeSession, "pis_target"}} {
		if server.canManageResource(User{Role: "admin"}, resource.kind, resource.id) {
			t.Fatalf("deleted %s remained shareable", resource.kind)
		}
		body, _ := json.Marshal(createShareRequest{ResourceType: resource.kind, ResourceID: resource.id, UserID: member.ID, Role: resourceRoleViewer})
		recorder := httptest.NewRecorder()
		request := httptest.NewRequest(http.MethodPost, "/api/shares", bytes.NewReader(body))
		request.AddCookie(adminCookie)
		server.Handler().ServeHTTP(recorder, request)
		if recorder.Code != http.StatusForbidden {
			t.Fatalf("deleted %s share status = %d", resource.kind, recorder.Code)
		}
	}
	var grants int
	if err := server.devices.db.QueryRow("SELECT COUNT(*) FROM resource_grants").Scan(&grants); err != nil || grants != 0 {
		t.Fatalf("orphan grants remain: %d, %v", grants, err)
	}
	for _, table := range []string{"session_preferences", "session_preference_revisions", "pi_sessions"} {
		var count int
		if err := server.devices.db.QueryRow("SELECT COUNT(*) FROM "+table+" WHERE device_id = ?", target.ID).Scan(&count); err != nil || count != 0 {
			t.Fatalf("deleted device rows remain in %s: %d, %v", table, count, err)
		}
	}
}

func TestAdminDeleteNotifiesDeviceOwnerWithoutGrant(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	adminCookie := login(t, server)
	owner := createUser(t, server, adminCookie, `{"username":"owner","password":"password123","role":"member"}`)
	ownerCookie := loginWithCredentials(t, server, "owner", "password123", http.StatusOK)
	target := createDeviceForTest(t, server, ownerCookie, "owner-device").Device
	events, release := server.grantEvents.subscribe(owner.ID)
	defer release()
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/devices/"+target.ID, nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("delete = %d: %s", recorder.Code, recorder.Body.String())
	}
	select {
	case event := <-events:
		if event.DeviceID != target.ID || event.Action != "device_delete" || event.TargetUserID != owner.ID {
			t.Fatalf("unexpected owner event: %#v", event)
		}
	case <-time.After(time.Second):
		t.Fatal("owner did not receive deletion event")
	}
}

func TestHardDeleteNotifiesAllAdministratorsOnce(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	adminCookie := login(t, server)
	otherAdmin := createUser(t, server, adminCookie, `{"username":"other-admin","password":"password123","role":"admin"}`)
	owner := createUser(t, server, adminCookie, `{"username":"owner","password":"password123","role":"member"}`)
	ownerCookie := loginWithCredentials(t, server, "owner", "password123", http.StatusOK)
	target := createDeviceForTest(t, server, ownerCookie, "target").Device
	otherEvents, releaseOther := server.grantEvents.subscribe(otherAdmin.ID)
	defer releaseOther()
	ownerEvents, releaseOwner := server.grantEvents.subscribe(owner.ID)
	defer releaseOwner()
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodDelete, "/api/devices/"+target.ID, nil)
	request.AddCookie(adminCookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("delete = %d", recorder.Code)
	}
	for userID, events := range map[string]chan grantEvent{otherAdmin.ID: otherEvents, owner.ID: ownerEvents} {
		select {
		case event := <-events:
			if event.TargetUserID != userID || event.Action != "device_delete" || event.DeviceID != target.ID {
				t.Fatalf("unexpected event: %#v", event)
			}
		case <-time.After(time.Second):
			t.Fatalf("missing event for %s", userID)
		}
	}
}

func TestStaleTunnelCannotCacheMetadataAfterLifecycleChange(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	cookie := login(t, server)
	device := createDeviceForTest(t, server, cookie, "macbook").Device
	oldTunnel := newAgentTunnel(nil)
	server.tunnels.install(device.ID, oldTunnel)
	metadataRequest := protocol.Envelope{Method: http.MethodGet, Path: "/project"}
	metadataResponse := protocol.Envelope{Body: []byte(`[{"worktree":"/workspace/stale"}]`)}
	for _, operation := range []struct{ method, path string }{
		{http.MethodPost, "/api/devices/" + device.ID + "/credentials/rotate"},
		{http.MethodDelete, "/api/devices/" + device.ID},
	} {
		recorder := httptest.NewRecorder()
		request := httptest.NewRequest(operation.method, operation.path, nil)
		request.AddCookie(cookie)
		server.Handler().ServeHTTP(recorder, request)
		if recorder.Code != http.StatusOK {
			t.Fatalf("%s = %d", operation.path, recorder.Code)
		}
		if err := server.cacheOpencodeMetadataForTunnel(context.Background(), device.OwnerUserID, device.ID, oldTunnel, metadataRequest, metadataResponse); err != nil {
			t.Fatalf("stale tunnel persistence returned error: %v", err)
		}
		projects, err := server.resources.listProjects()
		if err != nil || len(projects) != 0 {
			t.Fatalf("stale tunnel recreated metadata: %#v, %v", projects, err)
		}
	}
}

func TestNilDBLifecycleEndpoints(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	cookie := login(t, server)
	created := createDeviceForTest(t, server, cookie, "macbook")
	for _, operation := range []struct{ method, path string }{
		{http.MethodPost, "/api/devices/" + created.Device.ID + "/credentials/rotate"},
		{http.MethodPost, "/api/devices/" + created.Device.ID + "/revoke"},
		{http.MethodDelete, "/api/devices/" + created.Device.ID},
	} {
		recorder := httptest.NewRecorder()
		request := httptest.NewRequest(operation.method, operation.path, nil)
		request.AddCookie(cookie)
		server.Handler().ServeHTTP(recorder, request)
		if recorder.Code != http.StatusOK {
			t.Fatalf("nil DB %s = %d", operation.path, recorder.Code)
		}
	}
}

func TestLifecycleOperationsCloseActiveTunnelAndRejectOldToken(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	cookie := login(t, server)
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	for _, operation := range []struct{ method, suffix string }{
		{http.MethodPost, "/credentials/rotate"},
		{http.MethodPost, "/revoke"},
		{http.MethodDelete, ""},
	} {
		device, token, err := server.devices.create("", operation.method+operation.suffix)
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		url := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + device.ID
		headers := http.Header{"Authorization": []string{"Bearer " + token}}
		conn, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: headers})
		if err != nil {
			cancel()
			t.Fatal(err)
		}
		waitForTunnel(t, server, device.ID)
		recorder := httptest.NewRecorder()
		request := httptest.NewRequest(operation.method, "/api/devices/"+device.ID+operation.suffix, nil)
		request.AddCookie(cookie)
		server.Handler().ServeHTTP(recorder, request)
		if recorder.Code != http.StatusOK {
			cancel()
			t.Fatalf("%s = %d", operation.suffix, recorder.Code)
		}
		var message protocol.Envelope
		if err := wsjson.Read(ctx, conn, &message); err == nil {
			cancel()
			t.Fatalf("%s left old tunnel open", operation.suffix)
		}
		_, _, err = websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: headers})
		cancel()
		if err == nil {
			t.Fatalf("%s accepted old token", operation.suffix)
		}
	}
}

func TestTunnelAdmissionReauthenticatesAfterUpgrade(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "cloud.db")})
	device, token, err := server.devices.create("", "macbook")
	if err != nil {
		t.Fatal(err)
	}
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	url := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + device.ID
	headers := http.Header{"Authorization": []string{"Bearer " + token}}
	type dialResult struct {
		conn *websocket.Conn
		err  error
	}
	unlock := server.deviceLocks.lock(device.ID)
	dialed := make(chan dialResult, 1)
	go func() {
		conn, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: headers})
		dialed <- dialResult{conn: conn, err: err}
	}()
	result := <-dialed
	if result.err != nil {
		unlock()
		t.Fatal(result.err)
	}
	if _, _, err := server.devices.rotate(User{Role: "admin"}, device.ID); err != nil {
		unlock()
		t.Fatal(err)
	}
	unlock()
	var message protocol.Envelope
	if err := wsjson.Read(ctx, result.conn, &message); err == nil {
		t.Fatal("post-upgrade old-token tunnel remained open")
	}
	if server.tunnels.get(device.ID) != nil {
		t.Fatal("post-upgrade old-token tunnel was installed")
	}
}

func TestDeviceLockContextCancelWhileHeldReturnsPromptly(t *testing.T) {
	registry := newDeviceLockRegistry()
	deviceID := "dev_test"
	release := registry.lock(deviceID)

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		_, err := registry.lockContext(ctx, deviceID)
		done <- err
	}()

	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("canceled lockContext error = %v, want context.Canceled", err)
		}
	case <-time.After(time.Second):
		t.Fatal("canceled lockContext did not return promptly")
	}
	release()
}

func TestDeviceLockCanceledWaiterDoesNotDeleteActiveEntry(t *testing.T) {
	registry := newDeviceLockRegistry()
	deviceID := "dev_held"
	release := registry.lock(deviceID)

	ctx, cancel := context.WithCancel(context.Background())
	waiterDone := make(chan struct{})
	go func() {
		_, _ = registry.lockContext(ctx, deviceID)
		close(waiterDone)
	}()
	cancel()
	<-waiterDone

	registry.mu.Lock()
	entry, exists := registry.locks[deviceID]
	registry.mu.Unlock()
	if !exists {
		t.Fatal("canceled waiter removed registry entry while lock is still held")
	}
	if entry.refs != 1 {
		t.Fatalf("refs after canceled waiter = %d, want 1 (holder only)", entry.refs)
	}
	release()

	registry.mu.Lock()
	_, exists = registry.locks[deviceID]
	registry.mu.Unlock()
	if exists {
		t.Fatal("entry still exists after final release")
	}
}

func TestDeviceLockLaterAcquisitionWorksAfterCanceledWaiter(t *testing.T) {
	registry := newDeviceLockRegistry()
	deviceID := "dev_retry"
	first := registry.lock(deviceID)

	ctx, cancel := context.WithCancel(context.Background())
	waiterDone := make(chan struct{})
	go func() {
		_, _ = registry.lockContext(ctx, deviceID)
		close(waiterDone)
	}()
	cancel()
	<-waiterDone

	first()

	secondRelease, err := registry.lockContext(context.Background(), deviceID)
	if err != nil {
		t.Fatalf("post-cancel acquisition failed: %v", err)
	}
	if secondRelease == nil {
		t.Fatal("post-cancel acquisition returned nil release function")
	}
	secondRelease()
}

func TestDeviceLockCanceledOneDeviceDoesNotAffectAnother(t *testing.T) {
	registry := newDeviceLockRegistry()
	deviceA := "dev_a"
	deviceB := "dev_b"

	holdA := registry.lock(deviceA)
	holdB := registry.lock(deviceB)

	ctxA, cancelA := context.WithCancel(context.Background())
	waiterADone := make(chan struct{})
	go func() {
		_, _ = registry.lockContext(ctxA, deviceA)
		close(waiterADone)
	}()
	cancelA()
	<-waiterADone

	registry.mu.Lock()
	entryB, existsB := registry.locks[deviceB]
	registry.mu.Unlock()
	if !existsB {
		t.Fatal("device B entry was removed when device A waiter canceled")
	}
	if entryB.refs != 1 {
		t.Fatalf("device B refs = %d, want 1", entryB.refs)
	}

	holdA()
	holdB()
}
