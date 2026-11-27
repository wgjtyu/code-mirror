package agent

import (
	"context"
	"encoding/json"
	"testing"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

func TestAggregateCapabilitiesOnlyListsReadyAgy(t *testing.T) {
	runtime := NewAgyRuntime(Config{}, zap.NewNop(), nil)
	router := &BackendRouter{agy: runtime, logger: zap.NewNop()}

	response, err := router.aggregateBackendCapabilities(protocol.Envelope{})
	if err != nil || !response.OK {
		t.Fatalf("capabilities: err=%v response=%+v", err, response)
	}
	var caps backendCapabilities
	if err := json.Unmarshal(response.Body, &caps); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(caps.Backends) != 0 {
		t.Fatalf("not-ready agy must not be listed: %+v", caps.Backends)
	}
	if caps.Agy == nil || caps.Agy.Chat {
		t.Fatalf("agy capabilities = %+v", caps.Agy)
	}

	stub := &stubAgyClient{nextID: "sess-1"}
	runtime.newClient = func(context.Context) (agyClient, error) { return stub, nil }
	if err := runtime.Start(context.Background()); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer runtime.Stop()

	response, _ = router.aggregateBackendCapabilities(protocol.Envelope{})
	if err := json.Unmarshal(response.Body, &caps); err != nil {
		t.Fatalf("decode ready: %v", err)
	}
	if len(caps.Backends) != 1 || caps.Backends[0] != protocol.BackendAgy {
		t.Fatalf("backends = %+v", caps.Backends)
	}
	if caps.Agy == nil || !caps.Agy.Chat {
		t.Fatalf("agy capabilities = %+v", caps.Agy)
	}
}
