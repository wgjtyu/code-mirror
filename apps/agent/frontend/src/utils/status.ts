import type { ConnectionStatus } from "../types";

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
