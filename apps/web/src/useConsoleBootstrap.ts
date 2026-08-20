import { useEffect, useRef } from "react";
import type { BackendKind } from "./api";
import { errorMessage } from "./appHelpers";
import { supportsOpenCode } from "./api";
import { useWebStore } from "./store";

type UseConsoleBootstrapOptions = {
  auth: string;
  backendKind: BackendKind | undefined;
  backendResolved: boolean;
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
  backendKind,
  backendResolved,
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
      // OpenCode project bootstrap runs only when the device supports
      // OpenCode. Pi project routes load their catalog through route hydration,
      // avoiding duplicate initial catalog requests.
      if (backendResolved && supportsOpenCode(backendKind)) {
        await refreshProjects(selectedDeviceId);
      }
      if (cancelled) return;
      // Each fetch resets its authoritative-fetched flag and sets it only on
      // success. Skip the ready transition until both have actually returned
      // authoritative data so a transient 503 cannot be misread as "no
      // projects authorized" by first-snapshot purge.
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
  }, [auth, selectedDeviceId, backendKind, backendResolved, setAccessResourcesReady]);

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId || sessionsLength === 0) return;
    void refreshSessionResources();
  }, [auth, selectedDeviceId, sessionsLength]);

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId || !backendResolved) return;
    if (!supportsOpenCode(backendKind)) return;
    void refreshPendingPermissionsRef.current();
    void refreshPendingQuestionsRef.current("bootstrap");
  }, [auth, selectedDeviceId, backendKind, backendResolved]);

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId || !backendResolved) return;
    if (!supportsOpenCode(backendKind)) return;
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
  }, [auth, selectedDeviceId, backendKind, backendResolved]);

  useEffect(() => {
    if (!backendResolved || supportsOpenCode(backendKind)) return;
    const state = useWebStore.getState();
    for (const permission of state.pendingPermissions) {
      if (permission.deviceId === selectedDeviceId) {
        state.removePendingPermission(permission.id, permission.deviceId);
      }
    }
    for (const question of state.pendingQuestions) {
      if (question.deviceId === selectedDeviceId) {
        state.removePendingQuestion(question.id, question.deviceId);
      }
    }
  }, [backendKind, backendResolved, selectedDeviceId]);
}
