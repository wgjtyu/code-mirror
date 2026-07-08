import { useEffect } from "react";
import { errorMessage } from "./appHelpers";

type UseConsoleBootstrapOptions = {
  auth: string;
  refreshDevices: () => Promise<void>;
  refreshMyShares: () => Promise<void>;
  refreshPendingPermissions: () => Promise<void>;
  refreshPendingQuestions: () => Promise<void>;
  refreshProjectResources: () => Promise<void>;
  refreshProjects: (deviceId?: string) => Promise<void>;
  refreshSessionResources: () => Promise<void>;
  selectedDeviceId: string;
  sessionsLength: number;
  setError: (error: string) => void;
};

export function useConsoleBootstrap({
  auth,
  refreshDevices,
  refreshMyShares,
  refreshPendingPermissions,
  refreshPendingQuestions,
  refreshProjectResources,
  refreshProjects,
  refreshSessionResources,
  selectedDeviceId,
  sessionsLength,
  setError,
}: UseConsoleBootstrapOptions) {
  useEffect(() => {
    if (auth !== "authenticated") return;
    void refreshDevices().catch((err) => setError(errorMessage(err)));
  }, [auth]);

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId) return;
    let cancelled = false;
    void (async () => {
      await refreshProjects(selectedDeviceId);
      if (!cancelled) await refreshProjectResources();
      if (!cancelled) await refreshSessionResources();
      if (!cancelled) await refreshMyShares();
    })();
    return () => {
      cancelled = true;
    };
  }, [auth, selectedDeviceId]);

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId || sessionsLength === 0) return;
    void refreshSessionResources();
  }, [auth, selectedDeviceId, sessionsLength]);

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId) return;
    void refreshPendingPermissions();
    void refreshPendingQuestions();
  }, [auth, selectedDeviceId]);
}
