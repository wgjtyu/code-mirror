package agent

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os/exec"
	"strings"
	"testing"
	"time"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

func TestPiDiagnosticsReadySuccessOperationAndExpectedExit(t *testing.T) {
	root := t.TempDir()
	response, err := json.Marshal(map[string]any{"projects": []any{map[string]any{"cwd": root}}})
	if err != nil {
		t.Fatal(err)
	}
	script := codingAgentBridgeScript(t, string(response))
	emitter := NewDiagnosticEmitter(zap.NewNop())
	runtime := NewPiRuntimeWithDiagnostics(Config{PiBridgePath: script, PiNodePath: "node", WorkspaceRoots: []string{root}}, zap.NewNop(), emitter)
	if err := runtime.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}

	ready := waitForDiagnostic(t, emitter, protocol.AgentDiagnosticEventPiReady, protocol.AgentDiagnosticOutcomeSucceeded)
	if ready.NodeVersion == nil || *ready.NodeVersion != "v22.19.0" || ready.SDKVersion == nil || *ready.SDKVersion != piExpectedSDKVersion || ready.ProtocolVersion == nil || *ready.ProtocolVersion != piProtocolVersion {
		t.Fatalf("ready versions = %#v", ready)
	}
	request := codingAgentReq(protocol.PiOpProjectList, "", "")
	result, err := runtime.Handle(context.Background(), request)
	if err != nil || !result.OK || result.Status != http.StatusOK {
		t.Fatalf("operation result = %#v err=%v", result, err)
	}
	operation := waitForDiagnostic(t, emitter, protocol.AgentDiagnosticEventPiOperation, protocol.AgentDiagnosticOutcomeSucceeded)
	if operation.Operation == nil || *operation.Operation != protocol.PiOpProjectList || operation.HTTPStatus == nil || *operation.HTTPStatus != http.StatusOK {
		t.Fatalf("operation diagnostic = %#v", operation)
	}

	runtime.Stop()
	exit := waitForDiagnostic(t, emitter, protocol.AgentDiagnosticEventPiProcessExit, protocol.AgentDiagnosticOutcomeExpected)
	if exit.ExitCode == nil || *exit.ExitCode != 0 {
		t.Fatalf("process exit diagnostic = %#v", exit)
	}
}

func TestPiDiagnosticsReadyFailures(t *testing.T) {
	tests := []struct {
		name        string
		script      func(*testing.T) string
		timeout     time.Duration
		outcome     protocol.AgentDiagnosticOutcome
		category    protocol.AgentDiagnosticErrorCategory
		exitOutcome protocol.AgentDiagnosticOutcome
		stderrLines int
	}{
		{
			name: "invalid",
			script: func(t *testing.T) string {
				return writeScript(t, "process.stdout.write('{}\\n'); setInterval(()=>{}, 1000);\n")
			},
			outcome:     protocol.AgentDiagnosticOutcomeFailed,
			category:    protocol.AgentDiagnosticErrorReadyInvalid,
			exitOutcome: protocol.AgentDiagnosticOutcomeExpected,
		},
		{
			name: "timeout",
			script: func(t *testing.T) string {
				return writeScript(t, "setInterval(()=>{}, 1000);\n")
			},
			timeout:     20 * time.Millisecond,
			outcome:     protocol.AgentDiagnosticOutcomeTimedOut,
			category:    protocol.AgentDiagnosticErrorReadyTimeout,
			exitOutcome: protocol.AgentDiagnosticOutcomeExpected,
		},
		{
			name: "early exit",
			script: func(t *testing.T) string {
				return writeScript(t, "process.stderr.write('first\\nsecond\\n'); process.exit(0);\n")
			},
			outcome:     protocol.AgentDiagnosticOutcomeFailed,
			category:    protocol.AgentDiagnosticErrorStartExpired,
			exitOutcome: protocol.AgentDiagnosticOutcomeUnexpected,
			stderrLines: 2,
		},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			emitter := NewDiagnosticEmitter(zap.NewNop())
			runtime := NewPiRuntimeWithDiagnostics(Config{PiBridgePath: test.script(t), PiNodePath: "node"}, zap.NewNop(), emitter)
			if test.timeout > 0 {
				runtime.readyTimeout = test.timeout
			}
			if err := runtime.Start(context.Background()); err == nil {
				t.Fatal("expected startup failure")
			}
			diagnostic, exit, stages := waitForReadyFailureAndExit(t, emitter, test.outcome, test.exitOutcome)
			if diagnostic.ErrorCategory == nil || *diagnostic.ErrorCategory != test.category {
				t.Fatalf("ready diagnostic = %#v", diagnostic)
			}
			if test.stderrLines > 0 && (exit.StderrLines == nil || *exit.StderrLines != test.stderrLines) {
				t.Fatalf("process exit stderr lines = %#v, want %d", exit.StderrLines, test.stderrLines)
			}
			if len(stages) != 0 {
				t.Fatalf("ready failure without stage frames emitted stages: %#v", stages)
			}
			runtime.Stop()
		})
	}
}

