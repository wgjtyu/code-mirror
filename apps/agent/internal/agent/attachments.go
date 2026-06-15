package agent

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"code-mirror/packages/protocol"
)

const maxAttachmentBytes = 8 << 20
const attachmentRetention = 30 * 24 * time.Hour
const maxAttachmentStoreBytes = 512 << 20

var safeAttachmentNameChars = regexp.MustCompile(`[^a-zA-Z0-9._-]+`)

func AttachmentsDir() (string, error) {
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "code-mirror-agent", "attachments"), nil
}

func (p *OpencodeProxy) handleAttachmentUpload(ctx context.Context, request protocol.Envelope) (protocol.Envelope, error) {
	if request.Method != http.MethodPost || request.Path != "/cm/attachments" {
		return protocol.Envelope{OK: false, Status: http.StatusNotFound, Error: "attachment endpoint not found"}, nil
	}
	var upload protocol.AttachmentUploadRequest
	if err := json.Unmarshal(request.Body, &upload); err != nil {
		return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: "invalid attachment upload request"}, nil
	}
	if upload.SessionID == "" || len(upload.Files) == 0 {
		return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: "sessionId and files are required"}, nil
	}
	if p.Manager != nil && upload.ProjectPath != "" && !p.Manager.isWorkspaceAllowed(upload.ProjectPath) {
		return protocol.Envelope{OK: false, Status: http.StatusForbidden, Error: "project path is outside allowed workspace roots"}, nil
	}

	root := p.AttachmentDir
	if root == "" {
		var err error
		root, err = AttachmentsDir()
		if err != nil {
			return protocol.Envelope{}, err
		}
	}
	sessionDir := filepath.Join(root, sanitizePathSegment(upload.SessionID))
	if err := os.MkdirAll(sessionDir, 0o700); err != nil {
		return protocol.Envelope{}, err
	}
	go cleanupAttachments(root, attachmentRetention, maxAttachmentStoreBytes)

	attachments := make([]protocol.FilePartInput, 0, len(upload.Files))
	for _, file := range upload.Files {
		mime := strings.ToLower(strings.TrimSpace(file.MIME))
		if !isAllowedImageMIME(mime) {
			return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: "unsupported attachment type"}, nil
		}
		decoded, err := base64.StdEncoding.DecodeString(file.DataBase64)
		if err != nil {
			return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: "invalid attachment data"}, nil
		}
		if len(decoded) == 0 || len(decoded) > maxAttachmentBytes {
			return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: fmt.Sprintf("attachment exceeds %d byte limit", maxAttachmentBytes)}, nil
		}
		name := sanitizeAttachmentName(file.Name, extensionForMIME(mime))
		token, err := attachmentToken()
		if err != nil {
			return protocol.Envelope{}, err
		}
		path := filepath.Join(sessionDir, token[:16]+"-"+name)
		if err := os.WriteFile(path, decoded, 0o600); err != nil {
			return protocol.Envelope{}, err
		}
		absolute, err := filepath.Abs(path)
		if err != nil {
			return protocol.Envelope{}, err
		}
		attachments = append(attachments, protocol.FilePartInput{Type: "file", MIME: mime, Filename: name, URL: (&url.URL{Scheme: "file", Path: absolute}).String()})
	}
	body, err := json.Marshal(protocol.AttachmentUploadResponse{Attachments: attachments})
	if err != nil {
		return protocol.Envelope{}, err
	}
	return protocol.Envelope{OK: true, Status: http.StatusOK, Body: body}, nil
}

func (p *OpencodeProxy) handleAttachmentRead(ctx context.Context, request protocol.Envelope) (protocol.Envelope, error) {
	if request.Method != http.MethodPost || request.Path != "/cm/attachments/read" {
		return protocol.Envelope{OK: false, Status: http.StatusNotFound, Error: "attachment endpoint not found"}, nil
	}
	var readRequest protocol.AttachmentReadRequest
	if err := json.Unmarshal(request.Body, &readRequest); err != nil {
		return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: "invalid attachment read request"}, nil
	}
	path, err := safeAttachmentPath(p.AttachmentDir, readRequest.SessionID, readRequest.URL)
	if err != nil {
		return protocol.Envelope{OK: false, Status: http.StatusForbidden, Error: err.Error()}, nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return protocol.Envelope{OK: false, Status: http.StatusNotFound, Error: "attachment not found"}, nil
		}
		return protocol.Envelope{}, err
	}
	if len(data) > maxAttachmentBytes {
		return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: fmt.Sprintf("attachment exceeds %d byte limit", maxAttachmentBytes)}, nil
	}
	mime := mimeForAttachmentPath(path)
	if !isAllowedImageMIME(mime) {
		return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: "unsupported attachment type"}, nil
	}
	body, err := json.Marshal(protocol.AttachmentReadResponse{Name: filepath.Base(path), MIME: mime, DataBase64: base64.StdEncoding.EncodeToString(data)})
	if err != nil {
		return protocol.Envelope{}, err
	}
	return protocol.Envelope{OK: true, Status: http.StatusOK, Body: body}, nil
}

