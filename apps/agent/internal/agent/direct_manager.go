package agent

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"code-mirror/packages/protocol"
	"github.com/pion/webrtc/v4"
	"go.uber.org/zap"
)

const (
	maxDirectOfferBody   = 2 << 20
	maxDirectSDP         = 256 << 10
	maxDirectControlBody = 64 << 10
	maxDirectPeers       = 8
	maxDirectInFlight    = 32
	directBufferedHigh   = 1 << 20
	directBufferedLow    = 256 << 10
	directEventQueue     = 128
	directEventQueueSize = 8 << 20
	directEstablishWait  = 30 * time.Second
)

// DirectBackend 是直连数据面需要的后端能力。DirectManager 通过它分发请求和
// 事件订阅，因此一条 Cloud 签发的租约只服务 Pi（ADR-0094、ADR-0153）。
type DirectBackend interface {
	// HandleDirect 处理一条已通过直连 allowlist 校验的请求。
	HandleDirect(ctx context.Context, request protocol.Envelope) (protocol.Envelope, error)
	// SubscribeDirectEvents 订阅指定路由目标的事件流。
	SubscribeDirectEvents(ctx context.Context, request protocol.Envelope, emit func(protocol.Envelope) error) error
}

type DirectManager struct {
	DeviceID string
	Backend  DirectBackend
	MaxPeers int
	// Logger 记录直连租约、订阅与发送失败。为空时回退到全局 logger。
	Logger *zap.Logger

	// piNotify 是进程级的 Pi 通知上报器（ADR-0099）。直连管理器向它报告
	// 发起租约和租约死亡；它可以为空（未启用 Pi 的设备）。
	piNotify atomic.Pointer[PiNotifyEmitter]

	mu      sync.Mutex
	peers   map[string]*directPeer
	pending map[string]bool
	nextID  atomic.Uint64
}

type directPeer struct {
	manager *DirectManager
	leaseID string
	expires time.Time
	// readOnly 来自 Cloud 签发的租约 scope。只读租约只接受读请求，
	// 可写租约才放行写入。
	readOnly bool
	pc       *webrtc.PeerConnection
	ctx      context.Context
	cancel   context.CancelFunc

	mu       sync.Mutex
	dc       *webrtc.DataChannel
	requests map[uint64]context.CancelFunc
	// subscribers 记录订阅 ID 到 target 的映射；每个 target 最多一个事件
	// 订阅，因为每个 target 的事件流和游标域互相独立（ADR-0098）。
	subscribers    map[string]protocol.RouteTarget
	eventCancels   map[protocol.RouteTarget]context.CancelFunc
	eventQueue     chan queuedDirectEvent
	eventQueueSize int
	inFlight       int
	// lastActivity 是最近一次收到任何帧的时间（UnixNano）。通知上报器用它
	// 判定租约是否活跃（ADR-0099）。
	lastActivity int64
	// createdAt 是接收 offer 的时间，openedAt 是数据通道打开的时间。两者用于
	// 记录建立耗时与关闭时长，openedAt 为零表示通道从未打开（ADR-0136）。
	createdAt      time.Time
	openedAt       time.Time
	fast           chan struct{}
	heavy          chan struct{}
	closed         bool
	timer          *time.Timer
	establishTimer *time.Timer
	sendMu         sync.Mutex
}

type queuedDirectEvent struct {
	envelope protocol.Envelope
	size     int
}

func NewDirectManager(deviceID string, backend DirectBackend) *DirectManager {
	return &DirectManager{DeviceID: deviceID, Backend: backend, MaxPeers: maxDirectPeers, peers: make(map[string]*directPeer), pending: make(map[string]bool)}
}

func (m *DirectManager) logger() *zap.Logger {
	if m != nil && m.Logger != nil {
		return m.Logger
	}
	return zap.L()
}

// SetPiNotify 绑定 Pi 通知上报器。由 BackendRouter 在构建期调用。
func (m *DirectManager) SetPiNotify(emitter *PiNotifyEmitter) {
	m.piNotify.Store(emitter)
}

// liveLeaseIDs 返回最近一个时间窗内有帧往来的租约 id（ADR-0099 的 presence
// 信号）。浏览器在订阅期间每 20 秒 ping 一次，窗口取 60 秒。
func (m *DirectManager) liveLeaseIDs() []string {
	cutoff := time.Now().Add(-directLeaseLiveWindow).UnixNano()
	m.mu.Lock()
	defer m.mu.Unlock()
	live := make([]string, 0, len(m.peers))
	for leaseID, peer := range m.peers {
		peer.mu.Lock()
		active := !peer.closed && peer.lastActivity >= cutoff
		peer.mu.Unlock()
		if active {
			live = append(live, leaseID)
		}
	}
	return live
}

