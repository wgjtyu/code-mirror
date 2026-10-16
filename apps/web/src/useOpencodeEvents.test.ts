import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, renderHook } from "@testing-library/react";
import type { Session } from "./api";
import { mockFetch } from "./App.testUtils";
import { removeMessagePart, upsertMessageInfo, upsertMessagePart } from "./messageReducers";
import { useWebStore } from "./store";
import { defaultPrintMarginsMm } from "./printSettings";
import { useOpencodeEvents } from "./useOpencodeEvents";
import { useSubAgentMessages } from "./useSubAgentMessages";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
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
    printMarginsMm: defaultPrintMarginsMm(),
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
        "dev_1:ses_other": [{ info: { id: "msg_other", createdTime: 1 }, parts: [{ id: "part_1", messageID: "msg_other", sessionID: "ses_other", type: "text", text: "Hel" }] }],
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
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      messages: [{ info: { id: "msg_current", createdTime: 1 }, parts: [] }],
    });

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

  it("hides an orphan from active messages and cache without scrolling", async () => {
    const pending = deferred<unknown>();
    const scrollMessagesToEndIfNearBottom = vi.fn();
    const { applyOpencodeEvent } = createEvents({
      currentSessionId: "ses_current",
      fetchExactMessage: vi.fn(() => pending.promise),
      scrollMessagesToEndIfNearBottom,
    });
    const placeholder = { info: { id: "msg_orphan" }, parts: [{ id: "part_1", text: "wrong" }] };
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      messages: [{ info: { id: "msg_old", createdTime: 10 }, parts: [] }, placeholder],
      messagesBySessionKey: {
        "dev_1:ses_current": [{ info: { id: "msg_old", createdTime: 10 }, parts: [] }, placeholder],
      },
    });

    applyOpencodeEvent(orphanPartEvent("msg_orphan", "delta"));

    expect(useWebStore.getState().messages.map((message) => message.info.id)).toEqual(["msg_old"]);
    expect(useWebStore.getState().messagesBySessionKey["dev_1:ses_current"].map((message) => message.info.id)).toEqual(["msg_old"]);
    expect(scrollMessagesToEndIfNearBottom).not.toHaveBeenCalled();
    pending.resolve(undefined);
    await flushPromises();
  });

  it("coalesces concurrent orphan updates and refetches until stable without replaying deltas", async () => {
    const requests = [deferred<unknown>(), deferred<unknown>()];
    const fetchExactMessage = vi.fn(() => requests[fetchExactMessage.mock.calls.length - 1].promise);
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", fetchExactMessage });
    seedCurrentWindow();

    applyOpencodeEvent(orphanPartEvent("msg_new", "lo"));
    applyOpencodeEvent(orphanPartEvent("msg_new", "!"));
    expect(fetchExactMessage).toHaveBeenCalledTimes(1);

    requests[0].resolve(exactMessage("msg_new", 30, "Hello"));
    await flushPromises();
    expect(fetchExactMessage).toHaveBeenCalledTimes(2);
    expect(useWebStore.getState().messages.some((message) => message.info.id === "msg_new")).toBe(false);

    requests[1].resolve(exactMessage("msg_new", 30, "Hello!"));
    await flushPromises();
    const resolved = useWebStore.getState().messages.find((message) => message.info.id === "msg_new");
    expect(resolved?.parts[0]?.text).toBe("Hello!");
    expect(fetchExactMessage).toHaveBeenCalledTimes(2);
  });

  it("refetches when a concurrent REST snapshot changes the target message", async () => {
    const requests = [deferred<unknown>(), deferred<unknown>()];
    const fetchExactMessage = vi.fn(() => requests[fetchExactMessage.mock.calls.length - 1].promise);
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", fetchExactMessage });
    seedCurrentWindow();

    applyOpencodeEvent(orphanPartEvent("msg_rest_race"));
    const canonical = { info: { id: "msg_rest_race", createdTime: 30 }, parts: [] };
    const restMessages = [...useWebStore.getState().messages, canonical];
    useWebStore.setState({ messages: restMessages, messagesBySessionKey: { "dev_1:ses_current": restMessages } });
    requests[0].resolve(exactMessage("msg_rest_race", 30, "stale deleted part"));
    await flushPromises();

    expect(fetchExactMessage).toHaveBeenCalledTimes(2);
    expect(useWebStore.getState().messages.find((message) => message.info.id === "msg_rest_race")?.parts).toEqual([]);
    const stable = exactMessage("msg_rest_race", 30, "unused");
    stable.parts = [];
    requests[1].resolve(stable);
    await flushPromises();

    expect(useWebStore.getState().messages.find((message) => message.info.id === "msg_rest_race")?.parts).toEqual([]);
  });

  it("continues after at least three stale responses until a stable snapshot resolves", async () => {
    const requests: Array<ReturnType<typeof deferred<unknown>>> = [];
    const fetchExactMessage = vi.fn(() => {
      const request = deferred<unknown>();
      requests.push(request);
      return request.promise;
    });
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", fetchExactMessage });
    seedCurrentWindow();

    applyOpencodeEvent(orphanPartEvent("msg_eventually_stable"));
    for (let index = 0; index < 3; index += 1) {
      applyOpencodeEvent(orphanPartEvent("msg_eventually_stable", String(index)));
      requests[index].resolve(exactMessage("msg_eventually_stable", 30, `stale-${index}`));
      await flushPromises();
    }

    await new Promise((resolve) => setTimeout(resolve, 30));
    await flushPromises();
    expect(fetchExactMessage).toHaveBeenCalledTimes(4);
    requests[3].resolve(exactMessage("msg_eventually_stable", 30, "stable"));
    await flushPromises();

    expect(useWebStore.getState().messages.find((message) => message.info.id === "msg_eventually_stable")?.parts[0]?.text).toBe("stable");
  });

  it("stops after the cumulative stale budget and allows a later event to start again", async () => {
    const requests: Array<ReturnType<typeof deferred<unknown>>> = [];
    const fetchExactMessage = vi.fn(() => {
      const request = deferred<unknown>();
      requests.push(request);
      return request.promise;
    });
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", fetchExactMessage });
    seedCurrentWindow();

    applyOpencodeEvent(orphanPartEvent("msg_stale_budget"));
    for (let index = 0; index < 12; index += 1) {
      applyOpencodeEvent(orphanPartEvent("msg_stale_budget", String(index)));
      requests[index].resolve(exactMessage("msg_stale_budget", 30, `stale-${index}`));
      await flushPromises();
      if (index % 3 === 2 && index < 11) {
        await new Promise((resolve) => setTimeout(resolve, 30));
        await flushPromises();
      }
    }

    expect(fetchExactMessage).toHaveBeenCalledTimes(12);
    expect(useWebStore.getState().messages.some((message) => message.info.id === "msg_stale_budget")).toBe(false);
    applyOpencodeEvent(orphanPartEvent("msg_stale_budget", "restart"));
    expect(fetchExactMessage).toHaveBeenCalledTimes(13);
  });

  it("refetches after a pending part removal so a stale snapshot cannot revive the part", async () => {
    const requests = [deferred<unknown>(), deferred<unknown>()];
    const fetchExactMessage = vi.fn(() => requests[fetchExactMessage.mock.calls.length - 1].promise);
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", fetchExactMessage });
    seedCurrentWindow();

    applyOpencodeEvent(orphanPartEvent("msg_part_removed"));
    applyOpencodeEvent({ type: "message.part.removed", sessionID: "ses_current", messageID: "msg_part_removed", partID: "part_1" });
    requests[0].resolve(exactMessage("msg_part_removed", 30, "stale part"));
    await flushPromises();
    expect(fetchExactMessage).toHaveBeenCalledTimes(2);

    const stable = exactMessage("msg_part_removed", 30, "unused");
    stable.parts = [];
    requests[1].resolve(stable);
    await flushPromises();

    expect(useWebStore.getState().messages.find((message) => message.info.id === "msg_part_removed")?.parts).toEqual([]);
  });

  it("rejects exact snapshots with mismatched raw message or part identity", async () => {
    const wrongInfo = exactMessage("msg_identity", 30, "wrong info", "ses_other");
    const wrongPartMessage = exactMessage("msg_identity", 30, "wrong part message");
    wrongPartMessage.parts[0].messageID = "msg_other";
    const wrongPartSession = exactMessage("msg_identity", 30, "wrong part session");
    wrongPartSession.parts[0].sessionID = "ses_other";
    const responses = [wrongInfo, wrongPartMessage, wrongPartSession];
    const fetchExactMessage = vi.fn(async () => responses[fetchExactMessage.mock.calls.length - 1]);
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", fetchExactMessage });
    seedCurrentWindow();

    applyOpencodeEvent(orphanPartEvent("msg_identity"));
    await flushPromises(12);

    expect(fetchExactMessage).toHaveBeenCalledTimes(3);
    expect(useWebStore.getState().messages.some((message) => message.info.id === "msg_identity")).toBe(false);
  });

  it("does not inject an exact message older than the loaded window", async () => {
    const { applyOpencodeEvent } = createEvents({
      currentSessionId: "ses_current",
      fetchExactMessage: vi.fn(async () => exactMessage("msg_historical", 5, "history")),
    });
    seedCurrentWindow();

    applyOpencodeEvent(orphanPartEvent("msg_historical"));
    await flushPromises();

    expect(useWebStore.getState().messages.map((message) => message.info.id)).toEqual(["msg_old", "msg_tail"]);
  });

  it("inserts a resolved new tail by createdTime and scrolls only the active session", async () => {
    const scrollMessagesToEndIfNearBottom = vi.fn();
    const { applyOpencodeEvent } = createEvents({
      currentSessionId: "ses_current",
      fetchExactMessage: vi.fn(async () => exactMessage("msg_new", 30, "new")),
      scrollMessagesToEndIfNearBottom,
    });
    seedCurrentWindow();

    applyOpencodeEvent(orphanPartEvent("msg_new"));
    await flushPromises();

    expect(useWebStore.getState().messages.map((message) => message.info.id)).toEqual(["msg_old", "msg_tail", "msg_new"]);
    expect(useWebStore.getState().messagesBySessionKey["dev_1:ses_current"].map((message) => message.info.id)).toEqual(["msg_old", "msg_tail", "msg_new"]);
    expect(scrollMessagesToEndIfNearBottom).toHaveBeenCalledTimes(1);
  });

  it("places a resolved message inside the loaded window without scrolling", async () => {
    const scrollMessagesToEndIfNearBottom = vi.fn();
    const { applyOpencodeEvent } = createEvents({
      currentSessionId: "ses_current",
      fetchExactMessage: vi.fn(async () => exactMessage("msg_middle", 15, "middle")),
      scrollMessagesToEndIfNearBottom,
    });
    seedCurrentWindow();

    applyOpencodeEvent(orphanPartEvent("msg_middle"));
    await flushPromises();

    expect(useWebStore.getState().messages.map((message) => message.info.id)).toEqual(["msg_old", "msg_middle", "msg_tail"]);
    expect(scrollMessagesToEndIfNearBottom).not.toHaveBeenCalled();
  });

  it("does not insert an equal-time message canonically before the oldest loaded message", async () => {
    const { applyOpencodeEvent } = createEvents({
      currentSessionId: "ses_current",
      fetchExactMessage: vi.fn(async () => exactMessage("msg_a", 10, "outside")),
    });
    seedEqualTimeWindow();

    applyOpencodeEvent(orphanPartEvent("msg_a"));
    await flushPromises();

    expect(useWebStore.getState().messages.map((message) => message.info.id)).toEqual(["msg_b", "msg_d"]);
  });

  it("inserts an equal-time message inside canonical window boundaries without scrolling", async () => {
    const scrollMessagesToEndIfNearBottom = vi.fn();
    const { applyOpencodeEvent } = createEvents({
      currentSessionId: "ses_current",
      fetchExactMessage: vi.fn(async () => exactMessage("msg_c", 10, "inside")),
      scrollMessagesToEndIfNearBottom,
    });
    seedEqualTimeWindow();

    applyOpencodeEvent(orphanPartEvent("msg_c"));
    await flushPromises();

    expect(useWebStore.getState().messages.map((message) => message.info.id)).toEqual(["msg_b", "msg_c", "msg_d"]);
    expect(scrollMessagesToEndIfNearBottom).not.toHaveBeenCalled();
  });

  it("scrolls for an equal-time message only when it is canonically after newest", async () => {
    const scrollMessagesToEndIfNearBottom = vi.fn();
    const { applyOpencodeEvent } = createEvents({
      currentSessionId: "ses_current",
      fetchExactMessage: vi.fn(async () => exactMessage("msg_e", 10, "new tail")),
      scrollMessagesToEndIfNearBottom,
    });
    seedEqualTimeWindow();

    applyOpencodeEvent(orphanPartEvent("msg_e"));
    await flushPromises();

    expect(useWebStore.getState().messages.map((message) => message.info.id)).toEqual(["msg_b", "msg_d", "msg_e"]);
    expect(scrollMessagesToEndIfNearBottom).toHaveBeenCalledTimes(1);
  });

  it("updates a loaded background cache without contaminating active messages", async () => {
    const scrollMessagesToEndIfNearBottom = vi.fn();
    const fetchExactMessage = vi.fn(async () => exactMessage("msg_background", 15, "background", "ses_other"));
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", fetchExactMessage, scrollMessagesToEndIfNearBottom });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      messages: [{ info: { id: "msg_active", createdTime: 1 }, parts: [] }],
      messagesBySessionKey: {
        "dev_1:ses_other": [
          { info: { id: "msg_other_old", createdTime: 10 }, parts: [] },
          { info: { id: "msg_other_tail", createdTime: 20 }, parts: [] },
        ],
      },
      sessionProjectIndex: { ses_other: { projectPath: "/workspace/other", title: "Other" } },
    });

    applyOpencodeEvent({ ...orphanPartEvent("msg_background"), sessionID: "ses_other", projectPath: "/workspace/other", part: { sessionID: "ses_other", messageID: "msg_background", id: "part_1", type: "text" } });
    await flushPromises();

    expect(fetchExactMessage).toHaveBeenCalledWith("dev_1", "ses_other", "msg_background", "/workspace/other", expect.anything());
    expect(useWebStore.getState().messages.map((message) => message.info.id)).toEqual(["msg_active"]);
    expect(useWebStore.getState().messagesBySessionKey["dev_1:ses_other"].map((message) => message.info.id)).toEqual(["msg_other_old", "msg_background", "msg_other_tail"]);
    expect(useWebStore.getState().messagesBySessionKey["dev_1:ses_other"][1]?.parts[0]).toMatchObject({ messageID: "msg_background", sessionID: "ses_other" });
    expect(scrollMessagesToEndIfNearBottom).not.toHaveBeenCalled();
  });

  it.each([
    ["inside", 15, ["msg_sub_old", "msg_resolved", "msg_sub_tail"]],
    ["older than", 5, ["msg_sub_old", "msg_sub_tail"]],
  ])("waits for a sub-agent initial window before placing a snapshot %s that window", async (_label, createdTime, expectedIDs) => {
    let releaseREST!: () => void;
    const restDelay = new Promise<void>((resolve) => { releaseREST = resolve; });
    const fetchExactMessage = vi.fn(async () => exactMessage("msg_resolved", createdTime, "resolved", "sub_1"));
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", fetchExactMessage });
    seedCurrentWindow();
    const fetchMock = mockFetch([{
      path: "/api/devices/dev_1/opencode",
      requestBodyPath: "/session/sub_1/message",
      delay: restDelay,
      body: { ok: true, status: 200, body: [
        { info: { id: "msg_sub_old", time: { created: 10 } }, parts: [] },
        { info: { id: "msg_sub_tail", time: { created: 20 } }, parts: [] },
      ] },
    }], { matchByPath: true });
    const subAgent = renderHook(() => useSubAgentMessages({ active: true, deviceId: "dev_1", projectPath: "/workspace/other", sessionId: "sub_1" }));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());

    applyOpencodeEvent({
      ...orphanPartEvent("msg_resolved"),
      sessionID: "sub_1",
      projectPath: "/workspace/other",
      part: { sessionID: "sub_1", messageID: "msg_resolved", id: "part_1", type: "text" },
    });
    await flushPromises();

    expect(fetchExactMessage).toHaveBeenCalledTimes(1);
    expect(subAgent.result.current.messages).toEqual([]);
    releaseREST();
    await vi.waitFor(() => expect(subAgent.result.current.loading).toBe(false));
    await vi.waitFor(() => expect(subAgent.result.current.messages.map((message) => message.info.id)).toEqual(expectedIDs));
  });

  it("keeps failed exact lookups hidden", async () => {
    const fetchExactMessage = vi.fn(async () => { throw new Error("404"); });
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", fetchExactMessage });
    seedCurrentWindow();

    applyOpencodeEvent(orphanPartEvent("msg_missing"));
    await flushPromises(12);

    expect(fetchExactMessage).toHaveBeenCalledTimes(3);
    expect(useWebStore.getState().messages.some((message) => message.info.id === "msg_missing")).toBe(false);
    expect(useWebStore.getState().messagesBySessionKey["dev_1:ses_current"].some((message) => message.info.id === "msg_missing")).toBe(false);
  });

  it("limits concurrent orphan exact lookups and keeps excess tuples hidden", () => {
    const fetchExactMessage = vi.fn((_deviceId, _sessionID, _messageID, _projectPath, signal: AbortSignal) => new Promise<unknown>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    }));
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", fetchExactMessage });
    seedCurrentWindow();

    for (let index = 0; index < 24; index += 1) applyOpencodeEvent(orphanPartEvent(`msg_orphan_${index}`));

    expect(fetchExactMessage).toHaveBeenCalledTimes(16);
    expect(useWebStore.getState().messages.map((message) => message.info.id)).toEqual(["msg_old", "msg_tail"]);
    expect(useWebStore.getState().messagesBySessionKey["dev_1:ses_current"].map((message) => message.info.id)).toEqual(["msg_old", "msg_tail"]);
  });

  it("does not revive a message removed during its exact lookup", async () => {
    const request = deferred<unknown>();
    let requestSignal: AbortSignal | undefined;
    const fetchExactMessage = vi.fn((_deviceId, _sessionID, _messageID, _projectPath, signal: AbortSignal) => {
      requestSignal = signal;
      return request.promise;
    });
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", fetchExactMessage });
    seedCurrentWindow();

    applyOpencodeEvent(orphanPartEvent("msg_removed"));
    applyOpencodeEvent({ type: "message.removed", sessionID: "ses_current", messageID: "msg_removed" });
    expect(requestSignal?.aborted).toBe(true);
    request.resolve(exactMessage("msg_removed", 30, "late"));
    await flushPromises();

    expect(useWebStore.getState().messages.some((message) => message.info.id === "msg_removed")).toBe(false);
    expect(useWebStore.getState().messagesBySessionKey["dev_1:ses_current"].some((message) => message.info.id === "msg_removed")).toBe(false);
  });

  it("aborts pending lookup and ignores its late response after unmount", async () => {
    const request = deferred<unknown>();
    let requestSignal: AbortSignal | undefined;
    const fetchExactMessage = vi.fn((_deviceId, _sessionID, _messageID, _projectPath, signal: AbortSignal) => {
      requestSignal = signal;
      return request.promise;
    });
    const { applyOpencodeEvent, unmount } = createEvents({ currentSessionId: "ses_current", fetchExactMessage });
    seedCurrentWindow();

    applyOpencodeEvent(orphanPartEvent("msg_after_unmount"));
    unmount();
    expect(requestSignal?.aborted).toBe(true);
    request.resolve(exactMessage("msg_after_unmount", 30, "late"));
    await flushPromises();

    expect(useWebStore.getState().messages.some((message) => message.info.id === "msg_after_unmount")).toBe(false);
  });

  it("sends canonical session and message IDs in the default exact lookup path", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/opencode")) {
        return new Response(JSON.stringify({ ok: true, status: 200, body: exactMessage("msg_unsafe", 30, "safe") }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    });
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current" });
    vi.stubGlobal("fetch", fetchMock);
    const messages = [
      { info: { id: "msg_old", createdTime: 10 }, parts: [] },
      { info: { id: "msg_tail", createdTime: 20 }, parts: [] },
    ];
    useWebStore.setState({ selectedDeviceId: "dev_1", selectedSessionId: "ses_current", messages });

    applyOpencodeEvent({
      type: "message.part.updated",
      sessionID: "ses_current",
      messageID: "msg_unsafe",
      partID: "part_1",
      part: { sessionID: "ses_current", messageID: "msg_unsafe", id: "part_1", type: "text" },
    });
    await flushPromises();

    const opencodeCall = fetchMock.mock.calls.find(([input]) => String(input).includes("/opencode"));
    expect(JSON.parse(String(opencodeCall?.[1]?.body))).toMatchObject({
      method: "GET",
      path: "/session/ses_current/message/msg_unsafe",
      projectPath: "/workspace/app",
    });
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

  it("routes session.updated with projectPath and global projectID to the correct path-scoped project cache", () => {
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_a", activeProjectId: "proj_a", activeProjectPath: "/workspace/a", setSessions: (value) => useWebStore.getState().setSessions(value) });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_a",
      sessions: [{ id: "ses_a", title: "Session A", projectID: "proj_a" }],
      projectsByDeviceId: {
        dev_1: [
          { id: "proj_a", worktree: "/workspace/a" },
          { id: "proj_b", worktree: "/workspace/b" },
        ],
      },
      sessionsByProjectKey: {
        "dev_1:/workspace/b": [{ id: "ses_b_existing", title: "Existing B", projectID: "proj_b" }],
      },
    });

    applyOpencodeEvent({
      type: "session.updated",
      projectID: "global",
      projectPath: "/workspace/b",
      sessionID: "ses_b_new",
      session: { id: "ses_b_new", title: "New B", directory: "/workspace/b", projectID: "global" },
    });

    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_a"]);
    expect(useWebStore.getState().sessionsByProjectKey["dev_1:/workspace/b"].map((session) => session.id)).toEqual(["ses_b_new", "ses_b_existing"]);
  });

  it("applies session.updated with projectPath match to active project despite projectID mismatch", () => {
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_b", activeProjectId: "proj_b", activeProjectPath: "/workspace/b", setSessions: (value) => useWebStore.getState().setSessions(value) });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_b",
      sessions: [{ id: "ses_b", title: "Session B", projectID: "proj_b" }],
      projectsByDeviceId: {
        dev_1: [
          { id: "proj_a", worktree: "/workspace/a" },
          { id: "proj_b", worktree: "/workspace/b" },
        ],
      },
    });

    applyOpencodeEvent({
      type: "session.updated",
      projectID: "global",
      projectPath: "/workspace/b",
      sessionID: "ses_b_new",
      session: { id: "ses_b_new", title: "New B", directory: "/workspace/b", projectID: "global" },
    });

    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_b_new", "ses_b"]);
  });

  it("does not apply session.updated with mismatched projectPath to the active project even when projectID is global", () => {
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_a", activeProjectId: "proj_a", activeProjectPath: "/workspace/a", setSessions: (value) => useWebStore.getState().setSessions(value) });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_a",
      sessions: [{ id: "ses_a", title: "Session A", projectID: "proj_a" }],
      projectsByDeviceId: {
        dev_1: [
          { id: "proj_a", worktree: "/workspace/a" },
          { id: "proj_b", worktree: "/workspace/b" },
        ],
      },
      sessionsByProjectKey: {
        "dev_1:/workspace/b": [],
      },
    });

    applyOpencodeEvent({
      type: "session.updated",
      projectID: "global",
      projectPath: "/workspace/b",
      sessionID: "ses_b_only",
      session: { id: "ses_b_only", title: "B Only", directory: "/workspace/b", projectID: "global" },
    });

    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_a"]);
    expect(useWebStore.getState().sessionsByProjectKey["dev_1:/workspace/b"].map((session) => session.id)).toEqual(["ses_b_only"]);
  });

  it("explicit projectPath prevents a catalog project with matching raw id from capturing the event", () => {
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", activeProjectId: "proj_current", activeProjectPath: "/workspace/app", setSessions: (value) => useWebStore.getState().setSessions(value) });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      sessions: [{ id: "ses_current", title: "Current", projectID: "proj_current" }],
      projectsByDeviceId: {
        dev_1: [
          { id: "proj_current", worktree: "/workspace/app" },
          { id: "global", worktree: "/workspace/global-worktree" },
        ],
      },
      sessionsByProjectKey: {
        "dev_1:/workspace/global-worktree": [{ id: "ses_global", title: "Global Session", projectID: "global" }],
        "dev_1:/workspace/other": [{ id: "ses_other", title: "Other Session", projectID: "proj_other" }],
      },
    });

    applyOpencodeEvent({
      type: "session.updated",
      projectID: "global",
      projectPath: "/workspace/other",
      sessionID: "ses_path_other",
      session: { id: "ses_path_other", title: "Path Other", directory: "/workspace/other", projectID: "global" },
    });

    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_current"]);
    expect(useWebStore.getState().sessionsByProjectKey["dev_1:/workspace/global-worktree"].map((session) => session.id)).toEqual(["ses_global"]);
    expect(useWebStore.getState().sessionsByProjectKey["dev_1:/workspace/other"].map((session) => session.id)).toEqual(["ses_path_other", "ses_other"]);
  });

  it("explicit mismatched projectPath overrides matching projectID so active sessions unchanged and event cached under path", () => {
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_a", activeProjectId: "proj_a", activeProjectPath: "/workspace/a", setSessions: (value) => useWebStore.getState().setSessions(value) });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_a",
      sessions: [{ id: "ses_a", title: "Session A", projectID: "proj_a" }],
      projectsByDeviceId: {
        dev_1: [
          { id: "proj_a", worktree: "/workspace/a" },
          { id: "proj_b", worktree: "/workspace/b" },
        ],
      },
      sessionsByProjectKey: {
        "dev_1:/workspace/b": [{ id: "ses_b_existing", title: "Existing B", projectID: "proj_b" }],
      },
    });

    applyOpencodeEvent({
      type: "session.updated",
      projectID: "proj_a",
      projectPath: "/workspace/b",
      sessionID: "ses_path_b",
      session: { id: "ses_path_b", title: "Path B", directory: "/workspace/b", projectID: "proj_a" },
    });

    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_a"]);
    expect(useWebStore.getState().sessionsByProjectKey["dev_1:/workspace/a"]).toBeUndefined();
    expect(useWebStore.getState().sessionsByProjectKey["dev_1:/workspace/b"].map((session) => session.id)).toEqual(["ses_path_b", "ses_b_existing"]);
  });

  it("preserves existing ID-based session.updated behavior when event has no projectPath", () => {
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", activeProjectId: "proj_current", activeProjectPath: "/workspace/app", setSessions: (value) => useWebStore.getState().setSessions(value) });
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
      sessionID: "ses_no_path",
      session: { id: "ses_no_path", title: "No Path", directory: "/workspace/other", projectID: "proj_other" },
    });

    expect(useWebStore.getState().sessions.map((session) => session.id)).toEqual(["ses_current"]);
    expect(useWebStore.getState().sessionsByProjectKey["dev_1:/workspace/other"].map((session) => session.id)).toEqual(["ses_no_path", "ses_existing"]);
  });

  it("explicit envelope projectPath is authoritative in session project index over session.directory", () => {
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", activeProjectId: "proj_b", activeProjectPath: "/workspace/b", setSessions: (value) => useWebStore.getState().setSessions(value) });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      sessions: [{ id: "ses_current", title: "Current", projectID: "proj_b" }],
      projectsByDeviceId: {
        dev_1: [
          { id: "proj_a", worktree: "/workspace/a" },
          { id: "proj_b", worktree: "/workspace/b" },
        ],
      },
      sessionProjectIndex: {},
    });

    applyOpencodeEvent({
      type: "session.updated",
      projectPath: "/workspace/a",
      projectID: "global",
      sessionID: "ses_cross",
      session: { id: "ses_cross", title: "Cross", directory: "/workspace/b", projectID: "global" },
    });

    expect(useWebStore.getState().sessionProjectIndex["ses_cross"]?.projectPath).toBe("/workspace/a");
    expect(useWebStore.getState().sessionsByProjectKey["dev_1:/workspace/a"].map((session) => session.id)).toContain("ses_cross");
    expect(useWebStore.getState().sessionsByProjectKey["dev_1:/workspace/a"][0].directory).toBe("/workspace/a");
    expect(useWebStore.getState().sessionsByProjectKey["dev_1:/workspace/b"]).toBeUndefined();
  });

  it("explicit envelope projectPath is authoritative in active session list directory", () => {
    const setSessions = vi.fn();
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", activeProjectId: "proj_current", activeProjectPath: "/workspace/app", setSessions });
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      sessions: [{ id: "ses_current", title: "Current", projectID: "proj_current", directory: "/workspace/app" }],
      projectsByDeviceId: {
        dev_1: [{ id: "proj_current", worktree: "/workspace/app" }],
      },
      sessionProjectIndex: {},
    });

    applyOpencodeEvent({
      type: "session.updated",
      projectPath: "/workspace/app",
      projectID: "global",
      sessionID: "ses_current",
      session: { id: "ses_current", title: "Updated", directory: "/workspace/other", projectID: "global" },
    });

    expect(setSessions).toHaveBeenCalledTimes(1);
    const updater = setSessions.mock.calls[0][0];
    const result = updater([{ id: "ses_current", title: "Old", projectID: "proj_current", directory: "/workspace/app" }]);
    expect(result[0].directory).toBe("/workspace/app");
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
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/workspace/app"]).toEqual({ ses_main: "idle" });
  });

  it("does not store idle when session.status carries unknown or missing status", () => {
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
      sessionID: "ses_main",
      status: "busy",
    });
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/workspace/app"]).toEqual({ ses_main: "busy" });

    applyOpencodeEvent({
      type: "session.status",
      projectPath: "/workspace/app",
      sessionID: "ses_main",
      status: "unknown",
    });
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/workspace/app"]?.ses_main).toBeUndefined();

    applyOpencodeEvent({
      type: "session.status",
      projectPath: "/workspace/app",
      sessionID: "ses_main",
    });
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/workspace/app"]?.ses_main).toBeUndefined();
  });

  it("applies realtime status events for sessions cached in sessionsByProjectKey without mainSessionIDs", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      projectsByDeviceId: {
        dev_1: [{ id: "proj_manual", worktree: "/manual/ws" }],
      },
      mainSessionIDsByProjectKey: {},
      sessionsByProjectKey: {
        "dev_1:/manual/ws": [{ id: "ses_manual", parentState: "root" } as Session],
      },
    });
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", activeProjectPath: "/manual/ws" });

    applyOpencodeEvent({
      type: "session.status",
      projectPath: "/manual/ws",
      sessionID: "ses_manual",
      status: "busy",
    });
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/manual/ws"]).toEqual({ ses_manual: "busy" });

    applyOpencodeEvent({
      type: "session.idle",
      projectPath: "/manual/ws",
      sessionID: "ses_manual",
    });
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/manual/ws"]).toEqual({ ses_manual: "idle" });
  });

  it("excludes sub-agent sessions found in sessionsByProjectKey from producing runtime status", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      projectsByDeviceId: {
        dev_1: [{ id: "proj_manual", worktree: "/manual/ws" }],
      },
      mainSessionIDsByProjectKey: {},
      sessionsByProjectKey: {
        "dev_1:/manual/ws": [{ id: "ses_child", parentID: "ses_parent" } as Session],
      },
    });
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", activeProjectPath: "/manual/ws" });

    applyOpencodeEvent({
      type: "session.status",
      projectPath: "/manual/ws",
      sessionID: "ses_child",
      status: "busy",
    });
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/manual/ws"]).toBeUndefined();
  });

  it("does not apply status events for sessions excluded by a present mainSessionIDs snapshot", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      projectsByDeviceId: {
        dev_1: [{ id: "proj_current", worktree: "/workspace/app" }],
      },
      mainSessionIDsByProjectKey: {
        "dev_1:/workspace/app": ["ses_main"],
      },
      sessionsByProjectKey: {
        "dev_1:/workspace/app": [
          { id: "ses_main", parentState: "root" } as Session,
          { id: "ses_other", parentState: "root" } as Session,
        ],
      },
    });
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", activeProjectPath: "/workspace/app" });

    applyOpencodeEvent({
      type: "session.status",
      projectPath: "/workspace/app",
      sessionID: "ses_other",
      status: "busy",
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

  it("pathless status event with session only in sessionProjectIndex does not update manual workspace", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      projectsByDeviceId: {
        dev_1: [{ id: "proj_manual", worktree: "/manual/a" }],
      },
      mainSessionIDsByProjectKey: {},
      sessionsByProjectKey: {
        "dev_1:/manual/a": [{ id: "ses_shared", parentState: "root" } as Session],
      },
      sessionProjectIndex: {
        ses_shared: { projectPath: "/manual/a", deviceId: "dev_1" },
      },
    });
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", activeProjectPath: "/manual/a" });

    applyOpencodeEvent({
      type: "session.status",
      sessionID: "ses_shared",
      status: "busy",
    });
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/manual/a"]).toBeUndefined();
  });

  it("pathless status event with duplicate session IDs across manual paths updates neither", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      projectsByDeviceId: {
        dev_1: [
          { id: "proj_a", worktree: "/manual/a" },
          { id: "proj_b", worktree: "/manual/b" },
        ],
      },
      mainSessionIDsByProjectKey: {},
      sessionsByProjectKey: {
        "dev_1:/manual/a": [{ id: "ses_shared", parentState: "root" } as Session],
        "dev_1:/manual/b": [{ id: "ses_shared", parentState: "root" } as Session],
      },
      sessionProjectIndex: {
        ses_shared: { projectPath: "/manual/a", deviceId: "dev_1" },
      },
    });
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", activeProjectPath: "/manual/a" });

    applyOpencodeEvent({
      type: "session.status",
      sessionID: "ses_shared",
      status: "busy",
    });
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/manual/a"]).toBeUndefined();
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/manual/b"]).toBeUndefined();
  });

  it("explicit projectPath status event updates only the matching manual workspace path", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      projectsByDeviceId: {
        dev_1: [
          { id: "proj_a", worktree: "/manual/a" },
          { id: "proj_b", worktree: "/manual/b" },
        ],
      },
      mainSessionIDsByProjectKey: {},
      sessionsByProjectKey: {
        "dev_1:/manual/a": [{ id: "ses_shared", parentState: "root" } as Session],
        "dev_1:/manual/b": [{ id: "ses_shared", parentState: "root" } as Session],
      },
    });
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", activeProjectPath: "/manual/a" });

    applyOpencodeEvent({
      type: "session.status",
      projectPath: "/manual/b",
      sessionID: "ses_shared",
      status: "busy",
    });
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/manual/a"]).toBeUndefined();
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/manual/b"]).toEqual({ ses_shared: "busy" });
  });

  it("explicit projectPath idle event updates only the matching manual workspace path", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      projectsByDeviceId: {
        dev_1: [
          { id: "proj_a", worktree: "/manual/a" },
          { id: "proj_b", worktree: "/manual/b" },
        ],
      },
      mainSessionIDsByProjectKey: {},
      sessionsByProjectKey: {
        "dev_1:/manual/a": [{ id: "ses_shared", parentState: "root" } as Session],
        "dev_1:/manual/b": [{ id: "ses_shared", parentState: "root" } as Session],
      },
      sessionRuntimeStatusByProjectKey: {
        "dev_1:/manual/a": { ses_shared: "busy" },
        "dev_1:/manual/b": { ses_shared: "busy" },
      },
    });
    const { applyOpencodeEvent } = createEvents({ currentSessionId: "ses_current", activeProjectPath: "/manual/a" });

    applyOpencodeEvent({
      type: "session.idle",
      projectPath: "/manual/b",
      sessionID: "ses_shared",
    });
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/manual/a"]).toEqual({ ses_shared: "busy" });
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/manual/b"]).toEqual({ ses_shared: "idle" });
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

  it("applies interaction-only events for a non-selected device without changing selected session state", () => {
    useWebStore.setState({ selectedDeviceId: "dev_selected", selectedSessionId: "ses_selected", pendingPermissions: [], messages: [] });
    const setSessionStatus = vi.fn();
    const setSessionStatusDetail = vi.fn();
    const { applyOpencodeInteractionEvent } = createEvents({
      currentSessionId: "ses_selected",
      setSessionStatus,
      setSessionStatusDetail,
      upsertPendingPermission: (permission) => useWebStore.getState().upsertPendingPermission(permission),
    });

    expect(applyOpencodeInteractionEvent({
      type: "permission.asked",
      deviceId: "dev_background",
      projectPath: "/workspace/background",
      permission: { id: "perm_background", deviceId: "untrusted", projectPath: "/workspace/background", sessionID: "ses_background", title: "Approve", createdAt: 1 },
    })).toBe(true);

    expect(useWebStore.getState().pendingPermissions).toContainEqual(expect.objectContaining({ id: "perm_background", deviceId: "dev_background" }));
    expect(useWebStore.getState().messages).toEqual([]);
    expect(setSessionStatus).not.toHaveBeenCalled();
    expect(setSessionStatusDetail).not.toHaveBeenCalled();
  });

  it("keeps same-id interactions in distinct scopes and removes the event device scope", () => {
    useWebStore.setState({ selectedDeviceId: "dev_selected", selectedSessionId: "ses_selected", pendingQuestions: [] });
    const removePendingQuestion = vi.fn((id, deviceId, projectPath, sessionId) => useWebStore.getState().removePendingQuestion(id, deviceId, projectPath, sessionId));
    const { applyOpencodeInteractionEvent } = createEvents({
      currentSessionId: "ses_selected",
      removePendingQuestion,
      upsertPendingQuestion: (question) => useWebStore.getState().upsertPendingQuestion(question),
    });
    const question = (deviceId: string, projectPath: string, sessionID: string) => ({
      id: "q_shared",
      deviceId,
      projectPath,
      sessionID,
      questions: [{ question: "Pick", header: "H", options: [] }],
      createdAt: 1,
    });
    applyOpencodeInteractionEvent({ type: "question.asked", deviceId: "dev_a", question: question("dev_a", "/a", "ses_a") });
    applyOpencodeInteractionEvent({ type: "question.asked", deviceId: "dev_b", question: question("dev_b", "/b", "ses_b") });
    applyOpencodeInteractionEvent({ type: "question.replied", deviceId: "dev_b", projectPath: "/b", sessionID: "ses_b", questionID: "q_shared" });

    expect(removePendingQuestion).toHaveBeenCalledWith("q_shared", "dev_b", "/b", "ses_b");
    expect(useWebStore.getState().pendingQuestions).toEqual([expect.objectContaining({ deviceId: "dev_a", sessionID: "ses_a" })]);
  });

  it("applies question.updated without rediscovering an existing question", () => {
    useWebStore.setState({ selectedDeviceId: "dev_1", selectedSessionId: "ses_1", pendingQuestions: [] });
    const discovered = vi.fn();
    const { applyOpencodeInteractionEvent } = createEvents({
      currentSessionId: "ses_1",
      onInboxInteractionDiscovered: discovered,
      upsertPendingQuestion: (question) => useWebStore.getState().upsertPendingQuestion(question),
    });
    const base = { id: "q_1", deviceId: "dev_1", projectPath: "/app", sessionID: "ses_1", questions: [{ question: "Old", header: "H", options: [] }], createdAt: 1 };
    applyOpencodeInteractionEvent({ type: "question.asked", deviceId: "dev_1", question: base });
    applyOpencodeInteractionEvent({ type: "question.updated", deviceId: "dev_1", question: { ...base, questions: [{ question: "New", header: "H", options: [] }] } });

    expect(useWebStore.getState().pendingQuestions[0].questions[0].question).toBe("New");
    expect(discovered).toHaveBeenCalledTimes(1);
  });

  it("hydrates session title for live permission when path is known but title is missing", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      pendingPermissions: [],
      sessionProjectIndex: { ses_current: { projectPath: "/workspace/app", deviceId: "dev_1" } },
    });
    const resolvePendingSessionProject = vi.fn();
    const { applyOpencodeEvent } = createEvents({
      currentSessionId: "ses_current",
      resolvePendingSessionProject,
      resolvePendingProjectPath: () => "/workspace/app",
      upsertPendingPermission: (permission) => useWebStore.getState().upsertPendingPermission(permission),
    });

    applyOpencodeEvent({
      type: "permission.asked",
      permission: { id: "perm_1", deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_current", title: "Approve", createdAt: 1 },
    });

    expect(resolvePendingSessionProject).toHaveBeenCalledWith("ses_current", { kind: "permission", id: "perm_1" }, "dev_1", "/workspace/app");
  });

  it("does not hydrate session title when index already has a nonblank title", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      pendingPermissions: [],
      sessionProjectIndex: { ses_current: { projectPath: "/workspace/app", title: "Titled", deviceId: "dev_1" } },
    });
    const resolvePendingSessionProject = vi.fn();
    const { applyOpencodeEvent } = createEvents({
      currentSessionId: "ses_current",
      resolvePendingSessionProject,
      resolvePendingProjectPath: () => "/workspace/app",
      upsertPendingPermission: (permission) => useWebStore.getState().upsertPendingPermission(permission),
    });

    applyOpencodeEvent({
      type: "permission.asked",
      permission: { id: "perm_1", deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_current", title: "Approve", createdAt: 1 },
    });

    expect(resolvePendingSessionProject).not.toHaveBeenCalled();
  });

  it("still hydrates session title when cached title is for a different device", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      pendingPermissions: [],
      sessionProjectIndex: { ses_current: { projectPath: "/workspace/app", title: "Other device title", deviceId: "dev_2" } },
    });
    const resolvePendingSessionProject = vi.fn();
    const { applyOpencodeEvent } = createEvents({
      currentSessionId: "ses_current",
      resolvePendingSessionProject,
      resolvePendingProjectPath: () => "/workspace/app",
      upsertPendingPermission: (permission) => useWebStore.getState().upsertPendingPermission(permission),
    });

    applyOpencodeEvent({
      type: "permission.asked",
      permission: { id: "perm_1", deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_current", title: "Approve", createdAt: 1 },
    });

    expect(resolvePendingSessionProject).toHaveBeenCalledWith("ses_current", { kind: "permission", id: "perm_1" }, "dev_1", "/workspace/app");
  });

  it("still hydrates session title when index entry has no device tag (legacy untagged)", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      pendingPermissions: [],
      sessionProjectIndex: { ses_current: { projectPath: "/workspace/app", title: "Untagged legacy" } },
    });
    const resolvePendingSessionProject = vi.fn();
    const { applyOpencodeEvent } = createEvents({
      currentSessionId: "ses_current",
      resolvePendingSessionProject,
      resolvePendingProjectPath: () => "/workspace/app",
      upsertPendingPermission: (permission) => useWebStore.getState().upsertPendingPermission(permission),
    });

    applyOpencodeEvent({
      type: "permission.asked",
      permission: { id: "perm_1", deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_current", title: "Approve", createdAt: 1 },
    });

    expect(resolvePendingSessionProject).toHaveBeenCalledWith("ses_current", { kind: "permission", id: "perm_1" }, "dev_1", "/workspace/app");
  });

  it("permission event uses explicit projectPath from permission body without calling resolvePendingProjectPath", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      pendingPermissions: [],
    });
    const resolvePendingProjectPath = vi.fn(() => "/workspace/app");
    const { applyOpencodeEvent } = createEvents({
      currentSessionId: "ses_current",
      resolvePendingProjectPath,
      upsertPendingPermission: (permission) => useWebStore.getState().upsertPendingPermission(permission),
    });

    applyOpencodeEvent({
      type: "permission.asked",
      permission: { id: "perm_1", deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_current", title: "Approve", createdAt: 1 },
    });

    expect(resolvePendingProjectPath).not.toHaveBeenCalled();
    expect(useWebStore.getState().pendingPermissions[0]?.projectPath).toBe("/workspace/app");
  });

  it("pathless permission event does not stamp a path from sessionProjectIndex; triggers resolver", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      sessionProjectIndex: {
        ses_current: { projectPath: "/workspace/a", deviceId: "dev_1", title: "Workspace A" },
      },
      pendingPermissions: [],
    });
    const resolvePendingSessionProject = vi.fn(() => Promise.resolve());
    const { applyOpencodeEvent } = createEvents({
      currentSessionId: "ses_current",
      activeProjectPath: "/workspace/a",
      resolvePendingSessionProject,
      upsertPendingPermission: (permission) => useWebStore.getState().upsertPendingPermission(permission),
    });

    applyOpencodeEvent({
      type: "permission.asked",
      permission: { id: "perm_1", deviceId: "dev_1", projectPath: "", sessionID: "ses_current", title: "Approve", createdAt: 1 },
    });

    expect(useWebStore.getState().pendingPermissions[0]?.projectPath).toBe("");
    expect(resolvePendingSessionProject).toHaveBeenCalledWith(
      "ses_current",
      { kind: "permission", id: "perm_1" },
      "dev_1",
      undefined,
    );
  });

  it("explicit-path permission event uses that path and never the index fallback", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      sessionProjectIndex: {
        ses_current: { projectPath: "/workspace/a", deviceId: "dev_1", title: "Workspace A" },
      },
      pendingPermissions: [],
    });
    const upsert = vi.fn();
    const { applyOpencodeEvent } = createEvents({
      currentSessionId: "ses_current",
      activeProjectPath: "/workspace/b",
      upsertPendingPermission: upsert,
    });

    applyOpencodeEvent({
      type: "permission.asked",
      permission: { id: "perm_1", deviceId: "dev_1", projectPath: "/workspace/b", sessionID: "ses_current", title: "Approve", createdAt: 1 },
    });

    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ projectPath: "/workspace/b" }));
  });

  it("explicit projectPath on envelope (not permission body) is honored when permission body has no path", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      pendingPermissions: [],
    });
    const upsert = vi.fn();
    const { applyOpencodeEvent } = createEvents({
      currentSessionId: "ses_current",
      activeProjectPath: "/workspace/b",
      upsertPendingPermission: upsert,
    });

    applyOpencodeEvent({
      type: "permission.asked",
      projectPath: "/workspace/b",
      permission: { id: "perm_1", deviceId: "dev_1", projectPath: "", sessionID: "ses_current", title: "Approve", createdAt: 1 },
    });

    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ projectPath: "/workspace/b" }));
  });

  it("pathless question event with trusted same-device cached title still invokes resolver for workspace discovery", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      sessionProjectIndex: {
        ses_current: { projectPath: "/workspace/a", deviceId: "dev_1", title: "Workspace A" },
      },
      pendingQuestions: [],
    });
    const resolvePendingSessionProject = vi.fn(() => Promise.resolve());
    const { applyOpencodeEvent } = createEvents({
      currentSessionId: "ses_current",
      activeProjectPath: "/workspace/a",
      resolvePendingSessionProject,
      upsertPendingQuestion: (question) => useWebStore.getState().upsertPendingQuestion(question),
    });

    applyOpencodeEvent({
      type: "question.asked",
      question: { id: "q_1", deviceId: "dev_1", projectPath: "", sessionID: "ses_current", questions: [{ question: "Pick", header: "H", options: [] }], createdAt: 1 },
    });

    expect(useWebStore.getState().pendingQuestions[0]?.projectPath).toBe("");
    expect(resolvePendingSessionProject).toHaveBeenCalledWith(
      "ses_current",
      { kind: "question", id: "q_1" },
      "dev_1",
      undefined,
    );
  });

  it("known-path question missing title invokes resolver with target/device/path", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      sessionProjectIndex: {
        ses_current: { projectPath: "/workspace/app", deviceId: "dev_1" },
      },
      pendingQuestions: [],
    });
    const resolvePendingSessionProject = vi.fn();
    const { applyOpencodeEvent } = createEvents({
      currentSessionId: "ses_current",
      resolvePendingSessionProject,
      resolvePendingProjectPath: () => "/workspace/app",
      upsertPendingQuestion: (question) => useWebStore.getState().upsertPendingQuestion(question),
    });

    applyOpencodeEvent({
      type: "question.asked",
      question: { id: "q_1", deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_current", questions: [{ question: "Pick", header: "H", options: [] }], createdAt: 1 },
    });

    expect(resolvePendingSessionProject).toHaveBeenCalledWith(
      "ses_current",
      { kind: "question", id: "q_1" },
      "dev_1",
      "/workspace/app",
    );
  });

  it("question: exact indexed title skips resolver", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      pendingQuestions: [],
      sessionProjectIndex: { ses_current: { projectPath: "/workspace/app", title: "Titled", deviceId: "dev_1" } },
    });
    const resolvePendingSessionProject = vi.fn();
    const { applyOpencodeEvent } = createEvents({
      currentSessionId: "ses_current",
      resolvePendingSessionProject,
      resolvePendingProjectPath: () => "/workspace/app",
      upsertPendingQuestion: (question) => useWebStore.getState().upsertPendingQuestion(question),
    });

    applyOpencodeEvent({
      type: "question.asked",
      question: { id: "q_1", deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_current", questions: [{ question: "Pick", header: "H", options: [] }], createdAt: 1 },
    });

    expect(resolvePendingSessionProject).not.toHaveBeenCalled();
  });

  it("question: same-device wrong-workspace title invokes resolver", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      pendingQuestions: [],
      sessionProjectIndex: { ses_current: { projectPath: "/workspace/other", title: "Wrong workspace", deviceId: "dev_1" } },
    });
    const resolvePendingSessionProject = vi.fn();
    const { applyOpencodeEvent } = createEvents({
      currentSessionId: "ses_current",
      resolvePendingSessionProject,
      resolvePendingProjectPath: () => "/workspace/app",
      upsertPendingQuestion: (question) => useWebStore.getState().upsertPendingQuestion(question),
    });

    applyOpencodeEvent({
      type: "question.asked",
      question: { id: "q_1", deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_current", questions: [{ question: "Pick", header: "H", options: [] }], createdAt: 1 },
    });

    expect(resolvePendingSessionProject).toHaveBeenCalledWith(
      "ses_current",
      { kind: "question", id: "q_1" },
      "dev_1",
      "/workspace/app",
    );
  });

  it("permission: same-device wrong-workspace title invokes resolver", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_current",
      pendingPermissions: [],
      sessionProjectIndex: { ses_current: { projectPath: "/workspace/other", title: "Wrong workspace", deviceId: "dev_1" } },
    });
    const resolvePendingSessionProject = vi.fn();
    const { applyOpencodeEvent } = createEvents({
      currentSessionId: "ses_current",
      resolvePendingSessionProject,
      resolvePendingProjectPath: () => "/workspace/app",
      upsertPendingPermission: (permission) => useWebStore.getState().upsertPendingPermission(permission),
    });

    applyOpencodeEvent({
      type: "permission.asked",
      permission: { id: "perm_1", deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_current", title: "Approve", createdAt: 1 },
    });

    expect(resolvePendingSessionProject).toHaveBeenCalledWith(
      "ses_current",
      { kind: "permission", id: "perm_1" },
      "dev_1",
      "/workspace/app",
    );
  });

  it("workspace B pathless event with same session ID does not call setSessionStatus attention for workspace A", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_shared",
      sessionProjectIndex: {
        ses_shared: { projectPath: "/workspace/a", deviceId: "dev_1", title: "Workspace A" },
      },
      pendingPermissions: [],
    });
    const setSessionStatus = vi.fn();
    const { applyOpencodeEvent } = createEvents({
      currentSessionId: "ses_shared",
      activeProjectPath: "/workspace/a",
      upsertPendingPermission: (permission) => useWebStore.getState().upsertPendingPermission(permission),
      setSessionStatus,
    });

    applyOpencodeEvent({
      type: "permission.asked",
      projectPath: "/workspace/b",
      permission: { id: "perm_1", deviceId: "dev_1", projectPath: "/workspace/b", sessionID: "ses_shared", title: "Approve", createdAt: 1 },
    });

    expect(setSessionStatus).not.toHaveBeenCalledWith("attention");
  });

  it("explicit workspace A event with matching session ID does call setSessionStatus attention", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_shared",
      pendingPermissions: [],
    });
    const setSessionStatus = vi.fn();
    const { applyOpencodeEvent } = createEvents({
      currentSessionId: "ses_shared",
      activeProjectPath: "/workspace/a",
      upsertPendingPermission: (permission) => useWebStore.getState().upsertPendingPermission(permission),
      setSessionStatus,
    });

    applyOpencodeEvent({
      type: "permission.asked",
      projectPath: "/workspace/a",
      permission: { id: "perm_1", deviceId: "dev_1", projectPath: "/workspace/a", sessionID: "ses_shared", title: "Approve", createdAt: 1 },
    });

    expect(setSessionStatus).toHaveBeenCalledWith("attention");
  });

  it("workspace B session.status event does not mutate selected workspace A status", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_shared",
      projectsByDeviceId: {
        dev_1: [
          { id: "proj_a", worktree: "/workspace/a" },
          { id: "proj_b", worktree: "/workspace/b" },
        ],
      },
      mainSessionIDsByProjectKey: {
        "dev_1:/workspace/a": ["ses_shared"],
        "dev_1:/workspace/b": ["ses_shared"],
      },
    });
    const setSessionStatus = vi.fn();
    const { applyOpencodeEvent } = createEvents({
      currentSessionId: "ses_shared",
      activeProjectPath: "/workspace/a",
      setSessionStatus,
    });

    applyOpencodeEvent({
      type: "session.status",
      projectPath: "/workspace/b",
      sessionID: "ses_shared",
      status: "busy",
    });

    expect(setSessionStatus).not.toHaveBeenCalledWith("busy");
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/workspace/b"]).toEqual({ ses_shared: "busy" });
    expect(useWebStore.getState().sessionRuntimeStatusByProjectKey["dev_1:/workspace/a"]).toBeUndefined();
  });

  it("workspace A session.status event does update selected workspace A status", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_shared",
      projectsByDeviceId: {
        dev_1: [{ id: "proj_a", worktree: "/workspace/a" }],
      },
      mainSessionIDsByProjectKey: {
        "dev_1:/workspace/a": ["ses_shared"],
      },
    });
    const setSessionStatus = vi.fn();
    const { applyOpencodeEvent } = createEvents({
      currentSessionId: "ses_shared",
      activeProjectPath: "/workspace/a",
      setSessionStatus,
    });

    applyOpencodeEvent({
      type: "session.status",
      projectPath: "/workspace/a",
      sessionID: "ses_shared",
      status: "busy",
    });

    expect(setSessionStatus).toHaveBeenCalledWith("busy");
  });

  it("workspace B session.idle event does not mutate selected workspace A status", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_shared",
      projectsByDeviceId: {
        dev_1: [
          { id: "proj_a", worktree: "/workspace/a" },
          { id: "proj_b", worktree: "/workspace/b" },
        ],
      },
      mainSessionIDsByProjectKey: {
        "dev_1:/workspace/a": ["ses_shared"],
        "dev_1:/workspace/b": ["ses_shared"],
      },
    });
    const setSessionStatus = vi.fn();
    const { applyOpencodeEvent } = createEvents({
      currentSessionId: "ses_shared",
      activeProjectPath: "/workspace/a",
      setSessionStatus,
    });

    applyOpencodeEvent({
      type: "session.idle",
      projectPath: "/workspace/b",
      sessionID: "ses_shared",
    });

    expect(setSessionStatus).not.toHaveBeenCalledWith("idle");
  });

  it("workspace A session.idle event does update selected workspace A status", () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "ses_shared",
      projectsByDeviceId: {
        dev_1: [{ id: "proj_a", worktree: "/workspace/a" }],
      },
      mainSessionIDsByProjectKey: {
        "dev_1:/workspace/a": ["ses_shared"],
      },
    });
    const setSessionStatus = vi.fn();
    const { applyOpencodeEvent } = createEvents({
      currentSessionId: "ses_shared",
      activeProjectPath: "/workspace/a",
      setSessionStatus,
    });

    applyOpencodeEvent({
      type: "session.idle",
      projectPath: "/workspace/a",
      sessionID: "ses_shared",
    });

    expect(setSessionStatus).toHaveBeenCalledWith("idle");
  });
});

