import { SessionStatusType } from "./useOpencodeEvents";

export type SessionCardStatus = {
  label: "Needs input" | "Retry" | "Busy";
  color: "orange" | "red" | "blue";
  kind: "attention" | "retry" | "busy";
  detail: string;
};

export function getSessionCardStatus(options: { runtimeStatus?: SessionStatusType; pendingCount: number }): SessionCardStatus | null {
  const { runtimeStatus, pendingCount } = options;
  const kind = pendingCount > 0 ? "attention" : runtimeStatus === "attention" || runtimeStatus === "retry" || runtimeStatus === "busy" ? runtimeStatus : null;
  if (!kind) return null;
  if (kind === "attention") return { label: "Needs input", color: "orange", kind, detail: pendingCount > 0 ? `${pendingCount} input${pendingCount === 1 ? "" : "s"} needed` : "Session needs input" };
  if (kind === "retry") return { label: "Retry", color: "red", kind, detail: "Session is waiting to retry" };
  return { label: "Busy", color: "blue", kind, detail: "Session is busy" };
}
