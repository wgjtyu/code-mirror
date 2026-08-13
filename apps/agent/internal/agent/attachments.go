package agent

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"code-mirror/packages/protocol"
)

const maxAttachmentBytes = 8 << 20
const attachmentRetention = 30 * 24 * time.Hour
const maxAttachmentStoreBytes = 512 << 20
const pendingTokenTTL = 5 * time.Minute

var safeAttachmentNameChars = regexp.MustCompile(`[^a-zA-Z0-9._-]+`)

var allowedImageMIMEs = map[string]bool{
	"image/png":  true,
	"image/jpeg": true,
	"image/webp": true,
	"image/gif":  true,
}

var allowedDownloadMIMEs = map[string]bool{
	"application/pdf":          true,
	"text/plain":               true,
	"text/csv":                 true,
	"application/json":         true,
	"application/zip":          true,
	"application/octet-stream": false,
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

type AttachmentStore struct {
	dir     string
	mu      sync.Mutex
	pending map[string]pendingAttachment
}

type pendingAttachment struct {
	token     string
	filename  string
	mime      string
	size      int64
	path      string
	expiresAt time.Time
}

type persistedAttachmentBinding struct {
	Token     string    `json:"token"`
	SessionID string    `json:"sessionId"`
	Filename  string    `json:"filename"`
	MIME      string    `json:"mime"`
	Size      int64     `json:"size"`
	CreatedAt time.Time `json:"createdAt"`
}

type attachmentMetadataEnvelope struct {
	Token     string    `json:"token"`
	SessionID string    `json:"sessionId"`
	Filename  string    `json:"filename"`
	MIME      string    `json:"mime"`
	Size      int64     `json:"size"`
	CreatedAt time.Time `json:"createdAt"`
}

func AttachmentsDir() (string, error) {
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "code-mirror-agent", "attachments"), nil
}

func NewAttachmentStore(dir string) *AttachmentStore {
	if dir == "" {
		if resolved, err := AttachmentsDir(); err == nil {
			dir = resolved
		}
	}
	return &AttachmentStore{
		dir:     dir,
		pending: make(map[string]pendingAttachment),
	}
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
	mutationRelease, mutationErr := p.sessionDeleteGate.acquireMutation(upload.SessionID)
	if mutationErr != nil {
		return protocol.Envelope{OK: false, Status: http.StatusConflict, Error: "session is being deleted"}, nil
	}
	defer mutationRelease()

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
		detected := http.DetectContentType(decoded)
		if isBlockedMIME(detected) {
			return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: "unsupported attachment content type"}, nil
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
	if strings.TrimSpace(readRequest.Token) != "" && strings.TrimSpace(readRequest.SessionID) == "" {
		return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: "sessionId is required"}, nil
	}
	path, err := p.safeAttachmentPath(readRequest.SessionID, readRequest.URL, readRequest.Token)
	if err != nil {
		if strings.Contains(err.Error(), "session mismatch") {
			return protocol.Envelope{OK: false, Status: http.StatusNotFound, Error: "attachment not found"}, nil
		}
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
	detected := http.DetectContentType(data)
	if isBlockedMIME(detected) {
		return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: "unsupported attachment type"}, nil
	}
	if isAllowedImageMIME(mime) {
		// keep stored image mime
	} else if isAllowedImageMIME(detected) {
		mime = detected
	} else {
		return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: "unsupported attachment type for preview"}, nil
	}
	body, err := json.Marshal(protocol.AttachmentReadResponse{Name: filepath.Base(path), MIME: mime, DataBase64: base64.StdEncoding.EncodeToString(data)})
	if err != nil {
		return protocol.Envelope{}, err
	}
	return protocol.Envelope{OK: true, Status: http.StatusOK, Body: body}, nil
}

