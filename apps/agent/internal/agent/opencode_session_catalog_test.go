package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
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
	wantQuery := url.Values{"directory": []string{project}, "limit": []string{"1000"}, "roots": []string{"true"}}.Encode()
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
	sessions := make([]string, 0, sessionUpstreamScanLimit)
	for i := 0; i < sessionUpstreamScanLimit; i++ {
		sessions = append(sessions, fmt.Sprintf(`{"id":"ses_%04d","title":"Session %04d","time":{"updated":%d}}`, i, i, 2_000_000_000_000-i))
	}
	body := "[" + strings.Join(sessions, ",") + "]"
	changed := strings.Replace(body, `"title":"Session 0000"`, `"title":"Changed"`, 1)
	call := 0
	opencode := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		call++
		if call == 1 {
			_, _ = w.Write([]byte(body))
			return
		}
		_, _ = w.Write([]byte(changed))
	}))
	defer opencode.Close()
	proxy := OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return opencode.URL, nil }}
	request := protocol.Envelope{Method: http.MethodGet, Path: "/cm/session-catalog", ProjectPath: "/repo"}
	first, err := proxy.Handle(context.Background(), request)
	if err != nil || !first.OK || first.Headers["X-Catalog-Truncated"] != "true" {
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
	if !firstCatalog.Truncated || len(firstCatalog.Sessions) != sessionUpstreamScanLimit || firstCatalog.Revision == secondCatalog.Revision {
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
		{name: "seen at", raw: `{"id":"ses_seen","seenAt":"2026-01-01T00:00:00Z"}`, want: 1767225600000},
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
