package protocol

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestValidateBackendID(t *testing.T) {
	cases := []struct {
		name  string
		value string
		ok    bool
	}{
		{"pi", BackendPi, true},
		{"agy", BackendAgy, true},
		{"codex", BackendCodex, true},
		{"future backend", "opencode", true},
		{"dash", "gemini-cli", true},
		{"empty", "", false},
		{"uppercase", "Pi", false},
		{"leading dash", "-pi", false},
		{"leading digit", "3pi", false},
		{"space", "a b", false},
		{"underscore", "a_b", false},
		{"too long", strings.Repeat("a", MaxBackendIDBytes+1), false},
		{"max length", strings.Repeat("a", MaxBackendIDBytes), true},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			err := ValidateBackendID(testCase.value)
			if (err == nil) != testCase.ok {
				t.Fatalf("ValidateBackendID(%q) error = %v", testCase.value, err)
			}
		})
	}
}

func TestNormalizeBackendDefaultsToPi(t *testing.T) {
	if got := NormalizeBackend(""); got != BackendPi {
		t.Fatalf("empty backend normalized to %q", got)
	}
	if got := NormalizeBackend(" agy "); got != BackendAgy {
		t.Fatalf("trimmed backend normalized to %q", got)
	}
}

func TestIsKnownBackend(t *testing.T) {
	if !IsKnownBackend(BackendPi) || !IsKnownBackend(BackendAgy) || !IsKnownBackend(BackendCodex) {
		t.Fatal("known backends must be recognized")
	}
	if IsKnownBackend("opencode") {
		t.Fatal("unimplemented backend must not be known")
	}
}

func TestPiSessionBackendField(t *testing.T) {
	base := `{"nativeId":"sess-1","cwd":"/work/proj","title":"t","messageCount":1,` +
		`"createdAt":"2026-01-02T03:04:05Z","modifiedAt":"2026-01-02T03:04:05Z",` +
		`"persisted":true,"active":false`

	t.Run("absent backend means pi", func(t *testing.T) {
		var session PiSession
		if err := json.Unmarshal([]byte(base+"}"), &session); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if session.Backend != "" {
			t.Fatalf("backend = %q, want empty", session.Backend)
		}
	})

	t.Run("agy backend round-trips", func(t *testing.T) {
		var session PiSession
		if err := json.Unmarshal([]byte(base+`,"backend":"agy"}`), &session); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if session.Backend != BackendAgy {
			t.Fatalf("backend = %q", session.Backend)
		}
	})

	t.Run("invalid backend rejected", func(t *testing.T) {
		var session PiSession
		if err := json.Unmarshal([]byte(base+`,"backend":"Pi"}`), &session); err == nil {
			t.Fatal("expected invalid backend to be rejected")
		}
	})
}

func TestPiSessionStatusIndexRefBackend(t *testing.T) {
	ref := PiSessionStatusIndexRef{SessionID: "sess-1", Backend: BackendAgy, Cwd: "/work/proj", Status: "idle"}
	if err := ref.Validate(); err != nil {
		t.Fatalf("ref validate: %v", err)
	}

	event := PiSessionStatusIndexEvent{
		Type:     PiSessionStatusIndexEventReplaced,
		Epoch:    "epoch-0000000001",
		Sequence: 1,
		Refs: []PiSessionStatusIndexRef{
			{SessionID: "same", Backend: BackendPi, Cwd: "/work/proj", Status: "idle"},
			{SessionID: "same", Backend: BackendAgy, Cwd: "/work/proj", Status: "idle"},
		},
	}
	if err := event.Validate(); err != nil {
		t.Fatalf("same native id under two backends must not collide: %v", err)
	}

	duplicate := event
	duplicate.Refs = []PiSessionStatusIndexRef{
		{SessionID: "same", Backend: BackendAgy, Cwd: "/work/proj", Status: "idle"},
		{SessionID: "same", Backend: BackendAgy, Cwd: "/work/proj", Status: "busy"},
	}
	if err := duplicate.Validate(); err == nil {
		t.Fatal("duplicate backend tuple must be rejected")
	}
}

func TestPiAgentCommandBackendScope(t *testing.T) {
	create := PiAgentCommand{Operation: PiOpSessionCreate, Cwd: "/work/proj", Backend: BackendAgy}
	if err := create.Validate(); err != nil {
		t.Fatalf("session.create with backend: %v", err)
	}

	projectList := PiAgentCommand{Operation: PiOpProjectList, Backend: BackendAgy}
	if err := projectList.Validate(); err == nil {
		t.Fatal("project.list must not carry a backend")
	}

	invalid := PiAgentCommand{Operation: PiOpSessionCreate, Cwd: "/work/proj", Backend: "AGY"}
	if err := invalid.Validate(); err == nil {
		t.Fatal("invalid backend must be rejected")
	}
}

