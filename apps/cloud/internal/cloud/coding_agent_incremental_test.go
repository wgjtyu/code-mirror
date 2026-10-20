package cloud

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"code-mirror/packages/protocol"
)

func TestDecodePiPublicRequestAcceptsChatHistoryAnchor(t *testing.T) {
	const (
		sessionID = "pis_y9zWZcih9zcw6pfqFK9jc7sqmsZ53aNI"
		anchor    = "pim_5dcNSsx-OJRyNpENsgNG30zfJ-aKGyFa"
		path      = "/api/devices/dev_1/coding-agent"
	)
	for name, testCase := range map[string]struct {
		body string
		want string
	}{
		"legacy": {body: `{"operation":"chat.history","sessionId":"` + sessionID + `"}`},
		"anchor": {body: `{"operation":"chat.history","sessionId":"` + sessionID + `","afterMessageId":"` + anchor + `"}`, want: anchor},
	} {
		t.Run(name, func(t *testing.T) {
			request := httptest.NewRequest(http.MethodPost, path, strings.NewReader(testCase.body))
			operation, body, err := decodePiPublicRequest(request)
			if err != nil {
				t.Fatalf("decode request: %v", err)
			}
			if operation != protocol.PiOpChatHistory {
				t.Fatalf("operation = %q, want %q", operation, protocol.PiOpChatHistory)
			}
			cmd, err := (&Server{}).buildAgentCommand(operation, piAuthContext{projectPath: "/work/project", nativeID: "native_1"}, body)
			if err != nil {
				t.Fatalf("build command: %v", err)
			}
			if err := cmd.Validate(); err != nil {
				t.Fatalf("validate command: %v", err)
			}
			if cmd.AfterMessageID != testCase.want {
				t.Fatalf("afterMessageId = %q, want %q", cmd.AfterMessageID, testCase.want)
			}
		})
	}
}

func TestDecodePiPublicRequestRejectsChatHistoryAnchorViolations(t *testing.T) {
	const (
		sessionID = "pis_y9zWZcih9zcw6pfqFK9jc7sqmsZ53aNI"
		anchor    = "pim_5dcNSsx-OJRyNpENsgNG30zfJ-aKGyFa"
		path      = "/api/devices/dev_1/coding-agent"
	)
	for name, body := range map[string]string{
		"unknown key":     `{"operation":"chat.history","sessionId":"` + sessionID + `","afterMessageId":"` + anchor + `","extra":1}`,
		"null anchor":     `{"operation":"chat.history","sessionId":"` + sessionID + `","afterMessageId":null}`,
		"other operation": `{"operation":"session.get","sessionId":"` + sessionID + `","afterMessageId":"` + anchor + `"}`,
	} {
		t.Run(name, func(t *testing.T) {
			request := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
			if _, _, err := decodePiPublicRequest(request); err == nil {
				t.Fatal("violating request accepted")
			}
		})
	}
}

func TestAuthorizeAndResolveAcceptsChatHistoryAnchor(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	dev := createTestPiDevice(t, server)
	adminCookie := login(t, server)
	admin := currentUser(t, server, adminCookie)

	const (
		projectDir = "/opt/cm-root/history-anchor"
		nativeID   = "native_history_anchor"
	)
	projectID := server.resources.projectMetadataID(dev.ID, string(protocol.BackendKindPi), string(protocol.BackendKindPi), projectDir)
	now := time.Now().UTC()
	sessionID := PiSessionID(dev.ID, projectDir, nativeID, server.resources.hmacSecret)
	row := &piSessionRow{
		ID: sessionID, DeviceID: dev.ID, ProjectID: projectID,
		OwnerUserID: server.devices.ownerUserID(dev.ID), NativeID: nativeID,
		Cwd: projectDir, Active: true, CreatedAt: now, ModifiedAt: now, SeenAt: now,
	}
	if err := server.upsertPiSession(row); err != nil {
		t.Fatalf("seed session: %v", err)
	}

	body := json.RawMessage(`{"operation":"chat.history","sessionId":"` + sessionID + `","afterMessageId":"pim_abc"}`)
	authCtx, err := server.authorizeAndResolve(admin, dev.ID, protocol.PiOpChatHistory, body)
	if err != nil {
		t.Fatalf("authorize anchored chat.history: %v", err)
	}
	if authCtx.nativeID != nativeID || authCtx.projectPath != projectDir {
		t.Fatalf("unexpected auth context %#v", authCtx)
	}
}

