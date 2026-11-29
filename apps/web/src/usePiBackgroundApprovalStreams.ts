import { createAgyChatReplay } from "./agyChatReplay";
import { useEffect, useRef } from "react";
import { isValidPiSessionId, listPiApprovals, logFrontend, type PiApprovalEvent } from "./api";
import { subscribePiSessionEvents } from "./piEventStream";
import { parsePiApprovalEvent, pendingPiApproval } from "./piApproval";
import { isDefinitivePiApprovalError } from "./piApprovalErrors";
import { parsePiChatReplacement, piChatEventGap, type PiChatReplacement } from "./piEvent";
import { getSessionProjectInfo } from "./pending";
import { acceptedPiPromptSubmission, isPiCompletionAfterFloor, isPiPromptSubmissionInFlight, piPromptGeneration, settlePiPromptSubmission } from "./piPromptTracking";
import { type PendingPiApproval, useWebStore } from "./store";
import { interactionCompositeKeyForItem } from "./interactionIdentity";
import { accountInteractionCovers } from "./accountInteractionCoverage";
import { capturePiChatRequest, commitAgyChatPatch, getAgyChatCheckpoint, commitPiChatHistoryResult, commitPiChatSnapshot, fetchPiChatHistoryDelta, getPiChatCursor, getPiChatLastEventId, hasPiChatMessage, invalidatePiChatRequests, isPiChatScopeCurrent } from "./piChatCache";

type UsePiBackgroundApprovalStreamsOptions = {
  auth: string;
  selectedDeviceId: string;
  selectedSessionId: string;
  notifyTaskCompleted: (sessionId: string) => void;
  onApprovalDiscovered?: (approval: PendingPiApproval) => void;
};

