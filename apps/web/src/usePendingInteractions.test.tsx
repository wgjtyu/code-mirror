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
      pendingQuestions: [
        { id: "q_dev1", deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_shared", questions: [], createdAt: 1 },
        { id: "q_dev2", deviceId: "dev_2", projectPath: "/workspace/app", sessionID: "ses_shared", questions: [], createdAt: 1 },
      ],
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
      pendingPermissions: [
        { id: "perm_x", deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_x", title: "X", createdAt: 1 },
      ],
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

  it("does not deduplicate in-flight resolution for the same interaction ID with different session IDs", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/app",
      projectPath: "/workspace/app",
      pendingPermissions: [
        { id: "perm_shared", deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_a", title: "A", createdAt: 1 },
        { id: "perm_shared", deviceId: "dev_1", projectPath: "/workspace/app", sessionID: "ses_b", title: "B", createdAt: 1 },
      ],
    });
    let releaseA!: () => void;
    let releaseB!: () => void;
    const blockerA = new Promise<void>((resolve) => { releaseA = resolve; });
    const blockerB = new Promise<void>((resolve) => { releaseB = resolve; });
    const fetchMock = mockFetch([
      { path: "/api/log/frontend", body: { ok: true } },
      { path: "/api/log/frontend", body: { ok: true } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_a", delay: blockerA, body: { ok: true, status: 200, body: { id: "ses_a", title: "Session A", directory: "/workspace/app" } } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_b", delay: blockerB, body: { ok: true, status: 200, body: { id: "ses_b", title: "Session B", directory: "/workspace/app" } } },
    ], { matchByPath: true });

    const { result } = renderHook(() => usePendingInteractions(baseOptions()));

    let promiseA!: Promise<void>;
    let promiseB!: Promise<void>;
    await act(async () => {
      promiseA = result.current.resolvePendingSessionProject("ses_a", { kind: "permission", id: "perm_shared" }, "dev_1", "/workspace/app");
      promiseB = result.current.resolvePendingSessionProject("ses_b", { kind: "permission", id: "perm_shared" }, "dev_1", "/workspace/app");
    });

    expect(promiseA).not.toBe(promiseB);

    await act(async () => {
      releaseA();
      releaseB();
      await Promise.all([promiseA, promiseB]);
    });

    const sessionCalls = fetchMock.mock.calls
      .map(([, init]) => JSON.parse(String(init?.body || "{}")))
      .filter((body) => body.path === "/session/ses_a" || body.path === "/session/ses_b");
    expect(sessionCalls).toHaveLength(2);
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
      pendingPermissions: [
        { id: "perm_retry", deviceId: "dev_1", projectPath: "", sessionID: "ses_retry", title: "Retry", createdAt: 1 },
      ],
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

  it("responds to a cross-device question using only its own target", async () => {
    const fetchMock = mockFetch([
      { path: "/api/log/frontend", body: { ok: true } },
      { path: "/api/devices/dev_remote/opencode", requestBodyPath: "/question/q_remote/reply", body: { ok: true, status: 200, body: true } },
    ], { matchByPath: true });
    const question = {
      id: "q_remote",
      deviceId: "dev_remote",
      projectPath: "/workspace/remote",
      sessionID: "ses_remote",
      questions: [{ question: "Continue?", header: "Confirm", options: [] }],
      createdAt: 1,
    };
    useWebStore.setState({ pendingQuestions: [question] });
    const { result } = renderHook(() => usePendingInteractions(baseOptions()));

    await act(() => result.current.respondToQuestion(question, [["Yes"]]));

    const request = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body || "{}"))).find((body) => body.path === "/question/q_remote/reply");
    expect(request).toMatchObject({ projectPath: "/workspace/remote", query: "directory=%2Fworkspace%2Fremote&sessionId=ses_remote", body: { answers: [["Yes"]] } });
    expect(useWebStore.getState().pendingQuestions).toEqual([]);
  });

  it("does not answer a pathless question with the selected page project", async () => {
    const options = baseOptions();
    const question = {
      id: "q_pathless",
      deviceId: "dev_remote",
      projectPath: "",
      sessionID: "ses_remote",
      questions: [{ question: "Continue?", header: "Confirm", options: [] }],
      createdAt: 1,
    };
    const { result } = renderHook(() => usePendingInteractions(options));

    await act(() => result.current.respondToQuestion(question, [["Yes"]]));

    expect(options.setError).toHaveBeenCalledWith("This interaction is missing its response target.");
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

  it("resolves each of multiple interactions for the same session independently", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      pendingPermissions: [
        { id: "p_one", deviceId: "dev_1", projectPath: "", sessionID: "ses_shared", title: "One", createdAt: 1 },
        { id: "p_two", deviceId: "dev_1", projectPath: "", sessionID: "ses_shared", title: "Two", createdAt: 1 },
      ],
      pendingQuestions: [],
    });
    const fetchMock = mockFetch([
      { path: "/api/log/frontend", body: { ok: true } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_shared", body: { ok: true, status: 200, body: { id: "ses_shared", title: "Shared", directory: "/workspace/app" } } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_shared", body: { ok: true, status: 200, body: { id: "ses_shared", title: "Shared", directory: "/workspace/app" } } },
    ], { matchByPath: true });
    const { result } = renderHook(() => usePendingInteractions(baseOptions()));

    await act(async () => {
      await Promise.all([
        result.current.resolvePendingSessionProject("ses_shared", { kind: "permission", id: "p_one" }, "dev_1"),
        result.current.resolvePendingSessionProject("ses_shared", { kind: "permission", id: "p_two" }, "dev_1"),
      ]);
    });

    const perms = useWebStore.getState().pendingPermissions;
    expect(perms).toHaveLength(2);
    expect(perms.find((p) => p.id === "p_one")?.projectPath).toBe("/workspace/app");
    expect(perms.find((p) => p.id === "p_two")?.projectPath).toBe("/workspace/app");

    const sessionCalls = fetchMock.mock.calls
      .map(([, init]) => JSON.parse(String(init?.body || "{}")))
      .filter((body) => body.path === "/session/ses_shared");
    expect(sessionCalls).toHaveLength(2);
  });

  it("exact-target backfill does not mutate other pending items for the same session", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      pendingPermissions: [
        { id: "p_target", deviceId: "dev_1", projectPath: "", sessionID: "ses_shared", title: "Target", createdAt: 1 },
      ],
      pendingQuestions: [
        { id: "q_other", deviceId: "dev_1", projectPath: "", sessionID: "ses_shared", questions: [], createdAt: 1 },
      ],
    });
    mockFetch([
      { path: "/api/log/frontend", body: { ok: true } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_shared", body: { ok: true, status: 200, body: { id: "ses_shared", title: "Shared", directory: "/workspace/app" } } },
    ], { matchByPath: true });
    const { result } = renderHook(() => usePendingInteractions(baseOptions()));

    await act(async () => {
      await result.current.resolvePendingSessionProject("ses_shared", { kind: "permission", id: "p_target" }, "dev_1");
    });

    expect(useWebStore.getState().pendingPermissions[0]?.projectPath).toBe("/workspace/app");
    expect(useWebStore.getState().pendingQuestions[0]?.projectPath).toBe("");
  });

  it("concurrent different-target resolutions race safely with per-target dedup", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      pendingPermissions: [
        { id: "p_a", deviceId: "dev_1", projectPath: "", sessionID: "ses_shared", title: "A", createdAt: 1 },
        { id: "p_b", deviceId: "dev_1", projectPath: "", sessionID: "ses_shared", title: "B", createdAt: 1 },
      ],
    });
    let releaseA!: () => void;
    let releaseB!: () => void;
    const blockerA = new Promise<void>((resolve) => { releaseA = resolve; });
    const blockerB = new Promise<void>((resolve) => { releaseB = resolve; });
    const fetchMock = mockFetch([
      { path: "/api/log/frontend", body: { ok: true } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_shared", delay: blockerA, body: { ok: true, status: 200, body: { id: "ses_shared", title: "Shared A", directory: "/workspace/a" } } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_shared", delay: blockerB, body: { ok: true, status: 200, body: { id: "ses_shared", title: "Shared B", directory: "/workspace/b" } } },
    ], { matchByPath: true });
    const { result } = renderHook(() => usePendingInteractions(baseOptions()));

    let promiseA!: Promise<void>;
    let promiseB!: Promise<void>;
    await act(async () => {
      promiseA = result.current.resolvePendingSessionProject("ses_shared", { kind: "permission", id: "p_a" }, "dev_1");
      promiseB = result.current.resolvePendingSessionProject("ses_shared", { kind: "permission", id: "p_b" }, "dev_1");
    });

    await act(async () => {
      releaseA();
      await promiseA;
    });

    const permsAfterA = useWebStore.getState().pendingPermissions;
    expect(permsAfterA.find((p) => p.id === "p_a")?.projectPath).toBe("/workspace/a");
    expect(permsAfterA.find((p) => p.id === "p_b")?.projectPath).toBe("");

    await act(async () => {
      releaseB();
      await promiseB;
    });

    const permsAfterB = useWebStore.getState().pendingPermissions;
    expect(permsAfterB.find((p) => p.id === "p_a")?.projectPath).toBe("/workspace/a");
    expect(permsAfterB.find((p) => p.id === "p_b")?.projectPath).toBe("/workspace/b");

    const sessionCalls = fetchMock.mock.calls
      .map(([, init]) => JSON.parse(String(init?.body || "{}")))
      .filter((body) => body.path === "/session/ses_shared");
    expect(sessionCalls).toHaveLength(2);
  });

  it("does not write sessionProjectIndex or backfill when current user identity changes during request", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      pendingPermissions: [
        { id: "p_target", deviceId: "dev_1", projectPath: "", sessionID: "ses_auth", title: "Auth target", createdAt: 1 },
      ],
    });
    const userIdRef = { current: "usr_alice" } as React.RefObject<string>;
    let release!: () => void;
    const blocker = new Promise<void>((resolve) => { release = resolve; });
    mockFetch([
      { path: "/api/log/frontend", body: { ok: true } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_auth", delay: blocker, body: { ok: true, status: 200, body: { id: "ses_auth", title: "Auth session", directory: "/workspace/auth" } } },
    ], { matchByPath: true });

    const { result } = renderHook(() => usePendingInteractions({
      ...baseOptions(),
      currentUserIdRef: userIdRef,
    }));

    let resolvePromise!: Promise<void>;
    await act(async () => {
      resolvePromise = result.current.resolvePendingSessionProject("ses_auth", { kind: "permission", id: "p_target" }, "dev_1");
    });

    userIdRef.current = "usr_bob";
    await act(async () => {
      release();
      await resolvePromise;
    });

    expect(useWebStore.getState().sessionProjectIndex.ses_auth).toBeUndefined();
    expect(useWebStore.getState().pendingPermissions[0]?.projectPath).toBe("");
  });

  it("does not write sessionProjectIndex or backfill when target interaction is removed during request", async () => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      pendingPermissions: [
        { id: "p_removed", deviceId: "dev_1", projectPath: "", sessionID: "ses_removed", title: "Removed target", createdAt: 1 },
      ],
    });
    let release!: () => void;
    const blocker = new Promise<void>((resolve) => { release = resolve; });
    mockFetch([
      { path: "/api/log/frontend", body: { ok: true } },
      { path: "/api/devices/dev_1/opencode", requestBodyPath: "/session/ses_removed", delay: blocker, body: { ok: true, status: 200, body: { id: "ses_removed", title: "Removed session", directory: "/workspace/removed" } } },
    ], { matchByPath: true });

    const { result } = renderHook(() => usePendingInteractions(baseOptions()));

    let resolvePromise!: Promise<void>;
    await act(async () => {
      resolvePromise = result.current.resolvePendingSessionProject("ses_removed", { kind: "permission", id: "p_removed" }, "dev_1");
    });

    useWebStore.setState({ pendingPermissions: [] });

    await act(async () => {
      release();
      await resolvePromise;
    });

    expect(useWebStore.getState().sessionProjectIndex.ses_removed).toBeUndefined();
    expect(useWebStore.getState().pendingPermissions).toEqual([]);
  });
});

