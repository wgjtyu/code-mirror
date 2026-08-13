package protocol

import (
	"strings"
	"testing"
)

func TestIsAllowedOpencodeRequest(t *testing.T) {
	allowed := []struct{ method, path string }{
		{"GET", "/global/health"},
		{"GET", "/cm/models"},
		{"GET", "/cm/model-limits"},
		{"GET", "/project"},
		{"GET", "/session"},
		{"GET", "/permission"},
		{"GET", "/question"},
		{"GET", "/session/ses_123/message"},
		{"POST", "/cm/restart"},
		{"POST", "/session"},
		{"POST", "/session/ses_123/message"},
		{"POST", "/session/ses_123/prompt_async"},
		{"POST", "/session/ses_123/abort"},
		{"POST", "/session/ses_123/permissions/per_456"},
		{"POST", "/session/ses_123/title/regenerate"},
		{"POST", "/question/que_123/reply"},
		{"POST", "/question/que_123/reject"},
		{"DELETE", "/session/ses_123"},
	}
	for _, test := range allowed {
		if !IsAllowedOpencodeRequest(test.method, test.path) {
			t.Fatalf("expected %s %s to be allowed", test.method, test.path)
		}
	}

	denied := []struct{ method, path string }{
		{"GET", "/cm/session-catalog"},
		{"POST", "/config"},
		{"POST", "/session/ses_123/shell"},
		{"POST", "/session/ses_123/permissions"},
		{"POST", "/session/ses_123/permissions/not_permission"},
		{"POST", "/question"},
		{"POST", "/question/que_123"},
		{"POST", "/question/que_123/update"},
		{"PATCH", "/session/ses_123"},
		{"POST", "/session//title/regenerate"},
		{"POST", "/session/id/title/regenerate"},
		{"POST", "/session/ses_123/title/regenerate/extra"},
		{"POST", "/session/ses%2F123/title/regenerate"},
		{"POST", "/session/ses%00123/title/regenerate"},
		{"POST", "/session/ses%ZZ/title/regenerate"},
		{"POST", "/session/ses%5F123/title/regenerate"},
		{"POST", "/session/ses%5C123/title/regenerate"},
		{"DELETE", "/session"},
		{"DELETE", "/session/"},
		{"DELETE", "/session/ses_123/"},
		{"DELETE", "/session/ses_123/children"},
		{"DELETE", "/session/ses_123/message"},
		{"DELETE", "/session//ses_123"},
		{"DELETE", "/session/ses_123?force=true"},
		{"DELETE", "/session/ses_123#fragment"},
		{"DELETE", "/session/ses_123/extra"},
		{"DELETE", "/session/ses_123/../message"},
		{"DELETE", "/session/ses_123/./"},
		{"DELETE", "/session/ses_123/."},
		{"DELETE", "/session/ses_123/.."},
		{"DELETE", "/session/ses%2F123"},
		{"DELETE", "/session/ses%00123"},
		{"DELETE", "/session/ses%5F123"},
		{"DELETE", "/session/ses%5C123"},
		{"DELETE", "/session/ses_123%2F"},
		{"DELETE", "/session/ses_456\\foo"},
		{"DELETE", "/session/session_123"},
		{"DELETE", "/session/ses_"},
		{"DELETE", "/session/ses_123/sub"},
		{"DELETE", "/session//"},
		{"DELETE", "/session//ses_123/"},
		{"DELETE", ""},
		{"DELETE", "//"},
		{"DELETE", "//session/ses_123"},
		{"DELETE", "/session/."},
		{"DELETE", "/session/.."},
		{"DELETE", "/session/ses_123 with space"},
		{"DELETE", "/session/ses_123/..."},
		{"DELETE", "/session/ses 123"},
		{"DELETE", "/session/ses_123\n"},
		{"DELETE", "/session/ses_123\r"},
		{"DELETE", "/session/abc"},
		{"DELETE", "/session/ses_123/sub/path"},
		{"DELETE", "/session/ses_123;message"},
		{"DELETE", "/session/ses_123%2G"},
	}
	for _, test := range denied {
		if IsAllowedOpencodeRequest(test.method, test.path) {
			t.Fatalf("expected %s %s to be denied", test.method, test.path)
		}
	}
	if _, ok := IsCanonicalSessionDeletePath("/session/ses_123"); !ok {
		t.Fatal("expected canonical delete path accepted for /session/ses_123")
	}
	if id, ok := IsCanonicalSessionDeletePath("/session/ses_abc-def_123"); !ok || id != "ses_abc-def_123" {
		t.Fatalf("unexpected canonical delete parse: id=%q ok=%v", id, ok)
	}
	if id, ok := IsCanonicalSessionDeletePath("/session/ses_" + strings.Repeat("a", 252)); !ok || !strings.HasPrefix(id, "ses_") {
		t.Fatalf("expected long canonical id accepted, got id=%q ok=%v", id, ok)
	}
	if id, ok := IsCanonicalSessionDeletePath("/session/ses_" + strings.Repeat("a", 254)); ok {
		t.Fatalf("expected long canonical id rejected, got id=%q", id)
	}
}

