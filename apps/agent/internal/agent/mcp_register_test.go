package agent

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const testAgentPath = "/home/user/.local/bin/code-mirror-agent"

func expectedCommandArray() string {
	return `"command": ["` + testAgentPath + `", "mcp"]`
}

func TestResolveOpenCodeConfigPathDefaultHomeDotConfig(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", "")
	home := t.TempDir()
	t.Setenv("HOME", home)

	got, err := resolveOpenCodeConfigPath()
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	want := filepath.Join(home, ".config", "opencode", "opencode.jsonc")
	if got != want {
		t.Fatalf("expected %q, got %q", want, got)
	}
}

func TestResolveOpenCodeConfigPathXDGOverride(t *testing.T) {
	xdg := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", xdg)
	t.Setenv("HOME", "/nonexistent-home-should-be-ignored")

	got, err := resolveOpenCodeConfigPath()
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	want := filepath.Join(xdg, "opencode", "opencode.jsonc")
	if got != want {
		t.Fatalf("expected %q, got %q", want, got)
	}
}

func TestResolveOpenCodeConfigPathMissingHome(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", "")
	t.Setenv("HOME", "")

	if _, err := resolveOpenCodeConfigPath(); err == nil {
		t.Fatalf("expected error when HOME is empty")
	}
}

func TestResolveOpenCodeConfigPathIndependentOfAgentConfigPath(t *testing.T) {
	// The OpenCode config path MUST be resolved independently from the agent's
	// own ConfigPath(); the latter uses os.UserConfigDir() (which on macOS is
	// ~/Library/Application Support), while OpenCode follows XDG. We verify
	// they can diverge by pointing XDG_CONFIG_HOME at a temp dir and leaving
	// HOME somewhere else — resolveOpenCodeConfigPath must not consult the
	// agent config path.
	t.Setenv("XDG_CONFIG_HOME", "")
	home := t.TempDir()
	t.Setenv("HOME", home)

	openCodePath, err := resolveOpenCodeConfigPath()
	if err != nil {
		t.Fatalf("resolveOpenCodeConfigPath: %v", err)
	}
	agentPath, err := ConfigPath()
	if err != nil {
		t.Fatalf("ConfigPath: %v", err)
	}
	// Both should share the home prefix on this platform, but the remainder
	// must differ (.config/opencode vs the platform config dir/code-mirror-agent).
	if openCodePath == agentPath {
		t.Fatalf("OpenCode config path must not equal agent ConfigPath; both=%q", openCodePath)
	}
	if !strings.Contains(openCodePath, filepath.Join(".config", "opencode")) {
		t.Fatalf("expected OpenCode path under .config/opencode, got %q", openCodePath)
	}
	if strings.Contains(agentPath, filepath.Join(".config", "opencode")) {
		t.Fatalf("agent ConfigPath must not be under .config/opencode, got %q", agentPath)
	}
}

func TestInsertCodeMirrorMCPConfigEmptyFile(t *testing.T) {
	out, err := insertCodeMirrorMCPConfig("", testAgentPath)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !strings.Contains(out, expectedCommandArray()) {
		t.Fatalf("expected two-item command array, got:\n%s", out)
	}
	if !strings.Contains(out, `"code-mirror"`) {
		t.Fatalf("expected code-mirror key, got:\n%s", out)
	}
	if !strings.Contains(out, `"type": "local"`) {
		t.Fatalf("expected type local, got:\n%s", out)
	}
}

func TestInsertCodeMirrorMCPConfigPreservesCommentsAndFormat(t *testing.T) {
	existing := `{
  // This is a comment
  "provider": {
    "anthropic": { "apiKey": "test" }
  },
  /* block comment */
  "mcp": {
    "other-server": {
      "type": "local",
      "command": ["other-mcp"],
    },
  },
  // trailing comment
}
`
	out, err := insertCodeMirrorMCPConfig(existing, testAgentPath)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	for _, want := range []string{
		"// This is a comment",
		"/* block comment */",
		"// trailing comment",
		`"other-server"`,
		`"command": ["other-mcp"],`,
		`"code-mirror"`,
		expectedCommandArray(),
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("expected output to contain %q, got:\n%s", want, out)
		}
	}
}

