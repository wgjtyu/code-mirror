package acp

import (
	"encoding/json"
	"testing"
)

func TestToolUpdatesAcceptNativeAndLegacyWireShapes(t *testing.T) {
	for _, wire := range []string{
		`{"sessionUpdate":"tool_call","toolCallId":"call-1","kind":"edit","content":[{"type":"diff"}]}`,
		`{"sessionUpdate":"tool_call","toolCall":{"toolCallId":"call-1","kind":"edit","content":[{"type":"diff"}]}}`,
	} {
		var u Update
		if err := json.Unmarshal([]byte(wire), &u); err != nil || u.Content != nil || u.ToolCall == nil || u.ToolCall.ToolCallID != "call-1" || u.ToolCall.Kind != "edit" || string(u.ToolCall.Content) != `[{"type":"diff"}]` {
			t.Fatal("tool shape mismatch", err)
		}
	}
	var text Update
	if err := json.Unmarshal([]byte(`{"sessionUpdate":"agent_message_chunk","content":[]}`), &text); err == nil {
		t.Fatal("accepted invalid text content array")
	}
}
