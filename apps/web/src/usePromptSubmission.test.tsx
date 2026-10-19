import { act, renderHook } from "@testing-library/react";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { listPiChatHistory, opencode, promptPiChat, uploadAttachments } from "./api";
import type { BusyAction } from "./appTypes";
import { usePromptSubmission, type UsePromptSubmissionOptions } from "./usePromptSubmission";
import { useWebStore } from "./store";

vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  opencode: vi.fn(() => Promise.resolve({})),
  promptPiChat: vi.fn(() => Promise.resolve()),
  listPiChatHistory: vi.fn(() => Promise.resolve({ messages: [], cursor: { epoch: "abcdefghijklmnop", sequence: 1 }, status: "busy" })),
  uploadAttachments: vi.fn(() => Promise.resolve({ attachments: [] })),
  logFrontend: vi.fn(() => Promise.resolve()),
}));

const defaultOptions: UsePromptSubmissionOptions = {
  activeDirectory: "/project/a",
  addPendingTaskSession: vi.fn(),
  markPendingSessionActivity: vi.fn(),
  notifyTaskCompleted: vi.fn(),
  attachmentsReady: true,
  blurPromptInput: vi.fn(),
  busyAction: null,
  clearPromptDraft: vi.fn(),
  clearPromptAttachments: undefined,
  currentPromptAgent: "plan",
  isMobileConsole: false,
  projectPathInput: "/project/a",
  prompt: "hello",
  promptAttachments: [],
  promptAttachmentToken: "test-token",
  resolveSessionTitle: () => "title",
  scrollMessagesToEnd: vi.fn(),
  selectedDeviceId: "dev-1",
  selectedPromptModel: undefined,
  selectedSession: undefined,
  selectedSessionId: "ses-1",
  selectedSessionViewOnly: false,
  sendShortcut: "enter",
  setBusyAction: vi.fn(),
  setError: vi.fn(),
  setPromptDraft: vi.fn(),
  setPromptWithoutSession: vi.fn(),
  setSessionStatus: vi.fn(),
  refreshActiveProjectSessions: undefined,
  currentUserId: "user-a",
};

function setup(overrides: Partial<UsePromptSubmissionOptions> = {}) {
  useWebStore.setState({ selectedDeviceId: "dev-1", selectedSessionId: "ses-1", activeProjectPath: "/project/a" });
  const options = { ...defaultOptions, ...overrides };
  return renderHook((userId: string) => usePromptSubmission({
    ...options,
    currentUserId: userId,
  }), { initialProps: String(overrides.currentUserId || "user-a") });
}

describe("usePromptSubmission catalog refresh", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.useRealTimers(); vi.mocked(opencode).mockReset(); });

  it("refreshes the exact device and directory immediately and once later", async () => {
    const refresh = vi.fn(() => Promise.resolve());
    const hook = setup({ refreshActiveProjectSessions: refresh });
    await act(async () => { await hook.result.current.submitPrompt(); });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith("dev-1", "/project/a");
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(refresh).toHaveBeenCalledTimes(2);
    hook.unmount();
  });

  it("does not refresh after a failed prompt and contains refresh failures", async () => {
    vi.mocked(opencode).mockRejectedValueOnce(new Error("failed"));
    const refresh = vi.fn(() => Promise.reject(new Error("refresh failed")));
    const hook = setup({ refreshActiveProjectSessions: refresh });
    await act(async () => { await hook.result.current.submitPrompt(); });
    expect(refresh).not.toHaveBeenCalled();
    vi.mocked(opencode).mockResolvedValueOnce({});
    await act(async () => { await hook.result.current.submitPrompt(); });
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(refresh).toHaveBeenCalledTimes(2);
    hook.unmount();
  });

  it("suppresses a delayed refresh after identity changes and cleans up on unmount", async () => {
    const refresh = vi.fn(() => Promise.resolve());
    const hook = setup({ refreshActiveProjectSessions: refresh });
    await act(async () => { await hook.result.current.submitPrompt(); });
    useWebStore.setState({ selectedDeviceId: "dev-2", activeProjectPath: "/project/b" });
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(refresh).toHaveBeenCalledTimes(1);
    hook.unmount();
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("does not refresh when the account changes while prompt_async is in flight", async () => {
    const response = { promise: undefined as unknown as Promise<unknown>, resolve: undefined as unknown as (value: unknown) => void };
    response.promise = new Promise((resolve) => { response.resolve = resolve; });
    vi.mocked(opencode).mockReturnValueOnce(response.promise as never);
    const refresh = vi.fn(() => Promise.resolve());
    const hook = setup({ refreshActiveProjectSessions: refresh });
    let submission: Promise<void>;
    act(() => { submission = hook.result.current.submitPrompt(); });
    hook.rerender("user-b");
    await act(async () => { response.resolve({}); await submission!; });
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(refresh).not.toHaveBeenCalled();
    hook.unmount();
  });
});