func TestPiDiagnosticsReadyStagesLocateTimeout(t *testing.T) {
	script := writeScript(t, `
const frames = [
  {kind:"diagnostic",event:"ready_stage",readyStage:"sdk_import",outcome:"started"},
  {kind:"diagnostic",event:"ready_stage",readyStage:"sdk_import",outcome:"succeeded"},
  {kind:"diagnostic",event:"ready_stage",readyStage:"sdk_validate",outcome:"started"},
  {kind:"diagnostic",event:"ready_stage",readyStage:"sdk_validate",outcome:"succeeded"},
  {kind:"diagnostic",event:"ready_stage",readyStage:"model_runtime_create",outcome:"started"},
];
for (const frame of frames) process.stdout.write(JSON.stringify(frame) + "\n");
setInterval(()=>{}, 1000);
`)
	emitter := NewDiagnosticEmitter(zap.NewNop())
	runtime := NewPiRuntimeWithDiagnostics(Config{PiBridgePath: script, PiNodePath: "node"}, zap.NewNop(), emitter)
	runtime.readyTimeout = 500 * time.Millisecond
	if err := runtime.Start(context.Background()); err == nil {
		t.Fatal("expected startup timeout")
	}

	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	var stages []protocol.AgentDiagnostic
	readyTimedOut := false
	exitSeen := false
	for !readyTimedOut || !exitSeen {
		diagnostic, ok := emitter.next(ctx)
		if !ok {
			t.Fatal("timed out waiting for ready-stage diagnostics")
		}
		emitter.processed()
		switch diagnostic.Event {
		case protocol.AgentDiagnosticEventPiReadyStage:
			stages = append(stages, diagnostic)
		case protocol.AgentDiagnosticEventPiReady:
			readyTimedOut = diagnostic.Outcome == protocol.AgentDiagnosticOutcomeTimedOut
		case protocol.AgentDiagnosticEventPiProcessExit:
			exitSeen = diagnostic.Outcome == protocol.AgentDiagnosticOutcomeExpected
		}
	}
	if len(stages) != 6 {
		t.Fatalf("ready stages = %#v", stages)
	}
	wantStages := []struct {
		stage   protocol.AgentDiagnosticReadyStage
		outcome protocol.AgentDiagnosticOutcome
	}{
		{protocol.AgentDiagnosticReadyStageSDKImport, protocol.AgentDiagnosticOutcomeStarted},
		{protocol.AgentDiagnosticReadyStageSDKImport, protocol.AgentDiagnosticOutcomeSucceeded},
		{protocol.AgentDiagnosticReadyStageSDKValidate, protocol.AgentDiagnosticOutcomeStarted},
		{protocol.AgentDiagnosticReadyStageSDKValidate, protocol.AgentDiagnosticOutcomeSucceeded},
		{protocol.AgentDiagnosticReadyStageModelRuntimeCreate, protocol.AgentDiagnosticOutcomeStarted},
		{protocol.AgentDiagnosticReadyStageModelRuntimeCreate, protocol.AgentDiagnosticOutcomeTimedOut},
	}
	for i, want := range wantStages {
		if stages[i].ReadyStage == nil || *stages[i].ReadyStage != want.stage || stages[i].Outcome != want.outcome {
			t.Fatalf("stage %d = %#v, want %s/%s", i, stages[i], want.stage, want.outcome)
		}
	}
	if stages[0].DurationMS != nil || stages[1].DurationMS == nil || stages[2].DurationMS != nil || stages[3].DurationMS == nil || stages[4].DurationMS != nil || stages[5].DurationMS == nil {
		t.Fatalf("ready-stage durations = %#v", stages)
	}
	if stages[5].ErrorCategory == nil || *stages[5].ErrorCategory != protocol.AgentDiagnosticErrorReadyTimeout {
		t.Fatalf("ready-stage timeout category = %#v", stages[5])
	}
	runtime.Stop()
}

