package cloud

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
	"go.uber.org/zap/zaptest/observer"
	"nhooyr.io/websocket"
	"nhooyr.io/websocket/wsjson"
)

func TestAgentDiagnosticAcceptedWithFixedFields(t *testing.T) {
	logs, restoreLogger := captureAgentDiagnosticLogs(t)
	defer restoreLogger()

	server, testServer, device, token := newAgentDiagnosticTestServer(t, protocol.BackendKindPi)
	conn := dialAgentDiagnosticTunnel(t, testServer.URL, device.ID, token, protocol.BackendKindPi, "1.4.2", "darwin")
	defer conn.Close(websocket.StatusNormalClosure, "")
	waitForTunnel(t, server, device.ID)

	occurredAt := time.Now().UTC().Format(time.RFC3339Nano)
	body := fmt.Sprintf(`{"type":"agent.diagnostic","body":{"schemaVersion":1,"sequence":7,"occurredAt":%q,"event":"pi.materialize","outcome":"failed","durationMs":12,"bridgeVersion":"0123456789abcdef","cacheHit":false,"errorCategory":"start_failed"}}`, occurredAt)
	writeAgentDiagnosticRaw(t, conn, body)
	entry := waitForObservedMessage(t, logs, "agent diagnostic", 1)[0]
	fields := entry.ContextMap()

	want := map[string]any{
		"deviceID":        device.ID,
		"backendKind":     "pi",
		"agentVersion":    "1.4.2",
		"agentPlatform":   "darwin",
		"schemaVersion":   int64(1),
		"sequence":        uint64(7),
		"agentOccurredAt": occurredAt,
		"event":           "pi.materialize",
		"outcome":         "failed",
		"durationMs":      int64(12),
		"bridgeVersion":   "0123456789abcdef",
		"cacheHit":        false,
		"errorCategory":   "start_failed",
	}
	if !reflect.DeepEqual(fields, want) {
		t.Fatalf("diagnostic fields = %#v, want %#v", fields, want)
	}
}

func TestAgentReadyStageTimeoutDiagnosticAcceptedWithFixedFields(t *testing.T) {
	logs, restoreLogger := captureAgentDiagnosticLogs(t)
	defer restoreLogger()

	server, testServer, device, token := newAgentDiagnosticTestServer(t, protocol.BackendKindPi)
	conn := dialAgentDiagnosticTunnel(t, testServer.URL, device.ID, token, protocol.BackendKindPi, "2.0.0", "windows")
	defer conn.Close(websocket.StatusNormalClosure, "")
	waitForTunnel(t, server, device.ID)

	occurredAt := time.Now().UTC().Format(time.RFC3339Nano)
	body := fmt.Sprintf(`{"type":"agent.diagnostic","body":{"schemaVersion":2,"sequence":9,"occurredAt":%q,"event":"pi.ready_stage","outcome":"timed_out","readyStage":"sdk_import","durationMs":45000,"errorCategory":"ready_timeout"}}`, occurredAt)
	writeAgentDiagnosticRaw(t, conn, body)
	fields := waitForObservedMessage(t, logs, "agent diagnostic", 1)[0].ContextMap()
	want := map[string]any{
		"deviceID":        device.ID,
		"backendKind":     "pi",
		"agentVersion":    "2.0.0",
		"agentPlatform":   "windows",
		"schemaVersion":   int64(2),
		"sequence":        uint64(9),
		"agentOccurredAt": occurredAt,
		"event":           "pi.ready_stage",
		"outcome":         "timed_out",
		"readyStage":      "sdk_import",
		"durationMs":      int64(45000),
		"errorCategory":   "ready_timeout",
	}
	if !reflect.DeepEqual(fields, want) {
		t.Fatalf("ready-stage fields = %#v, want %#v", fields, want)
	}
}

