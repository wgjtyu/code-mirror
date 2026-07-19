package agent

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func runMCPToResponses(t *testing.T, stdinPayload string) []mcpResponse {
	t.Helper()
	stdin := strings.NewReader(stdinPayload)
	var stdout, stderr bytes.Buffer
	if err := RunMCPServer(stdin, &stdout, &stderr); err != nil {
		t.Fatalf("RunMCPServer: %v (stderr=%s)", err, stderr.String())
	}
	var out []mcpResponse
	for _, line := range strings.Split(strings.TrimRight(stdout.String(), "\n"), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var r mcpResponse
		if err := json.Unmarshal([]byte(line), &r); err != nil {
			t.Fatalf("decode response %q: %v", line, err)
		}
		out = append(out, r)
	}
	return out
}

func withTempHome(t *testing.T) (configHome string, restore func()) {
	t.Helper()
	tmpHome := t.TempDir()
	prevHome := os.Getenv("HOME")
	prevXDG := os.Getenv("XDG_CONFIG_HOME")
	prevAppData := os.Getenv("AppData")
	os.Setenv("HOME", tmpHome)
	os.Unsetenv("XDG_CONFIG_HOME")
	os.Unsetenv("AppData")
	return tmpHome, func() {
		os.Setenv("HOME", prevHome)
		if prevXDG != "" {
			os.Setenv("XDG_CONFIG_HOME", prevXDG)
		} else {
			os.Unsetenv("XDG_CONFIG_HOME")
		}
		if prevAppData != "" {
			os.Setenv("AppData", prevAppData)
		} else {
			os.Unsetenv("AppData")
		}
	}
}

func writeAgentConfig(t *testing.T, workspace string) {
	t.Helper()
	cfgPath, err := ConfigPath()
	if err != nil {
		t.Fatalf("config path: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(cfgPath), 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	payload := `{"workspaceRoots":` + marshalJSONString(t, []string{workspace}) + `}` + "\n"
	if err := os.WriteFile(cfgPath, []byte(payload), 0o600); err != nil {
		t.Fatalf("write config: %v", err)
	}
}

func marshalJSONString(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	return string(b)
}

func TestMCPServerInitializeAndToolsList(t *testing.T) {
	_, restore := withTempHome(t)
	defer restore()
	writeAgentConfig(t, t.TempDir())

	payload := "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\"}\n" +
		"{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n" +
		"{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/list\"}\n" +
		"{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"ping\"}\n"

	resps := runMCPToResponses(t, payload)
	if len(resps) != 4 {
		t.Fatalf("expected 4 responses, got %d", len(resps))
	}
	if resps[0].ID != float64(1) || resps[0].Error != nil {
		t.Fatalf("initialize: %#v", resps[0])
	}
	initResult, ok := resps[0].Result.(map[string]any)
	if !ok || initResult["protocolVersion"] != "2024-11-05" {
		t.Fatalf("initialize result: %#v", resps[0].Result)
	}
	if resps[1].ID != nil {
		t.Fatalf("notifications/initialized should be id-less: %#v", resps[1])
	}
	listResult, ok := resps[2].Result.(map[string]any)
	if !ok {
		t.Fatalf("tools/list: %#v", resps[2])
	}
	tools, ok := listResult["tools"].([]any)
	if !ok || len(tools) != 1 {
		t.Fatalf("expected one tool, got %#v", listResult["tools"])
	}
	tool0, ok := tools[0].(map[string]any)
	if !ok || tool0["name"] != "upload_local_file" {
		t.Fatalf("tool: %#v", tools[0])
	}
	if resps[3].Error != nil {
		t.Fatalf("ping: %#v", resps[3])
	}
}

func TestMCPServerToolsCallUpload(t *testing.T) {
	_, restore := withTempHome(t)
	defer restore()
	workspace := t.TempDir()
	writeAgentConfig(t, workspace)
	filePath := filepath.Join(workspace, "hello.txt")
	if err := os.WriteFile(filePath, []byte("hello world\n"), 0o600); err != nil {
		t.Fatalf("write test file: %v", err)
	}

	callParams := map[string]any{
		"name":      "upload_local_file",
		"arguments": map[string]any{"path": filePath},
	}
	callBytes, _ := json.Marshal(callParams)
	payload := "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\"}\n" +
		"{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n" +
		"{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":" + string(callBytes) + "}\n"

	resps := runMCPToResponses(t, payload)
	if len(resps) != 3 {
		t.Fatalf("expected 3 responses, got %d: %#v", len(resps), resps)
	}
	if resps[2].Error != nil {
		t.Fatalf("tools/call error: %#v", resps[2].Error)
	}
	callResult, ok := resps[2].Result.(map[string]any)
	if !ok {
		t.Fatalf("tools/call result: %#v", resps[2].Result)
	}
	content, ok := callResult["content"].([]any)
	if !ok || len(content) != 1 {
		t.Fatalf("content: %#v", callResult["content"])
	}
	textBlock, ok := content[0].(map[string]any)
	if !ok || textBlock["type"] != "text" {
		t.Fatalf("text block: %#v", content[0])
	}
	var envelope struct {
		Type     string `json:"type"`
		Token    string `json:"token"`
		Filename string `json:"filename"`
		MIME     string `json:"mime"`
		Size     int64  `json:"size"`
	}
	if err := json.Unmarshal([]byte(textBlock["text"].(string)), &envelope); err != nil {
		t.Fatalf("unmarshal envelope: %v", err)
	}
	if envelope.Type != "code-mirror-attachment-v1" || envelope.Filename != "hello.txt" || envelope.Size != 12 {
		t.Fatalf("envelope: %#v", envelope)
	}
	if !validAttachmentToken(envelope.Token) {
		t.Fatalf("token invalid: %q", envelope.Token)
	}
	attachDir, err := AttachmentsDir()
	if err != nil {
		t.Fatalf("attach dir: %v", err)
	}
	bin := filepath.Join(attachDir, ".pending", envelope.Token+".bin")
	if _, err := os.Stat(bin); err != nil {
		t.Fatalf("pending bin not found at %s: %v", bin, err)
	}
}

func TestMCPServerToolsCallRejectsUnknownTool(t *testing.T) {
	_, restore := withTempHome(t)
	defer restore()
	writeAgentConfig(t, t.TempDir())

	callParams := map[string]any{"name": "does_not_exist", "arguments": map[string]any{}}
	callBytes, _ := json.Marshal(callParams)
	payload := "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":" + string(callBytes) + "}\n"

	resps := runMCPToResponses(t, payload)
	if len(resps) != 1 || resps[0].Error == nil {
		t.Fatalf("expected tool-not-found error, got %#v", resps)
	}
}

func TestMCPServerUnknownMethod(t *testing.T) {
	_, restore := withTempHome(t)
	defer restore()
	writeAgentConfig(t, t.TempDir())
	payload := "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"nope\"}\n"
	resps := runMCPToResponses(t, payload)
	if len(resps) != 1 || resps[0].Error == nil {
		t.Fatalf("expected method-not-found error, got %#v", resps)
	}
}

func TestMCPServerParseError(t *testing.T) {
	_, restore := withTempHome(t)
	defer restore()
	writeAgentConfig(t, t.TempDir())
	payload := "not json\n"
	resps := runMCPToResponses(t, payload)
	if len(resps) != 1 || resps[0].Error == nil || resps[0].Error.Code != -32700 {
		t.Fatalf("expected parse error, got %#v", resps)
	}
}
