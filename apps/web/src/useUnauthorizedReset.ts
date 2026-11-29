import { useEffect } from "react";
import { Device, ProjectResource, SessionResource, unauthorizedEventName } from "./api";
import { BusyAction } from "./appTypes";
import { SessionStatusDetail, SessionStatusType } from "./sessionStatus";

type UseUnauthorizedResetOptions = {
  resetAuthForms: () => void;
  resetPasswordForm: () => void;
  resetRegisteredDevice: () => void;
  resetResourceSharing: () => void;
  resetWorkspaceState: () => void;
  setBusyAction: (action: BusyAction | null) => void;
  setDeviceModalOpen: (open: boolean) => void;
  setDevices: (devices: Device[]) => void;
  setError: (error: string) => void;
  setEventState: (state: "offline" | "connecting" | "live" | "reconnecting" | "syncing") => void;
  setMessagesLoading: (loading: boolean) => void;
  setMySharedProjects: (projects: ProjectResource[]) => void;
  setMySharedSessions: (sessions: SessionResource[]) => void;
  setPasswordModalOpen: (open: boolean) => void;
  setProjectResources: (projects: ProjectResource[]) => void;
  setSessionResources: (sessions: SessionResource[]) => void;
  setSessionStatus: (status: SessionStatusType) => void;
  setSessionStatusDetailValue: (status: SessionStatusDetail) => void;
  setSettingsModalOpen: (open: boolean) => void;
};

export function useUnauthorizedReset({
  resetAuthForms,
  resetPasswordForm,
  resetRegisteredDevice,
  resetResourceSharing,
  resetWorkspaceState,
  setBusyAction,
  setDeviceModalOpen,
  setDevices,
  setError,
  setEventState,
  setMessagesLoading,
  setMySharedProjects,
  setMySharedSessions,
  setPasswordModalOpen,
  setProjectResources,
  setSessionResources,
  setSessionStatus,
  setSessionStatusDetailValue,
  setSettingsModalOpen,
}: UseUnauthorizedResetOptions) {
  useEffect(() => {
    const handleUnauthorized = () => {
      resetWorkspaceState();
      resetAuthForms();
      setDevices([]);
      setProjectResources([]);
      setSessionResources([]);
      setMySharedProjects([]);
      setMySharedSessions([]);
      setPasswordModalOpen(false);
      setSettingsModalOpen(false);
      setDeviceModalOpen(false);
      resetResourceSharing();
      resetRegisteredDevice();
      setError("");
      setBusyAction(null);
      setMessagesLoading(false);
      setSessionStatus("unknown");
      setSessionStatusDetailValue({ type: "unknown" });
      setEventState("offline");
      resetPasswordForm();
    };
    window.addEventListener(unauthorizedEventName, handleUnauthorized);
    return () => window.removeEventListener(unauthorizedEventName, handleUnauthorized);
  }, [resetAuthForms, resetPasswordForm, resetWorkspaceState]);
}