func (p *OpencodeProxy) handleAttachmentDownload(ctx context.Context, request protocol.Envelope) (protocol.Envelope, error) {
	if request.Method != http.MethodPost || request.Path != "/cm/attachments/download" {
		return protocol.Envelope{OK: false, Status: http.StatusNotFound, Error: "attachment endpoint not found"}, nil
	}
	var downloadRequest protocol.AttachmentDownloadRequest
	if err := json.Unmarshal(request.Body, &downloadRequest); err != nil {
		return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: "invalid attachment download request"}, nil
	}
	token := strings.TrimSpace(downloadRequest.Token)
	sessionID := strings.TrimSpace(downloadRequest.SessionID)
	if token == "" {
		return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: "token is required"}, nil
	}
	if sessionID == "" {
		return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: "sessionId is required"}, nil
	}
	binding, path, found := p.attachmentBindingForToken(token)
	if !found {
		return protocol.Envelope{OK: false, Status: http.StatusNotFound, Error: "attachment not found"}, nil
	}
	if binding.SessionID != sessionID {
		return protocol.Envelope{OK: false, Status: http.StatusNotFound, Error: "attachment not found"}, nil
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
	detected := http.DetectContentType(data)
	if err := validateAllowedAttachmentMIME(detected, data); err != nil {
		return protocol.Envelope{OK: false, Status: http.StatusBadRequest, Error: "unsupported attachment content type: " + err.Error()}, nil
	}
	body, err := json.Marshal(protocol.AttachmentDownloadResponse{
		Name:       binding.Filename,
		MIME:       normalizeMIME(binding.MIME, detected),
		Size:       int64(len(data)),
		DataBase64: base64.StdEncoding.EncodeToString(data),
	})
	if err != nil {
		return protocol.Envelope{}, err
	}
	return protocol.Envelope{OK: true, Status: http.StatusOK, Body: body}, nil
}

func (p *OpencodeProxy) IngestLocalFile(absolutePath string, displayName string) (*protocol.LocalFileUploadEnvelope, error) {
	if p.Manager == nil {
		return nil, fmt.Errorf("workspace manager is not configured")
	}
	cleanedInput := filepath.Clean(strings.TrimSpace(absolutePath))
	if !filepath.IsAbs(cleanedInput) {
		return nil, fmt.Errorf("path must be absolute")
	}
	resolved, err := filepath.EvalSymlinks(cleanedInput)
	if err != nil {
		return nil, fmt.Errorf("resolve path: %w", err)
	}
	if !p.Manager.isWorkspaceAllowed(resolved) {
		return nil, fmt.Errorf("path is outside configured workspace roots")
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return nil, fmt.Errorf("stat file: %w", err)
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("not a regular file")
	}
	if info.Size() > maxAttachmentBytes {
		return nil, fmt.Errorf("file exceeds %d byte limit", maxAttachmentBytes)
	}
	data, err := os.ReadFile(resolved)
	if err != nil {
		return nil, fmt.Errorf("read file: %w", err)
	}
	detected := http.DetectContentType(data)
	if err := validateAllowedAttachmentMIME(detected, data); err != nil {
		return nil, err
	}
	ext := filepath.Ext(resolved)
	name := displayName
	if strings.TrimSpace(name) == "" {
		name = filepath.Base(resolved)
	}
	name = sanitizeAttachmentName(name, ext)
	token, err := attachmentToken()
	if err != nil {
		return nil, err
	}
	mime := normalizeMIME(extToMIME(ext), detected)
	store := p.attachmentStore()
	if err := store.addPending(token, name, mime, info.Size(), resolved); err != nil {
		return nil, err
	}
	return &protocol.LocalFileUploadEnvelope{
		Type:     protocol.LocalFileAttachmentEnvelopeType,
		Token:    token,
		Filename: name,
		MIME:     mime,
		Size:     info.Size(),
	}, nil
}

func (p *OpencodeProxy) attachmentStore() *AttachmentStore {
	if p.attachmentStoreInst == nil {
		p.attachmentStoreInst = NewAttachmentStore(p.AttachmentDir)
	}
	return p.attachmentStoreInst
}

// PurgeSessionAttachments removes the on-disk attachment directory and any
// binding metadata for the given session, and drops in-memory binding records
// that point at it. Failures are returned to the caller as a single error so
// the surrounding deletion can decide whether to continue.
func (p *OpencodeProxy) PurgeSessionAttachments(sessionID string) error {
	if p == nil || sessionID == "" {
		return nil
	}
	root, err := p.attachmentRootDir()
	if err != nil {
		return err
	}
	if err := purgeSessionAttachments(root, sessionID); err != nil {
		return err
	}
	sanitized := sanitizePathSegment(sessionID)
	p.attachmentBindMu.Lock()
	defer p.attachmentBindMu.Unlock()
	for token, binding := range p.attachmentBindings {
		if binding.SessionID == sessionID || sanitizePathSegment(binding.SessionID) == sanitized {
			delete(p.attachmentBindings, token)
		}
	}
	return nil
}