function createEvents(options: { currentSessionId: string; activeProjectId?: string; activeProjectPath?: string; visibleSessionKeys?: string[]; scrollMessagesToEnd?: () => void; scrollMessagesToEndIfNearBottom?: () => void; setSessionStatus?: Parameters<typeof useOpencodeEvents>[0]["setSessionStatus"]; setSessionStatusDetail?: Parameters<typeof useOpencodeEvents>[0]["setSessionStatusDetail"]; setSessions?: Parameters<typeof useOpencodeEvents>[0]["setSessions"]; onInboxInteractionDiscovered?: Parameters<typeof useOpencodeEvents>[0]["onInboxInteractionDiscovered"]; upsertPendingPermission?: Parameters<typeof useOpencodeEvents>[0]["upsertPendingPermission"]; upsertPendingQuestion?: Parameters<typeof useOpencodeEvents>[0]["upsertPendingQuestion"]; removePendingPermission?: Parameters<typeof useOpencodeEvents>[0]["removePendingPermission"]; removePendingQuestion?: Parameters<typeof useOpencodeEvents>[0]["removePendingQuestion"]; notifiedPermissionIdsRef?: Parameters<typeof useOpencodeEvents>[0]["notifiedPermissionIdsRef"]; selectedDeviceIdRef?: Parameters<typeof useOpencodeEvents>[0]["selectedDeviceIdRef"]; fetchExactMessage?: Parameters<typeof useOpencodeEvents>[0]["fetchExactMessage"]; resolvePendingSessionProject?: Parameters<typeof useOpencodeEvents>[0]["resolvePendingSessionProject"]; resolvePendingProjectPath?: Parameters<typeof useOpencodeEvents>[0]["resolvePendingProjectPath"] }) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } })));
  const hook = renderHook(() => useOpencodeEvents({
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
    removePendingPermission: options.removePendingPermission || vi.fn(),
    removePendingQuestion: options.removePendingQuestion || vi.fn(),
    rememberSessionProjects: (sessions, fallbackProjectPath) => useWebStore.getState().rememberSessionProjects(sessions, fallbackProjectPath),
    resolvePendingProjectPath: options.resolvePendingProjectPath || (() => "/workspace/app"),
    resolvePendingSessionProject: options.resolvePendingSessionProject || vi.fn(),
    setMessages: (value) => useWebStore.getState().setMessages(value),
    setSessionStatus: options.setSessionStatus ?? vi.fn(),
    setSessionStatusDetail: options.setSessionStatusDetail ?? vi.fn(),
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
    fetchExactMessage: options.fetchExactMessage,
  }));
  return { ...hook.result.current, unmount: hook.unmount };
}

