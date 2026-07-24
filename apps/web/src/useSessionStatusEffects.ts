import { useEffect, useRef } from "react";
import type { MutableRefObject } from "react";

type UseSessionStatusEffectsOptions = {
  auth: string;
  pendingTaskSessionIds: string[];
  pendingTaskSessions: Record<string, { deviceId?: string }>;
  refreshPendingSessionStatuses: (reason: string, sessionIDs?: string[], shouldApply?: (sessionID: string) => boolean) => Promise<void>;
  refreshSelectedSessionStatus: (reason: string) => Promise<void>;
  selectedDeviceId: string;
  selectedSessionId: string;
  markPendingSessionActivityRef: MutableRefObject<(sessionID: string) => void>;
  sessionActivityVersionRef: MutableRefObject<Map<string, number>>;
};

export function useSessionStatusEffects({
  auth,
  pendingTaskSessionIds,
  pendingTaskSessions,
  refreshPendingSessionStatuses,
  refreshSelectedSessionStatus,
  selectedDeviceId,
  selectedSessionId,
  markPendingSessionActivityRef,
  sessionActivityVersionRef,
}: UseSessionStatusEffectsOptions) {
  const activityRef = useRef(new Map<string, number>());
  const inFlightRef = useRef(new Map<string, symbol>());
  const wakeRef = useRef<number | undefined>(undefined);
  const refreshRef = useRef(refreshPendingSessionStatuses);
  const activePending = new Set(pendingTaskSessionIds.filter(id => {
    const deviceId = pendingTaskSessions[id]?.deviceId;
    return !deviceId || deviceId === selectedDeviceId;
  }));
  const pendingRef = useRef(activePending);
  const versionRef = sessionActivityVersionRef;
  const observedPendingRef = useRef(new Set<string>());
  const scheduleRef = useRef<() => void>(() => undefined);
  refreshRef.current = refreshPendingSessionStatuses;
  pendingRef.current = activePending;

  const markActivity = (sessionID: string) => {
    versionRef.current.set(sessionID, (versionRef.current.get(sessionID) || 0) + 1);
    if (!pendingRef.current.has(sessionID)) return;
    activityRef.current.set(sessionID, Date.now());
    scheduleRef.current();
  };
  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId) return;
    const pending = new Set(pendingRef.current);
    for (const id of observedPendingRef.current) {
      if (!pending.has(id)) {
        versionRef.current.set(id, (versionRef.current.get(id) || 0) + 1);
        observedPendingRef.current.delete(id);
      }
    }
    for (const id of pending) {
      if (!observedPendingRef.current.has(id)) {
        observedPendingRef.current.add(id);
        versionRef.current.set(id, (versionRef.current.get(id) || 0) + 1);
      }
    }
    for (const id of activityRef.current.keys()) {
      if (!pending.has(id)) activityRef.current.delete(id);
    }
    for (const id of inFlightRef.current.keys()) {
      if (!pending.has(id)) inFlightRef.current.delete(id);
    }
    const now = Date.now();
    for (const id of pending) if (!activityRef.current.has(id)) activityRef.current.set(id, now);
    let cancelled = false;
    const schedule = () => {
      if (cancelled) return;
      if (wakeRef.current !== undefined) {
        window.clearTimeout(wakeRef.current);
        wakeRef.current = undefined;
      }
      if (document.visibilityState !== "visible") return;
      const current = Date.now();
      const due = [...pending].filter(id => current - (activityRef.current.get(id) || current) >= 60_000 && !inFlightRef.current.has(id));
      if (due.length) {
        const dueVersions = new Map(due.map(id => [id, versionRef.current.get(id) || 0]));
        const requestTokens = new Map(due.map(id => [id, Symbol(id)]));
        requestTokens.forEach((token, id) => inFlightRef.current.set(id, token));
        const shouldApply = (id: string) => pendingRef.current.has(id) && (versionRef.current.get(id) || 0) === dueVersions.get(id);
        void refreshRef.current("quiet-timeout", due, shouldApply).finally(() => {
          due.forEach(id => {
            if (inFlightRef.current.get(id) !== requestTokens.get(id)) return;
            inFlightRef.current.delete(id);
            if (pendingRef.current.has(id) && shouldApply(id)) activityRef.current.set(id, Date.now());
          });
          scheduleRef.current();
        });
        return;
      }
      const active = [...pending].filter(id => !inFlightRef.current.has(id));
      if (active.length === 0) return;
      const next = Math.min(...active.map(id => Math.max(0, 60_000 - (Date.now() - (activityRef.current.get(id) || Date.now())))));
      wakeRef.current = window.setTimeout(schedule, next);
    };
    scheduleRef.current = schedule;
    markPendingSessionActivityRef.current = markActivity;
    const visible = () => {
      if (document.visibilityState === "visible") schedule();
    };
    document.addEventListener("visibilitychange", visible);
    schedule();
    return () => {
      cancelled = true;
      if (wakeRef.current !== undefined) window.clearTimeout(wakeRef.current);
      wakeRef.current = undefined;
      document.removeEventListener("visibilitychange", visible);
      if (markPendingSessionActivityRef.current === markActivity) markPendingSessionActivityRef.current = () => undefined;
      scheduleRef.current = () => undefined;
    };
  }, [auth, selectedDeviceId, pendingTaskSessionIds, pendingTaskSessions]);

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId || !selectedSessionId) return;
    void refreshSelectedSessionStatus("selected-session");
  }, [auth, selectedDeviceId, selectedSessionId]);
}
