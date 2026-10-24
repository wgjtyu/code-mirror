package cloud

import (
	"bufio"
	"bytes"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestNotificationsRequirePersistentAccount(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	cookie := login(t, server)
	recorder := notificationRequest(t, server, cookie, http.MethodGet, "/api/notifications", "")
	if recorder.Code != http.StatusServiceUnavailable || notificationErrorCode(t, recorder) != "notifications_unavailable" {
		t.Fatalf("expected notifications_unavailable, got %d: %s", recorder.Code, recorder.Body.String())
	}
	unauthenticated := notificationRequest(t, server, nil, http.MethodGet, "/api/notifications", "")
	if unauthenticated.Code != http.StatusUnauthorized {
		t.Fatalf("expected unauthenticated request to fail auth, got %d", unauthenticated.Code)
	}
}

func TestNotificationCreateListReadDeleteAndClearAreUserScoped(t *testing.T) {
	server := notificationTestServer(t)
	adminCookie := login(t, server)
	createUser(t, server, adminCookie, `{"username":"alice","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, server, "alice", "password123", http.StatusOK)

	first := createNotification(t, server, adminCookie, `{"sourceKey":"idle:one","kind":"info","title":"First","message":"one","color":"blue","target":{"deviceId":"dev_1","projectPath":"/work","sessionID":"ses_1","messageID":"msg_1"}}`, http.StatusCreated)
	second := createNotification(t, server, adminCookie, `{"sourceKey":"idle:two","kind":"warning","title":"Second","message":"two"}`, http.StatusCreated)
	if first.Revision != 1 || second.Revision != 2 {
		t.Fatalf("expected create revisions 1 and 2, got %#v %#v", first, second)
	}

	list := listNotifications(t, server, adminCookie)
	if len(list.Notifications) != 2 || list.Notifications[0].ID != second.Notification.ID || list.UnreadCount != 2 || list.Revision != 2 {
		t.Fatalf("unexpected snapshot %#v", list)
	}
	if list.Notifications[1].Target == nil || list.Notifications[1].Target.DeviceID != "dev_1" {
		t.Fatalf("expected persisted target, got %#v", list.Notifications[1])
	}
	if memberList := listNotifications(t, server, memberCookie); len(memberList.Notifications) != 0 || memberList.Revision != 0 {
		t.Fatalf("expected member isolation, got %#v", memberList)
	}

	read := notificationRequest(t, server, adminCookie, http.MethodPost, "/api/notifications/read", `{"throughRevision":1}`)
	if read.Code != http.StatusOK {
		t.Fatalf("mark read: %d %s", read.Code, read.Body.String())
	}
	list = listNotifications(t, server, adminCookie)
	if list.UnreadCount != 1 || list.Revision != 3 || list.Notifications[1].ReadAt == nil {
		t.Fatalf("expected first notification read at revision 3, got %#v", list)
	}

	crossUserDelete := notificationRequest(t, server, memberCookie, http.MethodDelete, "/api/notifications/"+first.Notification.ID, "")
	if crossUserDelete.Code != http.StatusNotFound {
		t.Fatalf("expected cross-user delete to be hidden, got %d", crossUserDelete.Code)
	}
	deleted := notificationRequest(t, server, adminCookie, http.MethodDelete, "/api/notifications/"+first.Notification.ID, "")
	if deleted.Code != http.StatusOK {
		t.Fatalf("delete: %d %s", deleted.Code, deleted.Body.String())
	}
	clear := notificationRequest(t, server, adminCookie, http.MethodDelete, "/api/notifications?throughRevision=2", "")
	if clear.Code != http.StatusOK {
		t.Fatalf("clear: %d %s", clear.Code, clear.Body.String())
	}
	if list = listNotifications(t, server, adminCookie); len(list.Notifications) != 0 || list.Revision != 5 {
		t.Fatalf("expected cleared snapshot at revision 5, got %#v", list)
	}
}

func TestNotificationCreateIsIdempotentAndRetainedAcrossRestart(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "code-mirror.db")
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: dbPath})
	cookie := login(t, server)
	first := createNotification(t, server, cookie, `{"sourceKey":"complete:ses_1","kind":"success","title":"Complete","message":"done"}`, http.StatusCreated)
	duplicate := createNotification(t, server, cookie, `{"sourceKey":"complete:ses_1","kind":"success","title":"Changed","message":"ignored"}`, http.StatusOK)
	if duplicate.Created || duplicate.Revision != first.Revision || duplicate.Notification.ID != first.Notification.ID || duplicate.Notification.Title != "Complete" {
		t.Fatalf("expected idempotent create, got %#v", duplicate)
	}

	restarted := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: dbPath})
	restartedCookie := login(t, restarted)
	if snapshot := listNotifications(t, restarted, restartedCookie); len(snapshot.Notifications) != 1 || snapshot.Notifications[0].ID != first.Notification.ID || snapshot.Revision != 1 {
		t.Fatalf("expected persisted notification, got %#v", snapshot)
	}
}

func TestNotificationCreateIsConcurrentAndDoesNotConsumeDuplicateRevisions(t *testing.T) {
	server := notificationTestServer(t)
	request := createNotificationRequest{SourceKey: "concurrent:key", Kind: "info", Title: "Concurrent", Message: "one"}
	results := make(chan struct {
		created  bool
		revision int64
		err      error
	}, 2)
	var group sync.WaitGroup
	for range 2 {
		group.Add(1)
		go func() {
			defer group.Done()
			_, created, revision, err := server.notifications.create("usr_admin", request, createNotificationOptions{})
			results <- struct {
				created  bool
				revision int64
				err      error
			}{created, revision, err}
		}()
	}
	group.Wait()
	close(results)
	created := 0
	for result := range results {
		if result.err != nil || result.revision != 1 {
			t.Fatalf("unexpected concurrent create result %#v", result)
		}
		if result.created {
			created++
		}
	}
	if created != 1 {
		t.Fatalf("expected one create, got %d", created)
	}
	if notifications, _, revision, err := server.notifications.snapshot("usr_admin"); err != nil || len(notifications) != 1 || revision != 1 {
		t.Fatalf("expected one notification at revision one, got %#v revision %d err %v", notifications, revision, err)
	}
}

func TestNotificationRetentionAndCutoffs(t *testing.T) {
	server := notificationTestServer(t)
	cookie := login(t, server)
	var first notificationCreateResponse
	for i := 0; i < notificationHistoryLimit+1; i++ {
		body := `{"sourceKey":"key:` + strings.Repeat("x", 1) + string(rune('a'+(i%26))) + `:` + strings.Repeat("0", i/26) + `","kind":"info","title":"n","message":"m"}`
		created := createNotification(t, server, cookie, body, http.StatusCreated)
		if i == 0 {
			first = created
		}
	}
	snapshot := listNotifications(t, server, cookie)
	if len(snapshot.Notifications) != notificationHistoryLimit || snapshot.Revision != notificationHistoryLimit+1 {
		t.Fatalf("expected bounded retained snapshot, got %d revision %d", len(snapshot.Notifications), snapshot.Revision)
	}
	clear := notificationRequest(t, server, cookie, http.MethodDelete, "/api/notifications?throughRevision=1", "")
	if clear.Code != http.StatusOK {
		t.Fatalf("clear old cutoff: %d %s", clear.Code, clear.Body.String())
	}
	if after := listNotifications(t, server, cookie); len(after.Notifications) != notificationHistoryLimit || after.Revision != notificationHistoryLimit+1 {
		t.Fatalf("expected pruned revision to remain unaffected, got %#v", after)
	}
	replay := createNotification(t, server, cookie, `{"sourceKey":"key:xa:","kind":"info","title":"changed","message":"changed"}`, http.StatusOK)
	if replay.Created || replay.Revision != first.Revision+notificationHistoryLimit || replay.Notification.DeletedAt == nil {
		t.Fatalf("expected retained tombstone replay without revision increase, got %#v", replay)
	}
}

func TestNotificationDeleteAndClearTombstonesSuppressReplays(t *testing.T) {
	server := notificationTestServer(t)
	cookie := login(t, server)
	deleted := createNotification(t, server, cookie, `{"sourceKey":"delete:replay","kind":"info","title":"Delete","message":"one"}`, http.StatusCreated)
	if response := notificationRequest(t, server, cookie, http.MethodDelete, "/api/notifications/"+deleted.Notification.ID, ""); response.Code != http.StatusOK {
		t.Fatalf("delete: %d %s", response.Code, response.Body.String())
	}
	replayedDelete := createNotification(t, server, cookie, `{"sourceKey":"delete:replay","kind":"info","title":"Changed","message":"two"}`, http.StatusOK)
	if replayedDelete.Created || replayedDelete.Revision != 2 || replayedDelete.Notification.DeletedAt == nil {
		t.Fatalf("expected deleted replay tombstone, got %#v", replayedDelete)
	}
	createNotification(t, server, cookie, `{"sourceKey":"clear:replay","kind":"info","title":"Clear","message":"one"}`, http.StatusCreated)
	if response := notificationRequest(t, server, cookie, http.MethodDelete, "/api/notifications?throughRevision=3", ""); response.Code != http.StatusOK {
		t.Fatalf("clear: %d %s", response.Code, response.Body.String())
	}
	replayedClear := createNotification(t, server, cookie, `{"sourceKey":"clear:replay","kind":"info","title":"Changed","message":"two"}`, http.StatusOK)
	if replayedClear.Created || replayedClear.Revision != 4 || replayedClear.Notification.DeletedAt == nil {
		t.Fatalf("expected cleared replay tombstone, got %#v", replayedClear)
	}
}

func TestNotificationCreatePrunesExpiredTombstones(t *testing.T) {
	server := notificationTestServer(t)
	notification, created, _, err := server.notifications.create("usr_admin", createNotificationRequest{SourceKey: "expired:replay", Kind: "info", Title: "Old", Message: "one"}, createNotificationOptions{})
	if err != nil || !created {
		t.Fatalf("create notification: created=%t err=%v", created, err)
	}
	if _, err := server.notifications.db.Exec("UPDATE notifications SET deleted_at = ? WHERE id = ?", time.Now().UTC().Add(-notificationTombstoneRetention-time.Second).Format(time.RFC3339Nano), notification.ID); err != nil {
		t.Fatalf("age tombstone: %v", err)
	}
	if _, created, _, err := server.notifications.create("usr_admin", createNotificationRequest{SourceKey: "prune:trigger", Kind: "info", Title: "Trigger", Message: "one"}, createNotificationOptions{}); err != nil || !created {
		t.Fatalf("trigger tombstone prune: created=%t err=%v", created, err)
	}
	if _, created, _, err := server.notifications.create("usr_admin", createNotificationRequest{SourceKey: "expired:replay", Kind: "info", Title: "New", Message: "two"}, createNotificationOptions{}); err != nil || !created {
		t.Fatalf("expected expired tombstone to be pruned: created=%t err=%v", created, err)
	}
}

func TestNotificationCreateCollapsesSameTaskScopeAndPreservesUnread(t *testing.T) {
	server := notificationTestServer(t)
	cookie := login(t, server)
	scope := `{"deviceId":"dev_1","projectPath":"/work","sessionID":"ses_1"}`
	first := createNotification(t, server, cookie, `{"sourceKey":"task:dev_1:ses_1:1","kind":"success","title":"First","message":"one","target":`+scope+`}`, http.StatusCreated)
	second := createNotification(t, server, cookie, `{"sourceKey":"task:dev_1:ses_1:2","kind":"success","title":"Second","message":"two","target":`+scope+`}`, http.StatusCreated)
	if first.Revision != 1 || second.Revision != 2 {
		t.Fatalf("expected revisions 1 and 2, got %d and %d", first.Revision, second.Revision)
	}
	snapshot := listNotifications(t, server, cookie)
	if len(snapshot.Notifications) != 1 || snapshot.Notifications[0].ID != second.Notification.ID || snapshot.Notifications[0].ReadAt != nil {
		t.Fatalf("expected only the new task notification active, got %#v", snapshot.Notifications)
	}
	if snapshot.UnreadCount != 1 || snapshot.Revision != 2 {
		t.Fatalf("expected unread=1 revision=2, got %d/%d", snapshot.UnreadCount, snapshot.Revision)
	}
	var deletedAt sql.NullString
	var readAt sql.NullString
	if err := server.notifications.db.QueryRow("SELECT read_at, deleted_at FROM notifications WHERE id = ?", first.Notification.ID).Scan(&readAt, &deletedAt); err != nil {
		t.Fatalf("query collapsed row: %v", err)
	}
	if !deletedAt.Valid {
		t.Fatalf("expected collapsed notification to have deleted_at tombstone")
	}
	if readAt.Valid {
		t.Fatalf("expected collapsed notification to remain unread, got read_at=%v", readAt.String)
	}
}

func TestNotificationCreateDoesNotCollapseAcrossDeviceOrSession(t *testing.T) {
	server := notificationTestServer(t)
	cookie := login(t, server)
	createNotification(t, server, cookie, `{"sourceKey":"task:dev_1:ses_1:1","kind":"success","title":"A","message":"a","target":{"deviceId":"dev_1","projectPath":"/work","sessionID":"ses_1"}}`, http.StatusCreated)
	createNotification(t, server, cookie, `{"sourceKey":"task:dev_2:ses_1:1","kind":"success","title":"B","message":"b","target":{"deviceId":"dev_2","projectPath":"/work","sessionID":"ses_1"}}`, http.StatusCreated)
	createNotification(t, server, cookie, `{"sourceKey":"task:dev_1:ses_2:1","kind":"success","title":"C","message":"c","target":{"deviceId":"dev_1","projectPath":"/work","sessionID":"ses_2"}}`, http.StatusCreated)
	snapshot := listNotifications(t, server, cookie)
	if len(snapshot.Notifications) != 3 {
		t.Fatalf("expected three active task notifications across scopes, got %#v", snapshot.Notifications)
	}
	if snapshot.UnreadCount != 3 || snapshot.Revision != 3 {
		t.Fatalf("expected three independent revisions, got %d/%d", snapshot.UnreadCount, snapshot.Revision)
	}
}

func TestNotificationCreateDoesNotCollapseNonTaskOrMissingDevice(t *testing.T) {
	server := notificationTestServer(t)
	cookie := login(t, server)
	scope := `{"deviceId":"dev_1","projectPath":"/work","sessionID":"ses_1"}`
	uppercaseTask := createNotification(t, server, cookie, `{"sourceKey":"Task:dev_1:ses_1:99","kind":"success","title":"Upper","message":"upper","target":`+scope+`}`, http.StatusCreated)
	permission := createNotification(t, server, cookie, `{"sourceKey":"permission:dev_1:per_1","kind":"warning","title":"Permission","message":"a","target":`+scope+`}`, http.StatusCreated)
	sessionOnly := createNotification(t, server, cookie, `{"sourceKey":"task:dev_1:ses_1:1","kind":"success","title":"Session only","message":"b","target":{"sessionID":"ses_1"}}`, http.StatusCreated)
	noTarget := createNotification(t, server, cookie, `{"sourceKey":"task:dev_1:ses_1:2","kind":"success","title":"No target","message":"c"}`, http.StatusCreated)
	newTask := createNotification(t, server, cookie, `{"sourceKey":"task:dev_1:ses_1:3","kind":"success","title":"New task","message":"d","target":`+scope+`}`, http.StatusCreated)
	if uppercaseTask.Revision != 1 || permission.Revision != 2 || sessionOnly.Revision != 3 || noTarget.Revision != 4 || newTask.Revision != 5 {
		t.Fatalf("expected revisions 1..5, got %d %d %d %d %d", uppercaseTask.Revision, permission.Revision, sessionOnly.Revision, noTarget.Revision, newTask.Revision)
	}
	snapshot := listNotifications(t, server, cookie)
	if len(snapshot.Notifications) != 5 || snapshot.UnreadCount != 5 || snapshot.Revision != 5 {
		t.Fatalf("expected all five active at revision 5, got %d/%d/%#v", snapshot.UnreadCount, snapshot.Revision, snapshot.Notifications)
	}
	var uppercaseDeletedAt sql.NullString
	if err := server.notifications.db.QueryRow("SELECT deleted_at FROM notifications WHERE id = ?", uppercaseTask.Notification.ID).Scan(&uppercaseDeletedAt); err != nil {
		t.Fatalf("query uppercase row: %v", err)
	}
	if uppercaseDeletedAt.Valid {
		t.Fatalf("expected uppercase Task: row to stay active when a new task: is created, got deleted_at=%v", uppercaseDeletedAt.String)
	}
}

func TestNotificationCreateOldKeyReplayDoesNotCollapseNew(t *testing.T) {
	server := notificationTestServer(t)
	cookie := login(t, server)
	scope := `{"deviceId":"dev_1","projectPath":"/work","sessionID":"ses_1"}`
	first := createNotification(t, server, cookie, `{"sourceKey":"task:dev_1:ses_1:1","kind":"success","title":"A","message":"a","target":`+scope+`}`, http.StatusCreated)
	second := createNotification(t, server, cookie, `{"sourceKey":"task:dev_1:ses_1:2","kind":"success","title":"B","message":"b","target":`+scope+`}`, http.StatusCreated)
	replay := createNotification(t, server, cookie, `{"sourceKey":"task:dev_1:ses_1:1","kind":"success","title":"Replay","message":"ignored","target":`+scope+`}`, http.StatusOK)
	if replay.Created || replay.Revision != 2 || replay.Notification.ID != first.Notification.ID || replay.Notification.Title != "A" {
		t.Fatalf("expected replay to return the collapsed tombstone, got %#v", replay)
	}
	snapshot := listNotifications(t, server, cookie)
	if len(snapshot.Notifications) != 1 || snapshot.Notifications[0].ID != second.Notification.ID {
		t.Fatalf("expected the newer task to remain active, got %#v", snapshot.Notifications)
	}
}

func TestNotificationCreateCycleAfterManualDelete(t *testing.T) {
	server := notificationTestServer(t)
	cookie := login(t, server)
	scope := `{"deviceId":"dev_1","projectPath":"/work","sessionID":"ses_1"}`
	first := createNotification(t, server, cookie, `{"sourceKey":"task:dev_1:ses_1:1","kind":"success","title":"A","message":"a","target":`+scope+`}`, http.StatusCreated)
	if first.Revision != 1 {
		t.Fatalf("expected first revision 1, got %d", first.Revision)
	}
	deleted := notificationRequest(t, server, cookie, http.MethodDelete, "/api/notifications/"+first.Notification.ID, "")
	if deleted.Code != http.StatusOK {
		t.Fatalf("delete: %d %s", deleted.Code, deleted.Body.String())
	}
	second := createNotification(t, server, cookie, `{"sourceKey":"task:dev_1:ses_1:2","kind":"success","title":"B","message":"b","target":`+scope+`}`, http.StatusCreated)
	if second.Revision != 3 {
		t.Fatalf("expected second revision 3, got %d", second.Revision)
	}
	snapshot := listNotifications(t, server, cookie)
	if len(snapshot.Notifications) != 1 || snapshot.Notifications[0].ID != second.Notification.ID {
		t.Fatalf("expected new task active and previous tombstone hidden, got %#v", snapshot.Notifications)
	}
	var deletedAt sql.NullString
	if err := server.notifications.db.QueryRow("SELECT deleted_at FROM notifications WHERE id = ?", first.Notification.ID).Scan(&deletedAt); err != nil {
		t.Fatalf("query first row: %v", err)
	}
	if !deletedAt.Valid {
		t.Fatalf("expected manual delete to leave a tombstone")
	}
}

func TestNotificationCreateConcurrentSameScopeCollapsesToOneActive(t *testing.T) {
	server := notificationTestServer(t)
	requests := []createNotificationRequest{
		{SourceKey: "task:dev_1:ses_1:1", Kind: "success", Title: "A", Message: "one", Target: &notificationTarget{DeviceID: "dev_1", ProjectPath: "/work", SessionID: "ses_1"}},
		{SourceKey: "task:dev_1:ses_1:2", Kind: "success", Title: "B", Message: "two", Target: &notificationTarget{DeviceID: "dev_1", ProjectPath: "/work", SessionID: "ses_1"}},
	}
	results := make(chan struct {
		created  bool
		revision int64
		err      error
	}, len(requests))
	var group sync.WaitGroup
	for _, request := range requests {
		group.Add(1)
		go func(request createNotificationRequest) {
			defer group.Done()
			_, created, revision, err := server.notifications.create("usr_admin", request, createNotificationOptions{})
			results <- struct {
				created  bool
				revision int64
				err      error
			}{created, revision, err}
		}(request)
	}
	group.Wait()
	close(results)
	totalRevision := int64(0)
	createdCount := 0
	for result := range results {
		if result.err != nil {
			t.Fatalf("concurrent create error: %v", result.err)
		}
		if result.revision > totalRevision {
			totalRevision = result.revision
		}
		if result.created {
			createdCount++
		}
	}
	if createdCount != 2 || totalRevision != 2 {
		t.Fatalf("expected two creates with revision 2, got created=%d max revision=%d", createdCount, totalRevision)
	}
	notifications, unread, revision, err := server.notifications.snapshot("usr_admin")
	if err != nil || len(notifications) != 1 || unread != 1 || revision != 2 {
		t.Fatalf("expected one active task at revision 2 unread 1, got notifications=%#v unread=%d revision=%d err=%v", notifications, unread, revision, err)
	}
	if notifications[0].Target == nil || notifications[0].Target.DeviceID != "dev_1" || notifications[0].Target.SessionID != "ses_1" {
		t.Fatalf("expected active task to retain scope, got %#v", notifications[0])
	}
}

func TestNotificationRejectsMalformedRequests(t *testing.T) {
	server := notificationTestServer(t)
	cookie := login(t, server)
	for _, body := range []string{
		`{`,
		`{"sourceKey":"bad key","kind":"info","title":"title","message":"message"}`,
		`{"sourceKey":"ok","kind":"unknown","title":"title","message":"message"}`,
		`{"sourceKey":"ok","kind":"info","title":"","message":"message"}`,
		`{"sourceKey":"ok","kind":"info","title":"title","message":"message","target":{"unknown":"value"}}`,
		`{"sourceKey":"ok","kind":"info","title":"title","message":"message","color":"#fff"}`,
	} {
		recorder := notificationRequest(t, server, cookie, http.MethodPost, "/api/notifications", body)
		if recorder.Code != http.StatusBadRequest {
			t.Fatalf("expected malformed request to fail: %s -> %d %s", body, recorder.Code, recorder.Body.String())
		}
	}
	for _, path := range []string{"/api/notifications?throughRevision=", "/api/notifications?throughRevision=-1", "/api/notifications?throughRevision=1.2"} {
		if recorder := notificationRequest(t, server, cookie, http.MethodDelete, path, ""); recorder.Code != http.StatusBadRequest {
			t.Fatalf("expected invalid cutoff to fail: %s -> %d", path, recorder.Code)
		}
	}
}

func TestNotificationEventsSendCurrentRevisionAndStayAccountScoped(t *testing.T) {
	server := notificationTestServer(t)
	adminCookie := login(t, server)
	createUser(t, server, adminCookie, `{"username":"alice","password":"password123","role":"member"}`)
	memberCookie := loginWithCredentials(t, server, "alice", "password123", http.StatusOK)
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()

	adminResponse, adminReader := openNotificationEvents(t, testServer.URL, adminCookie)
	defer adminResponse.Body.Close()
	if event := readNotificationEvent(t, adminReader); event != 0 {
		t.Fatalf("expected admin current revision 0, got %d", event)
	}
	memberResponse, memberReader := openNotificationEvents(t, testServer.URL, memberCookie)
	defer memberResponse.Body.Close()
	if event := readNotificationEvent(t, memberReader); event != 0 {
		t.Fatalf("expected member current revision 0, got %d", event)
	}
	createNotification(t, server, adminCookie, `{"sourceKey":"sse:one","kind":"info","title":"SSE","message":"one"}`, http.StatusCreated)
	if event := readNotificationEvent(t, adminReader); event != 1 {
		t.Fatalf("expected admin invalidation revision 1, got %d", event)
	}
	if snapshot := listNotifications(t, server, adminCookie); snapshot.Revision != 1 || len(snapshot.Notifications) != 1 {
		t.Fatalf("expected SSE reconciliation snapshot at revision 1, got %#v", snapshot)
	}
}

func TestNotificationHubCoalescesAndScopesSubscribers(t *testing.T) {
	hub := newNotificationHub()
	first, releaseFirst := hub.subscribe("usr_one")
	defer releaseFirst()
	second, releaseSecond := hub.subscribe("usr_two")
	defer releaseSecond()
	hub.publish("usr_one")
	hub.publish("usr_one")
	select {
	case <-first:
	case <-time.After(time.Second):
		t.Fatal("expected account subscriber notification")
	}
	select {
	case <-second:
		t.Fatal("unexpected cross-account notification")
	default:
	}
}

type notificationCreateResponse struct {
	Created      bool         `json:"created"`
	Notification Notification `json:"notification"`
	Revision     int64        `json:"revision"`
}

type notificationListResponse struct {
	Notifications []Notification `json:"notifications"`
	UnreadCount   int            `json:"unreadCount"`
	Revision      int64          `json:"revision"`
}

func notificationTestServer(t *testing.T) *Server {
	t.Helper()
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret", DBPath: filepath.Join(t.TempDir(), "code-mirror.db")})
	if server.startupErr != nil {
		t.Fatalf("start server: %v", server.startupErr)
	}
	return server
}

func notificationRequest(t *testing.T, server *Server, cookie *http.Cookie, method string, path string, body string) *httptest.ResponseRecorder {
	t.Helper()
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(method, path, bytes.NewBufferString(body))
	if cookie != nil {
		request.AddCookie(cookie)
	}
	server.Handler().ServeHTTP(recorder, request)
	return recorder
}

func createNotification(t *testing.T, server *Server, cookie *http.Cookie, body string, wantStatus int) notificationCreateResponse {
	t.Helper()
	recorder := notificationRequest(t, server, cookie, http.MethodPost, "/api/notifications", body)
	if recorder.Code != wantStatus {
		t.Fatalf("create notification: expected %d, got %d: %s", wantStatus, recorder.Code, recorder.Body.String())
	}
	var response notificationCreateResponse
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode notification create: %v", err)
	}
	return response
}

func listNotifications(t *testing.T, server *Server, cookie *http.Cookie) notificationListResponse {
	t.Helper()
	recorder := notificationRequest(t, server, cookie, http.MethodGet, "/api/notifications", "")
	if recorder.Code != http.StatusOK {
		t.Fatalf("list notifications: %d %s", recorder.Code, recorder.Body.String())
	}
	var response notificationListResponse
	if err := json.NewDecoder(recorder.Body).Decode(&response); err != nil {
		t.Fatalf("decode notification list: %v", err)
	}
	return response
}

func notificationErrorCode(t *testing.T, recorder *httptest.ResponseRecorder) string {
	t.Helper()
	var body struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.NewDecoder(recorder.Body).Decode(&body); err != nil {
		t.Fatalf("decode error: %v", err)
	}
	return body.Error.Code
}

func openNotificationEvents(t *testing.T, baseURL string, cookie *http.Cookie) (*http.Response, *bufio.Reader) {
	t.Helper()
	request, err := http.NewRequest(http.MethodGet, baseURL+"/api/notifications/events", nil)
	if err != nil {
		t.Fatalf("new event request: %v", err)
	}
	request.AddCookie(cookie)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("open event stream: %v", err)
	}
	if response.StatusCode != http.StatusOK {
		t.Fatalf("event stream status: %d", response.StatusCode)
	}
	return response, bufio.NewReader(response.Body)
}

func TestBrowserCreateNotificationOptionsSuppressPiCompletionPush(t *testing.T) {
	piCompletion := browserCreateNotificationOptions(createNotificationRequest{SourceKey: "task:pi-notify:dev_1:native_1:epoch_1:7"}, true)
	if !piCompletion.suppressPush || piCompletion.interactionWebPush || piCompletion.lastDeviceWebPush {
		t.Fatalf("pi completion options = %#v, want suppressPush", piCompletion)
	}
	interaction := browserCreateNotificationOptions(createNotificationRequest{SourceKey: "pi:dev_1:proj:native_1:pi-approval:pia_1"}, true)
	if !interaction.suppressPush {
		t.Fatalf("interaction options = %#v, want suppressPush", interaction)
	}
	share := browserCreateNotificationOptions(createNotificationRequest{SourceKey: "share:grant_1"}, true)
	if share.suppressPush || !share.interactionWebPush {
		t.Fatalf("share options = %#v, want normal push behavior", share)
	}
}

func readNotificationEvent(t *testing.T, reader *bufio.Reader) int64 {
	t.Helper()
	line, err := reader.ReadString('\n')
	if err != nil || strings.TrimSpace(line) != "event: revision" {
		t.Fatalf("read event type: %q %v", line, err)
	}
	line, err = reader.ReadString('\n')
	if err != nil {
		t.Fatalf("read event body: %v", err)
	}
	var body struct {
		Revision int64 `json:"revision"`
	}
	if err := json.Unmarshal([]byte(strings.TrimPrefix(strings.TrimSpace(line), "data: ")), &body); err != nil {
		t.Fatalf("decode event: %v", err)
	}
	if _, err := reader.ReadString('\n'); err != nil {
		t.Fatalf("read event separator: %v", err)
	}
	return body.Revision
}
