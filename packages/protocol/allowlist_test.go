package protocol

import "testing"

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
		{"DELETE", "/session/ses_123"},
		{"PATCH", "/session/ses_123"},
		{"POST", "/session//title/regenerate"},
		{"POST", "/session/id/title/regenerate"},
		{"POST", "/session/ses_123/title/regenerate/extra"},
		{"POST", "/session/ses%2F123/title/regenerate"},
		{"POST", "/session/ses%00123/title/regenerate"},
		{"POST", "/session/ses%ZZ/title/regenerate"},
		{"POST", "/session/ses%5F123/title/regenerate"},
		{"POST", "/session/ses%5C123/title/regenerate"},
	}
	for _, test := range denied {
		if IsAllowedOpencodeRequest(test.method, test.path) {
			t.Fatalf("expected %s %s to be denied", test.method, test.path)
		}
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
			t.Errorf("%s %s = (%q, %q, %v), want (%q, %q, %v)", tc.method, tc.path, session, message, ok, tc.session, tc.message, tc.ok)
		}
	}
}
