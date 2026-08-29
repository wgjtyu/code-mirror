import { MutableRefObject, useState } from "react";
import { OpencodeError, logFrontend, opencode } from "./api";
import { errorMessage } from "./appHelpers";
import { ApprovingPermissionAction, PermissionResponse } from "./NavbarInbox";
import { PendingPermission } from "./store";
import { interactionCompositeKeyForItem } from "./interactionIdentity";

type UsePermissionResponsesOptions = {
  notifiedPermissionIdsRef: MutableRefObject<Set<string>>;
  recordInboxPermissionResponse: (permission: PendingPermission, response: PermissionResponse) => void;
  removePendingPermission: (permissionID: string, deviceId: string, projectPath?: string, sessionId?: string) => void;
  setError: (error: string) => void;
};

export function usePermissionResponses({
  notifiedPermissionIdsRef,
  recordInboxPermissionResponse,
  removePendingPermission,
  setError,
}: UsePermissionResponsesOptions) {
  const [approvingPermissionAction, setApprovingPermissionAction] = useState<ApprovingPermissionAction>(null);

  async function respondToPermission(permission: PendingPermission, response: PermissionResponse) {
    if (!permission.deviceId || !permission.sessionID || !permission.projectPath) {
      setError("This interaction is missing its response target.");
      return;
    }
    setApprovingPermissionAction({ id: permission.id, response, interactionKey: interactionCompositeKeyForItem("permission", permission) });
    setError("");
    try {
      await opencode<boolean>(permission.deviceId, {
        method: "POST",
        path: `/session/${permission.sessionID}/permissions/${permission.id}`,
        projectPath: permission.projectPath,
        body: { response },
      });
      recordInboxPermissionResponse(permission, response);
      removePendingPermission(permission.id, permission.deviceId, permission.projectPath, permission.sessionID);
      notifiedPermissionIdsRef.current.delete(interactionCompositeKeyForItem("permission", permission));
      void logFrontend("info", "permission response sent", { permissionID: permission.id, sessionID: permission.sessionID, response });
    } catch (err) {
      if (err instanceof OpencodeError && err.status === 404) {
        removePendingPermission(permission.id, permission.deviceId, permission.projectPath, permission.sessionID);
        notifiedPermissionIdsRef.current.delete(interactionCompositeKeyForItem("permission", permission));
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
