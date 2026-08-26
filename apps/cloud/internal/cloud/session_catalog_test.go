package cloud

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"code-mirror/packages/protocol"
	"nhooyr.io/websocket"
	"nhooyr.io/websocket/wsjson"
)

func TestSessionCatalogAgentErrorClassification(t *testing.T) {
	tests := []struct {
		name        string
		agentStatus int
		wantStatus  int
		wantCode    string
	}{
		{name: "scope", agentStatus: http.StatusBadRequest, wantStatus: http.StatusBadRequest, wantCode: "project_scope_invalid"},
		{name: "busy", agentStatus: http.StatusTooManyRequests, wantStatus: http.StatusTooManyRequests, wantCode: "agent_busy"},
		{name: "unavailable", agentStatus: http.StatusServiceUnavailable, wantStatus: http.StatusServiceUnavailable, wantCode: "agent_unavailable"},
		{name: "unsupported", agentStatus: http.StatusNotFound, wantStatus: http.StatusNotImplemented, wantCode: "session_catalog_unsupported"},
		{name: "failure", agentStatus: http.StatusInternalServerError, wantStatus: http.StatusBadGateway, wantCode: "agent_request_failed"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			err := newSessionCatalogAgentError(protocol.Envelope{Status: test.agentStatus})
			var agentErr *sessionCatalogAgentError
			if !errors.As(err, &agentErr) {
				t.Fatalf("error type = %T, want *sessionCatalogAgentError", err)
			}
			if agentErr.status != test.wantStatus || agentErr.code != test.wantCode {
				t.Fatalf("classification = (%d, %q), want (%d, %q)", agentErr.status, agentErr.code, test.wantStatus, test.wantCode)
			}
			if errorCodeForSessionCatalog(err) != test.wantCode {
				t.Fatalf("error code = %q, want %q", errorCodeForSessionCatalog(err), test.wantCode)
			}
		})
	}
}

func TestComposeProjectSessionCardsOrdersStatesAndFilters(t *testing.T) {
	server, cookie, user, device, project := seedSessionCatalogProject(t)
	server.resources.upsertSessions(user.ID, device.ID, string(protocol.BackendKindOpencode), project.Directory, []byte(`[
{"id":"ses_old_star","title":"Old star","updatedAt":"2026-01-01T00:00:00Z"},
{"id":"ses_archived","title":"Archived","updatedAt":"2026-01-01T00:00:00Z"},
{"id":"ses_hidden","title":"Hidden","updatedAt":"2026-01-01T00:00:00Z"}
]`), true)
	for _, update := range []struct{ id, state string }{{"ses_old_star", sessionPreferenceStarred}, {"ses_archived", sessionPreferenceArchived}} {
		session, err := server.resources.sessionByID(update.id)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := server.resources.updateSessionPreference(user.ID, session, update.state); err != nil {
			t.Fatal(err)
		}
	}
	preferences, err := server.resources.listSessionPreferences(user.ID, device.ID, project.ID)
	if err != nil {
		t.Fatal(err)
	}
	cards := []protocol.SessionCatalogCard{
		{ID: "ses_new", LastActivityTime: 400},
		{ID: "ses_malformed_child", ParentID: "ses_new", LastActivityTime: 1000},
		{ID: "ses_old_star", LastActivityTime: 1},
		{ID: "ses_archived", LastActivityTime: 900},
		{ID: "ses_tie_a", LastActivityTime: 100},
		{ID: "ses_tie_b", LastActivityTime: 100},
	}
	server.resources.upsertSessions(user.ID, device.ID, string(protocol.BackendKindOpencode), project.Directory, []byte(`[{"id":"ses_new"},{"id":"ses_tie_a"},{"id":"ses_tie_b"}]`))
	active, archivedCount := server.composeProjectSessionCards(user, project, cards, preferences.Preferences, "active")
	if archivedCount != 1 || len(active) != 4 || active[0].ID != "ses_old_star" || active[1].ID != "ses_new" || active[2].ID != "ses_tie_b" || active[3].ID != "ses_tie_a" {
		t.Fatalf("unexpected active cards %#v, archived count %d", active, archivedCount)
	}
	archived, _ := server.composeProjectSessionCards(user, project, cards, preferences.Preferences, "archived")
	if len(archived) != 1 || archived[0].ID != "ses_archived" || archived[0].PreferenceState != sessionPreferenceArchived {
		t.Fatalf("unexpected archived cards %#v", archived)
	}
	cachedActive, cachedArchivedCount := server.composeProjectSessionCards(user, project, nil, preferences.Preferences, "active")
	if len(cachedActive) != 1 || cachedActive[0].ID != "ses_old_star" || !cachedActive[0].Cached || cachedArchivedCount != 1 {
		t.Fatalf("unexpected cached active cards %#v, archived count %d", cachedActive, cachedArchivedCount)
	}
	cachedArchived, _ := server.composeProjectSessionCards(user, project, nil, preferences.Preferences, "archived")
	if len(cachedArchived) != 1 || cachedArchived[0].ID != "ses_archived" || !cachedArchived[0].Cached {
		t.Fatalf("unexpected cached archived cards %#v", cachedArchived)
	}

	viewer := createUser(t, server, cookie, `{"username":"session-viewer","password":"password123","role":"member"}`)
	shareResourceForTest(t, server, cookie, resourceTypeSession, "ses_new", viewer.ID, resourceRoleViewer)
	visibleCatalog := server.visibleSessionCatalog(viewer, cards)
	visible, _ := server.composeProjectSessionCards(viewer, project, visibleCatalog, nil, "active")
	if len(visible) != 1 || visible[0].ID != "ses_new" {
		t.Fatalf("session-only viewer received %#v", visible)
	}
}

