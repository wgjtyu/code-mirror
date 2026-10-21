package cloud

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"

	"code-mirror/packages/protocol"
	"go.uber.org/zap"
)

// 本文件实现 ADR-0099：Agent 主动上报的 Pi 通知事件。Agent 检测运行状态
// 变化（busy→idle、新待审批、租约死亡）并经隧道上报；Cloud 只在用户没有
// 活跃客户端时推送，且 Web Push 只推该用户最后使用的设备。

const (
	// piNotifySweepDelay 是「最后一个客户端断开」后补扫待审批的延迟，容忍
	// 页面刷新造成的短暂断开。
	piNotifySweepDelay = 15 * time.Second
	// piNotifySweepSessionLimit 限定一次补扫检查的会话数（按最近活跃排序）。
	piNotifySweepSessionLimit = 50
	// piPromptActorTTL 是中继提示发起者记录的有效期。
	piPromptActorTTL = 24 * time.Hour
	// piPromptActorCap 限定发起者记录的规模。
	piPromptActorCap = 1024
	// piNotifyMaxRawBytes 限定一条隧道通知事件的最大字节数。
	piNotifyMaxRawBytes = protocol.MaxPiNotifyBodyBytes + 4<<10
)

// piPresenceKey 定位「用户在某设备上的客户端」。
type piPresenceKey struct {
	userID   string
	deviceID string
}

// piPresenceRegistry 记录打开的中继观察连接（SSE/WS）数量。直连租约的
// presence 由租约表与事件里的 liveLeaseIds 提供，不在这里。
type piPresenceRegistry struct {
	mu     sync.Mutex
	counts map[piPresenceKey]int
}

func newPiPresenceRegistry() *piPresenceRegistry {
	return &piPresenceRegistry{counts: make(map[piPresenceKey]int)}
}

func (r *piPresenceRegistry) add(userID, deviceID string) {
	r.mu.Lock()
	key := piPresenceKey{userID: userID, deviceID: deviceID}
	r.counts[key]++
	r.mu.Unlock()
}

// remove 减少计数，返回这是否是最后一个连接。
func (r *piPresenceRegistry) remove(userID, deviceID string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	key := piPresenceKey{userID: userID, deviceID: deviceID}
	count := r.counts[key] - 1
	if count <= 0 {
		delete(r.counts, key)
		return true
	}
	r.counts[key] = count
	return false
}

func (r *piPresenceRegistry) present(userID, deviceID string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.counts[piPresenceKey{userID: userID, deviceID: deviceID}] > 0
}

// piPromptActorStore 记录经中继提交的提示的发起用户（ADR-0099）。直连提示的
// 发起者由 Agent 记录（租约），两路互补。内存表，进程重启即丢失。
type piPromptActorStore struct {
	mu      sync.Mutex
	records map[piPromptActorKey]piPromptActorRecord
	order   []piPromptActorKey
}

type piPromptActorKey struct {
	deviceID  string
	sessionID string
}

type piPromptActorRecord struct {
	userID string
	at     time.Time
}

func newPiPromptActorStore() *piPromptActorStore {
	return &piPromptActorStore{records: make(map[piPromptActorKey]piPromptActorRecord)}
}

func (s *piPromptActorStore) record(deviceID, sessionID, userID string) {
	if deviceID == "" || sessionID == "" || userID == "" {
		return
	}
	s.mu.Lock()
	key := piPromptActorKey{deviceID: deviceID, sessionID: sessionID}
	if _, ok := s.records[key]; !ok {
		if len(s.order) >= piPromptActorCap {
			delete(s.records, s.order[0])
			s.order = s.order[1:]
		}
		s.order = append(s.order, key)
	}
	s.records[key] = piPromptActorRecord{userID: userID, at: time.Now()}
	s.mu.Unlock()
}

func (s *piPromptActorStore) lookup(deviceID, sessionID string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	record, ok := s.records[piPromptActorKey{deviceID: deviceID, sessionID: sessionID}]
	if !ok || time.Since(record.at) > piPromptActorTTL {
		return ""
	}
	return record.userID
}

// piPresenceAdd 登记一个打开的中继观察连接。
func (s *Server) piPresenceAdd(userID, deviceID string) {
	if s.piNotifyPresence != nil {
		s.piNotifyPresence.add(userID, deviceID)
	}
}

// piPresenceRemove 撤销登记；最后一个连接断开时调度一次待审批补扫。
func (s *Server) piPresenceRemove(userID, deviceID string) {
	if s.piNotifyPresence == nil {
		return
	}
	if s.piNotifyPresence.remove(userID, deviceID) {
		s.maybeSchedulePiApprovalSweep(userID, deviceID)
	}
}