func (s *AttachmentStore) addPending(token, filename, mime string, size int64, sourcePath string) error {
	if err := os.MkdirAll(s.dir, 0o700); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pending[token] = pendingAttachment{
		token:     token,
		filename:  filename,
		mime:      mime,
		size:      size,
		path:      sourcePath,
		expiresAt: time.Now().Add(pendingTokenTTL),
	}
	return nil
}

func (s *AttachmentStore) WritePending(token, filename, mime string, size int64, data []byte) error {
	if err := os.MkdirAll(s.dir, 0o700); err != nil {
		return err
	}
	pendingDir := filepath.Join(s.dir, ".pending")
	if err := os.MkdirAll(pendingDir, 0o700); err != nil {
		return fmt.Errorf("create pending dir: %w", err)
	}
	binPath := filepath.Join(pendingDir, token+".bin")
	metaPath := filepath.Join(pendingDir, token+".json")
	if err := os.WriteFile(binPath, data, 0o600); err != nil {
		return fmt.Errorf("write pending file: %w", err)
	}
	meta := map[string]any{
		"token":     token,
		"filename":  filename,
		"mime":      mime,
		"size":      size,
		"createdAt": os.Getpid(),
	}
	metaBytes, _ := json.Marshal(meta)
	if err := os.WriteFile(metaPath, metaBytes, 0o600); err != nil {
		os.Remove(binPath)
		return fmt.Errorf("write pending metadata: %w", err)
	}
	s.mu.Lock()
	s.pending[token] = pendingAttachment{
		token:     token,
		filename:  filename,
		mime:      mime,
		size:      size,
		path:      binPath,
		expiresAt: time.Now().Add(pendingTokenTTL),
	}
	s.mu.Unlock()
	return nil
}

func (s *AttachmentStore) consumePending(token string) (pendingAttachment, bool) {
	s.mu.Lock()
	att, ok := s.pending[token]
	if ok {
		delete(s.pending, token)
		s.mu.Unlock()
		if time.Now().After(att.expiresAt) {
			return pendingAttachment{}, false
		}
		return att, true
	}
	s.mu.Unlock()
	loaded, err := s.loadPendingFromDisk(token)
	if err != nil {
		return pendingAttachment{}, false
	}
	return loaded, true
}

func (s *AttachmentStore) loadPendingFromDisk(token string) (pendingAttachment, error) {
	token = sanitizePathSegment(token)
	if token == "" || len(token) < 16 {
		return pendingAttachment{}, fmt.Errorf("invalid token")
	}
	pendingDir := filepath.Join(s.dir, ".pending")
	metaPath := filepath.Join(pendingDir, token+".json")
	binPath := filepath.Join(pendingDir, token+".bin")
	data, err := os.ReadFile(metaPath)
	if err != nil {
		return pendingAttachment{}, err
	}
	var meta struct {
		Token    string `json:"token"`
		Filename string `json:"filename"`
		MIME     string `json:"mime"`
		Size     int64  `json:"size"`
	}
	if err := json.Unmarshal(data, &meta); err != nil {
		return pendingAttachment{}, err
	}
	info, err := os.Stat(binPath)
	if err != nil {
		return pendingAttachment{}, err
	}
	if time.Since(info.ModTime()) > pendingTokenTTL {
		os.Remove(metaPath)
		os.Remove(binPath)
		return pendingAttachment{}, fmt.Errorf("pending token expired")
	}
	att := pendingAttachment{
		token:     meta.Token,
		filename:  meta.Filename,
		mime:      meta.MIME,
		size:      meta.Size,
		path:      binPath,
		expiresAt: info.ModTime().Add(pendingTokenTTL),
	}
	return att, nil
}

func (s *AttachmentStore) pruneExpiredPending() {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	for token, att := range s.pending {
		if now.After(att.expiresAt) {
			delete(s.pending, token)
		}
	}
}

