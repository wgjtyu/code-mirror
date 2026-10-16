package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
	"nhooyr.io/websocket"
	"nhooyr.io/websocket/wsjson"
)

type TunnelClient struct {
	CloudURL          string
	DeviceID          string
	DeviceToken       string
	BackendKind       string
	AgentVersion      string
	AgentPlatform     string
	DiagnosticEmitter *DiagnosticEmitter
	Diagnostics       <-chan protocol.AgentDiagnostic
	// PiNotifyEmitter 是进程级的 Pi 通知上报器（ADR-0099）。为空时通知循环
	// 只随上下文结束。
	PiNotifyEmitter  *PiNotifyEmitter
	Quiesce          <-chan struct{}
	HTTPClient       *http.Client
	Reconnect        time.Duration
	Heartbeat        time.Duration
	Handler          RequestHandler
	EventHandler     EventHandler
	OnStatus         func(string)
	// OnDisconnect runs after an authenticated tunnel connection ends.
	OnDisconnect func()
	Logger       *zap.Logger
}

type RequestHandler func(context.Context, protocol.Envelope) (protocol.Envelope, error)
type EventHandler func(context.Context, protocol.Envelope, func(protocol.Envelope) error) error

func releaseTunnelCancel(mu *sync.Mutex, cancels map[string]context.CancelFunc, id string) {
	mu.Lock()
	delete(cancels, id)
	mu.Unlock()
}

type tunnelJob struct {
	ctx     context.Context
	message protocol.Envelope
	event   func(context.Context, protocol.Envelope) error
}

type eventSubscription struct {
	cancel     context.CancelFunc
	generation uint64
}

var errEnvelopeOversize = errors.New("tunnel envelope exceeds safety limit")

const diagnosticQueueMaxAge = 5 * time.Minute

func (c *TunnelClient) Run(ctx context.Context) error {
	if c.Reconnect == 0 {
		c.Reconnect = 3 * time.Second
	}

	for {
		c.setStatus("connecting")
		if err := c.runOnce(ctx); err != nil {
			if ctx.Err() != nil {
				c.setStatus("disconnected")
				return ctx.Err()
			}
			c.setStatus("reconnecting")
			c.logger().Warn("agent tunnel connection failed",
				zap.String("cloudURL", c.CloudURL),
				zap.String("deviceID", c.DeviceID),
				zap.Duration("reconnectAfter", c.Reconnect),
				zap.Error(err),
			)
		}

		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(c.Reconnect):
		}
	}
}

func (c *TunnelClient) runOnce(ctx context.Context) error {
	tunnelURL, err := c.tunnelURL()
	if err != nil {
		return err
	}

	headers := http.Header{}
	headers.Set("Authorization", "Bearer "+c.DeviceToken)
	if c.AgentVersion != "" {
		headers.Set("X-Code-Mirror-Agent-Version", c.AgentVersion)
	}
	if c.AgentPlatform != "" {
		headers.Set("X-Code-Mirror-Agent-Platform", c.AgentPlatform)
	}
	conn, response, err := websocket.Dial(ctx, tunnelURL, &websocket.DialOptions{
		HTTPClient: c.HTTPClient,
		HTTPHeader: headers,
	})
	if err != nil {
		return fmt.Errorf("websocket dial failed: %w%s", err, responseSummary(response))
	}
	conn.SetReadLimit(protocol.TunnelReadLimit)
	defer conn.Close(websocket.StatusNormalClosure, "")
	defer func() {
		if c.OnDisconnect != nil {
			c.OnDisconnect()
		}
	}()
	c.setStatus("connected")
	c.logger().Info("agent tunnel connected", zap.String("cloudURL", c.CloudURL), zap.String("deviceID", c.DeviceID))

	return c.messageLoop(ctx, conn)
}

