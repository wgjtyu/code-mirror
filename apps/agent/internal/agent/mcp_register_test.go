package agent

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const testMCPPath = "/home/user/.local/bin/code-mirror-mcp"

func TestInsertCodeMirrorMCPConfigEmptyFile(t *testing.T) {
	out, err := insertCodeMirrorMCPConfig("", testMCPPath)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !strings.Contains(out, `"command": ["`+testMCPPath+`"]`) {
		t.Fatalf("expected array command, got:\n%s", out)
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
	out, err := insertCodeMirrorMCPConfig(existing, testMCPPath)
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
		`"command": ["` + testMCPPath + `"]`,
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("expected output to contain %q, got:\n%s", want, out)
		}
	}
}

func TestInsertCodeMirrorMCPConfigIdempotent(t *testing.T) {
	first, err := insertCodeMirrorMCPConfig("", testMCPPath)
	if err != nil {
		t.Fatalf("first insert: %v", err)
	}
	second, err := insertCodeMirrorMCPConfig(first, testMCPPath)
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
      "command": ["/old/path"]
    }
  }
}
`
	out, err := insertCodeMirrorMCPConfig(existing, testMCPPath)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !strings.Contains(out, testMCPPath) {
		t.Fatalf("expected new path, got:\n%s", out)
	}
	if strings.Contains(out, "/old/path") {
		t.Fatalf("did not expect old path to remain, got:\n%s", out)
	}
}

func TestInsertCodeMirrorMCPConfigRejectsNonObjectMCP(t *testing.T) {
	existing := `{ "mcp": "not-an-object" }`
	if _, err := insertCodeMirrorMCPConfig(existing, testMCPPath); err == nil {
		t.Fatalf("expected error when mcp is not an object")
	}
}

func TestInsertCodeMirrorMCPConfigRoundTripWritesFile(t *testing.T) {
	dir := t.TempDir()
	cfg := filepath.Join(dir, "opencode.jsonc")
	if err := registerMCPInConfig(cfg, testMCPPath); err != nil {
		t.Fatalf("first register: %v", err)
	}
	data, err := os.ReadFile(cfg)
	if err != nil {
		t.Fatalf("read config: %v", err)
	}
	if !strings.Contains(string(data), `"command": ["`+testMCPPath+`"]`) {
		t.Fatalf("expected array command on disk, got:\n%s", data)
	}
	// Second invocation should be a no-op (no write), and should not error.
	statBefore, _ := os.Stat(cfg)
	if err := registerMCPInConfig(cfg, testMCPPath); err != nil {
		t.Fatalf("second register: %v", err)
	}
	statAfter, _ := os.Stat(cfg)
	if statAfter.ModTime() != statBefore.ModTime() {
		t.Fatalf("expected config file to be untouched on second register")
	}
}

func TestCommandArrayMatchesHandlesSignificantOnly(t *testing.T) {
	// parseLooseJSONC drops whitespace/comments for array items, so an array
	// literal with the single correct element is recognized as already good.
	text := `{ "mcp": { "code-mirror": { "type": "local", "command": ["` + testMCPPath + `"] } } }`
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
	if !commandArrayMatches(cmd, testMCPPath) {
		t.Fatalf("expected command array to match")
	}
	if commandArrayMatches(cmd, "/other/path") {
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
