import { afterEach, describe, expect, it, vi } from "vitest";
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
    selectedSessionId: "",
    messages: [],
    messagesBySessionKey: {},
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
      { info: { id: "msg_other", role: "assistant", time: 123 }, parts: [] },
    ]);
    expect(scrollMessagesToEnd).not.toHaveBeenCalled();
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
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", scrollMessagesToEnd });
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
    expect(scrollMessagesToEnd).toHaveBeenCalledTimes(1);
  });
});

function createEvents(options: { currentSessionId: string; scrollMessagesToEnd?: () => void }) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } })));
  return useOpencodeEvents({
    activeProjectPathRef: { current: "/workspace/app" },
    notifiedPermissionIdsRef: { current: new Set<string>() },
    notifiedQuestionIdsRef: { current: new Set<string>() },
    selectedDeviceIdRef: { current: "dev_1" },
    selectedSessionIdRef: { current: options.currentSessionId },
    hasPendingInteractionForSession: () => false,
    logPermissionRequested: vi.fn(),
    notifyPermissionRequested: vi.fn(),
    notifyQuestionRequested: vi.fn(),
    removePendingPermission: vi.fn(),
    removePendingQuestion: vi.fn(),
    rememberSessionProjects: vi.fn(),
    resolvePendingProjectPath: () => "/workspace/app",
    resolvePendingSessionProject: vi.fn(),
    setMessages: (value) => useWebStore.getState().setMessages(value),
    setSessionStatus: vi.fn(),
    setSessionStatusDetail: vi.fn(),
    setSessions: vi.fn(),
    scrollMessagesToEnd: options.scrollMessagesToEnd || vi.fn(),
    stringPartValue,
    upsertMessageInfo,
    upsertMessagePart,
    upsertPendingPermission: vi.fn(),
    upsertPendingQuestion: vi.fn(),
    upsertSession: (sessions, session) => [...sessions, session],
    removeMessagePart,
  });
}

function stringPartValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}