func (p *OpencodeProxy) bindTokenToSession(token, sessionID string) error {
	if token == "" || sessionID == "" {
		return fmt.Errorf("token and sessionId are required")
	}
	mutationRelease, mutationErr := p.sessionDeleteGate.acquireMutation(sessionID)
	if mutationErr != nil {
		return fmt.Errorf("session %s is being deleted", sessionID)
	}
	defer mutationRelease()
	store := p.attachmentStore()
	att, ok := store.consumePending(token)
	if !ok {
		if binding, _, found := p.attachmentBindingForToken(token); found && binding.SessionID == sessionID {
			return nil
		}
		return fmt.Errorf("pending attachment token not found or expired")
	}
	root, err := p.attachmentRootDir()
	if err != nil {
		return err
	}
	sanitizedSession := sanitizePathSegment(sessionID)
	sessionDir := filepath.Join(root, sanitizedSession)
	if err := os.MkdirAll(sessionDir, 0o700); err != nil {
		return err
	}
	destName := token[:16] + "-" + att.filename
	destPath := filepath.Join(sessionDir, destName)
	src, err := os.Open(att.path)
	if err != nil {
		return err
	}
	defer src.Close()
	dst, err := os.OpenFile(destPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	defer dst.Close()
	if _, err := io.Copy(dst, io.LimitReader(src, maxAttachmentBytes+1)); err != nil {
		return err
	}
	src.Close()
	dst.Close()
	cleanupPendingFiles(att.path)

	binding := persistedAttachmentBinding{
		Token:     token,
		SessionID: sessionID,
		Filename:  att.filename,
		MIME:      att.mime,
		Size:      att.size,
		CreatedAt: time.Now().UTC(),
	}
	if err := p.writeBindingMetadata(root, binding); err != nil {
		os.Remove(destPath)
		return err
	}

	p.attachmentBindMu.Lock()
	if p.attachmentBindings == nil {
		p.attachmentBindings = make(map[string]persistedAttachmentBinding)
	}
	p.attachmentBindings[token] = binding
	p.attachmentBindMu.Unlock()
	return nil
}

func (p *OpencodeProxy) attachmentRootDir() (string, error) {
	root := p.AttachmentDir
	if root == "" {
		var err error
		root, err = AttachmentsDir()
		if err != nil {
			return "", err
		}
	}
	return filepath.Abs(root)
}

func attachmentBindingDir(root string) string {
	return filepath.Join(root, ".bindings")
}

func (p *OpencodeProxy) writeBindingMetadata(root string, binding persistedAttachmentBinding) error {
	bindDir := attachmentBindingDir(root)
	if err := os.MkdirAll(bindDir, 0o700); err != nil {
		return err
	}
	meta := attachmentMetadataEnvelope{
		Token:     binding.Token,
		SessionID: binding.SessionID,
		Filename:  binding.Filename,
		MIME:      binding.MIME,
		Size:      binding.Size,
		CreatedAt: binding.CreatedAt,
	}
	data, err := json.Marshal(meta)
	if err != nil {
		return err
	}
	token := sanitizePathSegment(binding.Token)
	metaPath := filepath.Join(bindDir, token+".json")
	tmpPath := metaPath + ".tmp"
	if err := os.WriteFile(tmpPath, data, 0o600); err != nil {
		os.Remove(tmpPath)
		return err
	}
	return os.Rename(tmpPath, metaPath)
}

func (p *OpencodeProxy) loadBindingMetadata(root, token string) (persistedAttachmentBinding, string, bool) {
	token = sanitizePathSegment(token)
	if token == "" || len(token) < 16 {
		return persistedAttachmentBinding{}, "", false
	}
	bindDir := attachmentBindingDir(root)
	metaPath := filepath.Join(bindDir, token+".json")
	data, err := os.ReadFile(metaPath)
	if err != nil {
		return persistedAttachmentBinding{}, "", false
	}
	var meta attachmentMetadataEnvelope
	if err := json.Unmarshal(data, &meta); err != nil {
		return persistedAttachmentBinding{}, "", false
	}
	if meta.Token != token || meta.SessionID == "" || meta.Filename == "" {
		return persistedAttachmentBinding{}, "", false
	}
	sanitizedSession := sanitizePathSegment(meta.SessionID)
	sessionDir := filepath.Join(root, sanitizedSession)
	sessionDirAbs, err := filepath.Abs(sessionDir)
	if err != nil {
		return persistedAttachmentBinding{}, "", false
	}
	filename := token[:16] + "-" + sanitizeAttachmentName(meta.Filename, extensionForMIME(meta.MIME))
	attPath := filepath.Join(sessionDirAbs, filename)
	attPathAbs, err := filepath.Abs(attPath)
	if err != nil {
		return persistedAttachmentBinding{}, "", false
	}
	if !pathWithin(sessionDirAbs, attPathAbs) {
		return persistedAttachmentBinding{}, "", false
	}
	rootAbs, err := filepath.Abs(root)
	if err != nil {
		return persistedAttachmentBinding{}, "", false
	}
	if !pathWithin(rootAbs, attPathAbs) {
		return persistedAttachmentBinding{}, "", false
	}
	rootResolved, err := filepath.EvalSymlinks(root)
	if err != nil {
		rootResolved = rootAbs
	}
	sessionDirResolved, err := filepath.EvalSymlinks(sessionDirAbs)
	if err != nil {
		sessionDirResolved = sessionDirAbs
	}
	info, err := os.Lstat(attPathAbs)
	if err != nil || !info.Mode().IsRegular() {
		os.Remove(metaPath)
		return persistedAttachmentBinding{}, "", false
	}
	resolved, err := filepath.EvalSymlinks(attPathAbs)
	if err != nil {
		os.Remove(metaPath)
		return persistedAttachmentBinding{}, "", false
	}
	resolvedAbs, err := filepath.Abs(resolved)
	if err != nil {
		return persistedAttachmentBinding{}, "", false
	}
	if !pathWithin(sessionDirResolved, resolvedAbs) || !pathWithin(rootResolved, resolvedAbs) {
		os.Remove(metaPath)
		return persistedAttachmentBinding{}, "", false
	}
	binding := persistedAttachmentBinding{
		Token:     meta.Token,
		SessionID: meta.SessionID,
		Filename:  meta.Filename,
		MIME:      meta.MIME,
		Size:      meta.Size,
		CreatedAt: meta.CreatedAt,
	}
	return binding, attPathAbs, true
}

func cleanupPendingFiles(binPath string) {
	if strings.Contains(binPath, ".pending") {
		_ = os.Remove(binPath)
		metaPath := strings.TrimSuffix(binPath, ".bin") + ".json"
		_ = os.Remove(metaPath)
	}
}

func (p *OpencodeProxy) attachmentBindingForToken(token string) (persistedAttachmentBinding, string, bool) {
	p.attachmentBindMu.Lock()
	binding, ok := p.attachmentBindings[token]
	p.attachmentBindMu.Unlock()
	if ok {
		root, err := p.attachmentRootDir()
		if err != nil {
			return persistedAttachmentBinding{}, "", false
		}
		sanitizedSession := sanitizePathSegment(binding.SessionID)
		path := filepath.Join(root, sanitizedSession, token[:16]+"-"+binding.Filename)
		absolute, err := filepath.Abs(path)
		if err != nil {
			return persistedAttachmentBinding{}, "", false
		}
		sessionDir, err := filepath.Abs(filepath.Join(root, sanitizedSession))
		if err != nil {
			return persistedAttachmentBinding{}, "", false
		}
		if !pathWithin(sessionDir, absolute) {
			return persistedAttachmentBinding{}, "", false
		}
		rootResolved, err := filepath.EvalSymlinks(root)
		if err != nil {
			rootResolved = root
		}
		sessionDirResolved, err := filepath.EvalSymlinks(sessionDir)
		if err != nil {
			sessionDirResolved = sessionDir
		}
		info, err := os.Lstat(absolute)
		if err != nil || !info.Mode().IsRegular() {
			p.attachmentBindMu.Lock()
			delete(p.attachmentBindings, token)
			p.attachmentBindMu.Unlock()
			removeBindingMetadata(root, token)
			return persistedAttachmentBinding{}, "", false
		}
		resolved, err := filepath.EvalSymlinks(absolute)
		if err != nil {
			return persistedAttachmentBinding{}, "", false
		}
		resolvedAbs, err := filepath.Abs(resolved)
		if err != nil {
			return persistedAttachmentBinding{}, "", false
		}
		if !pathWithin(sessionDirResolved, resolvedAbs) || !pathWithin(rootResolved, resolvedAbs) {
			return persistedAttachmentBinding{}, "", false
		}
		return binding, absolute, true
	}
	root, err := p.attachmentRootDir()
	if err != nil {
		return persistedAttachmentBinding{}, "", false
	}
	binding, path, found := p.loadBindingMetadata(root, token)
	if !found {
		return persistedAttachmentBinding{}, "", false
	}
	p.attachmentBindMu.Lock()
	if p.attachmentBindings == nil {
		p.attachmentBindings = make(map[string]persistedAttachmentBinding)
	}
	p.attachmentBindings[token] = binding
	p.attachmentBindMu.Unlock()
	return binding, path, true
}

func removeBindingMetadata(root, token string) {
	token = sanitizePathSegment(token)
	if token == "" {
		return
	}
	metaPath := filepath.Join(attachmentBindingDir(root), token+".json")
	os.Remove(metaPath)
}

func (p *OpencodeProxy) sessionForToken(token string) (string, bool) {
	binding, _, ok := p.attachmentBindingForToken(token)
	if !ok {
		return "", false
	}
	return binding.SessionID, true
}

func (p *OpencodeProxy) safeAttachmentPath(sessionID string, fileURL string, token string) (string, error) {
	if token != "" {
		binding, path, ok := p.attachmentBindingForToken(token)
		if !ok {
			return "", fmt.Errorf("attachment token not found")
		}
		if sessionID != "" {
			if binding.SessionID != sessionID {
				return "", fmt.Errorf("attachment session mismatch")
			}
		}
		return path, nil
	}
	if strings.TrimSpace(sessionID) == "" || strings.TrimSpace(fileURL) == "" {
		return "", fmt.Errorf("sessionId and url are required")
	}
	root := p.AttachmentDir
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
		return "image/png"
	}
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
		if strings.Contains(path, string(filepath.Separator)+".bindings"+string(filepath.Separator)) {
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
	cleanupOrphanedBindings(root, retention, now)
	removeEmptyAttachmentDirs(root)
}

// purgeSessionAttachments removes the session attachment directory and every
// binding metadata entry pointing at it. The session-id segment is sanitized
// the same way the upload path stores it, so the lookup matches what was
// written during upload. Errors from removing individual files are aggregated
// so a transient miss on one file does not block the rest of the cleanup.
func purgeSessionAttachments(root string, sessionID string) error {
	if root == "" || sessionID == "" {
		return nil
	}
	sanitized := sanitizePathSegment(sessionID)
	sessionDir := filepath.Join(root, sanitized)
	bindDir := attachmentBindingDir(root)
	removed := 0
	var errs []string
	entries, readDirErr := os.ReadDir(bindDir)
	if readDirErr != nil {
		if !os.IsNotExist(readDirErr) {
			errs = append(errs, fmt.Sprintf("read bindings dir: %v", readDirErr))
		}
	} else {
		for _, entry := range entries {
			if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
				continue
			}
			metaPath := filepath.Join(bindDir, entry.Name())
			data, err := os.ReadFile(metaPath)
			if err != nil {
				if !os.IsNotExist(err) {
					errs = append(errs, fmt.Sprintf("read binding %s: %v", entry.Name(), err))
				}
				continue
			}
			var meta attachmentMetadataEnvelope
			if unmarshalErr := json.Unmarshal(data, &meta); unmarshalErr != nil {
				errs = append(errs, fmt.Sprintf("parse binding %s: %v", entry.Name(), unmarshalErr))
				continue
			}
			if sanitizePathSegment(meta.SessionID) != sanitized {
				continue
			}
			if err := os.Remove(metaPath); err != nil && !os.IsNotExist(err) {
				errs = append(errs, err.Error())
				continue
			}
			removed++
		}
	}
	if err := os.RemoveAll(sessionDir); err != nil && !os.IsNotExist(err) {
		errs = append(errs, err.Error())
	}
	if len(errs) > 0 {
		return fmt.Errorf("purge session attachments: %s", strings.Join(errs, "; "))
	}
	_ = removed
	return nil
}