func TestPiDiagnosticsSlowSDKImportSucceedsWithinBudget(t *testing.T) {
	script := writeScript(t, `
const write = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
write({kind:"diagnostic",event:"ready_stage",readyStage:"sdk_import",outcome:"started"});
setTimeout(() => {
  write({kind:"diagnostic",event:"ready_stage",readyStage:"sdk_import",outcome:"succeeded"});
  write({kind:"diagnostic",event:"ready_stage",readyStage:"sdk_validate",outcome:"started"});
  write({kind:"diagnostic",event:"ready_stage",readyStage:"sdk_validate",outcome:"succeeded"});
  write({kind:"diagnostic",event:"ready_stage",readyStage:"model_runtime_create",outcome:"started"});
  write({kind:"diagnostic",event:"ready_stage",readyStage:"model_runtime_create",outcome:"succeeded"});
  write({kind:"diagnostic",event:"ready_stage",readyStage:"ready_write",outcome:"started"});
  process.stdout.write(`+jsonString(readyFrame())+` + "\n");
  write({kind:"diagnostic",event:"ready_stage",readyStage:"ready_write",outcome:"succeeded"});
}, 100);
setInterval(() => {}, 1000);
`)
	emitter := NewDiagnosticEmitter(zap.NewNop())
	runtime := NewPiRuntimeWithDiagnostics(Config{PiBridgePath: script, PiNodePath: "node"}, zap.NewNop(), emitter)
	runtime.readyTimeout = time.Second
	if err := runtime.Start(context.Background()); err != nil {
		t.Fatalf("slow import startup: %v", err)
	}
	ready := waitForDiagnostic(t, emitter, protocol.AgentDiagnosticEventPiReady, protocol.AgentDiagnosticOutcomeSucceeded)
	if ready.DurationMS == nil || *ready.DurationMS < 100 {
		t.Fatalf("ready duration = %#v, want at least 100ms", ready.DurationMS)
	}
	runtime.Stop()
}

func TestPiDiagnosticsReadyStageFailureUsesGenericCategory(t *testing.T) {
	emitter := NewDiagnosticEmitter(zap.NewNop())
	runtime := NewPiRuntimeWithDiagnostics(Config{}, zap.NewNop(), emitter)
	ch := &genChannels{}
	runtime.mu.Lock()
	runtime.procGen = 1
	runtime.gen = ch
	runtime.setStateLocked(PiStateStarting, PiErrNone)
	runtime.mu.Unlock()
	pgen := piGen{gen: 1, ch: ch}
	runtime.handleFrame([]byte(`{"kind":"diagnostic","event":"ready_stage","readyStage":"sdk_import","outcome":"started"}`), pgen)
	runtime.handleFrame([]byte(`{"kind":"diagnostic","event":"ready_stage","readyStage":"sdk_import","outcome":"failed"}`), pgen)
	waitForDiagnostic(t, emitter, protocol.AgentDiagnosticEventPiReadyStage, protocol.AgentDiagnosticOutcomeStarted)
	failed := waitForDiagnostic(t, emitter, protocol.AgentDiagnosticEventPiReadyStage, protocol.AgentDiagnosticOutcomeFailed)
	if failed.ReadyStage == nil || *failed.ReadyStage != protocol.AgentDiagnosticReadyStageSDKImport || failed.DurationMS == nil || failed.ErrorCategory == nil || *failed.ErrorCategory != protocol.AgentDiagnosticErrorFailed {
		t.Fatalf("failed ready-stage diagnostic = %#v", failed)
	}
}

func TestPiDiagnosticsProcessStartFailure(t *testing.T) {
	emitter := NewDiagnosticEmitter(zap.NewNop())
	runtime := NewPiRuntimeWithDiagnostics(Config{PiBridgePath: "bridge", PiNodePath: "node"}, zap.NewNop(), emitter)
	runtime.launchFn = func(string, string) (*exec.Cmd, io.WriteCloser, io.ReadCloser, io.ReadCloser, error) {
		return nil, nil, nil, nil, errors.New("SENSITIVE_PROCESS_START_ERROR")
	}
	if err := runtime.Start(context.Background()); err == nil {
		t.Fatal("expected process start failure")
	}
	diagnostic := waitForDiagnostic(t, emitter, protocol.AgentDiagnosticEventPiProcessStart, protocol.AgentDiagnosticOutcomeFailed)
	if diagnostic.ErrorCategory == nil || *diagnostic.ErrorCategory != protocol.AgentDiagnosticErrorProcessStartFailed {
		t.Fatalf("process start diagnostic = %#v", diagnostic)
	}
	data, _ := json.Marshal(diagnostic)
	if strings.Contains(string(data), "SENSITIVE_PROCESS_START_ERROR") {
		t.Fatal("raw process error appeared in diagnostic")
	}
}