func (c *TunnelClient) messageLoop(ctx context.Context, conn *websocket.Conn) error {
	connCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	requestCtx, quiesceRequests := context.WithCancel(connCtx)
	defer quiesceRequests()
	if c.Quiesce != nil {
		go func() {
			select {
			case <-c.Quiesce:
				quiesceRequests()
			case <-connCtx.Done():
			}
		}()
	}
	var writeMu sync.Mutex
	fast := make(chan tunnelJob, 16)
	heavy := make(chan tunnelJob, 2)
	var jobsMu sync.Mutex
	cancels := map[string]context.CancelFunc{}
	var workers sync.WaitGroup
	workerErr := make(chan error, 1)
	start := func(queue <-chan tunnelJob) {
		workers.Add(1)
		go func() {
			defer workers.Done()
			for job := range queue {
				var err error
				if job.event != nil {
					err = job.event(job.ctx, job.message)
				} else {
					err = c.handleJob(job.ctx, conn, &writeMu, job.message)
				}
				if job.event == nil {
					jobsMu.Lock()
					jobCancel := cancels[job.message.ID]
					delete(cancels, job.message.ID)
					jobsMu.Unlock()
					if jobCancel != nil {
						jobCancel()
					}
				}
				if err != nil {
					select {
					case workerErr <- err:
					default:
					}
					cancel()
					return
				}
			}
		}()
	}
	for i := 0; i < 8; i++ {
		start(fast)
	}
	start(heavy)
	producers := []func() error{
		func() error { return c.readLoop(connCtx, requestCtx, conn, &writeMu, fast, heavy, &jobsMu, cancels) },
		func() error { return c.heartbeatLoop(connCtx, conn, &writeMu) },
		func() error { return c.diagnosticLoop(connCtx, conn, &writeMu) },
		func() error { return c.piNotifyLoop(connCtx, conn, &writeMu) },
	}
	done := make(chan error, len(producers))
	for _, produce := range producers {
		go func() { done <- produce() }()
	}

	var result error
	remaining := len(producers)
	select {
	case <-ctx.Done():
		result = ctx.Err()
	case result = <-workerErr:
	case result = <-done:
		remaining--
	}
	cancel()
	// Every producer must stop before worker queues are closed.
	for remaining > 0 {
		producerErr := <-done
		remaining--
		if (result == nil || errors.Is(result, context.Canceled) || errors.Is(result, context.DeadlineExceeded)) && producerErr != nil && !errors.Is(producerErr, context.Canceled) && !errors.Is(producerErr, context.DeadlineExceeded) {
			result = producerErr
		}
	}
	jobsMu.Lock()
	for _, cancel := range cancels {
		cancel()
	}
	jobsMu.Unlock()
	close(fast)
	close(heavy)
	workers.Wait()
	return result
}

