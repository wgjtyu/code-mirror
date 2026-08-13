import type { ConnectionStatus, OpencodeServe, ServeAttention } from "../types";

export function dashboardTitle(connectionStatus: ConnectionStatus, runningCount: number, busyCount: number, attentionCount: number): string {
  if (connectionStatus !== "connected") return statusLabel(connectionStatus);
  if (attentionCount > 0) return `${attentionCount} runtime ${attentionCount === 1 ? "signal" : "signals"} need attention`;
  if (busyCount > 0) return `${busyCount} project ${busyCount === 1 ? "is" : "are"} working`;
  if (runningCount > 0) return "Local serves are ready";
  return "Waiting for project activity";
}

export function serveAttentionItems(serves: OpencodeServe[]): ServeAttention[] {
  return serves.flatMap<ServeAttention>((serve) => {
    const projectPath = serve.serveRoot || serve.projectPath || serve.baseURL || "opencode serve";
    if (!serve.running) return [{ projectPath, reason: "stopped", message: "Serve process is stopped. Web requests for this project will fail until it restarts.", tone: "bad" }];
    if (serve.runtimeStatus === "error") return [{ projectPath, reason: "runtime_error", message: serve.statusError || "Runtime status is reporting an error.", tone: "bad" }];
    if (serve.runtimeStatus === "busy" && !serve.lastEventAt) return [{ projectPath, reason: "no_event", message: "Busy runtime has not received an event yet. Event stream may be stale.", tone: "warn" }];
    if (serve.runtimeStatus === "busy" && staleEventLagMs(serve) > 120_000) return [{ projectPath, reason: "event_lag", message: "Busy runtime has recent requests but stale events. Completion may not clear automatically.", tone: "warn" }];
    return [];
  });
}

export function serveDiagnostics(serve: OpencodeServe): Array<{ text: string; tone: "info" | "warn" | "bad" }> {
  const diagnostics: Array<{ text: string; tone: "info" | "warn" | "bad" }> = [];
  if (!serve.running) diagnostics.push({ text: "Process stopped", tone: "bad" });
  if (serve.runtimeStatus === "busy" && serve.busySessionCount) diagnostics.push({ text: `${serve.busySessionCount} active ${serve.busySessionCount === 1 ? "session" : "sessions"}`, tone: "warn" });
  if (serve.runtimeStatus === "busy" && !serve.lastEventAt) diagnostics.push({ text: "No event received yet", tone: "warn" });
  if (serve.runtimeStatus === "busy" && staleEventLagMs(serve) > 120_000) diagnostics.push({ text: "Event stream may be stale", tone: "warn" });
  if (serve.statusError) diagnostics.push({ text: "Runtime error reported", tone: "bad" });
  if (serve.restored) diagnostics.push({ text: "Restored from previous launch", tone: "info" });
  return diagnostics;
}

export function staleEventLagMs(serve: OpencodeServe): number {
  const requestAt = Date.parse(serve.lastRequestAt || "") || 0;
  const eventAt = Date.parse(serve.lastEventAt || "") || 0;
  if (!requestAt || !eventAt) return 0;
  return requestAt - eventAt;
}

export function runtimeLabel(status: OpencodeServe["runtimeStatus"]): string {
  if (status === "busy") return "Busy";
  if (status === "idle") return "Idle";
  if (status === "retry") return "Retry";
  if (status === "error") return "Error";
  return "Unknown";
}

export function serveTone(serve: OpencodeServe): string {
  if (!serve.running) return "stopped";
  if (serve.runtimeStatus === "busy") return "busy";
  if (serve.runtimeStatus === "error") return "error";
  if (serve.runtimeStatus === "retry") return "retry";
  if (serve.runtimeStatus === "idle") return "running";
  return "unknown";
}

export function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
}

export function statusLabel(status: ConnectionStatus): string {
  if (status === "connected") return "Connected";
  if (status === "connecting") return "Connecting";
  if (status === "reconnecting") return "Reconnecting";
  if (status === "disconnected") return "Disconnected";
  if (status === "invalid_config") return "Invalid config";
  return "Not configured";
}

export function statusTone(status: ConnectionStatus): string {
  if (status === "connected") return "ok";
  if (status === "connecting" || status === "reconnecting") return "warn";
  if (status === "invalid_config") return "bad";
  return "bad";
}

export function projectName(path: string): string {
  return path.split("/").filter(Boolean).pop() || path || "opencode";
}
