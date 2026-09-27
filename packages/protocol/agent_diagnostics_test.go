package protocol

import (
	"encoding/json"
	"strings"
	"testing"
)

const testDiagnosticOccurredAt = "2026-08-20T01:02:03.123Z"

func TestAgentDiagnosticStrictDecodeAndValidate(t *testing.T) {
	valid := []string{
		`{"schemaVersion":1,"sequence":1,"occurredAt":"2026-08-20T01:02:03.123Z","event":"pi.materialize","outcome":"cache_hit","bridgeVersion":"0123456789abcdef","cacheHit":true,"durationMs":4}`,
		`{"schemaVersion":1,"sequence":2,"occurredAt":"2026-08-20T01:02:03.123Z","event":"pi.process_start","outcome":"started"}`,
		`{"schemaVersion":1,"sequence":3,"occurredAt":"2026-08-20T01:02:03.123Z","event":"pi.ready","outcome":"succeeded","bridgeVersion":"0123456789abcdef","nodeVersion":"v22.1.0","sdkVersion":"0.5.0","protocolVersion":"pi-bridge.v6","durationMs":10}`,
		`{"schemaVersion":1,"sequence":4,"occurredAt":"2026-08-20T01:02:03.123Z","event":"pi.process_exit","outcome":"expected","exitCode":0,"stderrLines":2,"durationMs":12}`,
		`{"schemaVersion":1,"sequence":5,"occurredAt":"2026-08-20T01:02:03.123Z","event":"pi.operation","outcome":"succeeded","operation":"chat.prompt","httpStatus":200,"durationMs":20}`,
		`{"schemaVersion":2,"sequence":6,"occurredAt":"2026-08-20T01:02:03.123Z","event":"pi.ready_stage","outcome":"started","readyStage":"sdk_import"}`,
		`{"schemaVersion":2,"sequence":7,"occurredAt":"2026-08-20T01:02:03.123Z","event":"pi.ready_stage","outcome":"succeeded","readyStage":"model_runtime_create","durationMs":9}`,
		`{"schemaVersion":2,"sequence":8,"occurredAt":"2026-08-20T01:02:03.123Z","event":"pi.ready_stage","outcome":"failed","readyStage":"sdk_validate","durationMs":1,"errorCategory":"failed"}`,
		`{"schemaVersion":2,"sequence":9,"occurredAt":"2026-08-20T01:02:03.123Z","event":"pi.ready_stage","outcome":"timed_out","readyStage":"sdk_import","durationMs":45000,"errorCategory":"ready_timeout"}`,
		`{"schemaVersion":3,"sequence":10,"occurredAt":"2026-08-20T01:02:03.123Z","event":"pi.tool","outcome":"failed","durationMs":20,"errorCategory":"failed","nativeSessionId":"native_1","cwd":"/work/project","tool":"bash","input":"{\"command\":\"make test\"}","output":"compiler output","errorCode":"tool_failed","errorDetail":"exit status 1"}`,
	}
	for _, body := range valid {
		var diagnostic AgentDiagnostic
		if err := json.Unmarshal([]byte(body), &diagnostic); err != nil {
			t.Fatalf("decode valid diagnostic %s: %v", body, err)
		}
		if err := diagnostic.Validate(); err != nil {
			t.Fatalf("validate diagnostic %s: %v", body, err)
		}
	}
}

func TestAgentDiagnosticRejectsMalformedJSON(t *testing.T) {
	base := `{"schemaVersion":1,"sequence":1,"occurredAt":"2026-08-20T01:02:03.123Z","event":"pi.process_start","outcome":"started"}`
	invalid := map[string]string{
		"unknown":          `{"schemaVersion":1,"sequence":1,"event":"pi.process_start","outcome":"started","message":"secret"}`,
		"case variant":     `{"SchemaVersion":1,"sequence":1,"event":"pi.process_start","outcome":"started"}`,
		"duplicate":        `{"schemaVersion":1,"sequence":1,"sequence":2,"event":"pi.process_start","outcome":"started"}`,
		"trailing":         base + `{}`,
		"null optional":    `{"schemaVersion":1,"sequence":1,"event":"pi.process_start","outcome":"started","durationMs":null}`,
		"null required":    `{"schemaVersion":null,"sequence":1,"event":"pi.process_start","outcome":"started"}`,
		"missing required": `{"schemaVersion":1,"sequence":1,"event":"pi.process_start"}`,
		"missing occurred": `{"schemaVersion":1,"sequence":1,"event":"pi.process_start","outcome":"started"}`,
		"oversized":        base[:len(base)-1] + `,"durationMs":1,"padding":"` + strings.Repeat("x", MaxAgentDiagnosticBodyBytes) + `"}`,
	}
	for name, body := range invalid {
		t.Run(name, func(t *testing.T) {
			var diagnostic AgentDiagnostic
			if err := json.Unmarshal([]byte(body), &diagnostic); err == nil {
				t.Fatal("expected decode error")
			}
		})
	}
}