func TestAgentSensitiveToolDiagnosticUsesCanonicalSessionID(t *testing.T) {
	logs, restoreLogger := captureAgentDiagnosticLogs(t)
	defer restoreLogger()

	server, testServer, device, token := newAgentDiagnosticTestServer(t, protocol.BackendKindPi)
	conn := dialAgentDiagnosticTunnel(t, testServer.URL, device.ID, token, protocol.BackendKindPi, "2.1.0", "windows")
	defer conn.Close(websocket.StatusNormalClosure, "")
	waitForTunnel(t, server, device.ID)

	occurredAt := time.Now().UTC().Format(time.RFC3339Nano)
	body := fmt.Sprintf(`{"type":"agent.diagnostic","body":{"schemaVersion":3,"sequence":10,"occurredAt":%q,"event":"pi.tool","outcome":"failed","durationMs":20,"errorCategory":"failed","nativeSessionId":"native_1","cwd":"/work/project","tool":"bash","input":%q,"output":"compiler output","errorCode":"tool_failed","errorDetail":"exit status 1"}}`, occurredAt, `{"command":"make test"}`)
	if _, err := decodeAgentDiagnosticEnvelope([]byte(body)); err != nil {
		t.Fatalf("sensitive diagnostic fixture invalid: %v", err)
	}
	writeAgentDiagnosticRaw(t, conn, body)
	fields := waitForObservedMessage(t, logs, "agent sensitive diagnostic", 1)[0].ContextMap()
	if fields["sessionID"] != PiSessionID(device.ID, "/work/project", "native_1", server.resources.hmacSecret) {
		t.Fatalf("canonical session ID = %v", fields["sessionID"])
	}
	if fields["sensitive"] != true || fields["input"] != `{"command":"make test"}` || fields["output"] != "compiler output" || fields["errorDetail"] != "exit status 1" {
		t.Fatalf("sensitive diagnostic fields = %#v", fields)
	}
	if _, exists := fields["cwd"]; exists {
		t.Fatal("raw cwd was logged separately")
	}
	if _, exists := fields["nativeSessionId"]; exists {
		t.Fatal("native session ID was logged separately")
	}
}

func TestAgentDiagnosticEnvelopeSizeBound(t *testing.T) {
	if _, err := decodeAgentDiagnosticEnvelope([]byte(strings.Repeat(" ", protocol.MaxAgentDiagnosticEnvelopeBytes+1))); err == nil {
		t.Fatal("oversized diagnostic envelope was accepted")
	}
}

func TestAgentDiagnosticMalformedEnvelopeDoesNotDisconnectOrLogBody(t *testing.T) {
	logs, restoreLogger := captureAgentDiagnosticLogs(t)
	defer restoreLogger()

	server, testServer, device, token := newAgentDiagnosticTestServer(t, protocol.BackendKindPi)
	conn := dialAgentDiagnosticTunnel(t, testServer.URL, device.ID, token, protocol.BackendKindPi, "1.0.0", "linux")
	defer conn.Close(websocket.StatusNormalClosure, "")
	waitForTunnel(t, server, device.ID)

	const secret = "TOP_SECRET_PROMPT_VALUE"
	occurredAt := time.Now().UTC().Format(time.RFC3339Nano)
	writeAgentDiagnosticRaw(t, conn, fmt.Sprintf(`{"type":"agent.diagnostic","id":"forbidden","body":{"schemaVersion":1,"sequence":1,"occurredAt":%q,"event":"pi.process_start","outcome":"started"}}`, occurredAt))
	writeAgentDiagnosticRaw(t, conn, fmt.Sprintf(`{"type":"agent.diagnostic","body":{"schemaVersion":1,"sequence":2,"occurredAt":%q,"event":"pi.process_start","outcome":"started","message":%q}}`, occurredAt, secret))

	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	if err := wsjson.Write(ctx, conn, protocol.Envelope{ID: "still-alive", Type: protocol.MessageTypeHeartbeat}); err != nil {
		t.Fatalf("write heartbeat: %v", err)
	}
	var response protocol.Envelope
	if err := wsjson.Read(ctx, conn, &response); err != nil {
		t.Fatalf("read heartbeat after rejected diagnostics: %v", err)
	}
	if response.Type != protocol.MessageTypeHeartbeatAck || response.ID != "still-alive" {
		t.Fatalf("unexpected heartbeat response: %#v", response)
	}

	waitForObservedMessage(t, logs, "agent diagnostic rejected", 1)
	for _, entry := range logs.All() {
		serialized := entry.Message + fmt.Sprintf("%v", entry.ContextMap()) + entry.Stack
		if strings.Contains(serialized, secret) {
			t.Fatalf("sensitive diagnostic body appeared in logs: %s", serialized)
		}
	}
}

