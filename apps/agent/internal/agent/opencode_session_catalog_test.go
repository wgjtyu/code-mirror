package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strconv"
	"strings"
	"testing"

	"code-mirror/packages/protocol"
)

func TestOpencodeProxySessionCatalogUsesFixedRootQueryAndCompactCards(t *testing.T) {
	workspace := t.TempDir()
	project := workspace + "/project"
	if err := os.Mkdir(project, 0o755); err != nil {
		t.Fatal(err)
	}
	var query url.Values
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/session" {
			t.Fatalf("upstream request = %s %s", r.Method, r.URL.Path)
		}
		query = r.URL.Query()
		_, _ = w.Write([]byte(`[
			{"id":"ses_child","parentID":"ses_root","title":"Child","time":{"updated":2000000001}},
			{"id":"ses_old","title":"Old","updatedAt":"2026-01-01T00:00:00Z"},
			{"id":"ses_time","title":"Time","time":{"updated":2000000000000}},
			{"id":"ses_seconds","title":"Seconds","time":{"updated":1900000000}},
			{"id":"ses_precedence","title":"Precedence","updatedAt":"2024-01-01T00:00:00Z","time":{"updated":4000000000000}},
			{"id":"ses_new","title":"New","updatedAt":"2035-01-01T00:00:00Z","status":"busy"}
		]`))
	}))
	defer opencode.Close()
	manager := NewOpencodeManager(Config{OpencodeHost: "127.0.0.1", PortBase: 4100, WorkspaceRoots: []string{workspace}})
	proxy := OpencodeProxy{Manager: manager, ResolveBaseURL: func(string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/cm/session-catalog", ProjectPath: project, Query: "directory=/wrong&roots=false&limit=1&preference=private", Body: []byte(`{"preference":"private"}`)})
	if err != nil || !response.OK || response.Status != http.StatusOK {
		t.Fatalf("response=%#v err=%v", response, err)
	}
	wantQuery := url.Values{"directory": []string{project}, "limit": []string{"100"}, "offset": []string{"0"}, "roots": []string{"true"}}.Encode()
	if query.Encode() != wantQuery {
		t.Fatalf("upstream query = %q", query.Encode())
	}
	var catalog protocol.SessionCatalog
	if err := json.Unmarshal(response.Body, &catalog); err != nil {
		t.Fatal(err)
	}
	if len(catalog.Sessions) != 5 || catalog.Sessions[0].ID != "ses_new" || catalog.Sessions[1].ID != "ses_time" || catalog.Sessions[2].ID != "ses_seconds" || catalog.Sessions[3].ID != "ses_old" || catalog.Sessions[4].ID != "ses_precedence" {
		t.Fatalf("catalog sessions = %#v", catalog.Sessions)
	}
	if catalog.Sessions[0].Status == nil || catalog.Sessions[0].Status.Type != "busy" || catalog.Sessions[1].LastActivityTime != 2_000_000_000_000 || catalog.Sessions[2].LastActivityTime != 1_900_000_000_000 {
		t.Fatalf("catalog cards = %#v", catalog.Sessions)
	}
	if catalog.Sessions[1].LastActivityAt == "" || catalog.Revision == "" || catalog.Truncated || response.Headers["X-Catalog-Truncated"] != "" {
		t.Fatalf("catalog metadata = %#v headers=%#v", catalog, response.Headers)
	}
}

func TestOpencodeProxySessionCatalogBoundaryAndRevision(t *testing.T) {
	const sessionCount = 1005
	sessions := make([]string, 0, sessionCount)
	for i := 0; i < sessionCount; i++ {
		sessions = append(sessions, fmt.Sprintf(`{"id":"ses_%04d","title":"Session %04d","time":{"updated":%d}}`, i, i, 2_000_000_000_000-i))
	}
	body := "[" + strings.Join(sessions, ",") + "]"
	var rawSessions []json.RawMessage
	if err := json.Unmarshal([]byte(body), &rawSessions); err != nil {
		t.Fatal(err)
	}
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		offset, _ := strconv.Atoi(r.URL.Query().Get("offset"))
		end := offset + 100
		if end > len(rawSessions) {
			end = len(rawSessions)
		}
		_ = json.NewEncoder(w).Encode(rawSessions[offset:end])
	}))
	defer opencode.Close()
	proxy := OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return opencode.URL, nil }}
	request := protocol.Envelope{Method: http.MethodGet, Path: "/cm/session-catalog", ProjectPath: "/repo"}
	first, err := proxy.Handle(context.Background(), request)
	if err != nil || !first.OK || first.Headers["X-Catalog-Truncated"] != "" {
		t.Fatalf("first=%#v err=%v", first, err)
	}
	second, err := proxy.Handle(context.Background(), request)
	if err != nil || !second.OK {
		t.Fatalf("second=%#v err=%v", second, err)
	}
	var firstCatalog, secondCatalog protocol.SessionCatalog
	if err := json.Unmarshal(first.Body, &firstCatalog); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(second.Body, &secondCatalog); err != nil {
		t.Fatal(err)
	}
	if firstCatalog.Truncated || len(firstCatalog.Sessions) != sessionCount || firstCatalog.Sessions[len(firstCatalog.Sessions)-1].ID != "ses_1004" {
		t.Fatalf("catalog revisions: first=%#v second=%#v", firstCatalog, secondCatalog)
	}
}