func safeAttachmentPath(root string, sessionID string, fileURL string) (string, error) {
	if strings.TrimSpace(sessionID) == "" || strings.TrimSpace(fileURL) == "" {
		return "", fmt.Errorf("sessionId and url are required")
	}
	if root == "" {
		var err error
		root, err = AttachmentsDir()
		if err != nil {
			return "", err
		}
	}
	parsed, err := url.Parse(fileURL)
	if err != nil || parsed.Scheme != "file" || parsed.Path == "" {
		return "", fmt.Errorf("attachment url must be file://")
	}
	rootAbs, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	sessionDir, err := filepath.Abs(filepath.Join(rootAbs, sanitizePathSegment(sessionID)))
	if err != nil {
		return "", err
	}
	pathAbs, err := filepath.Abs(filepath.Clean(parsed.Path))
	if err != nil {
		return "", err
	}
	if !pathWithin(sessionDir, pathAbs) || !pathWithin(rootAbs, pathAbs) {
		return "", fmt.Errorf("attachment path is outside session attachments")
	}
	return pathAbs, nil
}

func pathWithin(root string, path string) bool {
	relative, err := filepath.Rel(root, path)
	return err == nil && relative != "." && !strings.HasPrefix(relative, "..") && !filepath.IsAbs(relative)
}

func mimeForAttachmentPath(path string) string {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".webp":
		return "image/webp"
	case ".gif":
		return "image/gif"
	default:
		return "image/png"
	}
}

func cleanupAttachments(root string, retention time.Duration, maxBytes int64) {
	if root == "" {
		return
	}
	now := time.Now()
	var files []attachmentFile
	var total int64
	_ = filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return nil
		}
		info, err := entry.Info()
		if err != nil {
			return nil
		}
		if retention > 0 && now.Sub(info.ModTime()) > retention {
			_ = os.Remove(path)
			return nil
		}
		files = append(files, attachmentFile{Path: path, Size: info.Size(), ModTime: info.ModTime()})
		total += info.Size()
		return nil
	})
	if maxBytes > 0 && total > maxBytes {
		sortAttachmentFiles(files)
		for _, file := range files {
			if total <= maxBytes {
				break
			}
			if err := os.Remove(file.Path); err == nil {
				total -= file.Size
			}
		}
	}
	removeEmptyAttachmentDirs(root)
}

type attachmentFile struct {
	Path    string
	Size    int64
	ModTime time.Time
}

func sortAttachmentFiles(files []attachmentFile) {
	for i := 1; i < len(files); i++ {
		current := files[i]
		j := i - 1
		for j >= 0 && files[j].ModTime.After(current.ModTime) {
			files[j+1] = files[j]
			j--
		}
		files[j+1] = current
	}
}

func removeEmptyAttachmentDirs(root string) {
	var dirs []string
	_ = filepath.WalkDir(root, func(path string, entry fs.DirEntry, err error) error {
		if err == nil && entry.IsDir() && path != root {
			dirs = append(dirs, path)
		}
		return nil
	})
	for i := len(dirs) - 1; i >= 0; i-- {
		_ = os.Remove(dirs[i])
	}
}

func attachmentToken() (string, error) {
	var data [16]byte
	if _, err := rand.Read(data[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(data[:]), nil
}

func sanitizeAttachmentName(name string, fallbackExt string) string {
	name = filepath.Base(strings.TrimSpace(name))
	name = safeAttachmentNameChars.ReplaceAllString(name, "_")
	name = strings.Trim(name, "._-")
	if name == "" {
		name = "image" + fallbackExt
	}
	if filepath.Ext(name) == "" {
		name += fallbackExt
	}
	return name
}

func sanitizePathSegment(value string) string {
	value = safeAttachmentNameChars.ReplaceAllString(value, "_")
	value = strings.Trim(value, "._-")
	if value == "" {
		return "unknown"
	}
	return value
}

func isAllowedImageMIME(mime string) bool {
	switch mime {
	case "image/png", "image/jpeg", "image/webp", "image/gif":
		return true
	default:
		return false
	}
}

func extensionForMIME(mime string) string {
	switch mime {
	case "image/jpeg":
		return ".jpg"
	case "image/webp":
		return ".webp"
	case "image/gif":
		return ".gif"
	default:
		return ".png"
	}
}
