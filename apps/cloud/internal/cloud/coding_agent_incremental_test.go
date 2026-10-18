package cloud

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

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
