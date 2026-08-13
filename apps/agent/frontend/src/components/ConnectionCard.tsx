import type { ConnectionStatus } from "../types";
import { statusLabel, statusTone } from "../utils/status";

export type ConnectionCardProps = {
  configured: boolean;
  connectionReady: boolean;
  connectionStatus: ConnectionStatus;
  runtimeAvailable: boolean;
  cloudHost: string;
  version: Record<string, string>;
};

export function ConnectionCard(props: ConnectionCardProps) {
  return (
    <div className="status-card connection-card">
      <div className="status-row">
        <span className={`pill ${statusTone(props.connectionStatus)}`}>{statusLabel(props.connectionStatus)}</span>
        <span className={props.configured ? "pill ok" : "pill warn"}>{props.configured ? "Configured" : "Incomplete"}</span>
        {props.runtimeAvailable ? null : <span className="pill warn">Runtime unavailable</span>}
      </div>
      <div>
        <span>Cloud</span>
        <strong>{props.connectionReady ? props.cloudHost : "Waiting for device credentials"}</strong>
      </div>
      <div>
        <span>Agent</span>
        <strong>{props.version.agent ?? "dev"}</strong>
      </div>
    </div>
  );
}