func (c *TunnelClient) readLoop(ctx, requestCtx context.Context, conn *websocket.Conn, writeMu *sync.Mutex, fast, heavy chan tunnelJob, jobsMu *sync.Mutex, cancels map[string]context.CancelFunc) error {
	subscriptions := map[string]eventSubscription{}
	var generation uint64
	var subscriptionsMu sync.Mutex
	removeSubscription := func(id string, expectedGeneration uint64) {
		subscriptionsMu.Lock()
		subscription, ok := subscriptions[id]
		if ok && subscription.generation == expectedGeneration {
			delete(subscriptions, id)
		}
		subscriptionsMu.Unlock()
		if ok && subscription.generation == expectedGeneration {
			subscription.cancel()
		}
	}
	defer func() {
		subscriptionsMu.Lock()
		defer subscriptionsMu.Unlock()
		for _, subscription := range subscriptions {
			subscription.cancel()
		}
	}()
	for {
		var message protocol.Envelope
		if err := wsjson.Read(ctx, conn, &message); err != nil {
			return err
		}
		if message.Type != protocol.MessageTypeRequest {
			if message.Type == protocol.MessageTypeCancel {
				jobsMu.Lock()
				if cancel := cancels[message.ID]; cancel != nil {
					cancel()
				}
				jobsMu.Unlock()
			}
			continue
		}
		if message.Method == http.MethodPost && message.Path == protocol.DirectClosePath {
			if err := c.handleJob(ctx, conn, writeMu, message); err != nil {
				return err
			}
			continue
		}
		if message.Path == "/event" && message.SubscriptionID != "" {
			response := protocol.Envelope{ID: message.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK}
			deferAck := false
			if message.Method == http.MethodDelete {
				subscriptionsMu.Lock()
				subscription := subscriptions[message.SubscriptionID]
				delete(subscriptions, message.SubscriptionID)
				subscriptionsMu.Unlock()
				if subscription.cancel != nil {
					subscription.cancel()
				}
			} else if message.Method == http.MethodGet {
				subscriptionsMu.Lock()
				old := subscriptions[message.SubscriptionID]
				subscriptionsMu.Unlock()
				if old.cancel != nil {
					old.cancel()
				}
				subCtx, cancel := context.WithCancel(requestCtx)
				subscriptionsMu.Lock()
				generation++
				myGeneration := generation
				subscriptions[message.SubscriptionID] = eventSubscription{cancel: cancel, generation: myGeneration}
				subscriptionsMu.Unlock()
				if c.EventHandler == nil {
					removeSubscription(message.SubscriptionID, myGeneration)
					response.OK = false
					response.Status = http.StatusNotImplemented
					response.Error = "event handler is not configured"
				} else {
					jobsMu.Lock()
					cancels[message.ID] = cancel
					jobsMu.Unlock()
					emit := func(event protocol.Envelope) error {
						event.Type = protocol.MessageTypeEvent
						event.SubscriptionID = message.SubscriptionID
						writeCtx, cancelWrite := context.WithTimeout(ctx, 10*time.Second)
						defer cancelWrite()
						writeMu.Lock()
						err := writeBoundedEnvelope(writeCtx, conn, event)
						writeMu.Unlock()
						if errors.Is(err, errEnvelopeOversize) {
							c.logger().Warn("dropping oversized tunnel event")
							return nil
						}
						return err
					}
					job := tunnelJob{ctx: subCtx, message: message, event: func(eventCtx context.Context, eventMessage protocol.Envelope) error {
						defer releaseTunnelCancel(jobsMu, cancels, eventMessage.ID)
						if err := c.EventHandler(eventCtx, eventMessage, emit); err != nil {
							wasCanceled := eventCtx.Err() != nil
							removeSubscription(eventMessage.SubscriptionID, myGeneration)
							if wasCanceled {
								return nil
							}
							response := protocol.Envelope{ID: eventMessage.ID, Type: protocol.MessageTypeResponse, OK: false, Status: http.StatusInternalServerError, Error: err.Error()}
							writeMu.Lock()
							writeErr := writeBoundedEnvelope(ctx, conn, response)
							writeMu.Unlock()
							return writeErr
						}
						if eventCtx.Err() != nil {
							removeSubscription(eventMessage.SubscriptionID, myGeneration)
							return nil
						}
						response := protocol.Envelope{ID: eventMessage.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK}
						writeMu.Lock()
						writeErr := writeBoundedEnvelope(ctx, conn, response)
						writeMu.Unlock()
						if eventCtx.Err() != nil {
							removeSubscription(eventMessage.SubscriptionID, myGeneration)
						}
						return writeErr
					}}
					deferAck = true
					if !c.tryEnqueue(fast, job, "fast", message.SubscriptionID) {
						deferAck = false
						cancel()
						jobsMu.Lock()
						delete(cancels, message.ID)
						jobsMu.Unlock()
						subscriptionsMu.Lock()
						if current := subscriptions[message.SubscriptionID]; current.generation == myGeneration {
							delete(subscriptions, message.SubscriptionID)
						}
						subscriptionsMu.Unlock()
						response.OK = false
						response.Status = http.StatusTooManyRequests
						response.Error = "agent queue saturated"
					}
				}
			} else {
				response.OK = false
				response.Status = http.StatusMethodNotAllowed
				response.Error = "unsupported event subscription method"
			}

			if !deferAck {
				writeMu.Lock()
				err := writeBoundedEnvelope(ctx, conn, response)
				writeMu.Unlock()
				if err != nil {
					return err
				}
			}
			continue
		}

		jobCtx, cancel := context.WithCancel(requestCtx)
		if message.TimeoutMS > 0 {
			cancel()
			jobCtx, cancel = context.WithTimeout(requestCtx, time.Duration(message.TimeoutMS)*time.Millisecond)
		}
		jobsMu.Lock()
		cancels[message.ID] = cancel
		jobsMu.Unlock()
		queue := fast
		queueName := "fast"
		if heavyRequest(message) {
			queue = heavy
			queueName = "heavy"
		}
		if !c.tryEnqueue(queue, tunnelJob{ctx: jobCtx, message: message}, queueName, "") {
			cancel()
			jobsMu.Lock()
			delete(cancels, message.ID)
			jobsMu.Unlock()
			if err := c.writeResponse(ctx, conn, writeMu, protocol.Envelope{ID: message.ID, Type: protocol.MessageTypeResponse, Status: http.StatusTooManyRequests, Error: "agent queue saturated"}); err != nil {
				return err
			}
		}
	}
}