// Handle 只处理 Cloud 签发的直连控制请求。数据面上的请求走 directPeer.request，
// 不经过隧道。
func (m *DirectManager) Handle(ctx context.Context, request protocol.Envelope) (protocol.Envelope, error) {
	switch {
	case request.Method == http.MethodPost && request.Path == protocol.DirectOfferPath:
		return m.handleOffer(ctx, request)
	case request.Method == http.MethodPost && request.Path == protocol.DirectRenewPath:
		return m.handleRenew(request)
	case request.Method == http.MethodPost && request.Path == protocol.DirectClosePath:
		return m.handleClose(request)
	}
	return directError(http.StatusNotImplemented, "direct manager does not serve this request"), nil
}

func (m *DirectManager) handleOffer(ctx context.Context, request protocol.Envelope) (protocol.Envelope, error) {
	offerStarted := time.Now()
	if !request.CloudOrigin {
		return directError(http.StatusForbidden, "trusted Cloud origin required"), nil
	}
	if len(request.Body) == 0 || len(request.Body) > maxDirectOfferBody {
		return directError(http.StatusBadRequest, "invalid direct offer"), nil
	}
	var offer protocol.DirectOfferRequest
	now := time.Now()
	if json.Unmarshal(request.Body, &offer) != nil || offer.DeviceID != m.DeviceID || offer.LeaseID == "" || len(offer.LeaseID) > 256 || len(offer.OfferSDP) == 0 || len(offer.OfferSDP) > maxDirectSDP || offer.Scope.Validate(now) != nil || offer.Scope.ExpiresAt.After(now.Add(protocol.MaxDirectLeaseDuration)) || protocol.ValidateDirectSTUNURLs(offer.STUNURLs) != nil || protocol.ValidateDirectSDP(offer.OfferSDP) != nil {
		return directError(http.StatusBadRequest, "invalid direct offer"), nil
	}
	m.mu.Lock()
	maxPeers := m.MaxPeers
	if maxPeers <= 0 {
		maxPeers = maxDirectPeers
	}
	if m.pending[offer.LeaseID] || m.peers[offer.LeaseID] != nil || len(m.peers)+len(m.pending) >= maxPeers {
		m.mu.Unlock()
		return directError(http.StatusConflict, "direct lease is unavailable"), nil
	}
	m.pending[offer.LeaseID] = true
	m.mu.Unlock()
	defer func() { m.mu.Lock(); delete(m.pending, offer.LeaseID); m.mu.Unlock() }()

	servers := make([]webrtc.ICEServer, len(offer.STUNURLs))
	for i, value := range offer.STUNURLs {
		servers[i] = webrtc.ICEServer{URLs: []string{value}}
	}
	pc, err := webrtc.NewPeerConnection(webrtc.Configuration{ICEServers: servers})
	if err != nil {
		return directError(http.StatusBadRequest, "invalid direct offer"), nil
	}
	peerCtx, cancel := context.WithCancel(context.Background())
	peer := &directPeer{manager: m, leaseID: offer.LeaseID, expires: offer.Scope.ExpiresAt, readOnly: offer.Scope.ReadOnly, createdAt: time.Now(), pc: pc, ctx: peerCtx, cancel: cancel, requests: make(map[uint64]context.CancelFunc), subscribers: make(map[string]protocol.RouteTarget), eventCancels: make(map[protocol.RouteTarget]context.CancelFunc), eventQueue: make(chan queuedDirectEvent, directEventQueue), fast: make(chan struct{}, 8), heavy: make(chan struct{}, 1)}
	pc.OnDataChannel(peer.attachDataChannel)
	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		switch state {
		case webrtc.PeerConnectionStateFailed:
			go peer.close("pc_failed")
		case webrtc.PeerConnectionStateClosed:
			go peer.close("pc_closed")
		}
	})
	if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offer.OfferSDP}); err != nil {
		peer.close("invalid_offer")
		return directError(http.StatusBadRequest, "invalid direct offer"), nil
	}
	answer, err := pc.CreateAnswer(nil)
	if err == nil {
		err = pc.SetLocalDescription(answer)
	}
	if err != nil {
		peer.close("answer_failed")
		return directError(http.StatusBadRequest, "invalid direct offer"), nil
	}
	select {
	case <-webrtc.GatheringCompletePromise(pc):
	case <-ctx.Done():
		peer.close("gathering_canceled")
		return protocol.Envelope{}, ctx.Err()
	}
	local := pc.LocalDescription()
	if ctx.Err() != nil || local == nil || len(local.SDP) > maxDirectSDP || time.Now().Compare(peer.expires) >= 0 {
		peer.close("gathering_incomplete")
		if ctx.Err() != nil {
			return protocol.Envelope{}, ctx.Err()
		}
		return directError(http.StatusBadRequest, "invalid direct offer"), nil
	}
	m.mu.Lock()
	if ctx.Err() != nil || m.peers[offer.LeaseID] != nil || len(m.peers) >= maxPeers {
		m.mu.Unlock()
		peer.close("lease_conflict")
		if ctx.Err() != nil {
			return protocol.Envelope{}, ctx.Err()
		}
		return directError(http.StatusConflict, "direct lease is unavailable"), nil
	}
	m.peers[offer.LeaseID] = peer
	m.mu.Unlock()
	peer.mu.Lock()
	peer.timer = time.AfterFunc(time.Until(peer.expires), func() { peer.close("lease_expired") })
	peer.establishTimer = time.AfterFunc(directEstablishWait, func() { peer.close("establish_timeout") })
	peer.mu.Unlock()
	go peer.sendEvents()
	// 这条日志与 attachDataChannel 里的 "direct channel open" 配对，absence 即
	// 表示 ICE/DTLS 没有建立（ADR-0136）。
	m.logger().Info("direct lease accepted",
		zap.String("deviceID", m.DeviceID),
		zap.String("leaseID", offer.LeaseID),
		zap.Bool("readOnly", offer.Scope.ReadOnly),
		zap.Int("stunServers", len(offer.STUNURLs)),
		zap.Duration("offerHandling", time.Since(offerStarted)),
	)
	body, _ := json.Marshal(protocol.DirectOfferResponse{LeaseID: offer.LeaseID, AnswerSDP: local.SDP, ExpiresAt: offer.Scope.ExpiresAt})
	return protocol.Envelope{OK: true, Status: http.StatusOK, Body: body}, nil
}

