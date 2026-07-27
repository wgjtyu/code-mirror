import { renderHook, act } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch, resetStore } from "./App.testUtils";
import { usePendingInteractions } from "./usePendingInteractions";
import { normalizePermissionList, normalizeQuestionList, normalizeSession } from "./opencodeEventParser";
import { useWebStore } from "./store";
import type { PendingPermission, PendingQuestion } from "./store";

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  resetStore();
});

describe("usePendingInteractions.refreshPendingQuestions", () => {
  it("sends projectPath in the GET /question opencode envelope", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/Users/alice/work/app",
      projectPath: "/Users/alice/work/app",
    });
    const fetchMock = mockFetch([
      { path: "/api/log/frontend", body: { ok: true } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });

    const { result } = renderHook(() => usePendingInteractions(baseOptions()));

    await act(async () => {
      await result.current.refreshPendingQuestions("test");
    });

    const questionCall = fetchMock.mock.calls
      .map(([, init]) => JSON.parse(String(init?.body || "{}")))
      .find((body) => body.path === "/question");
    expect(questionCall).toBeDefined();
    expect(questionCall.projectPath).toBe("/Users/alice/work/app");
  });

  it("stores returned questions with the resolved projectPath", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/Users/alice/work/app",
      projectPath: "/Users/alice/work/app",
      sessionProjectIndex: { ses_1: { projectPath: "/Users/alice/work/app", title: "App session" } },
    });
    mockFetch([
      { path: "/api/log/frontend", body: { ok: true } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [{ id: "q_1", sessionID: "ses_1", questions: [{ question: "Pick one", header: "Choice", options: [{ label: "A", description: "" }] }] }] } },
    ], { matchByPath: true });

    const { result } = renderHook(() => usePendingInteractions(baseOptions()));

    await act(async () => {
      await result.current.refreshPendingQuestions("test");
    });

    expect(useWebStore.getState().pendingQuestions).toHaveLength(1);
    expect(useWebStore.getState().pendingQuestions[0]).toMatchObject({
      id: "q_1",
      projectPath: "/Users/alice/work/app",
    });
  });

  it("removes stale questions that belong to the same refreshed project", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/Users/alice/work/app",
      projectPath: "/Users/alice/work/app",
      sessionProjectIndex: { ses_1: { projectPath: "/Users/alice/work/app", title: "App session" } },
      pendingQuestions: [
        { id: "q_stale", deviceId: "dev_1", projectPath: "/Users/alice/work/app", sessionID: "ses_1", questions: [{ question: "Old", header: "Q", options: [{ label: "A", description: "" }] }], createdAt: 1 },
      ],
    });
    mockFetch([
      { path: "/api/log/frontend", body: { ok: true } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [{ id: "q_fresh", sessionID: "ses_1", questions: [{ question: "New", header: "Q", options: [{ label: "B", description: "" }] }] }] } },
    ], { matchByPath: true });

    const { result } = renderHook(() => usePendingInteractions(baseOptions()));

    await act(async () => {
      await result.current.refreshPendingQuestions("test");
    });

    const ids = useWebStore.getState().pendingQuestions.map((question) => question.id);
    expect(ids).toEqual(["q_fresh"]);
  });

  it("keeps questions from a different project when refreshing one project", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/Users/alice/work/app",
      projectPath: "/Users/alice/work/app",
      sessionProjectIndex: { ses_other: { projectPath: "/Users/alice/work/other", title: "Other session" } },
      pendingQuestions: [
        { id: "q_other", deviceId: "dev_1", projectPath: "/Users/alice/work/other", sessionID: "ses_other", questions: [{ question: "Other", header: "Q", options: [{ label: "A", description: "" }] }], createdAt: 1 },
      ],
    });
    mockFetch([
      { path: "/api/log/frontend", body: { ok: true } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [{ id: "q_app", sessionID: "ses_1", questions: [{ question: "App", header: "Q", options: [{ label: "B", description: "" }] }] }] } },
    ], { matchByPath: true });

    const { result } = renderHook(() => usePendingInteractions(baseOptions()));

    await act(async () => {
      await result.current.refreshPendingQuestions("test");
    });

    const ids = useWebStore.getState().pendingQuestions.map((question) => question.id).sort();
    expect(ids).toEqual(["q_app", "q_other"]);
  });

  it("resolves missing projectPath via sessionProjectIndex before removing stale questions from other projects", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/Users/alice/work/app",
      projectPath: "/Users/alice/work/app",
      sessionProjectIndex: {
        ses_app: { projectPath: "/Users/alice/work/app", title: "App session" },
        ses_other: { projectPath: "/Users/alice/work/other", title: "Other session" },
      },
      pendingQuestions: [
        { id: "q_other_nopath", deviceId: "dev_1", projectPath: "", sessionID: "ses_other", questions: [{ question: "Other", header: "Q", options: [{ label: "A", description: "" }] }], createdAt: 1 },
      ],
    });
    mockFetch([
      { path: "/api/log/frontend", body: { ok: true } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });

    const { result } = renderHook(() => usePendingInteractions(baseOptions()));

    await act(async () => {
      await result.current.refreshPendingQuestions("test");
    });

    const ids = useWebStore.getState().pendingQuestions.map((question) => question.id);
    expect(ids).toEqual(["q_other_nopath"]);
  });

  it("keeps questions with unknown projectPath and no sessionProjectIndex entry during stale cleanup", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/Users/alice/work/app",
      projectPath: "/Users/alice/work/app",
      sessionProjectIndex: { ses_app: { projectPath: "/Users/alice/work/app", title: "App session" } },
      pendingQuestions: [
        { id: "q_unknown", deviceId: "dev_1", projectPath: "", sessionID: "ses_mystery", questions: [{ question: "Mystery", header: "Q", options: [{ label: "A", description: "" }] }], createdAt: 1 },
      ],
    });
    mockFetch([
      { path: "/api/log/frontend", body: { ok: true } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [] } },
    ], { matchByPath: true });

    const { result } = renderHook(() => usePendingInteractions(baseOptions()));

    await act(async () => {
      await result.current.refreshPendingQuestions("test");
    });

    const ids = useWebStore.getState().pendingQuestions.map((question) => question.id);
    expect(ids).toEqual(["q_unknown"]);
  });

  it("does not make a request when projectPath is empty", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "",
      projectPath: "",
    });
    const fetchMock = mockFetch([
      { path: "/api/log/frontend", body: { ok: true } },
    ]);

    const { result } = renderHook(() => usePendingInteractions(baseOptions()));

    await act(async () => {
      await result.current.refreshPendingQuestions("test");
    });

    const questionCalls = fetchMock.mock.calls
      .map(([, init]) => JSON.parse(String(init?.body || "{}")))
      .filter((body) => body.path === "/question");
    expect(questionCalls).toHaveLength(0);
  });

  it("invokes onInboxInteractionDiscovered for newly refreshed permissions and questions only", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/app",
      projectPath: "/workspace/app",
      sessionProjectIndex: { ses_1: { projectPath: "/workspace/app", title: "App" } },
    });
    const onInboxInteractionDiscovered = vi.fn();
    mockFetch([
      { path: "/api/log/frontend", body: { ok: true } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/permission", body: { ok: true, status: 200, body: [{ id: "perm_1", sessionID: "ses_1" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/question", body: { ok: true, status: 200, body: [{ id: "q_1", sessionID: "ses_1", questions: [{ question: "P", header: "H", options: [{ label: "A", description: "" }] }] }] } },
    ], { matchByPath: true });

    const { result } = renderHook(() => usePendingInteractions(baseOptions(onInboxInteractionDiscovered)));

    await act(async () => {
      await result.current.refreshPendingPermissions();
      await result.current.refreshPendingQuestions("test");
    });

    const kinds = onInboxInteractionDiscovered.mock.calls.map(([kind]) => kind);
    expect(kinds).toEqual(expect.arrayContaining(["permission", "question"]));
    expect(onInboxInteractionDiscovered).toHaveBeenCalledTimes(2);

    await act(async () => {
      await result.current.refreshPendingPermissions();
      await result.current.refreshPendingQuestions("test");
    });

    expect(onInboxInteractionDiscovered).toHaveBeenCalledTimes(2);
  });
});