func TestAgentDiagnosticRateLimitKeepsTunnelAlive(t *testing.T) {
	logs, restoreLogger := captureAgentDiagnosticLogs(t)
	defer restoreLogger()

	server, testServer, device, token := newAgentDiagnosticTestServer(t, protocol.BackendKindPi)
	conn := dialAgentDiagnosticTunnel(t, testServer.URL, device.ID, token, protocol.BackendKindPi, "", "")
	defer conn.Close(websocket.StatusNormalClosure, "")
	waitForTunnel(t, server, device.ID)

	for sequence := 1; sequence <= 21; sequence++ {
		writeAgentDiagnosticRaw(t, conn, fmt.Sprintf(`{"type":"agent.diagnostic","body":{"schemaVersion":1,"sequence":%d,"occurredAt":%q,"event":"pi.process_start","outcome":"started"}}`, sequence, time.Now().UTC().Format(time.RFC3339Nano)))
	}
	waitForObservedMessage(t, logs, "agent diagnostic", 20)
	rejected := waitForObservedMessage(t, logs, "agent diagnostic rejected", 1)
	if got := rejected[0].ContextMap()["reason"]; got != "rate_limited" {
		t.Fatalf("rejection reason = %v, want rate_limited", got)
	}

	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	if err := wsjson.Write(ctx, conn, protocol.Envelope{ID: "rate-alive", Type: protocol.MessageTypeHeartbeat}); err != nil {
		t.Fatalf("write heartbeat: %v", err)
	}
	var response protocol.Envelope
	if err := wsjson.Read(ctx, conn, &response); err != nil || response.ID != "rate-alive" {
		t.Fatalf("tunnel did not survive rate limiting: response=%#v err=%v", response, err)
	}
}

func TestAgentDiagnosticTimestampBoundKeepsTunnelAlive(t *testing.T) {
	logs, restoreLogger := captureAgentDiagnosticLogs(t)
	defer restoreLogger()

	server, testServer, device, token := newAgentDiagnosticTestServer(t, protocol.BackendKindPi)
	conn := dialAgentDiagnosticTunnel(t, testServer.URL, device.ID, token, protocol.BackendKindPi, "1.0.0", "linux")
	defer conn.Close(websocket.StatusNormalClosure, "")
	waitForTunnel(t, server, device.ID)
	stale := time.Now().Add(-agentDiagnosticMaxAge - time.Minute).UTC().Format(time.RFC3339Nano)
	writeAgentDiagnosticRaw(t, conn, fmt.Sprintf(`{"type":"agent.diagnostic","body":{"schemaVersion":1,"sequence":1,"occurredAt":%q,"event":"pi.process_start","outcome":"started"}}`, stale))
	rejected := waitForObservedMessage(t, logs, "agent diagnostic rejected", 1)
	if got := rejected[0].ContextMap()["reason"]; got != "invalid_time" {
		t.Fatalf("rejection reason = %v, want invalid_time", got)
	}

	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	if err := wsjson.Write(ctx, conn, protocol.Envelope{ID: "time-alive", Type: protocol.MessageTypeHeartbeat}); err != nil {
		t.Fatalf("write heartbeat: %v", err)
	}
	var response protocol.Envelope
	if err := wsjson.Read(ctx, conn, &response); err != nil || response.ID != "time-alive" {
		t.Fatalf("tunnel did not survive invalid diagnostic time: response=%#v err=%v", response, err)
	}
}

func TestAgentDiagnosticLimiterIsConnectionScoped(t *testing.T) {
	first := newAgentDiagnosticLimits()
	second := newAgentDiagnosticLimits()
	for range 20 {
		if !first.events.Allow() {
			t.Fatal("initial diagnostic burst was rejected")
		}
	}
	if !second.events.Allow() {
		t.Fatal("new connection did not receive its own diagnostic burst")
	}
}