// handleRenew 把一个 Cloud 重新授权的截止时间推给 Agent。Agent 只把截止时间
// 往后推，所以重复或过期的续期请求不会缩短现有租约（ADR-0094）。
func (m *DirectManager) handleRenew(request protocol.Envelope) (protocol.Envelope, error) {
	if !request.CloudOrigin {
		return directError(http.StatusForbidden, "trusted Cloud origin required"), nil
	}
	var renew protocol.DirectRenewRequest
	now := time.Now()
	if len(request.Body) == 0 || len(request.Body) > maxDirectControlBody || json.Unmarshal(request.Body, &renew) != nil || renew.LeaseID == "" || renew.ExpiresAt.IsZero() || !renew.ExpiresAt.After(now) || renew.ExpiresAt.After(now.Add(protocol.MaxDirectLeaseDuration)) {
		return directError(http.StatusBadRequest, "invalid direct renew"), nil
	}
	m.mu.Lock()
	peer := m.peers[renew.LeaseID]
	m.mu.Unlock()
	if peer == nil {
		return directError(http.StatusNotFound, "direct lease not found"), nil
	}
	expires := peer.renew(renew.ExpiresAt)
	body, _ := json.Marshal(protocol.DirectRenewResponse{LeaseID: renew.LeaseID, ExpiresAt: expires})
	return protocol.Envelope{OK: true, Status: http.StatusOK, Body: body}, nil
}

func (m *DirectManager) handleClose(request protocol.Envelope) (protocol.Envelope, error) {
	if !request.CloudOrigin {
		return directError(http.StatusForbidden, "trusted Cloud origin required"), nil
	}
	var closeRequest protocol.DirectCloseRequest
	if len(request.Body) == 0 || len(request.Body) > maxDirectControlBody || json.Unmarshal(request.Body, &closeRequest) != nil || closeRequest.LeaseID == "" {
		return directError(http.StatusBadRequest, "invalid direct close"), nil
	}
	m.mu.Lock()
	peer := m.peers[closeRequest.LeaseID]
	m.mu.Unlock()
	if peer != nil {
		peer.close("close_request")
	}
	return protocol.Envelope{OK: true, Status: http.StatusOK}, nil
}

