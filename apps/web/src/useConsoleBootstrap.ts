import { useEffect, useRef } from "react";
import { errorMessage } from "./appHelpers";

type UseConsoleBootstrapOptions = {
  auth: string;
  refreshDevices: () => Promise<void>;
  refreshMyShares: () => Promise<void>;
  refreshPendingPermissions: () => Promise<boolean>;
  refreshPendingQuestions: (reason?: string) => Promise<boolean>;
  refreshProjectResources: () => Promise<unknown>;
  refreshProjects: (deviceId?: string) => Promise<void>;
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
  refreshPendingPermissions,
  refreshPendingQuestions,
  refreshProjectResources,
  refreshProjects,
  refreshSessionResources,
  selectedDeviceId,
  sessionsLength,
  setError,
  setAccessResourcesReady,
}: UseConsoleBootstrapOptions) {
  const refreshPendingPermissionsRef = useRef(refreshPendingPermissions);
  const refreshPendingQuestionsRef = useRef(refreshPendingQuestions);
  refreshPendingPermissionsRef.current = refreshPendingPermissions;
  refreshPendingQuestionsRef.current = refreshPendingQuestions;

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
      if (!cancelled) await refreshProjectResources();
       if (!cancelled) await refreshSessionResources();
       if (!cancelled) await refreshMyShares();
       if (!cancelled) setAccessResourcesReady?.(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [auth, selectedDeviceId, setAccessResourcesReady]);

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId || sessionsLength === 0) return;
    void refreshSessionResources();
  }, [auth, selectedDeviceId, sessionsLength]);

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId) return;
    void refreshPendingPermissionsRef.current();
    void refreshPendingQuestionsRef.current("bootstrap");
  }, [auth, selectedDeviceId]);

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId) return;
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void refreshPendingQuestionsRef.current("visibility-visible");
        void refreshPendingPermissionsRef.current();
      }
    };
    const handlePageShow = () => {
      void refreshPendingQuestionsRef.current("pageshow");
      void refreshPendingPermissionsRef.current();
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("pageshow", handlePageShow);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("pageshow", handlePageShow);
    };
  }, [auth, selectedDeviceId]);
}
