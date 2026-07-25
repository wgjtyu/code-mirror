package agent

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"code-mirror/packages/protocol"
)

func TestBuildTitleTranscriptUsesStandardTextPartsOnly(t *testing.T) {
	body := []byte(`[{"info":{"role":"user"},"parts":[{"type":"text","text":"hello"},{"type":"tool","text":"secret command"},{"type":"text","text":"world","synthetic":true}]},{"info":{"role":"assistant"},"parts":[{"type":"text","text":"answer"}]}]`)
	got := buildTitleTranscript(body)
	if got != "user: hello\nassistant: answer" {
		t.Fatalf("transcript=%q", got)
	}
}

func TestBuildTitleTranscriptBoundsUTF8AndKeepsEnds(t *testing.T) {
	body := []byte(`[{"info":{"role":"user"},"parts":[{"type":"text","text":"` + strings.Repeat("前", 20000) + ` middle ` + strings.Repeat("後", 20000) + `"}]}]`)
	got := buildTitleTranscript(body)
	if len(got) > titleTranscriptLimit || !utf8.ValidString(got) || !strings.Contains(got, "前") || !strings.Contains(got, "後") {
		t.Fatalf("bad bounded transcript length=%d", len(got))
	}
	if !strings.Contains(got, "...[middle omitted]...") {
		t.Fatal("expected omission marker")
	}
}

func TestBuildTitleTranscriptNoUsableContent(t *testing.T) {
	if got := buildTitleTranscript([]byte(`[{"info":{"role":"system"},"parts":[{"type":"text","text":"no"}]},{"info":{"role":"user"},"parts":[{"type":"tool","text":"no"}]}]`)); got != "" {
		t.Fatalf("transcript=%q", got)
	}
}

func TestExtractGeneratedTitleStandardPartsAndUnicodeLimit(t *testing.T) {
	body := []byte(`[{"info":{"role":"user"},"parts":[{"type":"text","text":"ignore"}]},{"info":{"role":"assistant"},"parts":[{"type":"text","text":"\n<think>private</think>\n\"` + strings.Repeat("標", 110) + `\"\nsecond"}]}]`)
	got := extractGeneratedTitle(body)
	want := strings.Repeat("標", 97) + "..."
	if got != want {
		t.Fatalf("title rune length=%d got prefix=%q", len([]rune(got)), got[:min(12, len(got))])
	}
}

func TestTitleSuppressionDoesNotRequireManager(t *testing.T) {
	proxy := &OpencodeProxy{}
	proxy.suppressTitleSession("ses_temp")
	if !proxy.isTitleSessionSuppressed("ses_temp") {
		t.Fatal("temporary session was not suppressed")
	}
	proxy.unsuppressTitleSession("ses_temp")
	if proxy.isTitleSessionSuppressed("ses_temp") {
		t.Fatal("temporary session remained suppressed")
	}
}

func TestTitleMarkerFindsInfoIDAndSuppressesOnlyTemporarySession(t *testing.T) {
	body := []byte(`{"type":"session.updated","properties":{"info":{"id":"ses_temp","metadata":{"codeMirrorPurpose":"title-regeneration"}}}}`)
	normalized := normalizeOpencodeEvent(body)
	if got := titleMarkerSessionID(normalized.value); got != "ses_temp" {
		t.Fatalf("marker id=%q", got)
	}
	proxy := &OpencodeProxy{}
	if !proxy.prepareTitleEvent(normalized) || !proxy.isTitleSessionSuppressed(normalized.SessionID) {
		t.Fatalf("temporary session was not suppressed")
	}
	if proxy.isTitleSessionSuppressed("ses_source") {
		t.Fatal("source session was suppressed")
	}
}

