import { FormEvent, useState } from "react";
import { notifications } from "@mantine/notifications";
import { ResourceGrant, createShare, deleteShare, listShares, updateShareRole } from "./api";
import { ShareTarget } from "./ResourceShareModal";

type UseResourceSharingOptions = {
  addNotificationHistory: (notification: { title: string; message: string; color?: string }) => void;
  refreshMyShares: () => Promise<void>;
  refreshProjectResources: () => Promise<unknown>;
  refreshSessionResources: () => Promise<void>;
};

export function useResourceSharing({
  addNotificationHistory,
  refreshMyShares,
  refreshProjectResources,
  refreshSessionResources,
}: UseResourceSharingOptions) {
  const [shareModalOpen, setShareModalOpen] = useState(false);
  const [shareTarget, setShareTarget] = useState<ShareTarget | undefined>();
  const [resourceShares, setResourceShares] = useState<ResourceGrant[]>([]);
  const [shareUser, setShareUser] = useState("");
  const [shareRole, setShareRole] = useState<ResourceGrant["role"]>("viewer");
  const [shareBusy, setShareBusy] = useState(false);
  const [shareError, setShareError] = useState("");

  function resetResourceSharing() {
    setResourceShares([]);
    setShareModalOpen(false);
    setShareTarget(undefined);
    setShareUser("");
    setShareRole("viewer");
    setShareError("");
    setShareBusy(false);
  }

  async function openResourceShare(target: ShareTarget) {
    setShareTarget(target);
    setShareModalOpen(true);
    setShareError("");
    setShareUser("");
    setShareRole("viewer");
    await refreshResourceShares(target);
  }

  async function refreshResourceShares(target = shareTarget) {
    if (!target) return;
    setShareBusy(true);
    setShareError("");
    try {
      const data = await listShares(target.resourceType, target.resourceId);
      setResourceShares(data.shares || []);
    } catch (err) {
      setShareError(errorMessage(err));
      setResourceShares([]);
    } finally {
      setShareBusy(false);
    }
  }

  async function refreshShareResources() {
    await refreshProjectResources();
    await refreshSessionResources();
    await refreshMyShares();
  }

  async function submitResourceShare(event: FormEvent) {
    event.preventDefault();
    if (!shareTarget) return;
    setShareBusy(true);
    setShareError("");
    try {
      await createShare({ resourceType: shareTarget.resourceType, resourceId: shareTarget.resourceId, user: shareUser.trim(), role: shareRole });
      setShareUser("");
      await refreshResourceShares(shareTarget);
      await refreshShareResources();
      addNotificationHistory({ title: "Resource shared", message: `${shareTarget.name} is now shared.`, color: "green" });
      notifications.show({ title: "Resource shared", message: `${shareTarget.name} is now shared.`, color: "green" });
    } catch (err) {
      setShareError(errorMessage(err));
    } finally {
      setShareBusy(false);
    }
  }

  async function removeResourceShare(shareId: string) {
    if (!shareTarget) return;
    if (!window.confirm("Remove this user's access to the resource?")) return;
    setShareBusy(true);
    setShareError("");
    try {
      await deleteShare(shareId);
      await refreshResourceShares(shareTarget);
      await refreshShareResources();
    } catch (err) {
      setShareError(errorMessage(err));
    } finally {
      setShareBusy(false);
    }
  }

  async function updateResourceShareRole(shareId: string, role: ResourceGrant["role"]) {
    if (!shareTarget) return;
    setShareBusy(true);
    setShareError("");
    try {
      await updateShareRole(shareId, role);
      await refreshResourceShares(shareTarget);
      await refreshShareResources();
    } catch (err) {
      setShareError(errorMessage(err));
    } finally {
      setShareBusy(false);
    }
  }

  return {
    openResourceShare,
    removeResourceShare,
    resetResourceSharing,
    resourceShares,
    setShareModalOpen,
    setShareRole,
    setShareUser,
    shareBusy,
    shareError,
    shareModalOpen,
    shareRole,
    shareTarget,
    shareUser,
    submitResourceShare,
    updateResourceShareRole,
  };
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "unknown error";
}
