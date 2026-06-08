package agent

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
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
}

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

	return c.heartbeatLoop(ctx, conn)
}

func (c *TunnelClient) heartbeatLoop(ctx context.Context, conn *websocket.Conn) error {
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
			if err := wsjson.Write(ctx, conn, message); err != nil {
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
