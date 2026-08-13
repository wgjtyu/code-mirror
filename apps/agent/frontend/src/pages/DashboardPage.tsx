import { Link } from "react-router";
import { AttentionPanel } from "../components/AttentionPanel";
import { ConnectionCard } from "../components/ConnectionCard";
import { RuntimeTile } from "../components/RuntimeTile";
import { ServeList } from "../components/ServeList";
import type { AgentConfig, ConnectionStatus, MessageState, OpencodeServe } from "../types";
import { dashboardTitle, serveAttentionItems } from "../utils/status";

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
  opencodeServes: OpencodeServe[];
  reloading: boolean;
  reload: () => Promise<void>;
  rootCount: number;
  version: Record<string, string>;
};

export function DashboardPage(props: DashboardPageProps) {
  const { cloudHost, config, configPath, configured, connectionReady, connectionStatus, runtimeAvailable, logPath, message, opencodeServes, reloading, reload, rootCount, version } = props;
  const attentionItems = serveAttentionItems(opencodeServes);
  const busyServes = opencodeServes.filter((serve) => serve.running && serve.runtimeStatus === "busy");
  const idleServes = opencodeServes.filter((serve) => serve.running && serve.runtimeStatus === "idle");
  const errorServes = opencodeServes.filter((serve) => !serve.running || serve.runtimeStatus === "error");
  const restoredServes = opencodeServes.filter((serve) => serve.restored);
  const runningServes = opencodeServes.filter((serve) => serve.running);

  return (
    <main className="shell dashboard-shell">
      <aside className="side-panel">
        <ConnectionCard configured={configured} connectionReady={connectionReady} connectionStatus={connectionStatus} runtimeAvailable={runtimeAvailable} cloudHost={cloudHost} version={version} />
        <div className="metric-grid compact-metrics">
          <div className="metric-card">
            <span>Workspace roots</span>
            <strong>{rootCount}</strong>
          </div>
          <div className="metric-card">
            <span>Runtime port</span>
            <strong>{config.portBase || 4096}</strong>
          </div>
          <div className="metric-card wide">
            <span>Opencode bind</span>
            <strong>{config.opencodeHost || "127.0.0.1"}</strong>
          </div>
        </div>
        <div className="runtime-note">
          <span>Local only</span>
          <p>opencode serve stays bound to loopback. Cloud traffic reaches it through this Agent.</p>
        </div>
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
            <h2>{dashboardTitle(connectionStatus, runningServes.length, busyServes.length, attentionItems.length)}</h2>
            <p className="panel-subtitle">Local opencode serve health, tunnel state, and event freshness in one place.</p>
          </div>
          <div className="nav-actions">
            <button type="button" className="secondary" onClick={() => void reload()} disabled={reloading}>{reloading ? "Reloading..." : "Reload"}</button>
            <Link className="button-link" to="/settings">Settings</Link>
          </div>
        </div>

        <div className="runtime-strip">
          <RuntimeTile tone="busy" label="Busy" value={busyServes.length} />
          <RuntimeTile tone="running" label="Idle" value={idleServes.length} />
          <RuntimeTile tone="error" label="Attention" value={errorServes.length} />
          <RuntimeTile tone="unknown" label="Restored" value={restoredServes.length} />
        </div>

        <AttentionPanel items={attentionItems} />
        <ServeList serves={opencodeServes} />

        {message ? <p className={`message ${message.tone}`}>{message.text}</p> : null}
      </section>
    </main>
  );
}
