package cloud

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"code-mirror/packages/protocol"
	"nhooyr.io/websocket"
	"nhooyr.io/websocket/wsjson"
)

func TestDeviceOpencodeEventsWaitsForAgentWhenOffline(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	device, _, err := server.devices.create("", "macbook")
	if err != nil {
		t.Fatalf("create device: %v", err)
	}
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	cookie := login(t, server)

	response, reader := openEventStream(t, testServer.URL, device.ID, cookie, "?projectPath=/tmp/project")
	defer response.Body.Close()

	waitForSSE(t, reader, `"event":"agent_offline"`)
}

func TestOpencodeEventWrappersIncludeOnlyStrictAgentCursor(t *testing.T) {
	cursor := opencodeEventCursor(protocol.Envelope{Headers: map[string]string{"x-code-mirror-event-sequence": "42", "x-code-mirror-event-epoch": "abcdefghijklmnop"}})
	if cursor == nil || cursor.Sequence != 42 || cursor.Epoch != "abcdefghijklmnop" {
		t.Fatalf("cursor = %#v", cursor)
	}
	for _, value := range []string{"", "0", " 42", "+42", "42x"} {
		if got := opencodeEventCursor(protocol.Envelope{Headers: map[string]string{protocol.OpencodeEventSequenceHeader: value, protocol.OpencodeEventEpochHeader: "abcdefghijklmnop"}}); got != nil {
			t.Fatalf("invalid sequence %q = %#v", value, got)
		}
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(mustJSON(opencodeEventPayload("message", "", "", map[string]string{}, cursor))), &payload); err != nil {
		t.Fatal(err)
	}
	if payload["sequence"] != float64(42) {
		t.Fatalf("payload = %#v", payload)
	}
	if payload["epoch"] != "abcdefghijklmnop" {
		t.Fatalf("payload = %#v", payload)
	}
	if _, ok := opencodeEventPayload("resource_grants_changed", "", "", map[string]string{})["sequence"]; ok {
		t.Fatal("control payload unexpectedly has a sequence")
	}
}

func TestEventHubClosesOverflowedSubscriber(t *testing.T) {
	hub := newEventHub()
	ch := hub.subscribe("slow")
	for i := 0; i < 200; i++ {
		hub.send(protocol.Envelope{SubscriptionID: "slow", Event: "message"})
	}
	closed := make(chan struct{})
	go func() {
		for range ch {
		}
		close(closed)
	}()
	select {
	case <-closed:
	case <-time.After(time.Second):
		t.Fatal("overflowed event subscriber remained open")
	}
}

func TestDeviceEventBridgeLocksDoNotBlockOtherDevices(t *testing.T) {
	bridges := newDeviceEventBridges()
	unlockA := bridges.lockDevice("dev_a")
	var unlockOnce sync.Once
	releaseA := func() { unlockOnce.Do(unlockA) }
	defer releaseA()

	blocked := make(chan struct{})
	go func() {
		bridges.removeDevice("dev_a")
		close(blocked)
	}()

	select {
	case <-blocked:
		t.Fatal("same-device bridge mutation was not serialized")
	case <-time.After(25 * time.Millisecond):
	}

	unblocked := make(chan struct{})
	go func() {
		bridges.removeDevice("dev_b")
		close(unblocked)
	}()

	select {
	case <-unblocked:
	case <-time.After(time.Second):
		t.Fatal("one device bridge blocked an unrelated device")
	}

	releaseA()
	select {
	case <-blocked:
	case <-time.After(time.Second):
		t.Fatal("same-device bridge mutation stayed blocked after release")
	}
}

func TestDeviceEventBridgeSubscribeDoesNotHoldGlobalLockDuringAgentRequest(t *testing.T) {
	bridges := newDeviceEventBridges()
	events := newEventHub()
	slowTunnel := newAgentTunnel(nil)
	slowTunnel.writeGate <- struct{}{}
	readyTunnel := &agentTunnel{}
	bridges.bridges["dev_ready"] = &deviceEventBridge{
		deviceID: "dev_ready", tunnel: readyTunnel, subscribers: map[string]deviceEventSubscriber{},
	}

	ctx, cancel := context.WithCancel(context.Background())
	slowDone := make(chan struct{})
	go func() {
		_, _, _ = bridges.subscribe(ctx, "dev_slow", slowTunnel, events)
		close(slowDone)
	}()

	deadline := time.Now().Add(time.Second)
	for {
		slowTunnel.mu.Lock()
		pending := len(slowTunnel.pending)
		slowTunnel.mu.Unlock()
		if pending > 0 {
			break
		}
		if time.Now().After(deadline) {
			cancel()
			t.Fatal("slow Agent request did not start")
		}
		time.Sleep(time.Millisecond)
	}

	readyDone := make(chan struct{})
	go func() {
		_, _, _ = bridges.subscribe(context.Background(), "dev_ready", readyTunnel, events)
		close(readyDone)
	}()
	select {
	case <-readyDone:
	case <-time.After(time.Second):
		cancel()
		t.Fatal("slow Agent request held the bridge registry lock")
	}

	cancel()
	select {
	case <-slowDone:
	case <-time.After(time.Second):
		t.Fatal("slow Agent request did not stop after cancellation")
	}
}

func TestProjectShareCanOpenOpencodeEventsWhenAgentOffline(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: t.TempDir() + "/code-mirror.db"})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	member := createUser(t, server, adminCookie, `{"username":"alice","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, server, "alice", "password123", http.StatusOK)
	device := createDeviceForTest(t, server, adminCookie, "admin-mac").Device
	projectDir := "/workspace/app"
	projectID := projectMetadataIDWithSecret(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), projectDir, "code-mirror-default-resource-secret")

	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_raw","worktree":"/workspace/app","vcs":"git"}]`)})
	shareResourceForTest(t, server, adminCookie, resourceTypeProject, projectID, member.ID, resourceRoleViewer)

	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	response, reader := openEventStream(t, testServer.URL, device.ID, memberCookie, "")
	defer response.Body.Close()

	waitForSSE(t, reader, `"event":"agent_offline"`)
}