func TestSessionCatalogCursorIsBoundAndDetectsStaleRevision(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	cursor := sessionCatalogCursor{UserID: "usr_a", DeviceID: "dev_a", ProjectID: "proj_a", Section: "active", CatalogRevision: "catalog_a", PreferenceRevision: 1, VisibilityRevision: "visibility_a", Offset: 30, ExpiresAt: time.Now().Add(time.Minute).Unix()}
	value, err := server.signSessionCatalogCursor(cursor)
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := server.verifySessionCatalogCursor(value)
	if err != nil || parsed.Offset != 30 {
		t.Fatalf("verify cursor: %#v, %v", parsed, err)
	}
	if _, err := server.verifySessionCatalogCursor(value + "x"); err == nil {
		t.Fatal("tampered cursor was accepted")
	}
	if sessionCatalogCursorMatches(parsed, "usr_b", "dev_a", "proj_a", "active") {
		t.Fatal("cross-user cursor was accepted")
	}
	if !sessionCatalogCursorStale(parsed, "catalog_b", 1, "visibility_a") || !sessionCatalogCursorStale(parsed, "catalog_a", 2, "visibility_a") || !sessionCatalogCursorStale(parsed, "catalog_a", 1, "visibility_b") || sessionCatalogCursorStale(parsed, "catalog_a", 1, "visibility_a") {
		t.Fatal("unexpected cursor stale result")
	}
}

func TestCachedSessionCatalogCardsPreserveDerivedActivity(t *testing.T) {
	server, _, user, device, project := seedSessionCatalogProject(t)
	server.resources.upsertSessions(user.ID, device.ID, string(protocol.BackendKindOpencode), project.Directory, []byte(`[
{"id":"ses_seen","seenAt":"2026-01-01T00:00:00Z","lastActivityTime":1767225600000},
{"id":"ses_created","createdAt":"2026-02-01T00:00:00Z","lastActivityTime":1769904000000},
{"id":"ses_time","lastActivityTime":1772323200000}
]`), true)
	for _, id := range []string{"ses_seen", "ses_created", "ses_time"} {
		session, err := server.resources.sessionByID(id)
		if err != nil || session.LastActivityTime == 0 {
			t.Fatalf("cached session %s = %#v, %v", id, session, err)
		}
		if _, err := server.resources.updateSessionPreference(user.ID, session, sessionPreferenceStarred); err != nil {
			t.Fatal(err)
		}
	}
	server.resources.upsertSessions(user.ID, device.ID, string(protocol.BackendKindOpencode), project.Directory, []byte(`[{"id":"ses_time"}]`))
	if session, err := server.resources.sessionByID("ses_time"); err != nil || session.LastActivityTime != 1772323200000 {
		t.Fatalf("ordinary metadata overwrote cached activity: %#v, %v", session, err)
	}
	preferences, err := server.resources.listSessionPreferences(user.ID, device.ID, project.ID)
	if err != nil {
		t.Fatal(err)
	}
	items, _ := server.composeProjectSessionCards(user, project, nil, preferences.Preferences, "active")
	if len(items) != 3 || items[0].ID != "ses_time" || items[0].LastActivityTime != 1772323200000 || items[1].ID != "ses_created" || items[2].ID != "ses_seen" {
		t.Fatalf("cached activity ordering = %#v", items)
	}
}

