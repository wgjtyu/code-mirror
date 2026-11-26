package agent

import (
	"encoding/json"
	"testing"

	"code-mirror/packages/protocol"
)

func TestWithBackendAddsField(t *testing.T) {
	body := []byte(`{"operation":"session.list","cwd":"/work/proj"}`)
	var command protocol.PiAgentCommand
	if err := json.Unmarshal(withBackend(body, protocol.BackendAgy), &command); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if command.Backend != protocol.BackendAgy || command.Operation != protocol.PiOpSessionList || command.Cwd != "/work/proj" {
		t.Fatalf("command = %+v", command)
	}
}

func TestMergePiSessionListsKeepsBothBackends(t *testing.T) {
	piBody, _ := json.Marshal(protocol.PiSessionListResults{Sessions: []protocol.PiSession{
		{NativeID: "pi-1", Backend: protocol.BackendPi, Cwd: "/work/proj", Title: "Pi", CreatedAt: "2026-01-01T00:00:00Z", ModifiedAt: "2026-01-01T00:00:00Z"},
		{NativeID: "shared", Backend: protocol.BackendPi, Cwd: "/work/proj", Title: "Pi", CreatedAt: "2026-01-01T00:00:00Z", ModifiedAt: "2026-01-01T00:00:00Z"},
	}})
	agyBody, _ := json.Marshal(protocol.PiSessionListResults{Sessions: []protocol.PiSession{
		{NativeID: "agy-1", Backend: protocol.BackendAgy, Cwd: "/work/proj", Title: "Agy", CreatedAt: "2026-01-01T00:00:00Z", ModifiedAt: "2026-01-01T00:00:00Z"},
		{NativeID: "shared", Backend: protocol.BackendAgy, Cwd: "/work/proj", Title: "Agy", CreatedAt: "2026-01-01T00:00:00Z", ModifiedAt: "2026-01-01T00:00:00Z"},
	}})
	merged, err := mergePiSessionLists(
		protocol.Envelope{OK: true, Body: piBody},
		protocol.Envelope{OK: true, Body: agyBody},
	)
	if err != nil {
		t.Fatalf("merge: %v", err)
	}
	var result protocol.PiSessionListResults
	if err := json.Unmarshal(merged.Body, &result); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(result.Sessions) != 3 {
		t.Fatalf("sessions = %+v", result.Sessions)
	}
	backends := map[string]string{}
	for _, session := range result.Sessions {
		backends[session.NativeID] = session.Backend
	}
	if backends["pi-1"] != protocol.BackendPi || backends["agy-1"] != protocol.BackendAgy {
		t.Fatalf("backends = %+v", backends)
	}
}
