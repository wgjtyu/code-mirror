import { Link } from "react-router";
import { AttentionPanel } from "../components/AttentionPanel";
import { ConnectionCard } from "../components/ConnectionCard";
import { RuntimeTile } from "../components/RuntimeTile";
import { ServeList } from "../components/ServeList";
import type { AgentConfig, ConnectionStatus, MessageState, OpencodeServe, PiRuntimeStatus } from "../types";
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
      {state === "ready" ? <small>Health and capabilities only · chat unavailable in this phase</small> : null}
      {state === "unhealthy" ? <small>{piRuntime?.errorCategory ?? "Runtime unhealthy"}</small> : null}
    </div>
  );
}

export function DashboardPage(props: DashboardPageProps) {
   const { cloudHost, config, configPath, configured, connectionReady, connectionStatus, runtimeAvailable, logPath, message, opencodeServes, piRuntime, reloading, reload, rootCount, version } = props;
   const isPi = config.backendKind === "pi";
   const isHybrid = config.backendKind === "hybrid";
   const showOpencode = isHybrid || !isPi;
   const showPi = isHybrid || isPi;
   const attentionItems = showOpencode ? serveAttentionItems(opencodeServes) : [];
   const busyServes = opencodeServes.filter((serve) => serve.running && serve.runtimeStatus === "busy");
   const idleServes = opencodeServes.filter((serve) => serve.running && serve.runtimeStatus === "idle");
   const errorServes = opencodeServes.filter((serve) => !serve.running || serve.runtimeStatus === "error");
   const restoredServes = opencodeServes.filter((serve) => serve.restored);
   const runningServes = opencodeServes.filter((serve) => serve.running);

   return (
     <main className="shell dashboard-shell">
       <aside className="side-panel">
         <ConnectionCard configured={configured} connectionReady={connectionReady} connectionStatus={connectionStatus} runtimeAvailable={runtimeAvailable} cloudHost={cloudHost} version={version} />
         {showOpencode && (
           <>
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
           </>
         )}
         {showPi && <PiRuntimePanel piRuntime={piRuntime} />}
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
             <h2>{isPi ? "Pi runtime health" : dashboardTitle(connectionStatus, runningServes.length, busyServes.length, attentionItems.length)}</h2>
             <p className="panel-subtitle">{isPi ? "Local Pi SDK sidecar state and tunnel connectivity." : "Local opencode serve health, tunnel state, and event freshness in one place."}</p>
           </div>
           <div className="nav-actions">
             <button type="button" className="secondary" onClick={() => void reload()} disabled={reloading}>{reloading ? "Reloading..." : "Reload"}</button>
             <Link className="button-link" to="/settings">Settings</Link>
           </div>
         </div>

         {showOpencode && (
           <>
             <div className="runtime-strip">
               <RuntimeTile tone="busy" label="Busy" value={busyServes.length} />
               <RuntimeTile tone="running" label="Idle" value={idleServes.length} />
               <RuntimeTile tone="error" label="Attention" value={errorServes.length} />
               <RuntimeTile tone="unknown" label="Restored" value={restoredServes.length} />
             </div>
             <AttentionPanel items={attentionItems} />
             <ServeList serves={opencodeServes} />
           </>
         )}
         {showPi && (
           <div className="runtime-note">
             <span>Health only</span>
             <p>Pi sidecar exposes health and capability status. Chat, events, and direct transport are not yet available in this runtime.</p>
           </div>
         )}

         {message ? <p className={`message ${message.tone}`}>{message.text}</p> : null}
       </section>
     </main>
   );
}
