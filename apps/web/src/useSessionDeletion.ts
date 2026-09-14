import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { closePiSession, deleteSessionResource, isValidPiSessionId } from "./api";
import { errorMessage } from "./appHelpers";
import { ResourceAccessRole } from "./api";
import { SessionStatusType } from "./useOpencodeEvents";

export type SessionDeletionTarget = {
  id: string;
  title?: string;
  deviceId: string;
  accessRole?: ResourceAccessRole;
  runtimeStatus?: SessionStatusType;
};

export type UseSessionDeletionOptions = {
  // Current authenticated user id. Captured at the time the modal is
  // submitted; a completion observed after the user id changes is silently
  // discarded so a stale request cannot mutate state under a different
  // account.
  currentUserId?: string;
  // Current device id. Captured at submit time; a completion observed after
  // the device id changes is silently discarded so a stale request cannot
  // mutate state under a different device.
  currentDeviceId?: string;
  addNotificationHistory: (item: {
    title: string;
    message: string;
    color?: string;
  }) => void;
  onDeleted: (params: {
    deviceId: string;
    sessionIds: string[];
    requestToken: number;
  }) => Promise<void>;
};

export type SessionDeletionState = {
  busy: boolean;
  pendingById: Set<string>;
  error: string;
  target: SessionDeletionTarget | null;
  open: (target: SessionDeletionTarget) => void;
  close: () => void;
  remove: () => Promise<void>;
  isPending: (sessionId: string) => boolean;
};

// Fail-closed: only explicit owner or operator may delete. Undefined role
// (resources not yet ready) must not be allowed.
function canDeleteSession(role: ResourceAccessRole | undefined): boolean {
  return role === "owner" || role === "operator";
}

function isRuntimeBlocked(status: SessionStatusType | undefined): boolean {
  return status === "busy" || status === "retry";
}

export function useSessionDeletion({
  currentUserId,
  currentDeviceId,
  addNotificationHistory,
  onDeleted,
}: UseSessionDeletionOptions): SessionDeletionState {
  const [target, setTarget] = useState<SessionDeletionTarget | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [pendingById, setPendingById] = useState<Set<string>>(new Set());
  const pendingRef = useRef<Set<string>>(new Set());
  // Identity at the time the delete request was issued. Used to suppress
  // stale completion side effects after the active user or device changes.
  const captureRef = useRef<{
    userId?: string;
    deviceId?: string;
    sessionId: string;
    requestToken: number;
  } | null>(null);
  // Latest identity from props, refreshed on every render so completions
  // resolved via the current closure can be compared against fresh values.
  const currentUserIdRef = useRef(currentUserId);
  const currentDeviceIdRef = useRef(currentDeviceId);
  currentUserIdRef.current = currentUserId;
  currentDeviceIdRef.current = currentDeviceId;
  // Monotonic counter for request tokens (avoids Date.now collisions for
  // rapid successive submissions).
  const tokenCounterRef = useRef(0);

  const updatePending = useCallback((next: Set<string>) => {
    pendingRef.current = next;
    setPendingById(next);
  }, []);

  const open = useCallback(
    (next: SessionDeletionTarget) => {
      if (!next?.id || !next.deviceId) return;
      // Simplest safe concurrency: one global active deletion. While busy,
      // refuse new opens. Even if not busy, ensure the active pending set is
      // empty so we never overlap.
      if (busy) return;
      if (pendingRef.current.size > 0) return;
      if (!canDeleteSession(next.accessRole)) return;
      if (isRuntimeBlocked(next.runtimeStatus)) return;
      setError("");
      setTarget(next);
    },
    [busy],
  );

  const close = useCallback(() => {
    if (busy) return;
    setTarget(null);
    setError("");
  }, [busy]);

  const remove = useCallback(async () => {
    const current = target;
    if (!current?.id || !current.deviceId) return;
    if (busy) return;
    if (pendingRef.current.size > 0) return;
    if (!canDeleteSession(current.accessRole)) {
      setError("You need operator access to delete this session.");
      return;
    }
    if (isRuntimeBlocked(current.runtimeStatus)) {
      setError("Stop the session before deleting.");
      return;
    }
    const sessionId = current.id;
    const deviceId = current.deviceId;
    tokenCounterRef.current += 1;
    const requestToken = tokenCounterRef.current;
    // Capture the identity at the time of submission so we can detect a
    // stale completion (e.g. account switch, device switch) and avoid
    // mutating state under a different identity.
    captureRef.current = {
      userId: currentUserIdRef.current,
      deviceId: currentDeviceIdRef.current,
      sessionId,
      requestToken,
    };
    setBusy(true);
    setError("");
    const nextPending = new Set(pendingRef.current);
    nextPending.add(sessionId);
    updatePending(nextPending);
    const isCurrentRequest = () => {
      const capture = captureRef.current;
      return (
        capture?.sessionId === sessionId &&
        capture.requestToken === requestToken &&
        capture.userId === currentUserIdRef.current &&
        capture.deviceId === currentDeviceIdRef.current
      );
    };
    try {
      const result = isValidPiSessionId(sessionId)
        ? await closePiSession(deviceId, sessionId)
        : await deleteSessionResource(sessionId);
      if (!isCurrentRequest()) return;
      const deletedIds =
        "deletedSessionIds" in result &&
        Array.isArray(result.deletedSessionIds) &&
        result.deletedSessionIds.length > 0
          ? result.deletedSessionIds
          : [sessionId];
      const piSession = isValidPiSessionId(sessionId);
      addNotificationHistory({
        title: deletedIds.length > 1 ? "Sessions deleted" : piSession ? "Pi session closed" : "Session deleted",
        message:
          deletedIds.length > 1
            ? `${deletedIds.length} sessions were permanently deleted.`
            : piSession
              ? `${current.title || sessionId} was closed and removed from the active catalog.`
              : `${current.title || sessionId} was permanently deleted.`,
        color: "red",
      });
      // Await the purge/navigation/refresh cycle before clearing the modal so
      // the UI stays in a consistent state.
      await onDeleted({ deviceId, sessionIds: deletedIds, requestToken });
      if (!isCurrentRequest()) return;
      setTarget(null);
    } catch (err) {
      if (!isCurrentRequest()) return;
      setError(errorMessage(err));
    } finally {
      if (captureRef.current?.requestToken === requestToken) {
        captureRef.current = null;
        const cleared = new Set(pendingRef.current);
        cleared.delete(sessionId);
        updatePending(cleared);
        setBusy(false);
      }
    }
  }, [
    addNotificationHistory,
    busy,
    onDeleted,
    target,
    updatePending,
  ]);

  const isPending = useCallback(
    (sessionId: string) => pendingRef.current.has(sessionId),
    [],
  );

  // If the active user or device changes mid-flight, drop any in-flight
  // completion so a stale success toast/modal reset does not bleed into the
  // new account/device. Captured identity is nulled and pending cleared.
  useEffect(() => {
    const capture = captureRef.current;
    if (!capture) return;
    const userChanged = capture.userId !== currentUserId;
    const deviceChanged = capture.deviceId !== currentDeviceId;
    if (userChanged || deviceChanged) {
      captureRef.current = null;
      const cleared = new Set(pendingRef.current);
      cleared.clear();
      updatePending(cleared);
      setTarget(null);
      setError("");
      setBusy(false);
    }
  }, [currentUserId, currentDeviceId, updatePending]);

  return useMemo(
    () => ({
      busy,
      close,
      error,
      isPending,
      open,
      pendingById,
      remove,
      target,
    }),
    [busy, close, error, isPending, open, pendingById, remove, target],
  );
}
