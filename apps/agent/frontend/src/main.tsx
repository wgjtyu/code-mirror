import React from "react";
import { createRoot } from "react-dom/client";
import { ConfigPath, GetConfig, LogPath, SaveConfig, Status, Version } from "../wailsjs/go/main/DesktopApp";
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
  const [status, setStatus] = React.useState<Record<string, unknown>>({});
  const [saving, setSaving] = React.useState(false);
  const [reloading, setReloading] = React.useState(false);
  const [message, setMessage] = React.useState<{ tone: "success" | "error"; text: string } | null>(null);

  React.useEffect(() => {
    void reload();
  }, []);

  async function reload() {
    setReloading(true);
    try {
      const [nextConfig, nextPath, nextLogPath, nextVersion, nextStatus] = await Promise.all([
        GetConfig() as Promise<AgentConfig>,
        ConfigPath(),
        LogPath(),
        Version(),
        Status(),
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
      setStatus(await Status());
    } catch (error) {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : String(error) });
    } finally {
      setSaving(false);
    }
  }

  const configured = Boolean(status.configured);
  const rootCount = workspaceRoots.split("\n").map((root) => root.trim()).filter(Boolean).length;
  const cloudHost = safeURLHost(config.cloudUrl) || "not linked";
  const connectionReady = Boolean(config.cloudUrl && config.deviceId && config.deviceToken);

  return (
    <main className="shell">
      <aside className="side-panel">
        <div className="brand-block">
          <p className="eyebrow">Code Mirror</p>
          <h1>Agent Console</h1>
          <p>Local tunnel settings for reaching opencode safely through your private Cloud control plane.</p>
        </div>

        <div className="status-card primary-status">
          <span className={configured ? "pill ok" : "pill warn"}>{configured ? "Configured" : "Incomplete"}</span>
          <strong>{connectionReady ? cloudHost : "Waiting for device credentials"}</strong>
          <span>Agent {version.agent ?? "dev"}</span>
        </div>

        <div className="metric-grid">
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

        <div className="file-card">
          <span>Config file</span>
          <code>{configPath || "loading..."}</code>
        </div>
        <div className="file-card">
          <span>Log file</span>
          <code>{logPath || "loading..."}</code>
        </div>
      </aside>

      <form className="panel" onSubmit={save}>
        <div className="panel-head">
          <div>
            <p className="eyebrow">Settings</p>
            <h2>Connection & runtime</h2>
          </div>
          <button type="button" className="secondary" onClick={() => void reload()} disabled={reloading}>{reloading ? "Reloading..." : "Reload"}</button>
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
            <p>The Agent starts local opencode servers behind the tunnel. Keep the host loopback-only.</p>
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

function safeURLHost(value: string) {
  try {
    return value ? new URL(value).host : "";
  } catch {
    return value;
  }
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
