package cloud

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"code-mirror/packages/protocol"
)

func TestDeviceOpencodeRejectsDeniedRequestBeforeTunnel(t *testing.T) {
	server := NewServer(Config{Addr: ":0", Username: "admin", Password: "secret"})
	cookie := login(t, server)

	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/devices/dev_missing/opencode", bytes.NewBufferString(`{"method":"POST","path":"/session/ses_123/shell"}`))
	request.AddCookie(cookie)
	server.Handler().ServeHTTP(recorder, request)

	if recorder.Code != http.StatusForbidden {
		t.Fatalf("expected status %d, got %d", http.StatusForbidden, recorder.Code)
	}
}

func TestWriteOpencodeRPCResponseUsesJSONByDefault(t *testing.T) {
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/devices/dev_1/opencode", nil)

	writeOpencodeRPCResponse(recorder, request, protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ok":true}`), Headers: map[string]string{"X-Next-Cursor": "cur_next"}})

	if recorder.Code != http.StatusOK {
		t.Fatalf("expected status %d, got %d", http.StatusOK, recorder.Code)
	}
	if contentType := recorder.Header().Get("Content-Type"); contentType != "application/json" {
		t.Fatalf("expected JSON content type, got %q", contentType)
	}
	var envelope protocol.Envelope
	if err := json.Unmarshal(recorder.Body.Bytes(), &envelope); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if !envelope.OK || string(envelope.Body) != `{"ok":true}` || envelope.Headers["X-Next-Cursor"] != "cur_next" {
		t.Fatalf("unexpected envelope %#v", envelope)
	}
}

func TestWriteOpencodeRPCResponseUsesGzipBinaryWhenAccepted(t *testing.T) {
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/api/devices/dev_1/opencode", nil)
	request.Header.Set("Accept", opencodeGzipJSONContentType)

	writeOpencodeRPCResponse(recorder, request, protocol.Envelope{OK: true, Status: http.StatusOK, Body: []byte(`{"ok":true}`), Headers: map[string]string{"X-Next-Cursor": "cur_next"}})

	if recorder.Code != http.StatusOK {
		t.Fatalf("expected status %d, got %d", http.StatusOK, recorder.Code)
	}
	if contentType := recorder.Header().Get("Content-Type"); contentType != opencodeGzipJSONContentType {
		t.Fatalf("expected gzip json content type, got %q", contentType)
	}
	reader, err := gzip.NewReader(bytes.NewReader(recorder.Body.Bytes()))
	if err != nil {
		t.Fatalf("open gzip response: %v", err)
	}
	data, err := io.ReadAll(reader)
	_ = reader.Close()
	if err != nil {
		t.Fatalf("read gzip response: %v", err)
	}
	var envelope protocol.Envelope
	if err := json.Unmarshal(data, &envelope); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if !envelope.OK || string(envelope.Body) != `{"ok":true}` || envelope.Headers["X-Next-Cursor"] != "cur_next" {
		t.Fatalf("unexpected envelope %#v", envelope)
	}
}