describe("usePromptSubmission mobile send key", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.useRealTimers(); vi.mocked(opencode).mockReset(); });

  function plainEnterEvent() {
    return {
      key: "Enter",
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      nativeEvent: { isComposing: false },
      preventDefault: vi.fn(),
    } as never;
  }

  it("sends on plain Enter in the mobile console even with the shift-enter shortcut", async () => {
    const hook = setup({ isMobileConsole: true, sendShortcut: "shift-enter" });
    await act(async () => { hook.result.current.handlePromptKeyDown(plainEnterEvent()); });

    expect(opencode).toHaveBeenCalledTimes(1);
    hook.unmount();
  });

  it("keeps the configured shortcut on desktop", async () => {
    const hook = setup({ isMobileConsole: false, sendShortcut: "shift-enter" });
    await act(async () => { hook.result.current.handlePromptKeyDown(plainEnterEvent()); });

    expect(opencode).not.toHaveBeenCalled();
    hook.unmount();
  });
});

describe("usePromptSubmission mobile keyboard dismissal", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(opencode).mockResolvedValue({});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(opencode).mockReset();
  });

  it("blurs the prompt input after a mobile send", async () => {
    const blurPromptInput = vi.fn();
    const hook = setup({ isMobileConsole: true, blurPromptInput });
    await act(async () => { await hook.result.current.submitPrompt(); });

    expect(opencode).toHaveBeenCalledTimes(1);
    expect(blurPromptInput).toHaveBeenCalledTimes(1);
    hook.unmount();
  });

  it("keeps focus on desktop", async () => {
    const blurPromptInput = vi.fn();
    const hook = setup({ isMobileConsole: false, blurPromptInput });
    await act(async () => { await hook.result.current.submitPrompt(); });

    expect(opencode).toHaveBeenCalledTimes(1);
    expect(blurPromptInput).not.toHaveBeenCalled();
    hook.unmount();
  });

  it("does not blur an empty mobile prompt", async () => {
    const blurPromptInput = vi.fn();
    const hook = setup({ isMobileConsole: true, blurPromptInput, prompt: "" });
    await act(async () => { await hook.result.current.submitPrompt(); });

    expect(opencode).not.toHaveBeenCalled();
    expect(blurPromptInput).not.toHaveBeenCalled();
    hook.unmount();
  });
});

describe("usePromptSubmission readiness guard", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.useRealTimers(); vi.mocked(opencode).mockReset(); });

  it("does not submit when attachmentsReady is false", async () => {
    const hook = setup({ attachmentsReady: false });
    await act(async () => { await hook.result.current.submitPrompt(); });
    expect(vi.mocked(opencode)).not.toHaveBeenCalled();
    hook.unmount();
  });

  it("submits when attachmentsReady is true", async () => {
    const hook = setup({ attachmentsReady: true });
    await act(async () => { await hook.result.current.submitPrompt(); });
    expect(vi.mocked(opencode)).toHaveBeenCalledTimes(1);
    hook.unmount();
  });
});