function seedCurrentWindow() {
  const messages = [
    { info: { id: "msg_old", createdTime: 10 }, parts: [] },
    { info: { id: "msg_tail", createdTime: 20 }, parts: [] },
  ];
  useWebStore.setState({
    selectedDeviceId: "dev_1",
    selectedSessionId: "ses_current",
    messages,
    messagesBySessionKey: { "dev_1:ses_current": messages },
  });
}

function seedEqualTimeWindow() {
  const messages = [
    { info: { id: "msg_b", createdTime: 10 }, parts: [] },
    { info: { id: "msg_d", createdTime: 10 }, parts: [] },
  ];
  useWebStore.setState({
    selectedDeviceId: "dev_1",
    selectedSessionId: "ses_current",
    messages,
    messagesBySessionKey: { "dev_1:ses_current": messages },
  });
}

function orphanPartEvent(messageID: string, delta?: string) {
  return {
    type: "message.part.updated",
    sessionID: "ses_current",
    messageID,
    partID: "part_1",
    delta,
    part: { sessionID: "ses_current", messageID, id: "part_1", type: "text" },
  };
}

function exactMessage(messageID: string, created: number, text: string, sessionID = "ses_current") {
  return {
    info: { id: messageID, sessionID, role: "assistant", time: { created } },
    parts: [{ id: "part_1", messageID, sessionID, type: "text", text }],
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function flushPromises(count = 5) {
  for (let index = 0; index < count; index += 1) await Promise.resolve();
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
