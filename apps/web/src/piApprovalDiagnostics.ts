import { logFrontend } from "./api";

export type PiApprovalDiagnosticEvent =
  | "snapshot_loaded"
  | "snapshot_replace_skipped"
  | "snapshot_failed"
  | "approval_known"
  | "approval_discovered"
  | "discovery_callback"
  | "presentation_evaluated"
  | "desktop_modal_evaluated";

let browserInstanceId = "";

function getBrowserInstanceId(): string {
  if (browserInstanceId) return browserInstanceId;
  browserInstanceId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `web_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return browserInstanceId;
}

export function logPiApprovalDiagnostic(
  event: PiApprovalDiagnosticEvent,
  extra: Record<string, unknown> = {},
  level: "info" | "warn" = "info",
): void {
  const browser = typeof window === "undefined" ? undefined : {
    browserInstanceId: getBrowserInstanceId(),
    documentVisibility: document.visibilityState,
    path: window.location.pathname,
    viewport: window.innerWidth <= 768 ? "mobile" : "desktop",
  };
  void logFrontend(level, "frontend pi approval presentation", {
    event,
    ...browser,
    ...extra,
  });
}