describe("usePromptSubmission Pi chat", () => {
  beforeEach(() => {
    useWebStore.setState({ pendingTaskSessionIds: [], pendingTaskSessions: {} });
    vi.mocked(listPiChatHistory).mockReset().mockResolvedValue({ messages: [], cursor: { epoch: "abcdefghijklmnop", sequence: 1 }, status: "busy" });
  });
  afterEach(() => { vi.mocked(promptPiChat).mockReset(); });

  it("sends Pi prompts without using the OpenCode prompt API", async () => {
    const addPendingTaskSession = vi.fn();
    const markPendingSessionActivity = vi.fn();
    const hook = setup({ addPendingTaskSession, markPendingSessionActivity, selectedSessionId: "pis_1" });
    await act(async () => { await hook.result.current.submitPrompt(); });

    expect(promptPiChat).toHaveBeenCalledWith("dev-1", "pis_1", "hello");
    expect(opencode).not.toHaveBeenCalled();
    expect(addPendingTaskSession).toHaveBeenCalledWith("pis_1", expect.objectContaining({ deviceId: "dev-1" }));
    expect(markPendingSessionActivity).toHaveBeenCalledWith("pis_1");
    hook.unmount();
  });

  it("marks Pi busy before prompt acceptance so the idle baseline cannot flash", async () => {
    let resolvePrompt!: () => void;
    vi.mocked(promptPiChat).mockReturnValue(new Promise<void>((resolve) => { resolvePrompt = resolve; }));
    const setSessionStatus = vi.fn();
    const hook = setup({
      activeDirectory: "pi-project:proj_a",
      projectPathInput: "pi-project:proj_a",
      selectedSessionId: "pis_1",
      setSessionStatus,
    });
    useWebStore.setState({ selectedSessionId: "pis_1", activeProjectPath: "pi-project:proj_a" });

    let submission!: Promise<void>;
    act(() => { submission = hook.result.current.submitPrompt(); });
    expect(setSessionStatus).toHaveBeenCalledWith("busy");
    expect(useWebStore.getState().piFallbackRuntimeStatusByProjectKey["dev-1:pi-project:proj_a"]).toEqual({ pis_1: "busy" });

    await act(async () => { resolvePrompt(); await submission; });
    hook.unmount();
  });

  it("marks Pi tasks before prompt acceptance and removes failed submissions", async () => {
    let rejectPrompt!: (error: Error) => void;
    vi.mocked(promptPiChat).mockReturnValue(new Promise((_, reject) => { rejectPrompt = reject; }));
    const addPendingTaskSession = vi.fn((sessionId: string, task: { title?: string; projectPath?: string; deviceId?: string }) =>
      useWebStore.getState().addPendingTaskSession(sessionId, task));
    const hook = setup({ addPendingTaskSession, selectedSessionId: "pis_1" });
    let submission!: Promise<void>;
    act(() => { submission = hook.result.current.submitPrompt(); });

    expect(useWebStore.getState().pendingTaskSessionIds).toContain("pis_1");
    await act(async () => { rejectPrompt(new Error("failed")); await submission; });
    expect(useWebStore.getState().pendingTaskSessionIds).not.toContain("pis_1");
    hook.unmount();
  });

  it("does not resubmit while the Pi task is already pending", async () => {
    useWebStore.getState().addPendingTaskSession("pis_1", { deviceId: "dev-1", projectPath: "/project/a" });
    const hook = setup({ selectedSessionId: "pis_1" });
    await act(async () => { await hook.result.current.submitPrompt(); });

    expect(promptPiChat).not.toHaveBeenCalled();
    hook.unmount();
  });

  it("reconciles completion immediately after Pi accepts the prompt", async () => {
    vi.mocked(listPiChatHistory).mockResolvedValueOnce({ messages: [], cursor: { epoch: "abcdefghijklmnop", sequence: 2 }, status: "idle" });
    const notifyTaskCompleted = vi.fn();
    const hook = setup({ notifyTaskCompleted, selectedSessionId: "pis_1" });
    await act(async () => { await hook.result.current.submitPrompt(); });
    await act(async () => { await Promise.resolve(); });

    expect(notifyTaskCompleted).toHaveBeenCalledWith("pis_1");
    hook.unmount();
  });

  it("keeps later submissions blocked until acceptance history establishes a generation", async () => {
    let resolveHistory!: (history: Awaited<ReturnType<typeof listPiChatHistory>>) => void;
    vi.mocked(listPiChatHistory).mockReturnValue(new Promise((resolve) => { resolveHistory = resolve; }));
    const addPendingTaskSession = vi.fn((sessionId: string, task: { title?: string; projectPath?: string; deviceId?: string }) =>
      useWebStore.getState().addPendingTaskSession(sessionId, task));
    const notifyTaskCompleted = vi.fn((sessionId: string) => useWebStore.getState().removePendingTaskSession(sessionId));
    const hook = setup({ addPendingTaskSession, notifyTaskCompleted, selectedSessionId: "pis_1" });
    await act(async () => { await hook.result.current.submitPrompt(); });
    await act(async () => { await hook.result.current.submitPrompt(); });
    expect(promptPiChat).toHaveBeenCalledTimes(1);

    await act(() => resolveHistory({ messages: [], cursor: { epoch: "abcdefghijklmnop", sequence: 2 }, status: "idle" }));
    expect(notifyTaskCompleted).toHaveBeenCalledWith("pis_1");
    expect(useWebStore.getState().pendingTaskSessionIds).not.toContain("pis_1");
    hook.unmount();
  });

  it("does not wait for attachment storage readiness", async () => {
    const hook = setup({ attachmentsReady: false, selectedSessionId: "pis_1" });
    await act(async () => { await hook.result.current.submitPrompt(); });

    expect(promptPiChat).toHaveBeenCalledWith("dev-1", "pis_1", "hello");
    hook.unmount();
  });

  it("does not submit while a Pi model change is pending", async () => {
    const hook = setup({ piModelChangePending: true, selectedSessionId: "pis_1" });
    await act(async () => { await hook.result.current.submitPrompt(); });

    expect(promptPiChat).not.toHaveBeenCalled();
    expect(opencode).not.toHaveBeenCalled();
    hook.unmount();
  });

  it("sends with the keyboard shortcut before attachment storage is ready", async () => {
    const hook = setup({ attachmentsReady: false, selectedSessionId: "pis_1" });
    await act(async () => {
      hook.result.current.handlePromptKeyDown({
        key: "Enter",
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        nativeEvent: { isComposing: false },
        preventDefault: vi.fn(),
      } as never);
    });

    expect(promptPiChat).toHaveBeenCalledWith("dev-1", "pis_1", "hello");
    hook.unmount();
  });

  it("ignores stale attachment drafts", async () => {
    vi.mocked(uploadAttachments).mockClear();
    const clearPromptAttachments = vi.fn(() => Promise.resolve(true));
    const hook = setup({
      attachmentsReady: false,
      clearPromptAttachments,
      promptAttachments: [new File(["image"], "stale.png", { type: "image/png" })],
      selectedSessionId: "pis_1",
    });
    await act(async () => { await hook.result.current.submitPrompt(); });

    expect(promptPiChat).toHaveBeenCalledWith("dev-1", "pis_1", "hello");
    expect(uploadAttachments).not.toHaveBeenCalled();
    expect(clearPromptAttachments).not.toHaveBeenCalled();
    hook.unmount();
  });
});

