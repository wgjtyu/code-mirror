import { afterEach, describe, expect, it, vi } from "vitest";
import type { Session } from "./api";
import { removeMessagePart, upsertMessageInfo, upsertMessagePart } from "./messageReducers";
import { useWebStore } from "./store";
import { useOpencodeEvents } from "./useOpencodeEvents";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  useWebStore.setState({
    devices: [],
    selectedDeviceId: "",
    projectPath: "",
    activeProjectPath: "",
    sessions: [],
    sessionsByProjectKey: {},
    selectedSessionIdByProjectKey: {},
    hasOlderSessionsByProjectKey: {},
    sessionProjectIndex: {},
    projectsByDeviceId: {},
    sessionRuntimeStatusByProjectKey: {},
    mainSessionIDsByProjectKey: {},
    selectedSessionId: "",
    messages: [],
    messagesBySessionKey: {},
    messageSyncAnchorBySessionKey: {},
    messageNextCursorBySessionKey: {},
    todosBySessionKey: {},
    olderMessagesAvailableBySessionId: {},
    modelLimits: {},
    selectedModelBySessionId: {},
    promptAgent: "build",
    sendShortcut: "shift-enter",
    toastNotificationsEnabled: true,
    desktopNotificationsEnabled: true,
    soundAlertsEnabled: true,
    soundAlertVolume: 0.6,
    printMarginMm: 18,
    printDebugEnabled: false,
    printFontPreset: "system",
    printCustomFontFamily: "",
    printFontSizePt: 11,
    pendingTaskSessionIds: [],
    pendingTaskSessions: {},
    pendingPermissions: [],
    pendingQuestions: [],
  });
});