func TestBuildAgentCommandChatHistoryAnchor(t *testing.T) {
	server := &Server{}
	auth := piAuthContext{projectPath: "/work/project", nativeID: "native_1"}
	for name, testCase := range map[string]struct {
		body string
		want string
	}{
		"legacy": {body: `{"operation":"chat.history","sessionId":"pis_x"}`},
		"anchor": {body: `{"operation":"chat.history","sessionId":"pis_x","afterMessageId":"pim_abc"}`, want: "pim_abc"},
		"empty":  {body: ``},
	} {
		t.Run(name, func(t *testing.T) {
			cmd, err := server.buildAgentCommand(protocol.PiOpChatHistory, auth, json.RawMessage(testCase.body))
			if err != nil {
				t.Fatalf("build command: %v", err)
			}
			if err := cmd.Validate(); err != nil {
				t.Fatalf("validate command: %v", err)
			}
			if cmd.AfterMessageID != testCase.want {
				t.Fatalf("afterMessageId = %q, want %q", cmd.AfterMessageID, testCase.want)
			}
		})
	}
	if _, err := server.buildAgentCommand(protocol.PiOpChatHistory, auth, json.RawMessage(`{"afterMessageId":"pim_abc","extra":1}`)); err == nil {
		t.Fatal("unknown history field accepted")
	}
	cmd, err := server.buildAgentCommand(protocol.PiOpChatHistory, auth, json.RawMessage(`{"afterMessageId":"bad id"}`))
	if err == nil && cmd.Validate() == nil {
		t.Fatal("invalid anchor accepted")
	}
}

func TestPiEventBaselineFromRequest(t *testing.T) {
	meta := &piSessionRow{ID: "pis_1", NativeID: "native_1", Cwd: "/work/proj"}
	request := httptest.NewRequest(http.MethodGet, "/?sessionId=pis_1&baselineSessionId=pis_1&baselineMessageId=pim_abc", nil)
	baseline, err := piEventBaselineFromRequest(request, meta)
	if err != nil || baseline.SessionID != "native_1" || baseline.Cwd != "/work/proj" || baseline.MessageID != "pim_abc" {
		t.Fatalf("baseline = %+v err=%v", baseline, err)
	}
	request = httptest.NewRequest(http.MethodGet, "/?sessionId=pis_1&baselineSessionId=pis_2&baselineMessageId=pim_abc", nil)
	if _, err := piEventBaselineFromRequest(request, meta); err == nil {
		t.Fatal("mismatched baseline session accepted")
	}
	request = httptest.NewRequest(http.MethodGet, "/?sessionId=pis_1&baselineMessageId=bad%20id", nil)
	if _, err := piEventBaselineFromRequest(request, meta); err == nil {
		t.Fatal("invalid baseline message accepted")
	}
}

func TestSinglePiEventSessionIDAllowsBaseline(t *testing.T) {
	request := httptest.NewRequest(http.MethodGet, "/?sessionId=pis_1&baselineSessionId=pis_1&baselineMessageId=pim_abc", nil)
	if sessionID, ok := singlePiEventSessionID(request); !ok || sessionID != "pis_1" {
		t.Fatalf("baseline query rejected: %q %t", sessionID, ok)
	}
	request = httptest.NewRequest(http.MethodGet, "/?sessionId=pis_1&extra=1", nil)
	if _, ok := singlePiEventSessionID(request); ok {
		t.Fatal("unexpected query key accepted")
	}
}

func TestPiCatalogIndexPreservesTitleAndActivity(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	device := createDeviceForTestBackend(t, server, cookie, "pi", string(protocol.BackendKindPi)).Device
	meta := insertPiEventSession(t, server, device, user.ID, "/work/proj", "native_1")
	if _, err := server.resources.db.Exec(
		`UPDATE pi_sessions SET title = ?, modified_at = ? WHERE id = ?`,
		"Old title", "2026-01-01T00:00:00Z", meta.ID,
	); err != nil {
		t.Fatalf("seed session: %v", err)
	}
	scope, err := server.piInteractionScope(user, device.ID)
	if err != nil {
		t.Fatalf("scope: %v", err)
	}
	server.applyPiCatalogIndex(device.ID, protocol.PiSessionStatusIndexEvent{
		Type: "session-status-index.replaced", Epoch: "abcdefghijklmnop", Sequence: 1,
		Refs: []protocol.PiSessionStatusIndexRef{{SessionID: "native_1", Cwd: "/work/proj", Status: "idle"}},
	}, scope)
	var title, modified string
	if err := server.resources.db.QueryRow(`SELECT title, modified_at FROM pi_sessions WHERE id = ?`, meta.ID).Scan(&title, &modified); err != nil {
		t.Fatalf("read session: %v", err)
	}
	if title != "Old title" {
		t.Fatalf("title overwritten: %q", title)
	}
	if modified != "2026-01-01T00:00:00Z" {
		t.Fatalf("modified_at overwritten: %q", modified)
	}
	project, err := server.resources.projectByDirectory(device.ID, string(protocol.BackendKindPi), string(protocol.BackendKindPi), "/work/proj")
	if err != nil {
		t.Fatalf("project: %v", err)
	}
	cards, _, ok := server.piCatalogCards(device.ID, project)
	if !ok || len(cards) != 1 {
		t.Fatalf("cards = %+v ok=%t", cards, ok)
	}
	if cards[0].Title != "Old title" {
		t.Fatalf("card title = %q", cards[0].Title)
	}
	want := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	if cards[0].LastActivityTime != want {
		t.Fatalf("last activity = %d want %d", cards[0].LastActivityTime, want)
	}
}
