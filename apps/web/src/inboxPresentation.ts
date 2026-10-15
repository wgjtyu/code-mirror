import { InboxHistoryItem, PendingPermission, PendingPiApproval, PendingQuestion } from "./store";
import { canOperate, effectiveAccessRole, AccessRole } from "./accessRoles";
import { Device, PiApprovalHistoryItem, ProjectResource, SessionResource } from "./api";
import { interactionCompositeKey, interactionCompositeKeyForItem } from "./interactionIdentity";

export type InboxInteractionKind = "permission" | "pi-approval" | "question";

export type InboxInteraction =
  | { kind: "permission"; item: PendingPermission }
  | { kind: "pi-approval"; item: PendingPiApproval }
  | { kind: "question"; item: PendingQuestion };

export function inboxInteractionKey(kind: InboxInteractionKind, deviceId: string, interactionId: string, projectPath = "", sessionId = ""): string {
  return interactionCompositeKey({
    backend: kind === "pi-approval" ? "pi" : "opencode",
    deviceId,
    projectPath,
    sessionId,
    kind,
    id: interactionId,
  });
}

export function interactionIdentity(kind: InboxInteractionKind, deviceId: string, interactionId: string): string {
  return inboxInteractionKey(kind, deviceId, interactionId);
}

export function inboxInteractionKeyForItem(interaction: InboxInteraction): string {
  return interactionCompositeKeyForItem(interaction.kind, interaction.item);
}

export function sortInboxInteractions(items: InboxInteraction[]): InboxInteraction[] {
  return [...items].sort((left, right) => {
    const leftCreatedAt = interactionCreatedAt(left);
    const rightCreatedAt = interactionCreatedAt(right);
    if (leftCreatedAt !== rightCreatedAt) return leftCreatedAt - rightCreatedAt;
    const leftKey = inboxInteractionKeyForItem(left);
    const rightKey = inboxInteractionKeyForItem(right);
    if (!leftKey && !rightKey) return 0;
    if (!leftKey) return -1;
    if (!rightKey) return 1;
    return leftKey.localeCompare(rightKey);
  });
}

export function interactionSessionId(interaction: InboxInteraction): string {
  return interaction.kind === "pi-approval" ? interaction.item.sessionId : interaction.item.sessionID;
}

export function interactionProjectPath(interaction: InboxInteraction): string {
  return interaction.item.projectPath;
}

function interactionCreatedAt(interaction: InboxInteraction): number {
  return interaction.kind === "pi-approval" ? Date.parse(interaction.item.createdAt) || 0 : interaction.item.createdAt;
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
  if (eligible.length === 0) {
    return { queue, active, skippedDeferred, skippedAlreadyActive };
  }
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

export function annotateInboxInteractions(
  permissions: PendingPermission[],
  questions: PendingQuestion[],
  piApprovals: PendingPiApproval[] = [],
): InboxInteraction[] {
  const interactions: InboxInteraction[] = [];
  for (const permission of permissions) {
    interactions.push({ kind: "permission", item: permission });
  }
  for (const question of questions) {
    interactions.push({ kind: "question", item: question });
  }
  for (const approval of piApprovals) {
    interactions.push({ kind: "pi-approval", item: approval });
  }
  return sortInboxInteractions(interactions);
}

// 已处理的历史条目复用同一审批弹窗：把历史记录还原为 InboxInteraction。
// 权限和提问的历史保留完整条目；Pi 审批历史只保留摘要，补齐渲染必需字段后
// 仅供只读展示，不会用于响应。
export function historyInteraction(entry: InboxHistoryItem): InboxInteraction {
  if (entry.kind === "permission") return { kind: "permission", item: entry.item };
  if (entry.kind === "question") return { kind: "question", item: entry.item };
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

// 历史弹窗顶部展示的已处理结论；提问额外展示当时选择的答案。
export function historySettlement(entry: InboxHistoryItem): InboxHistorySettlement {
  if (entry.kind === "question") {
    const answers = (entry.answers || []).map((values) => values.join(", ")).filter(Boolean).join(" | ");
    return {
      label: entry.rejected ? "Rejected" : "Answered",
      detail: entry.rejected ? undefined : answers || undefined,
      rejected: Boolean(entry.rejected),
      respondedAt: entry.respondedAt,
    };
  }
  if (entry.response === "once") return { label: "Allowed once", rejected: false, respondedAt: entry.respondedAt };
  if (entry.response === "always") return { label: "Always allowed", rejected: false, respondedAt: entry.respondedAt };
  if (entry.response === "session") return { label: "Allowed for session", rejected: false, respondedAt: entry.respondedAt };
  return { label: "Rejected", rejected: true, respondedAt: entry.respondedAt };
}

// 审批历史匹配的时间窗口：本地记录时间与 Agent 判定时间的时钟偏差应在此范围内。
const PI_APPROVAL_MATCH_WINDOW_MS = 10 * 60 * 1000;

// 将 Inbox 历史记录与 Agent 审批历史匹配：同一工具、同一结论，且判定时间
// 与本地记录时间最接近。超出窗口或时间无效时不匹配，避免串到另一次审批。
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
