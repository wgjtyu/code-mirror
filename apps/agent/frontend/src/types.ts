export type AgentConfig = {
  cloudUrl: string;
  deviceId: string;
  deviceToken: string;
  backendKind: "opencode" | "pi";
  opencodePath: string;
  opencodeHost: string;
  portBase: number;
  workspaceRoots: string[];
  updateUrl: string;
  autoUpdate: boolean;
};

export type ConnectionStatus = "not_configured" | "connecting" | "connected" | "disconnected" | "reconnecting" | "invalid_config";

export type OpencodeServe = {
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

export type AgentStatus = {
  cloudUrl?: string;
  deviceId?: string;
  hasDeviceToken?: boolean;
  workspaceRoots?: string[];
  configured?: boolean;
  connectionStatus?: ConnectionStatus;
  runtimeAvailable?: boolean;
  opencodeServes?: OpencodeServe[];
};

export type MessageState = {
  tone: "success" | "error";
  text: string;
};

export type ServeAttention = {
  projectPath: string;
  reason: string;
  message: string;
  tone: "warn" | "bad";
};