describe("usePromptSubmission text logical draft", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.useRealTimers(); vi.mocked(opencode).mockReset(); });

  it("clears prompt draft only if current text matches submitted text", async () => {
    const clearPromptDraft = vi.fn();
    useWebStore.setState({ promptDraftBySessionId: { "ses-1": "hello" } });
    const hook = setup({ clearPromptDraft });
    await act(async () => { await hook.result.current.submitPrompt(); });
    expect(clearPromptDraft).toHaveBeenCalledWith("ses-1");
    hook.unmount();
  });

  it("does not clear prompt draft if user edited text after submit", async () => {
    const clearPromptDraft = vi.fn();
    useWebStore.setState({ promptDraftBySessionId: { "ses-1": "hello" } });
    const hook = setup({ clearPromptDraft, prompt: "hello" });
    useWebStore.setState({ promptDraftBySessionId: { "ses-1": "hello world" } });
    await act(async () => { await hook.result.current.submitPrompt(); });
    expect(clearPromptDraft).not.toHaveBeenCalled();
    hook.unmount();
  });

  it("does not clear draft when text changed away and back to same value during submit", async () => {
    const clearPromptDraft = vi.fn();
    useWebStore.setState({ promptDraftBySessionId: { "ses-1": "hello" } });
    const { result, rerender } = renderHook((prompt: string) => usePromptSubmission({
      ...defaultOptions,
      prompt,
      clearPromptDraft,
      currentUserId: "user-a",
    }), { initialProps: "hello" });

    let submission: Promise<void>;
    act(() => { submission = result.current.submitPrompt(); });
    rerender("hello world");
    rerender("hello");
    await act(async () => { await submission!; });
    expect(clearPromptDraft).not.toHaveBeenCalled();
  });

  it("still clears draft A after switching to session B if A was not edited", async () => {
    const clearPromptDraft = vi.fn();
    useWebStore.setState({
      promptDraftBySessionId: { "ses-1": "hello", "ses-2": "other draft" },
    });
    const { result, rerender } = renderHook((sessionId: string) => usePromptSubmission({
      ...defaultOptions,
      selectedSessionId: sessionId,
      clearPromptDraft,
      currentUserId: "user-a",
      prompt: "hello",
    }), { initialProps: "ses-1" });

    let submission: Promise<void>;
    act(() => { submission = result.current.submitPrompt(); });
    useWebStore.setState({ selectedSessionId: "ses-2" });
    rerender("ses-2");
    await act(async () => { await submission!; });
    // A's draft clears (per-session revision + raw-value guard) even though the
    // user navigated to B while prompt_async was in flight.
    expect(clearPromptDraft).toHaveBeenCalledWith("ses-1");
    // B's text draft is not touched.
    expect(useWebStore.getState().promptDraftBySessionId["ses-2"]).toBe("other draft");
  });
});