func TestIsAllowedDirectReadRequest(t *testing.T) {
	for _, path := range []string{"/global/health", "/cm/models", "/file", "/file/content", "/vcs/diff", "/session/status", "/session/ses_1/message", "/session/ses_1/message/msg_1", "/session/ses_1/message/msg_1/part/prt_1/blob/blob_1", "/session/ses_1/todo", "/session/ses_1/diff"} {
		if !IsAllowedDirectReadRequest("GET", path) {
			t.Errorf("GET %s should be allowed", path)
		}
	}
	for _, path := range []string{"/project", "/project/current", "/session", "/session/ses_1", "/session/ses_1/children", "/event", "/internal/direct/offer", "/session//ses_1/message", "/session/ses_1/../message", "/session/ses_1/./message", "/session/ses_1/message/", "/session/ses_1/message%2Fmsg", "/session/ses_1/message?x=1", "/session/ses_1/message#part", "/session\\ses_1\\message"} {
		if IsAllowedDirectReadRequest("GET", path) {
			t.Errorf("GET %s should be denied", path)
		}
	}
	if IsAllowedDirectReadRequest("POST", "/session/ses_1/message") {
		t.Fatal("direct write was allowed")
	}
}

func TestExactMessagePathIDs(t *testing.T) {
	for _, tc := range []struct {
		method, path, session, message string
		ok                             bool
	}{
		{"GET", "/session/ses_1/message/msg_1", "ses_1", "msg_1", true},
		{"GET", "/session/ses%5F1/message/msg%5F1", "", "", false},
		{"POST", "/session/ses_1/message/msg_1", "", "", false},
		{"GET", "/session/ses_1/message", "", "", false},
		{"GET", "/session/ses_1/message/msg_1/part", "", "", false},
		{"GET", "/session/ses_1/message/msg_1/", "", "", false},
		{"GET", "/session/ses%2F1/message/msg_1", "", "", false},
		{"GET", "/session/ses_1/message/msg%001", "", "", false},
		{"GET", "/session/session_1/message/msg_1", "", "", false},
		{"GET", "/session/ses_1/message/message_1", "", "", false},
	} {
		session, message, ok := ExactMessagePathIDs(tc.method, tc.path)
		if session != tc.session || message != tc.message || ok != tc.ok {
			t.Errorf("%s %s = (%q, %q, %v), want (%q, %q, %v)", tc.method, tc.path, session, message, ok, tc.session, tc.message, ok)
		}
	}
}

func TestIsCanonicalSessionDeletePath(t *testing.T) {
	for _, path := range []string{
		"/session/ses_123",
		"/session/ses_abc-def_123",
		"/session/ses_" + strings.Repeat("a", 252),
	} {
		if _, ok := IsCanonicalSessionDeletePath(path); !ok {
			t.Errorf("expected %q to be a canonical delete path", path)
		}
	}
	for _, path := range []string{
		"",
		"session/ses_123",
		"/session",
		"/session/",
		"/session/ses_",
		"/session/ses_123/",
		"/session/ses_123/children",
		"/session/ses_123/message",
		"/session/ses_123/.",
		"/session/ses_123/..",
		"/session/ses_123/../message",
		"/session/ses_123/...",
		"/session//ses_123",
		"/session//ses_123/",
		"/session//",
		"//session/ses_123",
		"/session/ses_123?force=true",
		"/session/ses_123#frag",
		"/session/ses_123%2F",
		"/session/ses%2F123",
		"/session/ses%00123",
		"/session/ses%5F123",
		"/session/ses%5C123",
		"/session/ses_123%2G",
		"/session/ses_123\n",
		"/session/ses 123",
		"/session/ses_123 with space",
		"/session/ses_123;sub",
		"/session/ses_\xff",
		"/session/session_123",
		"/session/abc",
		"/session/ses_" + strings.Repeat("a", 253),
		"/session/ses_" + strings.Repeat("a", 1024),
		"/session/.",
		"/session/..",
		"/session//",
		"/other/ses_123",
		"/session//ses_123/extra",
	} {
		if id, ok := IsCanonicalSessionDeletePath(path); ok {
			t.Errorf("expected %q to be rejected, got id=%q", path, id)
		}
	}
	if id, ok := IsCanonicalSessionDeletePath("/session/ses_123"); !ok || id != "ses_123" {
		t.Errorf("expected /session/ses_123 to parse to ses_123, got %q ok=%v", id, ok)
	}
}
