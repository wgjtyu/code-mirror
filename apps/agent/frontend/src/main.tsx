import React from "react";
import { createRoot } from "react-dom/client";
import { HashRouter, Link, Navigate, Route, Routes, useNavigate } from "react-router";
import { ConfigPath, GetConfig, LogPath, SaveConfig, SetWindowFocused, Status, Version } from "../wailsjs/go/main/DesktopApp";
import { EventsOn } from "../wailsjs/runtime/runtime";
import "./style.css";

type AgentConfig = {
  cloudUrl: string;
  deviceId: string;
  deviceToken: string;
  opencodePath: string;
  opencodeHost: string;
  portBase: number;
  workspaceRoots: string[];
  updateUrl: string;
  autoUpdate: boolean;
};

type ConnectionStatus = "not_configured" | "connecting" | "connected" | "disconnected" | "reconnecting";

type OpencodeServe = {
  serveRoot?: string;
  projectPath: string;
  baseURL: string;
  host: string;
  port: number;
  running: boolean;
  pid?: number;
  restored?: boolean;
  runtimeStatus?: "unknown" | "idle" | "busy" | "retry" | "error";
  busySessionCount?: number;
  lastRequestAt?: string;
  lastEventAt?: string;
  statusError?: string;
};

type AgentStatus = {
  cloudUrl?: string;
  deviceId?: string;
  hasDeviceToken?: boolean;
  workspaceRoots?: string[];
  configured?: boolean;
  connectionStatus?: ConnectionStatus;
  opencodeServes?: OpencodeServe[];
};

const emptyConfig: AgentConfig = {
  cloudUrl: "",
  deviceId: "",
  deviceToken: "",
  opencodePath: "opencode",
  opencodeHost: "127.0.0.1",
  portBase: 4096,
  workspaceRoots: [],
  updateUrl: "",
  autoUpdate: false,
};