func TestOpencodeProxySessionCatalogRequiresProjectPath(t *testing.T) {
	proxy := OpencodeProxy{ResolveBaseURL: func(string) (string, error) { t.Fatal("catalog without project path reached resolver"); return "", nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/cm/session-catalog"})
	if err != nil || response.OK || response.Status != http.StatusBadRequest {
		t.Fatalf("response=%#v err=%v", response, err)
	}
}

func TestOpencodeProxySessionCatalogRejectsProjectOutsideWorkspace(t *testing.T) {
	workspace := t.TempDir()
	outside := t.TempDir()
	manager := NewOpencodeManager(Config{WorkspaceRoots: []string{workspace}})
	proxy := OpencodeProxy{
		Manager: manager,
		ResolveBaseURL: func(string) (string, error) {
			t.Fatal("out-of-scope catalog request reached resolver")
			return "", nil
		},
	}

	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/cm/session-catalog", ProjectPath: outside})
	if err != nil || response.OK || response.Status != http.StatusBadRequest {
		t.Fatalf("response=%#v err=%v", response, err)
	}
}

func TestOpencodeProxySessionCatalogRejectsEmptySessionID(t *testing.T) {
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`[{"id":""},{"id":"ses_valid"}]`))
	}))
	defer opencode.Close()
	proxy := OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/cm/session-catalog", ProjectPath: "/repo"})
	if err != nil || response.OK || response.Status != http.StatusBadGateway || response.Error != errInvalidSessionCatalog.Error() {
		t.Fatalf("response=%#v err=%v", response, err)
	}
}

func TestReadCatalogSessionArrayAggregateByteAccounting(t *testing.T) {
	const pad = 512 << 10
	page := func(prefix string, sessions int) string {
		padding := strings.Repeat("p", pad)
		parts := make([]string, 0, sessions)
		for i := 0; i < sessions; i++ {
			parts = append(parts, fmt.Sprintf(`{"id":"%s_%04d","time":{"updated":%d},"pad":"%s"}`, prefix, i, 2_000_000_000_000-i, padding))
		}
		return "[" + strings.Join(parts, ",") + "]"
	}
	var used int64
	first := page("ses_a", 100)
	if _, err := readCatalogSessionArray(strings.NewReader(first), &used, func(json.RawMessage) error { return nil }); err != nil {
		t.Fatalf("first page: %v", err)
	}
	if used != int64(len(first)) {
		t.Fatalf("first page used = %d, want %d", used, len(first))
	}
	second := page("ses_b", 100)
	if _, err := readCatalogSessionArray(strings.NewReader(second), &used, func(json.RawMessage) error { return nil }); err != nil {
		t.Fatalf("second page: %v", err)
	}
	if used != int64(len(first)+len(second)) {
		t.Fatalf("aggregate used = %d, want %d (previous bytes must not be re-added)", used, len(first)+len(second))
	}
	third := page("ses_c", 100)
	remaining := maxPagedUpstreamScan - used
	if remaining >= int64(len(third)) {
		t.Fatalf("third page must exceed the remaining scan budget: remaining=%d page=%d", remaining, len(third))
	}
	if _, err := readCatalogSessionArray(strings.NewReader(third), &used, func(json.RawMessage) error { return nil }); !errors.Is(err, errPagedScanLimit) {
		t.Fatalf("third page error = %v, want %v", err, errPagedScanLimit)
	}
	if used != maxPagedUpstreamScan {
		t.Fatalf("aggregate used after bound = %d, want %d", used, maxPagedUpstreamScan)
	}
}