func (m *DirectManager) CloseAll() {
	m.mu.Lock()
	peers := make([]*directPeer, 0, len(m.peers))
	for _, peer := range m.peers {
		peers = append(peers, peer)
	}
	m.mu.Unlock()
	for _, peer := range peers {
		peer.close("shutdown")
	}
}

func directError(status int, message string) protocol.Envelope {
	return protocol.Envelope{OK: false, Status: status, Error: message}
}

func directFallbackError(status int, message string) protocol.Envelope {
	response := directError(status, message)
	response.Headers = map[string]string{protocol.DirectFallbackHeader: "true"}
	return response
}

func (p *directPeer) attachDataChannel(dc *webrtc.DataChannel) {
	p.mu.Lock()
	invalid := p.closed || p.dc != nil || dc.Label() != protocol.DirectDataChannelLabel || !dc.Ordered() || dc.MaxRetransmits() != nil || dc.MaxPacketLifeTime() != nil
	if !invalid {
		p.dc = dc
	}
	p.mu.Unlock()
	if invalid {
		_ = dc.Close()
		go p.close("invalid_data_channel")
		return
	}
	dc.OnOpen(func() {
		p.mu.Lock()
		if p.establishTimer != nil {
			p.establishTimer.Stop()
		}
		p.openedAt = time.Now()
		openedAt := p.openedAt
		p.mu.Unlock()
		// 建立耗时是“从 offer 到数据通道可用”的端到端时间，包含 ICE、DTLS 和
		// SCTP。它与 direct lease accepted 配对使用（ADR-0136）。
		p.manager.logger().Info("direct channel open",
			zap.String("deviceID", p.manager.DeviceID),
			zap.String("leaseID", p.leaseID),
			zap.Duration("establish", openedAt.Sub(p.createdAt)),
		)
		_ = p.sendControl(protocol.DirectControlMessage{Type: protocol.DirectControlReady})
	})
	dc.OnClose(func() { go p.close("channel_closed") })
	dc.OnError(func(error) { go p.close("channel_error") })
	dc.OnMessage(func(message webrtc.DataChannelMessage) {
		if !message.IsString || len(message.Data) == 0 || len(message.Data) > maxDirectControlBody {
			_ = p.sendControl(protocol.DirectControlMessage{Type: protocol.DirectControlError, Error: "invalid direct control message"})
			return
		}
		var control protocol.DirectControlMessage
		if json.Unmarshal(message.Data, &control) != nil {
			_ = p.sendControl(protocol.DirectControlMessage{Type: protocol.DirectControlError, Error: "invalid direct control message"})
			return
		}
		p.handleControl(control)
	})
}

func (p *directPeer) handleControl(control protocol.DirectControlMessage) {
	if time.Now().Compare(p.expires) >= 0 {
		p.close("lease_expired")
		return
	}
	p.mu.Lock()
	p.lastActivity = time.Now().UnixNano()
	p.mu.Unlock()
	switch control.Type {
	case protocol.DirectControlPing:
		_ = p.sendControl(protocol.DirectControlMessage{Type: protocol.DirectControlPong, ID: control.ID})
	case protocol.DirectControlCancel:
		p.mu.Lock()
		cancel := p.requests[control.ID]
		p.mu.Unlock()
		if cancel != nil {
			cancel()
		}
	case protocol.DirectControlSubscribe:
		p.subscribe(control)
	case protocol.DirectControlUnsubscribe:
		p.unsubscribe(control)
	case protocol.DirectControlRequest:
		p.request(control)
	default:
		_ = p.sendControl(protocol.DirectControlMessage{Type: protocol.DirectControlError, ID: control.ID, Error: "unsupported direct control"})
	}
}

