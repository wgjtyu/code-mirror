import { InboxHistoryItem, PendingPiApproval } from "./store";
import { canOperate, effectiveAccessRole, AccessRole } from "./accessRoles";
import { Device, PiApprovalHistoryItem, ProjectResource, SessionResource } from "./api";
import { interactionCompositeKey, interactionCompositeKeyForItem } from "./interactionIdentity";

export type InboxInteractionKind = "pi-approval";

export type InboxInteraction = { kind: "pi-approval"; item: PendingPiApproval };

export function inboxInteractionKey(kind: InboxInteractionKind, deviceId: string, interactionId: string, projectPath = "", sessionId = ""): string {
  return interactionCompositeKey({ backend: "pi", deviceId, projectPath, sessionId, kind, id: interactionId });
}

export function interactionIdentity(kind: InboxInteractionKind, deviceId: string, interactionId: string): string {
  return inboxInteractionKey(kind, deviceId, interactionId);
}

export function inboxInteractionKeyForItem(interaction: InboxInteraction): string {
  return interactionCompositeKeyForItem(interaction.kind, interaction.item);
}

export function sortInboxInteractions(items: InboxInteraction[]): InboxInteraction[] {
  return [...items].sort((left, right) => {
    const leftCreatedAt = Date.parse(left.item.createdAt) || 0;
    const rightCreatedAt = Date.parse(right.item.createdAt) || 0;
    if (leftCreatedAt !== rightCreatedAt) return leftCreatedAt - rightCreatedAt;
    return inboxInteractionKeyForItem(left).localeCompare(inboxInteractionKeyForItem(right));
  });
}

export function interactionSessionId(interaction: InboxInteraction): string {
  return interaction.item.sessionId;
}

export function interactionProjectPath(interaction: InboxInteraction): string {
  return interaction.item.projectPath;
}

export type QueueBuildResult<T> = {
  queue: T[];
  active: T | null;
  skippedDeferred: number;
  skippedAlreadyActive: number;
};

export function queueInteractions<T extends { key: string }>(
  candidates: T[],
  deferredKeys: ReadonlySet<string>,
  activeKey: string | null,
): QueueBuildResult<T> {
  const seen = new Set<string>();
  const eligible: T[] = [];
  let skippedDeferred = 0;
  for (const candidate of candidates) {
    if (!candidate.key || seen.has(candidate.key)) continue;
    seen.add(candidate.key);
    if (deferredKeys.has(candidate.key)) {
      skippedDeferred += 1;
      continue;
    }
    eligible.push(candidate);
  }
  let active: T | null = null;
  const queue: T[] = [];
  let skippedAlreadyActive = 0;
  if (eligible.length === 0) return { queue, active, skippedDeferred, skippedAlreadyActive };
  if (activeKey) {
    const matchIndex = eligible.findIndex((candidate) => candidate.key === activeKey);
    if (matchIndex >= 0) {
      active = eligible[matchIndex];
      skippedAlreadyActive += 1;
      queue.push(...eligible.slice(0, matchIndex), ...eligible.slice(matchIndex + 1));
    } else {
      active = eligible[0];
      queue.push(...eligible.slice(1));
    }
  } else {
    active = eligible[0];
    queue.push(...eligible.slice(1));
  }
  return { queue, active, skippedDeferred, skippedAlreadyActive };
}

export type InteractionCapability = {
  canOperate: boolean;
  role: AccessRole;
  isCurrentDevice: boolean;
};

export type InteractionCapabilityInput = {
  selectedDeviceId: string;
  itemDeviceId: string;
  sessionID?: string;
  projectPath?: string;
  devices?: readonly Device[];
  projectResources?: readonly ProjectResource[];
  sessionResources?: readonly SessionResource[];
  role?: AccessRole;
  requiresProjectPath?: boolean;
};

export function resolveInboxOperability({ selectedDeviceId, itemDeviceId, sessionID = "", projectPath = "", devices = [], projectResources = [], sessionResources = [], role, requiresProjectPath = false }: InteractionCapabilityInput): InteractionCapability {
  const sessionRole = sessionResources.find((resource) => resource.deviceId === itemDeviceId && resource.id === sessionID)?.accessRole;
  const projectRole = projectResources.find((resource) => resource.deviceId === itemDeviceId && resource.directory === projectPath)?.accessRole;
  const deviceRole = devices.find((device) => device.id === itemDeviceId)?.accessRole;
  const deviceKnown = devices.some((device) => device.id === itemDeviceId);
  const effectiveRole = effectiveAccessRole(sessionRole, projectRole, deviceRole || role);
  return {
    canOperate: deviceKnown && canOperate(effectiveRole) && (!requiresProjectPath || Boolean(projectPath)),
    role: effectiveRole,
    isCurrentDevice: Boolean(selectedDeviceId) && Boolean(itemDeviceId) && selectedDeviceId === itemDeviceId,
  };
}

export function annotateInboxInteractions(piApprovals: PendingPiApproval[] = []): InboxInteraction[] {
  return sortInboxInteractions(piApprovals.map((approval) => ({ kind: "pi-approval", item: approval })));
}

export function historyInteraction(entry: InboxHistoryItem): InboxInteraction {
  return {
    kind: "pi-approval",
    item: {
      id: entry.id,
      sessionId: entry.item.sessionId,
      tool: entry.item.tool,
      createdAt: new Date(entry.respondedAt).toISOString(),
      deviceId: entry.item.deviceId,
      projectPath: "",
    },
  };
}

export type InboxHistorySettlement = {
  label: string;
  detail?: string;
  rejected: boolean;
  respondedAt: number;
};

export function historySettlement(entry: InboxHistoryItem): InboxHistorySettlement {
  if (entry.response === "once") return { label: "Allowed once", rejected: false, respondedAt: entry.respondedAt };
  if (entry.response === "session") return { label: "Allowed for session", rejected: false, respondedAt: entry.respondedAt };
  return { label: "Rejected", rejected: true, respondedAt: entry.respondedAt };
}

const PI_APPROVAL_MATCH_WINDOW_MS = 10 * 60 * 1000;

export function matchPiApprovalHistory(
  items: readonly PiApprovalHistoryItem[],
  entry: Extract<InboxHistoryItem, { kind: "pi-approval" }>,
): PiApprovalHistoryItem | null {
  let best: PiApprovalHistoryItem | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const item of items) {
    if (item.tool !== entry.item.tool || item.decision !== entry.response) continue;
    const decidedAt = item.decidedAt ? Date.parse(item.decidedAt) : Number.NaN;
    if (!Number.isFinite(decidedAt)) continue;
    const distance = Math.abs(decidedAt - entry.respondedAt);
    if (distance > PI_APPROVAL_MATCH_WINDOW_MS) continue;
    if (distance < bestDistance) {
      best = item;
      bestDistance = distance;
    }
  }
  return best;
}
