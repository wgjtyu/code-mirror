package protocol

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestPiProjectValidate(t *testing.T) {
	cases := []struct {
		name string
		p    PiProject
		want bool
	}{
		{"valid", PiProject{Cwd: "/work/proj"}, false},
		{"relative", PiProject{Cwd: "work/proj"}, true},
		{"dot", PiProject{Cwd: "/work/../etc"}, true},
		{"trailing", PiProject{Cwd: "/work/proj/"}, true},
		{"empty", PiProject{Cwd: ""}, true},
	}
	for _, tc := range cases {
		err := tc.p.Validate()
		if (err != nil) != tc.want {
			t.Errorf("%s: Validate() err=%v, want error=%v", tc.name, err, tc.want)
		}
	}
}

func TestIsCleanWirePath(t *testing.T) {
	cases := []struct {
		name string
		path string
		want bool
	}{
		{"posix", "/work/proj", true},
		{"posix nested", "/work/proj/sub", true},
		{"win drive backslash", `C:\work\proj`, true},
		{"win drive forward", "C:/work/proj", true},
		{"win drive lower", "d:/work", true},
		{"unc backslash", `\\server\share\path`, true},
		{"unc forward", "//server/share/path", true},
		{"relative", "work/proj", false},
		{"dotdot", "/work/../etc", false},
		{"dot", "/work/./proj", false},
		{"trailing", "/work/proj/", false},
		{"empty segment", "/work//proj", false},
		{"empty", "", false},
		{"bare posix root", "/", false},
		{"bare drive root", `C:\`, false},
		{"drive no sep", "C:work", false},
		{"unc single backslash", `\server\share`, false},
		{"unc server only", "//server", false},
		{"unc server only backslash", `\\server`, false},
		{"unc share root valid path", `\\server\share`, true},
		{"unc share root forward valid", "//server/share", true},
		{"unc valid", `\\server\share\dir`, true},
	}
	for _, tc := range cases {
		if got := isCleanWirePath(tc.path); got != tc.want {
			t.Errorf("%s: isCleanWirePath(%q) = %v, want %v", tc.name, tc.path, got, tc.want)
		}
	}
}

const testNow = "2026-01-02T00:00:00.000000000Z"

func TestIsNativeFilesystemRoot(t *testing.T) {
	cases := []struct {
		name string
		path string
		want bool
	}{
		{"posix root", "/", true},
		{"drive root backslash", `C:\`, true},
		{"drive root forward", "C:/", true},
		{"drive bare colon", "C:", true},
		{"drive lower", "d:\\", true},
		{"drive with path", `C:\work`, false},
		{"unc share root backslash", `\\server\share`, true},
		{"unc share root forward", "//server/share", true},
		{"unc deeper", `\\server\share\dir`, false},
		{"posix with path", "/work", false},
		{"relative", "work", false},
		{"empty", "", false},
	}
	for _, tc := range cases {
		if got := IsNativeFilesystemRoot(tc.path); got != tc.want {
			t.Errorf("%s: IsNativeFilesystemRoot(%q) = %v, want %v", tc.name, tc.path, got, tc.want)
		}
	}
}

func TestPiSessionUnmarshalStrict(t *testing.T) {
	valid := func() PiSession {
		return PiSession{
			NativeID: "nat_1", Cwd: "/work/proj", Title: "t", MessageCount: 3,
			CreatedAt: testNow, ModifiedAt: testNow, Persisted: true, Active: false,
		}
	}
	validJSON := func() []byte {
		s := valid()
		return []byte(fmt.Sprintf(`{"nativeId":%q,"cwd":%q,"title":%q,"messageCount":%d,"createdAt":%q,"modifiedAt":%q,"persisted":%t,"active":%t}`,
			s.NativeID, s.Cwd, s.Title, s.MessageCount, s.CreatedAt, s.ModifiedAt, s.Persisted, s.Active))
	}

	// Valid decodes and preserves all fields.
	{
		var s PiSession
		if err := json.Unmarshal(validJSON(), &s); err != nil {
			t.Fatalf("valid unmarshal: %v", err)
		}
		if s.NativeID != "nat_1" || s.Cwd != "/work/proj" || s.Title != "t" || s.MessageCount != 3 || !s.Persisted || s.Active {
			t.Fatalf("valid unmarshal mutated fields: %+v", s)
		}
	}

	cases := []struct {
		name string
		body string
	}{
		{"missing nativeId", `{"cwd":"/work","title":"t","messageCount":0,"createdAt":"` + testNow + `","modifiedAt":"` + testNow + `","persisted":true,"active":false}`},
		{"null nativeId", `{"nativeId":null,"cwd":"/work","title":"t","messageCount":0,"createdAt":"` + testNow + `","modifiedAt":"` + testNow + `","persisted":true,"active":false}`},
		{"null messageCount", `{"nativeId":"n","cwd":"/work","title":"t","messageCount":null,"createdAt":"` + testNow + `","modifiedAt":"` + testNow + `","persisted":true,"active":false}`},
		{"null persisted", `{"nativeId":"n","cwd":"/work","title":"t","messageCount":0,"createdAt":"` + testNow + `","modifiedAt":"` + testNow + `","persisted":null,"active":false}`},
		{"null active", `{"nativeId":"n","cwd":"/work","title":"t","messageCount":0,"createdAt":"` + testNow + `","modifiedAt":"` + testNow + `","persisted":true,"active":null}`},
		{"missing cwd", `{"nativeId":"n","title":"t","messageCount":0,"createdAt":"` + testNow + `","modifiedAt":"` + testNow + `","persisted":true,"active":false}`},
		{"unknown field", `{"nativeId":"n","cwd":"/work","title":"t","messageCount":0,"createdAt":"` + testNow + `","modifiedAt":"` + testNow + `","persisted":true,"active":false,"firstMessage":"x"}`},
		{"trailing data", `{"nativeId":"n","cwd":"/work","title":"t","messageCount":0,"createdAt":"` + testNow + `","modifiedAt":"` + testNow + `","persisted":true,"active":false}{}`},
		{"alias NativeId wrong case", `{"NativeId":"n","cwd":"/work","title":"t","messageCount":0,"createdAt":"` + testNow + `","modifiedAt":"` + testNow + `","persisted":true,"active":false}`},
		{"duplicate nativeId", `{"nativeId":"n","nativeId":"m","cwd":"/work","title":"t","messageCount":0,"createdAt":"` + testNow + `","modifiedAt":"` + testNow + `","persisted":true,"active":false}`},
		{"duplicate cwd", `{"nativeId":"n","cwd":"/work","cwd":"/x","title":"t","messageCount":0,"createdAt":"` + testNow + `","modifiedAt":"` + testNow + `","persisted":true,"active":false}`},
		{"trailing junk not json", `{"nativeId":"n","cwd":"/work","title":"t","messageCount":0,"createdAt":"` + testNow + `","modifiedAt":"` + testNow + `","persisted":true,"active":false}extra`},
	}
	for _, tc := range cases {
		var s PiSession
		if err := json.Unmarshal([]byte(tc.body), &s); err == nil {
			t.Errorf("%s: expected error, got nil (decoded %+v)", tc.name, s)
		}
	}
}

func TestPiSessionValidate(t *testing.T) {
	valid := func() PiSession {
		return PiSession{
			NativeID: "nat_1", Cwd: "/work/proj", Title: "t", MessageCount: 0,
			CreatedAt:  time.Now().UTC().Format(time.RFC3339Nano),
			ModifiedAt: time.Now().UTC().Format(time.RFC3339Nano),
		}
	}
	cases := []struct {
		name string
		mut  func(s *PiSession)
		want bool
	}{
		{"valid", func(s *PiSession) {}, false},
		{"empty native", func(s *PiSession) { s.NativeID = "" }, true},
		{"native slash", func(s *PiSession) { s.NativeID = "a/b" }, true},
		{"native space", func(s *PiSession) { s.NativeID = "a b" }, true},
		{"native null", func(s *PiSession) { s.NativeID = "a\x00b" }, true},
		{"native too long", func(s *PiSession) { s.NativeID = strings.Repeat("a", MaxPiNativeIDBytes+1) }, true},
		{"relative cwd", func(s *PiSession) { s.Cwd = "work" }, true},
		{"dot cwd", func(s *PiSession) { s.Cwd = "/work/../etc" }, true},
		{"title null", func(s *PiSession) { s.Title = "a\x00b" }, true},
		{"title too long", func(s *PiSession) { s.Title = strings.Repeat("a", MaxPiTitleBytes+1) }, true},
		{"negative count", func(s *PiSession) { s.MessageCount = -1 }, true},
		{"count too large", func(s *PiSession) { s.MessageCount = MaxPiMessageCount + 1 }, true},
		{"empty created", func(s *PiSession) { s.CreatedAt = "" }, true},
		{"bad created", func(s *PiSession) { s.CreatedAt = "not-a-date" }, true},
		{"empty modified", func(s *PiSession) { s.ModifiedAt = "" }, true},
		{"bad modified", func(s *PiSession) { s.ModifiedAt = "not-a-date" }, true},
		{"rfc3339 created ok", func(s *PiSession) { s.CreatedAt = "2026-01-01T00:00:00Z" }, false},
		{"modified before created", func(s *PiSession) { s.CreatedAt = "2026-01-02T00:00:00Z"; s.ModifiedAt = "2026-01-01T00:00:00Z" }, true},
	}
	for _, tc := range cases {
		s := valid()
		tc.mut(&s)
		err := s.Validate()
		if (err != nil) != tc.want {
			t.Errorf("%s: Validate() err=%v, want error=%v", tc.name, err, tc.want)
		}
	}
}

func TestPiChatCommandsAreTextOnlyAndScoped(t *testing.T) {
	valid := PiAgentCommand{Operation: PiOpChatPrompt, Cwd: "/work/project", NativeID: "native_1", Prompt: "hello"}
	if err := valid.Validate(); err != nil {
		t.Fatalf("valid prompt rejected: %v", err)
	}
	for name, command := range map[string]PiAgentCommand{
		"empty prompt":               {Operation: PiOpChatPrompt, Cwd: "/work/project", NativeID: "native_1"},
		"provider field unavailable": {Operation: PiOpChatPrompt, Cwd: "/work/project", NativeID: "native_1", Prompt: "\x00"},
		"history prompt":             {Operation: PiOpChatHistory, Cwd: "/work/project", NativeID: "native_1", Prompt: "no"},
		"cancel title":               {Operation: PiOpChatCancel, Cwd: "/work/project", NativeID: "native_1", Title: "no"},
		"relative cwd":               {Operation: PiOpChatPrompt, Cwd: "project", NativeID: "native_1", Prompt: "hello"},
	} {
		if err := command.Validate(); err == nil {
			t.Errorf("%s: expected validation error", name)
		}
	}
}

func TestPiChatMessageValidate(t *testing.T) {
	valid := PiChatMessage{ID: "pim_1", Role: "assistant", Text: "hello", CreatedAt: testNow}
	if err := valid.Validate(); err != nil {
		t.Fatalf("valid message rejected: %v", err)
	}
	for name, message := range map[string]PiChatMessage{
		"role":      {Role: "tool", Text: "hello", CreatedAt: testNow},
		"empty":     {Role: "user", CreatedAt: testNow},
		"nul":       {Role: "user", Text: "a\x00b", CreatedAt: testNow},
		"timestamp": {Role: "user", Text: "hello", CreatedAt: "now"},
	} {
		if err := message.Validate(); err == nil {
			t.Errorf("%s: expected validation error", name)
		}
	}
}

func TestPiChatCursorAndEventValidate(t *testing.T) {
	cursor := PiChatCursor{Epoch: "abcdefghijklmnop", Sequence: 0}
	if err := cursor.Validate(); err != nil {
		t.Fatalf("valid cursor rejected: %v", err)
	}
	event := PiChatEvent{
		Type: "chat.replaced", SessionID: "native_1", Epoch: cursor.Epoch, Sequence: 1, Status: "idle",
		Messages: []PiChatMessage{{ID: "pim_1", Role: "assistant", Text: "hello", CreatedAt: testNow}},
	}
	if err := event.Validate(); err != nil {
		t.Fatalf("valid event rejected: %v", err)
	}
	event.Status = "unknown"
	if err := event.Validate(); err == nil {
		t.Fatal("invalid event status accepted")
	}
	event.Status = "idle"
	event.Type = "chat.resync"
	if err := event.Validate(); err == nil {
		t.Fatal("resync event with messages accepted")
	}
	event.Messages = nil
	if err := event.Validate(); err != nil {
		t.Fatalf("valid resync event rejected: %v", err)
	}
	if err := (PiChatCursor{Epoch: "bad epoch"}).Validate(); err == nil {
		t.Fatal("invalid cursor epoch accepted")
	}
}