func (p *directPeer) request(control protocol.DirectControlMessage) {
	if control.ID == 0 {
		_ = p.sendControl(protocol.DirectControlMessage{Type: protocol.DirectControlError, Error: "direct request ID is required"})
		return
	}
	if !validDirectRequest(control, p.readOnly) {
		p.response(control.ID, directFallbackError(http.StatusForbidden, "direct request is not allowed"))
		return
	}
	// 记录 Pi 直连提示的发起租约（ADR-0099）：完成通知需要反查发起用户。
	if control.Target == protocol.RouteTargetPi {
		if emitter := p.manager.piNotify.Load(); emitter != nil {
			recordPiPromptActor(emitter, control, p.leaseID)
		}
	}
	p.mu.Lock()
	if p.closed || p.requests[control.ID] != nil {
		p.mu.Unlock()
		p.response(control.ID, directError(http.StatusTooManyRequests, "direct request is unavailable"))
		return
	}
	if p.inFlight >= maxDirectInFlight {
		p.mu.Unlock()
		p.response(control.ID, directFallbackError(http.StatusTooManyRequests, "direct request is unavailable"))
		return
	}
	p.inFlight++
	requestCtx, cancel := context.WithTimeout(p.ctx, directTimeout(control.TimeoutMS))
	p.requests[control.ID] = cancel
	p.mu.Unlock()
	queue := p.fast
	if heavyRequest(protocol.Envelope{Method: control.Method, Path: control.Path}) {
		queue = p.heavy
	}
	select {
	case queue <- struct{}{}:
		go func() {
			defer func() { <-queue; p.finishRequest(control.ID) }()
			// CloudOrigin 在这里由 Agent 自己盖上：租约本身就是 Cloud 签发的授权，
			// 浏览器无法伪造它，因为直连请求不经过 Cloud 回环。
			response, err := p.manager.Backend.HandleDirect(requestCtx, protocol.Envelope{ID: fmt.Sprintf("%d", control.ID), Type: protocol.MessageTypeRequest, Target: control.Target, Method: control.Method, Path: control.Path, Query: control.Query, ProjectID: control.ProjectID, ProjectPath: control.ProjectPath, Headers: control.Headers, Body: control.Body, CloudOrigin: true})
			p.response(control.ID, directBackendResponse(response, err))
		}()
	default:
		p.finishRequest(control.ID)
		p.response(control.ID, directFallbackError(http.StatusTooManyRequests, "agent queue saturated"))
	}
}

// directBackendResponse 把后端返回映射成直连响应。后端自己的 Go 错误结果不明，
// 一律返回不带回退标记的错误：浏览器会把它当成普通失败上报，不会在中继上重放。
// 只有明确没有执行请求的拒绝（不在 allowlist、队列饱和）才带回退标记。
func directBackendResponse(response protocol.Envelope, err error) protocol.Envelope {
	if err != nil {
		return directError(http.StatusInternalServerError, "direct request failed")
	}
	return response
}

// validDirectRequest 使用与中继相同的 allowlist 校验直连请求，因此直连通道
// 不会比中继更宽（ADR-0094）。只读租约只放行读请求；Pi 用操作枚举而不是
// REST 路径，所以它的校验要解码命令（ADR-0097）。
func validDirectRequest(control protocol.DirectControlMessage, readOnly bool) bool {
	if control.ID == 0 || !protocol.IsAllowedDirectRequest(control.Target, control.Method, control.Path, readOnly) {
		return false
	}
	if control.Target == protocol.RouteTargetPi {
		return validDirectPiRequest(control, readOnly)
	}
	if !readOnly {
		return true
	}
	// 只读请求不接受 body：直连读取保持无正文，与中继上的 GET 语义一致。
	return len(bytes.TrimSpace(control.Body)) == 0
}

// recordPiPromptActor 在直连请求是 chat.prompt 时记录发起租约。validation
// 已在前面做过，这里再解码一次只是为了取命令字段。
func recordPiPromptActor(emitter *PiNotifyEmitter, control protocol.DirectControlMessage, leaseID string) {
	var cmd protocol.PiAgentCommand
	if decodeJSONExact(&cmd, control.Body) != nil || cmd.Operation != protocol.PiOpChatPrompt {
		return
	}
	emitter.RecordPromptActor(cmd.Cwd, cmd.NativeID, leaseID)
}

// validDirectPiRequest 校验直连 Pi 命令：操作必须在直连允许集内（Cloud 需要
// 观察的操作留在中继，ADR-0097），且命令体必须是一个严格的合法命令，cwd 和
// envelope 的 projectPath 必须与命令一致。这样 Agent 收到直连请求时和收到
// Cloud 中继请求时看到的是同一种输入。
func validDirectPiRequest(control protocol.DirectControlMessage, readOnly bool) bool {
	if len(control.Body) == 0 || len(control.Body) > maxDirectControlBody || hasDuplicateJSONKeys(control.Body) {
		return false
	}
	var cmd protocol.PiAgentCommand
	if decodeJSONExact(&cmd, control.Body) != nil || cmd.Validate() != nil {
		return false
	}
	if !protocol.IsAllowedDirectPiOperation(cmd.Operation, readOnly) {
		return false
	}
	if control.ProjectPath == "" || control.ProjectPath != cmd.Cwd || control.ProjectID == "" {
		return false
	}
	return true
}

