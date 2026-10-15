export type AgentConfig = {
   cloudUrl: string;
   deviceId: string;
   deviceToken: string;
   backendKind: "opencode" | "pi" | "hybrid";
   opencodePath: string;
   opencodeHost: string;
   portBase: number;
   workspaceRoots: string[];
   updateUrl: string;
   autoUpdate: boolean;
   allowSensitiveLogUpload: boolean;
   piApprovalReviewerEnabled: boolean;
   piApprovalReviewerProviderId: string;
   piApprovalReviewerModelId: string;
   piApprovalReviewerTimeoutSeconds: number;
   piApprovalReviewerMaxConcurrent: number;
   piApprovalReviewerMaxQueued: number;
 };

export type PiReviewerModelOption = {
  providerId: string;
  providerName?: string;
  modelId: string;
  name?: string;
};

export type ConnectionStatus = "not_configured" | "connecting" | "connected" | "disconnected" | "reconnecting" | "invalid_config";

export type UpdateProgress = {
  stage: string;
  downloaded: number;
  total: number;
  percent: number;
  speed: number;
  error?: string;
};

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

export type PiRuntimeStatus = {
  state?: "starting" | "ready" | "unhealthy" | "stopped" | "not_configured";
  sdkVersion?: string;
  protocolVersion?: string;
  pid?: number;
  configured?: boolean;
  capabilities?: {
    health: boolean;
    chat: boolean;
    events: boolean;
    direct: boolean;
    modelCatalog: boolean;
    modelSelection: boolean;
    modelInvocation: boolean;
    readOnlyTools: boolean;
    projects: boolean;
    sessionCatalog: boolean;
    sessionCreate: boolean;
    sessionClose: boolean;
    multiProject: boolean;
    sdkPackage: string;
    sdkVersion: string;
    protocolVersion: string;
  };
  error?: string;
  errorCategory?: string;
};

export type AgentStatus = {
   cloudUrl?: string;
   deviceId?: string;
   hasDeviceToken?: boolean;
   workspaceRoots?: string[];
   backendKind?: string;
   configured?: boolean;
   connectionStatus?: ConnectionStatus;
   runtimeAvailable?: boolean;
   opencodeServes?: OpencodeServe[];
   piRuntime?: PiRuntimeStatus;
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