describe("useOpencodeEvents", () => {
  it("caches message updates for non-current sessions without changing current messages", () => {
    const scrollMessagesToEnd = vi.fn();
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", scrollMessagesToEnd });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      messages: [{ info: { id: "msg_current", role: "assistant" }, parts: [] }],
    });

    applyOpencodeEvent({
      type: "message.updated",
      sessionID: "ses_other",
      messageInfo: { id: "msg_other", sessionID: "ses_other", role: "assistant", time: 123 },
    });

    expect(useWebStore.getState().messages.map((message) => message.info.id)).toEqual(["msg_current"]);
    expect(useWebStore.getState().messagesBySessionKey["dev_1:ses_other"]).toEqual([
      { info: { id: "msg_other", role: "assistant", time: 123, createdTime: 123 }, parts: [] },
    ]);
    expect(scrollMessagesToEnd).not.toHaveBeenCalled();
  });

  it("uses the current store session when the selected-session ref is stale", () => {
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_old" });
    useWebStore.setState({ selectedDeviceId: "dev_1", selectedSessionId: "ses_new", messages: [] });
    applyOpencodeEvent({ type: "message.updated", sessionID: "ses_new", messageInfo: { id: "msg_new", sessionID: "ses_new" } });
    expect(useWebStore.getState().messages.map((message) => message.info.id)).toEqual(["msg_new"]);
  });

  it("drops events tagged for a different device", () => {
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current" });
    useWebStore.setState({ selectedDeviceId: "dev_1", selectedSessionId: "ses_current", messages: [] });
    applyOpencodeEvent({ deviceId: "dev_2", type: "message.updated", sessionID: "ses_current", messageInfo: { id: "msg_old_device", sessionID: "ses_current" } });
    expect(useWebStore.getState().messages).toEqual([]);
    expect(useWebStore.getState().messagesBySessionKey["dev_2:ses_current"]).toBeUndefined();
  });

  it("caches non-current part updates using outer event ids when the part is incomplete", () => {
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current" });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      messagesBySessionKey: {
        "dev_1:ses_other": [{ info: { id: "msg_other" }, parts: [{ id: "part_1", messageID: "msg_other", sessionID: "ses_other", type: "text", text: "Hel" }] }],
      },
    });

    applyOpencodeEvent({
      type: "message.part.updated",
      sessionID: "ses_other",
      messageID: "msg_other",
      partID: "part_1",
      delta: "lo",
      part: { type: "text" },
    });

    expect(useWebStore.getState().messagesBySessionKey["dev_1:ses_other"]?.[0]?.parts[0]).toMatchObject({
      id: "part_1",
      messageID: "msg_other",
      sessionID: "ses_other",
      text: "Hello",
    });
  });

  it("updates current messages and current message cache for current session events", () => {
    const scrollMessagesToEnd = vi.fn();
    const scrollMessagesToEndIfNearBottom = vi.fn();
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", scrollMessagesToEnd, scrollMessagesToEndIfNearBottom });
    useWebStore.setState({ selectedDeviceId: "dev_1", selectedSessionId: "ses_current", messages: [] });

    applyOpencodeEvent({
      type: "message.part.updated",
      sessionID: "ses_current",
      messageID: "msg_current",
      partID: "part_1",
      part: { type: "text", text: "Hi" },
    });

    expect(useWebStore.getState().messages[0]?.parts[0]).toMatchObject({ id: "part_1", messageID: "msg_current", sessionID: "ses_current", text: "Hi" });
    expect(useWebStore.getState().messagesBySessionKey["dev_1:ses_current"]?.[0]?.parts[0]).toMatchObject({ text: "Hi" });
    expect(scrollMessagesToEnd).not.toHaveBeenCalled();
    expect(scrollMessagesToEndIfNearBottom).toHaveBeenCalledTimes(1);
  });

  it("caches todo updates by session", () => {
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current" });
    useWebStore.setState({ selectedDeviceId: "dev_1", selectedSessionId: "ses_current" });

    applyOpencodeEvent({
      type: "todo.updated",
      sessionID: "ses_other",
      todos: [{ id: "todo_1", content: "Do work", status: "in_progress", priority: "high" }],
    });

    expect(useWebStore.getState().todosBySessionKey["dev_1:ses_other"]).toEqual([
      { id: "todo_1", content: "Do work", status: "in_progress", priority: "high" },
    ]);
  });

  it("caches cross-project session updates by opencode project id without changing current sessions", () => {
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", activeProjectId: "proj_current", setSessions: (value) => useWebStore.getState().setSessions(value) });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      sessions: [{ id: "ses_current", title: "Current", projectID: "proj_current" }],
      projectsByDeviceId: {
        dev_1: [
          { id: "proj_current", worktree: "/workspace/app" },
          { id: "proj_other", worktree: "/workspace/other" },
        ],
      },
      sessionsByProjectKey: {
        "dev_1:/workspace/other": [{ id: "ses_existing", title: "Existing", projectID: "proj_other" }],
      },
    });

    applyOpencodeEvent({
      type: "session.updated",
      projectID: "proj_other",
      projectPath: "/workspace/other",
      sessionID: "ses_other",
      session: { id: "ses_other", title: "Other", directory: "/workspace/other", projectID: "proj_other" },
    });

    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_current"]);
    expect(useWebStore.getState().sessionsByProjectKey["dev_1:/workspace/other"].map((session) => session.id)).toEqual(["ses_other", "ses_existing"]);
  });

  it("applies same-project session updates to current sessions and cache by opencode project id", async () => {
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", activeProjectId: "proj_current", setSessions: (value) => useWebStore.getState().setSessions(value) });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      sessions: [{ id: "ses_current", title: "Current", projectID: "proj_current" }],
      projectsByDeviceId: { dev_1: [{ id: "proj_current", worktree: "/workspace/app" }] },
    });

    applyOpencodeEvent({
      type: "session.updated",
      projectID: "proj_current",
      projectPath: "/workspace/app",
      sessionID: "ses_new",
      session: { id: "ses_new", title: "New", directory: "/workspace/app", projectID: "proj_current" },
    });

    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_new", "ses_current"]);
    await Promise.resolve();
    expect(useWebStore.getState().sessionsByProjectKey["dev_1:/workspace/app"].map((session) => session.id)).toEqual(["ses_new", "ses_current"]);
  });

  it("keeps visible sessions in place when same-project updates arrive", () => {
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_visible", activeProjectId: "proj_current", visibleSessionKeys: ["ses_visible"], setSessions: (value) => useWebStore.getState().setSessions(value) });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_visible",
      sessions: [
        { id: "ses_visible", title: "Visible", projectID: "proj_current" },
        { id: "ses_other", title: "Other", projectID: "proj_current" },
      ],
      projectsByDeviceId: { dev_1: [{ id: "proj_current", worktree: "/workspace/app" }] },
    });

    applyOpencodeEvent({
      type: "session.updated",
      projectID: "proj_current",
      sessionID: "ses_visible",
      session: { id: "ses_visible", title: "Visible updated", projectID: "proj_current" },
    });

    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_visible", "ses_other"]);
    expect(useWebStore.getState().sessions[0]?.title).toBe("Visible updated");
  });

  it("moves invisible updated sessions just after the visible range", () => {
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_visible", activeProjectId: "proj_current", visibleSessionKeys: ["ses_visible"], setSessions: (value) => useWebStore.getState().setSessions(value) });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_visible",
      sessions: [
        { id: "ses_visible", title: "Visible", projectID: "proj_current" },
        { id: "ses_middle", title: "Middle", projectID: "proj_current" },
        { id: "ses_invisible", title: "Invisible", projectID: "proj_current" },
      ],
      projectsByDeviceId: { dev_1: [{ id: "proj_current", worktree: "/workspace/app" }] },
    });

    applyOpencodeEvent({
      type: "session.updated",
      projectID: "proj_current",
      sessionID: "ses_invisible",
      session: { id: "ses_invisible", title: "Invisible updated", projectID: "proj_current" },
    });

    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_visible", "ses_invisible", "ses_middle"]);
  });

  it("only updates project runtime status for known main sessions, not sub-agents or unknown sessions", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      projectsByDeviceId: {
        dev_1: [{ id: "proj_current", worktree: "/workspace/app" }],
      },
      mainSessionIDsByProjectKey: {
        "dev_1:/workspace/app": ["ses_main"],
      },
    });
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", activeProjectPath: "/workspace/app" });

    applyOpencodeEvent({
      type: "session.status",
      projectPath: "/workspace/app",
      sessionID: "ses_sub",
      status: "busy",
    });
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/workspace/app"]).toBeUndefined();

    applyOpencodeEvent({
      type: "session.status",
      projectPath: "/workspace/app",
      sessionID: "ses_unknown",
      status: "busy",
    });
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/workspace/app"]).toBeUndefined();

    applyOpencodeEvent({
      type: "session.status",
      projectPath: "/workspace/app",
      sessionID: "ses_main",
      status: "busy",
    });
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/workspace/app"]).toEqual({ ses_main: "busy" });

    applyOpencodeEvent({
      type: "session.idle",
      projectPath: "/workspace/app",
      sessionID: "ses_sub",
    });
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/workspace/app"]).toEqual({ ses_main: "busy" });

    applyOpencodeEvent({
      type: "session.idle",
      projectPath: "/workspace/app",
      sessionID: "ses_main",
    });
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/workspace/app"]).toBeUndefined();
  });

  it("does not create project runtime status from events when no main session snapshot exists", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      projectsByDeviceId: {
        dev_1: [{ id: "proj_current", worktree: "/workspace/app" }],
      },
      mainSessionIDsByProjectKey: {},
    });
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", activeProjectPath: "/workspace/app" });

    applyOpencodeEvent({
      type: "session.status",
      projectPath: "/workspace/app",
      sessionID: "ses_main",
      status: "busy",
    });
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/workspace/app"]).toBeUndefined();
  });

  it("calls onInboxInteractionDiscovered on permission.asked but not on updates or duplicates", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      pendingPermissions: [],
    });
    const onInboxInteractionDiscovered = vi.fn();
    const { applyOpencodeEvent } = createEvents({
      currentSessionId: "ses_current",
      onInboxInteractionDiscovered,
      upsertPendingPermission: (permission) => useWebStore.getState().upsertPendingPermission(permission),
    });

    applyOpencodeEvent({
      type: "permission.asked",
      permission: { id: "perm_1", deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_current", title: "Approve", createdAt: 1 },
    });
    expect(onInboxInteractionDiscovered).toHaveBeenCalledWith("permission", expect.objectContaining({ id: "perm_1" }));
    expect(onInboxInteractionDiscovered).toHaveBeenCalledTimes(1);

    applyOpencodeEvent({
      type: "permission.updated",
      permission: { id: "perm_1", deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_current", title: "Approve", createdAt: 2 },
    });
    expect(onInboxInteractionDiscovered).toHaveBeenCalledTimes(1);

    applyOpencodeEvent({
      type: "permission.asked",
      permission: { id: "perm_1", deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_current", title: "Approve again", createdAt: 3 },
    });
    expect(onInboxInteractionDiscovered).toHaveBeenCalledTimes(1);
  });

  it("calls onInboxInteractionDiscovered on question.asked but not duplicates", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      pendingQuestions: [],
    });
    const onInboxInteractionDiscovered = vi.fn();
    const { applyOpencodeEvent } = createEvents({
      currentSessionId: "ses_current",
      onInboxInteractionDiscovered,
      upsertPendingQuestion: (question) => useWebStore.getState().upsertPendingQuestion(question),
    });

    applyOpencodeEvent({
      type: "question.asked",
      question: { id: "q_1", deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_current", questions: [{ question: "Pick one", header: "H", options: [{ label: "A", description: "" }] }], createdAt: 1 },
    });
    expect(onInboxInteractionDiscovered).toHaveBeenCalledWith("question", expect.objectContaining({ id: "q_1" }));
    expect(onInboxInteractionDiscovered).toHaveBeenCalledTimes(1);

    applyOpencodeEvent({
      type: "question.asked",
      question: { id: "q_1", deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_current", questions: [{ question: "Pick one", header: "H", options: [{ label: "A", description: "" }] }], createdAt: 1 },
    });
    expect(onInboxInteractionDiscovered).toHaveBeenCalledTimes(1);
  });
});