func TestAgentTunnelIdentityHeaders(t *testing.T) {
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	opencode, opencodeToken, err := server.devices.createWithBackendKind("", "legacy", string(protocol.BackendKindOpencode))
	if err != nil {
		t.Fatalf("create legacy device: %v", err)
	}
	piDevice, piToken, err := server.devices.createWithBackendKind("", "pi", string(protocol.BackendKindPi))
	if err != nil {
		t.Fatalf("create pi device: %v", err)
	}
	testServer := httptest.NewServer(server.Handler())
	defer testServer.Close()

	legacy := dialAgentDiagnosticTunnel(t, testServer.URL, opencode.ID, opencodeToken, "", "", "")
	legacy.Close(websocket.StatusNormalClosure, "")

	for name, values := range map[string][2]string{
		"long version":     {strings.Repeat("v", 65), "linux"},
		"invalid platform": {"1.0.0", "freebsd"},
	} {
		t.Run(name, func(t *testing.T) {
			version, platform := values[0], values[1]
			ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
			defer cancel()
			url := "ws" + strings.TrimPrefix(testServer.URL, "http") + "/agent/connect?deviceId=" + piDevice.ID + "&backendKind=pi"
			headers := http.Header{"Authorization": []string{"Bearer " + piToken}}
			headers.Set(agentVersionHeader, version)
			headers.Set(agentPlatformHeader, platform)
			conn, response, err := websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: headers})
			if conn != nil {
				conn.CloseNow()
			}
			if err == nil || response == nil || response.StatusCode != http.StatusBadRequest {
				t.Fatalf("dial result err=%v response=%v, want HTTP 400", err, response)
			}
		})
	}
}

func TestAgentTunnelIdentityHeaderValidation(t *testing.T) {
	for name, values := range map[string]struct {
		version  string
		platform string
	}{
		"delete control": {version: "1.0\x7f", platform: "linux"},
		"non ASCII":      {version: "v1-é", platform: "darwin"},
		"platform case":  {version: "1.0", platform: "Linux"},
		"free form":      {version: "private prompt", platform: "linux"},
	} {
		t.Run(name, func(t *testing.T) {
			header := http.Header{}
			header.Set(agentVersionHeader, values.version)
			header.Set(agentPlatformHeader, values.platform)
			if _, _, err := validateAgentIdentityHeaders(header); err == nil {
				t.Fatal("expected invalid identity headers")
			}
		})
	}
	for _, version := range []string{"99a92f7", "20260820_201234_99a92f7"} {
		header := http.Header{}
		header.Set(agentVersionHeader, version)
		header.Set(agentPlatformHeader, "linux")
		if _, _, err := validateAgentIdentityHeaders(header); err != nil {
			t.Fatalf("release version %q rejected: %v", version, err)
		}
	}
	header := http.Header{}
	header.Add(agentVersionHeader, "1.0.0")
	header.Add(agentVersionHeader, "2.0.0")
	if _, _, err := validateAgentIdentityHeaders(header); err == nil {
		t.Fatal("expected duplicate identity header rejection")
	}
}

func TestAgentTunnelLifecycleLogsUseAuthenticatedMetadata(t *testing.T) {
	logs, restoreLogger := captureAgentDiagnosticLogs(t)
	defer restoreLogger()

	_, testServer, device, token := newAgentDiagnosticTestServer(t, protocol.BackendKindPi)
	first := dialAgentDiagnosticTunnel(t, testServer.URL, device.ID, token, protocol.BackendKindPi, "1.0.0", "darwin")
	waitForObservedMessage(t, logs, "agent tunnel connected", 1)
	second := dialAgentDiagnosticTunnel(t, testServer.URL, device.ID, token, protocol.BackendKindPi, "2.0.0", "linux")
	defer second.Close(websocket.StatusNormalClosure, "")

	replaced := waitForObservedMessage(t, logs, "agent tunnel replaced", 1)[0].ContextMap()
	if replaced["deviceID"] != device.ID || replaced["backendKind"] != "pi" || replaced["agentVersion"] != "1.0.0" || replaced["agentPlatform"] != "darwin" || replaced["disconnectCategory"] != agentTunnelDisconnectReplaced {
		t.Fatalf("replacement fields = %#v", replaced)
	}
	if _, ok := replaced["durationMs"].(int64); !ok {
		t.Fatalf("replacement durationMs = %#v", replaced["durationMs"])
	}

	_ = first.Close(websocket.StatusNormalClosure, "")
	_ = second.Close(websocket.StatusNormalClosure, "")
	disconnected := waitForObservedMessage(t, logs, "agent tunnel disconnected", 1)
	foundCurrent := false
	for _, entry := range disconnected {
		fields := entry.ContextMap()
		if fields["agentVersion"] == "2.0.0" {
			foundCurrent = fields["deviceID"] == device.ID && fields["agentPlatform"] == "linux" && fields["disconnectCategory"] == agentTunnelDisconnectClosed
		}
	}
	if !foundCurrent {
		t.Fatalf("current disconnect metadata missing from %#v", disconnected)
	}
}

