package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"sync"
	"time"

	"code-mirror/packages/protocol"
	"nhooyr.io/websocket"
	"nhooyr.io/websocket/wsjson"
)

type TunnelClient struct {
	CloudURL    string
	DeviceID    string
	DeviceToken string
	HTTPClient  *http.Client
	Reconnect   time.Duration
	Heartbeat   time.Duration
	Handler     RequestHandler
}

type RequestHandler func(context.Context, protocol.Envelope) (protocol.Envelope, error)

func (c *TunnelClient) Run(ctx context.Context) error {
	if c.Reconnect == 0 {
		c.Reconnect = 3 * time.Second
	}

	for {
		if err := c.runOnce(ctx); err != nil && ctx.Err() != nil {
			return ctx.Err()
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
	conn, _, err := websocket.Dial(ctx, tunnelURL, &websocket.DialOptions{
		HTTPClient: c.HTTPClient,
		HTTPHeader: headers,
	})
	if err != nil {
		return err
	}
	defer conn.Close(websocket.StatusNormalClosure, "")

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
	for {
		var message protocol.Envelope
		if err := wsjson.Read(ctx, conn, &message); err != nil {
			return err
		}
		if message.Type != protocol.MessageTypeRequest {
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