func TestOpencodeProxySessionCatalogStopsAtAggregateByteBound(t *testing.T) {
	const pageSize = 100
	const sessionCount = 3 * pageSize
	pad := maxPagedUpstreamScan/(3*pageSize) + 512
	padding := strings.Repeat("p", pad)
	sessions := make([]json.RawMessage, 0, sessionCount)
	for i := 0; i < sessionCount; i++ {
		sessions = append(sessions, json.RawMessage(fmt.Sprintf(`{"id":"ses_%04d","title":"Session %04d","time":{"updated":%d},"pad":"%s"}`, i, i, 2_000_000_000_000-i, padding)))
	}
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		offset, _ := strconv.Atoi(r.URL.Query().Get("offset"))
		end := offset + pageSize
		if end > len(sessions) {
			end = len(sessions)
		}
		_ = json.NewEncoder(w).Encode(sessions[offset:end])
	}))
	defer opencode.Close()
	proxy := OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return opencode.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/cm/session-catalog", ProjectPath: "/repo"})
	if err != nil || !response.OK || response.Headers["X-Catalog-Truncated"] != "true" {
		t.Fatalf("response=%#v err=%v", response, err)
	}
	var catalog protocol.SessionCatalog
	if err := json.Unmarshal(response.Body, &catalog); err != nil {
		t.Fatal(err)
	}
	if !catalog.Truncated || len(catalog.Sessions) < 2*pageSize || len(catalog.Sessions) >= sessionCount {
		t.Fatalf("catalog truncated=%v sessions=%d, want both full pages retained and a partial third", catalog.Truncated, len(catalog.Sessions))
	}
	seen := map[string]bool{}
	for _, card := range catalog.Sessions {
		seen[card.ID] = true
	}
	if !seen["ses_0000"] || !seen["ses_0099"] || !seen["ses_0199"] {
		t.Fatalf("expected complete first two pages, got %#v", seen)
	}
}

func TestOpencodeProxySessionCatalogOutputBudgetKeepsLargestSafePrefix(t *testing.T) {
	const pageSize = 100
	title := strings.Repeat("t", 25000)
	card, err := sessionCatalogCard(json.RawMessage(fmt.Sprintf(`{"id":"ses_0000","title":%q,"time":{"updated":%d}}`, title, 2_000_000_000_000)))
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(card)
	if err != nil {
		t.Fatal(err)
	}
	cardSize := int64(len(encoded))
	maxCount := int((int64(protocol.MaxSessionCatalogBodyBytes) - int64(sessionCatalogBodyOverhead) + 1) / (cardSize + 1))
	if maxCount <= 2*pageSize {
		t.Fatalf("maxCount=%d must span multiple upstream pages", maxCount)
	}
	serve := func(count int) *httptest.Server {
		sessions := make([]json.RawMessage, 0, count)
		for i := 0; i < count; i++ {
			sessions = append(sessions, json.RawMessage(fmt.Sprintf(`{"id":"ses_%04d","title":%q,"time":{"updated":%d}}`, i, title, 2_000_000_000_000-int64(i)*1000)))
		}
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			offset, _ := strconv.Atoi(r.URL.Query().Get("offset"))
			end := offset + pageSize
			if end > len(sessions) {
				end = len(sessions)
			}
			_ = json.NewEncoder(w).Encode(sessions[offset:end])
		}))
	}
	run := func(name string, count int, wantTruncated bool) {
		t.Run(name, func(t *testing.T) {
			opencode := serve(count)
			defer opencode.Close()
			proxy := OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return opencode.URL, nil }}
			response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodGet, Path: "/cm/session-catalog", ProjectPath: "/repo"})
			if err != nil || !response.OK {
				t.Fatalf("response=%#v err=%v", response, err)
			}
			if len(response.Body) > int(protocol.MaxSessionCatalogBodyBytes) {
				t.Fatalf("body %d exceeds shared catalog limit %d", len(response.Body), protocol.MaxSessionCatalogBodyBytes)
			}
			var catalog protocol.SessionCatalog
			if err := json.Unmarshal(response.Body, &catalog); err != nil {
				t.Fatal(err)
			}
			if catalog.Truncated != wantTruncated {
				t.Fatalf("truncated = %t, want %t (%d sessions)", catalog.Truncated, wantTruncated, len(catalog.Sessions))
			}
			if !wantTruncated && len(catalog.Sessions) != count {
				t.Fatalf("sessions = %d, want %d", len(catalog.Sessions), count)
			}
			if wantTruncated && len(catalog.Sessions) != maxCount {
				t.Fatalf("truncated sessions = %d, want largest safe prefix %d", len(catalog.Sessions), maxCount)
			}
		})
	}
	run("just below limit", maxCount, false)
	run("just above limit", maxCount+1, true)
}

