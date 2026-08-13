import { FormEvent, useState } from "react";
import { notifications } from "@mantine/notifications";
import type { BackendKind, ProjectResource, SessionResource } from "./api";
import { logFrontend, registerDevice } from "./api";
import { BusyAction } from "./appTypes";
import { errorMessage } from "./appHelpers";
import { clearAllPromptAttachmentDrafts } from "./promptAttachmentDraftDb";
import { useWebStore } from "./store";
import { SessionStatusDetail, SessionStatusType } from "./useOpencodeEvents";

type UseAccountDeviceActionsOptions = {
  clearLocalAuth: () => void;
  refreshDevices: (options?: { silent?: boolean }) => Promise<void>;
  resetAuthForms: () => void;
  resetPasswordForm: () => void;
  resetWorkspaceState: () => void;
  setBusyAction: (action: BusyAction | null) => void;
  setError: (error: string) => void;
  setEventState: (state: "offline" | "connecting" | "live" | "reconnecting") => void;
  setMySharedProjects: (projects: ProjectResource[]) => void;
  setMySharedSessions: (sessions: SessionResource[]) => void;
  setProjectResources: (projects: ProjectResource[]) => void;
  setSelectedDeviceId: (deviceID: string) => void;
  setSessionResources: (sessions: SessionResource[]) => void;
  setSessionStatus: (status: SessionStatusType) => void;
  setSessionStatusDetailValue: (status: SessionStatusDetail) => void;
  signOut: () => Promise<void>;
};

export function useAccountDeviceActions({
  clearLocalAuth,
  refreshDevices,
  resetAuthForms,
  resetPasswordForm,
  resetWorkspaceState,
  setBusyAction,
  setError,
  setEventState,
  setMySharedProjects,
  setMySharedSessions,
  setProjectResources,
  setSelectedDeviceId,
  setSessionResources,
  setSessionStatus,
  setSessionStatusDetailValue,
  signOut,
}: UseAccountDeviceActionsOptions) {
  const [deviceName, setDeviceName] = useState("");
  const [deviceBackendKind, setDeviceBackendKind] = useState<BackendKind>("opencode");
  const [newDeviceId, setNewDeviceId] = useState("");
  const [newDeviceToken, setNewDeviceToken] = useState("");
  const setDevices = useWebStore((state) => state.setDevices);

  function resetRegisteredDevice() {
    setNewDeviceId("");
    setNewDeviceToken("");
  }

  async function submitLogout() {
    setError("");
    let serverLogoutOk = true;
    try {
      await signOut();
    } catch (err) {
      serverLogoutOk = false;
      void logFrontend("warn", "logout request failed", { error: errorMessage(err) });
      clearLocalAuth();
    } finally {
      resetWorkspaceState();
      let attachmentClearOk = true;
      try {
        await clearAllPromptAttachmentDrafts();
      } catch (err) {
        attachmentClearOk = false;
        void logFrontend("error", "logout attachment draft clear failed", {
          message: errorMessage(err),
        });
      }
      resetAuthForms();
      setDevices([]);
      setProjectResources([]);
      setSessionResources([]);
      setMySharedProjects([]);
      setMySharedSessions([]);
      resetRegisteredDevice();
      setSessionStatus("unknown");
      setSessionStatusDetailValue({ type: "unknown" });
      setEventState("offline");
      resetPasswordForm();
      if (!serverLogoutOk) {
        notifications.show({
          title: "Sign-out incomplete",
          message: attachmentClearOk
            ? "Local session state was cleared, but the server sign-out failed. Reload the page to reconnect or re-authenticate."
            : "Local session state was cleared, but the server sign-out failed and the attachment cache could not be cleared either. Reload the page to reconnect or re-authenticate.",
          color: "red",
        });
      } else if (!attachmentClearOk) {
        notifications.show({
          title: "Partial cleanup",
          message: "Sign-out succeeded, but saved attachments could not be cleared. They may reappear on next load.",
          color: "orange",
        });
      } else {
        notifications.show({ title: "Signed out", message: "Local session state was cleared.", color: "blue" });
      }
    }
  }

  async function submitDevice(event: FormEvent) {
    event.preventDefault();
    setBusyAction("registerDevice");
    setError("");
    try {
      const data = await registerDevice(deviceName, deviceBackendKind);
      setNewDeviceId(data.device.id);
      setNewDeviceToken(data.token);
      setDeviceName("");
      setDeviceBackendKind("opencode");
      await refreshDevices({ silent: true });
      setSelectedDeviceId(data.device.id);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  }

  return { deviceName, deviceBackendKind, newDeviceId, newDeviceToken, resetRegisteredDevice, setDeviceName, setDeviceBackendKind, submitDevice, submitLogout };
}
