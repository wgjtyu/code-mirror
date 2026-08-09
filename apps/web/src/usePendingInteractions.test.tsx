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

  it("does not use another device's session index during stale cleanup", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/app",
      projectPath: "/workspace/app",
      sessionProjectIndex: {
        ses_shared: { projectPath: "/workspace/app", deviceId: "dev_2" },
      },
      pendingQuestions: [
        { id: "q_unknown", deviceId: "dev_1", projectPath: "", sessionID: "ses_shared", questions: [], createdAt: 1 },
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

    expect(useWebStore.getState().pendingQuestions.map((question) => question.id)).toEqual(["q_unknown"]);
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

  it("hydrates exact session title when projectPath is known but title is missing", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/app",
      projectPath: "/workspace/app",
      sessionProjectIndex: { ses_1: { projectPath: "/workspace/app", deviceId: "dev_1" } },
    });
    const fetchMock = mockFetch([
      { path: "/api/log/frontend", body: { ok: true } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/permission", body: { ok: true, status: 200, body: [{ id: "perm_1", sessionID: "ses_1" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1", body: { ok: true, status: 200, body: { id: "ses_1", title: "App session", directory: "/workspace/app" } } },
    ], { matchByPath: true });

    const { result } = renderHook(() => usePendingInteractions(baseOptions()));

    await act(async () => {
      await result.current.refreshPendingPermissions();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const sessionCall = fetchMock.mock.calls
      .map(([, init]) => JSON.parse(String(init?.body || "{}")))
      .find((body) => body.path === "/session/ses_1");
    expect(sessionCall).toBeDefined();
    expect(sessionCall.projectPath).toBe("/workspace/app");
    expect(useWebStore.getState().sessionProjectIndex.ses_1).toMatchObject({
      title: "App session",
      projectPath: "/workspace/app",
      deviceId: "dev_1",
    });
  });

  it("does not suppress hydration when a cached title is for a different device", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/app",
      projectPath: "/workspace/app",
      sessionProjectIndex: { ses_1: { projectPath: "/workspace/app", title: "Other device title", deviceId: "dev_2" } },
    });
    const fetchMock = mockFetch([
      { path: "/api/log/frontend", body: { ok: true } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/permission", body: { ok: true, status: 200, body: [{ id: "perm_1", sessionID: "ses_1" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1", body: { ok: true, status: 200, body: { id: "ses_1", title: "App session", directory: "/workspace/app" } } },
    ], { matchByPath: true });

    const { result } = renderHook(() => usePendingInteractions(baseOptions()));

    await act(async () => {
      await result.current.refreshPendingPermissions();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const sessionCalls = fetchMock.mock.calls
      .map(([, init]) => JSON.parse(String(init?.body || "{}")))
      .filter((body) => body.path === "/session/ses_1");
    expect(sessionCalls).toHaveLength(1);
    expect(sessionCalls[0].projectPath).toBe("/workspace/app");
    expect(useWebStore.getState().sessionProjectIndex.ses_1).toMatchObject({
      title: "App session",
      deviceId: "dev_1",
    });
  });

  it("does not suppress hydration when a cached title has no device tag (legacy untagged entry)", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/app",
      projectPath: "/workspace/app",
      sessionProjectIndex: { ses_1: { projectPath: "/workspace/app", title: "Untagged legacy title" } },
    });
    const fetchMock = mockFetch([
      { path: "/api/log/frontend", body: { ok: true } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/permission", body: { ok: true, status: 200, body: [{ id: "perm_1", sessionID: "ses_1" }] } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_1", body: { ok: true, status: 200, body: { id: "ses_1", title: "Resolved title", directory: "/workspace/app" } } },
    ], { matchByPath: true });

    const { result } = renderHook(() => usePendingInteractions(baseOptions()));

    await act(async () => {
      await result.current.refreshPendingPermissions();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const sessionCalls = fetchMock.mock.calls
      .map(([, init]) => JSON.parse(String(init?.body || "{}")))
      .filter((body) => body.path === "/session/ses_1");
    expect(sessionCalls).toHaveLength(1);
    expect(useWebStore.getState().sessionProjectIndex.ses_1).toMatchObject({
      title: "Resolved title",
      deviceId: "dev_1",
    });
  });

  it("cross-device same-session resolution: both succeed, each carries its own deviceId, and wrong-device data is not consumed", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/app",
      projectPath: "/workspace/app",
    });
    const fetchMock = mockFetch([
      { path: "/api/log/frontend", body: { ok: true } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_shared", body: { ok: true, status: 200, body: { id: "ses_shared", title: "Dev 1 title", directory: "/workspace/app" } } },
      { path: "/api/devices/dev_2/opencode", requestBodyPath: "/session/ses_shared", body: { ok: true, status: 200, body: { id: "ses_shared", title: "Dev 2 title", directory: "/workspace/app" } } },
    ], { matchByPath: true });

    const { result } = renderHook(() => usePendingInteractions(baseOptions()));

    let dev1Resolve!: Promise<void>;
    let dev2Resolve!: Promise<void>;
    await act(async () => {
      dev1Resolve = result.current.resolvePendingSessionProject("ses_shared", { kind: "question", id: "q_dev1" }, "dev_1", "/workspace/app");
      dev2Resolve = result.current.resolvePendingSessionProject("ses_shared", { kind: "question", id: "q_dev2" }, "dev_2", "/workspace/app");
    });
    await act(async () => {
      await Promise.all([dev1Resolve, dev2Resolve]);
    });

    const sessionCalls = fetchMock.mock.calls
      .map(([, init]) => JSON.parse(String(init?.body || "{}")))
      .filter((body) => body.path === "/session/ses_shared");
    expect(sessionCalls).toHaveLength(2);

    const indexed = useWebStore.getState().sessionProjectIndex.ses_shared;
    expect(indexed).toBeDefined();
    expect(indexed?.deviceId).toBeDefined();
    expect(indexed?.title).toBeDefined();

    const currentDevice = indexed?.deviceId;
    const otherDevice = currentDevice === "dev_1" ? "dev_2" : "dev_1";
    const otherTitle = currentDevice === "dev_1" ? "Dev 2 title" : "Dev 1 title";
    expect(indexed?.title).not.toBe(otherTitle);
  });

  it("deduplicates in-flight resolution for the same device+session pair and returns the exact same Promise", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/app",
      projectPath: "/workspace/app",
    });
    let release!: () => void;
    const blocker = new Promise<void>((resolve) => { release = resolve; });
    const fetchMock = mockFetch([
      { path: "/api/log/frontend", body: { ok: true } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_x", delay: blocker, body: { id: "ses_x", title: "Title", directory: "/workspace/app" } },
    ], { matchByPath: true });

    const { result } = renderHook(() => usePendingInteractions(baseOptions()));

    let firstResolve!: Promise<void>;
    let secondResolve!: Promise<void>;
    await act(async () => {
      firstResolve = result.current.resolvePendingSessionProject("ses_x", { kind: "permission", id: "perm_x" }, "dev_1", "/workspace/app");
      secondResolve = result.current.resolvePendingSessionProject("ses_x", { kind: "permission", id: "perm_x" }, "dev_1", "/workspace/app");
    });

    expect(firstResolve).toBe(secondResolve);

    await act(async () => {
      release();
      await Promise.all([firstResolve, secondResolve]);
    });

    const sessionCalls = fetchMock.mock.calls
      .map(([, init]) => JSON.parse(String(init?.body || "{}")))
      .filter((body) => body.path === "/session/ses_x");
    expect(sessionCalls).toHaveLength(1);
  });

  it("concurrent same-key callers share one request and both observe the resolved store state", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/app",
      projectPath: "/workspace/app",
      pendingPermissions: [
        { id: "perm_a", deviceId: "dev_1", projectPath: "", sessionID: "ses_shared", title: "A", createdAt: 1 },
      ],
    });
    let release!: () => void;
    const blocker = new Promise<void>((resolve) => { release = resolve; });
    const fetchMock = mockFetch([
      { path: "/api/log/frontend", body: { ok: true } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_shared", delay: blocker, body: { ok: true, status: 200, body: { id: "ses_shared", title: "Shared title", directory: "/workspace/app" } } },
    ], { matchByPath: true });

    const { result } = renderHook(() => usePendingInteractions(baseOptions()));

    let firstResolve!: Promise<void>;
    let secondResolve!: Promise<void>;
    await act(async () => {
      firstResolve = result.current.resolvePendingSessionProject("ses_shared", { kind: "permission", id: "perm_a" }, "dev_1", "/workspace/app");
      secondResolve = result.current.resolvePendingSessionProject("ses_shared", { kind: "permission", id: "perm_a" }, "dev_1", "/workspace/app");
    });
    await act(async () => {
      release();
      await Promise.all([firstResolve, secondResolve]);
    });

    const sessionCalls = fetchMock.mock.calls
      .map(([, init]) => JSON.parse(String(init?.body || "{}")))
      .filter((body) => body.path === "/session/ses_shared");
    expect(sessionCalls).toHaveLength(1);
    expect(useWebStore.getState().pendingPermissions[0]?.projectPath).toBe("/workspace/app");
    expect(useWebStore.getState().sessionProjectIndex.ses_shared).toMatchObject({
      title: "Shared title",
      deviceId: "dev_1",
    });
  });

  it("allows retry after a failed resolution", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/app",
      projectPath: "/workspace/app",
    });
    let callCount = 0;
    const fetchMock = mockFetch([
      { path: "/api/log/frontend", body: { ok: true } },
      { path: "/api/log/frontend", body: { ok: true } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_retry", status: 500, body: { error: { message: "boom" } } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_retry", body: { ok: true, status: 200, body: { id: "ses_retry", title: "Recovered title", directory: "/workspace/app" } } },
    ], { matchByPath: true });

    const { result } = renderHook(() => usePendingInteractions(baseOptions()));

    await act(async () => {
      await result.current.resolvePendingSessionProject("ses_retry", { kind: "permission", id: "perm_retry" }, "dev_1", "/workspace/app");
    });

    expect(useWebStore.getState().sessionProjectIndex.ses_retry).toBeUndefined();

    await act(async () => {
      await result.current.resolvePendingSessionProject("ses_retry", { kind: "permission", id: "perm_retry" }, "dev_1", "/workspace/app");
    });

    const sessionCalls = fetchMock.mock.calls
      .map(([, init]) => JSON.parse(String(init?.body || "{}")))
      .filter((body) => body.path === "/session/ses_retry");
    expect(sessionCalls).toHaveLength(2);
    expect(useWebStore.getState().sessionProjectIndex.ses_retry).toMatchObject({
      title: "Recovered title",
      deviceId: "dev_1",
    });
  });

  it("only updates pending records that match the resolved deviceId", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/app",
      projectPath: "/workspace/app",
      pendingPermissions: [
        { id: "perm_dev1_nopath", deviceId: "dev_1", projectPath: "", sessionID: "ses_app", title: "Dev 1", createdAt: 1 },
        { id: "perm_dev2_nopath", deviceId: "dev_2", projectPath: "", sessionID: "ses_app", title: "Dev 2", createdAt: 2 },
      ],
    });
    mockFetch([
      { path: "/api/log/frontend", body: { ok: true } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_app", body: { ok: true, status: 200, body: { id: "ses_app", title: "App session", directory: "/workspace/app" } } },
    ], { matchByPath: true });

    const { result } = renderHook(() => usePendingInteractions(baseOptions()));

    await act(async () => {
      await result.current.resolvePendingSessionProject("ses_app", { kind: "permission", id: "perm_dev1_nopath" }, "dev_1", "/workspace/app");
    });

    const updated = useWebStore.getState().pendingPermissions;
    const dev1Record = updated.find((permission) => permission.id === "perm_dev1_nopath");
    const dev2Record = updated.find((permission) => permission.id === "perm_dev2_nopath");
    expect(dev1Record?.projectPath).toBe("/workspace/app");
    expect(dev2Record?.projectPath).toBe("");
  });

  it("does not fetch exact session when title is already indexed", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/app",
      projectPath: "/workspace/app",
      sessionProjectIndex: { ses_1: { projectPath: "/workspace/app", title: "Already titled", deviceId: "dev_1" } },
    });
    const fetchMock = mockFetch([
      { path: "/api/log/frontend", body: { ok: true } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/permission", body: { ok: true, status: 200, body: [{ id: "perm_1", sessionID: "ses_1" }] } },
    ], { matchByPath: true });

    const { result } = renderHook(() => usePendingInteractions(baseOptions()));

    await act(async () => {
      await result.current.refreshPendingPermissions();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const sessionCalls = fetchMock.mock.calls
      .map(([, init]) => JSON.parse(String(init?.body || "{}")))
      .filter((body) => body.path === "/session/ses_1");
    expect(sessionCalls).toHaveLength(0);
  });
});