func heavyRequest(m protocol.Envelope) bool {
	parts := strings.Split(strings.Trim(m.Path, "/"), "/")
	sessionMessage := len(parts) == 3 && parts[0] == "session" && parts[2] == "message"
	_, _, exactMessage := protocol.ExactMessagePathIDs(m.Method, m.Path)
	blobRead := isMessageBlobNamespace(m.Path)
	attachments := strings.HasPrefix(m.Path, "/cm/attachments") && (m.Path == "/cm/attachments" || strings.HasPrefix(m.Path, "/cm/attachments/"))
	return (m.Method == http.MethodGet || m.Method == http.MethodPost) && sessionMessage || exactMessage || blobRead || m.Method == http.MethodPost && attachments || m.Method == http.MethodGet && (m.Path == "/file/content" || m.Path == "/cm/session-catalog")
}

func (c *TunnelClient) logQueueSaturation(message protocol.Envelope, queueName string, queue chan tunnelJob, subscriptionID string) {
	c.logger().Warn("agent queue saturated",
		zap.String("queue", queueName),
		zap.Int("queueLength", len(queue)),
		zap.Int("queueCapacity", cap(queue)),
		zap.String("method", message.Method),
		zap.String("path", message.Path),
		zap.String("requestID", message.ID),
		zap.String("subscriptionID", subscriptionID),
	)
}

func (c *TunnelClient) tryEnqueue(queue chan tunnelJob, job tunnelJob, queueName, subscriptionID string) bool {
	select {
	case queue <- job:
		return true
	default:
		c.logQueueSaturation(job.message, queueName, queue, subscriptionID)
		return false
	}
}

func (c *TunnelClient) handleJob(ctx context.Context, conn *websocket.Conn, writeMu *sync.Mutex, message protocol.Envelope) error {
	select {
	case <-ctx.Done():
		return nil
	default:
	}
	response := protocol.Envelope{ID: message.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK}
	if c.Handler != nil {
		handled, err := c.Handler(ctx, message)
		response = handled
		if err != nil {
			response.OK = false
			response.Status = http.StatusInternalServerError
			response.Error = err.Error()
		}
	} else {
		response.Body = json.RawMessage(`{"ok":true}`)
	}
	response.ID, response.Type = message.ID, protocol.MessageTypeResponse
	select {
	case <-ctx.Done():
		return nil
	default:
	}
	return c.writeResponse(ctx, conn, writeMu, response)
}

func (c *TunnelClient) writeResponse(ctx context.Context, conn *websocket.Conn, mu *sync.Mutex, response protocol.Envelope) error {
	mu.Lock()
	defer mu.Unlock()
	data, err := json.Marshal(response)
	if err != nil {
		return err
	}
	if len(data) > protocol.MaxSerializedEnvelope {
		response = protocol.Envelope{ID: response.ID, Type: protocol.MessageTypeResponse, OK: false, Status: http.StatusBadGateway, Error: "response exceeds the tunnel safety limit"}
	}
	return wsjson.Write(ctx, conn, response)
}

func writeBoundedEnvelope(ctx context.Context, conn *websocket.Conn, response protocol.Envelope) error {
	data, err := json.Marshal(response)
	if err != nil {
		return err
	}
	if len(data) > protocol.MaxSerializedEnvelope {
		return errEnvelopeOversize
	}
	return wsjson.Write(ctx, conn, response)
}

func (c *TunnelClient) heartbeatLoop(ctx context.Context, conn *websocket.Conn, writeMu *sync.Mutex) error {
	interval := c.Heartbeat
	if interval == 0 {
		interval = 15 * time.Second
	}

	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
			message := protocol.Envelope{ID: fmt.Sprintf("hb_%d", time.Now().UnixNano()), Type: protocol.MessageTypeHeartbeat}
			writeMu.Lock()
			err := wsjson.Write(ctx, conn, message)
			writeMu.Unlock()
			if err != nil {
				return err
			}
		}
	}
}