func TestOpencodeEventScopeFiltersProjectShare(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: t.TempDir() + "/code-mirror.db"})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	member := createUser(t, server, adminCookie, `{"username":"alice","password":"password123","role":"member"}`)
	device := createDeviceForTest(t, server, adminCookie, "admin-mac").Device
	projectDir := "/workspace/app"
	otherDir := "/workspace/other"
	projectID := projectMetadataIDWithSecret(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), projectDir, "code-mirror-default-resource-secret")

	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_app","worktree":"/workspace/app","vcs":"git"},{"id":"proj_other","worktree":"/workspace/other","vcs":"git"}]`)})
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: projectDir}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_app","title":"App","directory":"/workspace/app"}]`)})
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: otherDir}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_other","title":"Other","directory":"/workspace/other"}]`)})
	shareResourceForTest(t, server, adminCookie, resourceTypeProject, projectID, member.ID, resourceRoleViewer)

	scope := server.opencodeEventScope(member, device.ID, resourceRoleViewer)
	if !scope.Allowed() || scope.FullDevice {
		t.Fatalf("expected scoped project access, got %#v", scope)
	}
	if !server.canSendOpencodeEvent(scope, protocol.Envelope{ProjectPath: projectDir, Body: []byte(`{"type":"session.status","sessionID":"ses_app"}`)}) {
		t.Fatal("expected project share to receive project session event")
	}
	if !server.canSendOpencodeEvent(scope, protocol.Envelope{ProjectID: "proj_app", Body: []byte(`{"type":"project.event"}`)}) {
		t.Fatal("expected project share to receive opencode project id event")
	}
	if server.canSendOpencodeEvent(scope, protocol.Envelope{ProjectID: "proj_other", Body: []byte(`{"type":"project.event"}`)}) {
		t.Fatal("expected project share to reject other opencode project id event")
	}
	if server.canSendOpencodeEvent(scope, protocol.Envelope{ProjectPath: otherDir, Body: []byte(`{"type":"session.status","sessionID":"ses_other"}`)}) {
		t.Fatal("expected project share to reject other project session event")
	}
	if server.canSendOpencodeEvent(scope, protocol.Envelope{Body: []byte(`{"type":"global"}`)}) {
		t.Fatal("expected project share to reject global event without resource reference")
	}
}

func TestOpencodeEventScopeFiltersSessionShare(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: t.TempDir() + "/code-mirror.db"})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	member := createUser(t, server, adminCookie, `{"username":"alice","password":"password123","role":"member"}`)
	device := createDeviceForTest(t, server, adminCookie, "admin-mac").Device
	projectDir := "/workspace/app"

	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_app","worktree":"/workspace/app","vcs":"git"}]`)})
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: projectDir}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_shared","title":"Shared","directory":"/workspace/app"},{"id":"ses_private","title":"Private","directory":"/workspace/app"}]`)})
	shareResourceForTest(t, server, adminCookie, resourceTypeSession, "ses_shared", member.ID, resourceRoleViewer)

	scope := server.opencodeEventScope(member, device.ID, resourceRoleViewer)
	if !scope.Allowed() || scope.FullDevice || len(scope.ProjectIDs) != 0 || len(scope.ProjectPaths) != 0 {
		t.Fatalf("expected session-only access, got %#v", scope)
	}
	if !server.canSendOpencodeEvent(scope, protocol.Envelope{ProjectPath: projectDir, Body: []byte(`{"type":"session.status","sessionID":"ses_shared"}`)}) {
		t.Fatal("expected session share to receive shared session event")
	}
	if server.canSendOpencodeEvent(scope, protocol.Envelope{ProjectPath: projectDir, Body: []byte(`{"type":"session.status","sessionID":"ses_private"}`)}) {
		t.Fatal("expected session share to reject other session in same project")
	}
	if server.canSendOpencodeEvent(scope, protocol.Envelope{ProjectPath: projectDir, Body: []byte(`{"type":"project.event"}`)}) {
		t.Fatal("expected session share to reject project-level event")
	}
}

func TestOpencodeEventScopeLiteralGlobalIDRequiresPathMatch(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	member := createUser(t, server, adminCookie, `{"username":"alice","password":"password123","role":"member"}`)
	device := createDeviceForTest(t, server, adminCookie, "admin-mac").Device
	dirA := "/workspace/a"
	dirB := "/workspace/b"
	projectAID := projectMetadataIDWithSecret(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), dirA, "code-mirror-default-resource-secret")

	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"global","worktree":"/workspace/a","vcs":"git"},{"id":"global","worktree":"/workspace/b","vcs":"git"}]`)})
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: dirA}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_a","title":"Session A","directory":"/workspace/a"}]`)})
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: dirB}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_b","title":"Session B","directory":"/workspace/b"}]`)})
	shareResourceForTest(t, server, adminCookie, resourceTypeProject, projectAID, member.ID, resourceRoleViewer)

	scope := server.opencodeEventScope(member, device.ID, resourceRoleViewer)
	if !scope.Allowed() || scope.FullDevice {
		t.Fatalf("expected scoped project access, got %#v", scope)
	}
	if scope.OpencodeProjectIDs["global"] {
		t.Fatal("ambiguous 'global' opencode id must not be in scope when not all projects with that id are shared")
	}
	if !scope.ProjectPaths[dirA] {
		t.Fatalf("expected project path %q in scope for shared project A", dirA)
	}
	if scope.ProjectPaths[dirB] {
		t.Fatalf("must not contain project path %q for unshared project B", dirB)
	}
	if scope.SessionIDs["ses_b"] {
		t.Fatal("must not contain session B from unshared project B despite shared global ID")
	}

	if !server.canSendOpencodeEvent(scope, protocol.Envelope{ProjectPath: dirA, Body: []byte(`{"type":"project.event"}`)}) {
		t.Fatal("project A event with matching path should be allowed")
	}
	if server.canSendOpencodeEvent(scope, protocol.Envelope{ProjectPath: dirB, Body: []byte(`{"type":"project.event"}`)}) {
		t.Fatal("project B event with unshared path must be denied despite matching global ID")
	}
	if server.canSendOpencodeEvent(scope, protocol.Envelope{ProjectID: "global", ProjectPath: dirB, Body: []byte(`{"type":"project.event"}`)}) {
		t.Fatal("global ID cannot rescue an event with an unshared project path")
	}
	if server.canSendOpencodeEvent(scope, protocol.Envelope{ProjectID: "global", Body: []byte(`{"type":"project.event"}`)}) {
		t.Fatal("pathless global ID event must be denied when two projects share the same opencode id")
	}

	sessionAEvent := protocol.Envelope{ProjectPath: dirA, Body: []byte(`{"type":"session.status","sessionID":"ses_a"}`)}
	if !server.canSendOpencodeEvent(scope, sessionAEvent) {
		t.Fatal("known session A in shared project should be allowed")
	}
	sessionBEvent := protocol.Envelope{ProjectPath: dirB, Body: []byte(`{"type":"session.status","sessionID":"ses_b"}`)}
	if server.canSendOpencodeEvent(scope, sessionBEvent) {
		t.Fatal("known session B in unshared project must be rejected despite global ID match")
	}
	forgedPathEvent := protocol.Envelope{ProjectPath: dirA, Body: []byte(`{"type":"session.status","sessionID":"ses_b"}`)}
	if server.canSendOpencodeEvent(scope, forgedPathEvent) {
		t.Fatal("session B cannot be rescued by forging project path A")
	}
	forgedIDEvent := protocol.Envelope{ProjectID: "global", ProjectPath: dirA, Body: []byte(`{"type":"session.status","sessionID":"ses_b"}`)}
	if server.canSendOpencodeEvent(scope, forgedIDEvent) {
		t.Fatal("session B cannot be rescued by forging both project path A and global ID")
	}

	dropReasonB := server.opencodeEventDropReason(scope, protocol.Envelope{ProjectID: "global", ProjectPath: dirB, Body: []byte(`{"type":"project.event"}`)})
	if dropReasonB != "project_path_not_allowed" {
		t.Fatalf("drop reason for conflicting path B = %q, want project_path_not_allowed", dropReasonB)
	}
	dropReasonPathless := server.opencodeEventDropReason(scope, protocol.Envelope{ProjectID: "global", Body: []byte(`{"type":"project.event"}`)})
	if dropReasonPathless != "project_not_allowed" {
		t.Fatalf("drop reason for pathless global ID = %q, want project_not_allowed", dropReasonPathless)
	}
}

