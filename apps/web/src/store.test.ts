import { afterEach, describe, expect, it, vi } from "vitest";
import { useWebStore } from "./store";

afterEach(() => {
  vi.restoreAllMocks();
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
    selectedModelBySessionId: {},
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
      selectedModelBySessionId: { ses_1: { providerID: "provider", modelID: "model" } },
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
      selectedModelBySessionId: {},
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

  it("keeps up to 1000 messages in memory", () => {
    const messages = Array.from({ length: 1005 }, (_, index) => ({
      info: { id: `msg_${index}` },
      parts: [{ type: "text", text: `Message ${index}` }],
    }));

    useWebStore.getState().setMessages(messages);

    expect(useWebStore.getState().messages).toHaveLength(1000);
    expect(useWebStore.getState().messages[0]?.info.id).toBe("msg_5");
    expect(useWebStore.getState().messages.at(-1)?.info.id).toBe("msg_1004");
  });

  it("persists only the latest 30 messages", () => {
    const messages = Array.from({ length: 35 }, (_, index) => ({
      info: { id: `msg_${index}` },
      parts: [{ type: "text", text: `Message ${index}` }],
    }));

    useWebStore.getState().setMessages(messages);

    const persisted = JSON.parse(localStorage.getItem("code-mirror-web-state-v1") || "{}");
    expect(persisted.state.messages).toHaveLength(30);
    expect(persisted.state.messages[0].info.id).toBe("msg_5");
    expect(persisted.state.messages.at(-1).info.id).toBe("msg_34");
  });

  it("falls back to persisting no messages when localStorage quota is exceeded", () => {
    const realSetItem = Storage.prototype.setItem;
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    setItem.mockImplementationOnce(() => {
      throw new DOMException("quota exceeded", "QuotaExceededError");
    });
    setItem.mockImplementation(function (this: Storage, key: string, value: string) {
      return realSetItem.call(this, key, value);
    });

    const messages = Array.from({ length: 35 }, (_, index) => ({
      info: { id: `msg_${index}` },
      parts: [{ type: "text", text: `Message ${index}` }],
    }));

    expect(() => useWebStore.getState().setMessages(messages)).not.toThrow();

    const persisted = JSON.parse(localStorage.getItem("code-mirror-web-state-v1") || "{}");
    expect(persisted.state.messages).toEqual([]);
  });
});