func TestAgentDiagnosticValidationBoundsAndEnums(t *testing.T) {
	duration := int64(1)
	status := 200
	operation := PiOpProjectList
	valid := AgentDiagnostic{
		SchemaVersion: AgentDiagnosticLegacySchemaVersion,
		Sequence:      1,
		OccurredAt:    testDiagnosticOccurredAt,
		Event:         AgentDiagnosticEventPiOperation,
		Outcome:       AgentDiagnosticOutcomeSucceeded,
		DurationMS:    &duration,
		Operation:     &operation,
		HTTPStatus:    &status,
	}
	if err := valid.Validate(); err != nil {
		t.Fatalf("valid diagnostic rejected: %v", err)
	}

	for name, mutate := range map[string]func(*AgentDiagnostic){
		"schema":          func(d *AgentDiagnostic) { d.SchemaVersion = 4 },
		"sequence":        func(d *AgentDiagnostic) { d.Sequence = 0 },
		"occurred at":     func(d *AgentDiagnostic) { d.OccurredAt = "2026-08-20\nsecret" },
		"event":           func(d *AgentDiagnostic) { d.Event = "PI.operation" },
		"outcome":         func(d *AgentDiagnostic) { d.Outcome = "ok" },
		"duration":        func(d *AgentDiagnostic) { value := int64(MaxAgentDiagnosticDurationMS + 1); d.DurationMS = &value },
		"operation":       func(d *AgentDiagnostic) { value := PiOpDiagnosticsHealth; d.Operation = &value },
		"ready stage":     func(d *AgentDiagnostic) { value := AgentDiagnosticReadyStage("private_path"); d.ReadyStage = &value },
		"error category":  func(d *AgentDiagnostic) { value := AgentDiagnosticErrorCategory("other"); d.ErrorCategory = &value },
		"http status":     func(d *AgentDiagnostic) { value := 99; d.HTTPStatus = &value },
		"version control": func(d *AgentDiagnostic) { value := "v1\nsecret"; d.BridgeVersion = &value },
		"version payload": func(d *AgentDiagnostic) { value := "/private/workspace"; d.BridgeVersion = &value },
		"exit code": func(d *AgentDiagnostic) {
			d.Event = AgentDiagnosticEventPiProcessExit
			d.Operation = nil
			d.HTTPStatus = nil
			value := 256
			d.ExitCode = &value
		},
		"stderr lines": func(d *AgentDiagnostic) { value := 100_001; d.StderrLines = &value },
	} {
		t.Run(name, func(t *testing.T) {
			got := valid
			mutate(&got)
			if err := got.Validate(); err == nil {
				t.Fatal("expected validation error")
			}
		})
	}
}

func TestAgentDiagnosticAcceptsCodingAgentOperations(t *testing.T) {
	duration := int64(1)
	status := 200
	for _, operation := range []string{
		PiOpSessionNameRegenerate,
		PiOpApprovalList,
		PiOpApprovalRespond,
		PiOpApprovalClear,
		PiOpApprovalHistory,
	} {
		diagnostic := AgentDiagnostic{
			SchemaVersion: AgentDiagnosticLegacySchemaVersion,
			Sequence:      1,
			OccurredAt:    testDiagnosticOccurredAt,
			Event:         AgentDiagnosticEventPiOperation,
			Outcome:       AgentDiagnosticOutcomeSucceeded,
			DurationMS:    &duration,
			Operation:     &operation,
			HTTPStatus:    &status,
		}

		if err := diagnostic.Validate(); err != nil {
			t.Fatalf("coding-agent operation %s diagnostic rejected: %v", operation, err)
		}
	}
}