func TestOpencodeEventScopeIDOnlyFallbackForSingleSharedProject(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	member := createUser(t, server, adminCookie, `{"username":"alice","password":"password123","role":"member"}`)
	device := createDeviceForTest(t, server, adminCookie, "admin-mac").Device
	dirA := "/workspace/a"
	projectAID := projectMetadataIDWithSecret(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), dirA, "code-mirror-default-resource-secret")

	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_a","worktree":"/workspace/a","vcs":"git"}]`)})
	shareResourceForTest(t, server, adminCookie, resourceTypeProject, projectAID, member.ID, resourceRoleViewer)

	scope := server.opencodeEventScope(member, device.ID, resourceRoleViewer)
	if !scope.OpencodeProjectIDs["proj_a"] {
		t.Fatal("expected proj_a opencode project id in scope")
	}
	if !server.canSendOpencodeEvent(scope, protocol.Envelope{ProjectID: "proj_a", Body: []byte(`{"type":"project.event"}`)}) {
		t.Fatal("pathless event with single matching opencode project id should be allowed as fallback")
	}
	dropReason := server.opencodeEventDropReason(scope, protocol.Envelope{ProjectID: "proj_a", Body: []byte(`{"type":"project.event"}`)})
	if dropReason != "" {
		t.Fatalf("drop reason for pathless matching ID = %q, want empty (allowed)", dropReason)
	}
}

func TestOpencodeEventScopePathScopedIDsAvoidGlobalCollision(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	member := createUser(t, server, adminCookie, `{"username":"alice","password":"password123","role":"member"}`)
	device := createDeviceForTest(t, server, adminCookie, "admin-mac").Device
	dirA := "/workspace/a"
	dirB := "/workspace/b"
	projectAID := projectMetadataIDWithSecret(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), dirA, "code-mirror-default-resource-secret")
	effectiveA := "global_hash_a"
	effectiveB := "global_hash_b"

	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"` + effectiveA + `","worktree":"/workspace/a","vcs":"git"},{"id":"` + effectiveB + `","worktree":"/workspace/b","vcs":"git"}]`)})
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: dirA}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_a","title":"Session A","directory":"/workspace/a"}]`)})
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: dirB}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_b","title":"Session B","directory":"/workspace/b"}]`)})
	shareResourceForTest(t, server, adminCookie, resourceTypeProject, projectAID, member.ID, resourceRoleViewer)

	scope := server.opencodeEventScope(member, device.ID, resourceRoleViewer)
	if !scope.Allowed() || scope.FullDevice {
		t.Fatalf("expected scoped project access, got %#v", scope)
	}
	if scope.OpencodeProjectIDs["global"] {
		t.Fatal("opencodeEventScope must not contain raw 'global' opencode project id")
	}
	if !scope.OpencodeProjectIDs[effectiveA] {
		t.Fatalf("opencodeEventScope missing effective id %q for project A", effectiveA)
	}
	if scope.OpencodeProjectIDs[effectiveB] {
		t.Fatalf("opencodeEventScope must not contain effective id %q for unshared project B", effectiveB)
	}
	if !scope.ProjectPaths[dirA] {
		t.Fatalf("opencodeEventScope missing project path %q for project A", dirA)
	}
	if scope.ProjectPaths[dirB] {
		t.Fatalf("opencodeEventScope must not contain project path %q for unshared project B", dirB)
	}

	if !server.canSendOpencodeEvent(scope, protocol.Envelope{ProjectID: "global", ProjectPath: dirA, Body: []byte(`{"type":"project.event"}`)}) {
		t.Fatal("raw global id with matching project path A should be allowed")
	}
	if server.canSendOpencodeEvent(scope, protocol.Envelope{ProjectID: "global", ProjectPath: dirB, Body: []byte(`{"type":"project.event"}`)}) {
		t.Fatal("raw global id with unshared project path B must be rejected")
	}
	if server.canSendOpencodeEvent(scope, protocol.Envelope{ProjectID: "global", Body: []byte(`{"type":"project.event"}`)}) {
		t.Fatal("raw global id without project path must be rejected")
	}

	sessionAEvent := protocol.Envelope{ProjectPath: dirA, Body: []byte(`{"type":"session.status","sessionID":"ses_a"}`)}
	if !server.canSendOpencodeEvent(scope, sessionAEvent) {
		t.Fatal("known session A in shared project should be allowed")
	}
	sessionBEvent := protocol.Envelope{ProjectPath: dirB, Body: []byte(`{"type":"session.status","sessionID":"ses_b"}`)}
	if server.canSendOpencodeEvent(scope, sessionBEvent) {
		t.Fatal("known session B in unshared project must be rejected")
	}
}

