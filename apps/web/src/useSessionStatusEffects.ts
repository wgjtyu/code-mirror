import { useEffect } from "react";

type UseSessionStatusEffectsOptions = {
  activeDirectory: string;
  auth: string;
  pendingTaskSessionIds: string[];
  refreshPendingSessionStatuses: (reason: string) => Promise<void>;
  refreshSelectedSessionStatus: (reason: string) => Promise<void>;
  selectedDeviceId: string;
  selectedSessionId: string;
};

export function useSessionStatusEffects({
  activeDirectory,
  auth,
  pendingTaskSessionIds,
  refreshPendingSessionStatuses,
  refreshSelectedSessionStatus,
  selectedDeviceId,
  selectedSessionId,
}: UseSessionStatusEffectsOptions) {
  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId || !selectedSessionId) return;
    void refreshSelectedSessionStatus("selected-session");
  }, [auth, selectedDeviceId, selectedSessionId]);

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId || pendingTaskSessionIds.length === 0) return;
    let cancelled = false;
    const checkStatus = async () => {
      if (!cancelled) await refreshPendingSessionStatuses("interval");
    };
    const interval = window.setInterval(checkStatus, 10000);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
    };
  }, [auth, selectedDeviceId, selectedSessionId, activeDirectory, pendingTaskSessionIds]);
}
