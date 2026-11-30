import { createAgyChatReplay } from "./agyChatReplay";
import { useEffect, useRef, type MutableRefObject } from "react";
import { isValidPiSessionId, listPiApprovals, logFrontend, type PiApprovalEvent } from "./api";
import { subscribePiSessionEvents } from "./piEventStream";
import { parsePiApprovalEvent, pendingPiApproval } from "./piApproval";
import { isDefinitivePiApprovalError } from "./piApprovalErrors";
import { parsePiChatReplacement, piChatEventGap, type PiChatReplacement } from "./piEvent";
import { capturePiChatRequest, commitAgyChatPatch, getAgyChatCheckpoint, commitPiChatSnapshot, getPiChatAnchor, getPiChatCursor, getPiChatLastEventId, hasPiChatMessage, invalidatePiChatRequests, isPiChatScopeCurrent } from "./piChatCache";
import { getSessionProjectInfo } from "./pending";
import { acceptedPiPromptSubmission, isPiCompletionAfterFloor, isPiPromptSubmissionInFlight, piPromptGeneration, settlePiPromptSubmission } from "./piPromptTracking";
import { sessionKey } from "./sessionKeys";
import { piSessionBackendOf, type PendingPiApproval, useWebStore } from "./store";
import { interactionCompositeKeyForItem } from "./interactionIdentity";
import { accountInteractionCovers } from "./accountInteractionCoverage";

type EventCursor = { epoch: string; sequence: number; status?: "busy" | "idle" };

type UsePiRealtimeEventStreamOptions = {
  auth: string;
  selectedDeviceId: string;
  selectedSessionId: string;
  selectedDeviceIdRef: MutableRefObject<string>;
  selectedSessionIdRef: MutableRefObject<string>;
  activeProjectPathRef: MutableRefObject<string>;
  setEventState: (state: "offline" | "connecting" | "live" | "reconnecting" | "syncing") => void;
  setSessionStatus: (status: "unknown" | "idle" | "busy" | "retry" | "attention") => void;
   refreshSnapshot: () => Promise<EventCursor | undefined | void>;
  scrollMessagesToEndIfNearBottom: () => void;
  notifyTaskCompleted: (sessionId: string) => void;
  onApprovalDiscovered?: (approval: PendingPiApproval) => void;
};

const REPLAY_MAX_EVENTS = 256;
const REPLAY_MAX_BYTES = 1 << 20;

