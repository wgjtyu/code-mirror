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
  const [message, setMessage] = React.useState("");

  React.useEffect(() => {
    void reload();
  }, []);

  async function reload() {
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
    setMessage("");
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    setSaving(true);
    setMessage("");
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
      setMessage("Saved. Tunnel restarted with the latest configuration.");
      setStatus(await Status());
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  }

  const configured = Boolean(status.configured);

  return (
    <main className="shell">
      <section className="hero">
        <p className="eyebrow">Code Mirror</p>
        <h1>Agent Settings</h1>
        <p>Configure the Cloud tunnel locally. Values are stored on this device, not in environment variables.</p>
      </section>

      <form className="panel" onSubmit={save}>
        <div className="status-row">
          <span className={configured ? "pill ok" : "pill warn"}>{configured ? "Configured" : "Incomplete"}</span>
          <span>Agent {version.agent ?? "dev"}</span>
        </div>

        <label>
          Cloud URL
          <input value={config.cloudUrl} onChange={(event) => setConfig({ ...config, cloudUrl: event.target.value })} placeholder="https://cm.example.com" />
        </label>

        <div className="grid">
          <label>
            Device ID
            <input value={config.deviceId} onChange={(event) => setConfig({ ...config, deviceId: event.target.value })} placeholder="dev_xxx" />
          </label>
          <label>
            Device Token
            <input type="password" value={config.deviceToken} onChange={(event) => setConfig({ ...config, deviceToken: event.target.value })} placeholder="token" />
          </label>
        </div>

        <label>
          Workspace Roots
          <textarea value={workspaceRoots} onChange={(event) => setWorkspaceRoots(event.target.value)} placeholder="One allowed project root per line" rows={5} />
        </label>

        <div className="grid three">
          <label>
            Opencode Path
            <input value={config.opencodePath} onChange={(event) => setConfig({ ...config, opencodePath: event.target.value })} />
          </label>
          <label>
            Opencode Host
            <input value={config.opencodeHost} onChange={(event) => setConfig({ ...config, opencodeHost: event.target.value })} />
          </label>
          <label>
            Port Base
            <input type="number" value={config.portBase} onChange={(event) => setConfig({ ...config, portBase: Number(event.target.value) })} />
          </label>
        </div>

        <label>
          Update Metadata URL
          <input value={config.updateUrl} onChange={(event) => setConfig({ ...config, updateUrl: event.target.value })} placeholder="https://.../agent_version" />
        </label>

        <label className="check">
          <input type="checkbox" checked={config.autoUpdate} onChange={(event) => setConfig({ ...config, autoUpdate: event.target.checked })} />
          Enable automatic updates
        </label>

        <div className="config-path">Config file: {configPath}</div>
        <div className="config-path">Log file: {logPath}</div>

        <div className="actions">
          <button type="submit" disabled={saving}>{saving ? "Saving..." : "Save & Restart Tunnel"}</button>
          <button type="button" className="secondary" onClick={() => void reload()}>Reload</button>
        </div>
        {message ? <p className="message">{message}</p> : null}
      </form>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
