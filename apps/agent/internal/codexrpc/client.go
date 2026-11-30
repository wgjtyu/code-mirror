package codexrpc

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

// MaxLineBytes 限制单行 JSON-RPC 消息体大小。thread/read 可能包含多轮完整历史，
// 因此上限留出 16 MiB，避免大型会话截断，同时防止异常子进程耗尽内存。
const MaxLineBytes = 16 << 20

// CloseGrace 是关闭客户端时等待子进程优雅退出的最长时间。
const CloseGrace = 3 * time.Second

// RPCError 表示 Codex App Server 返回的 JSON-RPC 错误。
type RPCError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

func (e *RPCError) Error() string {
	return fmt.Sprintf("codexrpc: %s (code %d)", e.Message, e.Code)
}

// RequestHandler 处理服务端发起的双向请求（审批、提问等）。
type RequestHandler func(method string, params json.RawMessage) (any, error)

// NotificationHandler 接收服务端推送的流式通知。
type NotificationHandler func(method string, params json.RawMessage)

type Options struct {
	BinaryPath     string
	Args           []string
	WorkDir        string
	Env            []string
	OnRequest      RequestHandler
	OnNotification NotificationHandler
}

type pendingCall struct {
	ch chan rpcResponse
}

type rpcResponse struct {
	Result json.RawMessage
	Err    *RPCError
}

// Client 表示一条到 `codex app-server --stdio` 子进程的常驻 JSON-RPC 连接。
type Client struct {
	cmd            *exec.Cmd
	stdin          io.WriteCloser
	stdout         io.ReadCloser
	stderr         io.ReadCloser
	onRequest      RequestHandler
	onNotification NotificationHandler

	writeMu  sync.Mutex
	handler  sync.RWMutex
	mu       sync.Mutex
	pending  map[int64]*pendingCall
	nextID   int64
	closed   bool
	done     chan struct{}
	readErr  error
	readErrM sync.Mutex
	onExit   func(error)
}

// Start 启动 Codex App Server 子进程并开始读取标准输出事件循环。
func Start(opts Options) (*Client, error) {
	if opts.BinaryPath == "" {
		return nil, errors.New("codexrpc: binary path is required")
	}
	cmd := exec.Command(opts.BinaryPath, opts.Args...)
	cmd.Dir = opts.WorkDir
	if len(opts.Env) > 0 {
		cmd.Env = opts.Env
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("codexrpc: stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, fmt.Errorf("codexrpc: stdout pipe: %w", err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		return nil, fmt.Errorf("codexrpc: stderr pipe: %w", err)
	}
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		_ = stderr.Close()
		return nil, fmt.Errorf("codexrpc: start %s: %w", opts.BinaryPath, err)
	}
	client := &Client{
		cmd:            cmd,
		stdin:          stdin,
		stdout:         stdout,
		stderr:         stderr,
		onRequest:      opts.OnRequest,
		onNotification: opts.OnNotification,
		pending:        map[int64]*pendingCall{},
		done:           make(chan struct{}),
	}
	go io.Copy(io.Discard, stderr)
	go client.readLoop()
	return client, nil
}

func (c *Client) SetHandlers(onRequest RequestHandler, onNotification NotificationHandler) {
	c.handler.Lock()
	c.onRequest = onRequest
	c.onNotification = onNotification
	c.handler.Unlock()
}

func (c *Client) OnExit(fn func(error)) {
	c.mu.Lock()
	if c.closed {
		err := c.ReadErr()
		c.mu.Unlock()
		if fn != nil {
			fn(err)
		}
		return
	}
	c.onExit = fn
	c.mu.Unlock()
}

func (c *Client) PID() int {
	if c.cmd == nil || c.cmd.Process == nil {
		return 0
	}
	return c.cmd.Process.Pid
}

func (c *Client) Done() <-chan struct{} {
	return c.done
}

func (c *Client) ReadErr() error {
	c.readErrM.Lock()
	defer c.readErrM.Unlock()
	return c.readErr
}

func (c *Client) Close() error {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		<-c.done
		return nil
	}
	c.closed = true
	c.mu.Unlock()

	_ = c.stdin.Close()
	select {
	case <-c.done:
		return nil
	case <-time.After(CloseGrace):
	}
	if c.cmd.Process != nil {
		_ = c.cmd.Process.Kill()
	}
	<-c.done
	return nil
}