func TestHandleTitleRegenerationEndToEnd(t *testing.T) {
	var mu sync.Mutex
	var calls []string
	sourceGets := 0
	var createBody, messageBody, patchBody map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		calls = append(calls, r.Method+" "+r.URL.Path+"?"+r.URL.RawQuery)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/session/ses_source":
			sourceGets++
			if sourceGets == 1 {
				_, _ = w.Write([]byte(`{"id":"ses_source","model":{"providerID":"p","id":"m"}}`))
			} else {
				_, _ = w.Write([]byte(`{"id":"ses_source","title":"Release notes"}`))
			}
		case r.Method == http.MethodGet && r.URL.Path == "/session/ses_source/message":
			_, _ = w.Write([]byte(`[{"info":{"role":"user"},"parts":[{"type":"text","text":"Discuss release notes"}]}]`))
		case r.Method == http.MethodPost && r.URL.Path == "/session":
			_ = json.NewDecoder(r.Body).Decode(&createBody)
			_, _ = w.Write([]byte(`{"id":"ses_temp","parentID":"ses_source","title":"` + createBody["title"].(string) + `"}`))
		case r.Method == http.MethodPost && r.URL.Path == "/session/ses_temp/message":
			_ = json.NewDecoder(r.Body).Decode(&messageBody)
			_, _ = w.Write([]byte(`{"info":{"role":"assistant"},"parts":[{"type":"text","text":"Release notes"}]}`))
		case r.Method == http.MethodPatch && r.URL.Path == "/session/ses_source":
			_ = json.NewDecoder(r.Body).Decode(&patchBody)
			_, _ = w.Write([]byte(`{"id":"ses_source","title":"Release notes"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/session/ses_source":
			_, _ = w.Write([]byte(`{"id":"ses_source","title":"Release notes"}`))
		case r.Method == http.MethodDelete && r.URL.Path == "/session/ses_temp":
			_, _ = w.Write([]byte(`{}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	proxy := &OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return server.URL, nil }}
	response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodPost, Path: "/session/ses_source/title/regenerate", ProjectPath: "/repo"})
	if err != nil || !response.OK {
		t.Fatalf("response=%+v err=%v", response, err)
	}
	var final map[string]any
	if err := json.Unmarshal(response.Body, &final); err != nil || final["title"] != "Release notes" {
		t.Fatalf("final response=%s", response.Body)
	}
	mu.Lock()
	defer mu.Unlock()
	if got := callPaths(calls); !reflect.DeepEqual(got, []string{"GET /session/ses_source", "GET /session/ses_source/message", "POST /session", "POST /session/ses_temp/message", "PATCH /session/ses_source", "GET /session/ses_source", "DELETE /session/ses_temp"}) {
		t.Fatalf("calls=%v", calls)
	}
	if createBody["parentID"] != "ses_source" || createBody["agent"] != "title" || !strings.HasPrefix(createBody["title"].(string), "Temporary title generation ") || createBody["metadata"].(map[string]any)["codeMirrorPurpose"] != "title-regeneration" {
		t.Fatalf("create body=%v", createBody)
	}
	if createBody["model"].(map[string]any)["id"] != "m" || messageBody["agent"] != "title" || patchBody["title"] != "Release notes" {
		t.Fatalf("bodies create=%v message=%v patch=%v", createBody, messageBody, patchBody)
	}
}

func callPaths(calls []string) []string {
	result := make([]string, len(calls))
	for i, call := range calls {
		result[i] = strings.Split(call, "?")[0]
	}
	return result
}

func TestTitleRegenerationRejectsUntrustedTemporarySessionContracts(t *testing.T) {
	for _, tc := range []struct {
		name  string
		field string
	}{
		{name: "source id", field: "id"},
		{name: "parent id", field: "parentID"},
		{name: "title", field: "title"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var mu sync.Mutex
			var dangerous int
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				if (r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/message")) || r.Method == http.MethodPatch || r.Method == http.MethodDelete {
					mu.Lock()
					dangerous++
					mu.Unlock()
				}
				switch {
				case r.Method == http.MethodGet && r.URL.Path == "/session/ses_source":
					_, _ = w.Write([]byte(`{"id":"ses_source"}`))
				case r.Method == http.MethodGet && r.URL.Path == "/session/ses_source/message":
					_, _ = w.Write([]byte(`[{"info":{"role":"user"},"parts":[{"type":"text","text":"hello"}]}]`))
				case r.Method == http.MethodPost && r.URL.Path == "/session":
					var body map[string]any
					_ = json.NewDecoder(r.Body).Decode(&body)
					id, parent, title := "ses_temp", body["parentID"].(string), body["title"].(string)
					switch tc.field {
					case "id":
						id = "ses_source"
					case "parentID":
						parent = "ses_other"
					case "title":
						title = "untrusted title"
					}
					_, _ = w.Write([]byte(`{"id":"` + id + `","parentID":"` + parent + `","title":"` + title + `"}`))
				default:
					http.NotFound(w, r)
				}
			}))
			proxy := &OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return server.URL, nil }}
			response, err := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodPost, Path: "/session/ses_source/title/regenerate", ProjectPath: "/repo"})
			server.Close()
			if err != nil || response.Status != http.StatusBadGateway {
				t.Fatalf("response=%+v err=%v", response, err)
			}
			mu.Lock()
			defer mu.Unlock()
			if dangerous != 0 {
				t.Fatalf("untrusted temporary session triggered dangerous calls: %d", dangerous)
			}
		})
	}
}

