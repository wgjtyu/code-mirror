package agent

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
	"go.uber.org/zap/zapcore"
	"go.uber.org/zap/zaptest/observer"
)

func TestDiagnosticEmitterSequenceAndOverflowAreNonblocking(t *testing.T) {
	core, logs := observer.New(zapcore.WarnLevel)
	emitter := NewDiagnosticEmitter(zap.New(core))
	for range diagnosticQueueCapacity {
		emitter.Emit(protocol.AgentDiagnostic{Event: protocol.AgentDiagnosticEventPiProcessStart, Outcome: protocol.AgentDiagnosticOutcomeStarted})
	}

	done := make(chan struct{})
	go func() {
		emitter.Emit(protocol.AgentDiagnostic{Event: protocol.AgentDiagnosticEventPiProcessStart, Outcome: protocol.AgentDiagnosticOutcomeStarted})
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("Emit blocked on a full queue")
	}

	for sequence := uint64(1); sequence <= diagnosticQueueCapacity; sequence++ {
		diagnostic, ok := emitter.next(t.Context())
		if !ok {
			t.Fatal("diagnostic queue closed")
		}
		emitter.processed()
		if diagnostic.SchemaVersion != protocol.AgentDiagnosticLegacySchemaVersion || diagnostic.Sequence != sequence {
			t.Fatalf("diagnostic stamp = schema %d sequence %d, want schema %d sequence %d", diagnostic.SchemaVersion, diagnostic.Sequence, protocol.AgentDiagnosticLegacySchemaVersion, sequence)
		}
		if _, err := time.Parse(time.RFC3339Nano, diagnostic.OccurredAt); err != nil {
			t.Fatalf("diagnostic occurredAt = %q: %v", diagnostic.OccurredAt, err)
		}
	}
	entries := logs.FilterMessage("agent diagnostic queue full; discarded").All()
	if len(entries) != 1 || entries[0].ContextMap()["dropCount"] != uint64(1) {
		t.Fatalf("drop warnings = %#v", entries)
	}
}

func TestDiagnosticEmitterRejectsInvalidWithoutLoggingBody(t *testing.T) {
	const sensitive = "SENSITIVE_DIAGNOSTIC_VALUE"
	core, logs := observer.New(zapcore.WarnLevel)
	emitter := NewDiagnosticEmitter(zap.New(core))
	version := "bad\n" + sensitive
	emitter.Emit(protocol.AgentDiagnostic{
		Event:           protocol.AgentDiagnosticEventPiReady,
		Outcome:         protocol.AgentDiagnosticOutcomeSucceeded,
		NodeVersion:     &version,
		SDKVersion:      &version,
		ProtocolVersion: &version,
	})

	if emitter.pending.Load() != 0 {
		t.Fatal("invalid diagnostic was queued")
	}
	entries := logs.FilterMessage("agent diagnostic invalid; discarded").All()
	if len(entries) != 1 || entries[0].ContextMap()["invalidCount"] != uint64(1) {
		t.Fatalf("invalid warnings = %#v", entries)
	}
	for _, entry := range logs.All() {
		if strings.Contains(entry.Message+fmt.Sprint(entry.ContextMap()), sensitive) {
			t.Fatal("invalid diagnostic body appeared in logs")
		}
	}
}

func TestDiagnosticEmitterUsesSchemaVersion2OnlyForReadyStages(t *testing.T) {
	emitter := NewDiagnosticEmitter(zap.NewNop())
	stage := protocol.AgentDiagnosticReadyStageSDKImport
	emitter.Emit(protocol.AgentDiagnostic{Event: protocol.AgentDiagnosticEventPiReadyStage, Outcome: protocol.AgentDiagnosticOutcomeStarted, ReadyStage: &stage})
	diagnostic, ok := emitter.next(t.Context())
	if !ok {
		t.Fatal("diagnostic queue closed")
	}
	emitter.processed()
	if diagnostic.SchemaVersion != protocol.AgentDiagnosticSchemaVersion {
		t.Fatalf("ready-stage schema = %d, want %d", diagnostic.SchemaVersion, protocol.AgentDiagnosticSchemaVersion)
	}
}