describe("usePromptSubmission A->B session switch during send", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.useRealTimers(); vi.mocked(opencode).mockReset(); vi.mocked(uploadAttachments).mockReset(); });

  it("only scrolls and sets session status busy if still on session A after prompt_async", async () => {
    const response = { promise: undefined as unknown as Promise<unknown>, resolve: undefined as unknown as (value: unknown) => void };
    response.promise = new Promise((resolve) => { response.resolve = resolve; });
    vi.mocked(opencode).mockReturnValueOnce(response.promise as never);
    const scrollMessagesToEnd = vi.fn();
    const setSessionStatus = vi.fn();
    const addPendingTaskSession = vi.fn();
    const { result, rerender } = renderHook((sessionId: string) => usePromptSubmission({
      ...defaultOptions,
      selectedSessionId: sessionId,
      scrollMessagesToEnd,
      setSessionStatus,
      addPendingTaskSession,
      currentUserId: "user-a",
    }), { initialProps: "ses-1" });

    let submission: Promise<void>;
    act(() => { submission = result.current.submitPrompt(); });
    useWebStore.setState({ selectedSessionId: "ses-2" });
    rerender("ses-2");
    await act(async () => { response.resolve({}); await submission!; });

    // Session A is still marked pending/active in the catalog.
    expect(addPendingTaskSession).toHaveBeenCalledWith("ses-1", expect.anything());
    // But UI-facing scroll + session-status updates are NOT applied to B.
    expect(scrollMessagesToEnd).not.toHaveBeenCalled();
    expect(setSessionStatus).not.toHaveBeenCalled();
  });
});

describe("usePromptSubmission account transition", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.useRealTimers(); vi.mocked(opencode).mockReset(); vi.mocked(uploadAttachments).mockReset(); });

  it("does not issue prompt_async if user changed after attachment upload", async () => {
    const file = new File([new Blob([new Uint8Array(1000)], { type: "image/png" })], "a.png", { type: "image/png" });
    const hook = setup({ promptAttachments: [file], prompt: "" });
    let submission: Promise<void>;
    act(() => { submission = hook.result.current.submitPrompt(); });
    hook.rerender("user-b");
    await act(async () => { await submission!; });
    expect(vi.mocked(opencode)).not.toHaveBeenCalled();
    hook.unmount();
  });

  it("does not repopulate pending or clear drafts when user changed during prompt_async", async () => {
    const response = { promise: undefined as unknown as Promise<unknown>, resolve: undefined as unknown as (value: unknown) => void };
    response.promise = new Promise((resolve) => { response.resolve = resolve; });
    vi.mocked(opencode).mockReturnValueOnce(response.promise as never);
    const addPendingTaskSession = vi.fn();
    const setSessionStatus = vi.fn();
    const clearPromptAttachments = vi.fn(() => Promise.resolve(true));
    const hook = setup({ addPendingTaskSession, setSessionStatus, clearPromptAttachments });
    let submission: Promise<void>;
    act(() => { submission = hook.result.current.submitPrompt(); });
    hook.rerender("user-b");
    await act(async () => { response.resolve({}); await submission!; });
    expect(addPendingTaskSession).not.toHaveBeenCalled();
    expect(clearPromptAttachments).not.toHaveBeenCalled();
    hook.unmount();
  });
});

