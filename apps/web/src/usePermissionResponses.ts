import { MutableRefObject, useState } from "react";
import { OpencodeError, logFrontend, opencode } from "./api";
import { errorMessage } from "./appHelpers";
import { ApprovingPermissionAction, PermissionResponse } from "./NavbarInbox";
import { PendingPermission } from "./store";

type UsePermissionResponsesOptions = {
  activeDirectory: string;
  notifiedPermissionIdsRef: MutableRefObject<Set<string>>;
  projectPathInput: string;
  recordInboxPermissionResponse: (permission: PendingPermission, response: PermissionResponse) => void;
  removePendingPermission: (permissionID: string, deviceId: string) => void;
  selectedDeviceId: string;
  setError: (error: string) => void;
};

export function usePermissionResponses({
  activeDirectory,
  notifiedPermissionIdsRef,
  projectPathInput,
  recordInboxPermissionResponse,
  removePendingPermission,
  selectedDeviceId,
  setError,
}: UsePermissionResponsesOptions) {
  const [approvingPermissionAction, setApprovingPermissionAction] = useState<ApprovingPermissionAction>(null);

  async function respondToPermission(permission: PendingPermission, response: PermissionResponse) {
    if (!selectedDeviceId) return;
    setApprovingPermissionAction({ id: permission.id, response });
    setError("");
    try {
      await opencode<boolean>(permission.deviceId || selectedDeviceId, {
        method: "POST",
        path: `/session/${permission.sessionID}/permissions/${permission.id}`,
        projectPath: permission.projectPath || activeDirectory || projectPathInput.trim(),
        body: { response },
      });
      recordInboxPermissionResponse(permission, response);
      removePendingPermission(permission.id, permission.deviceId);
      notifiedPermissionIdsRef.current.delete(`${encodeURIComponent(permission.deviceId || "_")}:${encodeURIComponent(permission.id || "_")}`);
      void logFrontend("info", "permission response sent", { permissionID: permission.id, sessionID: permission.sessionID, response });
    } catch (err) {
      if (err instanceof OpencodeError && err.status === 404) {
        removePendingPermission(permission.id, permission.deviceId);
        notifiedPermissionIdsRef.current.delete(`${encodeURIComponent(permission.deviceId || "_")}:${encodeURIComponent(permission.id || "_")}`);
        void logFrontend("warn", "stale permission request removed", { permissionID: permission.id, sessionID: permission.sessionID, response, error: errorMessage(err) });
        return;
      }
      setError(errorMessage(err));
      void logFrontend("warn", "permission response failed", { permissionID: permission.id, error: errorMessage(err) });
    } finally {
      setApprovingPermissionAction(null);
    }
  }

  return { approvingPermissionAction, respondToPermission };
}
