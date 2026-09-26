package agent

import (
	"context"
	"runtime"
	"sync"
	"sync/atomic"
	"time"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

const diagnosticQueueCapacity = 64

// DiagnosticEmitter is a process-scoped, best-effort diagnostic queue. Emit
// never waits for the tunnel and dequeued diagnostics are never replayed.
type DiagnosticEmitter struct {
	logger   *zap.Logger
	mu       sync.Mutex
	queue    []protocol.AgentDiagnostic
	wake     chan struct{}
	sequence atomic.Uint64
	invalid  atomic.Uint64
	dropped  atomic.Uint64
	expired  atomic.Uint64
	pending  atomic.Int64
}

func NewDiagnosticEmitter(logger *zap.Logger) *DiagnosticEmitter {
	if logger == nil {
		logger = zap.L()
	}
	return &DiagnosticEmitter{
		logger: logger,
		queue:  make([]protocol.AgentDiagnostic, 0, diagnosticQueueCapacity),
		wake:   make(chan struct{}, 1),
	}
}

// Emit stamps and validates a diagnostic before attempting a nonblocking
// enqueue. Invalid, expired, and saturated records are discarded locally.
func (e *DiagnosticEmitter) Emit(diagnostic protocol.AgentDiagnostic) {
	if e == nil {
		return
	}
	diagnostic.SchemaVersion = protocol.AgentDiagnosticLegacySchemaVersion
	if diagnostic.Event == protocol.AgentDiagnosticEventPiReadyStage {
		diagnostic.SchemaVersion = protocol.AgentDiagnosticSchemaVersion
	} else if diagnostic.Event == protocol.AgentDiagnosticEventPiTool {
		diagnostic.SchemaVersion = protocol.AgentDiagnosticSensitiveSchemaVersion
	}
	diagnostic.Sequence = e.sequence.Add(1)
	diagnostic.OccurredAt = time.Now().UTC().Format(time.RFC3339Nano)
	if err := diagnostic.Validate(); err != nil {
		e.logDiscard("agent diagnostic invalid; discarded", "invalidCount", e.invalid.Add(1))
		return
	}

	e.mu.Lock()
	e.discardExpiredLocked(time.Now())
	if len(e.queue) == diagnosticQueueCapacity {
		e.mu.Unlock()
		e.logDiscard("agent diagnostic queue full; discarded", "dropCount", e.dropped.Add(1))
		return
	}
	e.queue = append(e.queue, diagnostic)
	e.pending.Add(1)
	e.mu.Unlock()
	select {
	case e.wake <- struct{}{}:
	default:
	}
}

func (e *DiagnosticEmitter) next(ctx context.Context) (protocol.AgentDiagnostic, bool) {
	if e == nil {
		<-ctx.Done()
		return protocol.AgentDiagnostic{}, false
	}
	for {
		e.mu.Lock()
		e.discardExpiredLocked(time.Now())
		if len(e.queue) > 0 {
			diagnostic := e.queue[0]
			e.queue = e.queue[1:]
			e.mu.Unlock()
			return diagnostic, true
		}
		e.mu.Unlock()
		select {
		case <-ctx.Done():
			return protocol.AgentDiagnostic{}, false
		case <-e.wake:
		}
	}
}

func (e *DiagnosticEmitter) discardExpiredLocked(now time.Time) {
	discarded := 0
	for discarded < len(e.queue) {
		occurredAt, _ := time.Parse(time.RFC3339Nano, e.queue[discarded].OccurredAt)
		age := now.Sub(occurredAt)
		if age <= diagnosticQueueMaxAge && age >= -diagnosticQueueMaxAge {
			break
		}
		discarded++
	}
	if discarded == 0 {
		return
	}
	e.queue = e.queue[discarded:]
	e.pending.Add(-int64(discarded))
	count := e.expired.Add(uint64(discarded))
	if shouldLogDiagnosticDrop(count) {
		e.logger.Warn("agent diagnostic expired; discarded", zap.Uint64("expiredCount", count))
	}
}

func (e *DiagnosticEmitter) logDiscard(message, field string, count uint64) {
	if shouldLogDiagnosticDrop(count) {
		e.logger.Warn(message, zap.Uint64(field, count))
	}
}

// processed marks one dequeued diagnostic as either written once or discarded.
func (e *DiagnosticEmitter) processed() {
	if e != nil {
		e.pending.Add(-1)
	}
}

// WaitUntilDrained waits for queued and in-flight diagnostics to finish their
// single delivery attempt. It never changes runtime behavior when the deadline expires.
func (e *DiagnosticEmitter) WaitUntilDrained(ctx context.Context) {
	if e == nil {
		return
	}
	ticker := time.NewTicker(5 * time.Millisecond)
	defer ticker.Stop()
	for e.pending.Load() > 0 {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func shouldLogDiagnosticDrop(count uint64) bool {
	return count == 1 || count&(count-1) == 0
}

// AgentPlatform returns the platform values accepted by the Cloud handshake.
func AgentPlatform() string {
	switch runtime.GOOS {
	case "windows", "darwin", "linux":
		return runtime.GOOS
	default:
		return ""
	}
}

func diagnosticDuration(started time.Time) *int64 {
	return diagnosticDurationValue(time.Since(started))
}

func diagnosticDurationValue(elapsed time.Duration) *int64 {
	duration := max(int64(0), elapsed.Milliseconds())
	if duration > protocol.MaxAgentDiagnosticDurationMS {
		duration = protocol.MaxAgentDiagnosticDurationMS
	}
	return &duration
}

func diagnosticCategory(category protocol.AgentDiagnosticErrorCategory) *protocol.AgentDiagnosticErrorCategory {
	if category == "" {
		return nil
	}
	return &category
}
