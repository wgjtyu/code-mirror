// Package acp implements the client half of the Agent Client Protocol (ACP v1)
// used by the Antigravity CLI backend (ADR-0163, ADR-0164).
//
// The client owns one long-lived `agy acp` child process and speaks
// newline-delimited JSON-RPC over its stdin/stdout. Server-initiated requests
// (notably session/request_permission) are routed to a caller-supplied handler;
// session/update notifications are delivered to a caller-supplied listener.
package acp

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"sync"
	"sync/atomic"
	"time"
)

// ProtocolVersion is the ACP protocol version this client implements.
const ProtocolVersion = 1

// MaxLineBytes bounds one JSON-RPC message. Agent output stays well below this;
// the limit exists so a broken or hostile child cannot exhaust Agent memory.
const MaxLineBytes = 4 << 20

// CloseGrace is how long Close waits for a clean exit before killing the child.
const CloseGrace = 3 * time.Second

// RPCError is a JSON-RPC error returned by the agent.
type RPCError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func (e *RPCError) Error() string {
	return fmt.Sprintf("acp: %s (code %d)", e.Message, e.Code)
}

// IsAuthenticationRequired reports whether the agent rejected a request because
// no usable credentials are cached (ACP error -32000).
func IsAuthenticationRequired(err error) bool {
	var rpcErr *RPCError
	return errors.As(err, &rpcErr) && rpcErr.Code == -32000
}

// RequestHandler answers an agent-initiated request. Returning an error sends a
// JSON-RPC error response with the same code and message.
type RequestHandler func(method string, params json.RawMessage) (any, error)

// NotificationHandler receives agent notifications such as session/update.
type NotificationHandler func(method string, params json.RawMessage)

// Options configures a Client.
type Options struct {
	BinaryPath string
	Args       []string
	WorkDir    string
	Env        []string
	// OnRequest handles agent-initiated requests. Required for permission
	// prompts; requests are rejected when nil.
	OnRequest RequestHandler
	// OnNotification receives agent notifications. Notifications are dropped
	// when nil.
	OnNotification NotificationHandler
}

type pendingCall struct {
	ch chan rpcResponse
}

type rpcResponse struct {
	Result json.RawMessage
	Err    *RPCError
}

// Client is one ACP connection to an `agy acp` child process.
type Client struct {
	cmd            *exec.Cmd
	stdin          io.WriteCloser
	stdout         io.ReadCloser
	stderr         io.ReadCloser
	opts           Options
	onRequest      RequestHandler
	onNotification NotificationHandler

	writeMu sync.Mutex
	handler sync.RWMutex
	mu      sync.Mutex
	pending map[int64]*pendingCall
	nextID  int64
	closed  bool

	done     chan struct{}
	readErr  error
	readErrM sync.Mutex

	// onExit runs exactly once after the reader stops.
	onExit func(error)
}

// Start launches the ACP server process and begins reading its output.
func Start(opts Options) (*Client, error) {
	if opts.BinaryPath == "" {
		return nil, errors.New("acp: binary path is required")
	}
	cmd := exec.Command(opts.BinaryPath, opts.Args...)
	cmd.Dir = opts.WorkDir
	if len(opts.Env) > 0 {
		cmd.Env = opts.Env
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("acp: stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, fmt.Errorf("acp: stdout pipe: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return nil, fmt.Errorf("acp: stderr pipe: %w", err)
	}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("acp: start %s: %w", opts.BinaryPath, err)
	}
	client := &Client{
		cmd:            cmd,
		stdin:          stdin,
		stdout:         stdout,
		stderr:         stderr,
		opts:           opts,
		onRequest:      opts.OnRequest,
		onNotification: opts.OnNotification,
		pending:        make(map[int64]*pendingCall),
		done:           make(chan struct{}),
	}
	go client.readLoop()
	go func() { _, _ = io.Copy(io.Discard, stderr) }()
	return client, nil
}

// SetHandlers replaces the request and notification handlers. The runtime calls
// it after construction so the handlers can reference the runtime itself.
func (c *Client) SetHandlers(onRequest RequestHandler, onNotification NotificationHandler) {
	c.handler.Lock()
	c.onRequest = onRequest
	c.onNotification = onNotification
	c.handler.Unlock()
}

// OnExit registers a callback that runs once when the reader loop ends. It is
// used to surface an unexpected child exit to the runtime supervisor.
func (c *Client) OnExit(fn func(error)) {
	c.mu.Lock()
	c.onExit = fn
	c.mu.Unlock()
}

// PID returns the child process id, or 0 when the process is gone.
func (c *Client) PID() int {
	if c.cmd == nil || c.cmd.Process == nil {
		return 0
	}
	return c.cmd.Process.Pid
}

// Done is closed when the reader loop exits.
func (c *Client) Done() <-chan struct{} { return c.done }

// Err returns the terminal reader error, if any.
func (c *Client) Err() error {
	c.readErrM.Lock()
	defer c.readErrM.Unlock()
	return c.readErr
}

// Call sends one request and waits for its response.
func (c *Client) Call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	id := atomic.AddInt64(&c.nextID, 1)
	call := &pendingCall{ch: make(chan rpcResponse, 1)}
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil, errors.New("acp: client is closed")
	}
	c.pending[id] = call
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		delete(c.pending, id)
		c.mu.Unlock()
	}()

	rawParams, err := json.Marshal(params)
	if err != nil {
		return nil, fmt.Errorf("acp: marshal %s params: %w", method, err)
	}
	message := map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": json.RawMessage(rawParams)}
	if err := c.writeMessage(message); err != nil {
		return nil, err
	}

	select {
	case <-ctx.Done():
		c.notifyCancel(id, method)
		return nil, ctx.Err()
	case response := <-call.ch:
		if response.Err != nil {
			return nil, response.Err
		}
		return response.Result, nil
	case <-c.done:
		return nil, fmt.Errorf("acp: connection closed: %w", c.Err())
	}
}