describe("usePromptSubmission text-only send", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.useRealTimers(); vi.mocked(opencode).mockReset(); vi.mocked(uploadAttachments).mockReset(); });

  it("does not call clearPromptAttachments on text-only send", async () => {
    const clearPromptAttachments = vi.fn(() => Promise.resolve(true));
    const hook = setup({ clearPromptAttachments, promptAttachments: [] });
    await act(async () => { await hook.result.current.submitPrompt(); });
    expect(clearPromptAttachments).not.toHaveBeenCalled();
    hook.unmount();
  });

  it("does call clearPromptAttachments when files were attached", async () => {
    const file = new File([new Blob([new Uint8Array(1000)], { type: "image/png" })], "a.png", { type: "image/png" });
    const clearPromptAttachments = vi.fn(() => Promise.resolve(true));
    const hook = setup({ clearPromptAttachments, promptAttachments: [file], promptAttachmentToken: "tok" });
    await act(async () => { await hook.result.current.submitPrompt(); });
    expect(clearPromptAttachments).toHaveBeenCalledTimes(1);
    hook.unmount();
  });

  it("does not report a durable-clear error when switching A to B after a text-only send", async () => {
    const clearPromptAttachments = vi.fn(() => Promise.resolve(true));
    const { result, rerender } = renderHook((sessionId: string) => usePromptSubmission({
      ...defaultOptions,
      selectedSessionId: sessionId,
      clearPromptAttachments,
      promptAttachments: [],
      currentUserId: "user-a",
    }), { initialProps: "ses-1" });

    let submission: Promise<void>;
    act(() => { submission = result.current.submitPrompt(); });
    useWebStore.setState({ selectedSessionId: "ses-2" });
    rerender("ses-2");
    await act(async () => { await submission!; });
    expect(clearPromptAttachments).not.toHaveBeenCalled();
  });
});

describe("usePromptSubmission identity switch during error", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.useRealTimers(); vi.mocked(opencode).mockReset(); vi.mocked(uploadAttachments).mockReset(); });

  it("does not show error on B when A's prompt_async fails after identity switch", async () => {
    const setError = vi.fn();
    const setBusyAction = vi.fn();
    const response = { promise: undefined as unknown as Promise<unknown>, resolve: undefined as unknown as (value: unknown) => void };
    response.promise = new Promise((_resolve, reject) => { response.resolve = reject as never; });
    vi.mocked(opencode).mockReturnValueOnce(response.promise as never);
    const { result, rerender } = renderHook((sessionId: string) => usePromptSubmission({
      ...defaultOptions,
      selectedSessionId: sessionId,
      setError,
      setBusyAction,
      currentUserId: "user-a",
    }), { initialProps: "ses-1" });

    let submission: Promise<void>;
    act(() => { submission = result.current.submitPrompt(); });
    useWebStore.setState({ selectedSessionId: "ses-2" });
    rerender("ses-2");
    await act(async () => { try { response.resolve(new Error("fail")); } catch {} await submission!.catch(() => {}); });
    expect(setError).toHaveBeenCalledTimes(1);
    expect(setError).toHaveBeenCalledWith("");
    const busyCalls = setBusyAction.mock.calls.map((c) => c[0]);
    expect(busyCalls).toContain("sendPrompt");
    expect(busyCalls).toContain(null);
  });

  it("clears busyAction in the finally when requestDirectory came from projectPathInput fallback", async () => {
    // The identity guard for busy clearing is user/device/session only; the
    // directory check is reserved for project-refresh. When requestDirectory
    // is supplied by the projectPathInput fallback (activeDirectory empty,
    // activeProjectPath not yet set), busyAction MUST still clear so the UI
    // does not get stuck on a spinner after a successful send.
    const setBusyAction = vi.fn();
    const hook = setup({
      activeDirectory: "",
      projectPathInput: "/fallback/project",
      setBusyAction,
    });
    await act(async () => { await hook.result.current.submitPrompt(); });
    const busyCalls = setBusyAction.mock.calls.map((c) => c[0]);
    expect(busyCalls).toContain("sendPrompt");
    expect(busyCalls).toContain(null);
    hook.unmount();
  });
});

