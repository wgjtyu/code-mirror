package agent

import (
	"context"
	"sync"
	"time"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

const (
	// piNotifyQueueCapacity 限定待发送的通知事件队列。事件是尽力而为的，
	// 队列满了就丢弃，Cloud 的收件箱与推送都按来源键去重。
	piNotifyQueueCapacity = 64
	// piNotifyActorCapacity 限定「会话 → 发起租约」表的规模。
	piNotifyActorCapacity = 256
	// piNotifyStatusCapacity 限定会话状态跟踪表的规模。
	piNotifyStatusCapacity = 1024
	// directLeaseLiveWindow 是判定直连租约活跃的时间窗。浏览器在订阅期间
	// 每 20 秒 ping 一次，60 秒容忍两次丢失。
	directLeaseLiveWindow = 60 * time.Second
)

// piActorKey 定位一个 Pi 会话：真实 cwd + 原生会话 id（ADR-0097 的公开路由值）。
type piActorKey struct {
	cwd       string
	sessionID string
}

// PiNotifyEmitter 是进程级的 Pi 通知事件队列（ADR-0099）。Pi runtime 检测
// 状态变化（busy→idle、新待审批），直连管理器记录发起租约与租约活跃度，
// 隧道循环把事件逐个写给 Cloud。事件不入盘，进程重启即丢失。
type PiNotifyEmitter struct {
	logger *zap.Logger

	mu       sync.Mutex
	queue    []protocol.PiNotifyEvent
	wake     chan struct{}
	actors   map[piActorKey]string
	actorOrd []piActorKey
	// lastStatus 记录每个会话最近一次出现的状态，用来识别 busy→idle 的跳变。
	lastStatus map[piActorKey]string
	// liveLeases 由直连管理器绑定，返回当前活跃的租约 id。
	liveLeases func() []string
}

func NewPiNotifyEmitter(logger *zap.Logger) *PiNotifyEmitter {
	if logger == nil {
		logger = zap.L()
	}
	return &PiNotifyEmitter{
		logger:     logger,
		queue:      make([]protocol.PiNotifyEvent, 0, piNotifyQueueCapacity),
		wake:       make(chan struct{}, 1),
		actors:     make(map[piActorKey]string),
		lastStatus: make(map[piActorKey]string),
	}
}

// BindLeaseSource 绑定活跃租约的来源（直连管理器）。在管理器创建之后调用。
func (e *PiNotifyEmitter) BindLeaseSource(fn func() []string) {
	if e == nil {
		return
	}
	e.mu.Lock()
	e.liveLeases = fn
	e.mu.Unlock()
}

// RecordPromptActor 记录一个会话最后一次经直连提交提示的租约。Cloud 用它反查
// 发起用户；经中继提交的提示由 Cloud 自己记录。
func (e *PiNotifyEmitter) RecordPromptActor(cwd, sessionID, leaseID string) {
	if e == nil || cwd == "" || sessionID == "" || leaseID == "" {
		return
	}
	e.mu.Lock()
	key := piActorKey{cwd: cwd, sessionID: sessionID}
	if _, ok := e.actors[key]; !ok {
		if len(e.actorOrd) >= piNotifyActorCapacity {
			delete(e.actors, e.actorOrd[0])
			e.actorOrd = e.actorOrd[1:]
		}
		e.actorOrd = append(e.actorOrd, key)
	}
	e.actors[key] = leaseID
	e.mu.Unlock()
}

// ObserveChatStatus 跟踪会话状态并识别 busy→idle 的跳变。每次跳变产生一个
// completed 事件；首次出现的会话不补发（重启后的 resync 不算完成）。
func (e *PiNotifyEmitter) ObserveChatStatus(cwd, sessionID, status, epoch string, sequence uint64) {
	if e == nil || cwd == "" || sessionID == "" {
		return
	}
	e.mu.Lock()
	key := piActorKey{cwd: cwd, sessionID: sessionID}
	prev, seen := e.lastStatus[key]
	if len(e.lastStatus) >= piNotifyStatusCapacity && !seen {
		// 简单清空重来：表只用于跳变检测，清空最多漏一次跳变。
		e.lastStatus = make(map[piActorKey]string)
	}
	e.lastStatus[key] = status
	actor := e.actors[key]
	live := e.snapshotLiveLeasesLocked()
	e.mu.Unlock()
	if seen && prev == "busy" && status == "idle" {
		e.emit(protocol.PiNotifyEvent{
			Kind:            protocol.PiNotifyCompleted,
			NativeSessionID: sessionID,
			Cwd:             cwd,
			Epoch:           epoch,
			Sequence:        sequence,
			ActorLeaseID:    actor,
			LiveLeaseIDs:    live,
		})
	}
}

// EmitApprovalPending 在新待审批出现时上报。审批不绑定发起者，Cloud 会推给
// 所有有访问权且不在场的用户。
func (e *PiNotifyEmitter) EmitApprovalPending(cwd, sessionID, approvalID string) {
	if e == nil || cwd == "" || sessionID == "" || approvalID == "" {
		return
	}
	e.mu.Lock()
	live := e.snapshotLiveLeasesLocked()
	e.mu.Unlock()
	e.emit(protocol.PiNotifyEvent{
		Kind:            protocol.PiNotifyApprovalPending,
		NativeSessionID: sessionID,
		Cwd:             cwd,
		ApprovalID:      approvalID,
		LiveLeaseIDs:    live,
	})
}

// EmitClientLeft 在直连租约死亡时上报，Cloud 据此更新 presence 并补扫待审批。
func (e *PiNotifyEmitter) EmitClientLeft(leaseID string) {
	if e == nil || leaseID == "" {
		return
	}
	e.emit(protocol.PiNotifyEvent{Kind: protocol.PiNotifyClientLeft, LeaseID: leaseID})
}

// ResetChatStatus 在 Pi runtime 重启（pi.reset）时清空状态跟踪，避免把
// resync 的 idle 误判成完成（ADR-0099）。
func (e *PiNotifyEmitter) ResetChatStatus() {
	if e == nil {
		return
	}
	e.mu.Lock()
	e.lastStatus = make(map[piActorKey]string)
	e.mu.Unlock()
}

// snapshotLiveLeasesLocked 取当前活跃租约列表。调用方必须持有 e.mu。
func (e *PiNotifyEmitter) snapshotLiveLeasesLocked() []string {
	if e.liveLeases == nil {
		return nil
	}
	live := e.liveLeases()
	if len(live) > protocol.MaxPiNotifyLiveLeases {
		live = live[:protocol.MaxPiNotifyLiveLeases]
	}
	return live
}

func (e *PiNotifyEmitter) emit(event protocol.PiNotifyEvent) {
	event.OccurredAt = time.Now().UTC().Format(time.RFC3339Nano)
	if err := event.Validate(); err != nil {
		e.logger.Warn("pi notify event invalid; discarded", zap.Error(err))
		return
	}
	e.mu.Lock()
	if len(e.queue) == piNotifyQueueCapacity {
		e.mu.Unlock()
		e.logger.Warn("pi notify queue full; discarded")
		return
	}
	e.queue = append(e.queue, event)
	e.mu.Unlock()
	select {
	case e.wake <- struct{}{}:
	default:
	}
}

// next 取出下一个待发送事件，阻塞直到有事件或上下文结束。
func (e *PiNotifyEmitter) next(ctx context.Context) (protocol.PiNotifyEvent, bool) {
	if e == nil {
		<-ctx.Done()
		return protocol.PiNotifyEvent{}, false
	}
	for {
		e.mu.Lock()
		if len(e.queue) > 0 {
			event := e.queue[0]
			e.mu.Unlock()
			return event, true
		}
		e.mu.Unlock()
		select {
		case <-ctx.Done():
			return protocol.PiNotifyEvent{}, false
		case <-e.wake:
		}
	}
}

// processed 在事件写入隧道后出队。写失败时连接重建，事件留在队列里重发；
// Cloud 按来源键去重，重发是安全的。
func (e *PiNotifyEmitter) processed() {
	if e == nil {
		return
	}
	e.mu.Lock()
	if len(e.queue) > 0 {
		e.queue = e.queue[1:]
	}
	e.mu.Unlock()
}
