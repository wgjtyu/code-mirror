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
	CloudURL     string
	DeviceID     string
	DeviceToken  string
	BackendKind  string
	HTTPClient   *http.Client
	Reconnect    time.Duration
	Heartbeat    time.Duration
	Handler      RequestHandler
	EventHandler EventHandler
	OnStatus     func(string)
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
	done := make(chan error, 2)
	go func() {
		done <- c.readLoop(connCtx, conn, &writeMu, fast, heavy, &jobsMu, cancels)
	}()
	go func() {
		done <- c.heartbeatLoop(connCtx, conn, &writeMu)
	}()

	var result error
	producerResult := false
	select {
	case <-ctx.Done():
		result = ctx.Err()
	case result = <-workerErr:
	case result = <-done:
		producerResult = true
	}
	cancel()
	// Both producers must stop before queues are closed.
	first, second := error(nil), error(nil)
	if producerResult {
		first = result
		second = <-done
	} else {
		first = <-done
		second = <-done
	}
	if result == nil || result == context.Canceled || result == context.DeadlineExceeded {
		if first != nil && first != context.Canceled && first != context.DeadlineExceeded {
			result = first
		} else if second != nil && second != context.Canceled && second != context.DeadlineExceeded {
			result = second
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

func (c *TunnelClient) readLoop(ctx context.Context, conn *websocket.Conn, writeMu *sync.Mutex, fast, heavy chan tunnelJob, jobsMu *sync.Mutex, cancels map[string]context.CancelFunc) error {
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
				subCtx, cancel := context.WithCancel(ctx)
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

		jobCtx, cancel := context.WithCancel(ctx)
		if message.TimeoutMS > 0 {
			cancel()
			jobCtx, cancel = context.WithTimeout(ctx, time.Duration(message.TimeoutMS)*time.Millisecond)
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
		zap.String("projectPath", message.ProjectPath),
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
