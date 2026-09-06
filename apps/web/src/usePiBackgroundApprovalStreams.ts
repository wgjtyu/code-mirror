import { useEffect, useRef } from "react";
import { isValidPiSessionId, listPiApprovals, listPiChatHistory, piEventsURL, type PiApprovalEvent } from "./api";
import { parsePiApprovalEvent, pendingPiApproval } from "./piApproval";
import { isDefinitivePiApprovalError } from "./piApprovalErrors";
import { parsePiChatReplacement } from "./piEvent";
import { getSessionProjectInfo } from "./pending";
import { acceptedPiPromptSubmission, isPiCompletionAfterFloor, isPiPromptSubmissionInFlight, piPromptGeneration, settlePiPromptSubmission } from "./piPromptTracking";
import { type PendingPiApproval, useWebStore } from "./store";
import { interactionCompositeKeyForItem } from "./interactionIdentity";
import { accountInteractionCovers } from "./accountInteractionCoverage";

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
    const sources: EventSource[] = [];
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
      let cursor: { epoch: string; sequence: number } | undefined;
      let chatCursor: { epoch: string; sequence: number } | undefined;
      let snapshotGeneration = 0;
      let retired = false;
      let source: EventSource | undefined;
      const retire = () => {
        if (!isCurrent() || retired) return;
        retired = true;
        snapshotGeneration++;
        source?.close();
        const store = useWebStore.getState();
        setRuntimeStatus(deviceId, sessionId, "idle");
        notifyTaskCompletedRef.current(sessionId);
        store.replacePendingPiApprovals(deviceId, sessionId, []);
      };
      const replaceApprovals = (approvals: PiApprovalEvent["approvals"], nextCursor: { epoch: string; sequence: number }, expectedCursor?: { epoch: string; sequence: number } | null) => {
        if (!isCurrent() || retired || (cursor?.epoch === nextCursor.epoch && cursor.sequence >= nextCursor.sequence)) return false;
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
          const snapshot = await listPiApprovals(deviceId, sessionId);
          if (isCurrent() && !retired && !accountInteractionCovers("pi", deviceId) && generation === snapshotGeneration) replaceApprovals(snapshot.approvals, snapshot.cursor, expectedCursor);
        } catch (error) {
          if (isCurrent() && !retired && !accountInteractionCovers("pi", deviceId) && generation === snapshotGeneration && isDefinitivePiApprovalError(error)) {
            useWebStore.getState().replacePendingPiApprovals(deviceId, sessionId, []);
          }
          // The realtime stream retries; approval details stay memory-only.
        }
      };
      const refreshCompletion = async (generation: number) => {
        const promptSubmission = acceptedPiPromptSubmission(trustedUserId, deviceId, sessionId);
        const protectedAtStart = isPiPromptSubmissionInFlight(trustedUserId, deviceId, sessionId);
        const promptGeneration = piPromptGeneration(trustedUserId, deviceId, sessionId);
        try {
          const history = await listPiChatHistory(deviceId, sessionId);
          if (!isCurrent() || retired || generation !== snapshotGeneration) return;
          if (promptSubmission) {
            const settled = settlePiPromptSubmission(trustedUserId, deviceId, sessionId, promptSubmission, history.cursor);
            if (!settled && (isPiPromptSubmissionInFlight(trustedUserId, deviceId, sessionId)
              || piPromptGeneration(trustedUserId, deviceId, sessionId) !== promptGeneration)) return;
          } else if (protectedAtStart
            || isPiPromptSubmissionInFlight(trustedUserId, deviceId, sessionId)
            || piPromptGeneration(trustedUserId, deviceId, sessionId) !== promptGeneration) {
            return;
          }
          chatCursor = history.cursor;
          setRuntimeStatus(deviceId, sessionId, history.status);
          if (history.status === "idle") retire();
        } catch {
          // Chat events remain authoritative while a transient snapshot fails.
        }
      };
      source = new EventSource(piEventsURL(deviceId, sessionId), { withCredentials: true });
      sources.push(source);
      source.addEventListener("connected", () => {
        if (!isCurrent() || retired) return;
        cursor = undefined;
        snapshotGeneration++;
        void refreshSnapshot(snapshotGeneration);
        void refreshCompletion(snapshotGeneration);
      });
      source.addEventListener("pi-approval", (event) => {
        if (!isCurrent() || retired || accountInteractionCovers("pi", deviceId) || !(event instanceof MessageEvent)) return;
        const replacement = parsePiApprovalEvent(String(event.data));
        if (!replacement || replacement.sessionId !== sessionId || replacement.type === "approval.resync") {
          snapshotGeneration++;
          void refreshSnapshot(snapshotGeneration);
          return;
        }
        if (!replaceApprovals(replacement.approvals, replacement, cursor || null)) {
          snapshotGeneration++;
          void refreshSnapshot(snapshotGeneration);
        }
      });
      source.addEventListener("pi", (event) => {
        if (!isCurrent() || retired || !(event instanceof MessageEvent)) return;
        const replacement = parsePiChatReplacement(String(event.data));
        if (!replacement || replacement.sessionId !== sessionId) return;
        if (chatCursor?.epoch === replacement.epoch && chatCursor.sequence >= replacement.sequence) return;
        chatCursor = replacement;
        setRuntimeStatus(deviceId, sessionId, replacement.status);
        const promptSubmission = acceptedPiPromptSubmission(trustedUserId, deviceId, sessionId);
        if (replacement.status === "busy" && promptSubmission) {
          settlePiPromptSubmission(trustedUserId, deviceId, sessionId, promptSubmission, replacement);
        }
        if (replacement.status === "idle"
          && !isPiPromptSubmissionInFlight(trustedUserId, deviceId, sessionId)
          && isPiCompletionAfterFloor(trustedUserId, deviceId, sessionId, replacement)) retire();
      });
      source.onerror = () => {
        if (!isCurrent() || retired) return;
        snapshotGeneration++;
        void refreshSnapshot(snapshotGeneration);
        void refreshCompletion(snapshotGeneration);
      };
    }

    return () => {
      cancelled = true;
      for (const source of sources) source.close();
    };
  }, [auth, backgroundSessionKey, currentUserId]);
}
