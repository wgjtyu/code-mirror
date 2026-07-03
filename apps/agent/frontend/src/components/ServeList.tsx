import type { OpencodeServe } from "../types";
import { formatTime, projectName, runtimeLabel, serveDiagnostics, serveTone } from "../utils/status";

export type ServeListProps = {
  serves: OpencodeServe[];
};

export function ServeList(props: ServeListProps) {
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
                <strong>{projectName(serve.serveRoot || serve.projectPath)}</strong>
                <small>{serve.serveRoot || serve.projectPath || "Serve root"}</small>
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
            <span>{serve.host || "127.0.0.1"}</span>
          </div>
          <div className="serve-timeline">
            {serve.lastRequestAt ? <span>Request {formatTime(serve.lastRequestAt)}</span> : null}
            {serve.lastEventAt ? <span>Event {formatTime(serve.lastEventAt)}</span> : null}
            {!serve.lastRequestAt && !serve.lastEventAt ? <span>Waiting for runtime activity</span> : null}
          </div>
          <ServeDiagnostics serve={serve} />
          {serve.statusError ? <p className="serve-error">{serve.statusError}</p> : null}
        </div>
      ))}
    </div>
  );
}

type ServeDiagnosticsProps = {
  serve: OpencodeServe;
};

function ServeDiagnostics({ serve }: ServeDiagnosticsProps) {
  const diagnostics = serveDiagnostics(serve);
  if (diagnostics.length === 0) return null;

  return (
    <div className="serve-diagnostics">
      {diagnostics.map((diagnostic) => <span className={diagnostic.tone} key={diagnostic.text}>{diagnostic.text}</span>)}
    </div>
  );
}