// piClientPresent 报告用户在某设备上是否有活跃客户端：打开的中继观察连接、
// 事件里上报的活跃租约、或 Cloud 租约表里的活跃租约（ADR-0099）。
func (s *Server) piClientPresent(userID, deviceID string, liveLeaseIDs []string) bool {
	if userID == "" || deviceID == "" {
		return false
	}
	if s.piNotifyPresence != nil && s.piNotifyPresence.present(userID, deviceID) {
		return true
	}
	for _, leaseID := range liveLeaseIDs {
		if owner, ownerDevice, ok := s.directLeases.userOf(leaseID); ok && owner == userID && ownerDevice == deviceID {
			return true
		}
	}
	return s.directLeases.hasActiveFor(userID, deviceID)
}

// handlePiNotify 处理 Agent 经隧道上报的 Pi 通知事件。输入不可信（对端是
// 设备），先校验再使用；任何非法事件静默丢弃。
func (s *Server) handlePiNotify(deviceID string, raw json.RawMessage) {
	if s == nil || len(raw) > piNotifyMaxRawBytes {
		return
	}
	var event protocol.PiNotifyEvent
	if err := json.Unmarshal(raw, &event); err != nil || event.Validate() != nil {
		zap.L().Warn("pi notify event rejected", zap.String("deviceID", deviceID))
		return
	}
	switch event.Kind {
	case protocol.PiNotifyClientLeft:
		s.handlePiNotifyClientLeft(deviceID, event.LeaseID)
	case protocol.PiNotifyCompleted:
		s.handlePiNotifyCompleted(deviceID, event)
	case protocol.PiNotifyApprovalPending:
		s.handlePiNotifyApproval(deviceID, event)
	}
}

// handlePiNotifyClientLeft 把死亡的租约从租约表移除（Agent 侧已经关闭，
// 不需要再发关闭请求），并在这是该用户最后一个客户端时调度补扫。
func (s *Server) handlePiNotifyClientLeft(deviceID, leaseID string) {
	userID, leaseDevice, ok := s.directLeases.userOf(leaseID)
	if !ok || leaseDevice != deviceID {
		return
	}
	s.directLeases.remove(leaseID)
	s.maybeSchedulePiApprovalSweep(userID, deviceID)
}

// maybeSchedulePiApprovalSweep 在用户于某设备上不再有活跃客户端时，延迟调度
// 一次待审批补扫。延迟容忍页面刷新造成的短暂断开。
func (s *Server) maybeSchedulePiApprovalSweep(userID, deviceID string) {
	if userID == "" || deviceID == "" || s.pushDB == nil {
		return
	}
	if s.piNotifyPresence.present(userID, deviceID) || s.directLeases.hasActiveFor(userID, deviceID) {
		return
	}
	time.AfterFunc(piNotifySweepDelay, func() {
		if s.piNotifyPresence.present(userID, deviceID) || s.directLeases.hasActiveFor(userID, deviceID) {
			return
		}
		s.sweepPendingPiApprovals(userID, deviceID)
	})
}

// handlePiNotifyCompleted 处理完成事件：只推给发起用户。
func (s *Server) handlePiNotifyCompleted(deviceID string, event protocol.PiNotifyEvent) {
	if s.resources == nil {
		return
	}
	canonicalID := PiSessionID(deviceID, event.Cwd, event.NativeSessionID, s.resources.hmacSecret)
	userID := ""
	if event.ActorLeaseID != "" {
		if owner, ownerDevice, ok := s.directLeases.userOf(event.ActorLeaseID); ok && ownerDevice == deviceID {
			userID = owner
		}
	}
	if userID == "" {
		userID = s.piPromptActors.lookup(deviceID, canonicalID)
	}
	if userID == "" {
		// 终端发起的运行没有发起者，不产生完成通知。
		return
	}
	user, ok := s.userByID(userID)
	if !ok || user.Disabled {
		return
	}
	// 在场只抑制推送，不抑制历史（ADR-0109）。Web 端通过直连事件自行提示，
	// 这里仍写行，保证其他客户端与稍后打开的通知中心能看到记录。
	present := s.pushSuppressed(userID, deviceID, event.LiveLeaseIDs)
	meta, _ := s.piSessionByID(canonicalID)
	projectPath := ""
	if meta != nil && meta.ProjectID != "" {
		projectPath = "pi-project:" + meta.ProjectID
	}
	sourceKey := fmt.Sprintf("task:pi-notify:%s:%s:%s:%d", deviceID, canonicalID, event.Epoch, event.Sequence)
	options := createNotificationOptions{lastDeviceWebPush: true}
	if present {
		options = createNotificationOptions{suppressPush: true}
	}
	_, created, _, err := s.notifications.create(userID, createNotificationRequest{
		SourceKey: sourceKey,
		Kind:      "success",
		Title:     piNotifyCompletedTitle(meta, event.Cwd, canonicalID),
		Color:     "green",
		Target:    &notificationTarget{DeviceID: deviceID, ProjectPath: projectPath, SessionID: canonicalID},
	}, options)
	if err != nil {
		zap.L().Warn("pi notify completion failed", zap.String("userID", userID), zap.Error(err))
		return
	}
	if !created {
		// 完成事件不补推：事件发生时在场，Web 直连已经处理；不在场时创建行
		// 已同时入队推送。避免重发事件把用户已经看过的完成再次推到手机。
		return
	}
	s.notificationEvents.publish(userID)
	if !present {
		s.wakeServerChanDispatcher()
		s.wakeDispatcher()
	}
}

