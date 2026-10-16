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

func TestIsAllowedDirectRequestOpencodeReadOnly(t *testing.T) {
	for _, path := range []string{"/global/health", "/cm/models", "/file", "/file/content", "/vcs/diff", "/session/status", "/session/ses_1/message", "/session/ses_1/message/msg_1", "/session/ses_1/message/msg_1/part/prt_1/blob/blob_1", "/session/ses_1/todo", "/session/ses_1/diff"} {
		if !IsAllowedDirectRequest(RouteTargetOpencode, "GET", path, true) {
			t.Errorf("GET %s should be allowed", path)
		}
	}
	for _, path := range []string{"/project", "/project/current", "/session", "/session/ses_1", "/session/ses_1/children", "/event", "/internal/direct/offer", "/session//ses_1/message", "/session/ses_1/../message", "/session/ses_1/./message", "/session/ses_1/message/", "/session/ses_1/message%2Fmsg", "/session/ses_1/message?x=1", "/session/ses_1/message#part", "/session\\ses_1\\message"} {
		if IsAllowedDirectRequest(RouteTargetOpencode, "GET", path, true) {
			t.Errorf("GET %s should be denied", path)
		}
	}
	// A read-only lease admits reads only, even for an allowlisted route.
	for _, tc := range [][2]string{{"POST", "/session/ses_1/message"}, {"POST", "/session/ses_1/abort"}, {"POST", "/session"}, {"DELETE", "/session/ses_1"}} {
		if IsAllowedDirectRequest(RouteTargetOpencode, tc[0], tc[1], true) {
			t.Errorf("%s %s should be denied for a read-only lease", tc[0], tc[1])
		}
	}
}

func TestIsAllowedDirectRequestOpencodeWritable(t *testing.T) {
	for _, tc := range [][2]string{{"GET", "/session/ses_1/message"}, {"POST", "/session/ses_1/abort"}, {"POST", "/session/ses_1/permissions/per_1"}, {"POST", "/cm/restart"}} {
		if !IsAllowedDirectRequest(RouteTargetOpencode, tc[0], tc[1], false) {
			t.Errorf("%s %s should be allowed for a writable lease", tc[0], tc[1])
		}
	}
	// Cloud must observe or authorize these writes itself:
	//
	//   - project and session metadata (ADR-0028),
	//   - the fail-closed completion watch that Cloud arms on prompt_async and on
	//     the blocking message send,
	//   - the dedicated session-deletion route with its tombstone,
	//   - the question, session, and directory validation before a reply.
	for _, tc := range [][2]string{{"GET", "/project"}, {"GET", "/project/current"}, {"GET", "/session"}, {"GET", "/session/ses_1"}, {"POST", "/session"}, {"POST", "/session/ses_1/title/regenerate"}, {"POST", "/session/ses_1/prompt_async"}, {"POST", "/session/ses_1/message"}, {"POST", "/question/que_1/reply"}, {"POST", "/question/que_1/reject"}, {"DELETE", "/session/ses_1"}} {
		if IsAllowedDirectRequest(RouteTargetOpencode, tc[0], tc[1], false) {
			t.Errorf("%s %s must stay on the relay", tc[0], tc[1])
		}
	}
}

func TestIsAllowedDirectRequestPi(t *testing.T) {
	if !IsAllowedDirectRequest(RouteTargetPi, "POST", PiCodingAgentPath, false) {
		t.Fatal("POST /cm/coding-agent should be allowed for pi")
	}
	if !IsAllowedDirectRequest(RouteTargetPi, "POST", PiCodingAgentPath, true) {
		t.Fatal("the pi action route shape is level-independent; the operation decides")
	}
	for _, tc := range [][2]string{{"GET", PiCodingAgentPath}, {"POST", "/cm/backend-capabilities"}, {"POST", "/global/health"}, {"POST", "/session"}} {
		if IsAllowedDirectRequest(RouteTargetPi, tc[0], tc[1], false) {
			t.Errorf("%s %s should be denied for pi", tc[0], tc[1])
		}
	}
	if IsAllowedDirectRequest(RouteTargetAgent, "GET", "/global/health", true) {
		t.Fatal("the aggregate agent target must not cross directly")
	}
	if IsAllowedDirectRequest("", "GET", "/global/health", true) {
		t.Fatal("an empty target must not cross directly")
	}
}

// TestIsAllowedDirectPiOperation 校验直连 Pi 操作集：目录同步留在
// 中继，会话级读操作、提示与状态设置操作可以直连（ADR-0097、ADR-0099）。
func TestIsAllowedDirectPiOperation(t *testing.T) {
	for _, operation := range []string{PiOpChatHistory, PiOpModelList, PiOpApprovalList, PiOpApprovalHistory} {
		if !IsAllowedDirectPiOperation(operation, true) {
			t.Errorf("%s should cross directly on a read-only lease", operation)
		}
	}
	for _, operation := range []string{PiOpChatPrompt, PiOpChatCancel, PiOpModelSet, PiOpApprovalRespond, PiOpApprovalClear} {
		if IsAllowedDirectPiOperation(operation, true) {
			t.Errorf("%s must stay on the relay for a read-only lease", operation)
		}
		if !IsAllowedDirectPiOperation(operation, false) {
			t.Errorf("%s should cross directly on a writable lease", operation)
		}
	}
	// Cloud 必须观察或落表的操作永远走中继。
	for _, operation := range []string{PiOpProjectList, PiOpSessionList, PiOpSessionGet, PiOpSessionCreate, PiOpSessionClose, PiOpSessionDelete, PiOpSessionNameRegenerate, PiOpDiagnosticsHealth, ""} {
		if IsAllowedDirectPiOperation(operation, false) {
			t.Errorf("%s must stay on the relay", operation)
		}
	}
}

func TestIsPiReadOperation(t *testing.T) {
	for _, operation := range []string{PiOpProjectList, PiOpSessionList, PiOpSessionGet, PiOpChatHistory, PiOpModelList, PiOpApprovalList, PiOpApprovalHistory} {
		if !IsPiReadOperation(operation) {
			t.Errorf("%s should be a read operation", operation)
		}
	}
	for _, operation := range []string{PiOpSessionCreate, PiOpSessionClose, PiOpSessionDelete, PiOpSessionNameRegenerate, PiOpChatPrompt, PiOpChatCancel, PiOpModelSet, PiOpApprovalRespond, PiOpApprovalClear, PiOpDiagnosticsHealth, "", "session.unknown"} {
		if IsPiReadOperation(operation) {
			t.Errorf("%s should not be a read operation", operation)
		}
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