func cleanupOrphanedBindings(root string, retention time.Duration, now time.Time) {
	bindDir := attachmentBindingDir(root)
	entries, err := os.ReadDir(bindDir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		metaPath := filepath.Join(bindDir, entry.Name())
		info, err := entry.Info()
		if err != nil {
			continue
		}
		data, err := os.ReadFile(metaPath)
		if err != nil {
			_ = os.Remove(metaPath)
			continue
		}
		var meta attachmentMetadataEnvelope
		if err := json.Unmarshal(data, &meta); err != nil {
			_ = os.Remove(metaPath)
			continue
		}
		if retention > 0 && now.Sub(info.ModTime()) > retention {
			_ = os.Remove(metaPath)
			continue
		}
		if meta.Token == "" || meta.SessionID == "" {
			_ = os.Remove(metaPath)
			continue
		}
		sanitizedSession := sanitizePathSegment(meta.SessionID)
		filename := meta.Token[:16] + "-" + sanitizeAttachmentName(meta.Filename, extensionForMIME(meta.MIME))
		attPath := filepath.Join(root, sanitizedSession, filename)
		if _, err := os.Stat(attPath); err != nil {
			_ = os.Remove(metaPath)
		}
	}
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
		name = "attachment" + fallbackExt
	}
	if filepath.Ext(name) == "" && fallbackExt != "" {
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
	return allowedImageMIMEs[strings.ToLower(strings.TrimSpace(mime))]
}

