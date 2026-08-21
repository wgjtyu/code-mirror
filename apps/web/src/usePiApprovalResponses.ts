import { useCallback, useRef, useState } from "react";
import { clearPiApprovals, isValidPiSessionId, listPiApprovals, RequestError, respondPiApproval, type PiApprovalDecision } from "./api";
import { errorMessage } from "./appHelpers";
import { pendingPiApproval } from "./piApproval";
import { type PendingPiApproval, useWebStore } from "./store";

export type ApprovingPiApprovalAction = { id: string; decision: PiApprovalDecision } | null;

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
      const snapshot = await listPiApprovals(deviceId, sessionId, { signal: options.signal });
      const state = useWebStore.getState();
      const projectPath = state.sessionProjectIndex[sessionId]?.projectPath || "";
      const known = new Set(state.pendingPiApprovals.filter((item) => item.deviceId === deviceId && item.sessionId === sessionId).map((item) => item.id));
      const approvals = snapshot.approvals.map((approval) => pendingPiApproval(approval, deviceId, projectPath));
      for (const approval of approvals) if (!known.has(approval.id)) onDiscoveredRef.current?.(approval);
      state.replacePendingPiApprovals(deviceId, sessionId, approvals);
      return true;
    } catch (error) {
      if (options.signal?.aborted) return false;
      setErrorRef.current(errorMessage(error));
      return false;
    }
  }, [selectedDeviceId, selectedSessionId]);

  async function respondToPiApproval(approval: PendingPiApproval, decision: PiApprovalDecision) {
    setApprovingPiApprovalAction({ id: approval.id, decision });
    setError("");
    try {
      await respondPiApproval(approval.deviceId, approval.sessionId, approval.id, decision);
      useWebStore.getState().removePendingPiApproval(approval.id, approval.deviceId);
    } catch (error) {
      if (error instanceof RequestError && error.status === 404) {
        useWebStore.getState().removePendingPiApproval(approval.id, approval.deviceId);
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
    if (!deviceId || !sessionId.startsWith("pis_")) return false;
    setError("");
    try {
      await clearPiApprovals(deviceId, sessionId);
      useWebStore.getState().replacePendingPiApprovals(deviceId, sessionId, []);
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