func TestInsertCodeMirrorMCPConfigIdempotent(t *testing.T) {
	first, err := insertCodeMirrorMCPConfig("", testAgentPath)
	if err != nil {
		t.Fatalf("first insert: %v", err)
	}
	second, err := insertCodeMirrorMCPConfig(first, testAgentPath)
	if err != nil {
		t.Fatalf("second insert: %v", err)
	}
	if second != "" {
		t.Fatalf("expected idempotent no-op (empty), got:\n%s", second)
	}
}

func TestInsertCodeMirrorMCPConfigUpdatesDifferentPath(t *testing.T) {
	existing := `{
  "mcp": {
    "code-mirror": {
      "type": "local",
      "command": ["/old/path", "mcp"]
    }
  }
}
`
	out, err := insertCodeMirrorMCPConfig(existing, testAgentPath)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !strings.Contains(out, testAgentPath) {
		t.Fatalf("expected new path, got:\n%s", out)
	}
	if strings.Contains(out, "/old/path") {
		t.Fatalf("did not expect old path to remain, got:\n%s", out)
	}
}

func TestInsertCodeMirrorMCPConfigMigratesOldStandaloneEntry(t *testing.T) {
	existing := `{
  "mcp": {
    "code-mirror": {
      "type": "local",
      "command": ["/opt/bin/code-mirror-mcp"]
    }
  }
}
`
	out, err := insertCodeMirrorMCPConfig(existing, testAgentPath)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if strings.Contains(out, "code-mirror-mcp") {
		t.Fatalf("expected old standalone path to be replaced, got:\n%s", out)
	}
	if !strings.Contains(out, expectedCommandArray()) {
		t.Fatalf("expected two-item command array after migration, got:\n%s", out)
	}
	// A second pass over the migrated output must be a no-op.
	second, err := insertCodeMirrorMCPConfig(out, testAgentPath)
	if err != nil {
		t.Fatalf("second pass: %v", err)
	}
	if second != "" {
		t.Fatalf("expected migrated config to be idempotent, got:\n%s", second)
	}
}

func TestInsertCodeMirrorMCPConfigRejectsNonObjectMCP(t *testing.T) {
	existing := `{ "mcp": "not-an-object" }`
	if _, err := insertCodeMirrorMCPConfig(existing, testAgentPath); err == nil {
		t.Fatalf("expected error when mcp is not an object")
	}
}

func TestInsertCodeMirrorMCPConfigRoundTripWritesFile(t *testing.T) {
	dir := t.TempDir()
	cfg := filepath.Join(dir, "opencode.jsonc")
	if err := registerMCPInConfig(cfg, testAgentPath); err != nil {
		t.Fatalf("first register: %v", err)
	}
	data, err := os.ReadFile(cfg)
	if err != nil {
		t.Fatalf("read config: %v", err)
	}
	if !strings.Contains(string(data), expectedCommandArray()) {
		t.Fatalf("expected two-item command array on disk, got:\n%s", data)
	}
	// Second invocation should be a no-op (no write), and should not error.
	statBefore, _ := os.Stat(cfg)
	if err := registerMCPInConfig(cfg, testAgentPath); err != nil {
		t.Fatalf("second register: %v", err)
	}
	statAfter, _ := os.Stat(cfg)
	if statAfter.ModTime() != statBefore.ModTime() {
		t.Fatalf("expected config file to be untouched on second register")
	}
}