// Notify sends one notification without waiting for a response.
func (c *Client) Notify(method string, params any) error {
	return c.writeMessage(map[string]any{"jsonrpc": "2.0", "method": method, "params": params})
}

// notifyCancel tells the agent that a request was abandoned by the client.
func (c *Client) notifyCancel(id int64, method string) {
	_ = c.writeMessage(map[string]any{
		"jsonrpc": "2.0",
		"method":  "$/cancelRequest",
		"params":  map[string]any{"id": id, "method": method},
	})
}

// Close shuts the child down: stdin closes first, then the process is killed
// after CloseGrace. It is idempotent.
func (c *Client) Close() error {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil
	}
	c.closed = true
	c.mu.Unlock()

	_ = c.stdin.Close()
	if c.cmd != nil && c.cmd.Process != nil {
		waited := make(chan struct{})
		go func() {
			_, _ = c.cmd.Process.Wait()
			close(waited)
		}()
		select {
		case <-waited:
		case <-time.After(CloseGrace):
			_ = c.cmd.Process.Kill()
			<-waited
		}
	}
	<-c.done
	return nil
}

func (c *Client) writeMessage(message any) error {
	payload, err := json.Marshal(message)
	if err != nil {
		return fmt.Errorf("acp: marshal message: %w", err)
	}
	if len(payload) > MaxLineBytes {
		return errors.New("acp: message too large")
	}
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	if _, err := c.stdin.Write(append(payload, '\n')); err != nil {
		return fmt.Errorf("acp: write: %w", err)
	}
	return nil
}

type inboundMessage struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params"`
	Result  json.RawMessage `json:"result"`
	Error   *RPCError       `json:"error"`
}

func (c *Client) readLoop() {
	reader := bufio.NewReaderSize(c.stdout, 64<<10)
	var terminal error
	defer func() {
		c.readErrM.Lock()
		c.readErr = terminal
		c.readErrM.Unlock()
		c.mu.Lock()
		c.closed = true
		onExit := c.onExit
		c.mu.Unlock()
		for _, call := range c.pending {
			select {
			case call.ch <- rpcResponse{Err: &RPCError{Code: -32000, Message: "connection closed"}}:
			default:
			}
		}
		close(c.done)
		if onExit != nil {
			onExit(terminal)
		}
	}()

	for {
		line, err := readLine(reader)
		if err != nil {
			if !errors.Is(err, io.EOF) {
				terminal = err
			}
			return
		}
		if len(line) == 0 {
			continue
		}
		var message inboundMessage
		if err := json.Unmarshal(line, &message); err != nil {
			terminal = fmt.Errorf("acp: decode message: %w", err)
			return
		}
		c.dispatch(message)
	}
}

// readLine reads one newline-delimited message with a bounded size.
func readLine(reader *bufio.Reader) ([]byte, error) {
	var buffer []byte
	for {
		chunk, err := reader.ReadSlice('\n')
		if len(buffer)+len(chunk) > MaxLineBytes {
			return nil, errors.New("acp: message exceeds size limit")
		}
		buffer = append(buffer, chunk...)
		if err == nil {
			break
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		if errors.Is(err, io.EOF) && len(buffer) > 0 {
			break
		}
		return nil, err
	}
	// Trim the trailing newline (and an optional carriage return).
	for len(buffer) > 0 && (buffer[len(buffer)-1] == '\n' || buffer[len(buffer)-1] == '\r') {
		buffer = buffer[:len(buffer)-1]
	}
	return buffer, nil
}

func (c *Client) dispatch(message inboundMessage) {
	hasID := len(message.ID) > 0 && string(message.ID) != "null"
	switch {
	case hasID && message.Method != "":
		// 处理器可能等待人工审批，不能阻塞读取循环；否则取消与其他通知会
		// 被卡住。响应写入由 writeMu 串行化。
		go c.handleRequest(message)
	case hasID:
		var id int64
		if err := json.Unmarshal(message.ID, &id); err != nil {
			return
		}
		c.mu.Lock()
		call := c.pending[id]
		c.mu.Unlock()
		if call == nil {
			return
		}
		select {
		case call.ch <- rpcResponse{Result: message.Result, Err: message.Error}:
		default:
		}
	case message.Method != "":
		c.handler.RLock()
		onNotification := c.onNotification
		c.handler.RUnlock()
		if onNotification != nil {
			onNotification(message.Method, message.Params)
		}
	}
}

func (c *Client) handleRequest(message inboundMessage) {
	// 入站 ID 已通过 JSON 解码。保留数字或字符串，回复时不得改变其类型。
	id := message.ID
	switch id[0] {
	case '"', '-', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9':
	default:
		return
	}
	c.handler.RLock()
	onRequest := c.onRequest
	c.handler.RUnlock()
	if onRequest == nil {
		c.writeResponse(id, nil, &RPCError{Code: -32601, Message: "client does not handle " + message.Method})
		return
	}
	result, err := onRequest(message.Method, message.Params)
	if err != nil {
		var rpcErr *RPCError
		if !errors.As(err, &rpcErr) {
			rpcErr = &RPCError{Code: -32603, Message: err.Error()}
		}
		c.writeResponse(id, nil, rpcErr)
		return
	}
	c.writeResponse(id, result, nil)
}

func (c *Client) writeResponse(id json.RawMessage, result any, rpcErr *RPCError) {
	message := map[string]any{"jsonrpc": "2.0", "id": id}
	if rpcErr != nil {
		message["error"] = rpcErr
	} else {
		message["result"] = result
	}
	_ = c.writeMessage(message)
}