describe("usePendingInteractions selected-chat workspace isolation", () => {
  const setupSelected = (overrides: Partial<{
    selectedDeviceId: string;
    activeProjectPath: string;
    projectPath: string;
    selectedSessionId: string;
    pendingPermissions: PendingPermission[];
    pendingQuestions: PendingQuestion[];
  }> = {}) => {
    useWebStore.setState({
      selectedDeviceId: "dev_1",
      activeProjectPath: "/workspace/a",
      projectPath: "/workspace/a",
      selectedSessionId: "ses_shared",
      ...overrides,
    });
    return renderHook(() => usePendingInteractions({
      ...baseOptions(),
      selectedDeviceId: "dev_1",
      activeProjectPath: useWebStore.getState().activeProjectPath,
      projectPath: useWebStore.getState().projectPath,
      selectedSessionId: useWebStore.getState().selectedSessionId,
    }));
  };

  it("currentSessionPermissions and currentSessionQuestions only include matching projectPath", () => {
    const { result } = setupSelected({
      pendingPermissions: [
        { id: "p_a", deviceId: "dev_1", projectPath: "/workspace/a", sessionID: "ses_shared", title: "Perm A", createdAt: 1 },
        { id: "p_b", deviceId: "dev_1", projectPath: "/workspace/b", sessionID: "ses_shared", title: "Perm B", createdAt: 1 },
        { id: "p_other_device", deviceId: "dev_other", projectPath: "/workspace/a", sessionID: "ses_shared", title: "Perm C", createdAt: 1 },
      ],
      pendingQuestions: [
        { id: "q_a", deviceId: "dev_1", projectPath: "/workspace/a", sessionID: "ses_shared", questions: [], createdAt: 1 },
        { id: "q_b", deviceId: "dev_1", projectPath: "/workspace/b", sessionID: "ses_shared", questions: [], createdAt: 1 },
      ],
    });

    expect(result.current.currentSessionPermissions.map((p) => p.id)).toEqual(["p_a"]);
    expect(result.current.currentSessionQuestions.map((q) => q.id)).toEqual(["q_a"]);
  });

  it("hasPendingInteractionForSession ignores pending for a different workspace with same session ID", () => {
    const { result } = setupSelected({
      pendingPermissions: [
        { id: "p_b", deviceId: "dev_1", projectPath: "/workspace/b", sessionID: "ses_shared", title: "Perm B", createdAt: 1 },
      ],
      pendingQuestions: [
        { id: "q_b", deviceId: "dev_1", projectPath: "/workspace/b", sessionID: "ses_shared", questions: [], createdAt: 1 },
      ],
    });
    expect(result.current.hasPendingInteractionForSession("ses_shared")).toBe(false);
  });

  it("fails closed when active project path is empty", () => {
    const { result } = setupSelected({
      activeProjectPath: "",
      projectPath: "",
      pendingPermissions: [
        { id: "p_a", deviceId: "dev_1", projectPath: "/workspace/a", sessionID: "ses_shared", title: "Perm A", createdAt: 1 },
      ],
      pendingQuestions: [
        { id: "q_a", deviceId: "dev_1", projectPath: "/workspace/a", sessionID: "ses_shared", questions: [], createdAt: 1 },
      ],
    });
    expect(result.current.currentSessionPermissions).toEqual([]);
    expect(result.current.currentSessionQuestions).toEqual([]);
    expect(result.current.hasPendingInteractionForSession("ses_shared")).toBe(false);
  });

  it("uses activeProjectPath when set even if projectPath differs", () => {
    const { result } = setupSelected({
      activeProjectPath: "/workspace/a",
      projectPath: "/workspace/typed-input",
      pendingPermissions: [
        { id: "p_a", deviceId: "dev_1", projectPath: "/workspace/a", sessionID: "ses_shared", title: "Perm A", createdAt: 1 },
      ],
    });
    expect(result.current.currentSessionPermissions.map((p) => p.id)).toEqual(["p_a"]);
    expect(result.current.hasPendingInteractionForSession("ses_shared")).toBe(true);
  });
});

function baseOptions(onInboxInteractionDiscovered?: (kind: "permission" | "question", item: PendingPermission | PendingQuestion) => void) {
  return {
    selectedDeviceId: useWebStore.getState().selectedDeviceId,
    activeProjectPath: useWebStore.getState().activeProjectPath,
    projectPath: useWebStore.getState().projectPath,
    selectedSessionId: "",
    selectedDeviceIdRef: { current: useWebStore.getState().selectedDeviceId } as React.RefObject<string>,
    currentUserIdRef: { current: "usr_test" } as React.RefObject<string>,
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
