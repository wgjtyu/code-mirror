package protocol

import "testing"

func TestIsAllowedDirectRequestPiOnly(t *testing.T) {
	if !IsAllowedDirectRequest(RouteTargetPi, "POST", PiCodingAgentPath, true) {
		t.Fatal("Pi coding-agent POST should be allowed direct")
	}
	if !IsAllowedDirectRequest(RouteTargetPi, "POST", PiCodingAgentPath, false) {
		t.Fatal("Pi coding-agent POST should be allowed on a writable lease")
	}
	if IsAllowedDirectRequest(RouteTargetAgent, "POST", PiCodingAgentPath, false) {
		t.Fatal("agent target must not be allowed direct")
	}
	if IsAllowedDirectRequest(RouteTargetPi, "GET", PiCodingAgentPath, true) {
		t.Fatal("GET must not be allowed direct")
	}
	if IsAllowedDirectRequest(RouteTargetPi, "POST", "/session", false) {
		t.Fatal("non coding-agent path must not be allowed direct")
	}
}

func TestIsPiReadOperation(t *testing.T) {
	for _, op := range []string{PiOpProjectList, PiOpSessionList, PiOpSessionGet, PiOpChatHistory, PiOpModelList, PiOpApprovalList, PiOpApprovalHistory} {
		if !IsPiReadOperation(op) {
			t.Fatalf("%s should be a read operation", op)
		}
	}
	for _, op := range []string{PiOpChatPrompt, PiOpChatCancel, PiOpSessionCreate, PiOpSessionDelete, PiOpModelSet, PiOpApprovalRespond} {
		if IsPiReadOperation(op) {
			t.Fatalf("%s should not be a read operation", op)
		}
	}
}

func TestIsAllowedDirectPiOperation(t *testing.T) {
	if !IsAllowedDirectPiOperation(PiOpChatHistory, true) {
		t.Fatal("Pi chat history should be allowed on a read-only lease")
	}
	if IsAllowedDirectPiOperation(PiOpChatPrompt, true) {
		t.Fatal("Pi prompt must not be allowed on a read-only lease")
	}
	if !IsAllowedDirectPiOperation(PiOpChatPrompt, false) {
		t.Fatal("Pi prompt should be allowed on a writable lease")
	}
	if IsAllowedDirectPiOperation(PiOpSessionList, false) {
		t.Fatal("Pi session list stays on the relay")
	}
}