func TestTitleGenerationFailureStillDeletesTemporarySession(t *testing.T) {
	deleted := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/session/ses_source":
			_, _ = w.Write([]byte(`{"id":"ses_source"}`))
		case "/session/ses_source/message":
			_, _ = w.Write([]byte(`[{"info":{"role":"user"},"parts":[{"type":"text","text":"hello"}]}]`))
		case "/session":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			_, _ = w.Write([]byte(`{"id":"ses_temp","parentID":"ses_source","title":"` + body["title"].(string) + `"}`))
		case "/session/ses_temp/message":
			http.Error(w, "failed", http.StatusBadGateway)
		case "/session/ses_temp":
			select {
			case <-deleted:
			default:
				close(deleted)
			}
			_, _ = w.Write([]byte(`{}`))
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	defer server.Close()
	proxy := &OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return server.URL, nil }}
	response, _ := proxy.Handle(context.Background(), protocol.Envelope{Method: http.MethodPost, Path: "/session/ses_source/title/regenerate", ProjectPath: "/repo"})
	if response.Status != http.StatusBadGateway {
		t.Fatalf("response=%+v", response)
	}
	select {
	case <-deleted:
	case <-time.After(time.Second):
		t.Fatal("temporary session was not deleted")
	}
}

func TestTitleRegenerationSameSourceConflictsAndDifferentSourcesDoNot(t *testing.T) {
	p := &OpencodeProxy{titleInFlight: map[string]bool{}}
	if !p.tryStartTitleRegeneration("ses_1") {
		t.Fatal("first start failed")
	}
	if p.tryStartTitleRegeneration("ses_1") {
		t.Fatal("same source started twice")
	}
	if !p.tryStartTitleRegeneration("ses_2") {
		t.Fatal("different source was blocked")
	}
	p.finishTitleRegeneration("ses_2")
	response, _ := p.Handle(context.Background(), protocol.Envelope{Method: http.MethodPost, Path: "/session/ses_1/title/regenerate", ProjectPath: "/repo"})
	if response.Status != http.StatusConflict {
		t.Fatalf("same source status=%d", response.Status)
	}
	p.finishTitleRegeneration("ses_1")
}

func TestTitleRegenerationCancellationStillDeletes(t *testing.T) {
	messageStarted := make(chan struct{})
	releaseMessage := make(chan struct{})
	deleted := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/session/ses_source":
			_, _ = w.Write([]byte(`{"id":"ses_source"}`))
		case "/session/ses_source/message":
			_, _ = w.Write([]byte(`[{"info":{"role":"user"},"parts":[{"type":"text","text":"hello"}]}]`))
		case "/session":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			_, _ = w.Write([]byte(`{"id":"ses_temp","parentID":"ses_source","title":"` + body["title"].(string) + `"}`))
		case "/session/ses_temp/message":
			close(messageStarted)
			<-releaseMessage
			http.Error(w, "canceled", http.StatusBadGateway)
		case "/session/ses_temp":
			close(deleted)
			_, _ = w.Write([]byte(`{}`))
		default:
			_, _ = w.Write([]byte(`{}`))
		}
	}))
	defer server.Close()
	proxy := &OpencodeProxy{ResolveBaseURL: func(string) (string, error) { return server.URL, nil }}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		_, _ = proxy.Handle(ctx, protocol.Envelope{Method: http.MethodPost, Path: "/session/ses_source/title/regenerate", ProjectPath: "/repo"})
		close(done)
	}()
	<-messageStarted
	cancel()
	close(releaseMessage)
	<-done
	select {
	case <-deleted:
	case <-time.After(time.Second):
		t.Fatal("temporary session was not deleted after cancellation")
	}
}
func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}
