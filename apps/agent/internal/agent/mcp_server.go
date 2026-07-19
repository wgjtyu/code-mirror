package agent

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

type mcpRequest struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      any             `json:"id,omitempty"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params,omitempty"`
}

type mcpResponse struct {
	JSONRPC string    `json:"jsonrpc"`
	ID      any       `json:"id,omitempty"`
	Result  any       `json:"result,omitempty"`
	Error   *mcpError `json:"error,omitempty"`
}

type mcpError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type mcpTool struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	InputSchema mcpInputSchema `json:"inputSchema"`
}

type mcpInputSchema struct {
	Type       string                       `json:"type"`
	Properties map[string]mcpSchemaProperty `json:"properties"`
	Required   []string                     `json:"required,omitempty"`
}

type mcpSchemaProperty struct {
	Type        string   `json:"type"`
	Description string   `json:"description,omitempty"`
	Enum        []string `json:"enum,omitempty"`
}

type callToolParams struct {
	Name      string         `json:"name"`
	Arguments map[string]any `json:"arguments,omitempty"`
}

type textContent struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

func RunMCPServer(stdin io.Reader, stdout io.Writer, stderr io.Writer) error {
	config := LoadConfig()
	attachDir, err := AttachmentsDir()
	if err != nil {
		return fmt.Errorf("attachments dir: %w", err)
	}
	store := NewAttachmentStore(attachDir)
	reader := bufio.NewReader(stdin)
	writer := bufio.NewWriter(stdout)
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			if err == io.EOF {
				return nil
			}
			return err
		}
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var req mcpRequest
		if err := json.Unmarshal([]byte(line), &req); err != nil {
			writeMCPResponse(writer, mcpResponse{JSONRPC: "2.0", ID: nil, Error: &mcpError{Code: -32700, Message: "parse error"}})
			continue
		}
		resp := handleMCPRequest(req, config, store, stderr)
		writeMCPResponse(writer, resp)
	}
}

func writeMCPResponse(w *bufio.Writer, resp mcpResponse) {
	data, _ := json.Marshal(resp)
	data = append(data, '\n')
	_, _ = w.Write(data)
	_ = w.Flush()
}

func handleMCPRequest(req mcpRequest, config Config, store *AttachmentStore, stderr io.Writer) mcpResponse {
	switch req.Method {
	case "initialize":
		return mcpResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"protocolVersion": "2024-11-05",
				"capabilities":    map[string]any{"tools": map[string]any{}},
				"serverInfo":      map[string]any{"name": "code-mirror", "version": Version},
			},
		}
	case "notifications/initialized":
		return mcpResponse{JSONRPC: "2.0"}
	case "tools/list":
		return mcpResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"tools": []mcpTool{
					{
						Name:        "upload_local_file",
						Description: "Upload a local file from a configured workspace root as a Code Mirror attachment. The path must be absolute and inside a configured workspace root. Returns a structured attachment token that is rendered in the conversation.",
						InputSchema: mcpInputSchema{
							Type: "object",
							Properties: map[string]mcpSchemaProperty{
								"path":     {Type: "string", Description: "Absolute path to a regular file within a configured workspace root"},
								"filename": {Type: "string", Description: "Optional display filename override"},
							},
							Required: []string{"path"},
						},
					},
				},
			},
		}
	case "tools/call":
		var params callToolParams
		if err := json.Unmarshal(req.Params, &params); err != nil {
			return mcpResponse{JSONRPC: "2.0", ID: req.ID, Error: &mcpError{Code: -32602, Message: "invalid params"}}
		}
		if params.Name != "upload_local_file" {
			return mcpResponse{JSONRPC: "2.0", ID: req.ID, Error: &mcpError{Code: -32601, Message: "tool not found: " + params.Name}}
		}
		path, _ := params.Arguments["path"].(string)
		filename, _ := params.Arguments["filename"].(string)
		envelope, err := ingestMCPLocalFile(config, store, path, filename)
		if err != nil {
			fmt.Fprintf(stderr, "upload_local_file failed: %v\n", err)
			result, _ := json.MarshalIndent(map[string]any{"error": err.Error()}, "", "  ")
			return mcpResponse{
				JSONRPC: "2.0",
				ID:      req.ID,
				Result: map[string]any{
					"content": []textContent{{Type: "text", Text: string(result)}},
					"isError": true,
				},
			}
		}
		result, _ := json.MarshalIndent(envelope, "", "  ")
		return mcpResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"content": []textContent{{Type: "text", Text: string(result)}},
			},
		}
	case "ping":
		return mcpResponse{JSONRPC: "2.0", ID: req.ID, Result: map[string]any{}}
	default:
		if strings.HasPrefix(req.Method, "notifications/") {
			return mcpResponse{JSONRPC: "2.0"}
		}
		return mcpResponse{JSONRPC: "2.0", ID: req.ID, Error: &mcpError{Code: -32601, Message: "method not found"}}
	}
}

func ingestMCPLocalFile(config Config, store *AttachmentStore, inputPath, displayName string) (map[string]any, error) {
	cleaned := filepath.Clean(strings.TrimSpace(inputPath))
	if !filepath.IsAbs(cleaned) {
		return nil, fmt.Errorf("path must be absolute: %s", inputPath)
	}
	resolved, err := filepath.EvalSymlinks(cleaned)
	if err != nil {
		return nil, fmt.Errorf("resolve path: %w", err)
	}
	if !isPathInsideRoots(config.WorkspaceRoots, resolved) {
		return nil, fmt.Errorf("path %s is outside configured workspace roots", resolved)
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return nil, fmt.Errorf("stat: %w", err)
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("not a regular file (mode %s)", info.Mode().Type())
	}
	if info.Size() > maxAttachmentBytes {
		return nil, fmt.Errorf("file exceeds %d byte limit", maxAttachmentBytes)
	}
	data, err := os.ReadFile(resolved)
	if err != nil {
		return nil, fmt.Errorf("read file: %w", err)
	}
	detected := strings.ToLower(strings.TrimSpace(http.DetectContentType(data)))
	if err := validateAllowedAttachmentMIME(detected, data); err != nil {
		return nil, err
	}
	token, err := attachmentToken()
	if err != nil {
		return nil, err
	}
	ext := filepath.Ext(resolved)
	name := displayName
	if strings.TrimSpace(name) == "" {
		name = filepath.Base(resolved)
	}
	name = sanitizeAttachmentName(name, ext)
	mime := normalizeMIME(extToMIME(ext), detected)
	if err := store.WritePending(token, name, mime, info.Size(), data); err != nil {
		return nil, err
	}
	return map[string]any{
		"type":     "code-mirror-attachment-v1",
		"token":    token,
		"filename": name,
		"mime":     mime,
		"size":     info.Size(),
	}, nil
}

func isPathInsideRoots(roots []string, path string) bool {
	for _, root := range roots {
		abs, err := filepath.Abs(root)
		if err != nil {
			continue
		}
		if resolved, err := filepath.EvalSymlinks(abs); err == nil {
			abs = resolved
		}
		rel, err := filepath.Rel(abs, path)
		if err != nil {
			continue
		}
		if rel == "." || (!strings.HasPrefix(rel, "..") && !filepath.IsAbs(rel)) {
			return true
		}
	}
	return false
}