describe("usePromptSubmission submission generation busy guard", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.useRealTimers(); vi.mocked(opencode).mockReset(); vi.mocked(uploadAttachments).mockReset(); });

  it("clears busy when A succeeds after switch (no newer submission)", async () => {
    const setBusyAction = vi.fn();
    const { result, rerender } = renderHook((sessionId: string) => usePromptSubmission({
      ...defaultOptions,
      selectedSessionId: sessionId,
      setBusyAction,
      currentUserId: "user-a",
    }), { initialProps: "ses-1" });

    let submission: Promise<void>;
    act(() => { submission = result.current.submitPrompt(); });
    useWebStore.setState({ selectedSessionId: "ses-2" });
    rerender("ses-2");
    await act(async () => { await submission!; });

    const busyCalls = setBusyAction.mock.calls.map((c) => c[0]);
    expect(busyCalls).toContain("sendPrompt");
    expect(busyCalls).toContain(null);
  });

  it("clears busy when A fails after switch (no newer submission)", async () => {
    const setBusyAction = vi.fn();
    const setError = vi.fn();
    const response = { promise: undefined as unknown as Promise<unknown>, resolve: undefined as unknown as (value: unknown) => void };
    response.promise = new Promise((_resolve, reject) => { response.resolve = reject as never; });
    vi.mocked(opencode).mockReturnValueOnce(response.promise as never);
    const { result, rerender } = renderHook((sessionId: string) => usePromptSubmission({
      ...defaultOptions,
      selectedSessionId: sessionId,
      setBusyAction,
      setError,
      currentUserId: "user-a",
    }), { initialProps: "ses-1" });

    let submission: Promise<void>;
    act(() => { submission = result.current.submitPrompt(); });
    useWebStore.setState({ selectedSessionId: "ses-2" });
    rerender("ses-2");
    await act(async () => { try { response.resolve(new Error("fail")); } catch {} await submission!.catch(() => {}); });

    const busyCalls = setBusyAction.mock.calls.map((c) => c[0]);
    expect(busyCalls).toContain("sendPrompt");
    expect(busyCalls).toContain(null);
    expect(setError).toHaveBeenCalledTimes(1);
    expect(setError).toHaveBeenCalledWith("");
  });

  it("A finally does NOT clear busy when B starts a newer submission", async () => {
    const responseA = { promise: undefined as unknown as Promise<unknown>, resolve: undefined as unknown as (value: unknown) => void };
    responseA.promise = new Promise((resolve) => { responseA.resolve = resolve; });
    const responseB = { promise: undefined as unknown as Promise<unknown>, resolve: undefined as unknown as (value: unknown) => void };
    responseB.promise = new Promise((resolve) => { responseB.resolve = resolve; });
    vi.mocked(opencode).mockReturnValueOnce(responseA.promise as never);

    const setBusyAction = vi.fn();
    const { result, rerender } = renderHook((sessionId: string) => usePromptSubmission({
      ...defaultOptions,
      selectedSessionId: sessionId,
      setBusyAction,
      currentUserId: "user-a",
    }), { initialProps: "ses-1" });

    let submissionA: Promise<void>;
    act(() => { submissionA = result.current.submitPrompt(); });

    useWebStore.setState({ selectedSessionId: "ses-2" });
    rerender("ses-2");

    vi.mocked(opencode).mockReturnValueOnce(responseB.promise as never);
    let submissionB: Promise<void>;
    act(() => { submissionB = result.current.submitPrompt(); });

    await act(async () => { responseA.resolve({}); await submissionA!; });

    const busyCallsAfterA = setBusyAction.mock.calls.map((c) => c[0]);
    const nullCountAfterA = busyCallsAfterA.filter((v) => v === null).length;
    expect(nullCountAfterA).toBe(0);

    await act(async () => { responseB.resolve({}); await submissionB!; });

    const busyCallsAfterB = setBusyAction.mock.calls.map((c) => c[0]);
    expect(busyCallsAfterB).toContain(null);
  });

  it("does NOT clear busy when another hook has taken over the spinner with a non-prompt action", async () => {
    const response = { promise: undefined as unknown as Promise<unknown>, resolve: undefined as unknown as (value: unknown) => void };
    response.promise = new Promise((resolve) => { response.resolve = resolve; });
    vi.mocked(opencode).mockReturnValueOnce(response.promise as never);

    const setBusyAction = vi.fn();
    const { result, rerender } = renderHook((busy: BusyAction | null) => usePromptSubmission({
      ...defaultOptions,
      busyAction: busy,
      setBusyAction,
      currentUserId: "user-a",
    }), { initialProps: null as BusyAction | null });

    let submission: Promise<void>;
    act(() => { submission = result.current.submitPrompt(); });
    // Simulate another hook (e.g. createSession) taking over the spinner:
    // the busyAction prop becomes "createSession", and the useEffect in
    // usePromptSubmission drops its ownership claim.
    rerender("createSession");
    await act(async () => { response.resolve({}); await submission!; });

    const busyCalls = setBusyAction.mock.calls.map((c) => c[0]);
    // setBusyAction was called once ("sendPrompt" by the prompt itself).
    // It was NOT called with null because the prompt's finally block saw
    // that ownership had been transferred to another hook.
    expect(busyCalls).toEqual(["sendPrompt"]);
    expect(busyCalls).not.toContain(null);
  });

  it("does NOT clear another hook's busy after a user switch (reverse overlap)", async () => {
    const response = { promise: undefined as unknown as Promise<unknown>, resolve: undefined as unknown as (value: unknown) => void };
    response.promise = new Promise((resolve) => { response.resolve = resolve; });
    vi.mocked(opencode).mockReturnValueOnce(response.promise as never);

    const setBusyAction = vi.fn();
    const { result, rerender } = renderHook(({ busy, userId }: { busy: BusyAction | null; userId: string }) => usePromptSubmission({
      ...defaultOptions,
      busyAction: busy,
      setBusyAction,
      currentUserId: userId,
    }), { initialProps: { busy: null as BusyAction | null, userId: "user-a" } });

    let submission: Promise<void>;
    act(() => { submission = result.current.submitPrompt(); });
    // Simulate user switch + another hook owning the spinner: the cleanup
    // effect on user change also drops ownership, so the prompt's finally
    // never touches the other hook's busy state.
    rerender({ busy: "createSession", userId: "user-b" });
    await act(async () => { response.resolve({}); await submission!; });

    const busyCalls = setBusyAction.mock.calls.map((c) => c[0]);
    expect(busyCalls).toEqual(["sendPrompt"]);
    expect(busyCalls).not.toContain(null);
  });

  it("cleanup failure shows error only when identity is still current", async () => {
    const setError = vi.fn();
    const clearPromptAttachments = vi.fn(() => Promise.resolve(false));
    const { result, rerender } = renderHook((sessionId: string) => usePromptSubmission({
      ...defaultOptions,
      selectedSessionId: sessionId,
      setError,
      clearPromptAttachments,
      promptAttachments: [new File([new Blob([new Uint8Array(1000)], { type: "image/png" })], "a.png", { type: "image/png" })],
      promptAttachmentToken: "tok",
      currentUserId: "user-a",
    }), { initialProps: "ses-1" });

    let submission: Promise<void>;
    act(() => { submission = result.current.submitPrompt(); });
    useWebStore.setState({ selectedSessionId: "ses-2" });
    rerender("ses-2");
    await act(async () => { await submission!; });

    const errorCalls = setError.mock.calls.map((c) => c[0]);
    expect(errorCalls).not.toContain("Could not clear saved attachments after send");
  });

  it("cleanup failure shows error when identity is still current", async () => {
    const setError = vi.fn();
    const clearPromptAttachments = vi.fn(() => Promise.resolve(false));
    const hook = setup({
      setError,
      clearPromptAttachments,
      promptAttachments: [new File([new Blob([new Uint8Array(1000)], { type: "image/png" })], "a.png", { type: "image/png" })],
      promptAttachmentToken: "tok",
    });
    await act(async () => { await hook.result.current.submitPrompt(); });
    const errorCalls = setError.mock.calls.map((c) => c[0]);
    expect(errorCalls).toContain("Could not clear saved attachments after send");
    hook.unmount();
  });
});
