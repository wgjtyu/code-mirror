package agent

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"code-mirror/packages/protocol"
)

const maxAttachmentBytes = 8 << 20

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
