package agent

import (
	"context"
	"encoding/json"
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
	HTTPClient   *http.Client
	Reconnect    time.Duration
	Heartbeat    time.Duration
	Handler      RequestHandler
	EventHandler EventHandler
	OnStatus     func(string)
	Logger       *zap.Logger
}

type RequestHandler func(context.Context, protocol.Envelope) (protocol.Envelope, error)
type EventHandler func(context.Context, protocol.Envelope, func(protocol.Envelope) error) error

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
	c.setStatus("connected")
	c.logger().Info("agent tunnel connected", zap.String("cloudURL", c.CloudURL), zap.String("deviceID", c.DeviceID))

	return c.messageLoop(ctx, conn)
}

func (c *TunnelClient) messageLoop(ctx context.Context, conn *websocket.Conn) error {
	var writeMu sync.Mutex
	done := make(chan error, 1)
	go func() {
		done <- c.readLoop(ctx, conn, &writeMu)
	}()
	go func() {
		done <- c.heartbeatLoop(ctx, conn, &writeMu)
	}()

	select {
	case <-ctx.Done():
		return ctx.Err()
	case err := <-done:
		return err
	}
}

func (c *TunnelClient) readLoop(ctx context.Context, conn *websocket.Conn, writeMu *sync.Mutex) error {
	subscriptions := map[string]context.CancelFunc{}
	defer func() {
		for _, cancel := range subscriptions {
			cancel()
		}
	}()
	for {
		var message protocol.Envelope
		if err := wsjson.Read(ctx, conn, &message); err != nil {
			return err
		}
		if message.Type != protocol.MessageTypeRequest {
			continue
		}
		if message.Path == "/event" && message.SubscriptionID != "" {
			response := protocol.Envelope{ID: message.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK}
			if message.Method == http.MethodDelete {
				if cancel := subscriptions[message.SubscriptionID]; cancel != nil {
					cancel()
					delete(subscriptions, message.SubscriptionID)
				}
			} else if message.Method == http.MethodGet {
				if cancel := subscriptions[message.SubscriptionID]; cancel != nil {
					cancel()
				}
				subCtx, cancel := context.WithCancel(ctx)
				subscriptions[message.SubscriptionID] = cancel
				if c.EventHandler == nil {
					response.OK = false
					response.Status = http.StatusNotImplemented
					response.Error = "event handler is not configured"
				} else {
					emit := func(event protocol.Envelope) error {
						event.Type = protocol.MessageTypeEvent
						event.SubscriptionID = message.SubscriptionID
						writeMu.Lock()
						err := wsjson.Write(ctx, conn, event)
						writeMu.Unlock()
						return err
					}
					if err := c.EventHandler(subCtx, message, emit); err != nil {
						cancel()
						delete(subscriptions, message.SubscriptionID)
						response.OK = false
						response.Status = http.StatusInternalServerError
						response.Error = err.Error()
					}
				}
			} else {
				response.OK = false
				response.Status = http.StatusMethodNotAllowed
				response.Error = "unsupported event subscription method"
			}

			writeMu.Lock()
			err := wsjson.Write(ctx, conn, response)
			writeMu.Unlock()
			if err != nil {
				return err
			}
			continue
		}

		response := protocol.Envelope{ID: message.ID, Type: protocol.MessageTypeResponse, OK: true, Status: http.StatusOK}
		if c.Handler != nil {
			handled, err := c.Handler(ctx, message)
			response = handled
			response.ID = message.ID
			response.Type = protocol.MessageTypeResponse
			if err != nil {
				response.OK = false
				response.Status = http.StatusInternalServerError
				response.Error = err.Error()
			}
		} else {
			response.Body = json.RawMessage(`{"ok":true}`)
		}

		writeMu.Lock()
		err := wsjson.Write(ctx, conn, response)
		writeMu.Unlock()
		if err != nil {
			return err
		}
	}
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
