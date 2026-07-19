package agent

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"code-mirror/packages/protocol"
)

func TestIsWorkspaceAllowed(t *testing.T) {
	roots := []string{"/tmp/test-workspace"}
	cases := []struct {
		path     string
		expected bool
	}{
		{"/tmp/test-workspace/file.txt", true},
		{"/tmp/test-workspace/sub/file.txt", true},
		{"/tmp/test-workspace", true},
		{"/tmp/other/file.txt", false},
		{"/tmp/test-workspace-other/file.txt", false},
		{"/etc/passwd", false},
	}
	for _, c := range cases {
		got := isPathInRoots(roots, c.path)
		if got != c.expected {
			t.Errorf("isPathInRoots(%q) = %v, want %v", c.path, got, c.expected)
		}
	}
}

func isPathInRoots(roots []string, path string) bool {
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

func TestMIMEValidation(t *testing.T) {
	cases := []struct {
		filename string
		content  []byte
		allowed  bool
	}{
		{"test.png", []byte("\x89PNG\r\n\x1a\n"), true},
		{"test.jpg", []byte("\xff\xd8\xff\xe0"), true},
		{"test.gif", []byte("GIF89a"), true},
		{"test.webp", []byte("RIFF\x24\x00\x00\x00WEBPVP8 "), true},
		{"test.pdf", []byte("%PDF-1.4"), true},
		{"test.json", []byte(`{"key":"value"}`), true},
		{"test.csv", []byte("a,b,c\n1,2,3\n"), true},
		{"test.zip", []byte("PK\x03\x04"), true},
		{"test.txt", []byte("hello world"), true},
		{"test.html", []byte("<html><body>hi</body></html>"), false},
		{"test.svg", []byte("<svg xmlns='http://www.w3.org/2000/svg'></svg>"), false},
		{"test.js", []byte("alert('xss')"), true},
		{"test.xml", []byte("<?xml version='1.0'?><root/>"), false},
	}
	for _, c := range cases {
		detected := http.DetectContentType(c.content)
		err := validateAllowedAttachmentMIME(detected, c.content)
		got := err == nil
		if got != c.allowed {
			t.Errorf("%s (%s): allowed=%v, want %v (err=%v)", c.filename, detected, got, c.allowed, err)
		}
	}
}

func TestSanitizeAttachmentName(t *testing.T) {
	cases := []struct {
		input    string
		ext      string
		expected string
	}{
		{"../etc/passwd", ".txt", "passwd.txt"},
		{"my file (1).png", ".png", "my_file_1_.png"},
		{"../../../", ".bin", "attachment.bin"},
		{"normal.pdf", ".pdf", "normal.pdf"},
		{"", ".png", "attachment.png"},
		{"../../.bashrc", ".txt", "bashrc.txt"},
	}
	for _, c := range cases {
		got := sanitizeAttachmentName(c.input, c.ext)
		if got != c.expected {
			t.Errorf("sanitizeAttachmentName(%q, %q) = %q, want %q", c.input, c.ext, got, c.expected)
		}
		if strings.Contains(got, "/") || strings.Contains(got, "..") {
			t.Errorf("sanitized name contains unsafe chars: %q", got)
		}
	}
}

func TestPathWithin(t *testing.T) {
	root := "/tmp/attachments"
	cases := []struct {
		path     string
		expected bool
	}{
		{"/tmp/attachments/session1/abc.png", true},
		{"/tmp/attachments/../etc/passwd", false},
		{"/tmp/attachments/../../etc/passwd", false},
		{"/etc/passwd", false},
		{"/tmp/other/abc.png", false},
	}
	for _, c := range cases {
		got := pathWithin(root, c.path)
		if got != c.expected {
			t.Errorf("pathWithin(%q, %q) = %v, want %v", root, c.path, got, c.expected)
		}
	}
}

func TestMaxAttachmentSize(t *testing.T) {
	if maxAttachmentBytes != 8<<20 {
		t.Errorf("maxAttachmentBytes = %d, want %d", maxAttachmentBytes, 8<<20)
	}
}

func TestAttachmentTokenFormat(t *testing.T) {
	token, err := attachmentToken()
	if err != nil {
		t.Fatal(err)
	}
	if len(token) != 32 {
		t.Errorf("token length = %d, want 32", len(token))
	}
	for _, ch := range token {
		if !((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f')) {
			t.Errorf("token contains invalid char: %c", ch)
		}
	}
}

func TestSymlinkEscape(t *testing.T) {
	tmpDir := t.TempDir()
	workspaceDir := filepath.Join(tmpDir, "workspace")
	outsideDir := filepath.Join(tmpDir, "outside")
	os.MkdirAll(workspaceDir, 0o755)
	os.MkdirAll(outsideDir, 0o755)
	targetPath := filepath.Join(outsideDir, "secret.txt")
	os.WriteFile(targetPath, []byte("secret"), 0o644)
	symlinkPath := filepath.Join(workspaceDir, "link.txt")
	if err := os.Symlink(targetPath, symlinkPath); err != nil {
		t.Skipf("symlink not supported: %v", err)
	}
	resolved, err := filepath.EvalSymlinks(symlinkPath)
	if err != nil {
		t.Fatal(err)
	}
	if isPathInRoots([]string{workspaceDir}, resolved) {
		t.Errorf("symlink escape was allowed: %q resolved to %q", symlinkPath, resolved)
	}
}

func TestDurableBindingSurvivesRestart(t *testing.T) {
	root := t.TempDir()
	sessionID := "ses_abc123"

	proxy1 := &OpencodeProxy{AttachmentDir: root}

	token := hexTokenForTest(t)
	_ = writePendingAttachmentForTest(t, proxy1.attachmentStore(), token, "test.txt", "text/plain", 11, []byte("hello world"))

	if err := proxy1.bindTokenToSession(token, sessionID); err != nil {
		t.Fatalf("bindTokenToSession failed: %v", err)
	}

	proxy1.attachmentBindMu.Lock()
	proxy1.attachmentBindings = nil
	proxy1.attachmentBindMu.Unlock()

	proxy2 := &OpencodeProxy{AttachmentDir: root}

	binding, path, found := proxy2.attachmentBindingForToken(token)
	if !found {
		t.Fatal("expected binding to be found from disk after restart")
	}
	if binding.SessionID != sessionID {
		t.Errorf("SessionID = %q, want %q", binding.SessionID, sessionID)
	}
	if binding.Filename != "test.txt" {
		t.Errorf("Filename = %q, want %q", binding.Filename, "test.txt")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read attached file: %v", err)
	}
	if string(data) != "hello world" {
		t.Errorf("file content = %q, want %q", string(data), "hello world")
	}
}

func TestDurableBindingRejectsMismatchedSession(t *testing.T) {
	root := t.TempDir()

	proxy1 := &OpencodeProxy{AttachmentDir: root}
	token := hexTokenForTest(t)
	_ = writePendingAttachmentForTest(t, proxy1.attachmentStore(), token, "doc.pdf", "application/pdf", 5, []byte("%PDF-"))
	if err := proxy1.bindTokenToSession(token, "ses_correct"); err != nil {
		t.Fatalf("bindTokenToSession: %v", err)
	}

	proxy2 := &OpencodeProxy{AttachmentDir: root}
	_, err := proxy2.safeAttachmentPath("ses_wrong", "", token)
	if err == nil {
		t.Fatal("expected session mismatch error, got nil")
	}
	if !strings.Contains(err.Error(), "session mismatch") {
		t.Errorf("expected session mismatch error, got: %v", err)
	}
}

func TestDurableBindingRejectsTamperedMetadata(t *testing.T) {
	root := t.TempDir()

	proxy1 := &OpencodeProxy{AttachmentDir: root}
	token := hexTokenForTest(t)
	_ = writePendingAttachmentForTest(t, proxy1.attachmentStore(), token, "report.pdf", "application/pdf", 5, []byte("%PDF-"))
	if err := proxy1.bindTokenToSession(token, "ses_original"); err != nil {
		t.Fatalf("bindTokenToSession: %v", err)
	}

	proxy1.attachmentBindMu.Lock()
	proxy1.attachmentBindings = nil
	proxy1.attachmentBindMu.Unlock()

	metaPath := filepath.Join(attachmentBindingDir(root), token+".json")
	metaBytes, err := os.ReadFile(metaPath)
	if err != nil {
		t.Fatalf("read metadata: %v", err)
	}
	var meta map[string]any
	if err := json.Unmarshal(metaBytes, &meta); err != nil {
		t.Fatalf("unmarshal metadata: %v", err)
	}
	meta["sessionId"] = "ses_evil"
	metaBytes, _ = json.Marshal(meta)
	if err := os.WriteFile(metaPath, metaBytes, 0o600); err != nil {
		t.Fatalf("tamper metadata: %v", err)
	}

	proxy2 := &OpencodeProxy{AttachmentDir: root}
	_, _, found := proxy2.attachmentBindingForToken(token)
	if found {
		t.Fatal("expected tampered metadata to be rejected")
	}
}

func TestDurableBindingRejectsMissingFile(t *testing.T) {
	root := t.TempDir()

	proxy1 := &OpencodeProxy{AttachmentDir: root}
	token := hexTokenForTest(t)
	_ = writePendingAttachmentForTest(t, proxy1.attachmentStore(), token, "data.csv", "text/csv", 5, []byte("a,b,c"))
	if err := proxy1.bindTokenToSession(token, "ses_data"); err != nil {
		t.Fatalf("bindTokenToSession: %v", err)
	}

	attPath := filepath.Join(root, "ses_data", token[:16]+"-data.csv")
	if err := os.Remove(attPath); err != nil {
		t.Fatalf("remove attachment file: %v", err)
	}

	proxy1.attachmentBindMu.Lock()
	proxy1.attachmentBindings = nil
	proxy1.attachmentBindMu.Unlock()

	proxy2 := &OpencodeProxy{AttachmentDir: root}
	_, _, found := proxy2.attachmentBindingForToken(token)
	if found {
		t.Fatal("expected missing file to cause binding lookup to fail")
	}

	if _, err := os.Stat(filepath.Join(attachmentBindingDir(root), token+".json")); !os.IsNotExist(err) {
		t.Error("expected orphaned metadata to be cleaned up")
	}
}

func TestDurableBindingPathContainmentEnforced(t *testing.T) {
	root := t.TempDir()

	proxy1 := &OpencodeProxy{AttachmentDir: root}
	token := hexTokenForTest(t)
	_ = writePendingAttachmentForTest(t, proxy1.attachmentStore(), token, "safe.txt", "text/plain", 4, []byte("safe"))
	if err := proxy1.bindTokenToSession(token, "ses_safe"); err != nil {
		t.Fatalf("bindTokenToSession: %v", err)
	}

	proxy1.attachmentBindMu.Lock()
	proxy1.attachmentBindings = nil
	proxy1.attachmentBindMu.Unlock()

	metaPath := filepath.Join(attachmentBindingDir(root), token+".json")
	metaBytes, _ := os.ReadFile(metaPath)
	var meta attachmentMetadataEnvelope
	json.Unmarshal(metaBytes, &meta)

	meta.Filename = "../../../etc/passwd"
	metaBytes, _ = json.Marshal(meta)
	os.WriteFile(metaPath, metaBytes, 0o600)

	proxy2 := &OpencodeProxy{AttachmentDir: root}
	_, _, found := proxy2.attachmentBindingForToken(token)
	if found {
		t.Fatal("expected path escape in metadata filename to be rejected")
	}
}

func TestCleanupRemovesOrphanedBindingMetadata(t *testing.T) {
	root := t.TempDir()

	proxy := &OpencodeProxy{AttachmentDir: root}
	token := hexTokenForTest(t)
	_ = writePendingAttachmentForTest(t, proxy.attachmentStore(), token, "old.pdf", "application/pdf", 5, []byte("%PDF-"))
	if err := proxy.bindTokenToSession(token, "ses_old"); err != nil {
		t.Fatalf("bindTokenToSession: %v", err)
	}

	attPath := filepath.Join(root, "ses_old", token[:16]+"-old.pdf")
	oldTime := time.Now().Add(-40 * 24 * time.Hour)
	os.Chtimes(attPath, oldTime, oldTime)

	metaPath := filepath.Join(attachmentBindingDir(root), token+".json")
	os.Chtimes(metaPath, oldTime, oldTime)

	cleanupAttachments(root, 30*24*time.Hour, 0)

	if _, err := os.Stat(metaPath); !os.IsNotExist(err) {
		t.Error("expected expired metadata to be removed by cleanup")
	}
}

func TestDownloadViaDurableBindingAfterRestart(t *testing.T) {
	root := t.TempDir()

	proxy1 := &OpencodeProxy{AttachmentDir: root}
	token := hexTokenForTest(t)
	pngData := []byte("\x89PNG\r\n\x1a\n" + strings.Repeat("x", 32))
	_ = writePendingAttachmentForTest(t, proxy1.attachmentStore(), token, "img.png", "image/png", int64(len(pngData)), pngData)
	sessionID := "ses_img"
	if err := proxy1.bindTokenToSession(token, sessionID); err != nil {
		t.Fatalf("bindTokenToSession: %v", err)
	}

	proxy2 := &OpencodeProxy{AttachmentDir: root}
	reqBody, _ := json.Marshal(protocol.AttachmentDownloadRequest{SessionID: sessionID, Token: token})
	resp, err := proxy2.Handle(context.Background(), protocol.Envelope{
		Method: http.MethodPost,
		Path:   "/cm/attachments/download",
		Body:   reqBody,
	})
	if err != nil {
		t.Fatalf("download request failed: %v", err)
	}
	if !resp.OK {
		t.Fatalf("download response not OK: %s", resp.Error)
	}
	var dlResp protocol.AttachmentDownloadResponse
	if err := json.Unmarshal(resp.Body, &dlResp); err != nil {
		t.Fatalf("decode download: %v", err)
	}
	if dlResp.Name != "img.png" {
		t.Errorf("Name = %q, want img.png", dlResp.Name)
	}
	decoded, _ := base64.StdEncoding.DecodeString(dlResp.DataBase64)
	if string(decoded) != string(pngData) {
		t.Errorf("downloaded data mismatch")
	}
}

func TestDownloadRejectsMismatchedSession(t *testing.T) {
	root := t.TempDir()

	proxy := &OpencodeProxy{AttachmentDir: root}
	token := hexTokenForTest(t)
	pngData := []byte("\x89PNG\r\n\x1a\n" + strings.Repeat("x", 32))
	_ = writePendingAttachmentForTest(t, proxy.attachmentStore(), token, "img.png", "image/png", int64(len(pngData)), pngData)
	correctSession := "ses_correct"
	if err := proxy.bindTokenToSession(token, correctSession); err != nil {
		t.Fatalf("bindTokenToSession: %v", err)
	}

	reqBody, _ := json.Marshal(protocol.AttachmentDownloadRequest{SessionID: "ses_other", Token: token})
	resp, err := proxy.Handle(context.Background(), protocol.Envelope{
		Method: http.MethodPost,
		Path:   "/cm/attachments/download",
		Body:   reqBody,
	})
	if err != nil {
		t.Fatalf("download request failed: %v", err)
	}
	if resp.OK {
		t.Fatalf("expected download to be rejected for mismatched session, got OK")
	}
	if resp.Status != http.StatusNotFound {
		t.Errorf("expected status 404, got %d (error=%s)", resp.Status, resp.Error)
	}
}

func TestDownloadRejectsMissingSession(t *testing.T) {
	root := t.TempDir()

	proxy := &OpencodeProxy{AttachmentDir: root}
	token := hexTokenForTest(t)
	pngData := []byte("\x89PNG\r\n\x1a\n" + strings.Repeat("x", 32))
	_ = writePendingAttachmentForTest(t, proxy.attachmentStore(), token, "img.png", "image/png", int64(len(pngData)), pngData)
	if err := proxy.bindTokenToSession(token, "ses_x"); err != nil {
		t.Fatalf("bindTokenToSession: %v", err)
	}

	reqBody, _ := json.Marshal(protocol.AttachmentDownloadRequest{Token: token})
	resp, err := proxy.Handle(context.Background(), protocol.Envelope{
		Method: http.MethodPost,
		Path:   "/cm/attachments/download",
		Body:   reqBody,
	})
	if err != nil {
		t.Fatalf("download request failed: %v", err)
	}
	if resp.OK {
		t.Fatalf("expected download to be rejected without sessionId, got OK")
	}
	if resp.Status != http.StatusBadRequest {
		t.Errorf("expected status 400, got %d (error=%s)", resp.Status, resp.Error)
	}
}

func TestPreviewRejectsMismatchedSession(t *testing.T) {
	root := t.TempDir()

	proxy := &OpencodeProxy{AttachmentDir: root}
	token := hexTokenForTest(t)
	pngData := []byte("\x89PNG\r\n\x1a\n" + strings.Repeat("x", 32))
	_ = writePendingAttachmentForTest(t, proxy.attachmentStore(), token, "img.png", "image/png", int64(len(pngData)), pngData)
	correctSession := "ses_bound"
	if err := proxy.bindTokenToSession(token, correctSession); err != nil {
		t.Fatalf("bindTokenToSession: %v", err)
	}

	reqBody, _ := json.Marshal(protocol.AttachmentReadRequest{SessionID: "ses_evil", Token: token})
	resp, err := proxy.Handle(context.Background(), protocol.Envelope{
		Method: http.MethodPost,
		Path:   "/cm/attachments/read",
		Body:   reqBody,
	})
	if err != nil {
		t.Fatalf("read request failed: %v", err)
	}
	if resp.OK {
		t.Fatalf("expected preview to be rejected for mismatched session, got OK")
	}
	if resp.Status != http.StatusNotFound {
		t.Errorf("expected status 404, got %d (error=%s)", resp.Status, resp.Error)
	}
}

func TestBindFromQualifiedToolEventShape(t *testing.T) {
	root := t.TempDir()
	proxy := &OpencodeProxy{AttachmentDir: root}

	token := hexTokenForTest(t)
	pngData := []byte("\x89PNG\r\n\x1a\n" + strings.Repeat("x", 32))
	_ = writePendingAttachmentForTest(t, proxy.attachmentStore(), token, "img.png", "image/png", int64(len(pngData)), pngData)

	envelope := map[string]any{
		"type":     "code-mirror-attachment-v1",
		"token":    token,
		"filename": "img.png",
		"mime":     "image/png",
		"size":     len(pngData),
	}
	event := map[string]any{
		"type": "message.part.updated",
		"properties": map[string]any{
			"part": map[string]any{
				"type": "tool",
				"tool": "code-mirror_upload_local_file",
				"state": map[string]any{
					"status": "completed",
					"output": marshalString(t, envelope),
				},
			},
		},
	}
	sessionID := "ses_bound"
	proxy.bindAttachmentTokensFromEvent(marshalBytes(t, event), sessionID)

	boundSession, ok := proxy.sessionForToken(token)
	if !ok {
		t.Fatalf("expected token to be bound after qualified tool event")
	}
	if boundSession != sessionID {
		t.Errorf("bound session = %q, want %q", boundSession, sessionID)
	}
}

func hexTokenForTest(t *testing.T) string {
	t.Helper()
	tok, err := attachmentToken()
	if err != nil {
		t.Fatal(err)
	}
	return tok
}

func writePendingAttachmentForTest(t *testing.T, store *AttachmentStore, token, filename, mime string, size int64, data []byte) error {
	t.Helper()
	if err := os.MkdirAll(store.dir, 0o700); err != nil {
		return err
	}
	pendingDir := filepath.Join(store.dir, ".pending")
	if err := os.MkdirAll(pendingDir, 0o700); err != nil {
		return err
	}
	binPath := filepath.Join(pendingDir, token+".bin")
	metaPath := filepath.Join(pendingDir, token+".json")
	if err := os.WriteFile(binPath, data, 0o600); err != nil {
		return err
	}
	meta := map[string]any{
		"token":    token,
		"filename": filename,
		"mime":     mime,
		"size":     size,
	}
	metaBytes, _ := json.Marshal(meta)
	return os.WriteFile(metaPath, metaBytes, 0o600)
}