function App() {
  const [config, setConfig] = React.useState<AgentConfig>(emptyConfig);
  const [workspaceRoots, setWorkspaceRoots] = React.useState("");
  const [configPath, setConfigPath] = React.useState("");
  const [logPath, setLogPath] = React.useState("");
  const [version, setVersion] = React.useState<Record<string, string>>({});
  const [status, setStatus] = React.useState<AgentStatus>({});
  const [saving, setSaving] = React.useState(false);
  const [reloading, setReloading] = React.useState(false);
  const [message, setMessage] = React.useState<{ tone: "success" | "error"; text: string } | null>(null);

  React.useEffect(() => {
    void reload();
  }, []);

  React.useEffect(() => {
    return EventsOn("agent-status", (nextStatus: AgentStatus) => {
      setStatus(nextStatus);
    });
  }, []);

  React.useEffect(() => {
    const handleFocus = () => void SetWindowFocused(true);
    const handleBlur = () => void SetWindowFocused(false);
    window.addEventListener("focus", handleFocus);
    window.addEventListener("blur", handleBlur);
    return () => {
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener("blur", handleBlur);
    };
  }, []);

  async function reload() {
    setReloading(true);
    try {
      const [nextConfig, nextPath, nextLogPath, nextVersion, nextStatus] = await Promise.all([
        GetConfig() as Promise<AgentConfig>,
        ConfigPath(),
        LogPath(),
        Version(),
        Status() as Promise<AgentStatus>,
      ]);
      setConfig({ ...emptyConfig, ...nextConfig });
      setWorkspaceRoots((nextConfig.workspaceRoots ?? []).join("\n"));
      setConfigPath(nextPath);
      setLogPath(nextLogPath);
      setVersion(nextVersion);
      setStatus(nextStatus);
      setMessage(null);
    } catch (error) {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : String(error) });
    } finally {
      setReloading(false);
    }
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    setMessage(null);
    try {
      const nextConfig = {
        ...config,
        portBase: Number(config.portBase) || 4096,
        workspaceRoots: workspaceRoots
          .split("\n")
          .map((root) => root.trim())
          .filter(Boolean),
      };
      await SaveConfig(nextConfig);
      setConfig(nextConfig);
      setMessage({ tone: "success", text: "Saved. Tunnel restarted with the latest configuration." });
      setStatus(await Status() as AgentStatus);
      return true;
    } catch (error) {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : String(error) });
      return false;
    } finally {
      setSaving(false);
    }
  }

  const configured = Boolean(status.configured);
  const rootCount = workspaceRoots.split("\n").map((root) => root.trim()).filter(Boolean).length;
  const cloudHost = safeURLHost(config.cloudUrl) || "not linked";
  const connectionReady = Boolean(config.cloudUrl && config.deviceId && config.deviceToken);
  const connectionStatus = status.connectionStatus || (configured ? "connecting" : "not_configured");
  const opencodeServes = Array.isArray(status.opencodeServes) ? status.opencodeServes : [];

  const commonProps = {
    cloudHost,
    config,
    configPath,
    configured,
    connectionReady,
    connectionStatus,
    logPath,
    message,
    reloading,
    reload,
    rootCount,
    status,
    opencodeServes,
    version,
    workspaceRoots,
  };

  return (
    <Routes>
      <Route path="/" element={<DashboardPage {...commonProps} />} />
      <Route
        path="/settings"
        element={
          <SettingsPage
            {...commonProps}
            saving={saving}
            save={save}
            setConfig={setConfig}
            setWorkspaceRoots={setWorkspaceRoots}
          />
        }
      />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

type CommonPageProps = {
  cloudHost: string;
  config: AgentConfig;
  configPath: string;
  configured: boolean;
  connectionReady: boolean;
  connectionStatus: ConnectionStatus;
  logPath: string;
  message: { tone: "success" | "error"; text: string } | null;
  opencodeServes: OpencodeServe[];
  reloading: boolean;
  reload: () => Promise<void>;
  rootCount: number;
  status: AgentStatus;
  version: Record<string, string>;
  workspaceRoots: string;
};

function DashboardPage(props: CommonPageProps) {
  const { cloudHost, config, configPath, configured, connectionReady, connectionStatus, logPath, message, opencodeServes, reloading, reload, rootCount, version } = props;
  const runningServe = opencodeServes.find((serve) => serve.running);
  const busyServes = opencodeServes.filter((serve) => serve.running && serve.runtimeStatus === "busy");
  const idleServes = opencodeServes.filter((serve) => serve.running && serve.runtimeStatus === "idle");
  const errorServes = opencodeServes.filter((serve) => !serve.running || serve.runtimeStatus === "error");
  const restoredServes = opencodeServes.filter((serve) => serve.restored);

  return (
    <main className="shell dashboard-shell">
      <aside className="side-panel">
        <ConnectionCard configured={configured} connectionReady={connectionReady} connectionStatus={connectionStatus} cloudHost={cloudHost} version={version} />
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
            <h2>{runningServe ? "Shared opencode serve active" : "Shared opencode serve idle"}</h2>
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

        <ServeList serves={opencodeServes} />

        {message ? <p className={`message ${message.tone}`}>{message.text}</p> : null}
      </section>
    </main>
  );
}

function RuntimeTile(props: { tone: string; label: string; value: number }) {
  return (
    <div className={`runtime-tile ${props.tone}`}>
      <span>{props.label}</span>
      <strong>{props.value}</strong>
    </div>
  );
}

type SettingsPageProps = CommonPageProps & {
  saving: boolean;
  save: (event: React.FormEvent) => Promise<boolean>;
  setConfig: React.Dispatch<React.SetStateAction<AgentConfig>>;
  setWorkspaceRoots: React.Dispatch<React.SetStateAction<string>>;
};

function SettingsPage(props: SettingsPageProps) {
  const { config, configured, connectionReady, connectionStatus, cloudHost, message, reloading, reload, save, saving, setConfig, setWorkspaceRoots, version, workspaceRoots } = props;
  const navigate = useNavigate();

  async function cancel() {
    await reload();
    navigate("/");
  }

  async function submit(event: React.FormEvent) {
    if (await save(event)) {
      navigate("/");
    }
  }

  return (
    <main className="shell settings-shell">
      <aside className="side-panel settings-summary">
        <ConnectionCard configured={configured} connectionReady={connectionReady} connectionStatus={connectionStatus} cloudHost={cloudHost} version={version} />
      </aside>

      <form className="panel" onSubmit={submit}>
        <div className="panel-head">
          <div>
            <p className="eyebrow">Settings</p>
            <h2>Connection & runtime</h2>
          </div>
          <div className="nav-actions">
            <button type="button" className="secondary" onClick={cancel} disabled={reloading || saving}>{reloading ? "Reloading..." : "Cancel"}</button>
            <Link className="button-link ghost" to="/">Dashboard</Link>
          </div>
        </div>

        <section className="form-section">
          <div className="section-copy">
            <h3>Cloud Connection</h3>
            <p>Paste the device registration values from the Web console. They stay on this machine.</p>
          </div>
          <div className="field-grid">
            <label className="field wide">
              <span>Cloud URL</span>
              <input value={config.cloudUrl} onChange={(event) => setConfig({ ...config, cloudUrl: event.target.value })} placeholder="https://cm.example.com" />
            </label>
            <label className="field">
              <span>Device ID</span>
              <input value={config.deviceId} onChange={(event) => setConfig({ ...config, deviceId: event.target.value })} placeholder="dev_xxx" />
            </label>
            <label className="field">
              <span>Device Token</span>
              <input type="password" value={config.deviceToken} onChange={(event) => setConfig({ ...config, deviceToken: event.target.value })} placeholder="token" />
            </label>
          </div>
        </section>

        <section className="form-section">
          <div className="section-copy">
            <h3>Workspace Access</h3>
            <p>Restrict remote operations to explicit local project roots. Use one path per line.</p>
          </div>
          <label className="field wide">
            <span>Workspace Roots</span>
            <textarea value={workspaceRoots} onChange={(event) => setWorkspaceRoots(event.target.value)} placeholder="/Users/you/project" rows={5} />
          </label>
        </section>

        <section className="form-section">
          <div className="section-copy">
            <h3>Opencode Runtime</h3>
            <p>The Agent starts one shared local opencode serve behind the tunnel. Keep the host loopback-only.</p>
          </div>
          <div className="field-grid three">
            <label className="field">
              <span>Opencode Path</span>
              <input value={config.opencodePath} onChange={(event) => setConfig({ ...config, opencodePath: event.target.value })} />
            </label>
            <label className="field">
              <span>Opencode Host</span>
              <input value={config.opencodeHost} onChange={(event) => setConfig({ ...config, opencodeHost: event.target.value })} />
            </label>
            <label className="field">
              <span>Port Base</span>
              <input type="number" value={config.portBase} onChange={(event) => setConfig({ ...config, portBase: Number(event.target.value) })} />
            </label>
          </div>
        </section>

        <section className="form-section compact-section">
          <div className="section-copy">
            <h3>Updates</h3>
            <p>Optional release metadata for automatic Agent upgrades.</p>
          </div>
          <div className="field-grid">
            <label className="field wide">
              <span>Update Metadata URL</span>
              <input value={config.updateUrl} onChange={(event) => setConfig({ ...config, updateUrl: event.target.value })} placeholder="https://.../agent_version" />
            </label>
            <label className="toggle-card">
              <input type="checkbox" checked={config.autoUpdate} onChange={(event) => setConfig({ ...config, autoUpdate: event.target.checked })} />
              <span>
                <strong>Automatic updates</strong>
                <small>{config.autoUpdate ? "Enabled" : "Disabled"}</small>
              </span>
            </label>
          </div>
        </section>

        <div className="actions">
          <button type="submit" disabled={saving}>{saving ? "Saving..." : "Save & Restart Tunnel"}</button>
          {message ? <p className={`message ${message.tone}`}>{message.text}</p> : null}
        </div>
      </form>
    </main>
  );
}

function ConnectionCard(props: { configured: boolean; connectionReady: boolean; connectionStatus: ConnectionStatus; cloudHost: string; version: Record<string, string> }) {
  return (
    <div className="status-card connection-card">
      <div className="status-row">
        <span className={`pill ${statusTone(props.connectionStatus)}`}>{statusLabel(props.connectionStatus)}</span>
        <span className={props.configured ? "pill ok" : "pill warn"}>{props.configured ? "Configured" : "Incomplete"}</span>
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

function ServeList(props: { serves: OpencodeServe[] }) {
  if (props.serves.length === 0) {
    return (
      <div className="empty-card">
        <span>No shared opencode serve started yet</span>
        <p>Open a project from the Web console to start the local loopback serve process.</p>
      </div>
    );
  }

  return (
    <div className="serve-list">
      {props.serves.map((serve) => (
        <div className={`serve-card ${serveTone(serve)}`} key={`${serve.serveRoot || serve.projectPath}:${serve.port}`}>
          <div className="serve-card-top">
            <div className="serve-main">
              <span className={`serve-dot ${serveTone(serve)}`} />
              <div>
                <strong>{serve.serveRoot || serve.projectPath}</strong>
                <small>Serve root</small>
                <code>{serve.baseURL}</code>
              </div>
            </div>
            <div className="serve-state-stack">
              <span className={`runtime-badge ${serveTone(serve)}`}>{runtimeLabel(serve.runtimeStatus)}</span>
              <span className="process-badge">{serve.restored ? "Restored" : serve.running ? "Running" : "Stopped"}</span>
            </div>
          </div>
          <div className="serve-meta">
            {serve.busySessionCount ? <span>{serve.busySessionCount} busy session{serve.busySessionCount === 1 ? "" : "s"}</span> : null}
            <span>Port {serve.port}</span>
            {serve.pid ? <span>PID {serve.pid}</span> : null}
          </div>
          <div className="serve-timeline">
            {serve.lastRequestAt ? <span>Request {formatTime(serve.lastRequestAt)}</span> : null}
            {serve.lastEventAt ? <span>Event {formatTime(serve.lastEventAt)}</span> : null}
            {!serve.lastRequestAt && !serve.lastEventAt ? <span>Waiting for runtime activity</span> : null}
          </div>
          {serve.statusError ? <p className="serve-error">{serve.statusError}</p> : null}
        </div>
      ))}
    </div>
  );
}

function runtimeLabel(status: OpencodeServe["runtimeStatus"]) {
  if (status === "busy") return "Busy";
  if (status === "idle") return "Idle";
  if (status === "retry") return "Retry";
  if (status === "error") return "Error";
  return "Unknown";
}

function serveTone(serve: OpencodeServe) {
  if (!serve.running) return "stopped";
  if (serve.runtimeStatus === "busy") return "busy";
  if (serve.runtimeStatus === "error") return "error";
  if (serve.runtimeStatus === "retry") return "retry";
  if (serve.runtimeStatus === "idle") return "running";
  return "unknown";
}

function formatTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function statusLabel(status: ConnectionStatus) {
  if (status === "connected") return "Connected";
  if (status === "connecting") return "Connecting";
  if (status === "reconnecting") return "Reconnecting";
  if (status === "disconnected") return "Disconnected";
  return "Not configured";
}

function statusTone(status: ConnectionStatus) {
  if (status === "connected") return "ok";
  if (status === "connecting" || status === "reconnecting") return "warn";
  return "bad";
}

function safeURLHost(value: string) {
  try {
    return value ? new URL(value).host : "";
  } catch {
    return value;
  }
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <HashRouter>
      <App />
    </HashRouter>
  </React.StrictMode>,
);