func TestCommandArrayMatchesExpectedRejectsWrongShapes(t *testing.T) {
	cases := []struct {
		name string
		text string
		want bool
	}{
		{"exact match", `{ "mcp": { "code-mirror": { "command": ["` + testAgentPath + `", "mcp"] } } }`, true},
		{"single item old standalone", `{ "mcp": { "code-mirror": { "command": ["` + testAgentPath + `"] } } }`, false},
		{"wrong path", `{ "mcp": { "code-mirror": { "command": ["/other", "mcp"] } } }`, false},
		{"wrong argv", `{ "mcp": { "code-mirror": { "command": ["` + testAgentPath + `", "serve"] } } }`, false},
		{"three items", `{ "mcp": { "code-mirror": { "command": ["` + testAgentPath + `", "mcp", "--extra"] } } }`, false},
		{"no command", `{ "mcp": { "code-mirror": { "type": "local" } } }`, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			tokens := tokenizeJSONC(c.text)
			tree, err := parseLooseJSONC(tokens)
			if err != nil {
				t.Fatalf("parse: %v", err)
			}
			mcpProp := findJSONCProp(tree, "mcp")
			cm := findJSONCProp(mcpProp.value, "code-mirror")
			cmd := findJSONCProp(cm.value, "command")
			if got := commandArrayMatchesExpected(cmd, testAgentPath); got != c.want {
				t.Fatalf("expected %v got %v", c.want, got)
			}
		})
	}
}

func TestCommandArrayIsOldStandalone(t *testing.T) {
	cases := []struct {
		name string
		text string
		want bool
	}{
		{"basename match", `{ "mcp": { "code-mirror": { "command": ["/opt/bin/code-mirror-mcp"] } } }`, true},
		{"windows exe", `{ "mcp": { "code-mirror": { "command": ["C:\\bin\\code-mirror-mcp.exe"] } } }`, true},
		{"agent binary", `{ "mcp": { "code-mirror": { "command": ["/opt/bin/code-mirror-agent"] } } }`, false},
		{"two-item new shape", `{ "mcp": { "code-mirror": { "command": ["/opt/bin/code-mirror-agent", "mcp"] } } }`, false},
		{"unrelated", `{ "mcp": { "code-mirror": { "command": ["other-mcp"] } } }`, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			tokens := tokenizeJSONC(c.text)
			tree, err := parseLooseJSONC(tokens)
			if err != nil {
				t.Fatalf("parse: %v", err)
			}
			mcpProp := findJSONCProp(tree, "mcp")
			cm := findJSONCProp(mcpProp.value, "code-mirror")
			cmd := findJSONCProp(cm.value, "command")
			if got := commandArrayIsOldStandalone(cmd); got != c.want {
				t.Fatalf("expected %v got %v", c.want, got)
			}
		})
	}
}

func TestCommandArrayMatchesHandlesSignificantOnly(t *testing.T) {
	text := `{ "mcp": { "code-mirror": { "type": "local", "command": ["` + testAgentPath + `", "mcp"] } } }`
	tokens := tokenizeJSONC(text)
	tree, err := parseLooseJSONC(tokens)
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	mcpProp := findJSONCProp(tree, "mcp")
	if mcpProp == nil {
		t.Fatalf("mcp prop missing")
	}
	cm := findJSONCProp(mcpProp.value, "code-mirror")
	if cm == nil {
		t.Fatalf("code-mirror prop missing")
	}
	cmd := findJSONCProp(cm.value, "command")
	if !commandArrayMatchesExpected(cmd, testAgentPath) {
		t.Fatalf("expected command array to match")
	}
	if commandArrayMatchesExpected(cmd, "/other/path") {
		t.Fatalf("expected mismatch for different path")
	}
}

// --- Attachment event parsing tests ------------------------------------------

func TestExtractCompletedUploadEnvelopesStrict(t *testing.T) {
	envelope := map[string]any{
		"type":     "code-mirror-attachment-v1",
		"token":    "0123456789abcdef0123456789abcdef",
		"filename": "report.pdf",
		"mime":     "application/pdf",
		"size":     12345,
	}
	outputJSON, _ := json.Marshal(map[string]any{
		"content": []any{map[string]any{
			"type": "text",
			"text": marshalString(t, envelope),
		}},
	})
	event := map[string]any{
		"type": "message.part.updated",
		"properties": map[string]any{
			"part": map[string]any{
				"id":        "prt_1",
				"sessionID": "ses_1",
				"type":      "tool",
				"tool":      "upload_local_file",
				"state": map[string]any{
					"status": "completed",
					"output": json.RawMessage(outputJSON),
				},
			},
		},
	}
	body := marshalBytes(t, event)
	envs := extractCompletedUploadEnvelopes(body)
	if len(envs) != 1 {
		t.Fatalf("expected one envelope, got %d: %#v", len(envs), envs)
	}
	if envs[0].Token != "0123456789abcdef0123456789abcdef" || envs[0].Filename != "report.pdf" {
		t.Fatalf("unexpected envelope %#v", envs[0])
	}
}