func TestOpencodeEventScopeRawGlobalNeverGainsScopeEvenWhenAllProjectsVisible(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	member := createUser(t, server, adminCookie, `{"username":"alice","password":"password123","role":"member"}`)
	device := createDeviceForTest(t, server, adminCookie, "admin-mac").Device
	dirA := "/workspace/a"
	dirB := "/workspace/b"
	projectAID := projectMetadataIDWithSecret(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), dirA, "code-mirror-default-resource-secret")
	projectBID := projectMetadataIDWithSecret(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), dirB, "code-mirror-default-resource-secret")

	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"global","worktree":"/workspace/a","vcs":"git"},{"id":"global","worktree":"/workspace/b","vcs":"git"}]`)})
	shareResourceForTest(t, server, adminCookie, resourceTypeProject, projectAID, member.ID, resourceRoleViewer)
	shareResourceForTest(t, server, adminCookie, resourceTypeProject, projectBID, member.ID, resourceRoleViewer)

	scope := server.opencodeEventScope(member, device.ID, resourceRoleViewer)
	if !scope.Allowed() || scope.FullDevice {
		t.Fatalf("expected scoped project access, got %#v", scope)
	}
	if scope.OpencodeProjectIDs["global"] {
		t.Fatal("raw 'global' opencode id must never be in scope even when all projects with that id are visible")
	}
	if server.canSendOpencodeEvent(scope, protocol.Envelope{ProjectID: "global", Body: []byte(`{"type":"project.event"}`)}) {
		t.Fatal("pathless raw global event must be rejected even when all global-id projects are visible")
	}
	dropReason := server.opencodeEventDropReason(scope, protocol.Envelope{ProjectID: "global", Body: []byte(`{"type":"project.event"}`)})
	if dropReason != "project_not_allowed" {
		t.Fatalf("drop reason for pathless raw global = %q, want project_not_allowed", dropReason)
	}
}

func TestOpencodeEventScopeSessionIDDoesNotOverrideConflictingProjectPath(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	member := createUser(t, server, adminCookie, `{"username":"alice","password":"password123","role":"member"}`)
	device := createDeviceForTest(t, server, adminCookie, "admin-mac").Device
	dirAllowed := "/workspace/allowed"
	dirForbidden := "/workspace/forbidden"
	projectAllowedID := projectMetadataIDWithSecret(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), dirAllowed, "code-mirror-default-resource-secret")

	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_allowed","worktree":"/workspace/allowed","vcs":"git"},{"id":"proj_forbidden","worktree":"/workspace/forbidden","vcs":"git"}]`)})
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: dirAllowed}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_allowed","title":"Allowed","directory":"/workspace/allowed"}]`)})
	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/session", ProjectPath: dirForbidden}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"ses_forbidden","title":"Forbidden","directory":"/workspace/forbidden"}]`)})
	shareResourceForTest(t, server, adminCookie, resourceTypeProject, projectAllowedID, member.ID, resourceRoleViewer)

	scope := server.opencodeEventScope(member, device.ID, resourceRoleViewer)
	if !scope.Allowed() || scope.FullDevice {
		t.Fatalf("expected scoped project access, got %#v", scope)
	}

	samePathEvent := protocol.Envelope{ProjectPath: dirAllowed, Body: []byte(`{"type":"session.status","sessionID":"ses_allowed"}`)}
	if !server.canSendOpencodeEvent(scope, samePathEvent) {
		t.Fatal("session event with matching explicit path should be allowed")
	}

	conflictingPathEvent := protocol.Envelope{ProjectPath: dirForbidden, Body: []byte(`{"type":"session.status","sessionID":"ses_allowed"}`)}
	if server.canSendOpencodeEvent(scope, conflictingPathEvent) {
		t.Fatal("session event with conflicting explicit project path must be rejected even if session ID is authorized")
	}
	dropReason := server.opencodeEventDropReason(scope, conflictingPathEvent)
	if dropReason != "project_path_not_allowed" {
		t.Fatalf("drop reason for conflicting path = %q, want project_path_not_allowed", dropReason)
	}
}

func TestOpencodeEventScopeExplicitPathFailsClosedForEmptySessionDirectory(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	member := createUser(t, server, adminCookie, `{"username":"alice","password":"password123","role":"member"}`)
	device := createDeviceForTest(t, server, adminCookie, "admin-mac").Device
	dirAllowed := "/workspace/allowed"

	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_allowed","worktree":"/workspace/allowed","vcs":"git"}]`)})
	_, err := server.resources.db.Exec(`INSERT INTO opencode_sessions (id, device_id, owner_user_id, seen_at) VALUES (?, ?, ?, ?)`,
		"ses_sparse", device.ID, admin.ID, time.Now().UTC().Format(time.RFC3339Nano))
	if err != nil {
		t.Fatalf("insert sparse session: %v", err)
	}
	shareResourceForTest(t, server, adminCookie, resourceTypeSession, "ses_sparse", member.ID, resourceRoleViewer)

	scope := server.opencodeEventScope(member, device.ID, resourceRoleViewer)
	if !scope.SessionIDs["ses_sparse"] {
		t.Fatal("expected ses_sparse to be directly authorized via session share")
	}
	session, err := server.resources.sessionByID("ses_sparse")
	if err != nil {
		t.Fatalf("sessionByID failed: %v", err)
	}
	if session.Directory != "" {
		t.Fatalf("expected sparse session to have empty directory, got %q", session.Directory)
	}

	samePathEvent := protocol.Envelope{ProjectPath: dirAllowed, Body: []byte(`{"type":"session.status","sessionID":"ses_sparse"}`)}
	if server.canSendOpencodeEvent(scope, samePathEvent) {
		t.Fatal("session with empty stored directory must not pass explicit path check even when directory matches; path must be authoritative")
	}
	dropReason := server.opencodeEventDropReason(scope, samePathEvent)
	if dropReason != "project_path_not_allowed" {
		t.Fatalf("drop reason for sparse session with explicit path = %q, want project_path_not_allowed", dropReason)
	}

	otherPathEvent := protocol.Envelope{ProjectPath: "/workspace/other", Body: []byte(`{"type":"session.status","sessionID":"ses_sparse"}`)}
	if server.canSendOpencodeEvent(scope, otherPathEvent) {
		t.Fatal("session with empty stored directory must not pass conflicting explicit path")
	}
}