function createEvents(options: { currentSessionId: string; activeProjectId?: string; activeProjectPath?: string; visibleSessionKeys?: string[]; scrollMessagesToEnd?: () => void; scrollMessagesToEndIfNearBottom?: () => void; setSessions?: Parameters<typeof useOpencodeEvents>[0]["setSessions"]; onInboxInteractionDiscovered?: Parameters<typeof useOpencodeEvents>[0]["onInboxInteractionDiscovered"]; upsertPendingPermission?: Parameters<typeof useOpencodeEvents>[0]["upsertPendingPermission"]; upsertPendingQuestion?: Parameters<typeof useOpencodeEvents>[0]["upsertPendingQuestion"]; notifiedPermissionIdsRef?: Parameters<typeof useOpencodeEvents>[0]["notifiedPermissionIdsRef"]; selectedDeviceIdRef?: Parameters<typeof useOpencodeEvents>[0]["selectedDeviceIdRef"] }) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } })));
  return useOpencodeEvents({
    activeOpencodeProjectIdRef: { current: options.activeProjectId || "proj_current" },
    activeProjectPathRef: { current: options.activeProjectPath || "/workspace/app" },
    notifiedPermissionIdsRef: options.notifiedPermissionIdsRef || { current: new Set<string>() },
    notifiedQuestionIdsRef: { current: new Set<string>() },
    selectedDeviceIdRef: options.selectedDeviceIdRef || { current: "dev_1" },
    selectedSessionIdRef: { current: options.currentSessionId },
    visibleSessionKeysRef: { current: new Set(options.visibleSessionKeys || []) },
    hasPendingInteractionForSession: () => false,
    logPermissionRequested: vi.fn(),
    notifyPermissionRequested: vi.fn(),
    notifyQuestionRequested: vi.fn(),
    onInboxInteractionDiscovered: options.onInboxInteractionDiscovered,
    removePendingPermission: vi.fn(),
    removePendingQuestion: vi.fn(),
    rememberSessionProjects: (sessions, fallbackProjectPath) => useWebStore.getState().rememberSessionProjects(sessions, fallbackProjectPath),
    resolvePendingProjectPath: () => "/workspace/app",
    resolvePendingSessionProject: vi.fn(),
    setMessages: (value) => useWebStore.getState().setMessages(value),
    setSessionStatus: vi.fn(),
    setSessionStatusDetail: vi.fn(),
    setSessions: options.setSessions || vi.fn(),
    scrollMessagesToEnd: options.scrollMessagesToEnd || vi.fn(),
    scrollMessagesToEndIfNearBottom: options.scrollMessagesToEndIfNearBottom || vi.fn(),
    stringPartValue,
    upsertMessageInfo,
    upsertMessagePart,
    upsertPendingPermission: options.upsertPendingPermission || vi.fn(),
    upsertPendingQuestion: options.upsertPendingQuestion || vi.fn(),
    upsertSession,
    removeMessagePart,
  });
}

function stringPartValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function upsertSession(sessions: Session[], session: Session) {
  const index = sessions.findIndex((item) => item.id === session.id);
  if (index < 0) return [session, ...sessions];
  return sessions.map((item, itemIndex) => itemIndex === index ? { ...item, ...session } : item);
}