func TestPiDiagnosticsStartupCancellationHasExpectedExit(t *testing.T) {
	emitter := NewDiagnosticEmitter(zap.NewNop())
	runtime := NewPiRuntimeWithDiagnostics(Config{PiBridgePath: writeScript(t, "setInterval(()=>{}, 1000);\n"), PiNodePath: "node"}, zap.NewNop(), emitter)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- runtime.Start(ctx) }()
	waitForDiagnostic(t, emitter, protocol.AgentDiagnosticEventPiProcessStart, protocol.AgentDiagnosticOutcomeSucceeded)
	cancel()
	if err := <-done; err == nil {
		t.Fatal("expected canceled startup")
	}
	waitForDiagnostic(t, emitter, protocol.AgentDiagnosticEventPiReady, protocol.AgentDiagnosticOutcomeCanceled)
	waitForDiagnostic(t, emitter, protocol.AgentDiagnosticEventPiProcessExit, protocol.AgentDiagnosticOutcomeExpected)
	runtime.Stop()
}

func TestPiDiagnosticsUnavailableOperationOmitsSensitiveBody(t *testing.T) {
	const sensitive = "SENSITIVE_PROMPT_VALUE"
	emitter := NewDiagnosticEmitter(zap.NewNop())
	runtime := NewPiRuntimeWithDiagnostics(Config{}, zap.NewNop(), emitter)
	body, err := json.Marshal(protocol.PiAgentCommand{Operation: protocol.PiOpChatPrompt, Cwd: "/tmp", NativeID: "session", Prompt: sensitive})
	if err != nil {
		t.Fatal(err)
	}
	response, err := runtime.Handle(context.Background(), protocol.Envelope{ID: "unavailable", Type: protocol.MessageTypeRequest, Method: http.MethodPost, Path: "/cm/coding-agent", CloudOrigin: true, Body: body})
	if err != nil || response.Status != http.StatusServiceUnavailable || response.Error != "pi runtime is unavailable" {
		t.Fatalf("unavailable response = %#v err=%v", response, err)
	}
	diagnostic := waitForDiagnostic(t, emitter, protocol.AgentDiagnosticEventPiOperation, protocol.AgentDiagnosticOutcomeUnavailable)
	data, _ := json.Marshal(diagnostic)
	if strings.Contains(string(data), sensitive) {
		t.Fatal("operation body appeared in diagnostic")
	}
}

func waitForDiagnostic(t *testing.T, emitter *DiagnosticEmitter, event protocol.AgentDiagnosticEvent, outcome protocol.AgentDiagnosticOutcome) protocol.AgentDiagnostic {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	for {
		diagnostic, ok := emitter.next(ctx)
		if !ok {
			t.Fatalf("timed out waiting for %s/%s diagnostic", event, outcome)
		}
		emitter.processed()
		if diagnostic.Event == event && diagnostic.Outcome == outcome {
			return diagnostic
		}
	}
}

func waitForReadyFailureAndExit(t *testing.T, emitter *DiagnosticEmitter, readyOutcome, exitOutcome protocol.AgentDiagnosticOutcome) (protocol.AgentDiagnostic, protocol.AgentDiagnostic, []protocol.AgentDiagnostic) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	var ready protocol.AgentDiagnostic
	var exit protocol.AgentDiagnostic
	var stages []protocol.AgentDiagnostic
	readySeen := false
	exitSeen := false
	var seen []string
	for !readySeen || !exitSeen {
		diagnostic, ok := emitter.next(ctx)
		if !ok {
			t.Fatalf("timed out waiting for ready %s and process exit %s; saw %v", readyOutcome, exitOutcome, seen)
		}
		emitter.processed()
		seen = append(seen, string(diagnostic.Event)+"/"+string(diagnostic.Outcome))
		if diagnostic.Event == protocol.AgentDiagnosticEventPiReady && diagnostic.Outcome == readyOutcome {
			ready = diagnostic
			readySeen = true
		}
		if diagnostic.Event == protocol.AgentDiagnosticEventPiProcessExit && diagnostic.Outcome == exitOutcome {
			exit = diagnostic
			exitSeen = true
		}
		if diagnostic.Event == protocol.AgentDiagnosticEventPiReadyStage {
			stages = append(stages, diagnostic)
		}
	}
	return ready, exit, stages
}