func TestExtractCompletedUploadEnvelopesQualifiedToolName(t *testing.T) {
	envelope := map[string]any{
		"type":     "code-mirror-attachment-v1",
		"token":    "0123456789abcdef0123456789abcdef",
		"filename": "image.png",
		"mime":     "image/png",
		"size":     42,
	}
	outputJSON, _ := json.Marshal(map[string]any{
		"content": []any{map[string]any{
			"type": "text",
			"text": marshalString(t, envelope),
		}},
	})
	event := map[string]any{
		"type": "message.part.updated",
		"properties": map[string]any{
			"part": map[string]any{
				"id":        "prt_2",
				"sessionID": "ses_2",
				"type":      "tool",
				"tool":      "code-mirror_upload_local_file",
				"state": map[string]any{
					"status": "completed",
					"output": json.RawMessage(outputJSON),
				},
			},
		},
	}
	envs := extractCompletedUploadEnvelopes(marshalBytes(t, event))
	if len(envs) != 1 {
		t.Fatalf("qualified tool name: expected one envelope, got %d: %#v", len(envs), envs)
	}
	if envs[0].Filename != "image.png" || envs[0].MIME != "image/png" {
		t.Fatalf("unexpected envelope %#v", envs[0])
	}
}

func TestExtractCompletedUploadEnvelopesRejectsUnrelatedQualifiedName(t *testing.T) {
	envelope := map[string]any{
		"type":     "code-mirror-attachment-v1",
		"token":    "0123456789abcdef0123456789abcdef",
		"filename": "report.pdf",
		"mime":     "application/pdf",
	}
	for _, tool := range []string{
		"other_upload_local_file",
		"code-mirror_upload_local_file_extra",
		"upload_local_file_extra",
		"prefix_upload_local_file",
		"some_other_tool",
	} {
		event := map[string]any{
			"type": "message.part.updated",
			"properties": map[string]any{
				"part": map[string]any{
					"type": "tool",
					"tool": tool,
					"state": map[string]any{
						"status": "completed",
						"output": marshalString(t, envelope),
					},
				},
			},
		}
		if envs := extractCompletedUploadEnvelopes(marshalBytes(t, event)); len(envs) != 0 {
			t.Fatalf("tool %q: expected no envelopes, got %#v", tool, envs)
		}
	}
}

func TestExtractCompletedUploadEnvelopesRejectsUnrelatedTool(t *testing.T) {
	envelope := map[string]any{
		"type":     "code-mirror-attachment-v1",
		"token":    "0123456789abcdef0123456789abcdef",
		"filename": "report.pdf",
		"mime":     "application/pdf",
	}
	event := map[string]any{
		"type": "message.part.updated",
		"properties": map[string]any{
			"part": map[string]any{
				"type": "tool",
				"tool": "apply_patch",
				"state": map[string]any{
					"status": "completed",
					"output": marshalString(t, envelope),
				},
			},
		},
	}
	if envs := extractCompletedUploadEnvelopes(marshalBytes(t, event)); len(envs) != 0 {
		t.Fatalf("expected no envelopes for unrelated tool, got %#v", envs)
	}
}

func TestExtractCompletedUploadEnvelopesRejectsNonCompleted(t *testing.T) {
	envelope := map[string]any{
		"type":     "code-mirror-attachment-v1",
		"token":    "0123456789abcdef0123456789abcdef",
		"filename": "report.pdf",
		"mime":     "application/pdf",
	}
	for _, status := range []string{"running", "pending", "failed", ""} {
		event := map[string]any{
			"type": "message.part.updated",
			"properties": map[string]any{
				"part": map[string]any{
					"type": "tool",
					"tool": "upload_local_file",
					"state": map[string]any{
						"status": status,
						"output": marshalString(t, envelope),
					},
				},
			},
		}
		if envs := extractCompletedUploadEnvelopes(marshalBytes(t, event)); len(envs) != 0 {
			t.Fatalf("status %q: expected no envelopes, got %#v", status, envs)
		}
	}
}