type wireEnvelope struct {
	ID     json.RawMessage `json:"id,omitempty"`
	Method string          `json:"method,omitempty"`
	Params json.RawMessage `json:"params,omitempty"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  *RPCError       `json:"error,omitempty"`
}

func (c *Client) readLoop() {
	scanner := bufio.NewScanner(c.stdout)
	scanner.Buffer(make([]byte, 64*1024), MaxLineBytes)

	var scanErr error
	for scanner.Scan() {
		line := scanner.Bytes()
		if len(line) == 0 {
			continue
		}
		var env wireEnvelope
		if err := json.Unmarshal(line, &env); err != nil {
			continue
		}
		hasID := len(env.ID) > 0 && string(env.ID) != "null"
		switch {
		case env.Method != "" && hasID:
			// 服务端发起的审批或提问请求可能长时间等待用户操作，必须放到独立
			// goroutine，避免阻塞后续通知和响应。
			go c.handleServerRequest(env.ID, env.Method, env.Params)
		case env.Method != "":
			c.handler.RLock()
			notify := c.onNotification
			c.handler.RUnlock()
			if notify != nil {
				notify(env.Method, env.Params)
			}
		case hasID:
			c.handleResponse(env.ID, env.Result, env.Error)
		}
	}
	scanErr = scanner.Err()
	waitErr := c.cmd.Wait()
	if scanErr == nil {
		scanErr = waitErr
	}
	if scanErr == nil {
		scanErr = io.EOF
	}
	c.finish(scanErr)
}

func (c *Client) finish(err error) {
	c.readErrM.Lock()
	c.readErr = err
	c.readErrM.Unlock()

	c.mu.Lock()
	c.closed = true
	pending := c.pending
	c.pending = map[int64]*pendingCall{}
	onExit := c.onExit
	c.onExit = nil
	c.mu.Unlock()

	for _, call := range pending {
		call.ch <- rpcResponse{Err: &RPCError{Code: -32099, Message: err.Error()}}
	}
	close(c.done)
	if onExit != nil {
		onExit(err)
	}
}

func (c *Client) handleResponse(rawID json.RawMessage, result json.RawMessage, rpcErr *RPCError) {
	var id int64
	if err := json.Unmarshal(rawID, &id); err != nil {
		return
	}
	c.mu.Lock()
	call := c.pending[id]
	delete(c.pending, id)
	c.mu.Unlock()
	if call == nil {
		return
	}
	call.ch <- rpcResponse{Result: result, Err: rpcErr}
}

func (c *Client) handleServerRequest(rawID json.RawMessage, method string, params json.RawMessage) {
	c.handler.RLock()
	handler := c.onRequest
	c.handler.RUnlock()
	if handler == nil {
		_ = c.writeJSON(map[string]any{
			"id":    rawID,
			"error": RPCError{Code: -32601, Message: "client does not handle " + method},
		})
		return
	}
	result, err := handler(method, params)
	if err != nil {
		rpcErr := &RPCError{Code: -32000, Message: err.Error()}
		var existing *RPCError
		if errors.As(err, &existing) {
			rpcErr = existing
		}
		_ = c.writeJSON(map[string]any{
			"id":    rawID,
			"error": rpcErr,
		})
		return
	}
	_ = c.writeJSON(map[string]any{
		"id":     rawID,
		"result": result,
	})
}

func (c *Client) writeJSON(payload any) error {
	encoded, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	_, err = c.stdin.Write(encoded)
	return err
}

// Call 发送一个 JSON-RPC 请求并等待匹配 ID 的回包。
func (c *Client) Call(ctx context.Context, method string, params any, out any) error {
	id := atomic.AddInt64(&c.nextID, 1)
	call := &pendingCall{ch: make(chan rpcResponse, 1)}

	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return errors.New("codexrpc: client is closed")
	}
	c.pending[id] = call
	c.mu.Unlock()

	request := map[string]any{"id": id, "method": method}
	if params != nil {
		request["params"] = params
	}
	if err := c.writeJSON(request); err != nil {
		c.mu.Lock()
		delete(c.pending, id)
		c.mu.Unlock()
		return err
	}

	select {
	case resp := <-call.ch:
		if resp.Err != nil {
			return resp.Err
		}
		if out != nil && len(resp.Result) > 0 && string(resp.Result) != "null" {
			if err := json.Unmarshal(resp.Result, out); err != nil {
				return fmt.Errorf("codexrpc: decode %s response: %w", method, err)
			}
		}
		return nil
	case <-ctx.Done():
		c.mu.Lock()
		delete(c.pending, id)
		c.mu.Unlock()
		return ctx.Err()
	}
}

// Notify 发送一条无需应答的 JSON-RPC 通知。
func (c *Client) Notify(method string, params any) error {
	notification := map[string]any{"method": method}
	if params != nil {
		notification["params"] = params
	}
	return c.writeJSON(notification)
}

// 以下是针对 Codex App Server 核心方法的强类型封装。

func (c *Client) Initialize(ctx context.Context, info ClientInfo) (*InitializeResult, error) {
	var result InitializeResult
	if err := c.Call(ctx, "initialize", InitializeParams{ClientInfo: info}, &result); err != nil {
		return nil, err
	}
	if err := c.Notify("initialized", nil); err != nil {
		return nil, err
	}
	return &result, nil
}

func (c *Client) AccountRead(ctx context.Context) (*AccountReadResult, error) {
	var result AccountReadResult
	if err := c.Call(ctx, "account/read", AccountReadParams{RefreshToken: false}, &result); err != nil {
		return nil, err
	}
	return &result, nil
}

func (c *Client) ListModels(ctx context.Context) ([]Model, error) {
	var models []Model
	var cursor *string
	limit := 100
	for page := 0; page < 10; page++ {
		var result ModelListResult
		if err := c.Call(ctx, "model/list", ModelListParams{Cursor: cursor, Limit: &limit}, &result); err != nil {
			return nil, err
		}
		models = append(models, result.Data...)
		if result.NextCursor == nil || *result.NextCursor == "" {
			break
		}
		cursor = result.NextCursor
	}
	return models, nil
}

func (c *Client) ListSkills(ctx context.Context, cwd string) ([]Skill, error) {
	var result SkillsListResult
	params := SkillsListParams{}
	if cwd != "" {
		params.Cwds = []string{cwd}
	}
	if err := c.Call(ctx, "skills/list", params, &result); err != nil {
		return nil, err
	}
	var skills []Skill
	for _, entry := range result.Data {
		skills = append(skills, entry.Skills...)
	}
	return skills, nil
}

func (c *Client) ListThreads(ctx context.Context, cwd string) ([]Thread, error) {
	archived := false
	limit := 100
	var threads []Thread
	var cursor *string
	for page := 0; page < 5; page++ {
		params := ThreadListParams{Archived: &archived, Cursor: cursor, Limit: &limit}
		if cwd != "" {
			params.Cwd = &cwd
		}
		var result ThreadListResult
		if err := c.Call(ctx, "thread/list", params, &result); err != nil {
			return nil, err
		}
		threads = append(threads, result.Data...)
		if result.NextCursor == nil || *result.NextCursor == "" {
			break
		}
		cursor = result.NextCursor
	}
	return threads, nil
}

// ConfiguredMCPServers 只返回有效配置中的 MCP 服务名，不传递配置值或凭据。
func (c *Client) ConfiguredMCPServers(ctx context.Context, cwd string) ([]string, error) {
	var result struct {
		Config struct {
			MCPServers map[string]json.RawMessage `json:"mcp_servers"`
		} `json:"config"`
	}
	params := struct {
		Cwd string `json:"cwd"`
	}{Cwd: cwd}
	if err := c.Call(ctx, "config/read", params, &result); err != nil {
		return nil, err
	}
	names := make([]string, 0, len(result.Config.MCPServers))
	for name := range result.Config.MCPServers {
		names = append(names, name)
	}
	return names, nil
}

func (c *Client) StartThread(ctx context.Context, params ThreadStartParams) (*ThreadStartResult, error) {
	var result ThreadStartResult
	if err := c.Call(ctx, "thread/start", params, &result); err != nil {
		return nil, err
	}
	return &result, nil
}

func (c *Client) ResumeThread(ctx context.Context, params ThreadResumeParams) (*ThreadResumeResult, error) {
	var result ThreadResumeResult
	if err := c.Call(ctx, "thread/resume", params, &result); err != nil {
		return nil, err
	}
	return &result, nil
}

func (c *Client) ReadThread(ctx context.Context, threadID string, includeTurns bool) (*Thread, error) {
	var result ThreadReadResult
	if err := c.Call(ctx, "thread/read", ThreadReadParams{ThreadID: threadID, IncludeTurns: includeTurns}, &result); err != nil {
		return nil, err
	}
	return &result.Thread, nil
}

func (c *Client) ForkThread(ctx context.Context, params ThreadForkParams) (*ThreadForkResult, error) {
	var result ThreadForkResult
	if err := c.Call(ctx, "thread/fork", params, &result); err != nil {
		return nil, err
	}
	return &result, nil
}

func (c *Client) UnsubscribeThread(ctx context.Context, threadID string) error {
	return c.Call(ctx, "thread/unsubscribe", ThreadIDParams{ThreadID: threadID}, nil)
}

func (c *Client) DeleteThread(ctx context.Context, threadID string) error {
	return c.Call(ctx, "thread/delete", ThreadIDParams{ThreadID: threadID}, nil)
}

func (c *Client) ArchiveThread(ctx context.Context, threadID string) error {
	return c.Call(ctx, "thread/archive", ThreadIDParams{ThreadID: threadID}, nil)
}

func (c *Client) SetThreadName(ctx context.Context, threadID, name string) error {
	return c.Call(ctx, "thread/name/set", ThreadNameSetParams{ThreadID: threadID, Name: name}, nil)
}

func (c *Client) CompactThread(ctx context.Context, threadID string) error {
	return c.Call(ctx, "thread/compact/start", ThreadIDParams{ThreadID: threadID}, nil)
}

func (c *Client) StartTurn(ctx context.Context, params TurnStartParams) (*TurnStartResult, error) {
	var result TurnStartResult
	if err := c.Call(ctx, "turn/start", params, &result); err != nil {
		return nil, err
	}
	return &result, nil
}

func (c *Client) InterruptTurn(ctx context.Context, threadID, turnID string) error {
	return c.Call(ctx, "turn/interrupt", TurnInterruptParams{ThreadID: threadID, TurnID: turnID}, nil)
}