function baseOptions(onInboxInteractionDiscovered?: (kind: "permission" | "question", item: PendingPermission | PendingQuestion) => void) {
  return {
    selectedDeviceId: useWebStore.getState().selectedDeviceId,
    activeProjectPath: useWebStore.getState().activeProjectPath,
    projectPath: useWebStore.getState().projectPath,
    selectedSessionId: "",
    selectedDeviceIdRef: { current: useWebStore.getState().selectedDeviceId } as React.RefObject<string>,
    resolvingSessionProjectIdsRef: { current: new Set<string>() } as React.RefObject<Set<string>>,
    notifiedQuestionIdsRef: { current: new Set<string>() } as React.RefObject<Set<string>>,
    setAnsweringQuestionId: vi.fn(),
    setError: vi.fn(),
    setSessionAttention: vi.fn(),
    normalizeSession,
    normalizePermissionList: normalizePermissionList as (value: unknown, deviceId: string, projectPath: string) => PendingPermission[],
    normalizeQuestionList: normalizeQuestionList as (value: unknown, deviceId: string, projectPath: string) => PendingQuestion[],
    logPermissionRequested: vi.fn(),
    notifyPermissionRequested: vi.fn(),
    onInboxInteractionDiscovered,
    recordInboxQuestionResponse: vi.fn(),
    errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  };
}