func isAllowedDownloadMIME(mime string) bool {
	return allowedDownloadMIMEs[strings.ToLower(strings.TrimSpace(mime))]
}

func isAllowedAttachmentMIME(mime string) bool {
	mime = strings.ToLower(strings.TrimSpace(mime))
	return isAllowedImageMIME(mime) || isAllowedDownloadMIME(mime)
}

func validateAllowedAttachmentMIME(mime string, data []byte) error {
	mime = strings.ToLower(strings.TrimSpace(mime))
	if isBlockedMIME(mime) {
		return fmt.Errorf("active content type %s is not allowed", mime)
	}
	if contentLooksLikeActiveMarkup(data) {
		return fmt.Errorf("content appears to be active markup and is not allowed")
	}
	// strip charset and parameters for check
	base := strings.SplitN(mime, ";", 2)[0]
	base = strings.TrimSpace(base)
	if !isAllowedAttachmentMIME(base) && mime != "application/octet-stream" {
		return fmt.Errorf("content type %s is not allowed", mime)
	}
	return nil
}

func isBlockedMIME(mime string) bool {
	mime = strings.ToLower(strings.TrimSpace(mime))
	for _, prefix := range blockedMIMEPrefixes {
		if strings.HasPrefix(mime, prefix) {
			return true
		}
	}
	return false
}