// handlePiNotifyApproval 处理待审批事件：推给有访问权且开了推送、又不在场的用户。
func (s *Server) handlePiNotifyApproval(deviceID string, event protocol.PiNotifyEvent) {
	if s.resources == nil || s.pushDB == nil {
		return
	}
	canonicalID := PiSessionID(deviceID, event.Cwd, event.NativeSessionID, s.resources.hmacSecret)
	meta, err := s.piSessionByID(canonicalID)
	if err != nil || meta == nil {
		// 未知会话不做通知：与中继路径的访问校验失败即丢弃保持一致。
		return
	}
	s.notifyPiApprovalToAbsentUsers(deviceID, meta, event.ApprovalID, event.LiveLeaseIDs, "")
}

// notifyPiApprovalToAbsentUsers 给所有满足条件的用户建通知并推送：
// 有会话访问权、开了推送、当前不在场。onlyUserID 非空时只考虑该用户（补扫）。
func (s *Server) notifyPiApprovalToAbsentUsers(deviceID string, meta *piSessionRow, approvalID string, liveLeaseIDs []string, onlyUserID string) {
	userIDs, err := s.interactionObservedUserIDs()
	if err != nil {
		zap.L().Warn("pi notify observed users unavailable", zap.Error(err))
		return
	}
	for _, userID := range userIDs {
		if onlyUserID != "" && userID != onlyUserID {
			continue
		}
		user, ok := s.userByID(userID)
		if !ok || user.Disabled {
			continue
		}
		if !s.canAccessPiSession(user, meta, resourceRoleViewer) {
			continue
		}
		// 存在性按「用户最后连接的客户端」判定（ADR-0117）：其他客户端即使
		// 连着同一台 Pi 设备，也不影响这次推送。
		if s.pushSuppressed(userID, deviceID, liveLeaseIDs) {
			continue
		}
		s.createPiApprovalNotification(userID, deviceID, meta, approvalID)
	}
}

// createPiApprovalNotification 建审批通知行并推送。来源键与浏览器一致，
// 在线浏览器与 Cloud 收敛到同一行；行已存在但未推送过时补推。
func (s *Server) createPiApprovalNotification(userID, deviceID string, meta *piSessionRow, approvalID string) {
	projectPath := s.piInteractionPushProjectPath(meta.ID)
	sourceKey := interactionPushSourceKey(interactionPushCompositeKey("pi", deviceID, projectPath, meta.ID, "pi-approval", approvalID))
	notification, created, _, err := s.notifications.create(userID, createNotificationRequest{
		SourceKey: sourceKey,
		Kind:      "warning",
		Title:     "Pi needs approval",
		Message:   s.interactionNotificationSubject(meta.ID, projectPath) + ": Pi needs tool approval.",
		Color:     "orange",
		Target:    &notificationTarget{DeviceID: deviceID, ProjectPath: projectPath, SessionID: meta.ID},
	}, createNotificationOptions{lastDeviceWebPush: true})
	if err != nil {
		zap.L().Warn("pi notify approval failed", zap.String("userID", userID), zap.Error(err))
		return
	}
	if created {
		s.notificationEvents.publish(userID)
		s.wakeServerChanDispatcher()
		s.wakeDispatcher()
		return
	}
	s.ensureNotificationPushEnqueued(userID, notification, true)
}

