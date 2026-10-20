import type { AgentConfig } from "./types";

export const emptyConfig: AgentConfig = {
  cloudUrl: "",
  deviceId: "",
  deviceToken: "",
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