describe("usePendingInteractions.resolvePendingSessionProject", () => {
  it("backfills only the targeted interaction and records sessionProjectIndex with deviceId", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/app",
      projectPath: "/workspace/app",
      pendingPermissions: [
        { id: "p_dev1", deviceId: "dev_1", projectPath: "", sessionID: "ses_shared", title: "Bash", createdAt: 1 },
        { id: "p_dev2", deviceId: "dev_2", projectPath: "", sessionID: "ses_shared", title: "Bash", createdAt: 1 },
      ],
      pendingQuestions: [
        { id: "q_dev2", deviceId: "dev_2", projectPath: "", sessionID: "ses_shared", questions: [{ question: "Q", header: "H", options: [] }], createdAt: 1 },
      ],
    });
    mockFetch([
      { path: "/api/log/frontend", body: { ok: true } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_shared", body: { ok: true, status: 200, body: { id: "ses_shared", directory: "/workspace/resolved" } } },
    ], { matchByPath: true });

    const deviceRef = { current: "dev_1" } as React.RefObject<string>;
    const { result } = renderHook(() => usePendingInteractions({
      ...baseOptions(),
      selectedDeviceId: "dev_1",
      selectedDeviceIdRef: deviceRef,
    }));

    await act(async () => {
      await result.current.resolvePendingSessionProject("ses_shared", { kind: "permission", id: "p_dev1" });
    });

    const perms = useWebStore.getState().pendingPermissions;
    expect(perms.find((p) => p.id === "p_dev1")?.projectPath).toBe("/workspace/resolved");
    expect(perms.find((p) => p.id === "p_dev2")?.projectPath).toBe("");
    const questions = useWebStore.getState().pendingQuestions;
    expect(questions.find((q) => q.id === "q_dev2")?.projectPath).toBe("");
    expect(useWebStore.getState().sessionProjectIndex.ses_shared).toMatchObject({
      projectPath: "/workspace/resolved",
      deviceId: "dev_1",
    });
  });

  it("does not resolve an ambiguous same-device session ID", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      pendingPermissions: [
        { id: "p_app", deviceId: "dev_1", projectPath: "", sessionID: "ses_shared", title: "Bash", createdAt: 1 },
      ],
      pendingQuestions: [
        { id: "q_other", deviceId: "dev_1", projectPath: "", sessionID: "ses_shared", questions: [], createdAt: 1 },
      ],
    });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => usePendingInteractions(baseOptions()));

    await act(async () => {
      await result.current.resolvePendingSessionProject("ses_shared", { kind: "permission", id: "p_app" });
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(useWebStore.getState().pendingPermissions[0].projectPath).toBe("");
    expect(useWebStore.getState().pendingQuestions[0].projectPath).toBe("");
  });
});

function baseOptions(onInboxInteractionDiscovered?: (kind: "permission" | "question", item: PendingPermission | PendingQuestion) => void) {
  return {
    selectedDeviceId: useWebStore.getState().selectedDeviceId,
    activeProjectPath: useWebStore.getState().activeProjectPath,
    projectPath: useWebStore.getState().projectPath,
    selectedSessionId: "",
    selectedDeviceIdRef: { current: useWebStore.getState().selectedDeviceId } as React.RefObject<string>,
    resolvingSessionProjectIdsRef: { current: new Map<string, Promise<void>>() } as React.RefObject<Map<string, Promise<void>>>,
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