func TestSessionCatalogRevisionIsDeterministicAndTracksCardFields(t *testing.T) {
	value := int64(1)
	cards := []protocol.SessionCatalogCard{{ID: "ses_b", ParentID: "ses_parent", Title: "B", Directory: "/workspace/b", ProjectID: "proj_b", UpdatedAt: "2026-01-01T00:00:00Z", SeenAt: "2026-01-02T00:00:00Z", CreatedAt: "2026-01-03T00:00:00Z", LastActivityAt: "2026-01-04T00:00:00Z", LastActivityTime: 2, Cost: ptr(1.5), Tokens: &protocol.SessionCatalogTokens{Total: &value}, Model: &protocol.SessionCatalogModel{ID: "model", ProviderID: "provider", Variant: "variant"}, Status: &protocol.SessionCatalogStatus{Type: "busy", Attempt: &value, Message: "working", Next: &value}}, {ID: "ses_a", Title: "A", LastActivityTime: 1}}
	revision := sessionCatalogRevision(cards)
	if revision == "" || revision != sessionCatalogRevision(cards) {
		t.Fatalf("revision is not deterministic: %q", revision)
	}
	changes := []func(*protocol.SessionCatalogCard){
		func(card *protocol.SessionCatalogCard) { card.ParentID = "other" },
		func(card *protocol.SessionCatalogCard) { card.Title = "Changed" },
		func(card *protocol.SessionCatalogCard) { card.Directory = "/workspace/other" },
		func(card *protocol.SessionCatalogCard) { card.ProjectID = "proj_other" },
		func(card *protocol.SessionCatalogCard) { card.UpdatedAt = "2027-01-01T00:00:00Z" },
		func(card *protocol.SessionCatalogCard) { card.SeenAt = "2027-01-01T00:00:00Z" },
		func(card *protocol.SessionCatalogCard) { card.CreatedAt = "2027-01-01T00:00:00Z" },
		func(card *protocol.SessionCatalogCard) { card.LastActivityAt = "2027-01-01T00:00:00Z" },
		func(card *protocol.SessionCatalogCard) { card.LastActivityTime++ },
		func(card *protocol.SessionCatalogCard) { *card.Cost = 2.5 },
		func(card *protocol.SessionCatalogCard) { *card.Tokens.Total = 2 },
		func(card *protocol.SessionCatalogCard) { card.Model.Variant = "other" },
		func(card *protocol.SessionCatalogCard) { card.Status.Message = "changed" },
	}
	for _, change := range changes {
		changed := append([]protocol.SessionCatalogCard(nil), cards...)
		cost := *cards[0].Cost
		tokens := *cards[0].Tokens.Total
		changed[0].Cost = &cost
		changed[0].Tokens = &protocol.SessionCatalogTokens{Total: &tokens}
		changed[0].Model = &protocol.SessionCatalogModel{ID: cards[0].Model.ID, ProviderID: cards[0].Model.ProviderID, Variant: cards[0].Model.Variant}
		changed[0].Status = &protocol.SessionCatalogStatus{Type: cards[0].Status.Type, Attempt: cards[0].Status.Attempt, Message: cards[0].Status.Message, Next: cards[0].Status.Next}
		change(&changed[0])
		if revision == sessionCatalogRevision(changed) {
			t.Fatalf("revision did not change for %#v", changed[0])
		}
	}
}

func TestSessionCatalogCardUsesAlternateActivitySources(t *testing.T) {
	for _, test := range []struct {
		name string
		raw  string
		want int64
	}{
		{name: "seen at is not activity", raw: `{"id":"ses_seen","seenAt":"2026-01-01T00:00:00Z"}`, want: 0},
		{name: "created at", raw: `{"id":"ses_created","createdAt":"2026-02-01T00:00:00Z"}`, want: 1769904000000},
		{name: "time created", raw: `{"id":"ses_time","time":{"created":1772323200000}}`, want: 1772323200000},
	} {
		t.Run(test.name, func(t *testing.T) {
			card, err := sessionCatalogCard(json.RawMessage(test.raw))
			if err != nil || card.LastActivityTime != test.want {
				t.Fatalf("card = %#v, err = %v", card, err)
			}
		})
	}
}

func ptr(value float64) *float64 { return &value }
