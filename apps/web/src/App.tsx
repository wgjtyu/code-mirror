import { Component, ErrorInfo, FormEvent, ReactNode, useEffect, useState } from "react";
import { Device, MessageBundle, Session, listDevices, logFrontend, login, me, opencode, registerDevice } from "./api";

type AuthState = "checking" | "anonymous" | "authenticated";
const MESSAGE_TAIL_LIMIT = 50;

export function App() {
  const [auth, setAuth] = useState<AuthState>("checking");
  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("");
  const [devices, setDevices] = useState<Device[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState("");
  const [projectPath, setProjectPath] = useState("");
  const [sessions, setSessions] = useState<Session[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState("");
  const [messages, setMessages] = useState<MessageBundle[]>([]);
  const [prompt, setPrompt] = useState("");
  const [deviceName, setDeviceName] = useState("");
  const [newDeviceId, setNewDeviceId] = useState("");
  const [newDeviceToken, setNewDeviceToken] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const selectedDevice = devices.find((device) => device.id === selectedDeviceId);

  useEffect(() => {
    me()
      .then(() => setAuth("authenticated"))
      .catch(() => setAuth("anonymous"));
  }, []);

  useEffect(() => {
    const handleError = (event: ErrorEvent) => {
      void logFrontend("error", event.message || "frontend error", {
        source: event.filename,
        line: event.lineno,
        column: event.colno,
        stack: event.error instanceof Error ? event.error.stack : undefined,
      });
    };
    const handleRejection = (event: PromiseRejectionEvent) => {
      void logFrontend("error", "frontend unhandled rejection", {
        reason: errorMessage(event.reason),
      });
    };
    window.addEventListener("error", handleError);
    window.addEventListener("unhandledrejection", handleRejection);
    return () => {
      window.removeEventListener("error", handleError);
      window.removeEventListener("unhandledrejection", handleRejection);
    };
  }, []);

  useEffect(() => {
    if (auth !== "authenticated") return;
    refreshDevices();
  }, [auth]);

  async function refreshDevices() {
    const data = await listDevices();
    const nextDevices = Array.isArray(data.devices) ? data.devices : [];
    setDevices(nextDevices);
    setSelectedDeviceId((current) => current || nextDevices[0]?.id || "");
  }

  async function submitLogin(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      await login(username, password);
      setAuth("authenticated");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function submitDevice(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const data = await registerDevice(deviceName);
      setNewDeviceId(data.device.id);
      setNewDeviceToken(data.token);
      setDeviceName("");
      await refreshDevices();
      setSelectedDeviceId(data.device.id);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function loadSessions() {
    if (!selectedDeviceId) return;
    setBusy(true);
    setError("");
    try {
      const data = await opencode<Session[]>(selectedDeviceId, {
        method: "GET",
        path: "/session",
        projectPath,
      });
      const nextSessions = normalizeSessions(data);
      setSessions(nextSessions);
      setSelectedSessionId(nextSessions[0]?.id || "");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function loadMessages(sessionId = selectedSessionId) {
    if (!selectedDeviceId || !sessionId) return;
    setBusy(true);
    setError("");
    try {
      const data = await opencode<MessageBundle[]>(selectedDeviceId, {
        method: "GET",
        path: `/session/${sessionId}/message`,
        query: `cmTail=${MESSAGE_TAIL_LIMIT}`,
        projectPath,
      });
      setMessages(normalizeMessageBundles(data));
      setSelectedSessionId(sessionId);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function sendPrompt(event: FormEvent) {
    event.preventDefault();
    if (!selectedDeviceId || !selectedSessionId || !prompt.trim()) return;
    setBusy(true);
    setError("");
    try {
      await opencode(selectedDeviceId, {
        method: "POST",
        path: `/session/${selectedSessionId}/message`,
        projectPath,
        body: { parts: [{ type: "text", text: prompt }] },
      });
      setPrompt("");
      await loadMessages(selectedSessionId);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  if (auth === "checking") {
    return <main className="boot">Checking control link...</main>;
  }

  if (auth === "anonymous") {
    return (
      <main className="login-shell">
        <section className="login-card">
          <p className="eyebrow">Code Mirror</p>
          <h1>Remote opencode control plane</h1>
          <p className="muted">Sign in to reach your private Agent tunnel. Raw opencode ports stay local.</p>
          <form onSubmit={submitLogin} className="stack">
            <input value={username} onChange={(event) => setUsername(event.target.value)} placeholder="Username" />
            <input value={password} onChange={(event) => setPassword(event.target.value)} placeholder="Password" type="password" />
            <button disabled={busy}>{busy ? "Connecting..." : "Enter console"}</button>
          </form>
          {error && <p className="error">{error}</p>}
        </section>
      </main>
    );
  }

  return (
    <main className="console-shell">
      <header className="topbar">
        <div>
          <p className="eyebrow">Code Mirror</p>
          <h1>Remote work console</h1>
        </div>
        <button className="ghost" onClick={refreshDevices} disabled={busy}>Refresh</button>
      </header>

      {error && <aside className="error banner">{error}</aside>}
      {newDeviceToken && (
        <aside className="token banner">
          <div>Device ID: <code>{newDeviceId}</code></div>
          <div>Device token: <code>{newDeviceToken}</code></div>
        </aside>
      )}

      <section className="grid">
        <aside className="panel devices">
          <div className="panel-head">
            <h2>Devices</h2>
            <span>{devices.length}</span>
          </div>
          <div className="device-list">
            {devices.map((device) => (
              <button key={device.id} className={device.id === selectedDeviceId ? "device active" : "device"} onClick={() => setSelectedDeviceId(device.id)}>
                <span>{device.name}</span>
                <code>{device.id}</code>
                <small>{device.online ? "online" : device.revoked ? "revoked" : "offline"}</small>
              </button>
            ))}
          </div>
          <form onSubmit={submitDevice} className="stack compact">
            <input value={deviceName} onChange={(event) => setDeviceName(event.target.value)} placeholder="New device name" />
            <button disabled={busy || !deviceName.trim()}>Register</button>
          </form>
        </aside>

        <section className="panel sessions">
          <div className="panel-head">
            <h2>{selectedDevice?.name || "No device"}</h2>
            <span>{selectedDevice?.online ? "tunnel live" : "waiting"}</span>
          </div>
          {selectedDevice && <p className="device-id">Device ID: <code>{selectedDevice.id}</code></p>}
          <label className="field-label">Project path</label>
          <div className="row">
            <input value={projectPath} onChange={(event) => setProjectPath(event.target.value)} placeholder="/Users/you/project" />
            <button onClick={loadSessions} disabled={busy || !selectedDeviceId}>Load</button>
          </div>
          <div className="session-list">
            {sessions.map((session) => (
              <button key={session.id} className={session.id === selectedSessionId ? "session active" : "session"} onClick={() => loadMessages(session.id)}>
                <strong>{session.title || "Untitled session"}</strong>
                <small>{session.id}</small>
              </button>
            ))}
          </div>
        </section>

        <section className="panel chat">
          <div className="panel-head">
            <h2>Session</h2>
            <span>{messages.length} latest messages</span>
          </div>
          <div className="messages">
            {messages.map((message) => (
              <article key={message.info.id} className="message">
                <strong>{message.info.role || "message"}</strong>
                <p>{safeParts(message).map(partText).filter(Boolean).join("\n") || "No text parts"}</p>
              </article>
            ))}
          </div>
          <form onSubmit={sendPrompt} className="composer">
            <textarea value={prompt} onChange={(event) => setPrompt(event.target.value)} placeholder="Ask opencode to work in the selected project..." />
            <button disabled={busy || !selectedSessionId || !prompt.trim()}>Send</button>
          </form>
        </section>
      </section>
    </main>
  );
}

type ErrorBoundaryState = { error: Error | null };

class AppErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    void logFrontend("error", "frontend render crashed", {
      message: error.message,
      stack: error.stack,
      componentStack: info.componentStack,
    });
  }

  render() {
    if (this.state.error) {
      return (
        <main className="boot error-screen">
          <section>
            <p className="eyebrow">Code Mirror</p>
            <h1>Console crashed</h1>
            <p className="muted">The error was logged. Reload the page after fixing the data or connection issue.</p>
            <pre>{this.state.error.message}</pre>
            <button onClick={() => window.location.reload()}>Reload</button>
          </section>
        </main>
      );
    }
    return this.props.children;
  }
}

function normalizeSessions(value: unknown): Session[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isObject).map((session, index) => ({
    id: stringValue(session.id, `session_${index}`),
    title: typeof session.title === "string" ? session.title : undefined,
    updatedAt: typeof session.updatedAt === "string" ? session.updatedAt : undefined,
  }));
}

function normalizeMessageBundles(value: unknown): MessageBundle[] {
  if (!Array.isArray(value)) {
    throw new Error(`unexpected message response shape: ${typeof value}`);
  }
  return value.filter(isObject).map((message, index) => {
    const info = isObject(message.info) ? message.info : {};
    return {
      info: {
        id: stringValue(info.id, `message_${index}`),
        role: typeof info.role === "string" ? info.role : undefined,
        time: typeof info.time === "number" ? info.time : undefined,
      },
      parts: Array.isArray(message.parts) ? message.parts.filter(isObject) : [],
    };
  });
}

function safeParts(message: MessageBundle) {
  return Array.isArray(message.parts) ? message.parts : [];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function stringValue(value: unknown, fallback: string) {
  return typeof value === "string" && value ? value : fallback;
}

function partText(part: MessageBundle["parts"][number]) {
  const directText = stringPartValue(part.text) || stringPartValue(part.content);
  if (directText) return directText;

  const nestedText = nestedPartText(part.content) || nestedPartText(part.message) || nestedPartText(part.data);
  if (nestedText) return nestedText;

  return JSON.stringify(part, null, 2);
}

function nestedPartText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map(nestedPartText).filter(Boolean).join("\n");
  }
  if (!isObject(value)) return "";

  const directText = stringPartValue(value.text) || stringPartValue(value.content);
  if (directText) return directText;
  return "";
}

function stringPartValue(value: unknown) {
  return typeof value === "string" ? value : "";
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "unknown error";
}

export function Root() {
  return (
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  );
}
