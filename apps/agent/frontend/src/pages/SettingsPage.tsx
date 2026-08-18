import type { Dispatch, FormEvent, SetStateAction } from "react";
import { Link, useNavigate } from "react-router";
import { ConnectionCard } from "../components/ConnectionCard";
import type { AgentConfig, ConnectionStatus, MessageState } from "../types";

export type SettingsPageProps = {
  cloudHost: string;
  config: AgentConfig;
  configured: boolean;
  connectionReady: boolean;
  connectionStatus: ConnectionStatus;
  runtimeAvailable: boolean;
  message: MessageState | null;
  reloading: boolean;
  reload: () => Promise<void>;
  version: Record<string, string>;
  workspaceRoots: string;
  saving: boolean;
  save: (event: FormEvent) => Promise<boolean>;
  setConfig: Dispatch<SetStateAction<AgentConfig>>;
  setWorkspaceRoots: Dispatch<SetStateAction<string>>;
};

export function SettingsPage(props: SettingsPageProps) {
  const { config, configured, connectionReady, connectionStatus, runtimeAvailable, cloudHost, message, reloading, reload, save, saving, setConfig, setWorkspaceRoots, version, workspaceRoots } = props;
  const navigate = useNavigate();

  async function cancel() {
    await reload();
    navigate("/");
  }

  async function submit(event: FormEvent) {
    if (await save(event)) {
      navigate("/");
    }
  }

  return (
    <main className="shell settings-shell">
      <aside className="side-panel settings-summary">
        <ConnectionCard configured={configured} connectionReady={connectionReady} connectionStatus={connectionStatus} runtimeAvailable={runtimeAvailable} cloudHost={cloudHost} version={version} />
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
            <h3>Coding Backend</h3>
            <p>Select the backend this device runs. It must match the backend chosen when the device was registered in the Web console.</p>
          </div>
          <div className="field-grid">
            <label className="field">
              <span>Backend</span>
               <select value={config.backendKind} onChange={(event) => setConfig({ ...config, backendKind: event.target.value as AgentConfig["backendKind"] })}>
                 <option value="opencode">OpenCode</option>
                 <option value="pi">Pi</option>
                 <option value="hybrid">OpenCode + Pi</option>
               </select>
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

         {(config.backendKind === "opencode" || config.backendKind === "hybrid") && (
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
         )}
          {(config.backendKind === "pi" || config.backendKind === "hybrid") && (
            <section className="form-section">
              <div className="section-copy">
                <h3>Pi Runtime</h3>
                <p>In production the Agent bundles Node + the Pi bridge and runs them automatically. The fields below are advanced development overrides.</p>
              </div>
              <div className="field-grid">
                <label className="field">
                  <span>Pi Node Path</span>
                  <input value={config.piNodePath} onChange={(event) => setConfig({ ...config, piNodePath: event.target.value })} placeholder="node" />
                </label>
                <label className="field wide">
                  <span>Pi Bridge Path</span>
                  <input value={config.piBridgePath} onChange={(event) => setConfig({ ...config, piBridgePath: event.target.value })} placeholder="/path/to/apps/pi-bridge/dist/main.js" />
                </label>
              </div>
              <p className="field-hint">Bridge must point at the Code Mirror build output <code>apps/pi-bridge/dist/main.js</code> &mdash; never the npm <code>pi</code> package, <code>pi.cmd</code>, or any CLI wrapper. Leave Bridge empty to use the bundled runtime.</p>
            </section>
          )}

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
