import { SessionStatusType } from "./useOpencodeEvents";

export type SessionCardStatus = {
  label: "Needs input" | "Retry" | "Busy" | "Idle";
  color: "orange" | "red" | "blue" | "green";
  kind: "attention" | "retry" | "busy" | "idle";
  detail: string;
};

function resolveKind(
  runtimeStatus: SessionStatusType | undefined,
  pendingCount: number,
): "attention" | "retry" | "busy" | null {
  if (pendingCount > 0) return "attention";
  if (runtimeStatus === "attention" || runtimeStatus === "retry" || runtimeStatus === "busy") {
    return runtimeStatus;
  }
  return null;
}

export function getSessionCardStatus(options: {
  runtimeStatus?: SessionStatusType;
  pendingCount: number;
  includeIdle?: boolean;
}): SessionCardStatus | null {
  const { runtimeStatus, pendingCount, includeIdle } = options;
  const kind = resolveKind(runtimeStatus, pendingCount);
  if (!kind) {
    if (includeIdle && runtimeStatus === "idle") {
      return { label: "Idle", color: "green", kind: "idle", detail: "Session is idle" };
    }
    return null;
  }
  if (kind === "attention") {
    const detail = pendingCount > 0
      ? `${pendingCount} input${pendingCount === 1 ? "" : "s"} needed`
      : "Session needs input";
    return { label: "Needs input", color: "orange", kind, detail };
  }
  if (kind === "retry") {
    return { label: "Retry", color: "red", kind, detail: "Session is waiting to retry" };
  }
  return { label: "Busy", color: "blue", kind, detail: "Session is busy" };
}