func contentLooksLikeActiveMarkup(data []byte) bool {
	trimmed := strings.TrimSpace(string(data))
	if len(trimmed) == 0 {
		return false
	}
	lower := strings.ToLower(trimmed)
	for _, prefix := range []string{"<!doctype", "<html", "<head", "<body", "<script", "<svg", "<?xml", "<xml"} {
		if strings.HasPrefix(lower, prefix) {
			return true
		}
	}
	return false
}

func normalizeMIME(declared, detected string) string {
	detected = strings.ToLower(strings.TrimSpace(detected))
	declared = strings.ToLower(strings.TrimSpace(declared))
	if isAllowedImageMIME(detected) || isAllowedDownloadMIME(detected) {
		if declared == "" {
			return detected
		}
		if strings.HasPrefix(detected, "text/") && declared == "text/plain" {
			return "text/plain"
		}
		if isAllowedAttachmentMIME(declared) {
			return declared
		}
		return detected
	}
	return detected
}

func extensionForMIME(mime string) string {
	switch mime {
	case "image/jpeg":
		return ".jpg"
	case "image/webp":
		return ".webp"
	case "image/gif":
		return ".gif"
	case "application/pdf":
		return ".pdf"
	case "text/csv":
		return ".csv"
	case "application/json":
		return ".json"
	case "application/zip":
		return ".zip"
	case "text/plain":
		return ".txt"
	default:
		return ".png"
	}
}