func TestAgentSensitiveDiagnosticRequiresSchemaAndBoundedFields(t *testing.T) {
	duration := int64(2)
	nativeID, cwd, tool, input := "native_1", "/work/project", PiApprovalToolBash, `{"command":"pwd"}`
	diagnostic := AgentDiagnostic{
		SchemaVersion:   AgentDiagnosticSensitiveSchemaVersion,
		Sequence:        1,
		OccurredAt:      testDiagnosticOccurredAt,
		Event:           AgentDiagnosticEventPiTool,
		Outcome:         AgentDiagnosticOutcomeSucceeded,
		DurationMS:      &duration,
		NativeSessionID: &nativeID,
		CWD:             &cwd,
		Tool:            &tool,
		Input:           &input,
	}
	if err := diagnostic.Validate(); err != nil {
		t.Fatalf("valid sensitive diagnostic rejected: %v", err)
	}

	legacy := diagnostic
	legacy.SchemaVersion = AgentDiagnosticLegacySchemaVersion
	if err := legacy.Validate(); err == nil {
		t.Fatal("legacy schema accepted sensitive diagnostic")
	}
	oversized := diagnostic
	value := strings.Repeat("x", MaxAgentDiagnosticInputBytes+1)
	oversized.Input = &value
	if err := oversized.Validate(); err == nil {
		t.Fatal("oversized sensitive input accepted")
	}
}

func TestAgentDiagnosticReadyStageRequiresSchemaVersion2(t *testing.T) {
	stage := AgentDiagnosticReadyStageSDKImport
	diagnostic := AgentDiagnostic{
		SchemaVersion: AgentDiagnosticLegacySchemaVersion,
		Sequence:      1,
		OccurredAt:    testDiagnosticOccurredAt,
		Event:         AgentDiagnosticEventPiReadyStage,
		Outcome:       AgentDiagnosticOutcomeStarted,
		ReadyStage:    &stage,
	}
	if err := diagnostic.Validate(); err == nil {
		t.Fatal("schema version 1 accepted a ready stage")
	}
}

func TestAgentDiagnosticSchemaVersion2RejectsLegacyEvents(t *testing.T) {
	diagnostic := AgentDiagnostic{
		SchemaVersion: AgentDiagnosticSchemaVersion,
		Sequence:      1,
		OccurredAt:    testDiagnosticOccurredAt,
		Event:         AgentDiagnosticEventPiProcessStart,
		Outcome:       AgentDiagnosticOutcomeStarted,
	}
	if err := diagnostic.Validate(); err == nil {
		t.Fatal("schema version 2 accepted a legacy event")
	}
}

func TestAgentDiagnosticStableErrorCategories(t *testing.T) {
	for _, category := range []AgentDiagnosticErrorCategory{
		AgentDiagnosticErrorNodeNotFound,
		AgentDiagnosticErrorNPMNotFound,
		AgentDiagnosticErrorNPMInstallFailed,
		AgentDiagnosticErrorNPMDNS,
		AgentDiagnosticErrorNPMTLS,
		AgentDiagnosticErrorNPMAuth,
		AgentDiagnosticErrorPermission,
		AgentDiagnosticErrorPackageIntegrity,
		AgentDiagnosticErrorCacheIO,
		AgentDiagnosticErrorEmbeddedAssets,
		AgentDiagnosticErrorProcessStartFailed,
		AgentDiagnosticErrorRejected,
		AgentDiagnosticErrorTimedOut,
		AgentDiagnosticErrorCanceled,
		AgentDiagnosticErrorFailed,
	} {
		diagnostic := AgentDiagnostic{
			SchemaVersion: AgentDiagnosticLegacySchemaVersion,
			Sequence:      1,
			OccurredAt:    testDiagnosticOccurredAt,
			Event:         AgentDiagnosticEventPiProcessStart,
			Outcome:       AgentDiagnosticOutcomeFailed,
			ErrorCategory: &category,
		}
		if err := diagnostic.Validate(); err != nil {
			t.Fatalf("stable category %q rejected: %v", category, err)
		}
	}
}

