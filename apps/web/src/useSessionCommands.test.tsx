import { renderHook, act, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useSessionCommands } from "./useSessionCommands";
import { useWebStore } from "./store";
import { cancelPiChat, createPiSession, opencode, regeneratePiSessionName, setPiModel } from "./api";

vi.mock("./api", async () => ({ ...await vi.importActual<typeof import("./api")>("./api"), cancelPiChat: vi.fn(), createPiSession: vi.fn(), opencode: vi.fn(), regeneratePiSessionName: vi.fn(), setPiModel: vi.fn() }));
const mockedOpencode = vi.mocked(opencode);
const mockedCancelPiChat = vi.mocked(cancelPiChat);
const mockedCreatePiSession = vi.mocked(createPiSession);
const mockedRegeneratePiSessionName = vi.mocked(regeneratePiSessionName);
const mockedSetPiModel = vi.mocked(setPiModel);

const source = { id: "ses_1", title: "Old", directory: "/repo" };
const other = { id: "ses_2", title: "Other", directory: "/repo" };

function baseOptions() {
  const state = useWebStore.getState();
  return {
    activeDirectory: "/active", currentUserId: "usr_1",
    addNotificationHistory: vi.fn(), busyAction: null, canCreateSession: true, isMobileConsole: false,
    createNotification: vi.fn(async () => {}), deviceName: "dev name",
    loadSessions: vi.fn(async () => {}), promptWithoutSession: "", projectPathInput: "/input",
    refreshModelLimits: vi.fn(async () => {}), refreshProjectsAndResources: vi.fn(async () => {}), refreshSelectedSessionStatus: vi.fn(async () => {}),
    rememberSessionProjects: state.rememberSessionProjects, selectedDeviceId: "dev_1", selectedSessionId: "ses_1", selectedSessionViewOnly: false, sessionStatus: "idle",
    sessions: [source, other], setBusyAction: vi.fn(), setError: vi.fn(), setOlderMessagesAvailable: vi.fn(),
    setProjectSessionCache: state.setProjectSessionCache, setPromptDraft: vi.fn(), setPromptWithoutSession: vi.fn(), bindSelectedSession: state.bindSelectedSession,
    setSelectedSessionModel: vi.fn(), setSessionStatus: vi.fn(), setSessions: state.setSessions, statusRequestDirectory: () => "/status",
  };
}

