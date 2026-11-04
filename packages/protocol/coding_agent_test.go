package protocol

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math"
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
	sizeBytes := int64(4096)
	valid := func() PiSession {
		return PiSession{
			NativeID: "nat_1", Cwd: "/work/proj", Title: "t", MessageCount: 3, SizeBytes: &sizeBytes,
			CreatedAt: testNow, ModifiedAt: testNow, Persisted: true, Active: false,
		}
	}
	validJSON := func() []byte {
		s := valid()
		return []byte(fmt.Sprintf(`{"nativeId":%q,"cwd":%q,"title":%q,"messageCount":%d,"sizeBytes":%d,"createdAt":%q,"modifiedAt":%q,"persisted":%t,"active":%t}`,
			s.NativeID, s.Cwd, s.Title, s.MessageCount, *s.SizeBytes, s.CreatedAt, s.ModifiedAt, s.Persisted, s.Active))
	}

	// Valid decodes and preserves all fields.
	{
		var s PiSession
		if err := json.Unmarshal(validJSON(), &s); err != nil {
			t.Fatalf("valid unmarshal: %v", err)
		}
		if s.NativeID != "nat_1" || s.Cwd != "/work/proj" || s.Title != "t" || s.MessageCount != 3 || s.SizeBytes == nil || *s.SizeBytes != 4096 || !s.Persisted || s.Active {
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
		{"negative size", func(s *PiSession) { size := int64(-1); s.SizeBytes = &size }, true},
		{"size too large", func(s *PiSession) { size := MaxPiSessionSizeBytes + 1; s.SizeBytes = &size }, true},
		{"zero size ok", func(s *PiSession) { size := int64(0); s.SizeBytes = &size }, false},
		{"max size ok", func(s *PiSession) { size := MaxPiSessionSizeBytes; s.SizeBytes = &size }, false},
		{"empty created", func(s *PiSession) { s.CreatedAt = "" }, true},
		{"bad created", func(s *PiSession) { s.CreatedAt = "not-a-date" }, true},
		{"empty modified", func(s *PiSession) { s.ModifiedAt = "" }, true},
		{"bad modified", func(s *PiSession) { s.ModifiedAt = "not-a-date" }, true},
		{"rfc3339 created ok", func(s *PiSession) { s.CreatedAt = "2026-01-01T00:00:00Z" }, false},
		{"modified before created", func(s *PiSession) { s.CreatedAt = "2026-01-02T00:00:00Z"; s.ModifiedAt = "2026-01-01T00:00:00Z" }, false},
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

func TestPiChatCommandsAreTextOrAttachmentScoped(t *testing.T) {
	valid := PiAgentCommand{Operation: PiOpChatPrompt, Cwd: "/work/project", NativeID: "native_1", Prompt: "hello"}
	if err := valid.Validate(); err != nil {
		t.Fatalf("valid prompt rejected: %v", err)
	}
	attachmentOnly := PiAgentCommand{Operation: PiOpChatPrompt, Cwd: "/work/project", NativeID: "native_1", Attachments: []PiPromptAttachment{{Name: "note.txt", MIME: PiAttachmentMIMETextPlain, DataBase64: base64.StdEncoding.EncodeToString([]byte("hello"))}}}
	if err := attachmentOnly.Validate(); err != nil {
		t.Fatalf("attachment-only prompt rejected: %v", err)
	}
	compact := PiAgentCommand{Operation: PiOpChatCompact, Cwd: "/work/project", NativeID: "native_1"}
	if err := compact.Validate(); err != nil {
		t.Fatalf("valid compact rejected: %v", err)
	}
	for name, command := range map[string]PiAgentCommand{
		"compact prompt":              {Operation: PiOpChatCompact, Cwd: "/work/project", NativeID: "native_1", Prompt: "no"},
		"compact title":               {Operation: PiOpChatCompact, Cwd: "/work/project", NativeID: "native_1", Title: "no"},
		"compact missing session":     {Operation: PiOpChatCompact, Cwd: "/work/project"},
		"empty prompt":                {Operation: PiOpChatPrompt, Cwd: "/work/project", NativeID: "native_1"},
		"provider field unavailable":  {Operation: PiOpChatPrompt, Cwd: "/work/project", NativeID: "native_1", Prompt: "\x00"},
		"history prompt":              {Operation: PiOpChatHistory, Cwd: "/work/project", NativeID: "native_1", Prompt: "no"},
		"cancel title":                {Operation: PiOpChatCancel, Cwd: "/work/project", NativeID: "native_1", Title: "no"},
		"relative cwd":                {Operation: PiOpChatPrompt, Cwd: "project", NativeID: "native_1", Prompt: "hello"},
		"attachments on compact":      {Operation: PiOpChatCompact, Cwd: "/work/project", NativeID: "native_1", Attachments: attachmentOnly.Attachments},
		"empty attachment name":       {Operation: PiOpChatPrompt, Cwd: "/work/project", NativeID: "native_1", Attachments: []PiPromptAttachment{{Name: "", MIME: PiAttachmentMIMETextPlain, DataBase64: "aGVsbG8="}}},
		"unsupported attachment mime": {Operation: PiOpChatPrompt, Cwd: "/work/project", NativeID: "native_1", Attachments: []PiPromptAttachment{{Name: "a.pdf", MIME: "application/pdf", DataBase64: "aGVsbG8="}}},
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
	// 只有 thinking 的助手消息合法，Web 需要据此渲染思考卡片。
	thinkingOnly := PiChatMessage{ID: "pim_thinking", Role: "assistant", Thinking: "inspect the request", CreatedAt: testNow}
	if err := thinkingOnly.Validate(); err != nil {
		t.Fatalf("thinking-only message rejected: %v", err)
	}
	overlong := strings.Repeat("x", MaxPiThinkingBytes+1)
	for name, message := range map[string]PiChatMessage{
		"role":              {Role: "tool", Text: "hello", CreatedAt: testNow},
		"empty":             {Role: "user", CreatedAt: testNow},
		"nul":               {Role: "user", Text: "a\x00b", CreatedAt: testNow},
		"timestamp":         {Role: "user", Text: "hello", CreatedAt: "now"},
		"user thinking":     {Role: "user", Text: "hello", Thinking: "hmm", CreatedAt: testNow},
		"nul thinking":      {Role: "assistant", Thinking: "a\x00b", CreatedAt: testNow},
		"overlong thinking": {Role: "assistant", Thinking: overlong, CreatedAt: testNow},
	} {
		if err := message.Validate(); err == nil {
			t.Errorf("%s: expected validation error", name)
		}
	}
	compactionWithThinking := PiChatMessage{ID: "pim_compaction", Role: "compaction", Text: "summary", Thinking: "hmm", CreatedAt: testNow}
	if err := compactionWithThinking.Validate(); err == nil {
		t.Fatal("compaction thinking accepted")
	}
}

func TestPiCompactionMessageValidate(t *testing.T) {
	tokensBefore := int64(12_000)
	valid := PiChatMessage{ID: "pim_compaction", Role: "compaction", Text: "Earlier work completed.", TokensBefore: &tokensBefore, CreatedAt: testNow}
	if err := valid.Validate(); err != nil {
		t.Fatalf("valid compaction message rejected: %v", err)
	}
	// tokensBefore 是可选字段，不带时仍然合法。
	valid.TokensBefore = nil
	if err := valid.Validate(); err != nil {
		t.Fatalf("compaction message without tokens rejected: %v", err)
	}
	zero, negative, tooLarge := int64(0), int64(-1), int64(MaxPiContextTokens+1)
	for name, message := range map[string]PiChatMessage{
		"empty text":       {Role: "compaction", CreatedAt: testNow},
		"tools":            {Role: "compaction", Text: "summary", Tools: []PiToolCall{{ID: "pit_1", Name: "read", Input: map[string]any{"path": "a"}, Status: "completed"}}, CreatedAt: testNow},
		"error":            {Role: "compaction", Text: "summary", Error: &PiChatMessageError{Reason: "error"}, CreatedAt: testNow},
		"output tokens":    {Role: "compaction", Text: "summary", OutputTokens: &tokensBefore, CreatedAt: testNow},
		"user tokens":      {Role: "user", Text: "hello", TokensBefore: &tokensBefore, CreatedAt: testNow},
		"assistant tokens": {Role: "assistant", Text: "hello", TokensBefore: &tokensBefore, CreatedAt: testNow},
		"zero tokens":      {Role: "compaction", Text: "summary", TokensBefore: &zero, CreatedAt: testNow},
		"negative tokens":  {Role: "compaction", Text: "summary", TokensBefore: &negative, CreatedAt: testNow},
		"large tokens":     {Role: "compaction", Text: "summary", TokensBefore: &tooLarge, CreatedAt: testNow},
	} {
		if err := message.Validate(); err == nil {
			t.Errorf("%s: expected validation error", name)
		}
	}
}

func TestPiChatMessageTokenMetricsValidate(t *testing.T) {
	outputTokens, tokensPerSecond := int64(120), 42.5
	valid := PiChatMessage{ID: "pim_speed", Role: "assistant", Text: "hello", CreatedAt: testNow, OutputTokens: &outputTokens, OutputTokensPerSecond: &tokensPerSecond}
	if err := valid.Validate(); err != nil {
		t.Fatalf("valid token metrics rejected: %v", err)
	}
	negative, tooFast, zero := int64(-1), 1e7, 0.0
	nan, infinite := math.NaN(), math.Inf(1)
	for name, message := range map[string]PiChatMessage{
		"user tokens":    {Role: "user", Text: "hello", CreatedAt: testNow, OutputTokens: &outputTokens},
		"user speed":     {Role: "user", Text: "hello", CreatedAt: testNow, OutputTokensPerSecond: &tokensPerSecond},
		"negative":       {Role: "assistant", Text: "hello", CreatedAt: testNow, OutputTokens: &negative},
		"zero speed":     {Role: "assistant", Text: "hello", CreatedAt: testNow, OutputTokensPerSecond: &zero},
		"too fast":       {Role: "assistant", Text: "hello", CreatedAt: testNow, OutputTokensPerSecond: &tooFast},
		"nan speed":      {Role: "assistant", Text: "hello", CreatedAt: testNow, OutputTokensPerSecond: &nan},
		"infinite speed": {Role: "assistant", Text: "hello", CreatedAt: testNow, OutputTokensPerSecond: &infinite},
	} {
		if err := message.Validate(); err == nil {
			t.Errorf("%s: expected validation error", name)
		}
	}
}

func TestPiChatMessageErrorValidate(t *testing.T) {
	valid := []PiChatMessage{
		{ID: "pim_error", Role: "assistant", Text: "partial", CreatedAt: testNow, Error: &PiChatMessageError{Reason: "error", Message: "provider returned 500"}},
		// 只有错误元数据的助手消息仍然合法，Web 端据此渲染失败卡片。
		{ID: "pim_length", Role: "assistant", CreatedAt: testNow, Error: &PiChatMessageError{Reason: "length"}},
	}
	for _, message := range valid {
		if err := message.Validate(); err != nil {
			t.Fatalf("valid error metadata rejected: %v", err)
		}
	}
	overlong := strings.Repeat("a", MaxPiMessageErrorBytes+1)
	for name, message := range map[string]PiChatMessage{
		"user error":     {Role: "user", Text: "hello", CreatedAt: testNow, Error: &PiChatMessageError{Reason: "error"}},
		"unknown reason": {Role: "assistant", CreatedAt: testNow, Error: &PiChatMessageError{Reason: "aborted"}},
		"empty reason":   {Role: "assistant", CreatedAt: testNow, Error: &PiChatMessageError{}},
		"nul byte":       {Role: "assistant", CreatedAt: testNow, Error: &PiChatMessageError{Reason: "error", Message: "bad\x00"}},
		"overlong":       {Role: "assistant", CreatedAt: testNow, Error: &PiChatMessageError{Reason: "error", Message: overlong}},
	} {
		if err := message.Validate(); err == nil {
			t.Errorf("%s: expected validation error", name)
		}
	}
}

func TestPiToolMessageValidate(t *testing.T) {
	valid := PiChatMessage{
		ID: "pim_tools", Role: "assistant", CreatedAt: testNow,
		Tools: []PiToolCall{{ID: "pit_1", Name: "read", Input: map[string]any{"path": "src/main.go", "offset": 1}, Status: "completed", Output: "package main"}},
	}
	if err := valid.Validate(); err != nil {
		t.Fatalf("valid tool message rejected: %v", err)
	}
	for _, tool := range []PiToolCall{
		{ID: "pit_write", Name: "write", Input: map[string]any{"path": "src/main.go"}, Status: "completed"},
		{ID: "pit_edit", Name: "edit", Input: map[string]any{"external": true}, Status: "completed"},
		{ID: "pit_bash", Name: "bash", Input: map[string]any{"command": "echo failed"}, Status: "error", Output: "failed"},
		{ID: "pit_bash_legacy", Name: "bash", Input: map[string]any{}, Status: "completed"},
	} {
		message := PiChatMessage{ID: "pim_mutation", Role: "assistant", CreatedAt: testNow, Tools: []PiToolCall{tool}}
		if err := message.Validate(); err != nil {
			t.Fatalf("valid %s public transcript rejected: %v", tool.Name, err)
		}
	}
	for name, tool := range map[string]PiToolCall{
		"write missing scope": {ID: "pit_1", Name: "write", Input: map[string]any{}, Status: "completed"},
		"write private input": {ID: "pit_1", Name: "write", Input: map[string]any{"path": "src/main.go", "content": "secret"}, Status: "completed"},
		"write output":        {ID: "pit_1", Name: "write", Input: map[string]any{"path": "src/main.go"}, Status: "completed", Output: "secret"},
		"edit false external": {ID: "pit_1", Name: "edit", Input: map[string]any{"external": false}, Status: "completed"},
		"bash unknown input":  {ID: "pit_1", Name: "bash", Input: map[string]any{"command": "echo ok", "timeout": 1000}, Status: "completed"},
		"bash empty command":  {ID: "pit_1", Name: "bash", Input: map[string]any{"command": ""}, Status: "completed"},
		"absolute path":       {ID: "pit_1", Name: "read", Input: map[string]any{"path": "/private/file"}, Status: "completed"},
		"absolute trailing":   {ID: "pit_1", Name: "read", Input: map[string]any{"path": "/private/file/"}, Status: "completed"},
		"absolute repeated":   {ID: "pit_1", Name: "read", Input: map[string]any{"path": "/private//file"}, Status: "completed"},
		"windows rooted":      {ID: "pit_1", Name: "read", Input: map[string]any{"path": `\private\file`}, Status: "completed"},
		"windows drive":       {ID: "pit_1", Name: "read", Input: map[string]any{"path": `C:\private\file\`}, Status: "completed"},
		"backslash parent":    {ID: "pit_1", Name: "read", Input: map[string]any{"path": `..\private\file`}, Status: "completed"},
		"parent path":         {ID: "pit_1", Name: "ls", Input: map[string]any{"path": "../private"}, Status: "completed"},
		"unknown input":       {ID: "pit_1", Name: "read", Input: map[string]any{"path": "a", "secret": true}, Status: "completed"},
		"missing pattern":     {ID: "pit_1", Name: "grep", Input: map[string]any{}, Status: "completed"},
		"oversized context":   {ID: "pit_1", Name: "grep", Input: map[string]any{"pattern": "x", "context": 1001}, Status: "completed"},
		"oversized limit":     {ID: "pit_1", Name: "ls", Input: map[string]any{"limit": 10_001}, Status: "completed"},
		"running output":      {ID: "pit_1", Name: "ls", Input: map[string]any{}, Status: "running", Output: "premature"},
		"oversized output":    {ID: "pit_1", Name: "ls", Input: map[string]any{}, Status: "completed", Output: strings.Repeat("x", MaxPiToolOutputBytes+1)},
	} {
		message := PiChatMessage{ID: "pim_tools", Role: "assistant", CreatedAt: testNow, Tools: []PiToolCall{tool}}
		if err := message.Validate(); err == nil {
			t.Errorf("%s: expected validation error", name)
		}
	}
	userWithTool := valid
	userWithTool.Role = "user"
	userWithTool.Text = "run"
	if err := userWithTool.Validate(); err == nil {
		t.Fatal("user tool message accepted")
	}
	duplicate := valid
	duplicate.Tools = append(duplicate.Tools, duplicate.Tools[0])
	if err := duplicate.Validate(); err == nil {
		t.Fatal("duplicate tool id accepted")
	}
	for name, body := range map[string]string{
		"missing input":   `{"id":"pit_1","name":"ls","status":"completed"}`,
		"null input":      `{"id":"pit_1","name":"ls","input":null,"status":"completed"}`,
		"case alias":      `{"id":"pit_1","name":"ls","Input":{},"status":"completed"}`,
		"mutation output": `{"id":"pit_1","name":"write","input":{"path":"src/main.go"},"status":"completed","output":""}`,
		"unknown field":   `{"id":"pit_1","name":"ls","input":{},"status":"completed","nativeId":"private"}`,
	} {
		var tool PiToolCall
		if err := json.Unmarshal([]byte(body), &tool); err == nil {
			t.Errorf("%s: expected strict decode error", name)
		}
	}
}

func TestPiChatCursorAndEventValidate(t *testing.T) {
	cursor := PiChatCursor{Epoch: "abcdefghijklmnop", Sequence: 0}
	if err := cursor.Validate(); err != nil {
		t.Fatalf("valid cursor rejected: %v", err)
	}
	event := PiChatEvent{
		Type: "chat.replaced", SessionID: "native_1", Cwd: "/work/project", Epoch: cursor.Epoch, Sequence: 1, Status: "idle",
		Messages: []PiChatMessage{{ID: "pim_1", Role: "assistant", Text: "hello", CreatedAt: testNow}},
	}
	if err := event.Validate(); err != nil {
		t.Fatalf("valid event rejected: %v", err)
	}
	event.EventID, event.PrevEventID = 2, 1
	if err := event.Validate(); err != nil {
		t.Fatalf("valid event ids rejected: %v", err)
	}
	event.PrevEventID = 2
	if err := event.Validate(); err == nil {
		t.Fatal("non-monotonic event ids accepted")
	}
	event.EventID, event.PrevEventID = 0, 1
	if err := event.Validate(); err == nil {
		t.Fatal("prev event id without event id accepted")
	}
	event.EventID, event.PrevEventID = 0, 0
	event.Type = "chat.delta"
	event.BaseMessageID = "pim_base"
	event.Removals = []string{"pim_removed"}
	if err := event.Validate(); err != nil {
		t.Fatalf("valid chat delta rejected: %v", err)
	}
	event.Removals = []string{"pim_removed", "pim_removed"}
	if err := event.Validate(); err == nil {
		t.Fatal("duplicate removal accepted")
	}
	event.Removals = []string{"bad id"}
	if err := event.Validate(); err == nil {
		t.Fatal("invalid removal id accepted")
	}
	event.Removals = nil
	event.BaseMessageID = "bad id"
	if err := event.Validate(); err == nil {
		t.Fatal("invalid base message id accepted")
	}
	event.BaseMessageID = ""
	event.Type = "chat.resync"
	event.Removals = []string{"pim_removed"}
	if err := event.Validate(); err == nil {
		t.Fatal("resync with removals accepted")
	}
	event.Removals = nil
	event.Type = "chat.replaced"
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
	event.Cwd = "relative"
	if err := event.Validate(); err == nil {
		t.Fatal("relative event cwd accepted")
	}
}

func TestPiContextUsageValidate(t *testing.T) {
	tokens := int64(1234)
	valid := PiContextUsage{Tokens: &tokens, ContextWindow: 200_000}
	if err := valid.Validate(); err != nil {
		t.Fatalf("valid context usage rejected: %v", err)
	}
	if err := (PiContextUsage{ContextWindow: 200_000}).Validate(); err != nil {
		t.Fatalf("unknown tokens rejected: %v", err)
	}
	negative := int64(-1)
	oversized := int64(MaxPiContextTokens + 1)
	for name, usage := range map[string]PiContextUsage{
		"zero window":      {ContextWindow: 0},
		"negative window":  {ContextWindow: -1},
		"oversized window": {ContextWindow: MaxPiContextWindowTokens + 1},
		"negative tokens":  {Tokens: &negative, ContextWindow: 1000},
		"oversized tokens": {Tokens: &oversized, ContextWindow: 1000},
	} {
		if err := usage.Validate(); err == nil {
			t.Fatalf("%s: invalid context usage accepted", name)
		}
	}
	event := PiChatEvent{
		Type: "chat.replaced", SessionID: "native_1", Epoch: "abcdefghijklmnop", Sequence: 1, Status: "idle",
		ContextUsage: &PiContextUsage{ContextWindow: 200_000},
	}
	if err := event.Validate(); err != nil {
		t.Fatalf("event with context usage rejected: %v", err)
	}
	event.ContextUsage = &PiContextUsage{ContextWindow: 0}
	if err := event.Validate(); err == nil {
		t.Fatal("event with invalid context usage accepted")
	}
}

func TestPiChatHistoryResultContextUsageRoundTrip(t *testing.T) {
	tokens := int64(42)
	encoded, err := json.Marshal(PiChatHistoryResult{
		Messages:     []PiChatMessage{{ID: "pim_1", Role: "assistant", Text: "hello", CreatedAt: testNow}},
		Cursor:       PiChatCursor{Epoch: "abcdefghijklmnop", Sequence: 1},
		Status:       "idle",
		ContextUsage: &PiContextUsage{Tokens: &tokens, ContextWindow: 1000},
		AnchorFound:  true,
		Truncated:    false,
		EventID:      7,
	})
	if err != nil {
		t.Fatalf("marshal chat history: %v", err)
	}
	var decoded PiChatHistoryResult
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatalf("unmarshal chat history: %v", err)
	}
	if decoded.ContextUsage == nil || decoded.ContextUsage.Tokens == nil || *decoded.ContextUsage.Tokens != tokens || decoded.ContextUsage.ContextWindow != 1000 {
		t.Fatalf("context usage round trip = %#v", decoded.ContextUsage)
	}
	if !decoded.AnchorFound || decoded.Truncated || decoded.EventID != 7 {
		t.Fatalf("incremental fields round trip = %#v", decoded)
	}
}

func TestPiAgentCommandChatHistoryIncrementalAnchor(t *testing.T) {
	cmd := PiAgentCommand{Operation: PiOpChatHistory, Cwd: "/work/project", NativeID: "native_1", AfterMessageID: "pim_abc"}
	if err := cmd.Validate(); err != nil {
		t.Fatalf("valid history command rejected: %v", err)
	}
	for name, after := range map[string]string{
		"space":    "bad id",
		"newline":  "bad\nid",
		"too long": strings.Repeat("a", MaxPiChatMessageIDBytes+1),
	} {
		cmd.AfterMessageID = after
		if err := cmd.Validate(); err == nil {
			t.Fatalf("%s: invalid afterMessageId accepted", name)
		}
	}
	cmd.AfterMessageID = "pim_abc"
	cmd.Operation = PiOpSessionGet
	if err := cmd.Validate(); err == nil {
		t.Fatal("afterMessageId accepted for another operation")
	}
}

func TestPiSessionStatusIndexIsStrictAndTupleScoped(t *testing.T) {
	event := PiSessionStatusIndexEvent{
		Type: PiSessionStatusIndexEventReplaced, Epoch: "abcdefghijklmnop", Sequence: 1,
		Refs: []PiSessionStatusIndexRef{
			{SessionID: "native_1", Cwd: "/work/a", Status: "busy"},
			{SessionID: "native_1", Cwd: "/work/b", Status: "idle"},
		},
	}
	if err := event.Validate(); err != nil {
		t.Fatalf("valid status index rejected: %v", err)
	}
	encoded, err := json.Marshal(event)
	if err != nil {
		t.Fatalf("marshal status index: %v", err)
	}
	var decoded PiSessionStatusIndexEvent
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatalf("strict status index decode: %v", err)
	}

	duplicate := event
	duplicate.Refs = append(append([]PiSessionStatusIndexRef(nil), event.Refs...), event.Refs[0])
	if err := duplicate.Validate(); err == nil {
		t.Fatal("duplicate tuple accepted")
	}
	for name, body := range map[string]string{
		"missing cwd":   `{"type":"session-status-index.replaced","epoch":"abcdefghijklmnop","sequence":1,"refs":[{"sessionId":"native_1","status":"busy"}]}`,
		"unknown ref":   `{"type":"session-status-index.replaced","epoch":"abcdefghijklmnop","sequence":1,"refs":[{"sessionId":"native_1","cwd":"/work/a","status":"busy","messages":[]}]}`,
		"unknown event": `{"type":"session-status-index.replaced","epoch":"abcdefghijklmnop","sequence":1,"refs":[],"message":"secret"}`,
		"bad status":    `{"type":"session-status-index.replaced","epoch":"abcdefghijklmnop","sequence":1,"refs":[{"sessionId":"native_1","cwd":"/work/a","status":"unknown"}]}`,
	} {
		if err := json.Unmarshal([]byte(body), &decoded); err == nil {
			t.Errorf("%s: expected decode error", name)
		}
	}
}

func TestPiSessionStatusIndexCarriesCatalogMetadata(t *testing.T) {
	event := PiSessionStatusIndexEvent{
		Type: PiSessionStatusIndexEventReplaced, Epoch: "abcdefghijklmnop", Sequence: 1,
		Refs: []PiSessionStatusIndexRef{{
			SessionID: "native_1", Cwd: "/work/a", Status: "idle",
			Title: "Fix the build", CreatedAt: "2026-01-01T00:00:00Z", ModifiedAt: "2026-01-02T00:00:00Z",
		}},
	}
	encoded, err := json.Marshal(event)
	if err != nil {
		t.Fatalf("marshal status index: %v", err)
	}
	var decoded PiSessionStatusIndexEvent
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatalf("decode status index with metadata: %v", err)
	}
	if decoded.Refs[0].Title != "Fix the build" || decoded.Refs[0].CreatedAt == "" || decoded.Refs[0].ModifiedAt == "" {
		t.Fatalf("catalog metadata was dropped: %#v", decoded.Refs[0])
	}
	for name, body := range map[string]string{
		"bad modifiedAt": `{"type":"session-status-index.replaced","epoch":"abcdefghijklmnop","sequence":1,"refs":[{"sessionId":"native_1","cwd":"/work/a","status":"idle","modifiedAt":"yesterday"}]}`,
		"bad createdAt":  `{"type":"session-status-index.replaced","epoch":"abcdefghijklmnop","sequence":1,"refs":[{"sessionId":"native_1","cwd":"/work/a","status":"idle","createdAt":"2026-01-01"}]}`,
	} {
		if err := json.Unmarshal([]byte(body), &decoded); err == nil {
			t.Errorf("%s: expected decode error", name)
		}
	}
}

func TestPiModelCatalogValidation(t *testing.T) {
	contextWindow, maxOutput, reasoning := 200000, 8192, true
	valid := PiModelListResult{
		Models:  []PiModel{{ProviderID: "anthropic", ProviderName: "Anthropic", ModelID: "claude-test", Name: "Claude Test", ContextWindow: &contextWindow, MaxOutputTokens: &maxOutput, Reasoning: &reasoning}},
		Current: &PiModelRef{ProviderID: "anthropic", ModelID: "claude-test", ThinkingLevel: PiThinkingHigh},
	}
	if err := valid.Validate(); err != nil {
		t.Fatalf("valid catalog rejected: %v", err)
	}

	cases := []struct {
		name string
		mut  func(*PiModelListResult)
	}{
		{"provider whitespace", func(r *PiModelListResult) { r.Models[0].ProviderID = "bad provider" }},
		{"provider slash", func(r *PiModelListResult) { r.Models[0].ProviderID = "bad/provider" }},
		{"provider too long", func(r *PiModelListResult) { r.Models[0].ProviderID = strings.Repeat("p", MaxPiProviderIDBytes+1) }},
		{"model surrounding whitespace", func(r *PiModelListResult) { r.Models[0].ModelID = " model" }},
		{"model control", func(r *PiModelListResult) { r.Models[0].ModelID = "model\n" }},
		{"model too long", func(r *PiModelListResult) { r.Models[0].ModelID = strings.Repeat("m", MaxPiModelIDBytes+1) }},
		{"display name too long", func(r *PiModelListResult) { r.Models[0].Name = strings.Repeat("n", MaxPiModelNameBytes+1) }},
		{"context zero", func(r *PiModelListResult) { zero := 0; r.Models[0].ContextWindow = &zero }},
		{"output over max", func(r *PiModelListResult) { over := MaxPiModelTokenLimit + 1; r.Models[0].MaxOutputTokens = &over }},
		{"duplicate pair", func(r *PiModelListResult) { r.Models = append(r.Models, r.Models[0]) }},
		{"current absent", func(r *PiModelListResult) { r.Current = &PiModelRef{ProviderID: "anthropic", ModelID: "other"} }},
		{"too many", func(r *PiModelListResult) { r.Models = make([]PiModel, MaxPiModels+1) }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := valid
			got.Models = append([]PiModel(nil), valid.Models...)
			tc.mut(&got)
			if err := got.Validate(); err == nil {
				t.Fatal("expected validation error")
			}
		})
	}
}

func TestPiModelJSONStrictFields(t *testing.T) {
	valid := `{"providerId":"local","modelId":"model-1","contextWindow":1000,"reasoning":false}`
	var model PiModel
	if err := json.Unmarshal([]byte(valid), &model); err != nil {
		t.Fatalf("valid model decode: %v", err)
	}
	for name, body := range map[string]string{
		"unknown":         `{"providerId":"local","modelId":"model-1","api":"secret"}`,
		"case alias":      `{"ProviderId":"local","modelId":"model-1"}`,
		"duplicate":       `{"providerId":"local","providerId":"other","modelId":"model-1"}`,
		"nested trailing": `{"providerId":"local","modelId":"model-1"}{}`,
	} {
		if err := json.Unmarshal([]byte(body), &model); err == nil {
			t.Errorf("%s: expected decode error", name)
		}
	}
	var ref PiModelRef
	if err := json.Unmarshal([]byte(`{"providerId":"local","modelId":"model-1","nativeId":"hidden"}`), &ref); err == nil {
		t.Fatal("model ref accepted unknown nativeId")
	}
}

func TestPiSessionNameRegenerateCommandIsSessionScoped(t *testing.T) {
	valid := PiAgentCommand{Operation: PiOpSessionNameRegenerate, Cwd: "/work/project", NativeID: "native_1"}
	if err := valid.Validate(); err != nil {
		t.Fatalf("valid session.name.regenerate rejected: %v", err)
	}
	for name, command := range map[string]PiAgentCommand{
		"missing native":   {Operation: PiOpSessionNameRegenerate, Cwd: "/work/project"},
		"unexpected title": {Operation: PiOpSessionNameRegenerate, Cwd: "/work/project", NativeID: "native_1", Title: "client title"},
	} {
		if err := command.Validate(); err == nil {
			t.Errorf("%s: expected validation error", name)
		}
	}
}

func TestPiModelCommandsAreSessionScoped(t *testing.T) {
	list := PiAgentCommand{Operation: PiOpModelList, Cwd: "/work/project", NativeID: "native_1"}
	set := PiAgentCommand{Operation: PiOpModelSet, Cwd: "/work/project", NativeID: "native_1", ProviderID: "local", ModelID: "model-1", ThinkingLevel: PiThinkingHigh}
	if err := list.Validate(); err != nil {
		t.Fatalf("valid model.list rejected: %v", err)
	}
	if err := set.Validate(); err != nil {
		t.Fatalf("valid model.set rejected: %v", err)
	}
	encodedList, err := json.Marshal(list)
	if err != nil {
		t.Fatalf("marshal model.list: %v", err)
	}
	if strings.Contains(string(encodedList), "providerId") || strings.Contains(string(encodedList), "modelId") {
		t.Fatalf("model.list emitted model.set-only fields: %s", encodedList)
	}
	for name, command := range map[string]PiAgentCommand{
		"list without native":  {Operation: PiOpModelList, Cwd: "/work/project"},
		"set without provider": {Operation: PiOpModelSet, Cwd: "/work/project", NativeID: "native_1", ModelID: "model-1"},
		"invalid thinking":     {Operation: PiOpModelSet, Cwd: "/work/project", NativeID: "native_1", ProviderID: "local", ModelID: "model-1", ThinkingLevel: "ultra"},
		"catalog model fields": {Operation: PiOpSessionList, Cwd: "/work/project", ProviderID: "local", ModelID: "model-1", ThinkingLevel: PiThinkingHigh},
	} {
		if err := command.Validate(); err == nil {
			t.Errorf("%s: expected validation error", name)
		}
	}
}

func validPiApproval() PiApproval {
	return PiApproval{
		ID:        "pia_request_1",
		SessionID: "native_1",
		Tool:      PiApprovalToolRead,
		Path:      "/outside/project/file.go",
		CreatedAt: testNow,
		ExpiresAt: "2026-01-02T00:05:00Z",
	}
}

func TestPiApprovalValidate(t *testing.T) {
	for _, approval := range []PiApproval{
		validPiApproval(),
		{ID: "pia_no_expiry", SessionID: "native_1", Tool: PiApprovalToolRead, Path: "/outside/file.go", CreatedAt: testNow},
		{ID: "pia_write", SessionID: "native_canonical", Tool: PiApprovalToolWrite, Path: `C:\outside\file.go`, CreatedAt: testNow, ExpiresAt: "2026-01-02T00:05:00Z"},
		{ID: "pia_edit", SessionID: "native.1", Tool: PiApprovalToolEdit, Path: `\\server\share\file.go`, CreatedAt: testNow, ExpiresAt: "2026-01-02T00:05:00Z"},
		{ID: "pia_bash", SessionID: "native_1", Tool: PiApprovalToolBash, Command: "printf 'one\\ntwo'\nprintf done", CreatedAt: testNow, ExpiresAt: "2026-01-02T00:05:00Z"},
		{ID: PiApprovalIDPrefix + strings.Repeat("a", MaxPiApprovalIDBytes-len(PiApprovalIDPrefix)), SessionID: "native_1", Tool: PiApprovalToolRead, Path: "/" + strings.Repeat("p", MaxPiApprovalPathBytes-1), CreatedAt: testNow, ExpiresAt: "2026-01-02T00:05:00Z"},
		{ID: "pia_max_command", SessionID: "native_1", Tool: PiApprovalToolBash, Command: strings.Repeat("x", MaxPiApprovalCommandBytes), ReviewerFeedback: strings.Repeat("f", MaxPiApprovalFeedbackBytes), CreatedAt: testNow, ExpiresAt: "2026-01-02T00:05:00Z"},
	} {
		if err := approval.Validate(); err != nil {
			t.Errorf("valid approval rejected: %+v: %v", approval, err)
		}
	}

	cases := []struct {
		name string
		mut  func(*PiApproval)
	}{
		{"empty id", func(a *PiApproval) { a.ID = "" }},
		{"prefix only", func(a *PiApproval) { a.ID = PiApprovalIDPrefix }},
		{"wrong prefix", func(a *PiApproval) { a.ID = "pit_request" }},
		{"id punctuation", func(a *PiApproval) { a.ID = "pia_bad.id" }},
		{"id too long", func(a *PiApproval) {
			a.ID = PiApprovalIDPrefix + strings.Repeat("a", MaxPiApprovalIDBytes-len(PiApprovalIDPrefix)+1)
		}},
		{"empty session", func(a *PiApproval) { a.SessionID = "" }},
		{"invalid session", func(a *PiApproval) { a.SessionID = "native 1" }},
		{"session too long", func(a *PiApproval) { a.SessionID = strings.Repeat("n", MaxPiNativeIDBytes+1) }},
		{"unknown tool", func(a *PiApproval) { a.Tool = "grep" }},
		{"relative path", func(a *PiApproval) { a.Path = "outside/file" }},
		{"unclean path", func(a *PiApproval) { a.Path = "/outside/../file" }},
		{"trailing path", func(a *PiApproval) { a.Path = "/outside/file/" }},
		{"nul path", func(a *PiApproval) { a.Path = "/outside/fi\x00le" }},
		{"path too long", func(a *PiApproval) { a.Path = "/" + strings.Repeat("p", MaxPiApprovalPathBytes) }},
		{"file command", func(a *PiApproval) { a.Command = "pwd" }},
		{"bash without command", func(a *PiApproval) { a.Tool, a.Path = PiApprovalToolBash, "" }},
		{"bash with path", func(a *PiApproval) { a.Tool, a.Command = PiApprovalToolBash, "pwd" }},
		{"bash nul", func(a *PiApproval) { a.Tool, a.Path, a.Command = PiApprovalToolBash, "", "a\x00b" }},
		{"bash too long", func(a *PiApproval) {
			a.Tool, a.Path, a.Command = PiApprovalToolBash, "", strings.Repeat("x", MaxPiApprovalCommandBytes+1)
		}},
		{"reviewer feedback nul", func(a *PiApproval) { a.ReviewerFeedback = "review\x00me" }},
		{"reviewer feedback too long", func(a *PiApproval) { a.ReviewerFeedback = strings.Repeat("f", MaxPiApprovalFeedbackBytes+1) }},
		{"bad createdAt", func(a *PiApproval) { a.CreatedAt = "now" }},
		{"bad expiresAt", func(a *PiApproval) { a.ExpiresAt = "later" }},
		{"equal timestamps", func(a *PiApproval) { a.ExpiresAt = a.CreatedAt }},
		{"expires before created", func(a *PiApproval) { a.ExpiresAt = "2026-01-01T23:59:59Z" }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			approval := validPiApproval()
			tc.mut(&approval)
			if err := approval.Validate(); err == nil {
				t.Fatal("expected validation error")
			}
		})
	}
}

func TestPiApprovalJSONIsExactAndPreservesCommands(t *testing.T) {
	command := "  printf 'one\\ntwo'\nprintf done  \n"
	feedback := "The command may affect files outside the workspace; please verify the target."
	body, err := json.Marshal(PiApproval{
		ID: "pia_bash", SessionID: "native_1", Tool: PiApprovalToolBash, Command: command, ReviewerFeedback: feedback,
		CreatedAt: testNow, ExpiresAt: "2026-01-02T00:05:00Z",
	})
	if err != nil {
		t.Fatalf("marshal valid approval: %v", err)
	}
	var approval PiApproval
	if err := json.Unmarshal(body, &approval); err != nil {
		t.Fatalf("unmarshal valid approval: %v", err)
	}
	if approval.Command != command {
		t.Fatalf("command changed: got %q, want %q", approval.Command, command)
	}
	if approval.ReviewerFeedback != feedback {
		t.Fatalf("reviewer feedback changed: got %q, want %q", approval.ReviewerFeedback, feedback)
	}

	base := `"sessionId":"native_1","tool":"read","path":"/outside/file","createdAt":"` + testNow + `","expiresAt":"2026-01-02T00:05:00Z"`
	for name, invalid := range map[string]string{
		"missing id":           `{` + base + `}`,
		"null id":              `{"id":null,` + base + `}`,
		"unknown field":        `{"id":"pia_1",` + base + `,"cwd":"/private"}`,
		"case alias":           `{"ID":"pia_1",` + base + `}`,
		"duplicate id":         `{"id":"pia_1","id":"pia_2",` + base + `}`,
		"file missing path":    `{"id":"pia_1","sessionId":"native_1","tool":"read","createdAt":"` + testNow + `","expiresAt":"2026-01-02T00:05:00Z"}`,
		"file command present": `{"id":"pia_1",` + base + `,"command":""}`,
		"bash path present":    `{"id":"pia_1","sessionId":"native_1","tool":"bash","path":null,"command":"pwd","createdAt":"` + testNow + `","expiresAt":"2026-01-02T00:05:00Z"}`,
		"bash missing command": `{"id":"pia_1","sessionId":"native_1","tool":"bash","createdAt":"` + testNow + `","expiresAt":"2026-01-02T00:05:00Z"}`,
		"trailing data":        `{"id":"pia_1",` + base + `}{}`,
	} {
		t.Run(name, func(t *testing.T) {
			if err := json.Unmarshal([]byte(invalid), &approval); err == nil {
				t.Fatal("expected strict decode error")
			}
		})
	}
}

func TestPiApprovalListAndResultsValidate(t *testing.T) {
	cursor := PiApprovalCursor{Epoch: "abcdefghijklmnop", Sequence: 4}
	first := validPiApproval()
	second := first
	second.ID, second.Tool, second.Path, second.Command = "pia_bash_2", PiApprovalToolBash, "", "printf ok"
	valid := PiApprovalListResult{Approvals: []PiApproval{first, second}, Cursor: cursor}
	if err := valid.Validate("native_1"); err != nil {
		t.Fatalf("valid list rejected: %v", err)
	}
	if err := (PiApprovalListResult{Approvals: []PiApproval{}, Cursor: cursor}).Validate("native_canonical"); err != nil {
		t.Fatalf("valid empty list rejected: %v", err)
	}

	for name, result := range map[string]PiApprovalListResult{
		"nil approvals":      {Cursor: cursor},
		"bad cursor":         {Approvals: []PiApproval{}, Cursor: PiApprovalCursor{Epoch: "short"}},
		"duplicate id":       {Approvals: []PiApproval{first, first}, Cursor: cursor},
		"mixed sessions":     {Approvals: []PiApproval{first, func() PiApproval { a := second; a.SessionID = "native_2"; return a }()}, Cursor: cursor},
		"too many approvals": {Approvals: make([]PiApproval, MaxPiApprovals+1), Cursor: cursor},
	} {
		t.Run(name, func(t *testing.T) {
			if err := result.Validate(); err == nil {
				t.Fatal("expected validation error")
			}
		})
	}
	if err := valid.Validate("native_2"); err == nil {
		t.Fatal("expected boundary session mismatch")
	}
	if err := valid.Validate("native_1", "native_2"); err == nil {
		t.Fatal("expected multiple boundary sessions to fail")
	}
	large := PiApprovalListResult{Approvals: make([]PiApproval, MaxPiApprovalSnapshotBytes/MaxPiApprovalCommandBytes+2), Cursor: cursor}
	for i := range large.Approvals {
		large.Approvals[i] = PiApproval{
			ID: fmt.Sprintf("pia_list_%d", i), SessionID: "native_1", Tool: PiApprovalToolBash,
			Command: strings.Repeat("x", MaxPiApprovalCommandBytes), CreatedAt: testNow, ExpiresAt: "2026-01-02T00:05:00Z",
		}
	}
	if err := large.Validate(); err == nil {
		t.Fatal("oversized list accepted")
	}

	if err := (PiApprovalRespondResult{Ok: true, ApprovalID: first.ID}).Validate(); err != nil {
		t.Fatalf("valid response rejected: %v", err)
	}
	if err := (PiApprovalRespondResult{ApprovalID: first.ID}).Validate(); err == nil {
		t.Fatal("false response accepted")
	}
	if err := (PiApprovalClearResult{Cleared: true}).Validate(); err != nil {
		t.Fatalf("valid clear rejected: %v", err)
	}
	if err := (PiApprovalClearResult{}).Validate(); err == nil {
		t.Fatal("false clear accepted")
	}

	for name, body := range map[string]string{
		"list unknown":        `{"approvals":[],"cursor":{"epoch":"abcdefghijklmnop","sequence":0},"sessionId":"hidden"}`,
		"list duplicate":      `{"approvals":[],"approvals":[],"cursor":{"epoch":"abcdefghijklmnop","sequence":0}}`,
		"list null":           `{"approvals":null,"cursor":{"epoch":"abcdefghijklmnop","sequence":0}}`,
		"response missing ok": `{"approvalId":"pia_1"}`,
		"response false":      `{"ok":false,"approvalId":"pia_1"}`,
		"response unknown":    `{"ok":true,"approvalId":"pia_1","decision":"once"}`,
		"clear missing":       `{}`,
		"clear false":         `{"cleared":false}`,
		"clear duplicate":     `{"cleared":true,"cleared":true}`,
	} {
		t.Run(name, func(t *testing.T) {
			var target any
			switch {
			case strings.HasPrefix(name, "list"):
				target = &PiApprovalListResult{}
			case strings.HasPrefix(name, "response"):
				target = &PiApprovalRespondResult{}
			default:
				target = &PiApprovalClearResult{}
			}
			if err := json.Unmarshal([]byte(body), target); err == nil {
				t.Fatal("expected strict decode error")
			}
		})
	}
}

func TestPiApprovalEventValidateAndStrictJSON(t *testing.T) {
	approval := validPiApproval()
	event := PiApprovalEvent{
		Type: PiApprovalEventReplaced, SessionID: approval.SessionID, Cwd: "/workspace/project",
		Epoch: "abcdefghijklmnop", Sequence: 1, Approvals: []PiApproval{approval},
	}
	if err := event.Validate(); err != nil {
		t.Fatalf("valid replacement rejected: %v", err)
	}
	resync := PiApprovalEvent{
		Type: PiApprovalEventResync, SessionID: "native_canonical",
		Epoch: "abcdefghijklmnop", Sequence: 2, Approvals: []PiApproval{},
	}
	if err := resync.Validate(); err != nil {
		t.Fatalf("valid resync rejected: %v", err)
	}

	for name, mutate := range map[string]func(*PiApprovalEvent){
		"unknown type":         func(e *PiApprovalEvent) { e.Type = "approval.updated" },
		"empty session":        func(e *PiApprovalEvent) { e.SessionID = "" },
		"relative cwd":         func(e *PiApprovalEvent) { e.Cwd = "workspace/project" },
		"zero sequence":        func(e *PiApprovalEvent) { e.Sequence = 0 },
		"bad epoch":            func(e *PiApprovalEvent) { e.Epoch = "bad epoch" },
		"nil approvals":        func(e *PiApprovalEvent) { e.Approvals = nil },
		"session mismatch":     func(e *PiApprovalEvent) { e.Approvals[0].SessionID = "native_2" },
		"duplicate approval":   func(e *PiApprovalEvent) { e.Approvals = append(e.Approvals, e.Approvals[0]) },
		"resync with approval": func(e *PiApprovalEvent) { e.Type = PiApprovalEventResync },
	} {
		t.Run(name, func(t *testing.T) {
			candidate := event
			candidate.Approvals = append([]PiApproval(nil), event.Approvals...)
			mutate(&candidate)
			if err := candidate.Validate(); err == nil {
				t.Fatal("expected validation error")
			}
		})
	}

	large := event
	large.Approvals = make([]PiApproval, MaxPiApprovalSnapshotBytes/MaxPiApprovalCommandBytes+2)
	for i := range large.Approvals {
		large.Approvals[i] = PiApproval{
			ID: fmt.Sprintf("pia_large_%d", i), SessionID: "native_1", Tool: PiApprovalToolBash,
			Command: strings.Repeat("x", MaxPiApprovalCommandBytes), CreatedAt: testNow, ExpiresAt: "2026-01-02T00:05:00Z",
		}
	}
	if err := large.Validate(); err == nil {
		t.Fatal("oversized event accepted")
	}

	validJSON, err := json.Marshal(event)
	if err != nil {
		t.Fatalf("marshal event: %v", err)
	}
	var decoded PiApprovalEvent
	if err := json.Unmarshal(validJSON, &decoded); err != nil {
		t.Fatalf("valid event decode: %v", err)
	}
	approvalJSON := `{"id":"pia_1","sessionId":"native_1","tool":"read","path":"/outside/file","createdAt":"` + testNow + `","expiresAt":"2026-01-02T00:05:00Z"}`
	for name, body := range map[string]string{
		"unknown field":    `{"type":"approval.replaced","sessionId":"native_1","epoch":"abcdefghijklmnop","sequence":1,"approvals":[],"status":"idle"}`,
		"case alias":       `{"Type":"approval.replaced","sessionId":"native_1","epoch":"abcdefghijklmnop","sequence":1,"approvals":[]}`,
		"duplicate field":  `{"type":"approval.replaced","type":"approval.resync","sessionId":"native_1","epoch":"abcdefghijklmnop","sequence":1,"approvals":[]}`,
		"missing field":    `{"type":"approval.replaced","sessionId":"native_1","epoch":"abcdefghijklmnop","sequence":1}`,
		"null approvals":   `{"type":"approval.replaced","sessionId":"native_1","epoch":"abcdefghijklmnop","sequence":1,"approvals":null}`,
		"nested unknown":   `{"type":"approval.replaced","sessionId":"native_1","epoch":"abcdefghijklmnop","sequence":1,"approvals":[{"id":"pia_1","sessionId":"native_1","tool":"read","path":"/outside/file","createdAt":"` + testNow + `","expiresAt":"2026-01-02T00:05:00Z","cwd":"/secret"}]}`,
		"nested duplicate": `{"type":"approval.replaced","sessionId":"native_1","epoch":"abcdefghijklmnop","sequence":1,"approvals":[` + strings.Replace(approvalJSON, `"id":"pia_1"`, `"id":"pia_1","id":"pia_2"`, 1) + `]}`,
	} {
		t.Run(name, func(t *testing.T) {
			if err := json.Unmarshal([]byte(body), &decoded); err == nil {
				t.Fatal("expected strict decode error")
			}
		})
	}
}

func TestPiApprovalIndexEventIsStrictAndMetadataOnly(t *testing.T) {
	event := PiApprovalIndexEvent{
		Type: PiApprovalIndexEventReplaced, Epoch: "abcdefghijklmnop", Sequence: 1,
		Refs: []PiApprovalIndexRef{{SessionID: "native_1", Cwd: "/work/project", PendingCount: 2}},
	}
	if err := event.Validate(); err != nil {
		t.Fatalf("valid index rejected: %v", err)
	}
	body, err := json.Marshal(event)
	if err != nil {
		t.Fatalf("marshal index: %v", err)
	}
	for _, sensitiveKey := range []string{`"id"`, `"approvalId"`, `"path"`, `"command"`} {
		if strings.Contains(string(body), sensitiveKey) {
			t.Fatal("approval index contains a sensitive field")
		}
	}
	var decoded PiApprovalIndexEvent
	if err := json.Unmarshal(body, &decoded); err != nil {
		t.Fatalf("decode valid index: %v", err)
	}

	for name, invalid := range map[string]string{
		"unknown event field":   `{"type":"approval-index.replaced","epoch":"abcdefghijklmnop","sequence":1,"refs":[],"approvalId":"pia_hidden"}`,
		"duplicate event field": `{"type":"approval-index.replaced","epoch":"abcdefghijklmnop","sequence":1,"sequence":2,"refs":[]}`,
		"missing refs":          `{"type":"approval-index.replaced","epoch":"abcdefghijklmnop","sequence":1}`,
		"null refs":             `{"type":"approval-index.replaced","epoch":"abcdefghijklmnop","sequence":1,"refs":null}`,
		"unknown ref field":     `{"type":"approval-index.replaced","epoch":"abcdefghijklmnop","sequence":1,"refs":[{"sessionId":"native_1","cwd":"/work/project","pendingCount":1,"path":"/hidden"}]}`,
		"duplicate ref field":   `{"type":"approval-index.replaced","epoch":"abcdefghijklmnop","sequence":1,"refs":[{"sessionId":"native_1","cwd":"/work/project","cwd":"/work/other","pendingCount":1}]}`,
		"missing ref field":     `{"type":"approval-index.replaced","epoch":"abcdefghijklmnop","sequence":1,"refs":[{"sessionId":"native_1","cwd":"/work/project"}]}`,
		"invalid cwd":           `{"type":"approval-index.replaced","epoch":"abcdefghijklmnop","sequence":1,"refs":[{"sessionId":"native_1","cwd":"work/project","pendingCount":1}]}`,
		"zero count":            `{"type":"approval-index.replaced","epoch":"abcdefghijklmnop","sequence":1,"refs":[{"sessionId":"native_1","cwd":"/work/project","pendingCount":0}]}`,
		"duplicate scope":       `{"type":"approval-index.replaced","epoch":"abcdefghijklmnop","sequence":1,"refs":[{"sessionId":"native_1","cwd":"/work/project","pendingCount":1},{"sessionId":"native_1","cwd":"/work/project","pendingCount":1}]}`,
	} {
		t.Run(name, func(t *testing.T) {
			if err := json.Unmarshal([]byte(invalid), &decoded); err == nil {
				t.Fatal("expected strict decode error")
			}
		})
	}

	largeRef := `{"sessionId":"native_1","cwd":"/work/` + strings.Repeat("x", 300) + `","pendingCount":1}`
	oversized := []byte(`{"type":"approval-index.replaced","epoch":"abcdefghijklmnop","sequence":1,"refs":[` + strings.TrimSuffix(strings.Repeat(largeRef+",", MaxPiApprovalIndexEntries), ",") + `]}`)
	if err := json.Unmarshal(oversized, &decoded); err == nil {
		t.Fatal("oversized index accepted")
	}
}

func TestPiApprovalHistoryValidatesLLMReviewerOutcome(t *testing.T) {
	base := PiApprovalHistoryItem{
		ID: "pitr_review", SessionID: "native_1", Tool: PiApprovalToolBash, Command: "go test ./...",
		Decision: PiApprovalDecisionOnce, DecisionSource: PiApprovalSourceLLM, Status: PiApprovalStatusSucceeded,
		RequestedAt: "2026-01-01T00:00:00Z", DecidedAt: "2026-01-01T00:00:01Z", StartedAt: "2026-01-01T00:00:01Z", FinishedAt: "2026-01-01T00:00:02Z",
		ProviderID: "anthropic", ModelID: "review-model", Policy: "balanced-v1", Reason: "Relevant command.", ReviewerOutcome: PiApprovalReviewAllow, ReviewerDurationMs: 1234,
	}
	if err := base.Validate(); err != nil {
		t.Fatalf("valid LLM review rejected: %v", err)
	}
	for name, mutate := range map[string]func(*PiApprovalHistoryItem){
		"missing outcome":                func(item *PiApprovalHistoryItem) { item.ReviewerOutcome = "" },
		"reject mismatch":                func(item *PiApprovalHistoryItem) { item.ReviewerOutcome = PiApprovalReviewReject },
		"escalate as final LLM decision": func(item *PiApprovalHistoryItem) { item.ReviewerOutcome = PiApprovalReviewEscalate },
		"unknown outcome":                func(item *PiApprovalHistoryItem) { item.ReviewerOutcome = "maybe" },
		"negative reviewer duration":     func(item *PiApprovalHistoryItem) { item.ReviewerDurationMs = -1 },
		"duration without review": func(item *PiApprovalHistoryItem) {
			item.DecisionSource, item.ReviewerOutcome, item.ReviewerDurationMs = PiApprovalSourceUser, "", 1234
		},
	} {
		t.Run(name, func(t *testing.T) {
			item := base
			mutate(&item)
			if err := item.Validate(); err == nil {
				t.Fatal("invalid LLM review accepted")
			}
		})
	}
}

func TestPiApprovalCommandsAreStrictlyScoped(t *testing.T) {
	for _, operation := range []string{PiOpApprovalList, PiOpApprovalClear} {
		command := PiAgentCommand{Operation: operation, Cwd: "/work/project", NativeID: "native_1"}
		if err := command.Validate(); err != nil {
			t.Fatalf("valid %s rejected: %v", operation, err)
		}
		command.ApprovalID = "pia_1"
		if err := command.Validate(); err == nil {
			t.Errorf("%s accepted approvalId", operation)
		}
	}
	historyCommand := PiAgentCommand{Operation: PiOpApprovalHistory, Cwd: "/work/project", NativeID: "native_1", Offset: 10, Limit: 10}
	if err := historyCommand.Validate(); err != nil {
		t.Fatalf("valid approval.history rejected: %v", err)
	}
	for _, invalid := range []PiAgentCommand{
		{Operation: PiOpApprovalHistory, Cwd: "/work/project", NativeID: "native_1"},
		{Operation: PiOpApprovalHistory, Cwd: "/work/project", NativeID: "native_1", Limit: MaxPiApprovalHistoryItems + 1},
		{Operation: PiOpApprovalHistory, Cwd: "/work/project", NativeID: "native_1", Offset: -1, Limit: 10},
	} {
		if err := invalid.Validate(); err == nil {
			t.Errorf("invalid approval.history accepted: %+v", invalid)
		}
	}

	for _, decision := range []string{PiApprovalDecisionOnce, PiApprovalDecisionSession, PiApprovalDecisionReject} {
		command := PiAgentCommand{
			Operation: PiOpApprovalRespond, Cwd: "/work/project", NativeID: "native_1",
			ApprovalID: "pia_request_1", Decision: decision, Note: "Please keep the change limited.",
		}
		if err := command.Validate(); err != nil {
			t.Errorf("valid decision %q rejected: %v", decision, err)
		}
	}
	boundaryNote := PiAgentCommand{
		Operation: PiOpApprovalRespond, Cwd: "/work/project", NativeID: "native_1",
		ApprovalID: "pia_request_1", Decision: PiApprovalDecisionOnce, Note: strings.Repeat("n", MaxPiApprovalNoteBytes),
	}
	if err := boundaryNote.Validate(); err != nil {
		t.Fatalf("boundary note rejected: %v", err)
	}

	for name, command := range map[string]PiAgentCommand{
		"fork missing message":     {Operation: PiOpSessionFork, Cwd: "/work/project", NativeID: "native_1"},
		"fork bad message":         {Operation: PiOpSessionFork, Cwd: "/work/project", NativeID: "native_1", MessageID: "bad message"},
		"fork prompt":              {Operation: PiOpSessionFork, Cwd: "/work/project", NativeID: "native_1", MessageID: "pim_1", Prompt: "hidden"},
		"clone message":            {Operation: PiOpSessionClone, Cwd: "/work/project", NativeID: "native_1", MessageID: "pim_1"},
		"clone missing native":     {Operation: PiOpSessionClone, Cwd: "/work/project"},
		"list missing cwd":         {Operation: PiOpApprovalList, NativeID: "native_1"},
		"clear missing native":     {Operation: PiOpApprovalClear, Cwd: "/work/project"},
		"respond missing id":       {Operation: PiOpApprovalRespond, Cwd: "/work/project", NativeID: "native_1", Decision: PiApprovalDecisionOnce},
		"respond missing decision": {Operation: PiOpApprovalRespond, Cwd: "/work/project", NativeID: "native_1", ApprovalID: "pia_1"},
		"respond bad id":           {Operation: PiOpApprovalRespond, Cwd: "/work/project", NativeID: "native_1", ApprovalID: "bad_1", Decision: PiApprovalDecisionOnce},
		"respond bad decision":     {Operation: PiOpApprovalRespond, Cwd: "/work/project", NativeID: "native_1", ApprovalID: "pia_1", Decision: "always"},
		"respond relative cwd":     {Operation: PiOpApprovalRespond, Cwd: "work/project", NativeID: "native_1", ApprovalID: "pia_1", Decision: PiApprovalDecisionOnce},
		"respond prompt":           {Operation: PiOpApprovalRespond, Cwd: "/work/project", NativeID: "native_1", ApprovalID: "pia_1", Decision: PiApprovalDecisionOnce, Prompt: "hidden"},
		"respond model":            {Operation: PiOpApprovalRespond, Cwd: "/work/project", NativeID: "native_1", ApprovalID: "pia_1", Decision: PiApprovalDecisionOnce, ProviderID: "local"},
		"respond note too long":    {Operation: PiOpApprovalRespond, Cwd: "/work/project", NativeID: "native_1", ApprovalID: "pia_1", Decision: PiApprovalDecisionOnce, Note: strings.Repeat("n", MaxPiApprovalNoteBytes+1)},
		"respond note nul":         {Operation: PiOpApprovalRespond, Cwd: "/work/project", NativeID: "native_1", ApprovalID: "pia_1", Decision: PiApprovalDecisionOnce, Note: "bad\x00note"},
		"list note":                {Operation: PiOpApprovalList, Cwd: "/work/project", NativeID: "native_1", Note: "hidden"},
	} {
		t.Run(name, func(t *testing.T) {
			if err := command.Validate(); err == nil {
				t.Fatal("expected validation error")
			}
		})
	}

	existing := []PiAgentCommand{
		{Operation: PiOpProjectList},
		{Operation: PiOpSessionList, Cwd: "/work/project"},
		{Operation: PiOpSessionCreate, Cwd: "/work/project"},
		{Operation: PiOpSessionGet, Cwd: "/work/project", NativeID: "native_1"},
		{Operation: PiOpSessionClose, Cwd: "/work/project", NativeID: "native_1"},
		{Operation: PiOpSessionDelete, Cwd: "/work/project", NativeID: "native_1"},
		{Operation: PiOpSessionFork, Cwd: "/work/project", NativeID: "native_1", MessageID: "pim_1"},
		{Operation: PiOpSessionClone, Cwd: "/work/project", NativeID: "native_1"},
		{Operation: PiOpChatHistory, Cwd: "/work/project", NativeID: "native_1"},
		{Operation: PiOpChatPrompt, Cwd: "/work/project", NativeID: "native_1", Prompt: "hello"},
		{Operation: PiOpChatCancel, Cwd: "/work/project", NativeID: "native_1"},
		{Operation: PiOpModelList, Cwd: "/work/project", NativeID: "native_1"},
		{Operation: PiOpModelSet, Cwd: "/work/project", NativeID: "native_1", ProviderID: "local", ModelID: "model-1"},
	}
	for _, command := range existing {
		if err := command.Validate(); err != nil {
			t.Fatalf("existing valid %s changed: %v", command.Operation, err)
		}
		command.ApprovalID, command.Decision, command.Note = "pia_1", PiApprovalDecisionOnce, "hidden"
		if err := command.Validate(); err == nil {
			t.Errorf("%s accepted approval-only fields", command.Operation)
		}
	}
}

func TestPiSessionHistoricalActivityRoundTrip(t *testing.T) {
	const body = `{"nativeId":"historical","cwd":"/work/proj","title":"History","messageCount":2,"createdAt":"2026-09-07T03:00:22.899Z","modifiedAt":"2026-09-07T02:36:50.194Z","persisted":true,"active":false}`
	var session PiSession
	if err := json.Unmarshal([]byte(body), &session); err != nil {
		t.Fatalf("decode historical activity: %v", err)
	}
	encoded, err := json.Marshal(session)
	if err != nil {
		t.Fatal(err)
	}
	var roundTrip PiSession
	if err := json.Unmarshal(encoded, &roundTrip); err != nil {
		t.Fatal(err)
	}
	if roundTrip.CreatedAt != "2026-09-07T03:00:22.899Z" || roundTrip.ModifiedAt != "2026-09-07T02:36:50.194Z" {
		t.Fatalf("historical timestamps changed: created=%s modified=%s", roundTrip.CreatedAt, roundTrip.ModifiedAt)
	}
}

func TestValidPiSessionID(t *testing.T) {
	valid := []string{"a", "0192f0a1-0000-7000-8000-000000000001", "a.b_c-d", strings.Repeat("a", MaxPiNativeIDBytes)}
	for _, id := range valid {
		if !ValidPiSessionID(id) {
			t.Errorf("ValidPiSessionID(%q) = false, want true", id)
		}
	}
	invalid := []string{"", ".a", "a.", "-a", "a-", "_a", "a_", "a b", "a/b", "a\\b", "a\x00b", strings.Repeat("a", MaxPiNativeIDBytes+1)}
	for _, id := range invalid {
		if ValidPiSessionID(id) {
			t.Errorf("ValidPiSessionID(%q) = true, want false", id)
		}
	}
}

func TestPiSessionForkResultValidation(t *testing.T) {
	session := PiSession{
		NativeID: "forked_1", Cwd: "/work/project", Title: "Fork", MessageCount: 2,
		CreatedAt: "2026-01-01T00:00:00Z", ModifiedAt: "2026-01-01T00:00:00Z",
		Persisted: true, Active: true,
	}
	valid := PiSessionForkResult{Session: session, Text: "retry this"}
	if err := valid.Validate(); err != nil {
		t.Fatalf("valid fork result rejected: %v", err)
	}
	for name, mutate := range map[string]func(*PiSessionForkResult){
		"invalid session": func(result *PiSessionForkResult) { result.Session.NativeID = "" },
		"nul text":        func(result *PiSessionForkResult) { result.Text = "bad\x00text" },
		"oversized text":  func(result *PiSessionForkResult) { result.Text = strings.Repeat("x", MaxPiPromptBytes+1) },
	} {
		t.Run(name, func(t *testing.T) {
			result := valid
			mutate(&result)
			if err := result.Validate(); err == nil {
				t.Fatal("invalid fork result accepted")
			}
		})
	}
}
