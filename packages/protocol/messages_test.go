package protocol

import (
	"encoding/json"
	"testing"
)

func TestRouteTargetValidValues(t *testing.T) {
	cases := []struct {
		target RouteTarget
		want   bool
	}{
		{RouteTargetAgent, true},
		{RouteTargetOpencode, true},
		{RouteTargetPi, true},
		{"", false},
		{"bogus", false},
		{"Agent", false},
		{"OPENCODE", false},
		{"Pi", false},
	}
	for _, tc := range cases {
		if got := IsValidRouteTarget(tc.target); got != tc.want {
			t.Errorf("IsValidRouteTarget(%q) = %v, want %v", tc.target, got, tc.want)
		}
	}
}

func TestEnvelopeTargetRoundTrip(t *testing.T) {
	cases := []struct {
		name   string
		target RouteTarget
	}{
		{"agent", RouteTargetAgent},
		{"opencode", RouteTargetOpencode},
		{"pi", RouteTargetPi},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			env := Envelope{
				ID:     "req_1",
				Type:   MessageTypeRequest,
				Method: "test",
				Target: tc.target,
			}
			data, err := json.Marshal(env)
			if err != nil {
				t.Fatalf("Marshal: %v", err)
			}
			var decoded Envelope
			if err := json.Unmarshal(data, &decoded); err != nil {
				t.Fatalf("Unmarshal: %v", err)
			}
			if decoded.Target != tc.target {
				t.Fatalf("Target = %q, want %q", decoded.Target, tc.target)
			}
		})
	}
}

func TestEnvelopeTargetOmittedWhenEmpty(t *testing.T) {
	env := Envelope{
		ID:     "req_1",
		Type:   MessageTypeRequest,
		Method: "test",
	}
	data, err := json.Marshal(env)
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(data, &raw); err != nil {
		t.Fatalf("Unmarshal to map: %v", err)
	}
	if _, ok := raw["target"]; ok {
		t.Fatalf("target should be omitted when empty, got %s", raw["target"])
	}
}

func TestEnvelopeTargetInvalidRejected(t *testing.T) {
	cases := []string{
		`{"id":"1","type":"opencode.request","target":"bogus"}`,
		`{"id":"1","type":"opencode.request","target":"OPENCODE"}`,
		`{"id":"1","type":"opencode.request","target":""}`,
	}
	for _, body := range cases {
		var env Envelope
		if err := json.Unmarshal([]byte(body), &env); err != nil {
			t.Fatalf("Unmarshal %q errored unexpectedly: %v", body, err)
		}
		if IsValidRouteTarget(env.Target) {
			t.Errorf("Target %q parsed from %q should be invalid", env.Target, body)
		}
	}
}

func TestEnvelopePreservesAllFields(t *testing.T) {
	body := json.RawMessage(`{"key":"value"}`)
	env := Envelope{
		ID:             "req_1",
		Type:           MessageTypeRequest,
		Method:         "test.method",
		Path:           "/test/path",
		Query:          "a=b",
		ProjectID:      "proj_1",
		ProjectPath:    "/work",
		SubscriptionID: "sub_1",
		Event:          "test.event",
		Body:           body,
		Headers:        map[string]string{"X-Test": "v"},
		Status:         200,
		OK:             true,
		Error:          "",
		TimeoutMS:      5000,
		CloudOrigin:    true,
		Target:         RouteTargetOpencode,
	}
	data, err := json.Marshal(env)
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}
	var decoded Envelope
	if err := json.Unmarshal(data, &decoded); err != nil {
		t.Fatalf("Unmarshal: %v", err)
	}
	if decoded.ID != env.ID ||
		decoded.Type != env.Type ||
		decoded.Method != env.Method ||
		decoded.Path != env.Path ||
		decoded.Query != env.Query ||
		decoded.ProjectID != env.ProjectID ||
		decoded.ProjectPath != env.ProjectPath ||
		decoded.SubscriptionID != env.SubscriptionID ||
		decoded.Event != env.Event ||
		string(decoded.Body) != string(env.Body) ||
		decoded.Headers["X-Test"] != "v" ||
		decoded.Status != env.Status ||
		decoded.OK != env.OK ||
		decoded.TimeoutMS != env.TimeoutMS ||
		decoded.CloudOrigin != env.CloudOrigin ||
		decoded.Target != env.Target {
		t.Fatalf("round-trip mismatch:\n  got:  %+v\n  want: %+v", decoded, env)
	}
}
