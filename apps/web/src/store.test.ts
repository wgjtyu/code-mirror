import { afterEach, describe, expect, it } from "vitest";
import { useWebStore } from "./store";

afterEach(() => {
  localStorage.clear();
  useWebStore.setState({
    selectedDeviceId: "",
    projectPath: "",
    activeProjectPath: "",
    sessions: [],
    selectedSessionId: "",
    messages: [],
    modelLimits: {},
    promptAgent: "build",
    pendingTaskSessionIds: [],
    pendingPermissions: [],
    pendingQuestions: [],
  });
});

describe("web store", () => {
  it("clears sensitive workspace state on reset and keeps promptAgent", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      projectPath: "/workspace/project",
      activeProjectPath: "/workspace/project",
      sessions: [{ id: "ses_1", title: "Session" }],
      selectedSessionId: "ses_1",
      messages: [{ info: { id: "msg_1", role: "assistant" }, parts: [{ type: "text", text: "secret" }] }],
      modelLimits: { "provider/model": { context: 1000 } },
      promptAgent: "plan",
      pendingTaskSessionIds: ["ses_1"],
      pendingPermissions: [{ id: "perm_1", deviceId: "dev_1", projectPath: "/workspace/project", sessionID: "ses_1", title: "Approve", createdAt: 1 }],
      pendingQuestions: [{ id: "q_1", deviceId: "dev_1", projectPath: "/workspace/project", sessionID: "ses_1", questions: [], createdAt: 1 }],
    });

    useWebStore.getState().resetWorkspaceState();

    expect(useWebStore.getState()).toMatchObject({
      selectedDeviceId: "",
      projectPath: "",
      activeProjectPath: "",
      sessions: [],
      selectedSessionId: "",
      messages: [],
      modelLimits: {},
      promptAgent: "plan",
      pendingTaskSessionIds: [],
      pendingPermissions: [],
      pendingQuestions: [],
    });
  });
});