// ensureNotificationPushEnqueued 在行已存在但从未入队任何推送时补推（浏览器在线
// 建行时抑制了推送，之后用户离开的场景）。lastDevice 为真时 Web Push 只推最后
// 使用的设备（ADR-0099），否则推全部订阅（ADR-0086）。
func (s *Server) ensureNotificationPushEnqueued(userID string, notification Notification, lastDevice bool) {
	if s.pushDB == nil || notification.ID == "" {
		return
	}
	tx, err := s.pushDB.Begin()
	if err != nil {
		zap.L().Warn("push enqueue could not begin", zap.String("userID", userID), zap.Error(err))
		return
	}
	defer tx.Rollback()
	var enqueued int
	if err := tx.QueryRow(`SELECT (SELECT COUNT(1) FROM push_outbox WHERE notification_id = ?) + (SELECT COUNT(1) FROM serverchan_push_outbox WHERE notification_id = ?)`, notification.ID, notification.ID).Scan(&enqueued); err != nil {
		zap.L().Warn("push enqueue could not read the outbox", zap.String("userID", userID), zap.Error(err))
		return
	}
	if enqueued > 0 {
		return
	}
	if _, err := enqueueServerChanTx(tx, userID, notification); err != nil {
		zap.L().Warn("push enqueue could not snapshot the ServerChan row", zap.String("userID", userID), zap.Error(err))
		return
	}
	if lastDevice {
		if _, err := enqueueLastDeviceOutboxTx(tx, userID, notification); err != nil {
			zap.L().Warn("push enqueue could not snapshot the last used device", zap.String("userID", userID), zap.Error(err))
			return
		}
	} else if isInteractionNotificationSourceKey(notification.SourceKey) {
		if _, err := enqueueInteractionOutboxTx(tx, userID, notification); err != nil {
			zap.L().Warn("push enqueue could not snapshot the interaction rows", zap.String("userID", userID), zap.Error(err))
			return
		}
	}
	if err := tx.Commit(); err != nil {
		zap.L().Warn("push enqueue could not commit", zap.String("userID", userID), zap.Error(err))
		return
	}
	s.wakeServerChanDispatcher()
	s.wakeDispatcher()
}

// sweepPendingPiApprovals 是「最后一个客户端断开」后的待审批补扫：逐会话查
// 待审批列表，把尚未推送的条目推给刚离开的用户。
func (s *Server) sweepPendingPiApprovals(userID, deviceID string) {
	if s.resources == nil {
		return
	}
	user, ok := s.userByID(userID)
	if !ok || user.Disabled {
		return
	}
	sessions, err := s.listRecentPiSessions(deviceID, piNotifySweepSessionLimit)
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	for _, session := range sessions {
		if ctx.Err() != nil {
			return
		}
		if !s.canAccessPiSession(user, session, resourceRoleViewer) {
			continue
		}
		approvals, ok := s.piApprovalListForPush(ctx, user, deviceID, session.ID)
		if !ok {
			continue
		}
		for _, approval := range approvals {
			// 补扫的判定与事件时一致：最后连接的客户端仍然在线就不推。
			if s.pushSuppressed(userID, deviceID, nil) {
				continue
			}
			s.createPiApprovalNotification(userID, deviceID, session, approval.ID)
		}
	}
}

// listRecentPiSessions 返回设备上最近活跃的 Pi 会话，供补扫使用。
func (s *Server) listRecentPiSessions(deviceID string, limit int) ([]*piSessionRow, error) {
	if s.resources == nil || s.resources.db == nil || limit <= 0 {
		return nil, errors.New("no resource store")
	}
	rows, err := s.resources.db.Query(`SELECT id, COALESCE(project_id, ''), owner_user_id, native_id, cwd FROM pi_sessions WHERE device_id = ? ORDER BY seen_at DESC LIMIT ?`, deviceID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	sessions := make([]*piSessionRow, 0)
	for rows.Next() {
		row := &piSessionRow{DeviceID: deviceID}
		if err := rows.Scan(&row.ID, &row.ProjectID, &row.OwnerUserID, &row.NativeID, &row.Cwd); err != nil {
			return nil, err
		}
		sessions = append(sessions, row)
	}
	return sessions, rows.Err()
}

// userByID 按 id 查用户。调用频率低（只在通知事件路径），直接列全量过滤。
func (s *Server) userByID(userID string) (User, bool) {
	if s.auth == nil || userID == "" {
		return User{}, false
	}
	users, err := s.auth.listUsers()
	if err != nil {
		return User{}, false
	}
	for _, user := range users {
		if user.ID == userID {
			return user, true
		}
	}
	return User{}, false
}

// piNotifyCompletedTitle 组装完成通知标题，与观察路径的格式一致
// （项目名 · 会话名 + 完成后缀）。
func piNotifyCompletedTitle(meta *piSessionRow, cwd, canonicalID string) string {
	projectLabel := boundedTitleField(projectBasename(cwd), idleProjectLabelMaxBytes)
	sessionLabel := boundedTitleField("Session "+shortSessionIDJS(canonicalID), idleSessionLabelMaxBytes)
	if meta != nil && meta.Title != "" {
		sessionLabel = boundedTitleField(meta.Title, idleSessionLabelMaxBytes)
	}
	title := sessionLabel + idleTitleSuffix
	if projectLabel != "" {
		title = projectLabel + idleTitleSeparator + title
	}
	return title
}