func TestSensitiveToolDiagnosticsRequireOptInAndUseSchemaVersion3(t *testing.T) {
	req := piToolRequest{SessionID: "native_1", CWD: "/work/project", Tool: protocol.PiApprovalToolBash, Input: piToolInput{Command: "printf secret"}}
	emitter := NewDiagnosticEmitter(zap.NewNop())
	disabled := NewPiRuntimeWithDiagnostics(Config{}, zap.NewNop(), emitter)
	disabled.emitSensitiveToolDiagnostic(req, "secret output", "tool_failed", "exit status 1", time.Now())
	if emitter.pending.Load() != 0 {
		t.Fatal("disabled sensitive logging queued a diagnostic")
	}

	enabled := NewPiRuntimeWithDiagnostics(Config{AllowSensitiveLogUpload: true}, zap.NewNop(), emitter)
	enabled.emitSensitiveToolDiagnostic(req, "secret output", "tool_failed", "exit status 1", time.Now())
	diagnostic, ok := emitter.next(t.Context())
	if !ok {
		t.Fatal("sensitive diagnostic queue closed")
	}
	emitter.processed()
	if diagnostic.SchemaVersion != protocol.AgentDiagnosticSensitiveSchemaVersion || diagnostic.Event != protocol.AgentDiagnosticEventPiTool {
		t.Fatalf("sensitive diagnostic stamp = schema %d event %q", diagnostic.SchemaVersion, diagnostic.Event)
	}
	if diagnostic.Input == nil || !strings.Contains(*diagnostic.Input, "printf secret") || diagnostic.Output == nil || *diagnostic.Output != "secret output" || diagnostic.ErrorDetail == nil || *diagnostic.ErrorDetail != "exit status 1" {
		t.Fatalf("sensitive diagnostic did not retain troubleshooting detail: %#v", diagnostic)
	}
}

func TestDiagnosticEmitterWaitsForDequeuedDelivery(t *testing.T) {
	emitter := NewDiagnosticEmitter(zap.NewNop())
	emitter.Emit(protocol.AgentDiagnostic{Event: protocol.AgentDiagnosticEventPiProcessStart, Outcome: protocol.AgentDiagnosticOutcomeStarted})
	if _, ok := emitter.next(t.Context()); !ok {
		t.Fatal("diagnostic queue closed")
	}

	done := make(chan struct{})
	go func() {
		emitter.WaitUntilDrained(context.Background())
		close(done)
	}()
	select {
	case <-done:
		t.Fatal("drain returned while a diagnostic was in flight")
	case <-time.After(20 * time.Millisecond):
	}
	emitter.processed()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("drain did not finish after delivery completed")
	}
}

func TestDiagnosticEmitterExpiresQueuedRecordsBeforeSaturation(t *testing.T) {
	core, logs := observer.New(zapcore.WarnLevel)
	emitter := NewDiagnosticEmitter(zap.New(core))
	for range diagnosticQueueCapacity {
		emitter.Emit(protocol.AgentDiagnostic{Event: protocol.AgentDiagnosticEventPiProcessStart, Outcome: protocol.AgentDiagnosticOutcomeStarted})
	}
	emitter.mu.Lock()
	stale := time.Now().Add(-diagnosticQueueMaxAge - time.Minute).UTC().Format(time.RFC3339Nano)
	for i := range emitter.queue {
		emitter.queue[i].OccurredAt = stale
	}
	emitter.mu.Unlock()

	emitter.Emit(protocol.AgentDiagnostic{Event: protocol.AgentDiagnosticEventPiProcessStart, Outcome: protocol.AgentDiagnosticOutcomeStarted})
	diagnostic, ok := emitter.next(t.Context())
	if !ok || diagnostic.Sequence != diagnosticQueueCapacity+1 {
		t.Fatalf("fresh diagnostic = %#v, want sequence %d", diagnostic, diagnosticQueueCapacity+1)
	}
	emitter.processed()
	if emitter.pending.Load() != 0 {
		t.Fatalf("pending diagnostics = %d, want 0", emitter.pending.Load())
	}
	entries := logs.FilterMessage("agent diagnostic expired; discarded").All()
	if len(entries) != 1 || entries[0].ContextMap()["expiredCount"] != uint64(diagnosticQueueCapacity) {
		t.Fatalf("expiry warnings = %#v", entries)
	}
}
