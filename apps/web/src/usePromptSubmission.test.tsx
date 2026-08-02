import { act, renderHook } from "@testing-library/react";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { opencode } from "./api";
import { usePromptSubmission } from "./usePromptSubmission";
import { useWebStore } from "./store";

vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  opencode: vi.fn(() => Promise.resolve({})),
  logFrontend: vi.fn(() => Promise.resolve()),
}));

function setup(overrides: Record<string, unknown> = {}) {
  useWebStore.setState({ selectedDeviceId: "dev-1", activeProjectPath: "/project/a" });
  return renderHook((userId: string) => usePromptSubmission({
    activeDirectory: "/project/a",
    addPendingTaskSession: vi.fn(),
    markPendingSessionActivity: vi.fn(),
    busyAction: null,
    clearPromptDraft: vi.fn(),
    currentPromptAgent: "default",
    projectPathInput: "/project/a",
    prompt: "hello",
    promptAttachments: [],
    resolveSessionTitle: () => "title",
    scrollMessagesToEnd: vi.fn(),
    selectedDeviceId: "dev-1",
    selectedSessionId: "ses-1",
    selectedSessionViewOnly: false,
    sendShortcut: "enter",
    setBusyAction: vi.fn(),
    setError: vi.fn(),
    setPromptAttachments: vi.fn(),
    setPromptDraft: vi.fn(),
    setPromptWithoutSession: vi.fn(),
    setSessionStatus: vi.fn(),
    refreshActiveProjectSessions: vi.fn(() => Promise.resolve()),
    currentUserId: userId,
    ...overrides,
  } as never), { initialProps: String(overrides.currentUserId || "user-a") });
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
