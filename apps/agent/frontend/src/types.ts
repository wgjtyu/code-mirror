export type AgentConfig = {
   cloudUrl: string;
   deviceId: string;
   deviceToken: string;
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
   agyBinaryPath?: string;
   agySandbox?: boolean;
   codexBinaryPath?: string;
   codexSandbox?: string;
 };

export type AgyStatus = {
  state: string;
  version?: string;
  configured?: boolean;
  tier?: string;
  error?: string;
};

export type CodexStatus = {
    state: string;
    version?: string;
    configured?: boolean;
    tier?: string;
    error?: string;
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
   configured?: boolean;
   connectionStatus?: ConnectionStatus;
   runtimeAvailable?: boolean;
   piRuntime?: PiRuntimeStatus;
   agyStatus?: AgyStatus;
   codexStatus?: CodexStatus;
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