describe("useSessionCommands regenerateSessionTitle", () => {
  beforeEach(() => { useWebStore.getState().resetWorkspaceState(); mockedOpencode.mockReset(); });

  it("updates the current and project session caches", async () => {
    useWebStore.getState().setSessions([source, other]);
    useWebStore.getState().setSelectedDeviceId("dev_1");
    useWebStore.getState().setActiveProjectPath("/repo");
    const options = baseOptions();
    const { result } = renderHook(() => useSessionCommands(options));
    mockedOpencode.mockResolvedValue({ id: "ses_1", title: "New", directory: "/repo" } as never);
    await act(async () => { await result.current.regenerateSessionTitle(source); });
    expect(mockedOpencode).toHaveBeenCalledWith("dev_1", { method: "POST", path: "/session/ses_1/title/regenerate", projectPath: "/repo" });
    expect(useWebStore.getState().sessions.map((s) => s.id)).toEqual(["ses_1", "ses_2"]);
    expect(useWebStore.getState().sessions[0].title).toBe("New");
    expect(useWebStore.getState().sessionsByProjectKey["dev_1:/repo"][0].title).toBe("New");
    expect(useWebStore.getState().sessionProjectIndex.ses_1.title).toBe("New");
    expect(result.current.regeneratingSessionIds.size).toBe(0);
  });

  it("keeps the old title on failure", async () => {
    useWebStore.getState().setSessions([source]);
    useWebStore.getState().setSelectedDeviceId("dev_1");
    useWebStore.getState().setActiveProjectPath("/repo");
    const options = baseOptions();
    const { result } = renderHook(() => useSessionCommands(options));
    mockedOpencode.mockRejectedValue(new Error("failed"));
    await act(async () => { await result.current.regenerateSessionTitle(source); });
    expect(useWebStore.getState().sessions[0].title).toBe("Old");
    expect(options.setError).toHaveBeenCalled();
  });

  it("prevents same-session reentry and permits concurrent sessions", async () => {
    useWebStore.getState().setSessions([source, other]);
    useWebStore.getState().setSelectedDeviceId("dev_1");
    useWebStore.getState().setActiveProjectPath("/repo");
    let resolveOne!: (value: unknown) => void; let resolveTwo!: (value: unknown) => void;
    mockedOpencode.mockImplementation((_, request) => new Promise((resolve) => (request.path.endsWith("ses_1/title/regenerate") ? resolveOne = resolve : resolveTwo = resolve)) as never);
    const options = baseOptions();
    const { result } = renderHook(() => useSessionCommands(options));
    let firstPromise!: Promise<void>; let duplicatePromise!: Promise<void>; let secondPromise!: Promise<void>;
    await act(async () => { firstPromise = result.current.regenerateSessionTitle(source); duplicatePromise = result.current.regenerateSessionTitle(source); secondPromise = result.current.regenerateSessionTitle(other); });
    expect(mockedOpencode).toHaveBeenCalledTimes(2);
    await act(async () => { resolveTwo({ id: "ses_2", title: "Two", directory: "/repo" }); });
    await secondPromise;
    expect(useWebStore.getState().sessions.find((s) => s.id === "ses_2")?.title).toBe("Two");
    await act(async () => { resolveOne({ id: "ses_1", title: "One", directory: "/repo" }); });
    await firstPromise;
    await duplicatePromise;
    expect(useWebStore.getState().sessions.find((s) => s.id === "ses_1")?.title).toBe("One");
  });

  it("does not overwrite the active project when the request completes after switching context", async () => {
    useWebStore.getState().setSessions([source]);
    useWebStore.getState().setSelectedDeviceId("dev_1");
    useWebStore.getState().setActiveProjectPath("/repo");
    useWebStore.getState().setProjectSessionCache("dev_1:/repo", [source], "ses_1", false);
    let resolve!: (value: unknown) => void;
    mockedOpencode.mockImplementation(() => new Promise((complete) => { resolve = complete; }) as never);
    const options = baseOptions();
    const { result } = renderHook(() => useSessionCommands(options));
    let request!: Promise<void>;
    await act(async () => { request = result.current.regenerateSessionTitle(source); });
    useWebStore.getState().setSelectedDeviceId("dev_2");
    useWebStore.getState().setActiveProjectPath("/other");
    useWebStore.getState().setSessions([{ id: "ses_other", title: "Other project", directory: "/other" }]);
    await act(async () => { resolve({ id: "ses_1", title: "Updated old", directory: "/repo" }); });
    await request;
    expect(useWebStore.getState().sessions[0].title).toBe("Other project");
    expect(useWebStore.getState().sessionsByProjectKey["dev_1:/repo"][0].title).toBe("Updated old");
  });
});

describe("useSessionCommands restartCurrentServe", () => {
  beforeEach(() => { useWebStore.getState().resetWorkspaceState(); mockedOpencode.mockReset(); });

  it("sends a pathless restart request, notifies the device, and refreshes the current project", async () => {
    useWebStore.getState().setSelectedDeviceId("dev_1");
    useWebStore.getState().setActiveProjectPath("/repo");
    const options = { ...baseOptions(), activeDirectory: "/repo" };
    mockedOpencode.mockResolvedValue({ serveRoot: "/repo", restarted: true } as never);
    const { result } = renderHook(() => useSessionCommands(options));
    await act(async () => { await result.current.restartCurrentServe(); });
    expect(mockedOpencode).toHaveBeenCalledWith("dev_1", { method: "POST", path: "/cm/restart" });
    expect(options.createNotification).toHaveBeenCalledWith(expect.objectContaining({
      sourceKey: expect.stringMatching(/^restart:dev_1:/),
      title: "opencode serve restarted",
      message: "dev name",
      target: { deviceId: "dev_1" },
    }));
    expect(options.refreshProjectsAndResources).toHaveBeenCalled();
    expect(options.loadSessions).toHaveBeenCalledWith("/repo", { force: true });
    expect(options.refreshModelLimits).toHaveBeenCalledWith("/repo");
  });

  it("restarts with no active project and skips project-scoped refresh", async () => {
    useWebStore.getState().setSelectedDeviceId("dev_1");
    useWebStore.getState().setActiveProjectPath("");
    const options = { ...baseOptions(), activeDirectory: "", projectPathInput: "" };
    mockedOpencode.mockResolvedValue({ serveRoot: "/repo", restarted: true } as never);
    const { result } = renderHook(() => useSessionCommands(options));
    await act(async () => { await result.current.restartCurrentServe(); });
    expect(mockedOpencode).toHaveBeenCalledWith("dev_1", { method: "POST", path: "/cm/restart" });
    expect(options.refreshProjectsAndResources).toHaveBeenCalled();
    expect(options.loadSessions).not.toHaveBeenCalled();
    expect(options.refreshModelLimits).not.toHaveBeenCalled();
  });

  it("does not rebind a stale project when the device context changes during restart", async () => {
    useWebStore.getState().setSelectedDeviceId("dev_1");
    useWebStore.getState().setActiveProjectPath("/repo");
    let resolve!: (value: unknown) => void;
    mockedOpencode.mockImplementation(() => new Promise((complete) => { resolve = complete; }) as never);
    const options = { ...baseOptions(), activeDirectory: "/repo" };
    const { result } = renderHook(() => useSessionCommands(options));
    let request!: Promise<void>;
    await act(async () => { request = result.current.restartCurrentServe(); });
    useWebStore.getState().setSelectedDeviceId("dev_2");
    useWebStore.getState().setActiveProjectPath("/other");
    await act(async () => { resolve({ restarted: true }); });
    await request;
    expect(mockedOpencode).toHaveBeenCalledWith("dev_1", { method: "POST", path: "/cm/restart" });
    expect(options.refreshProjectsAndResources).toHaveBeenCalled();
    expect(options.loadSessions).not.toHaveBeenCalled();
    expect(options.refreshModelLimits).not.toHaveBeenCalled();
  });

  it("reports failure with a pathless log entry", async () => {
    useWebStore.getState().setSelectedDeviceId("dev_1");
    useWebStore.getState().setActiveProjectPath("");
    const options = { ...baseOptions(), activeDirectory: "", projectPathInput: "" };
    mockedOpencode.mockRejectedValue(new Error("restart failed"));
    const { result } = renderHook(() => useSessionCommands(options));
    await act(async () => { await result.current.restartCurrentServe(); });
    expect(options.setError).toHaveBeenCalledWith("restart failed");
    expect(options.refreshProjectsAndResources).not.toHaveBeenCalled();
  });
});