func TestPiApprovalBackend(t *testing.T) {
	approval := PiApproval{
		ID: "pia_1", SessionID: "sess-1", Backend: BackendAgy,
		Tool: PiApprovalToolEdit, Path: "/work/proj/a.txt", CreatedAt: "2026-01-01T00:00:00Z",
	}
	if err := approval.Validate(); err != nil {
		t.Fatalf("validate: %v", err)
	}
	encoded, err := json.Marshal(approval)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var decoded PiApproval
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if decoded.Backend != BackendAgy {
		t.Fatalf("backend = %q", decoded.Backend)
	}
}

func TestSessionStatusIndexEventBackend(t *testing.T) {
	event := PiSessionStatusIndexEvent{
		Type:     PiSessionStatusIndexEventReplaced,
		Backend:  BackendAgy,
		Epoch:    "epoch-0000000001",
		Sequence: 1,
		Refs: []PiSessionStatusIndexRef{
			{SessionID: "sess-1", Backend: BackendAgy, Cwd: "/work/proj", Status: "idle"},
		},
	}
	if err := event.Validate(); err != nil {
		t.Fatalf("validate: %v", err)
	}
	encoded, err := json.Marshal(event)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var decoded PiSessionStatusIndexEvent
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if decoded.Backend != BackendAgy {
		t.Fatalf("backend = %q", decoded.Backend)
	}

	legacy := PiSessionStatusIndexEvent{
		Type: PiSessionStatusIndexEventReplaced, Epoch: "epoch-0000000001", Sequence: 1,
		Refs: []PiSessionStatusIndexRef{{SessionID: "sess-1", Cwd: "/work/proj", Status: "idle"}},
	}
	if err := legacy.Validate(); err != nil {
		t.Fatalf("legacy event rejected: %v", err)
	}
}

func TestPiSessionCommands(t *testing.T) {
	base := PiSession{
		NativeID: "sess-1", Cwd: "/work/proj", Title: "t", MessageCount: 1,
		CreatedAt: "2026-01-01T00:00:00Z", ModifiedAt: "2026-01-01T00:00:00Z",
		Persisted: true, Active: true,
		Commands: []PiCommand{{Name: "compact", Description: "Compact the conversation"}},
	}
	if err := base.Validate(); err != nil {
		t.Fatalf("validate: %v", err)
	}
	encoded, err := json.Marshal(base)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var decoded PiSession
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if len(decoded.Commands) != 1 || decoded.Commands[0].Name != "compact" {
		t.Fatalf("commands = %+v", decoded.Commands)
	}

	invalid := base
	invalid.Commands = []PiCommand{{Name: "Bad Name", Description: "x"}}
	if err := invalid.Validate(); err == nil {
		t.Fatal("invalid command name accepted")
	}
	duplicate := base
	duplicate.Commands = []PiCommand{{Name: "compact", Description: "a"}, {Name: "compact", Description: "b"}}
	if err := duplicate.Validate(); err == nil {
		t.Fatal("duplicate command accepted")
	}
}

func TestCodexProtocolExtensions(t *testing.T) {
	replay := PiAgentCommand{
		Operation: PiOpChatReplay,
		Backend:   BackendCodex,
		Cwd:       "/work/proj",
		NativeID:  "thread-1",
		Replay:    &ChatReplayCursor{Epoch: "codex-epoch-00001", EventID: 3},
	}
	if err := replay.Validate(); err != nil {
		t.Fatalf("codex chat.replay rejected: %v", err)
	}

	questionApproval := PiApproval{
		ID:        "pia_q1",
		SessionID: "thread-1",
		Backend:   BackendCodex,
		Tool:      PiApprovalToolQuestion,
		Questions: []PiApprovalQuestion{
			{
				ID:       "q1",
				Header:   "Approach",
				Question: "Choose an option",
				Options: []PiApprovalQuestionOption{
					{Label: "A", Description: "Option A"},
					{Label: "B", Description: "Option B"},
				},
				IsOther: true,
			},
		},
		CreatedAt: "2026-11-30T00:00:00Z",
	}
	encoded, err := json.Marshal(questionApproval)
	if err != nil {
		t.Fatalf("marshal question approval: %v", err)
	}
	var decoded PiApproval
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatalf("unmarshal question approval: %v", err)
	}
	if decoded.Tool != PiApprovalToolQuestion || len(decoded.Questions) != 1 || decoded.Questions[0].ID != "q1" {
		t.Fatalf("decoded question approval mismatch: %+v", decoded)
	}

	respond := PiAgentCommand{
		Operation:  PiOpApprovalRespond,
		Backend:    BackendCodex,
		Cwd:        "/work/proj",
		NativeID:   "thread-1",
		ApprovalID: "pia_q1",
		Decision:   PiApprovalDecisionOnce,
		Answers:    map[string][]string{"q1": {"A"}},
	}
	if err := respond.Validate(); err != nil {
		t.Fatalf("question approval.respond rejected: %v", err)
	}

	invalidRespond := PiAgentCommand{
		Operation: PiOpSessionGet,
		Backend:   BackendCodex,
		Cwd:       "/work/proj",
		NativeID:  "thread-1",
		Answers:   map[string][]string{"q1": {"A"}},
	}
	if err := invalidRespond.Validate(); err == nil {
		t.Fatal("answers on non-approval command must be rejected")
	}
}
