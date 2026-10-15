import type { AgentConfig } from "./types";

export const emptyConfig: AgentConfig = {
  cloudUrl: "",
  deviceId: "",
  deviceToken: "",
  backendKind: "opencode",
  opencodePath: "opencode",
  opencodeHost: "127.0.0.1",
  portBase: 4096,
  workspaceRoots: [],
  updateUrl: "",
  autoUpdate: false,
  allowSensitiveLogUpload: false,
  piApprovalReviewerEnabled: false,
  piApprovalReviewerProviderId: "",
  piApprovalReviewerModelId: "",
  piApprovalReviewerTimeoutSeconds: 90,
  piApprovalReviewerMaxConcurrent: 10,
  piApprovalReviewerMaxQueued: 32,
};
