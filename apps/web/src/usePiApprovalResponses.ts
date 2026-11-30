import { useCallback, useRef, useState } from "react";
import { clearPiApprovals, isValidPiSessionId, listPiApprovals, RequestError, respondPiApproval, type PiApprovalDecision } from "./api";
import { errorMessage } from "./appHelpers";
import { pendingPiApproval } from "./piApproval";
import { type PendingPiApproval, useWebStore } from "./store";
import { interactionCompositeKeyForItem } from "./interactionIdentity";
import { getSessionProjectInfo } from "./pending";

export type ApprovingPiApprovalAction = { id: string; decision: PiApprovalDecision; interactionKey?: string } | null;

export function usePiApprovalResponses({
  selectedDeviceId,
  selectedSessionId,
  setError,
  onDiscovered,
}: {
  selectedDeviceId: string;
  selectedSessionId: string;
  setError: (value: string) => void;
  onDiscovered?: (approval: PendingPiApproval) => void;
}) {
  const [approvingPiApprovalAction, setApprovingPiApprovalAction] = useState<ApprovingPiApprovalAction>(null);
  const onDiscoveredRef = useRef(onDiscovered);
  const setErrorRef = useRef(setError);
  onDiscoveredRef.current = onDiscovered;
  setErrorRef.current = setError;

  const refreshPiApprovals = useCallback(async (options: { deviceId?: string; sessionId?: string; signal?: AbortSignal } = {}): Promise<boolean> => {
    const deviceId = options.deviceId || selectedDeviceId;
    const sessionId = options.sessionId || selectedSessionId;
    if (!deviceId || !isValidPiSessionId(sessionId)) return false;
    try {
      const expectedCursor = useWebStore.getState().piApprovalCursors[`${encodeURIComponent(deviceId)}:${encodeURIComponent(sessionId)}`] || null;
      const snapshot = await listPiApprovals(deviceId, sessionId, { signal: options.signal });
      const state = useWebStore.getState();
      const projectPath = getSessionProjectInfo(state.sessionProjectIndex, sessionId, deviceId)?.projectPath || "";
      const known = new Set(state.pendingPiApprovals.map((item) => interactionCompositeKeyForItem("pi-approval", item)));
      const approvals = snapshot.approvals.map((approval) => pendingPiApproval(approval, deviceId, projectPath));
      if (!state.replacePendingPiApprovals(deviceId, sessionId, approvals, snapshot.cursor, expectedCursor)) return true;
      for (const approval of approvals) if (!known.has(interactionCompositeKeyForItem("pi-approval", approval))) onDiscoveredRef.current?.(approval);
      return true;
    } catch (error) {
      if (options.signal?.aborted) return false;
      setErrorRef.current(errorMessage(error));
      return false;
    }
  }, [selectedDeviceId, selectedSessionId]);

  async function respondToPiApproval(approval: PendingPiApproval, decision: PiApprovalDecision, note?: string, answers?: Record<string, string[]>) {
    setApprovingPiApprovalAction({ id: approval.id, decision, interactionKey: interactionCompositeKeyForItem("pi-approval", approval) });
    setError("");
    try {
      if (answers && Object.keys(answers).length > 0) {
          await respondPiApproval(approval.deviceId, approval.sessionId, approval.id, decision, note, {}, answers);
      } else {
          await respondPiApproval(approval.deviceId, approval.sessionId, approval.id, decision, note);
      }
      const state = useWebStore.getState();
      state.recordInboxPiApprovalResponse(approval, decision);
      state.removePendingPiApproval(approval.id, approval.deviceId, approval.projectPath, approval.sessionId);
    } catch (error) {
      if (error instanceof RequestError && error.status === 404) {
        useWebStore.getState().removePendingPiApproval(approval.id, approval.deviceId, approval.projectPath, approval.sessionId);
        return;
      }
      if (error instanceof RequestError && error.status === 409) {
        await refreshPiApprovals({ deviceId: approval.deviceId, sessionId: approval.sessionId });
        return;
      }
      setError(errorMessage(error));
    } finally {
      setApprovingPiApprovalAction(null);
    }
  }

  async function clearSessionApprovals(deviceId = selectedDeviceId, sessionId = selectedSessionId): Promise<boolean> {
    if (!deviceId || !isValidPiSessionId(sessionId)) return false;
    setError("");
    try {
      await clearPiApprovals(deviceId, sessionId);
      return true;
    } catch (error) {
      if (error instanceof RequestError && error.status === 404) {
        useWebStore.getState().replacePendingPiApprovals(deviceId, sessionId, []);
        return true;
      }
      if (error instanceof RequestError && error.status === 409) await refreshPiApprovals({ deviceId, sessionId });
      else setError(errorMessage(error));
      return false;
    }
  }

  return { approvingPiApprovalAction, clearSessionApprovals, refreshPiApprovals, respondToPiApproval };
}