describe("useSessionCommands Pi chat", () => {
  beforeEach(() => { useWebStore.getState().resetWorkspaceState(); mockedOpencode.mockReset(); mockedCancelPiChat.mockReset(); mockedCreatePiSession.mockReset(); mockedRegeneratePiSessionName.mockReset(); mockedSetPiModel.mockReset(); });

  it("creates a Pi session without using the OpenCode session API", async () => {
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "pi-project:pip_project" });
    mockedCreatePiSession.mockResolvedValue({
      id: "pis_new",
      deviceId: "dev_1",
      projectId: "pip_project",
      accessRole: "owner",
      title: "Pi session",
      messageCount: 0,
      persisted: false,
      active: true,
    });
    const onSessionCreated = vi.fn();
    const options = { ...baseOptions(), activeDirectory: "pi-project:pip_project", sessions: [], onSessionCreated };
    const { result } = renderHook(() => useSessionCommands(options));

    await act(async () => { await result.current.createSession(); });

    expect(mockedCreatePiSession).toHaveBeenCalledWith("dev_1", "pip_project");
    expect(mockedOpencode).not.toHaveBeenCalled();
    expect(useWebStore.getState().selectedSessionId).toBe("pis_new");
    expect(onSessionCreated).toHaveBeenCalledWith(expect.objectContaining({
      id: "pis_new",
      directory: "pi-project:pip_project",
    }));
  });

  it("does not apply a Pi session created after the workspace changes", async () => {
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "pi-project:pip_project" });
    let resolveCreate!: (session: Awaited<ReturnType<typeof createPiSession>>) => void;
    mockedCreatePiSession.mockImplementation(() => new Promise((resolve) => { resolveCreate = resolve; }));
    const onSessionCreated = vi.fn();
    const options = { ...baseOptions(), activeDirectory: "pi-project:pip_project", sessions: [], onSessionCreated };
    const { result } = renderHook(() => useSessionCommands(options));
    let createRequest!: Promise<void>;

    await act(async () => { createRequest = result.current.createSession(); });
    useWebStore.setState({ selectedDeviceId: "dev_2", activeProjectPath: "pi-project:pip_other" });
    await act(async () => {
      resolveCreate({ id: "pis_stale", deviceId: "dev_1", projectId: "pip_project", accessRole: "owner", messageCount: 0, persisted: false, active: true });
      await createRequest;
    });

    expect(onSessionCreated).not.toHaveBeenCalled();
    expect(useWebStore.getState().selectedSessionId).not.toBe("pis_stale");
  });

  it("does not apply a Pi session created before an account ABA switch", async () => {
    useWebStore.setState({ selectedDeviceId: "dev_1", activeProjectPath: "pi-project:pip_project" });
    let resolveCreate!: (session: Awaited<ReturnType<typeof createPiSession>>) => void;
    mockedCreatePiSession.mockImplementation(() => new Promise((resolve) => { resolveCreate = resolve; }));
    let options = { ...baseOptions(), activeDirectory: "pi-project:pip_project", sessions: [], currentUserId: "usr_a" };
    const { result, rerender } = renderHook(() => useSessionCommands(options));
    let createRequest!: Promise<void>;

    await act(async () => { createRequest = result.current.createSession(); });
    options = { ...options, currentUserId: "usr_b" };
    rerender();
    options = { ...options, currentUserId: "usr_a" };
    rerender();
    await act(async () => {
      resolveCreate({ id: "pis_stale", deviceId: "dev_1", projectId: "pip_project", accessRole: "owner", messageCount: 0, persisted: false, active: true });
      await createRequest;
    });

    expect(useWebStore.getState().selectedSessionId).not.toBe("pis_stale");
  });

  it("cancels Pi chat without using the OpenCode abort API", async () => {
    mockedCancelPiChat.mockResolvedValue(undefined);
    const options = { ...baseOptions(), selectedSessionId: "pis_1" };
    const { result } = renderHook(() => useSessionCommands(options));

    await act(async () => { await result.current.abortSelectedSession(); });

    expect(mockedCancelPiChat).toHaveBeenCalledWith("dev_1", "pis_1");
    expect(mockedOpencode).not.toHaveBeenCalled();
  });

  it("regenerates a Pi native session name without using OpenCode", async () => {
    const source = { id: "pis_1", title: "Pi session", directory: "pi-project:pip_project" };
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "pi-project:pip_project",
      sessions: [source],
    });
    mockedRegeneratePiSessionName.mockResolvedValue({
      id: "pis_1",
      deviceId: "dev_1",
      projectId: "pip_project",
      accessRole: "owner",
      title: "修复 Pi 会话命名",
      messageCount: 2,
      persisted: true,
      active: true,
    });
    const options = { ...baseOptions(), activeDirectory: "pi-project:pip_project", sessions: [source] };
    const { result } = renderHook(() => useSessionCommands(options));

    await act(async () => { await result.current.regenerateSessionTitle(source); });

    expect(mockedRegeneratePiSessionName).toHaveBeenCalledWith("dev_1", "pis_1");
    expect(mockedOpencode).not.toHaveBeenCalled();
    expect(useWebStore.getState().sessions[0].title).toBe("修复 Pi 会话命名");
    expect(useWebStore.getState().sessionsByProjectKey["dev_1:pi-project:pip_project"][0].title).toBe("修复 Pi 会话命名");
  });

  it("sets a Pi model for an operator and updates local state only after success", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      selectedSessionId: "pis_1",
      sessions: [{ id: "pis_1", title: "Pi", directory: "pi-project:pip_1" }],
    });
    let resolve!: (value: { providerId: string; modelId: string; thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" }) => void;
    mockedSetPiModel.mockImplementation(() => new Promise((complete) => { resolve = complete; }));
    const setSelectedSessionModel = vi.fn();
    const options = {
      ...baseOptions(),
      selectedSessionId: "pis_1",
      selectedSessionViewOnly: false,
      sessionStatus: "idle",
      setSelectedSessionModel,
    };
    const { result } = renderHook(() => useSessionCommands(options));

    act(() => result.current.changeSessionModel("anthropic/claude-sonnet", "high"));
    expect(mockedSetPiModel).toHaveBeenCalledWith("dev_1", "pis_1", "anthropic", "claude-sonnet", "high");
    expect(setSelectedSessionModel).not.toHaveBeenCalled();
    expect(result.current.piModelChangePending).toBe(true);

    await act(async () => resolve({ providerId: "anthropic", modelId: "claude-sonnet", thinkingLevel: "high" }));
    await waitFor(() => expect(result.current.piModelChangePending).toBe(false));
    expect(setSelectedSessionModel).toHaveBeenCalledWith("pis_1", {
      providerID: "anthropic",
      modelID: "claude-sonnet",
      thinkingLevel: "high",
    });
    expect(useWebStore.getState().sessions[0].model).toEqual(expect.objectContaining({
      providerID: "anthropic",
      id: "claude-sonnet",
    }));
  });

  it.each([
    ["viewer", { selectedSessionViewOnly: true, sessionStatus: "idle" }],
    ["busy chat", { selectedSessionViewOnly: false, sessionStatus: "busy" }],
  ])("blocks Pi model changes for a %s", (_name, guard) => {
    useWebStore.setState({ selectedDeviceId: "dev_1", selectedSessionId: "pis_1" });
    const options = { ...baseOptions(), selectedSessionId: "pis_1", ...guard };
    const { result } = renderHook(() => useSessionCommands(options));
    act(() => result.current.changeSessionModel("anthropic/claude-sonnet"));
    expect(mockedSetPiModel).not.toHaveBeenCalled();
    expect(options.setSelectedSessionModel).not.toHaveBeenCalled();
  });

  it("keeps the prior Pi model when model.set fails", async () => {
    useWebStore.setState({ selectedDeviceId: "dev_1", selectedSessionId: "pis_1" });
    useWebStore.getState().setSelectedSessionModel("pis_1", { providerID: "old", modelID: "old-model" });
    mockedSetPiModel.mockRejectedValue(new Error("model unavailable"));
    const options = {
      ...baseOptions(),
      selectedSessionId: "pis_1",
      setSelectedSessionModel: useWebStore.getState().setSelectedSessionModel,
    };
    const { result } = renderHook(() => useSessionCommands(options));
    act(() => result.current.changeSessionModel("new/new-model"));
    await waitFor(() => expect(options.setError).toHaveBeenCalledWith("model unavailable"));
    expect(useWebStore.getState().selectedModelBySessionId.pis_1).toEqual({
      providerID: "old",
      modelID: "old-model",
    });
  });

  it("ignores model.set success after the selected identity changes", async () => {
    useWebStore.setState({ selectedDeviceId: "dev_1", selectedSessionId: "pis_1" });
    let resolve!: (value: { providerId: string; modelId: string }) => void;
    mockedSetPiModel.mockImplementation(() => new Promise((complete) => { resolve = complete; }));
    const options = { ...baseOptions(), selectedSessionId: "pis_1" };
    const { result } = renderHook(() => useSessionCommands(options));
    act(() => result.current.changeSessionModel("new/new-model"));
    useWebStore.setState({ selectedDeviceId: "dev_2", selectedSessionId: "pis_2" });
    await act(async () => resolve({ providerId: "new", modelId: "new-model" }));
    expect(options.setSelectedSessionModel).not.toHaveBeenCalled();
  });

  it("tracks concurrent model changes by session and rejects ABA completions", async () => {
    const resolvers = new Map<string, (value: { providerId: string; modelId: string }) => void>();
    mockedSetPiModel.mockImplementation((_deviceId, sessionId) => new Promise((resolve) => {
      resolvers.set(sessionId, resolve);
    }));
    const setSelectedSessionModel = vi.fn();
    useWebStore.setState({ selectedDeviceId: "dev_1", selectedSessionId: "pis_a" });
    let current = { ...baseOptions(), selectedSessionId: "pis_a", setSelectedSessionModel };
    const { result, rerender } = renderHook(() => useSessionCommands(current));

    act(() => result.current.changeSessionModel("local/model-a"));
    expect(result.current.piModelChangePending).toBe(true);

    useWebStore.setState({ selectedSessionId: "pis_b" });
    current = { ...current, selectedSessionId: "pis_b" };
    rerender();
    act(() => result.current.changeSessionModel("local/model-b"));
    expect(result.current.piModelChangePending).toBe(true);

    useWebStore.setState({ selectedSessionId: "pis_a" });
    current = { ...current, selectedSessionId: "pis_a" };
    rerender();
    expect(result.current.piModelChangePending).toBe(true);
    await act(async () => resolvers.get("pis_a")?.({ providerId: "local", modelId: "model-a" }));
    expect(result.current.piModelChangePending).toBe(false);
    expect(setSelectedSessionModel).not.toHaveBeenCalled();

    useWebStore.setState({ selectedSessionId: "pis_b" });
    current = { ...current, selectedSessionId: "pis_b" };
    rerender();
    expect(result.current.piModelChangePending).toBe(true);
    await act(async () => resolvers.get("pis_b")?.({ providerId: "local", modelId: "model-b" }));
    expect(result.current.piModelChangePending).toBe(false);
    expect(setSelectedSessionModel).not.toHaveBeenCalled();
  });

  it("preserves OpenCode's local model selection behavior", () => {
    const options = { ...baseOptions(), selectedSessionViewOnly: true, sessionStatus: "busy" };
    const { result } = renderHook(() => useSessionCommands(options));
    act(() => result.current.changeSessionModel("openai/gpt-5"));
    expect(options.setSelectedSessionModel).toHaveBeenCalledWith("ses_1", {
      providerID: "openai",
      modelID: "gpt-5",
    });
    expect(mockedSetPiModel).not.toHaveBeenCalled();
  });
});
