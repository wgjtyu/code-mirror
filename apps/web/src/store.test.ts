import { afterEach, describe, expect, it } from "vitest";
import { useWebStore } from "./store";

afterEach(() => {
  localStorage.clear();
  useWebStore.setState({
    selectedDeviceId: "",
    projectPath: "",
    activeProjectPath: "",
    sessions: [],
    sessionProjectIndex: {},
    projectsByDeviceId: {},
    selectedSessionId: "",
    messages: [],
    olderMessagesAvailableBySessionId: {},
    modelLimits: {},
    promptAgent: "build",
    sendShortcut: "shift-enter",
    toastNotificationsEnabled: true,
    desktopNotificationsEnabled: true,
    soundAlertsEnabled: true,
    soundAlertVolume: 0.6,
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
      sessionProjectIndex: { ses_1: { projectPath: "/workspace/project", title: "Session" } },
      projectsByDeviceId: { dev_1: [{ id: "proj_1", worktree: "/workspace/project" }] },
      selectedSessionId: "ses_1",
      messages: [{ info: { id: "msg_1", role: "assistant" }, parts: [{ type: "text", text: "secret" }] }],
      olderMessagesAvailableBySessionId: { ses_1: true },
      modelLimits: { "provider/model": { context: 1000 } },
      promptAgent: "plan",
      sendShortcut: "ctrl-enter",
      toastNotificationsEnabled: false,
      desktopNotificationsEnabled: false,
      soundAlertsEnabled: false,
      soundAlertVolume: 0.35,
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
      sessionProjectIndex: {},
      projectsByDeviceId: {},
      selectedSessionId: "",
      messages: [],
      olderMessagesAvailableBySessionId: {},
      modelLimits: {},
      promptAgent: "plan",
      sendShortcut: "ctrl-enter",
      toastNotificationsEnabled: false,
      desktopNotificationsEnabled: false,
      soundAlertsEnabled: false,
      soundAlertVolume: 0.35,
      pendingTaskSessionIds: [],
      pendingPermissions: [],
      pendingQuestions: [],
    });
  });

  it("clamps sound alert volume", () => {
    useWebStore.getState().setSoundAlertVolume(2);
    expect(useWebStore.getState().soundAlertVolume).toBe(1);

    useWebStore.getState().setSoundAlertVolume(-1);
    expect(useWebStore.getState().soundAlertVolume).toBe(0);
  });

  it("normalizes null array writes to empty arrays", () => {
    useWebStore.getState().setSessions(null as never);
    useWebStore.getState().setMessages(null as never);
    useWebStore.getState().setDeviceProjects("dev_1", null as never);

    expect(useWebStore.getState().sessions).toEqual([]);
    expect(useWebStore.getState().messages).toEqual([]);
    expect(useWebStore.getState().projectsByDeviceId.dev_1).toEqual([]);
  });

  it("stores older message availability by session", () => {
    useWebStore.getState().setOlderMessagesAvailable("ses_1", true);
    useWebStore.getState().setOlderMessagesAvailable("ses_2", false);

    expect(useWebStore.getState().olderMessagesAvailableBySessionId).toEqual({ ses_1: true, ses_2: false });
  });
});
