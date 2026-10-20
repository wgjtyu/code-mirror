import { Link } from "react-router";
import { ConnectionCard } from "../components/ConnectionCard";
import type { AgentConfig, ConnectionStatus, MessageState, PiRuntimeStatus } from "../types";

export type DashboardPageProps = {
  cloudHost: string;
  config: AgentConfig;
  configPath: string;
  configured: boolean;
  connectionReady: boolean;
  connectionStatus: ConnectionStatus;
  runtimeAvailable: boolean;
  logPath: string;
  message: MessageState | null;
  piRuntime?: PiRuntimeStatus;
  reloading: boolean;
  reload: () => Promise<void>;
  rootCount: number;
  version: Record<string, string>;
};

function PiRuntimePanel({ piRuntime }: { piRuntime?: PiRuntimeStatus }) {
  const configured = piRuntime?.configured ?? false;
  const state = piRuntime?.state ?? "stopped";
  return (
    <div className="metric-card wide">
      <span>Pi Runtime</span>
      <strong>{state}</strong>
      {piRuntime?.sdkVersion ? <small>SDK {piRuntime.sdkVersion} · protocol {piRuntime.protocolVersion}</small> : null}
      {piRuntime?.pid ? <small>PID {piRuntime.pid}</small> : null}
      {!configured ? <small>Bridge path not set — runtime unavailable</small> : null}
      {state === "ready" ? <small>Catalog, text chat, cancellation, and streaming events available</small> : null}
      {state === "unhealthy" ? <small>{piRuntime?.errorCategory ?? "Runtime unhealthy"}</small> : null}
    </div>
  );
}

export function DashboardPage(props: DashboardPageProps) {
  const { cloudHost, configPath, configured, connectionReady, connectionStatus, runtimeAvailable, logPath, message, piRuntime, reloading, reload, rootCount, version } = props;

  return (
    <main className="shell dashboard-shell">
      <aside className="side-panel">
        <ConnectionCard configured={configured} connectionReady={connectionReady} connectionStatus={connectionStatus} runtimeAvailable={runtimeAvailable} cloudHost={cloudHost} version={version} />
        <div className="metric-grid compact-metrics">
          <div className="metric-card">
            <span>Workspace roots</span>
            <strong>{rootCount}</strong>
          </div>
        </div>
        <PiRuntimePanel piRuntime={piRuntime} />
        <div className="file-card">
          <span>Config file</span>
          <code>{configPath || "loading..."}</code>
        </div>
        <div className="file-card">
          <span>Log file</span>
          <code>{logPath || "loading..."}</code>
        </div>
      </aside>

      <section className="panel dashboard-panel">
        <div className="panel-head">
          <div>
            <p className="eyebrow">Dashboard</p>
            <h2>Pi runtime health</h2>
            <p className="panel-subtitle">Local Pi SDK sidecar state and tunnel connectivity.</p>
          </div>
          <div className="nav-actions">
            <button type="button" className="secondary" onClick={() => void reload()} disabled={reloading}>{reloading ? "Reloading..." : "Reload"}</button>
            <Link className="button-link" to="/settings">Settings</Link>
          </div>
        </div>

        <div className="runtime-note">
          <span>Local runtime</span>
          <p>Pi sidecar keeps models and credentials local. Browser access is limited to catalog and text chat operations.</p>
        </div>

        {message ? <p className={`message ${message.tone}`}>{message.text}</p> : null}
      </section>
    </main>
  );
}
