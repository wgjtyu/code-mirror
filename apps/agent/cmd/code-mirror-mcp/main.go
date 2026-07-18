package main

import (
	"bufio"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

const maxFileBytes = 8 << 20
const pendingTTLSeconds = 300

var allowedImageMIMEs = map[string]bool{
	"image/png":  true,
	"image/jpeg": true,
	"image/webp": true,
	"image/gif":  true,
}

var allowedDownloadMIMEs = map[string]bool{
	"application/pdf":  true,
	"text/plain":       true,
	"text/csv":         true,
	"application/json": true,
	"application/zip":  true,
}

var blockedMIMEPrefixes = []string{
	"text/html",
	"image/svg",
	"text/xml",
	"application/xml",
	"text/javascript",
	"application/javascript",
	"application/ecmascript",
	"text/ecmascript",
	"application/x-executable",
	"application/x-mach-binary",
	"application/x-elf",
	"application/x-msdownload",
	"application/x-sh",
	"text/x-script",
}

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

func main() {
	if err := run(os.Stdin, os.Stdout, os.Stderr); err != nil {
		fmt.Fprintf(os.Stderr, "mcp fatal: %v\n", err)
		os.Exit(1)
	}
}

func run(stdin io.Reader, stdout io.Writer, stderr io.Writer) error {
	config, err := loadMCPConfig()
	if err != nil {
		return err
	}
	pendingDir, err := pendingDir(config.AttachmentsDir)
	if err != nil {
		return err
	}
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
			writeResponse(writer, mcpResponse{JSONRPC: "2.0", ID: nil, Error: &mcpError{Code: -32700, Message: "parse error"}})
			continue
		}
		resp := handleRequest(req, config, pendingDir, stderr)
		writeResponse(writer, resp)
	}
}

func writeResponse(w *bufio.Writer, resp mcpResponse) {
	data, _ := json.Marshal(resp)
	data = append(data, '\n')
	_, _ = w.Write(data)
	_ = w.Flush()
}