func (c *TunnelClient) diagnosticLoop(ctx context.Context, conn *websocket.Conn, writeMu *sync.Mutex) error {
	diagnostics := c.Diagnostics
	for {
		var diagnostic protocol.AgentDiagnostic
		if c.DiagnosticEmitter != nil {
			var ok bool
			diagnostic, ok = c.DiagnosticEmitter.next(ctx)
			if !ok {
				return ctx.Err()
			}
		} else {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case varDiagnostic, ok := <-diagnostics:
				if !ok {
					diagnostics = nil
					continue
				}
				diagnostic = varDiagnostic
			}
		}
		err := c.writeDiagnostic(ctx, conn, writeMu, diagnostic)
		if c.DiagnosticEmitter != nil {
			c.DiagnosticEmitter.processed()
		}
		if err != nil {
			return err
		}
	}
}

// piNotifyLoop 把 Pi 通知事件逐个写给 Cloud（ADR-0099）。写失败让连接重建，
// 事件留在队列里重发；Cloud 按来源键去重。
func (c *TunnelClient) piNotifyLoop(ctx context.Context, conn *websocket.Conn, writeMu *sync.Mutex) error {
	emitter := c.PiNotifyEmitter
	for {
		event, ok := emitter.next(ctx)
		if !ok {
			return ctx.Err()
		}
		if err := event.Validate(); err != nil {
			emitter.processed()
			continue
		}
		body, err := json.Marshal(event)
		if err != nil || len(body) > protocol.MaxPiNotifyBodyBytes {
			emitter.processed()
			continue
		}
		envelope := protocol.Envelope{Type: protocol.MessageTypeAgentPiNotify, Body: body}
		writeMu.Lock()
		err = writeBoundedEnvelope(ctx, conn, envelope)
		writeMu.Unlock()
		if err != nil {
			return err
		}
		emitter.processed()
	}
}

func (c *TunnelClient) writeDiagnostic(ctx context.Context, conn *websocket.Conn, writeMu *sync.Mutex, diagnostic protocol.AgentDiagnostic) error {
	if err := diagnostic.Validate(); err != nil {
		c.logger().Warn("agent tunnel diagnostic invalid; discarded")
		return nil
	}
	occurredAt, _ := time.Parse(time.RFC3339Nano, diagnostic.OccurredAt)
	age := time.Since(occurredAt)
	if age > diagnosticQueueMaxAge || age < -diagnosticQueueMaxAge {
		c.logger().Warn("agent tunnel diagnostic expired; discarded")
		return nil
	}
	body, err := json.Marshal(diagnostic)
	if err != nil {
		c.logger().Warn("agent tunnel diagnostic marshal failed; discarded")
		return nil
	}
	envelope := protocol.Envelope{Type: protocol.MessageTypeAgentDiagnostic, Body: body}
	writeMu.Lock()
	err = writeBoundedEnvelope(ctx, conn, envelope)
	writeMu.Unlock()
	return err
}

func UnsupportedBackendHandler(ctx context.Context, request protocol.Envelope) (protocol.Envelope, error) {
	return protocol.Envelope{
		ID:     request.ID,
		Type:   protocol.MessageTypeResponse,
		Status: http.StatusNotImplemented,
		OK:     false,
		Error:  "backend runtime is not yet available",
	}, nil
}

func (c *TunnelClient) setStatus(status string) {
	if c.OnStatus != nil {
		c.OnStatus(status)
	}
}

func (c *TunnelClient) tunnelURL() (string, error) {
	base, err := url.Parse(c.CloudURL)
	if err != nil {
		return "", err
	}
	if base.Scheme == "https" {
		base.Scheme = "wss"
	} else {
		base.Scheme = "ws"
	}
	base.Path = "/agent/connect"
	query := base.Query()
	query.Set("deviceId", c.DeviceID)
	if c.BackendKind != "" {
		query.Set("backendKind", c.BackendKind)
	}
	base.RawQuery = query.Encode()
	return base.String(), nil
}

func (c *TunnelClient) logger() *zap.Logger {
	if c.Logger != nil {
		return c.Logger
	}
	return zap.L()
}

func responseSummary(response *http.Response) string {
	if response == nil {
		return ""
	}
	var body string
	if response.Body != nil {
		data, _ := io.ReadAll(io.LimitReader(response.Body, 4096))
		_ = response.Body.Close()
		body = strings.TrimSpace(string(data))
	}
	if body == "" {
		return fmt.Sprintf(" (http_status=%d)", response.StatusCode)
	}
	return fmt.Sprintf(" (http_status=%d body=%q)", response.StatusCode, body)
}