func directTimeout(value int64) time.Duration {
	if value <= 0 || value > 240_000 {
		return 240 * time.Second
	}
	return time.Duration(value) * time.Millisecond
}

func (p *directPeer) finishRequest(id uint64) {
	p.mu.Lock()
	if cancel := p.requests[id]; cancel != nil {
		cancel()
		delete(p.requests, id)
		p.inFlight--
	}
	p.mu.Unlock()
}

func (p *directPeer) response(id uint64, response protocol.Envelope) {
	if id != 0 {
		response.ID, response.Type = fmt.Sprintf("%d", id), protocol.MessageTypeResponse
		_ = p.sendEnvelope(protocol.DirectFrameResponse, id, response)
	}
}

func (p *directPeer) subscribe(control protocol.DirectControlMessage) {
	if control.ID == 0 || control.SubscriptionID == "" || p.manager.Backend == nil {
		_ = p.sendControl(protocol.DirectControlMessage{Type: protocol.DirectControlError, ID: control.ID, Error: "invalid direct subscription"})
		return
	}
	if control.Target != protocol.RouteTargetPi {
		_ = p.sendControl(protocol.DirectControlMessage{Type: protocol.DirectControlError, ID: control.ID, Error: "invalid direct subscription"})
		return
	}
	eventCtx, eventCancel := context.WithCancel(p.ctx)
	// 每个 target 只允许一个订阅：同一租约上的重复订阅必须失败，
	// 同一 target 的重复订阅必须失败，否则无法确定游标边界。
	if !p.registerSubscription(control.SubscriptionID, control.Target, eventCancel) {
		eventCancel()
		_ = p.sendControl(protocol.DirectControlMessage{Type: protocol.DirectControlError, ID: control.ID, Error: "direct subscription is unavailable"})
		return
	}
	// The lease-scoped ID is internal. Browser project metadata is never forwarded.
	// 订阅者可带一次性增量基线；Query 由 /event 处理器校验。
	if err := p.manager.Backend.SubscribeDirectEvents(eventCtx, protocol.Envelope{ID: "direct:" + p.leaseID, Type: protocol.MessageTypeRequest, Target: control.Target, Method: http.MethodGet, Path: "/event", Query: control.Query, SubscriptionID: "direct:" + p.leaseID}, p.enqueueEventFor(control.Target)); err != nil {
		if _, cancel := p.dropSubscription(control.SubscriptionID); cancel != nil {
			cancel()
		}
		_ = p.sendControl(protocol.DirectControlMessage{Type: protocol.DirectControlError, ID: control.ID, Error: "direct event subscription failed"})
		return
	}
	_ = p.sendControl(protocol.DirectControlMessage{Type: protocol.DirectControlSubscribe, ID: control.ID, OK: true, Status: http.StatusOK, SubscriptionID: control.SubscriptionID})
	p.manager.logger().Info("direct event subscription started", zap.String("deviceID", p.manager.DeviceID), zap.String("target", string(control.Target)), zap.Bool("baseline", control.Query != ""))
}

// registerSubscription 登记一个 target 的事件订阅。每个 target 最多一个订阅；
// 重复订阅、未知订阅 ID 或已关闭的连接都返回 false。
func (p *directPeer) registerSubscription(subscriptionID string, target protocol.RouteTarget, cancel context.CancelFunc) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed || subscriptionID == "" || p.subscribers[subscriptionID] != "" || p.eventCancels[target] != nil {
		return false
	}
	p.subscribers[subscriptionID] = target
	p.eventCancels[target] = cancel
	return true
}

// dropSubscription 移除一个订阅，并在该 target 的最后一个订阅消失时返回其取消
// 函数，供调用方在解锁后执行。未知订阅返回空 target 和 nil。
func (p *directPeer) dropSubscription(subscriptionID string) (protocol.RouteTarget, context.CancelFunc) {
	p.mu.Lock()
	defer p.mu.Unlock()
	target, ok := p.subscribers[subscriptionID]
	if !ok {
		return "", nil
	}
	delete(p.subscribers, subscriptionID)
	// 只有该 target 的最后一个订阅消失时才取消上游订阅，另一个 target
	// 的事件流必须保持存活。
	remaining := false
	for _, subscribed := range p.subscribers {
		if subscribed == target {
			remaining = true
			break
		}
	}
	if remaining {
		return target, nil
	}
	cancel := p.eventCancels[target]
	delete(p.eventCancels, target)
	return target, cancel
}

