import type { AgentConfig } from "./types";

export const emptyConfig: AgentConfig = {
  cloudUrl: "",
  deviceId: "",
  deviceToken: "",
  backendKind: "opencode",
  opencodePath: "opencode",
  opencodeHost: "127.0.0.1",
  piNodePath: "node",
  piBridgePath: "",
  portBase: 4096,
  workspaceRoots: [],
  updateUrl: "",
  autoUpdate: false,
};