func TestOpencodeEventScopeStaleSessionIDsAfterReassociation(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)
	member := createUser(t, server, adminCookie, `{"username":"alice","password":"password123","role":"member"}`)
	device := createDeviceForTest(t, server, adminCookie, "admin-mac").Device
	dirA := "/workspace/a"
	dirB := "/workspace/b"
	projectAID := projectMetadataIDWithSecret(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), dirA, "code-mirror-default-resource-secret")
	projectBID := projectMetadataIDWithSecret(device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), dirB, "code-mirror-default-resource-secret")

	server.cacheOpencodeMetadata(admin.ID, device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"proj_a","worktree":"/workspace/a","vcs":"git"},{"id":"proj_b","worktree":"/workspace/b","vcs":"git"}]`)})
	_, err := server.resources.db.Exec(`INSERT INTO opencode_sessions (id, device_id, project_id, directory, owner_user_id, seen_at) VALUES (?, ?, ?, ?, ?, ?)`,
		"ses_move", device.ID, projectAID, dirA, admin.ID, time.Now().UTC().Format(time.RFC3339Nano))
	if err != nil {
		t.Fatalf("insert session: %v", err)
	}
	shareResourceForTest(t, server, adminCookie, resourceTypeProject, projectAID, member.ID, resourceRoleViewer)

	scope := server.opencodeEventScope(member, device.ID, resourceRoleViewer)
	if !scope.SessionIDs["ses_move"] {
		t.Fatal("expected ses_move to be authorized via project A share before reassociation")
	}

	_, err = server.resources.db.Exec(`UPDATE opencode_sessions SET directory = ?, project_id = ? WHERE id = ?`,
		dirB, projectBID, "ses_move")
	if err != nil {
		t.Fatalf("reassociate session to project B: %v", err)
	}

	staleScopeEvent := protocol.Envelope{ProjectPath: dirB, Body: []byte(`{"type":"session.status","sessionID":"ses_move"}`)}
	if server.canSendOpencodeEvent(scope, staleScopeEvent) {
		t.Fatal("event with explicit path B must not pass with stale scope after session moved to unshared project B")
	}

	shareResourceForTest(t, server, adminCookie, resourceTypeProject, projectBID, member.ID, resourceRoleViewer)
	freshScope := server.opencodeEventScope(member, device.ID, resourceRoleViewer)
	if !server.canSendOpencodeEvent(freshScope, staleScopeEvent) {
		t.Fatal("event with explicit path B should pass after project B is shared and scope recalculated")
	}
}

func TestGrantEventHubPublishesOnlyToTargetUser(t *testing.T) {
	hub := newGrantEventHub()
	targetCh, releaseTarget := hub.subscribe("usr_target")
	defer releaseTarget()
	otherCh, releaseOther := hub.subscribe("usr_other")
	defer releaseOther()

	hub.send(grantEvent{TargetUserID: "usr_target", ResourceType: resourceTypeSession, ResourceID: "ses_1", Role: resourceRoleOperator, Action: "upsert"})

	select {
	case event := <-targetCh:
		if event.ResourceID != "ses_1" || event.Role != resourceRoleOperator {
			t.Fatalf("unexpected grant event: %#v", event)
		}
	case <-time.After(time.Second):
		t.Fatal("expected target user to receive grant event")
	}
	select {
	case event := <-otherCh:
		t.Fatalf("expected other user not to receive grant event, got %#v", event)
	case <-time.After(20 * time.Millisecond):
	}
}

func TestSessionPreferenceEventHubPublishesOnlyMinimalPayloadToTargetUser(t *testing.T) {
	hub := newSessionPreferenceEventHub()
	targetCh, releaseTarget := hub.subscribe("usr_target")
	defer releaseTarget()
	otherCh, releaseOther := hub.subscribe("usr_other")
	defer releaseOther()

	hub.send(sessionPreferenceEvent{TargetUserID: "usr_target", DeviceID: "dev_1", ProjectID: "proj_1", Revision: 3})

	select {
	case event := <-targetCh:
		if event.DeviceID != "dev_1" || event.ProjectID != "proj_1" || event.Revision != 3 {
			t.Fatalf("unexpected preference event: %#v", event)
		}
		body, err := json.Marshal(event)
		if err != nil {
			t.Fatalf("marshal preference event: %v", err)
		}
		if string(body) != `{"deviceId":"dev_1","projectId":"proj_1","revision":"3"}` {
			t.Fatalf("unexpected preference event payload: %s", body)
		}
	case <-time.After(time.Second):
		t.Fatal("expected target user to receive preference event")
	}
	select {
	case event := <-otherCh:
		t.Fatalf("expected other user not to receive preference event, got %#v", event)
	case <-time.After(20 * time.Millisecond):
	}
}

func TestSessionPreferenceEventHubPublishOverflowCoalescesHighestRevision(t *testing.T) {
	hub := &sessionPreferenceEventHub{
		publish: make(chan sessionPreferenceEvent, 4),
		pending: map[sessionPreferenceKey]sessionPreferenceEvent{},
	}
	event := func(userID string, revision int64) sessionPreferenceEvent {
		return sessionPreferenceEvent{TargetUserID: userID, DeviceID: "dev_1", ProjectID: "proj_1", Revision: revision}
	}
	for i := int64(1); i <= 4; i++ {
		hub.publish <- event("usr_target", i)
	}
	// The publish queue is full, so a burst of revisions for the same key must
	// coalesce into a single pending highest revision instead of being dropped.
	hub.send(event("usr_target", 5))
	hub.send(event("usr_target", 7))
	hub.send(event("usr_target", 6))
	hub.send(event("usr_target", 4))
	// A different recipient overflows under its own key and never displaces or
	// aliases the target's pending revision.
	hub.send(event("usr_other", 100))
	hub.send(event("usr_other", 99))

	key := sessionPreferenceKey{UserID: "usr_target", DeviceID: "dev_1", ProjectID: "proj_1"}
	otherKey := sessionPreferenceKey{UserID: "usr_other", DeviceID: "dev_1", ProjectID: "proj_1"}
	hub.pendingMu.Lock()
	pendingTarget, targetOK := hub.pending[key]
	pendingOther, otherOK := hub.pending[otherKey]
	hub.pendingMu.Unlock()
	if !targetOK || pendingTarget.Revision != 7 {
		t.Fatalf("expected coalesced target pending revision 7, got %#v (ok=%v)", pendingTarget, targetOK)
	}
	if !otherOK || pendingOther.Revision != 100 {
		t.Fatalf("expected coalesced other pending revision 100, got %#v (ok=%v)", pendingOther, otherOK)
	}
	if len(hub.pending) != 2 {
		t.Fatalf("expected two pending entries, got %d", len(hub.pending))
	}

	// Once capacity returns the highest revisions are enqueued after the
	// originally queued revisions; intermediate revisions are discarded.
	var delivered []sessionPreferenceEvent
	for len(hub.publish) > 0 {
		delivered = append(delivered, <-hub.publish)
	}
	hub.drainPending()
	for len(hub.publish) > 0 {
		delivered = append(delivered, <-hub.publish)
	}
	if len(delivered) != 6 {
		t.Fatalf("expected 6 delivered events, got %d: %#v", len(delivered), delivered)
	}
	var targetHighest, otherHighest int64
	for _, event := range delivered {
		switch event.TargetUserID {
		case "usr_target":
			if event.Revision > targetHighest {
				targetHighest = event.Revision
			}
		case "usr_other":
			if event.Revision > otherHighest {
				otherHighest = event.Revision
			}
		}
	}
	if targetHighest != 7 {
		t.Fatalf("expected target highest revision 7 delivered, got %d (all %#v)", targetHighest, delivered)
	}
	if otherHighest != 100 {
		t.Fatalf("expected other highest revision 100 delivered, got %d (all %#v)", otherHighest, delivered)
	}
	for _, event := range delivered[:4] {
		if event.TargetUserID != "usr_target" || event.Revision < 1 || event.Revision > 4 {
			t.Fatalf("unexpected originally queued event: %#v", event)
		}
	}
}

func TestSessionPreferenceEventHubSubscriberOverflowDeliversHighestRevision(t *testing.T) {
	hub := newSessionPreferenceEventHub()
	targetCh, releaseTarget := hub.subscribe("usr_target")
	defer releaseTarget()

	// The subscriber channel (capacity 16) is never drained during the burst,
	// so the hub must coalesce per subscriber instead of dropping events. The
	// final revision must still be delivered once capacity returns.
	for revision := int64(1); revision <= 100; revision++ {
		hub.send(sessionPreferenceEvent{TargetUserID: "usr_target", DeviceID: "dev_1", ProjectID: "proj_1", Revision: revision})
	}
	// A follow-up event flushes publish-level pending and coalesced subscriber
	// state once the channel frees up.
	hub.send(sessionPreferenceEvent{TargetUserID: "usr_target", DeviceID: "dev_2", ProjectID: "proj_2", Revision: 9})

	key1 := sessionPreferenceKey{UserID: "usr_target", DeviceID: "dev_1", ProjectID: "proj_1"}
	key2 := sessionPreferenceKey{UserID: "usr_target", DeviceID: "dev_2", ProjectID: "proj_2"}
	highest := map[sessionPreferenceKey]int64{}
	var highestEvent sessionPreferenceEvent
	seen := func() bool {
		select {
		case event := <-targetCh:
			if event.Revision >= highest[key1] && event.TargetUserID == key1.UserID && event.DeviceID == key1.DeviceID && event.ProjectID == key1.ProjectID {
				highestEvent = event
			}
			key := sessionPreferenceKey{UserID: event.TargetUserID, DeviceID: event.DeviceID, ProjectID: event.ProjectID}
			if event.Revision > highest[key] {
				highest[key] = event.Revision
			}
		default:
		}
		return highest[key1] == 100 && highest[key2] == 9
	}
	waitForCondition(t, seen)

	if got := highest[key1]; got != 100 {
		t.Fatalf("expected highest revision 100 delivered to target subscriber, got %d", got)
	}
	if got := highest[key2]; got != 9 {
		t.Fatalf("expected follow-up revision 9 delivered to target subscriber, got %d", got)
	}
	// The delivered control carries the minimal Cloud payload and never leaks
	// the recipient identity that routing depends on.
	body, err := json.Marshal(highestEvent)
	if err != nil {
		t.Fatalf("marshal preference event: %v", err)
	}
	if string(body) != `{"deviceId":"dev_1","projectId":"proj_1","revision":"100"}` {
		t.Fatalf("unexpected highest revision payload: %s", body)
	}
}

func TestSessionPreferenceEventHubOverflowIsolatesUsers(t *testing.T) {
	hub := newSessionPreferenceEventHub()
	targetCh, releaseTarget := hub.subscribe("usr_target")
	defer releaseTarget()
	otherCh, releaseOther := hub.subscribe("usr_other")
	defer releaseOther()

	for revision := int64(1); revision <= 100; revision++ {
		hub.send(sessionPreferenceEvent{TargetUserID: "usr_target", DeviceID: "dev_1", ProjectID: "proj_1", Revision: revision})
	}
	hub.send(sessionPreferenceEvent{TargetUserID: "usr_other", DeviceID: "dev_2", ProjectID: "proj_2", Revision: 3})

	// The target must never receive the other user's event even under overflow.
	sawTargetHighest := false
	waitForCondition(t, func() bool {
		select {
		case event := <-targetCh:
			if event.TargetUserID == "usr_other" {
				t.Fatalf("target received another user's preference event: %#v", event)
			}
			if event.DeviceID == "dev_1" && event.Revision == 100 {
				sawTargetHighest = true
			}
		default:
		}
		return sawTargetHighest
	})
	select {
	case event := <-targetCh:
		if event.TargetUserID == "usr_other" {
			t.Fatalf("target received another user's preference event: %#v", event)
		}
	case <-time.After(50 * time.Millisecond):
	}
	select {
	case event := <-otherCh:
		if event.TargetUserID != "usr_other" || event.DeviceID != "dev_2" || event.ProjectID != "proj_2" || event.Revision != 3 {
			t.Fatalf("unexpected other-user event: %#v", event)
		}
	case <-time.After(time.Second):
		t.Fatal("expected other user preference event")
	}
}

func TestSessionPreferenceEventHubOverflowStressNoDeadlock(t *testing.T) {
	hub := newSessionPreferenceEventHub()
	targetCh, release := hub.subscribe("usr_target")

	const workers = 8
	const perWorker = 200
	var wg sync.WaitGroup
	for worker := 0; worker < workers; worker++ {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for i := 0; i < perWorker; i++ {
				revision := int64(worker*perWorker + i + 1)
				hub.send(sessionPreferenceEvent{TargetUserID: "usr_target", DeviceID: "dev_1", ProjectID: "proj_1", Revision: revision})
			}
		}(worker)
	}

	var highest int64
	var highestMu sync.Mutex
	readerDone := make(chan struct{})
	go func() {
		for event := range targetCh {
			highestMu.Lock()
			if event.Revision > highest {
				highest = event.Revision
			}
			highestMu.Unlock()
		}
		close(readerDone)
	}()

	sendsDone := make(chan struct{})
	go func() {
		wg.Wait()
		close(sendsDone)
	}()
	select {
	case <-sendsDone:
	case <-time.After(5 * time.Second):
		t.Fatal("preference sends deadlocked")
	}
	waitForCondition(t, func() bool {
		highestMu.Lock()
		defer highestMu.Unlock()
		return highest == workers*perWorker
	})
	release()
	select {
	case <-readerDone:
	case <-time.After(time.Second):
		t.Fatal("reader did not finish after unregister")
	}
}

func TestDeviceControlEventsWSForwardsOnlyDeviceControlEvents(t *testing.T) {
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: t.TempDir() + "/cloud.db", DirectSTUNURLs: []string{"stun:stun.example.com:3478"}})
	cookie := login(t, server)
	device := createDeviceForTest(t, server, cookie, "macbook")
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var agentEventSubscriptions int32
	go runEventAgent(t, ctx, testServer.URL, device.Device.ID, device.Token, &agentEventSubscriptions, make(chan struct{}))
	waitForTunnel(t, server, device.Device.ID)

	conn := openControlEventsWS(t, testServer.URL, device.Device.ID, cookie)
	defer conn.Close(websocket.StatusNormalClosure, "")
	if event := readControlEvent(t, ctx, conn); event.Event != "connected" {
		t.Fatalf("first event = %#v", event)
	}
	if got := atomic.LoadInt32(&agentEventSubscriptions); got != 0 {
		t.Fatalf("control stream created %d Agent event subscriptions", got)
	}
	server.eventBridges.mu.Lock()
	bridgeCount := len(server.eventBridges.bridges)
	server.eventBridges.mu.Unlock()
	if bridgeCount != 0 {
		t.Fatalf("control stream created %d Agent event bridges", bridgeCount)
	}
	user := currentUser(t, server, cookie)
	server.grantEvents.send(grantEvent{TargetUserID: user.ID, DeviceID: device.Device.ID, ResourceType: resourceTypeDevice, ResourceID: device.Device.ID, Action: "upsert"})
	if event := readControlEvent(t, ctx, conn); event.Event != "resource_grants_changed" || !event.CloudOrigin || event.Body.(map[string]any)["deviceId"] != device.Device.ID {
		t.Fatalf("grant event = %#v", event)
	}
	server.preferenceEvents.send(sessionPreferenceEvent{TargetUserID: user.ID, DeviceID: "other-device", ProjectID: "other", Revision: 1})
	server.preferenceEvents.send(sessionPreferenceEvent{TargetUserID: user.ID, DeviceID: device.Device.ID, ProjectID: "project", Revision: 2})
	if event := readControlEvent(t, ctx, conn); event.Event != "session_preferences_changed" || !event.CloudOrigin || event.ProjectID != "project" {
		t.Fatalf("preference event = %#v", event)
	}
	if got := atomic.LoadInt32(&agentEventSubscriptions); got != 0 {
		t.Fatalf("control stream created %d Agent event subscriptions", got)
	}
}

func TestDeviceControlEventsWSReconcilesHighestPreferenceRevisionWithCloudProvenance(t *testing.T) {
	server := NewServer(Config{Username: "admin", Password: "secret", DBPath: t.TempDir() + "/cloud.db", DirectSTUNURLs: []string{"stun:stun.example.com:3478"}})
	cookie := login(t, server)
	device := createDeviceForTest(t, server, cookie, "macbook")
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	conn := openControlEventsWS(t, testServer.URL, device.Device.ID, cookie)
	defer conn.Close(websocket.StatusNormalClosure, "")
	if event := readControlEvent(t, ctx, conn); event.Event != "connected" {
		t.Fatalf("first event = %#v", event)
	}
	user := currentUser(t, server, cookie)

	// Burst revisions for the same device/project. Under subscriber or publish
	// queue pressure the hub must coalesce to the highest revision instead of
	// dropping it, and the frame must arrive with Cloud provenance.
	const highest = int64(1000)
	for revision := int64(1); revision <= highest; revision++ {
		server.preferenceEvents.send(sessionPreferenceEvent{TargetUserID: user.ID, DeviceID: device.Device.ID, ProjectID: "project", Revision: revision})
	}

	highestText := strconv.FormatInt(highest, 10)
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		event := readControlEvent(t, ctx, conn)
		if event.Event != "session_preferences_changed" {
			continue
		}
		body, ok := event.Body.(map[string]any)
		if !ok || body["revision"] != highestText {
			continue
		}
		if !event.CloudOrigin || event.ProjectID != "project" || body["deviceId"] != device.Device.ID {
			t.Fatalf("highest revision frame missing Cloud provenance: %#v", event)
		}
		return
	}
	t.Fatalf("control stream never reconciled to highest preference revision %d", highest)
}

type controlEvent struct {
	Event       string `json:"event"`
	CloudOrigin bool   `json:"cloudOrigin"`
	ProjectID   string `json:"projectId"`
	Body        any    `json:"body"`
}

func openControlEventsWS(t *testing.T, serverURL string, deviceID string, cookie *http.Cookie) *websocket.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	url := "ws" + strings.TrimPrefix(serverURL, "http") + "/api/devices/" + deviceID + "/control/events/ws"
	conn, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: http.Header{"Cookie": []string{cookie.String()}}})
	if err != nil {
		t.Fatalf("open control events websocket: %v", err)
	}
	return conn
}

func readControlEvent(t *testing.T, ctx context.Context, conn *websocket.Conn) controlEvent {
	t.Helper()
	readCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	_, body, err := conn.Read(readCtx)
	if err != nil {
		t.Fatalf("read control event: %v", err)
	}
	reader, err := gzip.NewReader(bytes.NewReader(body))
	if err != nil {
		t.Fatalf("open control event gzip: %v", err)
	}
	defer reader.Close()
	var event controlEvent
	if err := json.NewDecoder(reader).Decode(&event); err != nil {
		t.Fatalf("decode control event: %v", err)
	}
	return event
}

func TestDeviceOpencodeEventsSubscribesAfterOfflineAgentReconnects(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	device, token, err := server.devices.create("", "macbook")
	if err != nil {
		t.Fatalf("create device: %v", err)
	}
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	cookie := login(t, server)

	response, reader := openEventStream(t, testServer.URL, device.ID, cookie, "")
	defer response.Body.Close()
	waitForSSE(t, reader, `"event":"agent_offline"`)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var eventRequests int32
	sendEvent := make(chan struct{})
	go runEventAgent(t, ctx, testServer.URL, device.ID, token, &eventRequests, sendEvent)
	waitForTunnel(t, server, device.ID)
	waitForCondition(t, func() bool { return atomic.LoadInt32(&eventRequests) == 1 })
	waitForSSE(t, reader, `"event":"connected"`)
	close(sendEvent)
	waitForSSE(t, reader, "event: opencode")
}

func TestDeviceOpencodeEventsSharesAgentSubscriptionPerDevice(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	device, token, err := server.devices.create("", "macbook")
	if err != nil {
		t.Fatalf("create device: %v", err)
	}
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var eventRequests int32
	sendEvent := make(chan struct{})
	go runEventAgent(t, ctx, testServer.URL, device.ID, token, &eventRequests, sendEvent)
	waitForTunnel(t, server, device.ID)

	cookie := login(t, server)
	firstResponse, firstReader := openEventStream(t, testServer.URL, device.ID, cookie, "?projectPath=/workspace/other")
	defer firstResponse.Body.Close()
	secondResponse, secondReader := openEventStream(t, testServer.URL, device.ID, cookie, "")
	defer secondResponse.Body.Close()
	waitForSSE(t, firstReader, `"event":"connected"`)
	waitForSSE(t, secondReader, `"event":"connected"`)

	waitForCondition(t, func() bool { return atomic.LoadInt32(&eventRequests) == 1 })
	close(sendEvent)
	waitForSSE(t, firstReader, "event: opencode")
	waitForSSE(t, secondReader, "event: opencode")
	if got := atomic.LoadInt32(&eventRequests); got != 1 {
		t.Fatalf("expected one Agent /event subscription, got %d", got)
	}
}

func TestDeviceOpencodeEventsResubscribesAfterTunnelReplacement(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	device, token, err := server.devices.create("", "macbook")
	if err != nil {
		t.Fatalf("create device: %v", err)
	}
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()

	firstCtx, firstCancel := context.WithCancel(context.Background())
	defer firstCancel()
	var eventRequests int32
	firstEvent := make(chan struct{})
	go runEventAgent(t, firstCtx, testServer.URL, device.ID, token, &eventRequests, firstEvent)
	waitForTunnel(t, server, device.ID)

	cookie := login(t, server)
	response, reader := openEventStream(t, testServer.URL, device.ID, cookie, "")
	defer response.Body.Close()
	waitForSSE(t, reader, `"event":"connected"`)
	waitForCondition(t, func() bool { return atomic.LoadInt32(&eventRequests) == 1 })

	secondCtx, secondCancel := context.WithCancel(context.Background())
	defer secondCancel()
	secondEvent := make(chan struct{})
	go runEventAgent(t, secondCtx, testServer.URL, device.ID, token, &eventRequests, secondEvent)
	waitForTunnel(t, server, device.ID)
	firstCancel()
	waitForSSE(t, reader, `"event":"event_subscribe_failed"`)
	secondResponse, secondReader := openEventStream(t, testServer.URL, device.ID, cookie, "")
	defer secondResponse.Body.Close()
	waitForCondition(t, func() bool { return atomic.LoadInt32(&eventRequests) == 2 })
	waitForSSE(t, secondReader, `"event":"connected"`)
	close(secondEvent)
	waitForSSE(t, secondReader, "event: opencode")
}

func runEventAgent(t *testing.T, ctx context.Context, serverURL string, deviceID string, token string, eventRequests *int32, sendEvent <-chan struct{}) {
	t.Helper()
	url := "ws" + strings.TrimPrefix(serverURL, "http") + "/agent/connect?deviceId=" + deviceID
	headers := http.Header{}
	headers.Set("Authorization", "Bearer "+token)
	conn, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: headers})
	if err != nil {
		return
	}
	defer conn.Close(websocket.StatusNormalClosure, "")

	var writeMu sync.Mutex
	for {
		var request protocol.Envelope
		if err := wsjson.Read(ctx, conn, &request); err != nil {
			return
		}
		if request.Type != protocol.MessageTypeRequest {
			continue
		}
		response := protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK}
		if request.Path == "/event" && request.Method == http.MethodGet {
			atomic.AddInt32(eventRequests, 1)
			subscriptionID := request.SubscriptionID
			go func() {
				select {
				case <-ctx.Done():
					return
				case <-sendEvent:
				}
				writeMu.Lock()
				_ = wsjson.Write(ctx, conn, protocol.Envelope{Type: protocol.MessageTypeEvent, SubscriptionID: subscriptionID, Event: "opencode", ProjectPath: "/workspace/project", Body: []byte(`{"type":"session.status","sessionID":"ses_123","status":"idle"}`)})
				writeMu.Unlock()
			}()
		}
		writeMu.Lock()
		err := wsjson.Write(ctx, conn, response)
		writeMu.Unlock()
		if err != nil {
			return
		}
	}
}

func openEventStream(t *testing.T, serverURL string, deviceID string, cookie *http.Cookie, query string) (*http.Response, *bufio.Reader) {
	t.Helper()
	request, err := http.NewRequest(http.MethodGet, serverURL+"/api/devices/"+deviceID+"/opencode/events"+query, nil)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	request.AddCookie(cookie)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("open event stream: %v", err)
	}
	if response.StatusCode != http.StatusOK {
		response.Body.Close()
		t.Fatalf("expected event stream status %d, got %d", http.StatusOK, response.StatusCode)
	}
	return response, bufio.NewReader(response.Body)
}

func waitForSSE(t *testing.T, reader *bufio.Reader, text string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		line, err := reader.ReadString('\n')
		if err != nil {
			t.Fatalf("read event stream: %v", err)
		}
		if strings.Contains(line, text) {
			return
		}
	}
	t.Fatalf("event stream did not contain %q before timeout", text)
}

func waitForCondition(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if condition() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("condition was not met before timeout")
}