func handleRequest(req mcpRequest, config mcpConfig, pendingDir string, stderr io.Writer) mcpResponse {
	switch req.Method {
	case "initialize":
		return mcpResponse{
			JSONRPC: "2.0",
			ID:      req.ID,
			Result: map[string]any{
				"protocolVersion": "2024-11-05",
				"capabilities":    map[string]any{"tools": map[string]any{}},
				"serverInfo":      map[string]any{"name": "code-mirror", "version": "0.1.0"},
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
		envelope, err := ingestLocalFile(config, pendingDir, path, filename)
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

type mcpConfig struct {
	WorkspaceRoots []string
	AttachmentsDir string
}

func loadMCPConfig() (mcpConfig, error) {
	configDir, err := os.UserConfigDir()
	if err != nil {
		return mcpConfig{}, fmt.Errorf("user config dir: %w", err)
	}
	configPath := filepath.Join(configDir, "code-mirror-agent", "config.json")
	data, err := os.ReadFile(configPath)
	if err != nil {
		return mcpConfig{}, fmt.Errorf("read agent config: %w", err)
	}
	var raw struct {
		WorkspaceRoots []string `json:"workspaceRoots"`
	}
	if err := json.Unmarshal(data, &raw); err != nil {
		return mcpConfig{}, fmt.Errorf("parse agent config: %w", err)
	}
	var roots []string
	for _, root := range raw.WorkspaceRoots {
		abs, err := filepath.Abs(root)
		if err != nil {
			continue
		}
		if resolved, err := filepath.EvalSymlinks(abs); err == nil {
			abs = resolved
		}
		roots = append(roots, abs)
	}
	attachDir := filepath.Join(configDir, "code-mirror-agent", "attachments")
	return mcpConfig{WorkspaceRoots: roots, AttachmentsDir: attachDir}, nil
}

func pendingDir(root string) (string, error) {
	pending := filepath.Join(root, ".pending")
	if err := os.MkdirAll(pending, 0o700); err != nil {
		return "", err
	}
	return pending, nil
}

func ingestLocalFile(config mcpConfig, pendingDir string, inputPath string, displayName string) (map[string]any, error) {
	cleaned := filepath.Clean(strings.TrimSpace(inputPath))
	if !filepath.IsAbs(cleaned) {
		return nil, fmt.Errorf("path must be absolute: %s", inputPath)
	}
	resolved, err := filepath.EvalSymlinks(cleaned)
	if err != nil {
		return nil, fmt.Errorf("resolve path: %w", err)
	}
	if !isWorkspaceAllowed(config.WorkspaceRoots, resolved) {
		return nil, fmt.Errorf("path %s is outside configured workspace roots", resolved)
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return nil, fmt.Errorf("stat: %w", err)
	}
	mode := info.Mode()
	if !mode.IsRegular() {
		return nil, fmt.Errorf("not a regular file (mode %s)", mode.Type())
	}
	if mode&fs.ModeSymlink != 0 {
		return nil, fmt.Errorf("symlinks are not allowed")
	}
	if info.Size() > maxFileBytes {
		return nil, fmt.Errorf("file exceeds %d byte limit", maxFileBytes)
	}
	data, err := os.ReadFile(resolved)
	if err != nil {
		return nil, fmt.Errorf("read file: %w", err)
	}
	detected := http.DetectContentType(data)
	if err := validateMIME(detected, data); err != nil {
		return nil, err
	}
	token, err := randomToken()
	if err != nil {
		return nil, err
	}
	ext := filepath.Ext(resolved)
	name := displayName
	if strings.TrimSpace(name) == "" {
		name = filepath.Base(resolved)
	}
	name = sanitizeName(name, ext)
	mime := normalizeMIME(extToMIME(ext), detected)

	binPath := filepath.Join(pendingDir, token+".bin")
	metaPath := filepath.Join(pendingDir, token+".json")
	if err := os.WriteFile(binPath, data, 0o600); err != nil {
		return nil, fmt.Errorf("write pending file: %w", err)
	}
	meta := map[string]any{
		"token":     token,
		"filename":  name,
		"mime":      mime,
		"size":      info.Size(),
		"createdAt": os.Getpid(),
	}
	metaBytes, _ := json.Marshal(meta)
	if err := os.WriteFile(metaPath, metaBytes, 0o600); err != nil {
		os.Remove(binPath)
		return nil, fmt.Errorf("write pending metadata: %w", err)
	}
	return map[string]any{
		"type":     "code-mirror-attachment-v1",
		"token":    token,
		"filename": name,
		"mime":     mime,
		"size":     info.Size(),
	}, nil
}

func isWorkspaceAllowed(roots []string, path string) bool {
	for _, root := range roots {
		rel, err := filepath.Rel(root, path)
		if err != nil {
			continue
		}
		if rel == "." || (!strings.HasPrefix(rel, "..") && !filepath.IsAbs(rel)) {
			return true
		}
	}
	return false
}

func validateMIME(mime string, data []byte) error {
	mime = strings.ToLower(strings.TrimSpace(mime))
	for _, prefix := range blockedMIMEPrefixes {
		if strings.HasPrefix(mime, prefix) {
			return fmt.Errorf("active content type %s is not allowed", mime)
		}
	}
	trimmed := strings.TrimSpace(string(data))
	lower := strings.ToLower(trimmed)
	for _, prefix := range []string{"<!doctype", "<html", "<head", "<body", "<script", "<svg", "<?xml", "<xml"} {
		if strings.HasPrefix(lower, prefix) {
			return fmt.Errorf("content appears to be active markup")
		}
	}
	base := strings.SplitN(mime, ";", 2)[0]
	base = strings.TrimSpace(base)
	if !allowedImageMIMEs[base] && !allowedDownloadMIMEs[base] && mime != "application/octet-stream" {
		return fmt.Errorf("content type %s is not allowed", mime)
	}
	return nil
}

func randomToken() (string, error) {
	var data [16]byte
	if _, err := rand.Read(data[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(data[:]), nil
}

func sanitizeName(name string, fallbackExt string) string {
	name = filepath.Base(strings.TrimSpace(name))
	var safe strings.Builder
	for _, r := range name {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '.' || r == '_' || r == '-' {
			safe.WriteRune(r)
		} else {
			safe.WriteRune('_')
		}
	}
	result := strings.Trim(safe.String(), "._-")
	if result == "" {
		result = "attachment" + fallbackExt
	}
	if filepath.Ext(result) == "" && fallbackExt != "" {
		result += fallbackExt
	}
	return result
}

func extToMIME(ext string) string {
	switch strings.ToLower(ext) {
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".webp":
		return "image/webp"
	case ".gif":
		return "image/gif"
	case ".png":
		return "image/png"
	case ".pdf":
		return "application/pdf"
	case ".csv":
		return "text/csv"
	case ".json":
		return "application/json"
	case ".zip":
		return "application/zip"
	case ".txt":
		return "text/plain"
	default:
		return ""
	}
}

func normalizeMIME(declared, detected string) string {
	detected = strings.ToLower(strings.TrimSpace(detected))
	declared = strings.ToLower(strings.TrimSpace(declared))
	if allowedImageMIMEs[detected] || allowedDownloadMIMEs[detected] {
		if declared == "" {
			return detected
		}
		if allowedImageMIMEs[declared] || allowedDownloadMIMEs[declared] {
			return declared
		}
		return detected
	}
	return detected
}
