package cloud

import (
	"encoding/json"
	"testing"

	"code-mirror/packages/protocol"
)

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