func TestAgentDiagnosticEventShapes(t *testing.T) {
	duration := int64(1)
	status := 200
	operation := PiOpSessionList
	version := "1.0.0"
	category := AgentDiagnosticErrorFailed
	stage := AgentDiagnosticReadyStageSDKImport
	exitCode := 0
	cacheHit := true

	cases := map[string]AgentDiagnostic{
		"materialize operation":        {SchemaVersion: 1, Sequence: 1, OccurredAt: testDiagnosticOccurredAt, Event: AgentDiagnosticEventPiMaterialize, Outcome: AgentDiagnosticOutcomeSucceeded, Operation: &operation},
		"process start version":        {SchemaVersion: 1, Sequence: 1, OccurredAt: testDiagnosticOccurredAt, Event: AgentDiagnosticEventPiProcessStart, Outcome: AgentDiagnosticOutcomeStarted, NodeVersion: &version},
		"ready missing versions":       {SchemaVersion: 1, Sequence: 1, OccurredAt: testDiagnosticOccurredAt, Event: AgentDiagnosticEventPiReady, Outcome: AgentDiagnosticOutcomeSucceeded, NodeVersion: &version},
		"process exit cache":           {SchemaVersion: 1, Sequence: 1, OccurredAt: testDiagnosticOccurredAt, Event: AgentDiagnosticEventPiProcessExit, Outcome: AgentDiagnosticOutcomeExpected, ExitCode: &exitCode, CacheHit: &cacheHit},
		"operation missing duration":   {SchemaVersion: 1, Sequence: 1, OccurredAt: testDiagnosticOccurredAt, Event: AgentDiagnosticEventPiOperation, Outcome: AgentDiagnosticOutcomeSucceeded, Operation: &operation, HTTPStatus: &status},
		"operation version":            {SchemaVersion: 1, Sequence: 1, OccurredAt: testDiagnosticOccurredAt, Event: AgentDiagnosticEventPiOperation, Outcome: AgentDiagnosticOutcomeSucceeded, Operation: &operation, HTTPStatus: &status, DurationMS: &duration, SDKVersion: &version},
		"process exit started":         {SchemaVersion: 1, Sequence: 1, OccurredAt: testDiagnosticOccurredAt, Event: AgentDiagnosticEventPiProcessExit, Outcome: AgentDiagnosticOutcomeStarted, ExitCode: &exitCode},
		"success category":             {SchemaVersion: 1, Sequence: 1, OccurredAt: testDiagnosticOccurredAt, Event: AgentDiagnosticEventPiProcessStart, Outcome: AgentDiagnosticOutcomeSucceeded, ErrorCategory: &category},
		"ready stage on old schema":    {SchemaVersion: 1, Sequence: 1, OccurredAt: testDiagnosticOccurredAt, Event: AgentDiagnosticEventPiReadyStage, Outcome: AgentDiagnosticOutcomeStarted, ReadyStage: &stage},
		"ready stage no duration":      {SchemaVersion: 2, Sequence: 1, OccurredAt: testDiagnosticOccurredAt, Event: AgentDiagnosticEventPiReadyStage, Outcome: AgentDiagnosticOutcomeSucceeded, ReadyStage: &stage},
		"ready stage start duration":   {SchemaVersion: 2, Sequence: 1, OccurredAt: testDiagnosticOccurredAt, Event: AgentDiagnosticEventPiReadyStage, Outcome: AgentDiagnosticOutcomeStarted, ReadyStage: &stage, DurationMS: &duration},
		"ready stage timeout category": {SchemaVersion: 2, Sequence: 1, OccurredAt: testDiagnosticOccurredAt, Event: AgentDiagnosticEventPiReadyStage, Outcome: AgentDiagnosticOutcomeTimedOut, ReadyStage: &stage, DurationMS: &duration, ErrorCategory: &category},
	}
	for name, diagnostic := range cases {
		t.Run(name, func(t *testing.T) {
			if err := diagnostic.Validate(); err == nil {
				t.Fatal("expected shape validation error")
			}
		})
	}
}
