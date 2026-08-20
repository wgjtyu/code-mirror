import { Device, ProjectResource, ResourceAccessRole, Session, SessionResource } from "./api";
import { canShare } from "./accessRoles";
import { projectName } from "./appHelpers";
import type { ShareableProject } from "./ProjectList";
import { ShareTarget } from "./ResourceShareModal";

type UseShareActionsOptions = {
  activeDirectory: string;
  canShareSelectedDevice: boolean;
  openResourceShare: (target: ShareTarget) => Promise<void>;
  selectedDevice?: Device;
  sessionAccessRoles: Record<string, ResourceAccessRole>;
};

export function useShareActions({
  activeDirectory,
  canShareSelectedDevice,
  openResourceShare,
  selectedDevice,
  sessionAccessRoles,
}: UseShareActionsOptions) {
  async function openDeviceShare() {
    if (!selectedDevice || !canShareSelectedDevice) return;
    await openResourceShare({
      resourceType: "device",
      resourceId: selectedDevice.id,
      name: selectedDevice.name,
      description: `Device ID: ${selectedDevice.id}`,
    });
  }

  async function openSessionShare(session: Session) {
    const accessRole = sessionAccessRoles[session.id];
    if (!canShare(accessRole)) return;
    await openResourceShare({
      resourceType: "session",
      resourceId: session.id,
      name: session.title || "Untitled session",
      description: session.directory || activeDirectory || `Session ID: ${session.id}`,
    });
  }

  async function openSessionResourceShare(session: SessionResource) {
    if (!canShare(session.accessRole)) return;
    await openResourceShare({
      resourceType: "session",
      resourceId: session.id,
      name: session.title || "Untitled session",
      description: session.directory || `Session ID: ${session.id}`,
    });
  }

  async function openProjectShare(project: ShareableProject) {
    if (!canShare(project.accessRole)) return;
    await openResourceShare({
      resourceType: "project",
      resourceId: project.id,
      name: project.title || projectName(project.directory || ""),
      description: project.directory || `Project ID: ${project.id}`,
    });
  }

  return { openDeviceShare, openProjectShare, openSessionResourceShare, openSessionShare };
}