func TestAgentDiagnosticRejectedForNonPiBackend(t *testing.T) {
	logs, restoreLogger := captureAgentDiagnosticLogs(t)
	defer restoreLogger()

	server, testServer, device, token := newAgentDiagnosticTestServer(t, protocol.BackendKindOpencode)
	conn := dialAgentDiagnosticTunnel(t, testServer.URL, device.ID, token, "", "", "")
	defer conn.Close(websocket.StatusNormalClosure, "")
	waitForTunnel(t, server, device.ID)
	writeAgentDiagnosticRaw(t, conn, fmt.Sprintf(`{"type":"agent.diagnostic","body":{"schemaVersion":1,"sequence":1,"occurredAt":%q,"event":"pi.process_start","outcome":"started"}}`, time.Now().UTC().Format(time.RFC3339Nano)))
	rejected := waitForObservedMessage(t, logs, "agent diagnostic rejected", 1)
	if got := rejected[0].ContextMap()["reason"]; got != "unsupported_backend" {
		t.Fatalf("rejection reason = %v, want unsupported_backend", got)
	}
}

func captureAgentDiagnosticLogs(t *testing.T) (*observer.ObservedLogs, func()) {
	t.Helper()
	core, logs := observer.New(zap.DebugLevel)
	previous := zap.L()
	zap.ReplaceGlobals(zap.New(core))
	return logs, func() { zap.ReplaceGlobals(previous) }
}

func newAgentDiagnosticTestServer(t *testing.T, backendKind protocol.BackendKind) (*Server, *httptest.Server, *Device, string) {
	t.Helper()
	server := newTestCloudServer(t, Config{Username: "admin", Password: "secret"})
	device, token, err := server.devices.createWithBackendKind("", "diagnostic-agent", string(backendKind))
	if err != nil {
		t.Fatalf("create device: %v", err)
	}
	testServer := httptest.NewServer(server.Handler())
	t.Cleanup(testServer.Close)
	return server, testServer, device, token
}

func dialAgentDiagnosticTunnel(t *testing.T, serverURL, deviceID, token string, backendKind protocol.BackendKind, version, platform string) *websocket.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	url := "ws" + strings.TrimPrefix(serverURL, "http") + "/agent/connect?deviceId=" + deviceID
	if backendKind != "" {
		url += "&backendKind=" + string(backendKind)
	}
	headers := http.Header{"Authorization": []string{"Bearer " + token}}
	if version != "" {
		headers.Set(agentVersionHeader, version)
	}
	if platform != "" {
		headers.Set(agentPlatformHeader, platform)
	}
	conn, _, err := websocket.Dial(ctx, url, &websocket.DialOptions{HTTPHeader: headers})
	if err != nil {
		t.Fatalf("dial agent tunnel: %v", err)
	}
	return conn
}

func writeAgentDiagnosticRaw(t *testing.T, conn *websocket.Conn, body string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	if err := conn.Write(ctx, websocket.MessageText, []byte(body)); err != nil {
		t.Fatalf("write diagnostic: %v", err)
	}
}

func waitForObservedMessage(t *testing.T, logs *observer.ObservedLogs, message string, count int) []observer.LoggedEntry {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		entries := logs.FilterMessage(message).All()
		if len(entries) >= count {
			return entries
		}
		time.Sleep(10 * time.Millisecond)
	}
	entries := logs.FilterMessage(message).All()
	messages := make([]string, 0, len(logs.All()))
	for _, entry := range logs.All() {
		messages = append(messages, entry.Message)
	}
	sort.Strings(messages)
	t.Fatalf("observed %d %q logs, want %d; all messages: %v", len(entries), message, count, messages)
	return nil
}