func TestComposeProjectSessionCardsExcludesStaleChildAndUnknownPreferences(t *testing.T) {
	server, cookie, user, device, project := seedSessionCatalogProject(t)
	server.resources.upsertSessions(user.ID, device.ID, string(protocol.BackendKindOpencode), project.Directory, []byte(`[{"id":"ses_root","title":"Root"}]`), true)
	server.resources.upsertSessions(user.ID, device.ID, string(protocol.BackendKindOpencode), project.Directory, []byte(`[{"id":"ses_child","title":"Child","parentId":"ses_root"}]`))
	server.resources.upsertSessions(user.ID, device.ID, string(protocol.BackendKindOpencode), project.Directory, []byte(`[{"id":"ses_unknown","title":"Unknown"}]`))
	now := "2026-01-01T00:00:00Z"
	for _, stale := range []struct{ id, state string }{
		{id: "ses_root", state: sessionPreferenceStarred},
		{id: "ses_child", state: sessionPreferenceArchived},
		{id: "ses_unknown", state: sessionPreferenceArchived},
	} {
		if _, err := server.resources.db.Exec(`INSERT INTO session_preferences (user_id, device_id, session_id, project_id, state, state_changed_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			user.ID, device.ID, stale.id, project.ID, stale.state, now, now); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := server.resources.db.Exec(`INSERT INTO session_preference_revisions (user_id, device_id, project_id, revision, updated_at) VALUES (?, ?, ?, 1, ?)`, user.ID, device.ID, project.ID, now); err != nil {
		t.Fatal(err)
	}
	preferences, err := server.resources.listSessionPreferences(user.ID, device.ID, project.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(preferences.Preferences) != 3 {
		t.Fatalf("seeded preferences = %#v", preferences)
	}

	active, archivedCount := server.composeProjectSessionCards(user, project, nil, preferences.Preferences, "active")
	if len(active) != 1 || active[0].ID != "ses_root" || !active[0].Cached || archivedCount != 0 {
		t.Fatalf("stale preference fallback resurrected nonroot sessions: %#v, archived %d", active, archivedCount)
	}
	archived, _ := server.composeProjectSessionCards(user, project, nil, preferences.Preferences, "archived")
	if len(archived) != 0 {
		t.Fatalf("stale archived preference resurrected nonroot sessions: %#v", archived)
	}

	cards := []protocol.SessionCatalogCard{
		{ID: "ses_root", Title: "Root", LastActivityTime: 10},
		{ID: "ses_child", Title: "Child", ParentID: "ses_root", LastActivityTime: 20},
	}
	native, nativeArchived := server.composeProjectSessionCards(user, project, cards, preferences.Preferences, "active")
	if len(native) != 1 || native[0].ID != "ses_root" || nativeArchived != 0 {
		t.Fatalf("nonroot native catalog cards were not excluded: %#v, archived %d", native, nativeArchived)
	}
	_ = cookie
}

func TestSessionCatalogVisibilityRevisionInvalidatesCursorForGrantChanges(t *testing.T) {
	server, _, user, device, project := seedSessionCatalogProject(t)
	server.resources.upsertSessions(user.ID, device.ID, string(protocol.BackendKindOpencode), project.Directory, []byte(`[{"id":"ses_shared"}]`))
	before := server.resources.sessionCatalogVisibilityRevision(user.ID, device.ID, project.ID)
	if _, err := server.resources.createGrant(createShareRequest{ResourceType: resourceTypeSession, ResourceID: "ses_shared", UserID: user.ID, Role: resourceRoleViewer}, "usr_owner"); err != nil {
		t.Fatal(err)
	}
	after := server.resources.sessionCatalogVisibilityRevision(user.ID, device.ID, project.ID)
	if before == after {
		t.Fatal("session grant did not change visibility revision")
	}
	cursor := &sessionCatalogCursor{CatalogRevision: "catalog", PreferenceRevision: 1, VisibilityRevision: before}
	if !sessionCatalogCursorStale(cursor, "catalog", 1, after) {
		t.Fatal("cursor remained valid after session grant change")
	}
}

func TestSessionOnlyCatalogMetadataExcludesPrivateCards(t *testing.T) {
	server, cookie, user, device, project := seedSessionCatalogProject(t)
	server.resources.upsertSessions(user.ID, device.ID, string(protocol.BackendKindOpencode), project.Directory, []byte(`[
{"id":"ses_shared"},
{"id":"ses_private"}
]`))
	viewer := createUser(t, server, cookie, `{"username":"metadata-viewer","password":"password123","role":"member"}`)
	shareResourceForTest(t, server, cookie, resourceTypeSession, "ses_shared", viewer.ID, resourceRoleViewer)

	first := []protocol.SessionCatalogCard{{ID: "ses_shared", Title: "Shared"}, {ID: "ses_private", Title: "Private"}}
	second := []protocol.SessionCatalogCard{{ID: "ses_shared", Title: "Shared"}, {ID: "ses_private", Title: "Changed private session"}}
	visibleFirst := server.visibleSessionCatalog(viewer, first)
	visibleSecond := server.visibleSessionCatalog(viewer, second)
	if sessionCatalogPublicRevision(visibleFirst) != sessionCatalogPublicRevision(visibleSecond) {
		t.Fatal("private card changed the session-only revision")
	}
	if len(visibleFirst) != 1 || visibleFirst[0].ID != "ses_shared" {
		t.Fatalf("session-only viewer received %#v", visibleFirst)
	}
	if sessionCatalogCursorStale(&sessionCatalogCursor{CatalogRevision: sessionCatalogPublicRevision(visibleFirst)}, sessionCatalogPublicRevision(visibleSecond), 0, "") {
		t.Fatal("cursor became stale after a hidden catalog change")
	}
	visibleChanged := server.visibleSessionCatalog(viewer, []protocol.SessionCatalogCard{{ID: "ses_shared", Title: "Changed"}, {ID: "ses_private", Title: "Private"}})
	if !sessionCatalogCursorStale(&sessionCatalogCursor{CatalogRevision: sessionCatalogPublicRevision(visibleFirst)}, sessionCatalogPublicRevision(visibleChanged), 0, "") {
		t.Fatal("cursor remained valid after a visible catalog change")
	}
}

func TestDecodeSessionCatalogRejectsMalformedAndOversizedBodies(t *testing.T) {
	if _, err := decodeSessionCatalog([]byte(`{"sessions":`)); err == nil {
		t.Fatal("malformed catalog was accepted")
	}
	if _, err := decodeSessionCatalog(bytes.Repeat([]byte("x"), int(protocol.MaxSessionCatalogBodyBytes)+1)); err == nil {
		t.Fatal("oversized catalog was accepted")
	}
}

func TestDecodeSessionCatalogRejectsConflictingDuplicateIDs(t *testing.T) {
	_, err := decodeSessionCatalog([]byte(`{"sessions":[{"id":"ses_same","title":"child","parentID":"ses_root"},{"id":"ses_same","title":"root"}]}`))
	if !errors.Is(err, errInvalidSessionCatalog) {
		t.Fatalf("error = %v", err)
	}
	catalog, err := decodeSessionCatalog([]byte(`{"sessions":[{"id":"ses_same","title":"same"},{"id":"ses_same","title":"same"}]}`))
	if err != nil || len(catalog.Sessions) != 1 {
		t.Fatalf("identical duplicate result = %#v, %v", catalog, err)
	}
}

func TestSessionCatalogRevisionUsesCanonicalCardsNotAgentRevision(t *testing.T) {
	first, err := decodeSessionCatalog([]byte(`{"revision":"agent-revision","sessions":[{"id":"ses_one","title":"One"}]}`))
	if err != nil {
		t.Fatal(err)
	}
	second, err := decodeSessionCatalog([]byte(`{"revision":"agent-revision","sessions":[{"id":"ses_one","title":"Changed"}]}`))
	if err != nil {
		t.Fatal(err)
	}
	if sessionCatalogPublicRevision(first.Sessions) == sessionCatalogPublicRevision(second.Sessions) {
		t.Fatal("changed canonical cards reused the same internal revision")
	}
}

func TestDecodeSessionCatalogAgentOutputBoundaryCompatibility(t *testing.T) {
	if protocol.MaxSessionCatalogBodyBytes >= protocol.MaxResponseBody {
		t.Fatalf("catalog limit %d must stay below the general response limit %d", protocol.MaxSessionCatalogBodyBytes, protocol.MaxResponseBody)
	}
	title := strings.Repeat("t", 25000)
	card := protocol.SessionCatalogCard{ID: "ses_0000", Title: title, LastActivityTime: 2_000_000_000_000, LastActivityAt: "2033-05-18T03:33:20Z"}
	encoded, err := json.Marshal(card)
	if err != nil {
		t.Fatal(err)
	}
	cardSize := int64(len(encoded))
	probe := protocol.SessionCatalog{Sessions: []protocol.SessionCatalogCard{card}}
	probeBody, err := json.Marshal(probe)
	if err != nil {
		t.Fatal(err)
	}
	static := int64(len(probeBody)) - cardSize
	maxCount := int((int64(protocol.MaxSessionCatalogBodyBytes) - static + 1) / (cardSize + 1))
	cards := make([]protocol.SessionCatalogCard, maxCount+1)
	for i := range cards {
		cards[i] = card
		cards[i].ID = fmt.Sprintf("ses_%04d", i)
	}
	above := protocol.SessionCatalog{Sessions: cards}
	aboveBody, err := json.Marshal(above)
	if err != nil {
		t.Fatal(err)
	}
	if len(aboveBody) <= int(protocol.MaxSessionCatalogBodyBytes) {
		t.Fatalf("boundary body %d must exceed the shared limit %d", len(aboveBody), protocol.MaxSessionCatalogBodyBytes)
	}
	if _, err := decodeSessionCatalog(aboveBody); !errors.Is(err, errInvalidSessionCatalog) {
		t.Fatalf("oversized agent-shaped catalog error = %v", err)
	}
	below := protocol.SessionCatalog{Sessions: cards[:maxCount]}
	belowBody, err := json.Marshal(below)
	if err != nil {
		t.Fatal(err)
	}
	if len(belowBody) > int(protocol.MaxSessionCatalogBodyBytes) {
		t.Fatalf("below body %d exceeds the shared limit %d", len(belowBody), protocol.MaxSessionCatalogBodyBytes)
	}
	decoded, err := decodeSessionCatalog(belowBody)
	if err != nil || len(decoded.Sessions) != maxCount {
		t.Fatalf("below-boundary catalog = %#v, %v", decoded, err)
	}
}

func TestMarshalSessionCatalogBodyTrimsToSharedLimit(t *testing.T) {
	title := strings.Repeat("t", 25000)
	card := protocol.SessionCatalogCard{ID: "ses_0000", Title: title, LastActivityTime: 2_000_000_000_000, LastActivityAt: "2033-05-18T03:33:20Z"}
	encoded, err := json.Marshal(card)
	if err != nil {
		t.Fatal(err)
	}
	cardSize := int64(len(encoded))
	probe := protocol.SessionCatalog{Sessions: []protocol.SessionCatalogCard{card}}
	probeBody, err := json.Marshal(probe)
	if err != nil {
		t.Fatal(err)
	}
	static := int64(len(probeBody)) - cardSize
	maxCount := int((int64(protocol.MaxSessionCatalogBodyBytes) - static + 1) / (cardSize + 1))
	cards := make([]protocol.SessionCatalogCard, maxCount+2)
	for i := range cards {
		cards[i] = card
		cards[i].ID = fmt.Sprintf("ses_%04d", i)
	}
	body := marshalSessionCatalogBody(protocol.SessionCatalog{Sessions: cards})
	if len(body) > int(protocol.MaxSessionCatalogBodyBytes) {
		t.Fatalf("trimmed body %d exceeds shared limit %d", len(body), protocol.MaxSessionCatalogBodyBytes)
	}
	decoded, err := decodeSessionCatalog(body)
	if err != nil {
		t.Fatalf("trimmed body did not decode: %v", err)
	}
	if !decoded.Truncated || len(decoded.Sessions) >= len(cards) || len(decoded.Sessions) == 0 {
		t.Fatalf("trimmed catalog truncated=%t sessions=%d, want a truncated safe prefix", decoded.Truncated, len(decoded.Sessions))
	}
}

func TestLegacySessionCatalogKeepsRawPageCardCountForPaging(t *testing.T) {
	cards := make([]protocol.SessionCatalogCard, 100)
	for i := range cards {
		cards[i] = protocol.SessionCatalogCard{ID: "ses_child_" + strconv.Itoa(i), ParentID: "ses_root"}
	}
	body, err := json.Marshal(cards)
	if err != nil {
		t.Fatal(err)
	}
	page, rawCount, rawIDs, err := legacySessionCatalog(body)
	if err != nil || rawCount != 100 || len(page.Sessions) != 0 {
		t.Fatalf("child-only page = %#v, raw count %d, %v", page, rawCount, err)
	}
	if len(rawIDs) != 100 || rawIDs[0] != "ses_child_0" {
		t.Fatalf("unexpected raw page IDs: %#v", rawIDs)
	}
	root, rawCount, _, err := legacySessionCatalog([]byte(`[{"id":"ses_later_root"}]`))
	if err != nil || rawCount != 1 || len(root.Sessions) != 1 || root.Sessions[0].ID != "ses_later_root" {
		t.Fatalf("later root page = %#v, raw count %d, %v", root, rawCount, err)
	}
}

func TestProjectSessionsHandlerUsesPreferenceBlindCatalogRequest(t *testing.T) {
	server, cookie, user, device, project := seedSessionCatalogProject(t)
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	address := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + url.QueryEscape(device.ID)
	headers := http.Header{"Authorization": []string{"Bearer " + device.Token}}
	conn, _, err := websocket.Dial(ctx, address, &websocket.DialOptions{HTTPHeader: headers})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(websocket.StatusNormalClosure, "")
	waitForTunnel(t, server, device.ID)

	requestSeen := make(chan protocol.Envelope, 1)
	go func() {
		var request protocol.Envelope
		if err := wsjson.Read(ctx, conn, &request); err == nil {
			requestSeen <- request
			cards := make([]protocol.SessionCatalogCard, 1000)
			for i := range cards {
				cards[i] = protocol.SessionCatalogCard{ID: "ses_catalog_" + strconv.Itoa(i), Title: "Catalog", LastActivityTime: int64(i)}
			}
			body, _ := json.Marshal(protocol.SessionCatalog{Revision: "rev_1", Truncated: true, Sessions: cards})
			_ = wsjson.Write(ctx, conn, protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body})
		}
	}()
	request, _ := http.NewRequest(http.MethodGet, testServer.URL+"/api/resources/projects/"+project.ID+"/sessions?deviceId="+device.ID+"&limit=1", nil)
	request.AddCookie(cookie)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("unexpected status %d", response.StatusCode)
	}
	var body projectSessionsResponse
	if err := json.NewDecoder(response.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	if len(body.Items) != 1 || !body.Truncated || body.CatalogRevision == "rev_1" || body.ArchivedCount == nil || *body.ArchivedCount != 0 {
		t.Fatalf("unexpected response %#v", body)
	}
	seen := <-requestSeen
	if seen.Method != http.MethodGet || seen.Path != "/cm/session-catalog" || seen.ProjectPath != project.Directory || seen.Query != "" || len(seen.Body) != 0 || seen.ProjectID != "" || seen.SubscriptionID != "" {
		t.Fatalf("catalog request exposed caller state %#v", seen)
	}
	_ = user
}

func TestProjectSessionsHandlerAutoUnarchivesActiveCatalogCards(t *testing.T) {
	server, cookie, user, device, project := seedSessionCatalogProject(t)
	server.resources.upsertSessions(user.ID, device.ID, string(protocol.BackendKindOpencode), project.Directory, []byte(`[{"id":"ses_active"},{"id":"ses_archived"}]`))
	session, err := server.resources.sessionByID("ses_archived")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := server.resources.updateSessionPreference(user.ID, session, sessionPreferenceArchived); err != nil {
		t.Fatal(err)
	}
	preferences, err := server.resources.listSessionPreferences(user.ID, device.ID, project.ID)
	if err != nil {
		t.Fatal(err)
	}
	events, release := server.preferenceEvents.subscribe(user.ID)
	defer release()

	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	address := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + url.QueryEscape(device.ID)
	headers := http.Header{"Authorization": []string{"Bearer " + device.Token}}
	conn, _, err := websocket.Dial(ctx, address, &websocket.DialOptions{HTTPHeader: headers})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(websocket.StatusNormalClosure, "")
	waitForTunnel(t, server, device.ID)
	go func() {
		for i := 0; i < 2; i++ {
			var request protocol.Envelope
			if wsjson.Read(ctx, conn, &request) != nil {
				return
			}
			body, _ := json.Marshal(protocol.SessionCatalog{Sessions: []protocol.SessionCatalogCard{
				{ID: "ses_active", LastActivityTime: time.Now().Add(time.Minute).UnixMilli()},
				{ID: "ses_archived", LastActivityTime: time.Now().Add(time.Minute).UnixMilli()},
			}})
			_ = wsjson.Write(ctx, conn, protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body})
		}
	}()
	request, _ := http.NewRequest(http.MethodGet, testServer.URL+"/api/resources/projects/"+project.ID+"/sessions?deviceId="+device.ID, nil)
	request.AddCookie(cookie)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("unexpected status %d", response.StatusCode)
	}
	var body projectSessionsResponse
	if err := json.NewDecoder(response.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	if len(body.Items) != 2 || body.ArchivedCount == nil || *body.ArchivedCount != 0 {
		t.Fatalf("unexpected active response %#v", body)
	}
	updated, err := server.resources.listSessionPreferences(user.ID, device.ID, project.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(updated.Preferences) != 0 || updated.Revision != preferences.Revision+1 {
		t.Fatalf("preferences did not converge: before=%#v after=%#v", preferences, updated)
	}
	select {
	case event := <-events:
		if event.Revision != updated.Revision || event.TargetUserID != user.ID {
			t.Fatalf("unexpected preference event %#v", event)
		}
	case <-time.After(time.Second):
		t.Fatal("missing preference event")
	}
	archivedRequest, _ := http.NewRequest(http.MethodGet, testServer.URL+"/api/resources/projects/"+project.ID+"/sessions?deviceId="+device.ID+"&section=archived", nil)
	archivedRequest.AddCookie(cookie)
	archivedResponse, err := http.DefaultClient.Do(archivedRequest)
	if err != nil {
		t.Fatal(err)
	}
	defer archivedResponse.Body.Close()
	var archivedBody projectSessionsResponse
	if archivedResponse.StatusCode != http.StatusOK || json.NewDecoder(archivedResponse.Body).Decode(&archivedBody) != nil || len(archivedBody.Items) != 0 {
		t.Fatalf("unexpected archived response status=%d body=%#v", archivedResponse.StatusCode, archivedBody)
	}
	if archivedBody.ArchivedCount != nil {
		t.Fatalf("archived response unexpectedly included count %#v", archivedBody)
	}
	unchanged, err := server.resources.listSessionPreferences(user.ID, device.ID, project.ID)
	if err != nil || unchanged.Revision != updated.Revision || len(unchanged.Preferences) != 0 {
		t.Fatalf("archived request changed preferences: %#v, %v", unchanged, err)
	}
	select {
	case event := <-events:
		t.Fatalf("unexpected duplicate preference event %#v", event)
	case <-time.After(50 * time.Millisecond):
	}
}

func TestProjectSessionsHandlerTruthfullyPropagatesTruncatedCatalogWithoutCursor(t *testing.T) {
	server, cookie, user, device, project := seedSessionCatalogProject(t)
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	address := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + url.QueryEscape(device.ID)
	headers := http.Header{"Authorization": []string{"Bearer " + device.Token}}
	conn, _, err := websocket.Dial(ctx, address, &websocket.DialOptions{HTTPHeader: headers})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(websocket.StatusNormalClosure, "")
	waitForTunnel(t, server, device.ID)
	requestSeen := make(chan protocol.Envelope, 1)
	go func() {
		var request protocol.Envelope
		if err := wsjson.Read(ctx, conn, &request); err == nil {
			requestSeen <- request
			cards := []protocol.SessionCatalogCard{
				{ID: "ses_visible", Title: "Visible", LastActivityTime: 2},
				{ID: "ses_more", Title: "More", LastActivityTime: 1},
			}
			body, _ := json.Marshal(protocol.SessionCatalog{Revision: "rev_trunc", Truncated: true, Sessions: cards})
			_ = wsjson.Write(ctx, conn, protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: body})
		}
	}()
	request, _ := http.NewRequest(http.MethodGet, testServer.URL+"/api/resources/projects/"+project.ID+"/sessions?deviceId="+device.ID, nil)
	request.AddCookie(cookie)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("unexpected status %d", response.StatusCode)
	}
	var body projectSessionsResponse
	if err := json.NewDecoder(response.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	if !body.Truncated {
		t.Fatalf("truncated flag was not propagated truthfully: %#v", body)
	}
	if body.NextCursor != "" {
		t.Fatalf("cloud fabricated a cursor for a truncated catalog with nothing left to page: %#v", body)
	}
	if len(body.Items) != 2 || body.CatalogRevision == "rev_trunc" {
		t.Fatalf("unexpected response %#v", body)
	}
	_ = user
	<-requestSeen
}

func TestProjectSessionsHandlerFallsBackToLegacyCatalogForUnsupportedRoute(t *testing.T) {
	server, cookie, _, device, project := seedSessionCatalogProject(t)
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	address := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + url.QueryEscape(device.ID)
	conn, _, err := websocket.Dial(ctx, address, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": []string{"Bearer " + device.Token}}})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close(websocket.StatusNormalClosure, "")
	waitForTunnel(t, server, device.ID)
	requests := make(chan protocol.Envelope, 2)
	go func() {
		var first protocol.Envelope
		if wsjson.Read(ctx, conn, &first) != nil {
			return
		}
		requests <- first
		// Predecessor Agents route this unknown path through their allowlist.
		_ = wsjson.Write(ctx, conn, protocol.Envelope{ID: first.ID, Type: protocol.MessageTypeResponse, OK: false, Status: http.StatusForbidden, Error: "opencode request is not allowed"})
		var legacy protocol.Envelope
		if wsjson.Read(ctx, conn, &legacy) != nil {
			return
		}
		requests <- legacy
		_ = wsjson.Write(ctx, conn, protocol.Envelope{ID: legacy.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK, Body: []byte(`[{"id":"ses_old","title":"Old","time":{"updated":1}},{"id":"ses_child","parentId":"ses_new"},{"id":"ses_new","title":"New","lastActivityTime":2}]`)})
	}()
	request, _ := http.NewRequest(http.MethodGet, testServer.URL+"/api/resources/projects/"+project.ID+"/sessions?deviceId="+device.ID, nil)
	request.AddCookie(cookie)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("status %d", response.StatusCode)
	}
	first, second := <-requests, <-requests
	if first.Path != "/cm/session-catalog" || second.Method != http.MethodGet || second.Path != "/session" || second.ProjectPath != project.Directory || second.Query != "directory="+url.QueryEscape(project.Directory)+"&roots=true&limit=100&offset=0" || len(second.Body) != 0 {
		t.Fatalf("unexpected fallback requests %#v %#v", first, second)
	}
	var body projectSessionsResponse
	if err := json.NewDecoder(response.Body).Decode(&body); err != nil || len(body.Items) != 2 || body.Items[0].ID != "ses_old" || body.Items[0].LastActivityTime != 1000 || body.CatalogRevision == "" {
		t.Fatalf("fallback response %#v, %v", body, err)
	}
}

func TestSessionCatalogFallbackSupported(t *testing.T) {
	for _, test := range []struct {
		name     string
		response protocol.Envelope
		want     bool
	}{
		{name: "not found", response: protocol.Envelope{Status: http.StatusNotFound}, want: true},
		{name: "predecessor allowlist rejection", response: protocol.Envelope{Status: http.StatusForbidden, Error: "path not allowed"}, want: true},
		{name: "predecessor request rejection", response: protocol.Envelope{Status: http.StatusForbidden, Error: "opencode request is not allowed"}, want: true},
		{name: "generic forbidden", response: protocol.Envelope{Status: http.StatusForbidden, Error: "forbidden"}},
		{name: "successful response", response: protocol.Envelope{OK: true, Status: http.StatusNotFound}},
	} {
		t.Run(test.name, func(t *testing.T) {
			if got := sessionCatalogFallbackSupported(test.response); got != test.want {
				t.Fatalf("sessionCatalogFallbackSupported(%#v) = %t, want %t", test.response, got, test.want)
			}
		})
	}
}

func TestSessionCatalogDoesNotFallbackForOtherAgentFailures(t *testing.T) {
	for _, test := range []struct {
		status int
		code   string
	}{
		{status: http.StatusUnauthorized, code: "agent_request_failed"},
		{status: http.StatusForbidden, code: "project_scope_denied"},
		{status: http.StatusInternalServerError, code: "agent_request_failed"},
	} {
		t.Run(http.StatusText(test.status), func(t *testing.T) {
			server, _, _, device, project := seedSessionCatalogProject(t)
			testServer := httptest.NewServer(server.Handler())
			defer testServer.Close()
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			address := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + url.QueryEscape(device.ID)
			conn, _, err := websocket.Dial(ctx, address, &websocket.DialOptions{HTTPHeader: http.Header{"Authorization": []string{"Bearer " + device.Token}}})
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close(websocket.StatusNormalClosure, "")
			waitForTunnel(t, server, device.ID)
			requests := make(chan protocol.Envelope, 2)
			go func() {
				var request protocol.Envelope
				if wsjson.Read(ctx, conn, &request) == nil {
					requests <- request
					_ = wsjson.Write(ctx, conn, protocol.Envelope{ID: request.ID, Type: protocol.MessageTypeResponse, OK: false, Status: test.status, Error: "failed"})
				}
			}()
			if _, _, _, err := server.requestSessionCatalog(ctx, User{}, device.ID, project); errorCodeForSessionCatalog(err) != test.code {
				t.Fatalf("error = %v, code = %q", err, errorCodeForSessionCatalog(err))
			}
			if request := <-requests; request.Path != "/cm/session-catalog" {
				t.Fatalf("request = %#v", request)
			}
			select {
			case request := <-requests:
				t.Fatalf("unexpected fallback %#v", request)
			case <-time.After(50 * time.Millisecond):
			}
		})
	}
}

func TestProjectSessionsHandlerRejectsOfflineAndInvalidCursor(t *testing.T) {
	server, cookie, user, device, project := seedSessionCatalogProject(t)
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/resources/projects/"+project.ID+"/sessions?deviceId="+device.ID, nil)
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusServiceUnavailable || !strings.Contains(recorder.Body.String(), "agent_offline") {
		t.Fatalf("offline response %d: %s", recorder.Code, recorder.Body.String())
	}
	recorder = httptest.NewRecorder()
	request = httptest.NewRequest(http.MethodGet, "/api/resources/projects/"+project.ID+"/sessions?deviceId="+device.ID+"&cursor=bad", nil)
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusBadRequest {
		t.Fatalf("invalid cursor response %d", recorder.Code)
	}
	_ = user
}

func seedSessionCatalogProject(t *testing.T) (*Server, *http.Cookie, User, Device, projectResource) {
	t.Helper()
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	cookie := login(t, server)
	user := currentUser(t, server, cookie)
	created := createDeviceForTest(t, server, cookie, "catalog-device")
	server.cacheOpencodeMetadata(user.ID, created.Device.ID, protocol.Envelope{Method: http.MethodGet, Path: "/project"}, protocol.Envelope{OK: true, Body: []byte(`[{"id":"project_catalog","worktree":"/workspace/catalog"}]`)})
	project, err := server.resources.projectByDirectory(created.Device.ID, string(protocol.BackendKindOpencode), string(protocol.BackendKindOpencode), "/workspace/catalog")
	if err != nil {
		t.Fatal(err)
	}
	return server, cookie, user, Device{ID: created.Device.ID, Token: created.Token}, project
}