export function usePiRealtimeEventStream({
  auth,
  selectedDeviceId,
  selectedSessionId,
  selectedDeviceIdRef,
  selectedSessionIdRef,
  activeProjectPathRef,
  setEventState,
  setSessionStatus,
  refreshSnapshot,
  scrollMessagesToEndIfNearBottom,
  notifyTaskCompleted,
  onApprovalDiscovered,
}: UsePiRealtimeEventStreamOptions): void {
  const currentUserId = useWebStore((state) => state.currentUserId);
  // 订阅后端：目录加载完成后 effect 重启事件流，决定是否允许直连。
  const sessionBackend = useWebStore((state) => piSessionBackendOf(state, selectedDeviceId || "", selectedSessionId || ""));
  const refreshSnapshotRef = useRef(refreshSnapshot);
  const setSessionStatusRef = useRef(setSessionStatus);
  const scrollMessagesRef = useRef(scrollMessagesToEndIfNearBottom);
  const onApprovalDiscoveredRef = useRef(onApprovalDiscovered);
  const notifyTaskCompletedRef = useRef(notifyTaskCompleted);
  refreshSnapshotRef.current = refreshSnapshot;
  setSessionStatusRef.current = setSessionStatus;
  scrollMessagesRef.current = scrollMessagesToEndIfNearBottom;
  onApprovalDiscoveredRef.current = onApprovalDiscovered;
  notifyTaskCompletedRef.current = notifyTaskCompleted;

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId || !isValidPiSessionId(selectedSessionId)) return;

    let cancelled = false;
    // 诊断计数：每秒最多上报一次，用来定位消息列表不更新的原因。
    const traceCounts: Record<string, number> = {};
    let traceLast: Record<string, unknown> = {};
    const trace = (outcome: string, extra: Record<string, unknown> = {}) => {
      traceCounts[outcome] = (traceCounts[outcome] || 0) + 1;
      traceLast = extra;
    };
    let traceEvents = 0;
    const traceHeartbeat = () => {
      const store = useWebStore.getState();
      const key = sessionKey(trustedDeviceId, trustedSessionId);
      const cached = store.messagesBySessionKey[key] || [];
      void logFrontend("info", "frontend pi chat heartbeat", {
        sessionID: trustedSessionId,
        events: traceEvents,
        visible: store.selectedDeviceId === trustedDeviceId && store.selectedSessionId === trustedSessionId,
        cacheCount: cached.length,
        lastId: cached[cached.length - 1]?.info.id || "",
        cursor: cursor ? { sequence: cursor.sequence, status: cursor.status } : null,
        lastEventId: lastEventId ?? null,
      });
    };
    const traceFlush = () => {
      if (Object.keys(traceCounts).length === 0) return;
      const store = useWebStore.getState();
      const key = sessionKey(trustedDeviceId, trustedSessionId);
      const cached = store.messagesBySessionKey[key] || [];
      const last = cached[cached.length - 1];
      void logFrontend("info", "frontend pi chat trace", {
        sessionID: trustedSessionId,
        deviceID: trustedDeviceId,
        visible: store.selectedDeviceId === trustedDeviceId && store.selectedSessionId === trustedSessionId,
        counts: { ...traceCounts },
        last: traceLast,
        cursor: cursor ? { sequence: cursor.sequence, status: cursor.status } : null,
        lastEventId: lastEventId ?? null,
        cache: {
          count: cached.length,
          lastId: last?.info.id || "",
          lastTextLength: last?.parts?.reduce((total, part) => total + (typeof part.text === "string" ? part.text.length : 0), 0) || 0,
        },
      });
      for (const name of Object.keys(traceCounts)) delete traceCounts[name];
      traceLast = {};
    };
    let cursor: EventCursor | undefined;
    // 与 cursor 并列的事件编号基线；旧版 bridge 两个字段都缺失时为 undefined。
    let lastEventId: number | undefined;
    let buffered: Array<{ replacement: PiChatReplacement; bytes: number }> = [];
    let bufferedBytes = 0;
    let snapshotInFlight = false;
    let snapshotQueued = false;
    let snapshotRequired: EventCursor | undefined;
    let connectionGeneration = 0;
    let sourceReady = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryDelay = 250;
    let approvalCursor: EventCursor | undefined;
    let approvalBuffered: Array<{ replacement: PiApprovalEvent; bytes: number }> = [];
    let approvalBufferedBytes = 0;
    let approvalSnapshotInFlight = false;
    let approvalSnapshotQueued = false;
    let approvalSnapshotGeneration = 0;
    const trustedDeviceId = selectedDeviceId;
    const trustedSessionId = selectedSessionId;
    const trustedUserId = currentUserId;
    lastEventId = getPiChatLastEventId(trustedUserId, trustedDeviceId, trustedSessionId);
    const scope = capturePiChatRequest(trustedUserId, trustedDeviceId, trustedSessionId);
    if (!isPiChatScopeCurrent(scope)) return;
    const isCurrent = () => !cancelled
      && selectedDeviceIdRef.current === trustedDeviceId
      && selectedSessionIdRef.current === trustedSessionId
      && useWebStore.getState().currentUserId === trustedUserId
      && isPiChatScopeCurrent(scope);
    const setRuntimeStatus = (status: "busy" | "idle") => {
      const store = useWebStore.getState();
      const projectPath = getSessionProjectInfo(store.sessionProjectIndex, trustedSessionId, trustedDeviceId)?.projectPath
        || activeProjectPathRef.current;
      if (projectPath) store.setPiSessionRuntimeStatus(trustedDeviceId, projectPath, trustedSessionId, status);
    };
    const applyReplacement = (replacement: PiChatReplacement) => {
      if (!isCurrent() || !cursor) return false;
      // 重放缓冲帧时同样校验基线；缺失时让调用方重新拉取。
      if (replacement.type === "chat.delta" && replacement.baseMessageId
          && !hasPiChatMessage(trustedUserId, trustedDeviceId, trustedSessionId, replacement.baseMessageId)) return false;
      if (replacement.eventId === undefined) {
        // 旧版 bridge：保持按 sequence 严格连续。
        if (replacement.epoch !== cursor.epoch || replacement.sequence !== cursor.sequence + 1) return false;
      } else {
        // 事件编号连续时，sequence 可能因其他客户端的 HTTP 读取而跳跃。
        if (replacement.epoch !== cursor.epoch || replacement.sequence < cursor.sequence) return false;
        if (lastEventId !== undefined && replacement.prevEventId !== lastEventId) return false;
      }
      // 空基线表示一次性追赶窗口，按整窗替换；有基线才按增量合并。
      const append = replacement.type === "chat.delta" && Boolean(replacement.baseMessageId);
      if (replacement.type === "chat.patch") {
        if (!commitAgyChatPatch(trustedUserId, trustedDeviceId, trustedSessionId, replacement, true)) return false;
        cursor = replacement;
      } else if (!commitPiChatSnapshot(trustedUserId, trustedDeviceId, trustedSessionId, replacement, { select: true, append })) {
          cursor = getPiChatCursor(trustedUserId, trustedDeviceId, trustedSessionId);
          if (cursor?.status) setSessionStatusRef.current(cursor.status);
          if (!cursor || cursor.epoch !== replacement.epoch || cursor.sequence < replacement.sequence) return false;
      } else {
          cursor = replacement;
      }
      if (replacement.eventId !== undefined) lastEventId = replacement.eventId;
      const observedStatus = cursor.status;
      if (!observedStatus) return false;
      // A fresh completion observer can replay the pre-prompt idle snapshot
      // while chat.prompt is still awaiting acceptance. It advances the chat
      // cursor, but must not replace the optimistic busy presentation.
      const status = observedStatus === "idle"
        && isPiPromptSubmissionInFlight(trustedUserId, trustedDeviceId, trustedSessionId)
        ? "busy"
        : observedStatus;
      setSessionStatusRef.current(status);
      setRuntimeStatus(status);
      const promptSubmission = acceptedPiPromptSubmission(trustedUserId, trustedDeviceId, trustedSessionId);
      if (status === "busy" && promptSubmission) {
        settlePiPromptSubmission(trustedUserId, trustedDeviceId, trustedSessionId, promptSubmission, cursor);
      }
      if (status === "idle"
        && !isPiPromptSubmissionInFlight(trustedUserId, trustedDeviceId, trustedSessionId)
        && isPiCompletionAfterFloor(trustedUserId, trustedDeviceId, trustedSessionId, cursor)) {
        notifyTaskCompletedRef.current(trustedSessionId);
      }
      scrollMessagesRef.current();
      return true;
    };
    const queueReplacement = (replacement: PiChatReplacement, bytes: number) => {
      if (buffered.length >= REPLAY_MAX_EVENTS || bufferedBytes + bytes > REPLAY_MAX_BYTES) {
        buffered = [];
        bufferedBytes = 0;
        cursor = undefined;
        snapshotQueued = true;
        return;
      }
      buffered.push({ replacement, bytes });
      bufferedBytes += bytes;
    };
    const replaceApprovals = (approvals: PiApprovalEvent["approvals"], nextCursor: { epoch: string; sequence: number }, expectedCursor?: { epoch: string; sequence: number } | null) => {
      const store = useWebStore.getState();
      const known = new Set(store.pendingPiApprovals.map((item) => interactionCompositeKeyForItem("pi-approval", item)));
      const projectPath = getSessionProjectInfo(store.sessionProjectIndex, trustedSessionId, trustedDeviceId)?.projectPath || "";
      const pending = approvals.map((approval) => pendingPiApproval(approval, trustedDeviceId, projectPath));
      if (!store.replacePendingPiApprovals(trustedDeviceId, trustedSessionId, pending, nextCursor, expectedCursor)) return false;
      for (const approval of pending) if (!known.has(interactionCompositeKeyForItem("pi-approval", approval))) onApprovalDiscoveredRef.current?.(approval);
      return true;
    };
    const applyApprovalReplacement = (replacement: PiApprovalEvent) => {
      if (!isCurrent() || !approvalCursor || replacement.epoch !== approvalCursor.epoch || replacement.sequence !== approvalCursor.sequence + 1) return false;
      const previousCursor = approvalCursor;
      const nextCursor = { epoch: replacement.epoch, sequence: replacement.sequence };
      if (!replaceApprovals(replacement.approvals, nextCursor, previousCursor)) return false;
      approvalCursor = nextCursor;
      return true;
    };
    const queueApprovalReplacement = (replacement: PiApprovalEvent, bytes: number) => {
      if (approvalBuffered.length >= REPLAY_MAX_EVENTS || approvalBufferedBytes + bytes > REPLAY_MAX_BYTES) {
        approvalBuffered = [];
        approvalBufferedBytes = 0;
        approvalCursor = undefined;
        approvalSnapshotQueued = true;
        return;
      }
      approvalBuffered.push({ replacement, bytes });
      approvalBufferedBytes += bytes;
    };
    const refreshApprovalSnapshot = async () => {
      if (!isCurrent()) return;
      if (approvalSnapshotInFlight) {
        approvalSnapshotQueued = true;
        return;
      }
      approvalSnapshotInFlight = true;
      approvalSnapshotQueued = false;
      const generation = approvalSnapshotGeneration;
      const expectedCursor = useWebStore.getState().piApprovalCursors[`${encodeURIComponent(trustedDeviceId)}:${encodeURIComponent(trustedSessionId)}`] || null;
      try {
        const snapshot = await listPiApprovals(trustedDeviceId, trustedSessionId);
        if (!isCurrent() || accountInteractionCovers("pi", trustedDeviceId)) return;
        if (generation !== approvalSnapshotGeneration) {
          approvalSnapshotQueued = true;
          return;
        }
        if (replaceApprovals(snapshot.approvals, snapshot.cursor, expectedCursor)) {
          approvalCursor = snapshot.cursor;
        } else {
          const currentCursor = useWebStore.getState().piApprovalCursors[`${encodeURIComponent(trustedDeviceId)}:${encodeURIComponent(trustedSessionId)}`];
          if (!currentCursor || currentCursor.epoch !== snapshot.cursor.epoch || currentCursor.sequence < snapshot.cursor.sequence) {
            approvalSnapshotQueued = true;
            return;
          }
          approvalCursor = currentCursor;
        }
        const replay = approvalBuffered;
        approvalBuffered = [];
        approvalBufferedBytes = 0;
        for (const { replacement, bytes } of replay) {
          if (replacement.epoch !== approvalCursor.epoch || replacement.sequence <= approvalCursor.sequence) continue;
          if (!applyApprovalReplacement(replacement)) {
            queueApprovalReplacement(replacement, bytes);
            approvalCursor = undefined;
            approvalSnapshotQueued = true;
            break;
          }
        }
      } catch (error) {
        approvalCursor = undefined;
        if (isCurrent() && !accountInteractionCovers("pi", trustedDeviceId) && generation === approvalSnapshotGeneration && isDefinitivePiApprovalError(error)) {
          useWebStore.getState().replacePendingPiApprovals(trustedDeviceId, trustedSessionId, []);
        }
      } finally {
        approvalSnapshotInFlight = false;
        if (approvalSnapshotQueued && isCurrent()) void refreshApprovalSnapshot();
      }
    };
    const replay = createAgyChatReplay({
        userId: trustedUserId, deviceId: trustedDeviceId, sessionId: trustedSessionId, current: isCurrent,
        apply: (frame) => {
            cursor = getPiChatCursor(trustedUserId, trustedDeviceId, trustedSessionId);
            lastEventId = getPiChatLastEventId(trustedUserId, trustedDeviceId, trustedSessionId);
            return applyReplacement(frame);
        },
        loadHistory: () => { if (!snapshotInFlight) void refreshAuthoritativeSnapshot(); },
        onSyncing: (syncing) => { if (sourceReady) setEventState(syncing ? "syncing" : "live"); },
    });
    const refreshAuthoritativeSnapshot = async (force = false) => {
      if (!isCurrent()) return;
      if (force && retryTimer !== undefined) {
        // 新的连接或新的错误让旧的退避失效：立即重试，避免把恢复拖到 8 秒之后。
        clearTimeout(retryTimer);
        retryTimer = undefined;
        retryDelay = 250;
      }
      if (snapshotInFlight) {
        snapshotQueued = true;
        return;
      }
      if (retryTimer !== undefined) return;
      snapshotInFlight = true;
      snapshotQueued = false;
      const generation = connectionGeneration;
      const bufferedAtStart = new Set(buffered);
      const requiredAtStart = snapshotRequired;
      const promptSubmission = acceptedPiPromptSubmission(trustedUserId, trustedDeviceId, trustedSessionId);
      const protectedAtStart = isPiPromptSubmissionInFlight(trustedUserId, trustedDeviceId, trustedSessionId);
      const promptGeneration = piPromptGeneration(trustedUserId, trustedDeviceId, trustedSessionId);
      try {
        const boundary = await refreshSnapshotRef.current();
      trace(boundary ? "snapshot_ok" : "snapshot_empty");
        if (!isCurrent()) return;
        // snapshot 提交会把响应里的 eventId 写入缓存；重新读取作为新基线。
        lastEventId = getPiChatLastEventId(trustedUserId, trustedDeviceId, trustedSessionId);
        if (generation !== connectionGeneration || !boundary || !/^[A-Za-z0-9_-]{16,128}$/.test(boundary.epoch) || !Number.isSafeInteger(boundary.sequence) || boundary.sequence < 0) {
            snapshotQueued = true;
            setEventState("reconnecting");
            return;
        }
        if (snapshotRequired && (requiredAtStart !== snapshotRequired
            || (boundary.epoch === snapshotRequired.epoch && boundary.sequence < snapshotRequired.sequence))) {
            snapshotQueued = true;
            setEventState("reconnecting");
            return;
        }
        snapshotRequired = undefined;
        cursor = boundary;
        let settledPrompt = false;
        if (promptSubmission) {
          settledPrompt = Boolean(boundary.status) && settlePiPromptSubmission(trustedUserId, trustedDeviceId, trustedSessionId, promptSubmission, boundary);
        }
        const generationStable = piPromptGeneration(trustedUserId, trustedDeviceId, trustedSessionId) === promptGeneration;
        const unprotected = !isPiPromptSubmissionInFlight(trustedUserId, trustedDeviceId, trustedSessionId);
        const replay = buffered;
        buffered = [];
        bufferedBytes = 0;
        for (const [index, item] of replay.entries()) {
          const { replacement } = item;
          if (replacement.epoch === cursor.epoch && replacement.sequence <= cursor.sequence) continue;
          if (replacement.epoch !== cursor.epoch && bufferedAtStart.has(item)) continue;
          if (!applyReplacement(replacement)) {
            for (const pending of replay.slice(index)) queueReplacement(pending.replacement, pending.bytes);
            cursor = undefined;
            snapshotQueued = true;
            break;
          }
        }
        if (cursor && !snapshotQueued) {
            retryDelay = 250;
            setEventState("live");
            if (cursor === boundary && boundary.status === "idle" && (settledPrompt
                || (unprotected && generationStable && (!protectedAtStart || Boolean(promptSubmission))))) {
                notifyTaskCompletedRef.current(trustedSessionId);
            }
        }
      } catch {
        if (isCurrent()) {
            snapshotQueued = true;
            setEventState("reconnecting");
        }
      } finally {
        snapshotInFlight = false;
        replay.afterHistory();
        if (snapshotQueued && isCurrent() && retryTimer === undefined) {
            trace("snapshot_retry");
            retryTimer = setTimeout(() => {
                retryTimer = undefined;
                void refreshAuthoritativeSnapshot();
            }, retryDelay);
            retryDelay = Math.min(retryDelay * 2, 2000);
        }
      }
    };

    setEventState("connecting");
    // 事件来源由 piEventStream 选择：直连可用时走 STUN 隧道，否则回退中继 SSE。
    const handleStreamOpen = () => {
      if (!isCurrent()) return;
      sourceReady = true;
      connectionGeneration++;
      invalidatePiChatRequests(trustedUserId, trustedDeviceId, trustedSessionId);
      snapshotRequired = undefined;
      cursor = undefined;
      buffered = [];
      bufferedBytes = 0;
      if (!replay.resume()) void refreshAuthoritativeSnapshot(true);
      approvalCursor = undefined;
      approvalBuffered = [];
      approvalBufferedBytes = 0;
      approvalSnapshotGeneration++;
      void refreshApprovalSnapshot();
    };
    const handleChatEvent = (data: string) => {
      if (!isCurrent()) return;
      traceEvents++;
      const replacement = parsePiChatReplacement(data);
      if (!replacement) {
        trace("parse_failed");
        cursor = undefined;
        snapshotQueued = true;
        void refreshAuthoritativeSnapshot();
        return;
      }
      // 设备级订阅会收到其它会话的事件；只处理当前会话，避免无意义的整窗刷新。
      if (replacement.sessionId !== trustedSessionId) {
        trace("session_mismatch");
        return;
      }
      if (replacement.type === "chat.patch") {
          replay.offer(replacement);
          return;
      }
      const eventInfo = { type: replacement.type, sequence: replacement.sequence, eventId: replacement.eventId ?? null, prevEventId: replacement.prevEventId ?? null };
      const bytes = new TextEncoder().encode(data).byteLength;
      // 事件编号只在同一 epoch 内有意义；bridge 重启后从 1 重新计数。
      if (cursor?.epoch === replacement.epoch && replacement.eventId !== undefined && lastEventId !== undefined) {
        if (replacement.eventId <= lastEventId) {
          // 已应用的编号通常是重复帧。但 bridge 会在会话关闭后重置每会话计数，
          // 而 epoch 只在进程重启时变化；此时正文仍可能更新。内容修订号更新就必
          // 须按权威历史修复，不能按重复帧丢弃。
          if (replacement.sequence <= cursor.sequence) {
            trace("duplicate", eventInfo);
            return;
          }
          trace("replay_repair", eventInfo);
          snapshotRequired = replacement;
          if (!snapshotInFlight) invalidatePiChatRequests(trustedUserId, trustedDeviceId, trustedSessionId);
          setRuntimeStatus(replacement.status);
          cursor = undefined;
          buffered = [];
          bufferedBytes = 0;
          void refreshAuthoritativeSnapshot();
          return;
        }
        // 事件编号不连续说明中间有事件没收到。用本地锚点拉增量，不应用这一帧。
        if (piChatEventGap(lastEventId, replacement)) {
          trace("gap_repair", eventInfo);
          snapshotRequired = replacement;
          if (!snapshotInFlight) invalidatePiChatRequests(trustedUserId, trustedDeviceId, trustedSessionId);
          setRuntimeStatus(replacement.status);
          cursor = undefined;
          buffered = [];
          bufferedBytes = 0;
          void refreshAuthoritativeSnapshot();
          return;
        }
      }
      // 增量基线不在本地缓存时无法安全合并，改为拉取权威历史。
      if (replacement.type === "chat.delta" && replacement.baseMessageId
          && !hasPiChatMessage(trustedUserId, trustedDeviceId, trustedSessionId, replacement.baseMessageId)) {
        trace("base_repair", eventInfo);
        snapshotRequired = replacement;
        if (!snapshotInFlight) invalidatePiChatRequests(trustedUserId, trustedDeviceId, trustedSessionId);
        setRuntimeStatus(replacement.status);
        cursor = undefined;
        buffered = [];
        bufferedBytes = 0;
        void refreshAuthoritativeSnapshot();
        return;
      }
      if (cursor?.epoch === replacement.epoch && replacement.sequence < cursor.sequence) {
        trace("stale", eventInfo);
        return;
      }
      if (cursor?.epoch === replacement.epoch && replacement.sequence === cursor.sequence && replacement.type === "chat.replaced") {
        // 内容未变化，但事件编号已前进，记录它以免下一次被误判为漏事件。
        if (replacement.eventId !== undefined) lastEventId = replacement.eventId;
        return;
      }
      if (replacement.type === "chat.resync") {
        if (snapshotRequired?.epoch === replacement.epoch && replacement.sequence <= snapshotRequired.sequence) {
          trace("resync_duplicate", eventInfo);
          return;
        }
        trace("resync_repair", eventInfo);
        const knownEpoch = snapshotRequired?.epoch ?? cursor?.epoch
            ?? getPiChatCursor(trustedUserId, trustedDeviceId, trustedSessionId)?.epoch;
        // 同一运行代的连续刷新信号只提高目标版本，不作废在途读取。
        if (!snapshotInFlight || knownEpoch !== replacement.epoch) {
            invalidatePiChatRequests(trustedUserId, trustedDeviceId, trustedSessionId);
        }
        snapshotRequired = replacement;
        setRuntimeStatus(replacement.status);
        const promptSubmission = acceptedPiPromptSubmission(trustedUserId, trustedDeviceId, trustedSessionId);
        if (replacement.status === "busy" && promptSubmission) {
          settlePiPromptSubmission(trustedUserId, trustedDeviceId, trustedSessionId, promptSubmission, replacement);
        }
        cursor = undefined;
        buffered = [];
        bufferedBytes = 0;
        void refreshAuthoritativeSnapshot();
        return;
      }
      if (snapshotInFlight || !cursor) {
        trace("buffered", eventInfo);
        queueReplacement(replacement, bytes);
        if (!snapshotInFlight) void refreshAuthoritativeSnapshot();
        return;
      }
      if (!applyReplacement(replacement)) {
        trace("apply_failed", eventInfo);
        queueReplacement(replacement, bytes);
        cursor = undefined;
        void refreshAuthoritativeSnapshot();
      } else {
        trace("applied", eventInfo);
      }
    };
    const handleApprovalEvent = (data: string) => {
      if (!isCurrent() || accountInteractionCovers("pi", trustedDeviceId)) return;
      const replacement = parsePiApprovalEvent(data);
      if (!replacement || replacement.sessionId !== trustedSessionId) {
        approvalCursor = undefined;
        approvalSnapshotQueued = true;
        void refreshApprovalSnapshot();
        return;
      }
      const bytes = new TextEncoder().encode(data).byteLength;
      if (replacement.type === "approval.resync") {
        approvalCursor = undefined;
        approvalBuffered = [];
        approvalBufferedBytes = 0;
        void refreshApprovalSnapshot();
        return;
      }
      if (approvalSnapshotInFlight || !approvalCursor) {
        queueApprovalReplacement(replacement, bytes);
        if (!approvalSnapshotInFlight) void refreshApprovalSnapshot();
        return;
      }
      if (!applyApprovalReplacement(replacement)) {
        queueApprovalReplacement(replacement, bytes);
        approvalCursor = undefined;
        void refreshApprovalSnapshot();
      }
    };
    const handleStreamError = () => {
      if (!isCurrent()) return;
      sourceReady = false;
      connectionGeneration++;
      invalidatePiChatRequests(trustedUserId, trustedDeviceId, trustedSessionId);
      cursor = undefined;
      buffered = [];
      bufferedBytes = 0;
      approvalCursor = undefined;
      approvalBuffered = [];
      approvalBufferedBytes = 0;
      approvalSnapshotGeneration++;
      void refreshApprovalSnapshot();
      setEventState("reconnecting");
      if (!getAgyChatCheckpoint(trustedUserId, trustedDeviceId, trustedSessionId)) void refreshAuthoritativeSnapshot(true);
    };
    const anchor = getPiChatAnchor(trustedUserId, trustedDeviceId, trustedSessionId);
    const routing = useWebStore.getState().piRoutingBySessionKey[`${trustedDeviceId}:${trustedSessionId}`];
    // 未知后端先走中继：直连事件流只包含 Pi runtime 的事件，路由晚到时不
    // 能让直连先接管。后端确定后由 effect 重启流。
    const directAllowed = sessionBackend === "pi" || sessionBackend === "agy" || sessionBackend === "codex";
    const baseline = anchor ? {
      relay: { sessionId: trustedSessionId, messageId: anchor },
      ...(directAllowed && routing ? { direct: { sessionId: routing.nativeId, cwd: routing.directory, messageId: anchor } } : {}),
    } : undefined;
    const stream = subscribePiSessionEvents(trustedDeviceId, trustedSessionId, {
      onOpen: handleStreamOpen,
      onChat: handleChatEvent,
      onApproval: handleApprovalEvent,
      onError: handleStreamError,
    }, baseline, { direct: directAllowed });
    const traceTimer = setInterval(traceFlush, 1000);
    const heartbeatTimer = setInterval(traceHeartbeat, 5000);
    return () => {
      cancelled = true;
      clearInterval(traceTimer);
      clearInterval(heartbeatTimer);
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      invalidatePiChatRequests(trustedUserId, trustedDeviceId, trustedSessionId);
      replay.close();
      stream();
    };
  }, [auth, currentUserId, selectedDeviceId, selectedSessionId, selectedDeviceIdRef, selectedSessionIdRef, sessionBackend, setEventState]);
}
