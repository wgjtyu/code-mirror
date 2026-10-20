import { useEffect } from "react";
import { errorMessage } from "./appHelpers";

type UseConsoleBootstrapOptions = {
  auth: string;
  refreshDevices: () => Promise<void>;
  refreshMyShares: () => Promise<void>;
  refreshProjects: (deviceId?: string) => Promise<void>;
  refreshProjectResources: () => Promise<unknown>;
  refreshSessionResources: () => Promise<void>;
  selectedDeviceId: string;
  sessionsLength: number;
  setError: (error: string) => void;
  setAccessResourcesReady?: (ready: boolean) => void;
};

export function useConsoleBootstrap({
  auth,
  refreshDevices,
  refreshMyShares,
  refreshProjects,
  refreshProjectResources,
  refreshSessionResources,
  selectedDeviceId,
  sessionsLength,
  setError,
  setAccessResourcesReady,
}: UseConsoleBootstrapOptions) {
  useEffect(() => {
    if (auth !== "authenticated") return;
    void refreshDevices().catch((err) => setError(errorMessage(err)));
  }, [auth]);

  useEffect(() => {
    setAccessResourcesReady?.(false);
    if (auth !== "authenticated" || !selectedDeviceId) return;
    let cancelled = false;
    void (async () => {
      await refreshProjects(selectedDeviceId);
      if (cancelled) return;
      await refreshProjectResources();
      if (cancelled) return;
      await refreshSessionResources();
      if (cancelled) return;
      await refreshMyShares();
      if (cancelled) return;
      setAccessResourcesReady?.(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [auth, selectedDeviceId, setAccessResourcesReady]);

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId || sessionsLength === 0) return;
    void refreshSessionResources();
  }, [auth, selectedDeviceId, sessionsLength]);
}