func (p *directPeer) unsubscribe(control protocol.DirectControlMessage) {
	target, cancel := p.dropSubscription(control.SubscriptionID)
	if target == "" {
		_ = p.sendControl(protocol.DirectControlMessage{Type: protocol.DirectControlError, ID: control.ID, Error: "unknown direct subscription"})
		return
	}
	p.manager.logger().Info("direct event subscription stopped", zap.String("deviceID", p.manager.DeviceID), zap.String("target", string(target)))
	if cancel != nil {
		cancel()
	}
}

// enqueueEventFor 把某个 target 的上游事件只投递给该 target 的订阅者。
func (p *directPeer) enqueueEventFor(target protocol.RouteTarget) func(protocol.Envelope) error {
	return func(event protocol.Envelope) error { return p.enqueueEvent(target, event) }
}

func (p *directPeer) enqueueEvent(target protocol.RouteTarget, event protocol.Envelope) error {
	p.mu.Lock()
	ids := make([]string, 0, len(p.subscribers))
	for id, subscribed := range p.subscribers {
		if subscribed == target {
			ids = append(ids, id)
		}
	}
	closed := p.closed
	p.mu.Unlock()
	for _, id := range ids {
		copy := event
		copy.SubscriptionID = id
		data, err := json.Marshal(copy)
		if err != nil {
			return errors.New("direct event is invalid")
		}
		queued := queuedDirectEvent{envelope: copy, size: len(data)}
		p.mu.Lock()
		if p.closed {
			p.mu.Unlock()
			return errors.New("direct peer is closed")
		}
		if p.eventQueueSize+queued.size > directEventQueueSize {
			p.mu.Unlock()
			p.manager.logger().Warn("direct event queue full", zap.String("deviceID", p.manager.DeviceID), zap.Int("eventQueueSize", p.eventQueueSize))
			go p.close("event_queue_overflow")
			return errors.New("direct event queue is full")
		}
		p.eventQueueSize += queued.size
		p.mu.Unlock()
		select {
		case p.eventQueue <- queued:
		case <-p.ctx.Done():
			p.mu.Lock()
			p.eventQueueSize -= queued.size
			p.mu.Unlock()
			return errors.New("direct peer is closed")
		default:
			p.mu.Lock()
			p.eventQueueSize -= queued.size
			p.mu.Unlock()
			p.manager.logger().Warn("direct event queue full", zap.String("deviceID", p.manager.DeviceID), zap.Int("eventQueueSize", p.eventQueueSize))
			go p.close("event_queue_overflow")
			return errors.New("direct event queue is full")
		}
	}
	if closed {
		return errors.New("direct peer is closed")
	}
	return nil
}

func (p *directPeer) sendEvents() {
	for {
		event, ok := p.nextEvent()
		if !ok {
			return
		}
		if err := p.sendEnvelope(protocol.DirectFrameEvent, p.manager.nextEventID(), event); err != nil {
			p.manager.logger().Warn("direct event sender stopped", zap.String("deviceID", p.manager.DeviceID), zap.Error(err))
			return
		}
	}
}

func (p *directPeer) nextEvent() (protocol.Envelope, bool) {
	select {
	case event := <-p.eventQueue:
		p.mu.Lock()
		p.eventQueueSize -= event.size
		p.mu.Unlock()
		return event.envelope, true
	case <-p.ctx.Done():
		return protocol.Envelope{}, false
	}
}

func (m *DirectManager) nextEventID() uint64 {
	for {
		if id := m.nextID.Add(1); id != 0 {
			return id
		}
	}
}

func (p *directPeer) sendControl(control protocol.DirectControlMessage) error {
	data, err := json.Marshal(control)
	if err != nil {
		p.close("send_failed")
		return err
	}
	p.sendMu.Lock()
	defer p.sendMu.Unlock()
	dc, closed := p.dataChannel()
	if closed || dc == nil {
		err = errors.New("direct data channel is closed")
	} else {
		err = dc.SendText(string(data))
	}
	if err != nil {
		go p.close("send_failed")
	}
	return err
}

func (p *directPeer) dataChannel() (*webrtc.DataChannel, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.dc, p.closed
}