func TestExtractCompletedUploadEnvelopesRejectsOtherEventType(t *testing.T) {
	envelope := map[string]any{
		"type":     "code-mirror-attachment-v1",
		"token":    "0123456789abcdef0123456789abcdef",
		"filename": "report.pdf",
		"mime":     "application/pdf",
	}
	event := map[string]any{
		"type": "message.updated",
		"properties": map[string]any{
			"part": map[string]any{
				"type": "tool",
				"tool": "upload_local_file",
				"state": map[string]any{
					"status": "completed",
					"output": marshalString(t, envelope),
				},
			},
		},
	}
	if envs := extractCompletedUploadEnvelopes(marshalBytes(t, event)); len(envs) != 0 {
		t.Fatalf("expected no envelopes for non-part event, got %#v", envs)
	}
}

func TestExtractCompletedUploadEnvelopesDoesNotRecurseInput(t *testing.T) {
	// A well-formed envelope hidden in input must NOT be bound.
	envelope := map[string]any{
		"type":     "code-mirror-attachment-v1",
		"token":    "0123456789abcdef0123456789abcdef",
		"filename": "report.pdf",
		"mime":     "application/pdf",
	}
	event := map[string]any{
		"type": "message.part.updated",
		"properties": map[string]any{
			"part": map[string]any{
				"type": "tool",
				"tool": "upload_local_file",
				"state": map[string]any{
					"status": "completed",
					"input":  envelope,
					"output": `"not an envelope"`,
				},
			},
		},
	}
	if envs := extractCompletedUploadEnvelopes(marshalBytes(t, event)); len(envs) != 0 {
		t.Fatalf("expected no envelopes from input field, got %#v", envs)
	}
}

func TestExtractCompletedUploadEnvelopesRejectsMalformedShortToken(t *testing.T) {
	envelope := map[string]any{
		"type":     "code-mirror-attachment-v1",
		"token":    "short",
		"filename": "report.pdf",
		"mime":     "application/pdf",
	}
	event := map[string]any{
		"type": "message.part.updated",
		"properties": map[string]any{
			"part": map[string]any{
				"type": "tool",
				"tool": "upload_local_file",
				"state": map[string]any{
					"status": "completed",
					"output": marshalString(t, envelope),
				},
			},
		},
	}
	// The envelope is returned by extraction, but binding must reject it due
	// to token shape — verified via validAttachmentToken.
	envs := extractCompletedUploadEnvelopes(marshalBytes(t, event))
	if len(envs) != 1 {
		t.Fatalf("expected envelope to be extracted for shape validation at bind time, got %#v", envs)
	}
	if validAttachmentToken(envs[0].Token) {
		t.Fatalf("short token should fail validation")
	}
}

func TestValidAttachmentTokenShapes(t *testing.T) {
	cases := []struct {
		token string
		ok    bool
	}{
		{"0123456789abcdef0123456789abcdef", true},
		{"0123456789abcdef0123456789abcdef00", true}, // longer than 32 is ok
		{"0123456789abcdef0123456789abcde", false},   // 31 chars: too short
		{"0123456789abcdef", false},                  // 16 chars: too short
		{"", false},
		{"ABCDEF01234567890123456789ABCDEF", false},  // uppercase
		{"g0123456789abcdef0123456789abcdef", false}, // non-hex
	}
	for _, c := range cases {
		if got := validAttachmentToken(c.token); got != c.ok {
			t.Errorf("validAttachmentToken(%q) = %v, want %v", c.token, got, c.ok)
		}
	}
}

func TestTokenPrefixForLogSafety(t *testing.T) {
	// Should never panic regardless of token length; for tokens shorter than 8,
	// it returns the whole token rather than slicing out of bounds.
	cases := []string{"", "abc", "0123456789abcdef"}
	for _, c := range cases {
		pfx := tokenPrefixForLog(c)
		if len(pfx) > len(c) {
			t.Errorf("prefix longer than token %q -> %q", c, pfx)
		}
	}
}

func marshalBytes(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	return b
}

func marshalString(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	return string(b)
}
