import { PendingPiApproval } from "./store";
import { SessionStatusType } from "./sessionStatus";

export type ProjectCardStatus = {
  label: string;
  color: string;
  count: number;
  kind: "attention" | "retry" | "busy";
  sessionIDs: string[];
  detail: string;
};

const STATUS_LABEL: Record<ProjectCardStatus["kind"], string> = {
  attention: "Needs input",
  retry: "Retry",
  busy: "Busy",
};

type EffectiveStatus = ProjectCardStatus["kind"];

export function aggregateProjectCardStatus(options: {
  deviceId: string;
  projectPath: string;
  runtimeStatuses: Record<string, Record<string, SessionStatusType>>;
  pendingPiApprovals: PendingPiApproval[];
  runtimeStatusVisible: boolean;
}): ProjectCardStatus | null {
  const { deviceId, projectPath, runtimeStatuses, pendingPiApprovals, runtimeStatusVisible } = options;
  if (!deviceId || !projectPath) return null;

  const projectKey = `${deviceId}:${projectPath}`;
  const runtime = runtimeStatusVisible ? (runtimeStatuses[projectKey] || {}) : {};

  const effective = new Map<string, EffectiveStatus>();

  for (const [sessionId, status] of Object.entries(runtime)) {
    const mapped = mapRuntimeStatus(status);
    if (mapped) effective.set(sessionId, higherPrecedence(effective.get(sessionId), mapped));
  }

  for (const approval of pendingPiApprovals) {
    if (approval.deviceId !== deviceId || !approval.sessionId) continue;
    if (approval.projectPath !== projectPath) continue;
    effective.set(approval.sessionId, higherPrecedence(effective.get(approval.sessionId), "attention"));
  }

  const attentionIDs: string[] = [];
  const retryIDs: string[] = [];
  const busyIDs: string[] = [];
  for (const [sessionId, status] of effective) {
    if (status === "attention") attentionIDs.push(sessionId);
    else if (status === "retry") retryIDs.push(sessionId);
    else if (status === "busy") busyIDs.push(sessionId);
  }

  const totalCount = attentionIDs.length + retryIDs.length + busyIDs.length;
  if (totalCount === 0) return null;

  if (attentionIDs.length > 0) {
    return {
      label: `${STATUS_LABEL.attention} ${totalCount}`,
      color: "orange",
      count: totalCount,
      kind: "attention",
      sessionIDs: [...attentionIDs, ...retryIDs, ...busyIDs],
      detail: buildDetail(attentionIDs.length, retryIDs.length, busyIDs.length, totalCount),
    };
  }
  if (retryIDs.length > 0) {
    return {
      label: `${STATUS_LABEL.retry} ${totalCount}`,
      color: "red",
      count: totalCount,
      kind: "retry",
      sessionIDs: [...retryIDs, ...busyIDs],
      detail: buildDetail(0, retryIDs.length, busyIDs.length, totalCount),
    };
  }
  return {
    label: `${STATUS_LABEL.busy} ${totalCount}`,
    color: "blue",
    count: totalCount,
    kind: "busy",
    sessionIDs: busyIDs,
    detail: buildDetail(0, 0, busyIDs.length, totalCount),
  };
}

function mapRuntimeStatus(status: SessionStatusType): EffectiveStatus | undefined {
  if (status === "attention") return "attention";
  if (status === "retry") return "retry";
  if (status === "busy") return "busy";
  return undefined;
}

function higherPrecedence(current: EffectiveStatus | undefined, candidate: EffectiveStatus): EffectiveStatus {
  if (!current) return candidate;
  const rank: Record<EffectiveStatus, number> = { attention: 3, retry: 2, busy: 1 };
  return rank[candidate] > rank[current] ? candidate : current;
}

function buildDetail(attentionCount: number, retryCount: number, busyCount: number, totalCount: number): string {
  const parts: string[] = [];
  if (attentionCount > 0) parts.push(`${attentionCount} waiting for input`);
  if (retryCount > 0) parts.push(`${retryCount} retrying`);
  if (busyCount > 0) parts.push(`${busyCount} busy`);
  const breakdown = parts.join(", ");
  return `${totalCount} active session${totalCount === 1 ? "" : "s"}${breakdown ? `: ${breakdown}` : ""}`;
}