func (p *directPeer) sendEnvelope(kind protocol.DirectFrameKind, streamID uint64, envelope protocol.Envelope) error {
	p.sendMu.Lock()
	defer p.sendMu.Unlock()
	// Serialize encoding as well as writes so concurrent responses cannot retain
	// multiple large JSON and gzip buffers for the same peer.
	data, err := json.Marshal(envelope)
	if err != nil || len(data) > protocol.MaxSerializedEnvelope {
		go p.close("send_failed")
		return errors.New("direct envelope is invalid")
	}
	var compressed bytes.Buffer
	writer := gzip.NewWriter(&compressed)
	if _, err = writer.Write(data); err == nil {
		err = writer.Close()
	}
	if err != nil || compressed.Len() == 0 || compressed.Len() > protocol.MaxSerializedEnvelope {
		go p.close("send_failed")
		return errors.New("direct envelope is invalid")
	}
	dc, closed := p.dataChannel()
	if closed || dc == nil {
		go p.close("channel_closed")
		return errors.New("direct data channel is closed")
	}
	for offset, index := 0, uint32(0); offset < compressed.Len(); index++ {
		if dc.BufferedAmount() > directBufferedHigh {
			deadline := time.Now().Add(5 * time.Second)
			for dc.BufferedAmount() > directBufferedLow && time.Now().Before(deadline) {
				time.Sleep(10 * time.Millisecond)
			}
			if dc.BufferedAmount() > directBufferedLow {
				go p.close("backpressure")
				return errors.New("direct data channel is backpressured")
			}
		}
		end := min(offset+protocol.MaxDirectFramePayload, compressed.Len())
		frame, frameErr := protocol.MarshalDirectFrame(protocol.DirectFrameHeader{Version: protocol.DirectProtocolVersion, Kind: kind, Final: end == compressed.Len(), StreamID: streamID, ChunkIndex: index, TotalCompressedSize: uint32(compressed.Len())}, compressed.Bytes()[offset:end])
		if frameErr != nil {
			go p.close("send_failed")
			return frameErr
		}
		if err = dc.Send(frame); err != nil {
			go p.close("send_failed")
			return err
		}
		offset = end
	}
	return nil
}

// renew 只把租约截止时间往后推。重复的、更早的或已关闭的续期请求不会缩短
// 现有租约，调用方应回报当前的截止时间。
func (p *directPeer) renew(expiresAt time.Time) time.Time {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed || !expiresAt.After(p.expires) {
		return p.expires
	}
	p.expires = expiresAt
	if p.timer != nil {
		p.timer.Stop()
	}
	p.timer = time.AfterFunc(time.Until(expiresAt), func() { p.close("lease_expired") })
	return p.expires
}

// close 结束一条直连租约。reason 是关闭原因，用于区分“从未建立通道”（
// establish_timeout、pc_failed）和“建立后掉线”（channel_closed、ping 超时）
// （ADR-0136）。重复调用只记录一次。
func (p *directPeer) close(reason string) {
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.closed = true
	openedAt := p.openedAt
	createdAt := p.createdAt
	if p.timer != nil {
		p.timer.Stop()
	}
	if p.establishTimer != nil {
		p.establishTimer.Stop()
	}
	cancels := make([]context.CancelFunc, 0, len(p.requests))
	for _, cancel := range p.requests {
		cancels = append(cancels, cancel)
	}
	p.requests = map[uint64]context.CancelFunc{}
	eventCancels := make([]context.CancelFunc, 0, len(p.eventCancels))
	for _, cancel := range p.eventCancels {
		eventCancels = append(eventCancels, cancel)
	}
	p.eventCancels = map[protocol.RouteTarget]context.CancelFunc{}
	dc := p.dc
	p.mu.Unlock()
	// 关闭日志与 "direct lease accepted"/"direct channel open" 共用 leaseID，
	// 三者可拼出一条租约的完整生命周期（ADR-0136）。
	p.manager.logger().Info("direct peer closed",
		zap.String("deviceID", p.manager.DeviceID),
		zap.String("leaseID", p.leaseID),
		zap.String("reason", reason),
		zap.Bool("established", !openedAt.IsZero()),
		zap.Duration("lifetime", time.Since(createdAt)),
	)
	if p.cancel != nil {
		p.cancel()
	}
	for _, cancel := range eventCancels {
		cancel()
	}
	for _, cancel := range cancels {
		cancel()
	}
	if dc != nil {
		_ = dc.Close()
	}
	if p.pc != nil {
		_ = p.pc.Close()
	}
	p.manager.mu.Lock()
	if p.manager.peers[p.leaseID] == p {
		delete(p.manager.peers, p.leaseID)
	}
	p.manager.mu.Unlock()
	// 租约死亡上报 Cloud（ADR-0099）：Cloud 用它更新 presence 并补扫待审批。
	if emitter := p.manager.piNotify.Load(); emitter != nil {
		emitter.EmitClientLeft(p.leaseID)
	}
}