export function usePiBackgroundApprovalStreams({
  auth,
  selectedDeviceId,
  selectedSessionId,
  notifyTaskCompleted,
  onApprovalDiscovered,
}: UsePiBackgroundApprovalStreamsOptions): void {
  const currentUserId = useWebStore((state) => state.currentUserId);
  const backgroundSessionKey = useWebStore((state) => {
    const sessions = new Map<string, [string, string]>();
    for (const sessionId of state.pendingTaskSessionIds) {
      const deviceId = state.pendingTaskSessions[sessionId]?.deviceId;
      if (deviceId && isValidPiSessionId(sessionId)) sessions.set(`${deviceId}\0${sessionId}`, [deviceId, sessionId]);
    }
    for (const approval of state.pendingPiApprovals) {
      if (isValidPiSessionId(approval.sessionId)) sessions.set(`${approval.deviceId}\0${approval.sessionId}`, [approval.deviceId, approval.sessionId]);
    }
    sessions.delete(`${selectedDeviceId}\0${selectedSessionId}`);
    return JSON.stringify([...sessions.values()].sort(([leftDevice, leftSession], [rightDevice, rightSession]) =>
      leftDevice.localeCompare(rightDevice) || leftSession.localeCompare(rightSession)));
  });
  const onApprovalDiscoveredRef = useRef(onApprovalDiscovered);
  const notifyTaskCompletedRef = useRef(notifyTaskCompleted);
  onApprovalDiscoveredRef.current = onApprovalDiscovered;
  notifyTaskCompletedRef.current = notifyTaskCompleted;

  useEffect(() => {
    if (auth !== "authenticated") return;
    const sessions = JSON.parse(backgroundSessionKey) as Array<[string, string]>;
    if (sessions.length === 0) return;
    const trustedUserId = currentUserId;
    const cleanups: Array<() => void> = [];
    let cancelled = false;
    const isCurrent = () => !cancelled && useWebStore.getState().currentUserId === trustedUserId;
    const setRuntimeStatus = (deviceId: string, sessionId: string, status: "busy" | "idle") => {
      const store = useWebStore.getState();
      const projectPath = store.pendingTaskSessions[sessionId]?.projectPath
        || store.pendingPiApprovals.find((approval) => approval.deviceId === deviceId && approval.sessionId === sessionId)?.projectPath
        || getSessionProjectInfo(store.sessionProjectIndex, sessionId, deviceId)?.projectPath
        || "";
      if (projectPath) store.setPiSessionRuntimeStatus(deviceId, projectPath, sessionId, status);
    };

    for (const [deviceId, sessionId] of sessions) {
      const scope = capturePiChatRequest(trustedUserId, deviceId, sessionId);
      if (!isPiChatScopeCurrent(scope)) continue;
      const isSessionCurrent = () => isCurrent() && !retired && isPiChatScopeCurrent(scope);
      let cursor: { epoch: string; sequence: number } | undefined;
      let chatCursor: { epoch: string; sequence: number } | undefined;
      let snapshotGeneration = 0;
      let chatGeneration = 0;
      let chatInFlight = false;
      let chatQueued = false;
      let chatRequired: { epoch: string; sequence: number } | undefined;
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      let retryDelay = 250;
      const controller = new AbortController();
      let retired = false;
      let stream: (() => void) | undefined;
      const retire = () => {
        if (!isSessionCurrent()) return;
        retired = true;
        snapshotGeneration++;
        if (retryTimer !== undefined) clearTimeout(retryTimer);
        controller.abort();
        replay.close();
        stream?.();
        const store = useWebStore.getState();
        setRuntimeStatus(deviceId, sessionId, "idle");
        notifyTaskCompletedRef.current(sessionId);
        store.replacePendingPiApprovals(deviceId, sessionId, []);
      };
      const replaceApprovals = (approvals: PiApprovalEvent["approvals"], nextCursor: { epoch: string; sequence: number }, expectedCursor?: { epoch: string; sequence: number } | null) => {
        if (!isSessionCurrent() || (cursor?.epoch === nextCursor.epoch && cursor.sequence >= nextCursor.sequence)) return false;
        const store = useWebStore.getState();
        const known = new Set(store.pendingPiApprovals.map((item) => interactionCompositeKeyForItem("pi-approval", item)));
        const projectPath = store.pendingTaskSessions[sessionId]?.projectPath
          || store.pendingPiApprovals.find((approval) => approval.deviceId === deviceId && approval.sessionId === sessionId)?.projectPath
          || getSessionProjectInfo(store.sessionProjectIndex, sessionId, deviceId)?.projectPath
          || "";
        const pending = approvals.map((approval) => pendingPiApproval(approval, deviceId, projectPath));
        if (!store.replacePendingPiApprovals(deviceId, sessionId, pending, nextCursor, expectedCursor)) return false;
        cursor = nextCursor;
        for (const approval of pending) if (!known.has(interactionCompositeKeyForItem("pi-approval", approval))) onApprovalDiscoveredRef.current?.(approval);
        return true;
      };
      const refreshSnapshot = async (generation: number) => {
        try {
          const expectedCursor = useWebStore.getState().piApprovalCursors[`${encodeURIComponent(deviceId)}:${encodeURIComponent(sessionId)}`] || null;
          const snapshot = await listPiApprovals(deviceId, sessionId, { signal: controller.signal });
          if (isSessionCurrent() && !accountInteractionCovers("pi", deviceId) && generation === snapshotGeneration) replaceApprovals(snapshot.approvals, snapshot.cursor, expectedCursor);
        } catch (error) {
          if (isSessionCurrent() && !accountInteractionCovers("pi", deviceId) && generation === snapshotGeneration && isDefinitivePiApprovalError(error)) {
            useWebStore.getState().replacePendingPiApprovals(deviceId, sessionId, []);
          }
          // The realtime stream retries; approval details stay memory-only.
        }
      };
      const replay = createAgyChatReplay({
          userId: trustedUserId, deviceId, sessionId, current: isSessionCurrent,
          apply: (frame) => {
              if (!commitAgyChatPatch(trustedUserId, deviceId, sessionId, frame)) return false;
              chatCursor = frame;
              setRuntimeStatus(deviceId, sessionId, frame.status);
              const prompt = acceptedPiPromptSubmission(trustedUserId, deviceId, sessionId);
              if (prompt) settlePiPromptSubmission(trustedUserId, deviceId, sessionId, prompt, frame);
              if (frame.status === "idle" && !isPiPromptSubmissionInFlight(trustedUserId, deviceId, sessionId)
                  && isPiCompletionAfterFloor(trustedUserId, deviceId, sessionId, frame)) retire();
              return true;
          },
          loadHistory: () => { if (!chatInFlight) void refreshCompletion(); },
      });
      const refreshCompletion = async (force = false) => {
        if (!isSessionCurrent()) return;
        if (force && retryTimer !== undefined) {
            // 新的连接或新的错误让旧的退避失效：立即重试，避免把恢复拖到 8 秒之后。
            clearTimeout(retryTimer);
            retryTimer = undefined;
            retryDelay = 250;
        }
        if (chatInFlight) {
            chatQueued = true;
            return;
        }
        if (retryTimer !== undefined) return;
        chatInFlight = true;
        chatQueued = false;
        const generation = chatGeneration;
        const requiredAtStart = chatRequired;
        const request = capturePiChatRequest(trustedUserId, deviceId, sessionId);
        const promptSubmission = acceptedPiPromptSubmission(trustedUserId, deviceId, sessionId);
        const protectedAtStart = isPiPromptSubmissionInFlight(trustedUserId, deviceId, sessionId);
        const promptGeneration = piPromptGeneration(trustedUserId, deviceId, sessionId);
        try {
          const loaded = await fetchPiChatHistoryDelta(trustedUserId, deviceId, sessionId, { signal: controller.signal, request });
          if (!loaded || !isSessionCurrent()) return;
          if (generation !== chatGeneration) {
              chatQueued = true;
              return;
          }
          const history = loaded.history;
          const committed = commitPiChatHistoryResult(trustedUserId, deviceId, sessionId, loaded);
          const boundary = getPiChatCursor(trustedUserId, deviceId, sessionId);
          if (!boundary || (!committed && history.cursor.epoch !== boundary.epoch)
              || (chatRequired && (requiredAtStart !== chatRequired || (boundary.epoch === chatRequired.epoch
              ? boundary.sequence < chatRequired.sequence
              : !committed)))) {
              const reason = !boundary
                ? 'no_cursor'
                : (history.cursor.epoch !== boundary.epoch && !committed)
                  ? 'epoch_mismatch'
                  : 'required_not_met';
              void logFrontend("info", "frontend pi background snapshot retry", {
                sessionID: sessionId,
                deviceID: deviceId,
                reason,
                committed,
                boundarySequence: boundary ? boundary.sequence : null,
                historySequence: history.cursor.sequence,
                requiredSequence: chatRequired && boundary && chatRequired.epoch === boundary.epoch ? chatRequired.sequence : null,
              });
              chatQueued = true;
              return;
          }
          chatCursor = boundary;
          chatRequired = undefined;
          retryDelay = 250;
          setRuntimeStatus(deviceId, sessionId, boundary.status);
          if (promptSubmission) {
            const settled = settlePiPromptSubmission(trustedUserId, deviceId, sessionId, promptSubmission, boundary);
            if (!settled && (isPiPromptSubmissionInFlight(trustedUserId, deviceId, sessionId)
              || piPromptGeneration(trustedUserId, deviceId, sessionId) !== promptGeneration)) return;
          } else if (protectedAtStart
            || isPiPromptSubmissionInFlight(trustedUserId, deviceId, sessionId)
            || piPromptGeneration(trustedUserId, deviceId, sessionId) !== promptGeneration) {
            return;
          }
          if (boundary.status === "idle") retire();
        } catch {
          chatQueued = true;
        } finally {
          chatInFlight = false;
          replay.afterHistory();
          if (chatQueued && isSessionCurrent() && retryTimer === undefined) {
              retryTimer = setTimeout(() => {
                  retryTimer = undefined;
                  void refreshCompletion();
              }, retryDelay);
              retryDelay = Math.min(retryDelay * 2, 2000);
          }
        }
      };
      // 增量事件只有在基线仍存在时才能安全合并；否则必须重新拉取历史。
      const requireChatCompletion = (replacement: PiChatReplacement) => {
        if (chatRequired?.epoch === replacement.epoch && replacement.sequence <= chatRequired.sequence) return;
        // 不要作废在途的权威读取。那个读取就是当前修复本身；作废它会让每次事件
        // 都拒绝上一帧的结果，形成每 2 秒一次的重试循环。读取结果的旧序列由下面
        // 的 chatRequired 检查处理。
        chatRequired = replacement;
        void refreshCompletion();
      };
      cleanups.push(() => {
          controller.abort();
          replay.close();
          if (retryTimer !== undefined) clearTimeout(retryTimer);
          invalidatePiChatRequests(trustedUserId, deviceId, sessionId);
      });
      const handleStreamOpen = () => {
        if (!isSessionCurrent()) return;
        cursor = undefined;
        snapshotGeneration++;
        chatGeneration++;
        chatRequired = undefined;
        invalidatePiChatRequests(trustedUserId, deviceId, sessionId);
        void refreshSnapshot(snapshotGeneration);
        if (!replay.resume()) void refreshCompletion(true);
      };
      const handleApprovalEvent = (data: string) => {
        if (!isSessionCurrent() || accountInteractionCovers("pi", deviceId)) return;
        const replacement = parsePiApprovalEvent(data);
        if (!replacement || replacement.sessionId !== sessionId || replacement.type === "approval.resync") {
          snapshotGeneration++;
          void refreshSnapshot(snapshotGeneration);
          return;
        }
        if (!replaceApprovals(replacement.approvals, replacement, cursor || null)) {
          if (cursor?.epoch === replacement.epoch && cursor.sequence >= replacement.sequence) return;
          snapshotGeneration++;
          void refreshSnapshot(snapshotGeneration);
        }
      };
      const handleChatEvent = (data: string) => {
        if (!isSessionCurrent()) return;
        const replacement = parsePiChatReplacement(data);
        if (!replacement || replacement.sessionId !== sessionId) {
            void refreshCompletion();
            return;
        }
        if (replacement.type === "chat.patch") {
            replay.offer(replacement);
            return;
        }
        const knownCursor = getPiChatCursor(trustedUserId, deviceId, sessionId) || chatCursor;
        const changedEpoch = knownCursor && knownCursor.epoch !== replacement.epoch;
        if (!changedEpoch && chatCursor?.epoch === replacement.epoch && (chatCursor.sequence > replacement.sequence
            || (chatCursor.sequence === replacement.sequence && replacement.type === "chat.replaced"))) return;
        // 事件编号不连续说明中间有事件丢失；增量无法安全合并，改为拉取历史。
        if (!changedEpoch && knownCursor?.epoch === replacement.epoch && replacement.eventId !== undefined) {
            const lastEventId = getPiChatLastEventId(trustedUserId, deviceId, sessionId);
            if (lastEventId !== undefined) {
                // 编号回退通常表示重复帧，但 bridge 会在会话关闭后重置每会话计数；
                // 内容修订号更新时必须按权威历史修复。
                if (replacement.eventId <= lastEventId) {
                    if (replacement.sequence > knownCursor.sequence) requireChatCompletion(replacement);
                    return;
                }
                if (piChatEventGap(lastEventId, replacement)) {
                    requireChatCompletion(replacement);
                    return;
                }
            }
        }
        if (replacement.type === "chat.resync" || changedEpoch) {
            if (chatRequired?.epoch === replacement.epoch && replacement.sequence <= chatRequired.sequence) return;
            // 同一运行代的在途历史仍可更新正文，完成仍须等到最新版本。
            if (!chatInFlight || (chatRequired?.epoch ?? knownCursor?.epoch) !== replacement.epoch) {
                invalidatePiChatRequests(trustedUserId, deviceId, sessionId);
            }
            const promptSubmission = acceptedPiPromptSubmission(trustedUserId, deviceId, sessionId);
            if (!changedEpoch && replacement.status === "busy" && promptSubmission) settlePiPromptSubmission(trustedUserId, deviceId, sessionId, promptSubmission, replacement);
            chatRequired = replacement;
            void refreshCompletion();
            return;
        }
        // 增量基线不在本地缓存时无法合并，改为拉取权威历史。
        if (replacement.type === "chat.delta" && replacement.baseMessageId
            && !hasPiChatMessage(trustedUserId, deviceId, sessionId, replacement.baseMessageId)) {
            requireChatCompletion(replacement);
            return;
        }
        const append = replacement.type === "chat.delta" && Boolean(replacement.baseMessageId);
        const committed = commitPiChatSnapshot(trustedUserId, deviceId, sessionId, replacement, { append });
        const boundary = committed ? replacement : getPiChatCursor(trustedUserId, deviceId, sessionId);
        if (!boundary || boundary.epoch !== replacement.epoch) {
            chatCursor = boundary;
            void refreshCompletion();
            return;
        }
        chatCursor = boundary;
        if (chatRequired?.epoch === boundary.epoch && boundary.sequence < chatRequired.sequence) {
            void refreshCompletion();
            return;
        }
        chatRequired = undefined;
        setRuntimeStatus(deviceId, sessionId, boundary.status);
        const promptSubmission = acceptedPiPromptSubmission(trustedUserId, deviceId, sessionId);
        if (boundary.status === "busy" && promptSubmission) {
          settlePiPromptSubmission(trustedUserId, deviceId, sessionId, promptSubmission, boundary);
        }
        if (boundary.status === "idle"
          && !isPiPromptSubmissionInFlight(trustedUserId, deviceId, sessionId)
          && isPiCompletionAfterFloor(trustedUserId, deviceId, sessionId, boundary)) retire();
      };
      const handleStreamError = () => {
        if (!isSessionCurrent()) return;
        snapshotGeneration++;
        chatGeneration++;
        invalidatePiChatRequests(trustedUserId, deviceId, sessionId);
        void refreshSnapshot(snapshotGeneration);
        if (!getAgyChatCheckpoint(trustedUserId, deviceId, sessionId)) void refreshCompletion(true);
      };
      // 事件来源由 piEventStream 选择：直连可用时走 STUN 隧道，否则回退中继 SSE。
      stream = subscribePiSessionEvents(deviceId, sessionId, {
        onOpen: handleStreamOpen,
        onChat: handleChatEvent,
        onApproval: handleApprovalEvent,
        onError: handleStreamError,
      });
      cleanups.push(stream);
    }

    return () => {
      cancelled = true;
      for (const cleanup of cleanups) cleanup();
    };
  }, [auth, backgroundSessionKey, currentUserId]);
}
