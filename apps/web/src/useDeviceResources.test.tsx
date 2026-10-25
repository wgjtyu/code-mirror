import { act, renderHook } from "@testing-library/react";
import { IDBKeyRange, indexedDB } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectResource } from "./api";
import { mockFetch, resetStore } from "./App.testUtils";
import { DELETED_DEVICES_STORE, DELETED_SESSIONS_STORE, publishIndexedDbPurgeSignal, withCodeMirrorStore } from "./indexedDbStorage";
import * as indexedDbStorage from "./indexedDbStorage";
import {
  deleteCachedSessionMessages,
  flushPendingMessageCacheWrites,
  getCachedSessionMessages,
  setCachedSessionMessages,
} from "./messageCacheDb";
import { useDeviceResources } from "./useDeviceResources";
import { publishPiSessionMetadata } from "./piSessionMetadata";
import { useWebStore } from "./store";

const realPurgeDeviceData = useWebStore.getState().purgeDeviceData;
const realRestoreDeviceData = useWebStore.getState().restoreDeviceData;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetStore();
});

describe("useDeviceResources project metadata refresh", () => {
  it("updates authorized session cards from the pushed status index", async () => {
    useWebStore.setState({ currentUserId: "user_1" });
    const { result } = renderHook(() => useDeviceResources({
      selectedDeviceId: "dev_1", setBusyAction: vi.fn(),
      setSessionStatusValue: vi.fn(), setSessionStatusDetailValue: vi.fn(),
      refreshProjects: vi.fn(() => Promise.resolve()),
    }));
    const snapshot = [{
      id: "pis_1", deviceId: "dev_1", projectId: "proj_1", ownerUserId: "user_1",
      title: "Old title", updatedAt: "2026-10-24T01:00:00Z",
      lastActivityTime: Date.parse("2026-10-24T01:00:00Z"), seenAt: "",
    }];
    act(() => { result.current.setSessionResources(snapshot); });
    act(() => publishPiSessionMetadata({
      userId: "other",
      deviceId: "dev_1",
      epoch: "abcdefghijklmnop",
      sequence: 1,
      refs: [{
        deviceId: "dev_1", projectId: "proj_1", projectPath: "pi-project:proj_1",
        sessionId: "pis_1", title: "Ignored", modifiedAt: "2026-10-24T02:00:00Z",
      }],
    }));
    expect(result.current.sessionResources).toEqual(snapshot);
    act(() => publishPiSessionMetadata({
      userId: "user_1",
      deviceId: "dev_1",
      epoch: "abcdefghijklmnop",
      sequence: 2,
      refs: [{
        deviceId: "dev_1", projectId: "proj_1", projectPath: "pi-project:proj_1",
        sessionId: "pis_1", title: "New title", modifiedAt: "2026-10-24T02:00:00Z",
      }],
    }));
    expect(result.current.sessionResources[0]).toMatchObject({
      title: "New title",
      updatedAt: "2026-10-24T02:00:00Z",
      lastActivityTime: Date.parse("2026-10-24T02:00:00Z"),
    });
  });

  it("keeps a failed session resource refresh snapshot", async () => {
    const snapshot = [{ id: "session", deviceId: "dev_1", ownerUserId: "user", seenAt: "" }];
    mockFetch([{ path: "/api/resources/sessions", status: 503, body: {} }], { matchByPath: true });
    const { result } = renderHook(() => useDeviceResources({
      selectedDeviceId: "dev_1", setBusyAction: vi.fn(),
      setSessionStatusValue: vi.fn(), setSessionStatusDetailValue: vi.fn(),
      refreshProjects: vi.fn(() => Promise.resolve()),
    }));
    act(() => { result.current.setSessionResources(snapshot); });
    await vi.waitFor(() => expect(result.current.sessionResources).toEqual(snapshot));
    await act(async () => { await result.current.refreshSessionResources(); });
    expect(result.current.sessionResources).toEqual(snapshot);
  });

  it("fails closed when the session tombstone eligibility lookup fails, then recovers", async () => {
    const eligibility = vi.spyOn(
      indexedDbStorage,
      "getIndexedDbSessionTombstoneKeys",
    );
    eligibility.mockRejectedValueOnce(new Error("IndexedDB unavailable"));
    const snapshot = [{ id: "ses_kept", deviceId: "dev_1", ownerUserId: "user", seenAt: "" }];
    mockFetch([
      { path: "/api/resources/sessions", body: { sessions: [{ id: "ses_granted", deviceId: "dev_1" }] } },
      { path: "/api/resources/sessions", body: { sessions: [{ id: "ses_granted", deviceId: "dev_1" }] } },
    ], { matchByPath: true });
    const { result } = renderHook(() => useDeviceResources({
      selectedDeviceId: "dev_1", setBusyAction: vi.fn(),
      setSessionStatusValue: vi.fn(), setSessionStatusDetailValue: vi.fn(),
      refreshProjects: vi.fn(() => Promise.resolve()),
    }));
    act(() => {
      result.current.setSessionResources(snapshot);
      useWebStore.getState().markCreatedSession("dev_1", "ses_granted");
    });

    // The eligibility lookup rejects: the (potentially stale) response must not
    // be applied or filtered, and the current snapshot and created-session mark
    // are preserved until a later authoritative request can establish
    // eligibility.
    await act(async () => {
      await result.current.refreshSessionResources();
    });
    expect(result.current.sessionResources).toEqual(snapshot);
    expect(
      useWebStore.getState().isCreatedSessionPropagating("dev_1", "ses_granted"),
    ).toBe(true);

    // A later successful lookup lets the authoritative request apply and lift
    // the created-session mark.
    await act(async () => {
      await result.current.refreshSessionResources();
    });
    expect(result.current.sessionResources.map((session) => session.id)).toEqual([
      "ses_granted",
    ]);
    expect(
      useWebStore.getState().isCreatedSessionPropagating("dev_1", "ses_granted"),
    ).toBe(false);
  });

  it("does not allow an older session response to overwrite a newer one", async () => {
    let releaseOld!: () => void;
    const old = new Promise<void>((resolve) => { releaseOld = resolve; });
    mockFetch([
      { path: "/api/resources/sessions", delay: old, body: { sessions: [{ id: "old" }] } },
      { path: "/api/resources/sessions", body: { sessions: [{ id: "new" }] } },
    ], { matchByPath: true });
    const { result } = renderHook(() => useDeviceResources({
      selectedDeviceId: "dev_1", setBusyAction: vi.fn(),
      setSessionStatusValue: vi.fn(), setSessionStatusDetailValue: vi.fn(),
      refreshProjects: vi.fn(() => Promise.resolve()),
    }));
    const first = result.current.refreshSessionResources();
    await act(async () => { await result.current.refreshSessionResources(); });
    releaseOld();
    await act(async () => { await first; });
    expect(result.current.sessionResources.map((item) => item.id)).toEqual(["new"]);
  });

  it("does not let an older project response overwrite a newer grant or revocation", async () => {
    let releaseOlder: (() => void) | undefined;
    const older = new Promise<void>((resolve) => {
      releaseOlder = resolve;
    });
    const staleProject = {
      id: "proj_stale",
      deviceId: "dev_1",
      ownerUserId: "usr_1",
      directory: "/workspace/stale",
      createdAt: "",
      updatedAt: "",
    };
    const newerProject = {
      id: "proj_newer",
      deviceId: "dev_1",
      ownerUserId: "usr_1",
      directory: "/workspace/newer",
      createdAt: "",
      updatedAt: "",
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/resources/projects")) {
        await older;
        return new Response(JSON.stringify({ projects: [staleProject] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() =>
      useDeviceResources({
        selectedDeviceId: "dev_1",
        setBusyAction: vi.fn(),
        setSessionStatusValue: vi.fn(),
        setSessionStatusDetailValue: vi.fn(),
        refreshProjects: vi.fn(() => Promise.resolve()),
      }),
    );

    // The older project list request begins before the grant/revocation lands.
    let olderRequest!: Promise<ProjectResource[]>;
    act(() => {
      olderRequest = result.current.refreshProjectResources();
    });
    // A newer grant/revocation applies the current list and must invalidate the
    // in-flight request so it can never overwrite this state.
    act(() => {
      result.current.setProjectResources([newerProject]);
    });
    expect(result.current.projectResources.map((project) => project.id)).toEqual([
      "proj_newer",
    ]);
    releaseOlder?.();
    await act(async () => {
      await olderRequest;
    });
    // The older response resolving after the newer grant/revocation must not
    // overwrite the newer list: doing so would be misread as a revocation and
    // falsely purge the still-authorized project's sessions.
    expect(result.current.projectResources.map((project) => project.id)).toEqual([
      "proj_newer",
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it("setProjectResources with authoritative:true marks the list as authoritative", () => {
    const project = {
      id: "proj_manual",
      deviceId: "dev_1",
      ownerUserId: "usr_1",
      directory: "/workspace/proj_manual",
      createdAt: "",
      updatedAt: "",
    };
    const { result } = renderHook(() =>
      useDeviceResources({
        selectedDeviceId: "dev_1",
        setBusyAction: vi.fn(),
        setSessionStatusValue: vi.fn(),
        setSessionStatusDetailValue: vi.fn(),
        refreshProjects: vi.fn(() => Promise.resolve()),
      }),
    );
    act(() => {
      result.current.setProjectResources([project], { authoritative: true });
    });
    expect(result.current.projectResources.map((p) => p.id)).toEqual(["proj_manual"]);
    expect(result.current.projectsAuthoritativelyFetched).toBe(true);
  });
  it("setProjectResources without option does not change authoritative flag", () => {
    const project = {
      id: "proj_event",
      deviceId: "dev_1",
      ownerUserId: "usr_1",
      directory: "/workspace/proj_event",
      createdAt: "",
      updatedAt: "",
    };
    const { result } = renderHook(() =>
      useDeviceResources({
        selectedDeviceId: "dev_1",
        setBusyAction: vi.fn(),
        setSessionStatusValue: vi.fn(),
        setSessionStatusDetailValue: vi.fn(),
        refreshProjects: vi.fn(() => Promise.resolve()),
      }),
    );
    act(() => {
      result.current.setProjectResources([project]);
    });
    expect(result.current.projectResources.map((p) => p.id)).toEqual(["proj_event"]);
    expect(result.current.projectsAuthoritativelyFetched).toBe(false);
  });
  it("does not let an older device response restore a deleted selection", async () => {
    let releaseOlder: (() => void) | undefined;
    const older = new Promise<void>((resolve) => {
      releaseOlder = resolve;
    });
    mockFetch(
      [
        {
          path: "/api/devices",
          delay: older,
          body: { devices: [{ id: "dev_deleted", name: "Deleted" }] },
        },
        { path: "/api/devices", body: { devices: [] } },
      ],
      { matchByPath: true },
    );
    const { result } = renderHook(() =>
      useDeviceResources({
        selectedDeviceId: "dev_deleted",
        setBusyAction: vi.fn(),
        setSessionStatusValue: vi.fn(),
        setSessionStatusDetailValue: vi.fn(),
        refreshProjects: vi.fn(() => Promise.resolve()),
      }),
    );
    const first = result.current.refreshDevices();
    await act(async () => {
      await result.current.refreshDevices();
    });
    releaseOlder?.();
    await act(async () => {
      await first;
    });

    expect(result.current.devicesRefreshing).toBe(false);
    expect(useWebStore.getState().devices).toEqual([]);
    expect(useWebStore.getState().selectedDeviceId).toBe("");
  });

  it("serializes a missed deletion purge with a later authoritative restoration", async () => {
    let releasePurge: (() => void) | undefined;
    const purgeStarted = new Promise<void>((resolve) => {
      releasePurge = resolve;
    });
    const purgeDeviceData = vi.fn(() => purgeStarted);
    const restoreDeviceData = vi.fn(async () => true);
    useWebStore.setState({
      devices: [
        {
          id: "dev_shared",
          name: "Shared",
          revoked: false,
          online: false,
          createdAt: "",
        },
      ],
    });
    useWebStore.setState({ purgeDeviceData, restoreDeviceData });
    mockFetch(
      [
        { path: "/api/devices", body: { devices: [] } },
        {
          path: "/api/devices",
          body: { devices: [{ id: "dev_shared", name: "Shared" }] },
        },
      ],
      { matchByPath: true },
    );
    const { result } = renderHook(() =>
      useDeviceResources({
        selectedDeviceId: "dev_shared",
        setBusyAction: vi.fn(),
        setSessionStatusValue: vi.fn(),
        setSessionStatusDetailValue: vi.fn(),
        refreshProjects: vi.fn(() => Promise.resolve()),
      }),
    );

    const removed = result.current.refreshDevices();
    await vi.waitFor(() =>
      expect(purgeDeviceData).toHaveBeenCalledWith("dev_shared"),
    );
    const restored = result.current.refreshDevices();
    releasePurge?.();
    await act(async () => {
      await Promise.all([removed, restored]);
    });

    expect(restoreDeviceData).toHaveBeenCalledWith(
      "dev_shared",
      expect.any(Number),
    );
    expect(useWebStore.getState().devices.map((device) => device.id)).toEqual([
      "dev_shared",
    ]);
  });

  it("does not let a stale visible list response reopen a cross-tab tombstone", async () => {
    vi.stubGlobal("indexedDB", indexedDB);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    useWebStore.setState({
      purgeDeviceData: realPurgeDeviceData,
      restoreDeviceData: realRestoreDeviceData,
    });
    let releaseOlder: (() => void) | undefined;
    const older = new Promise<void>((resolve) => {
      releaseOlder = resolve;
    });
    let now = 100;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.spyOn(indexedDbStorage, "highResNow").mockImplementation(() => now);
    mockFetch(
      [
        {
          path: "/api/devices",
          delay: older,
          body: { devices: [{ id: "dev_deleted", name: "Deleted" }] },
        },
        {
          path: "/api/devices",
          body: { devices: [{ id: "dev_deleted", name: "Deleted" }] },
        },
      ],
      { matchByPath: true },
    );
    const { result } = renderHook(() =>
      useDeviceResources({
        selectedDeviceId: "",
        setBusyAction: vi.fn(),
        setSessionStatusValue: vi.fn(),
        setSessionStatusDetailValue: vi.fn(),
        refreshProjects: vi.fn(() => Promise.resolve()),
      }),
    );

    let olderRequest: Promise<void>;
    act(() => {
      olderRequest = result.current.refreshDevices();
    });
    now = 200;
    await act(async () => {
      await useWebStore.getState().purgeDeviceData("dev_deleted");
    });
    expect(
      await withCodeMirrorStore(DELETED_DEVICES_STORE, "readonly", (store) =>
        store.get("dev_deleted"),
      ),
    ).toEqual({ createdAt: 200 });
    releaseOlder?.();
    await act(async () => {
      await olderRequest!;
    });
    const blocked = setCachedSessionMessages("dev_deleted:old", [
      { info: { id: "old", createdTime: 1 }, parts: [] },
    ]);
    await flushPendingMessageCacheWrites();
    await blocked;
    expect(await getCachedSessionMessages("dev_deleted:old")).toEqual([]);
    // The stale response (started before the tombstone) must keep the device
    // filtered from the visible store list, not expose stale authorization.
    expect(useWebStore.getState().devices.map((device) => device.id)).toEqual(
      [],
    );

    now = 300;
    await act(async () => {
      await result.current.refreshDevices();
    });
    const restored = setCachedSessionMessages("dev_deleted:new", [
      { info: { id: "new", createdTime: 1 }, parts: [] },
    ]);
    await flushPendingMessageCacheWrites();
    await restored;
    expect(await getCachedSessionMessages("dev_deleted:new")).toHaveLength(1);
    // A truly-new request started after the tombstone restores the device to
    // the visible store list.
    expect(useWebStore.getState().devices.map((device) => device.id)).toEqual([
      "dev_deleted",
    ]);

    now = 400;
    await useWebStore.getState().purgeDeviceData("dev_deleted");
    const hardDeleted = setCachedSessionMessages("dev_deleted:absent", [
      { info: { id: "absent", createdTime: 1 }, parts: [] },
    ]);
    await flushPendingMessageCacheWrites();
    await hardDeleted;
    expect(await getCachedSessionMessages("dev_deleted:absent")).toEqual([]);
  });

  it("does not let a stale session list response remove a newer session tombstone", async () => {
    vi.stubGlobal("indexedDB", indexedDB);
    vi.stubGlobal("IDBKeyRange", IDBKeyRange);
    useWebStore.setState({
      purgeSessionData: useWebStore.getState().purgeSessionData,
      restoreSessionData: useWebStore.getState().restoreSessionData,
    });
    let releaseOlder: (() => void) | undefined;
    const older = new Promise<void>((resolve) => {
      releaseOlder = resolve;
    });
    let now = 100;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.spyOn(indexedDbStorage, "highResNow").mockImplementation(() => now);
    mockFetch(
      [
        {
          path: "/api/resources/sessions",
          delay: older,
          body: { sessions: [{ id: "ses_deleted", deviceId: "dev_1" }] },
        },
        {
          path: "/api/resources/sessions",
          body: { sessions: [{ id: "ses_deleted", deviceId: "dev_1" }] },
        },
      ],
      { matchByPath: true },
    );
    const { result } = renderHook(() =>
      useDeviceResources({
        selectedDeviceId: "dev_1",
        setBusyAction: vi.fn(),
        setSessionStatusValue: vi.fn(),
        setSessionStatusDetailValue: vi.fn(),
        refreshProjects: vi.fn(() => Promise.resolve()),
      }),
    );

    let olderRequest: Promise<void>;
    act(() => {
      // Authoritative list request begins at t=100.
      olderRequest = result.current.refreshSessionResources();
    });
    now = 200;
    await act(async () => {
      // A newer tombstone lands at t=200, after the request began.
      await useWebStore.getState().purgeSessionData("dev_1", "ses_deleted");
    });
    expect(
      await withCodeMirrorStore(DELETED_SESSIONS_STORE, "readonly", (store) =>
        store.get("dev_1:ses_deleted"),
      ),
    ).toEqual({ createdAt: 200 });
    useWebStore.getState().markCreatedSession("dev_1", "ses_deleted");
    now = 300;
    releaseOlder?.();
    await act(async () => {
      await olderRequest!;
    });
    // The stale response began at t=100, before the tombstone, so it must not
    // remove it: the message cache writer stays blocked, the session stays
    // filtered from the visible list, and its created-session mark is kept.
    const blocked = setCachedSessionMessages("dev_1:ses_deleted", [
      { info: { id: "old", createdTime: 1 }, parts: [] },
    ]);
    await flushPendingMessageCacheWrites();
    await blocked;
    expect(await getCachedSessionMessages("dev_1:ses_deleted")).toEqual([]);
    expect(result.current.sessionResources.map((session) => session.id)).toEqual(
      [],
    );
    expect(
      useWebStore.getState().isCreatedSessionPropagating("dev_1", "ses_deleted"),
    ).toBe(true);

    now = 400;
    await act(async () => {
      await result.current.refreshSessionResources();
    });
    // The eligibility is awaited before the visible list applies; wait until
    // the durable tombstone is actually lifted before resuming writes.
    await vi.waitFor(async () => {
      const tombstone = await withCodeMirrorStore<
        { createdAt: number } | undefined
      >(DELETED_SESSIONS_STORE, "readonly", (store) =>
        store.get("dev_1:ses_deleted"),
      );
      expect(tombstone).toBeUndefined();
    });
    // A newer authoritative list (begun at t=400, after the tombstone) restores
    // the session to the visible list and unmarks it as created.
    expect(result.current.sessionResources.map((session) => session.id)).toEqual(
      ["ses_deleted"],
    );
    expect(
      useWebStore.getState().isCreatedSessionPropagating("dev_1", "ses_deleted"),
    ).toBe(false);
    const restored = setCachedSessionMessages("dev_1:ses_deleted", [
      { info: { id: "new", createdTime: 1 }, parts: [] },
    ]);
    await flushPendingMessageCacheWrites();
    await restored;
    expect(await getCachedSessionMessages("dev_1:ses_deleted")).toHaveLength(1);

    now = 500;
    await useWebStore.getState().purgeSessionData("dev_1", "ses_deleted");
    const hardDeleted = setCachedSessionMessages("dev_1:ses_deleted", [
      { info: { id: "absent", createdTime: 1 }, parts: [] },
    ]);
    await flushPendingMessageCacheWrites();
    await hardDeleted;
    expect(await getCachedSessionMessages("dev_1:ses_deleted")).toEqual([]);
  });

  it("preserves existing metadata on failure and only rejects strict refreshes", async () => {
    const project = {
      id: "proj_1",
      deviceId: "dev_1",
      ownerUserId: "usr_1",
      directory: "/workspace/app",
      createdAt: "",
      updatedAt: "",
    };
    mockFetch(
      [
        { path: "/api/resources/projects", body: { projects: [project] } },
        {
          path: "/api/resources/projects",
          status: 503,
          body: { error: { message: "metadata unavailable" } },
        },
        {
          path: "/api/resources/projects",
          status: 503,
          body: { error: { message: "metadata unavailable" } },
        },
      ],
      { matchByPath: true },
    );
    const { result } = renderHook(() =>
      useDeviceResources({
        selectedDeviceId: "dev_1",
        setBusyAction: vi.fn(),
        setSessionStatusValue: vi.fn(),
        setSessionStatusDetailValue: vi.fn(),
        refreshProjects: vi.fn(() => Promise.resolve()),
      }),
    );

    await act(async () => {
      await result.current.refreshProjectResources();
    });
    expect(result.current.projectResources).toEqual([project]);

    await act(async () => {
      await result.current.refreshProjectResources();
    });
    expect(result.current.projectResources).toEqual([project]);

    let strictError: unknown;
    await act(async () => {
      try {
        await result.current.refreshProjectResources({ throwOnError: true });
      } catch (err) {
        strictError = err;
      }
    });
    expect(strictError).toEqual(
      expect.objectContaining({ message: "request failed: 503" }),
    );
    expect(result.current.projectResources).toEqual([project]);
  });

  it("passes strict mode through the OpenCode project refresh before listing metadata", async () => {
    const refreshProjects = vi.fn(() =>
      Promise.reject(new Error("project refresh unavailable")),
    );
    const fetchMock = mockFetch([], { matchByPath: true });
    const { result } = renderHook(() =>
      useDeviceResources({
        selectedDeviceId: "dev_1",
        setBusyAction: vi.fn(),
        setSessionStatusValue: vi.fn(),
        setSessionStatusDetailValue: vi.fn(),
        refreshProjects,
      }),
    );

    let strictError: unknown;
    await act(async () => {
      try {
        await result.current.refreshProjectsAndResources({
          throwOnError: true,
        });
      } catch (err) {
        strictError = err;
      }
    });

    expect(strictError).toEqual(
      expect.objectContaining({ message: "project refresh unavailable" }),
    );
    expect(refreshProjects).toHaveBeenCalledWith(undefined, {
      throwOnError: true,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("treats a truncated-without-cursor catalog as deterministic terminal without hot-looping the scan", async () => {
    const project = {
      id: "proj_1",
      deviceId: "dev_1",
      ownerUserId: "usr_1",
      directory: "/workspace/app",
      createdAt: "",
      updatedAt: "",
    };
    vi.useFakeTimers();
    let catalogCalls = 0;
    let sessionCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/resources/projects/proj_1/sessions")) {
        catalogCalls++;
        return new Response(
          JSON.stringify({
            items: [{ id: "ses_incomplete", directory: "/workspace/app" }],
            preferenceRevision: 1,
            archivedCount: 0,
            truncated: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/resources/sessions")) {
        sessionCalls++;
        return new Response(JSON.stringify({ sessions: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() =>
      useDeviceResources({
        selectedDeviceId: "dev_1",
        setBusyAction: vi.fn(),
        setSessionStatusValue: vi.fn(),
        setSessionStatusDetailValue: vi.fn(),
        refreshProjects: vi.fn(() => Promise.resolve()),
      }),
    );
    act(() => {
      result.current.setProjectResources([project]);
    });
    let complete: boolean | undefined;
    await act(async () => {
      complete = await result.current.discoverRecentDeviceSessions("dev_1");
    });
    // The incomplete catalog is terminal for this activation: the pass resolves
    // without scheduling any retry so the expensive scan is never hot-looped.
    expect(complete).toBe(true);
    expect(catalogCalls).toBe(1);
    // The safe partial resources Cloud persisted are picked up via a session
    // resource refresh.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25);
    });
    expect(sessionCalls).toBeGreaterThanOrEqual(2);
    // No repeated scans at the capped backoff interval (was every 10s).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(catalogCalls).toBe(1);
    // A later pass within the same activation stays deduped (no rescan).
    await act(async () => {
      complete = await result.current.discoverRecentDeviceSessions("dev_1");
      expect(complete).toBe(true);
    });
    expect(catalogCalls).toBe(1);
    // A reconnect may attempt the incomplete catalog once again.
    await act(async () => {
      complete = await result.current.discoverRecentDeviceSessions("dev_1", {
        reconnect: true,
      });
      expect(complete).toBe(true);
    });
    expect(catalogCalls).toBe(2);
  });

  it("does not retry an invalid catalog until a new activation", async () => {
    vi.useFakeTimers();
    let catalogCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/resources/projects/proj_1/sessions")) {
        catalogCalls++;
        return new Response(JSON.stringify({ error: { code: "invalid_session_catalog", message: "invalid session catalog" } }), {
          status: 502,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ sessions: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }));
    const { result } = renderHook(() =>
      useDeviceResources({
        selectedDeviceId: "dev_1",
        setBusyAction: vi.fn(),
        setSessionStatusValue: vi.fn(),
        setSessionStatusDetailValue: vi.fn(),
        refreshProjects: vi.fn(() => Promise.resolve()),
      }),
    );
    act(() => {
      result.current.setProjectResources([{
        id: "proj_1",
        deviceId: "dev_1",
        ownerUserId: "usr_1",
        directory: "/workspace/app",
        createdAt: "",
        updatedAt: "",
      }]);
    });

    await act(async () => {
      expect(await result.current.discoverRecentDeviceSessions("dev_1", { activationKey: "first" })).toBe(true);
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(catalogCalls).toBe(1);

    await act(async () => {
      expect(await result.current.discoverRecentDeviceSessions("dev_1", { activationKey: "second" })).toBe(true);
    });
    expect(catalogCalls).toBe(2);
  });
});

describe("useDeviceResources device-list readiness", () => {
  function renderResources(selectedDeviceId = "dev_1") {
    return renderHook(() =>
      useDeviceResources({
        selectedDeviceId,
        setBusyAction: vi.fn(),
        setSessionStatusValue: vi.fn(),
        setSessionStatusDetailValue: vi.fn(),
        refreshProjects: vi.fn(() => Promise.resolve()),
      }),
    );
  }

  it("marks devices loaded after a successful empty device list", async () => {
    mockFetch([{ path: "/api/devices", body: { devices: [] } }], {
      matchByPath: true,
    });
    const { result } = renderResources();
    await act(async () => {
      await result.current.refreshDevices();
    });
    expect(result.current.devicesLoaded).toBe(true);
    expect(useWebStore.getState().devices).toEqual([]);
    expect(useWebStore.getState().selectedDeviceId).toBe("");
  });

  it("marks devices loaded after a successful populated device list", async () => {
    mockFetch(
      [
        {
          path: "/api/devices",
          body: {
            devices: [
              { id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" },
            ],
          },
        },
      ],
      { matchByPath: true },
    );
    const { result } = renderResources();
    await act(async () => {
      await result.current.refreshDevices();
    });
    expect(result.current.devicesLoaded).toBe(true);
    expect(useWebStore.getState().devices.map((device) => device.id)).toEqual([
      "dev_1",
    ]);
  });

  it("does not mark devices loaded when the first list request fails", async () => {
    mockFetch(
      [
        {
          path: "/api/devices",
          status: 503,
          body: { error: { message: "device list unavailable" } },
        },
      ],
      { matchByPath: true },
    );
    const { result } = renderResources();
    await act(async () => {
      await expect(result.current.refreshDevices()).rejects.toThrow();
    });
    expect(result.current.devicesLoaded).toBe(false);
    expect(useWebStore.getState().devices).toEqual([]);
  });

  it("keeps devices loaded and retains the list across a later transient failure", async () => {
    mockFetch(
      [
        {
          path: "/api/devices",
          body: {
            devices: [
              { id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" },
            ],
          },
        },
        {
          path: "/api/devices",
          status: 503,
          body: { error: { message: "device list unavailable" } },
        },
      ],
      { matchByPath: true },
    );
    const { result } = renderResources();
    await act(async () => {
      await result.current.refreshDevices();
    });
    expect(result.current.devicesLoaded).toBe(true);
    await act(async () => {
      await expect(result.current.refreshDevices()).rejects.toThrow();
    });
    expect(result.current.devicesLoaded).toBe(true);
    expect(useWebStore.getState().devices.map((device) => device.id)).toEqual([
      "dev_1",
    ]);
  });

  it("resets devices loaded when workspace state resets on logout or user switch", async () => {
    useWebStore.setState({
      devicesLoaded: true,
      devices: [
        { id: "dev_1", name: "Mac", revoked: false, online: true, createdAt: "" },
      ],
    });
    useWebStore.getState().resetWorkspaceState();
    expect(useWebStore.getState().devicesLoaded).toBe(false);
    expect(useWebStore.getState().devices).toEqual([]);
  });
});

describe("useDeviceResources recent session discovery retries", () => {
  function projectResource(id: string, deviceId = "dev_1") {
    return {
      id,
      deviceId,
      ownerUserId: "usr_1",
      directory: `/workspace/${id}`,
      createdAt: "",
      updatedAt: "",
    };
  }

  function renderDiscoveryResources(selectedDeviceId = "dev_1") {
    const { result, unmount, rerender } = renderHook(() =>
      useDeviceResources({
        selectedDeviceId,
        setBusyAction: vi.fn(),
        setSessionStatusValue: vi.fn(),
        setSessionStatusDetailValue: vi.fn(),
        refreshProjects: vi.fn(() => Promise.resolve()),
      }),
    );
    return { result, unmount, rerender };
  }

  function catalogResponse(items: unknown[] = []) {
    return new Response(
      JSON.stringify({
        items,
        preferenceRevision: 1,
        archivedCount: 0,
        truncated: false,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }

  function sessionsResponse() {
    return new Response(
      JSON.stringify({ sessions: [] }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }

  const CATALOG_BASE_MS = 150;

  it("retries offline through multiple failures with capped backoff until success without navigation", async () => {
    vi.useFakeTimers();
    let catalogCalls = 0;
    let sessionCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (/^\/api\/resources\/projects\/[^/]+\/sessions/.test(url)) {
        catalogCalls++;
        if (catalogCalls <= 3) throw new Error("network offline");
        return catalogResponse();
      }
      if (url === "/api/resources/sessions") {
        sessionCalls++;
        return sessionsResponse();
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const { result, unmount } = renderDiscoveryResources();
    act(() => {
      result.current.setProjectResources([projectResource("proj_1")]);
    });

    let firstComplete: boolean | undefined;
    await act(async () => {
      firstComplete = await result.current.discoverRecentDeviceSessions(
        "dev_1",
        { signal: controller.signal },
      );
    });
    // The failed pass must not mark the activation complete.
    expect(firstComplete).toBe(false);
    expect(catalogCalls).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(CATALOG_BASE_MS);
      expect(catalogCalls).toBe(2);
      await vi.advanceTimersByTimeAsync(CATALOG_BASE_MS * 2);
      expect(catalogCalls).toBe(3);
      // attempt 4 (capped doubling at 600ms) succeeds without navigation
      await vi.advanceTimersByTimeAsync(CATALOG_BASE_MS * 4);
    });
    expect(catalogCalls).toBe(4);
    // The successful background retry schedules a debounced resource refresh.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25);
    });
    expect(sessionCalls).toBeGreaterThanOrEqual(2);

    const callsAfterSuccess = catalogCalls;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(catalogCalls).toBe(callsAfterSuccess);
    // A later pass reports the project as complete without refetching.
    await act(async () => {
      const complete = await result.current.discoverRecentDeviceSessions(
        "dev_1",
        { signal: controller.signal },
      );
      expect(complete).toBe(true);
    });
    expect(catalogCalls).toBe(callsAfterSuccess);

    controller.abort();
    unmount();
  });

  it("stops retrying an unknown catalog failure after four retries until reactivation", async () => {
    vi.useFakeTimers();
    let catalogCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (/^\/api\/resources\/projects\/[^/]+\/sessions/.test(url)) {
        catalogCalls++;
        throw new Error("network offline");
      }
      if (url === "/api/resources/sessions") return sessionsResponse();
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const { result, unmount } = renderDiscoveryResources();
    act(() => {
      result.current.setProjectResources([projectResource("proj_1")]);
    });

    await act(async () => {
      await result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
        activationKey: "first",
      });
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(catalogCalls).toBe(5);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(catalogCalls).toBe(5);

    await act(async () => {
      await result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
        activationKey: "second",
      });
    });
    expect(catalogCalls).toBe(6);

    controller.abort();
    unmount();
  });

  it("never reports an activation complete while any project is still failing", async () => {
    vi.useFakeTimers();
    const catalogCalls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (/^\/api\/resources\/projects\/[^/]+\/sessions/.test(url)) {
        const id = url.split("/")[4] || "";
        catalogCalls.push(id);
        if (id === "proj_ok") return catalogResponse();
        throw new Error("network offline");
      }
      if (url === "/api/resources/sessions") return sessionsResponse();
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const { result, unmount } = renderDiscoveryResources();
    act(() => {
      result.current.setProjectResources([
        projectResource("proj_ok"),
        projectResource("proj_bad"),
      ]);
    });

    let complete: boolean | undefined;
    await act(async () => {
      complete = await result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
      });
    });
    expect(complete).toBe(false);
    expect(catalogCalls).toContain("proj_ok");
    expect(catalogCalls).toContain("proj_bad");
    // proj_ok stays complete across retries of proj_bad.
    const callsAfterFirst = catalogCalls.filter(
      (id) => id === "proj_ok",
    ).length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CATALOG_BASE_MS * 8);
    });
    expect(catalogCalls.filter((id) => id === "proj_ok")).toHaveLength(
      callsAfterFirst,
    );
    expect(catalogCalls.filter((id) => id === "proj_bad")).toHaveLength(4);

    controller.abort();
    unmount();
  });

  it("accelerates a pending retry immediately on reconnect without refetching completed projects", async () => {
    vi.useFakeTimers();
    let catalogCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (/^\/api\/resources\/projects\/[^/]+\/sessions/.test(url)) {
        catalogCalls++;
        if (catalogCalls === 1) throw new Error("network offline");
        return catalogResponse();
      }
      if (url === "/api/resources/sessions") return sessionsResponse();
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const { result, unmount } = renderDiscoveryResources();
    act(() => {
      result.current.setProjectResources([projectResource("proj_1")]);
    });

    let firstComplete: boolean | undefined;
    await act(async () => {
      firstComplete = await result.current.discoverRecentDeviceSessions(
        "dev_1",
        { signal: controller.signal },
      );
    });
    expect(firstComplete).toBe(false);
    expect(catalogCalls).toBe(1);

    let acceleratedComplete: boolean | undefined;
    await act(async () => {
      acceleratedComplete = await result.current.discoverRecentDeviceSessions(
        "dev_1",
        { signal: controller.signal, accelerate: true },
      );
    });
    // Retried immediately (no timer advance), and completed.
    expect(acceleratedComplete).toBe(true);
    expect(catalogCalls).toBe(2);

    // The superseded pending retry timer must not fire a duplicate request.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(catalogCalls).toBe(2);

    // Completed projects are never refetched by a reconnect pass.
    await act(async () => {
      const complete = await result.current.discoverRecentDeviceSessions(
        "dev_1",
        { signal: controller.signal, accelerate: true },
      );
      expect(complete).toBe(true);
    });
    expect(catalogCalls).toBe(2);

    controller.abort();
    unmount();
  });

  it("refetches completed projects once per reconnect to discover reconnect-created sessions", async () => {
    vi.useFakeTimers();
    let catalogCalls = 0;
    let sessionCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (/^\/api\/resources\/projects\/[^/]+\/sessions/.test(url)) {
        catalogCalls++;
        return catalogResponse([
          { id: "ses_reconnect_created", directory: "/workspace/proj_1" },
        ]);
      }
      if (url === "/api/resources/sessions") {
        sessionCalls++;
        return sessionsResponse();
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const { result, unmount } = renderDiscoveryResources();
    act(() => {
      result.current.setProjectResources([projectResource("proj_1")]);
    });

    let complete: boolean | undefined;
    await act(async () => {
      complete = await result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
      });
    });
    expect(complete).toBe(true);
    expect(catalogCalls).toBe(1);

    // A genuine reconnect refetches each completed project once so a session
    // created during the disconnect is discovered. In-flight dedupe and the
    // concurrency cap keep this a single request per project.
    await act(async () => {
      complete = await result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
        reconnect: true,
      });
    });
    expect(complete).toBe(true);
    expect(catalogCalls).toBe(2);

    // The reconnect-created session flows into the session resource refresh.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25);
    });
    expect(sessionCalls).toBeGreaterThanOrEqual(2);

    // A metadata refresh after the reconnect still dedupes completed projects.
    const callsAfterReconnect = catalogCalls;
    await act(async () => {
      complete = await result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
      });
      expect(complete).toBe(true);
    });
    expect(catalogCalls).toBe(callsAfterReconnect);

    // Another reconnect refetches exactly once more, never hot-looping.
    await act(async () => {
      complete = await result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
        reconnect: true,
      });
      expect(complete).toBe(true);
    });
    expect(catalogCalls).toBe(callsAfterReconnect + 1);

    controller.abort();
    unmount();
  });

  it("runs exactly one fresh catalog scan when a reconnect lands while the pre-gap request is in flight", async () => {
    vi.useFakeTimers();
    let catalogCalls = 0;
    let releasePreGap: (() => void) | undefined;
    const preGap = new Promise<void>((resolve) => {
      releasePreGap = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (/^\/api\/resources\/projects\/[^/]+\/sessions/.test(url)) {
        catalogCalls++;
        if (catalogCalls === 1) {
          await preGap;
          return catalogResponse();
        }
        return catalogResponse();
      }
      if (url === "/api/resources/sessions") return sessionsResponse();
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const { result, unmount } = renderDiscoveryResources();
    act(() => {
      result.current.setProjectResources([projectResource("proj_1")]);
    });

    // First pass starts the pre-gap catalog request and leaves it in flight.
    let firstPass!: Promise<boolean>;
    await act(async () => {
      firstPass = result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
      });
    });
    expect(catalogCalls).toBe(1);

    // Two reconnects land while the same pre-gap request is still in flight.
    let reconnectA!: Promise<boolean>;
    let reconnectB!: Promise<boolean>;
    await act(async () => {
      reconnectA = result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
        reconnect: true,
        accelerate: true,
      });
      reconnectB = result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
        reconnect: true,
        accelerate: true,
      });
    });
    // Still a single request: the reconnects do not spawn new scans yet.
    expect(catalogCalls).toBe(1);

    await act(async () => {
      releasePreGap?.();
      await Promise.all([firstPass, reconnectA, reconnectB]);
      for (let i = 0; i < 10 && catalogCalls < 2; i++) {
        await vi.advanceTimersByTimeAsync(0);
      }
    });
    // The old pre-gap request resolves, then exactly one fresh post-reconnect
    // scan runs; both reconnects coalesced into that single rerun.
    expect(catalogCalls).toBe(2);

    // No hot-looping afterwards.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(catalogCalls).toBe(2);

    controller.abort();
    unmount();
  });

  it("keeps a failed post-reconnect rerun retryable after the pre-gap request succeeded", async () => {
    vi.useFakeTimers();
    let catalogCalls = 0;
    let releasePreGap: (() => void) | undefined;
    const preGap = new Promise<void>((resolve) => {
      releasePreGap = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (/^\/api\/resources\/projects\/[^/]+\/sessions/.test(url)) {
        catalogCalls++;
        if (catalogCalls === 1) {
          await preGap;
          return catalogResponse();
        }
        // The fresh post-reconnect scan fails; only its backoff retry succeeds.
        if (catalogCalls === 2) throw new Error("network offline");
        return catalogResponse();
      }
      if (url === "/api/resources/sessions") return sessionsResponse();
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const { result, unmount } = renderDiscoveryResources();
    act(() => {
      result.current.setProjectResources([projectResource("proj_1")]);
    });

    // First pass starts the pre-gap catalog request and leaves it in flight.
    let firstPass!: Promise<boolean>;
    await act(async () => {
      firstPass = result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
      });
    });
    expect(catalogCalls).toBe(1);

    // A reconnect lands while the pre-gap request is still in flight.
    let reconnect!: Promise<boolean>;
    await act(async () => {
      reconnect = result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
        reconnect: true,
        accelerate: true,
      });
    });
    expect(catalogCalls).toBe(1);

    // The pre-gap request succeeds, then the fresh post-reconnect scan fails.
    // The pre-gap success must not mark the fresh attempt complete: the rerun
    // failure stays retryable via backoff instead of being swallowed.
    await act(async () => {
      releasePreGap?.();
      await Promise.all([firstPass, reconnect]);
    });
    expect(catalogCalls).toBe(2);

    // The capped backoff retry fires and succeeds.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CATALOG_BASE_MS);
    });
    expect(catalogCalls).toBe(3);

    // No hot-looping afterwards, and a later pass reports the project complete.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(catalogCalls).toBe(3);
    await act(async () => {
      const complete = await result.current.discoverRecentDeviceSessions(
        "dev_1",
        { signal: controller.signal },
      );
      expect(complete).toBe(true);
    });
    expect(catalogCalls).toBe(3);

    controller.abort();
    unmount();
  });

  it("surfaces a session persisted only by the backoff retry of a failed post-reconnect rerun without unrelated refresh", async () => {
    vi.useFakeTimers();
    let catalogCalls = 0;
    let sessionCalls = 0;
    let releasePreGap: (() => void) | undefined;
    const preGap = new Promise<void>((resolve) => {
      releasePreGap = resolve;
    });
    let retryCommitted = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (/^\/api\/resources\/projects\/[^/]+\/sessions/.test(url)) {
        catalogCalls++;
        if (catalogCalls === 1) {
          await preGap;
          return catalogResponse();
        }
        // The fresh post-reconnect scan fails; only its backoff retry succeeds
        // and persists a session created during the disconnect.
        if (catalogCalls === 2) throw new Error("network offline");
        retryCommitted = true;
        return catalogResponse([
          { id: "ses_retry_persisted", directory: "/workspace/proj_1" },
        ]);
      }
      if (url === "/api/resources/sessions") {
        sessionCalls++;
        return new Response(
          JSON.stringify({
            sessions: retryCommitted
              ? [{ id: "ses_retry_persisted", deviceId: "dev_1" }]
              : [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const { result, unmount } = renderDiscoveryResources();
    act(() => {
      result.current.setProjectResources([projectResource("proj_1")]);
    });

    // First pass starts the pre-gap catalog request and leaves it in flight.
    let firstPass!: Promise<boolean>;
    await act(async () => {
      firstPass = result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
      });
    });
    expect(catalogCalls).toBe(1);

    // A reconnect lands while the pre-gap request is still in flight.
    let reconnect!: Promise<boolean>;
    await act(async () => {
      reconnect = result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
        reconnect: true,
        accelerate: true,
      });
    });
    expect(catalogCalls).toBe(1);

    // The pre-gap request succeeds, then the fresh post-reconnect scan fails.
    // The reconnect pass completes after awaiting the failed rerun: its refresh
    // predates the retry's commit and sees no session yet.
    await act(async () => {
      releasePreGap?.();
      await Promise.all([firstPass, reconnect]);
    });
    expect(catalogCalls).toBe(2);
    expect(sessionCalls).toBe(1);

    // The backoff retry fires and succeeds, persisting the session.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CATALOG_BASE_MS);
    });
    expect(catalogCalls).toBe(3);
    expect(retryCommitted).toBe(true);

    // The retry success schedules a debounced session resource refresh keyed to
    // the reconnect activation (not the stale pre-gap invocation), surfacing the
    // session without any unrelated refresh.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25);
    });
    expect(result.current.sessionResources.map((session) => session.id)).toEqual(
      ["ses_retry_persisted"],
    );
    expect(sessionCalls).toBe(2);

    // No hot-looping or duplicate refresh afterwards.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(catalogCalls).toBe(3);
    expect(sessionCalls).toBe(2);

    controller.abort();
    unmount();
  });

  it("surfaces a session persisted by a reconnect rerun's backoff retry after an ordinary same-activation invocation", async () => {
    vi.useFakeTimers();
    let catalogCalls = 0;
    let sessionCalls = 0;
    let releasePreGap: (() => void) | undefined;
    const preGap = new Promise<void>((resolve) => {
      releasePreGap = resolve;
    });
    let retryCommitted = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (/^\/api\/resources\/projects\/[^/]+\/sessions/.test(url)) {
        catalogCalls++;
        if (catalogCalls === 1) {
          await preGap;
          return catalogResponse();
        }
        // The fresh post-reconnect scan fails; only its backoff retry succeeds
        // and persists a session created during the disconnect.
        if (catalogCalls === 2) throw new Error("network offline");
        retryCommitted = true;
        return catalogResponse([
          { id: "ses_retry_persisted", directory: "/workspace/proj_1" },
        ]);
      }
      if (url === "/api/resources/sessions") {
        sessionCalls++;
        return new Response(
          JSON.stringify({
            sessions: retryCommitted
              ? [{ id: "ses_retry_persisted", deviceId: "dev_1" }]
              : [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const { result, unmount } = renderDiscoveryResources();
    act(() => {
      result.current.setProjectResources([projectResource("proj_1")]);
    });

    // First pass starts the pre-gap catalog request and leaves it in flight.
    let firstPass!: Promise<boolean>;
    await act(async () => {
      firstPass = result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
      });
    });
    expect(catalogCalls).toBe(1);

    // A reconnect queues a rerun, then an ordinary same-activation discovery
    // invocation lands while the pre-gap request is still in flight: it must
    // neither cancel the queued rerun nor invalidate the rerun's retry.
    let reconnect!: Promise<boolean>;
    let ordinary!: Promise<boolean>;
    await act(async () => {
      reconnect = result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
        reconnect: true,
        accelerate: true,
      });
      ordinary = result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
      });
    });
    expect(catalogCalls).toBe(1);

    // The pre-gap request succeeds, then the fresh post-reconnect scan fails
    // and leaves a backoff retry pending. The reconnect and ordinary passes
    // both refresh session resources before the retry commits and see nothing.
    await act(async () => {
      releasePreGap?.();
      await Promise.all([firstPass, reconnect, ordinary]);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(catalogCalls).toBe(2);
    expect(sessionCalls).toBe(2);
    expect(result.current.sessionResources).toEqual([]);

    // The rerun's backoff retry fires and succeeds, persisting the session.
    // Its session resource refresh must still apply: the ordinary invocation
    // bumped the global discovery invocation generation, but the route/device
    // activation generation and the rerun signal are unchanged.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CATALOG_BASE_MS);
    });
    expect(catalogCalls).toBe(3);
    expect(retryCommitted).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(25);
    });
    expect(result.current.sessionResources.map((session) => session.id)).toEqual(
      ["ses_retry_persisted"],
    );
    expect(sessionCalls).toBe(3);

    // No hot-looping or duplicate refresh afterwards.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(catalogCalls).toBe(3);
    expect(sessionCalls).toBe(3);

    controller.abort();
    unmount();
  });

  it("suppresses a reconnect rerun retry's session refresh when the device switches while the retry is in flight", async () => {
    vi.useFakeTimers();
    let catalogCalls = 0;
    let sessionCalls = 0;
    let releasePreGap: (() => void) | undefined;
    const preGap = new Promise<void>((resolve) => {
      releasePreGap = resolve;
    });
    let releaseRetry: (() => void) | undefined;
    const retryGate = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });
    let retryCommitted = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (/^\/api\/resources\/projects\/[^/]+\/sessions/.test(url)) {
        catalogCalls++;
        if (catalogCalls === 1) {
          await preGap;
          return catalogResponse();
        }
        // The fresh post-reconnect scan fails; the backoff retry is gated.
        if (catalogCalls === 2) throw new Error("network offline");
        await retryGate;
        retryCommitted = true;
        return catalogResponse([
          { id: "ses_retry_persisted", directory: "/workspace/proj_1" },
        ]);
      }
      if (url === "/api/resources/sessions") {
        sessionCalls++;
        return sessionsResponse();
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const { result, rerender, unmount } = renderHook(
      (props: { selectedDeviceId: string }) =>
        useDeviceResources({
          selectedDeviceId: props.selectedDeviceId,
          setBusyAction: vi.fn(),
          setSessionStatusValue: vi.fn(),
          setSessionStatusDetailValue: vi.fn(),
          refreshProjects: vi.fn(() => Promise.resolve()),
        }),
      { initialProps: { selectedDeviceId: "dev_1" } },
    );
    act(() => {
      result.current.setProjectResources([projectResource("proj_1")]);
    });

    // First pass starts the pre-gap catalog request and leaves it in flight.
    let firstPass!: Promise<boolean>;
    await act(async () => {
      firstPass = result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
      });
    });
    expect(catalogCalls).toBe(1);

    // A reconnect queues a rerun while the pre-gap request is in flight.
    let reconnect!: Promise<boolean>;
    await act(async () => {
      reconnect = result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
        reconnect: true,
        accelerate: true,
      });
    });

    // The pre-gap request succeeds, then the fresh post-reconnect scan fails
    // and schedules a backoff retry; the reconnect pass refreshes session
    // resources before the retry commits.
    await act(async () => {
      releasePreGap?.();
      await Promise.all([firstPass, reconnect]);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(catalogCalls).toBe(2);
    expect(sessionCalls).toBe(1);

    // The backoff retry fires and is still in flight when the device switches.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CATALOG_BASE_MS);
    });
    expect(catalogCalls).toBe(3);

    rerender({ selectedDeviceId: "dev_2" });
    // The retry still commits for the stale activation, but its session
    // resource refresh is suppressed: the switch superseded that activation.
    await act(async () => {
      releaseRetry?.();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(25);
    });
    expect(retryCommitted).toBe(true);
    expect(sessionCalls).toBe(1);
    expect(result.current.sessionResources).toEqual([]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(catalogCalls).toBe(3);
    expect(sessionCalls).toBe(1);

    controller.abort();
    unmount();
  });

  it("suppresses a reconnect rerun retry's session refresh when the activation ends while the retry is in flight", async () => {
    vi.useFakeTimers();
    let catalogCalls = 0;
    let sessionCalls = 0;
    let releasePreGap: (() => void) | undefined;
    const preGap = new Promise<void>((resolve) => {
      releasePreGap = resolve;
    });
    let releaseRetry: (() => void) | undefined;
    const retryGate = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });
    let retryCommitted = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (/^\/api\/resources\/projects\/[^/]+\/sessions/.test(url)) {
        catalogCalls++;
        if (catalogCalls === 1) {
          await preGap;
          return catalogResponse();
        }
        // The fresh post-reconnect scan fails; the backoff retry is gated.
        if (catalogCalls === 2) throw new Error("network offline");
        await retryGate;
        retryCommitted = true;
        return catalogResponse([
          { id: "ses_retry_persisted", directory: "/workspace/proj_1" },
        ]);
      }
      if (url === "/api/resources/sessions") {
        sessionCalls++;
        return sessionsResponse();
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const { result, unmount } = renderDiscoveryResources();
    act(() => {
      result.current.setProjectResources([projectResource("proj_1")]);
    });

    let firstPass!: Promise<boolean>;
    await act(async () => {
      firstPass = result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
      });
    });
    expect(catalogCalls).toBe(1);
    let reconnect!: Promise<boolean>;
    await act(async () => {
      reconnect = result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
        reconnect: true,
        accelerate: true,
      });
    });

    // The pre-gap request succeeds, then the fresh post-reconnect scan fails
    // and schedules a backoff retry; the reconnect pass refreshes session
    // resources before the retry commits.
    await act(async () => {
      releasePreGap?.();
      await Promise.all([firstPass, reconnect]);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(catalogCalls).toBe(2);
    expect(sessionCalls).toBe(1);

    // The backoff retry fires and is still in flight when the activation ends.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CATALOG_BASE_MS);
    });
    expect(catalogCalls).toBe(3);

    controller.abort();
    // The retry still commits for the ended activation, but its session
    // resource refresh is suppressed: the rerun signal is aborted.
    await act(async () => {
      releaseRetry?.();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(25);
    });
    expect(retryCommitted).toBe(true);
    expect(sessionCalls).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(catalogCalls).toBe(3);
    expect(sessionCalls).toBe(1);

    unmount();
  });

  it("suppresses a reconnect rerun retry's session refresh when the hook unmounts while the retry is in flight", async () => {
    vi.useFakeTimers();
    let catalogCalls = 0;
    let sessionCalls = 0;
    let releasePreGap: (() => void) | undefined;
    const preGap = new Promise<void>((resolve) => {
      releasePreGap = resolve;
    });
    let releaseRetry: (() => void) | undefined;
    const retryGate = new Promise<void>((resolve) => {
      releaseRetry = resolve;
    });
    let retryCommitted = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (/^\/api\/resources\/projects\/[^/]+\/sessions/.test(url)) {
        catalogCalls++;
        if (catalogCalls === 1) {
          await preGap;
          return catalogResponse();
        }
        // The fresh post-reconnect scan fails; the backoff retry is gated.
        if (catalogCalls === 2) throw new Error("network offline");
        await retryGate;
        retryCommitted = true;
        return catalogResponse([
          { id: "ses_retry_persisted", directory: "/workspace/proj_1" },
        ]);
      }
      if (url === "/api/resources/sessions") {
        sessionCalls++;
        return sessionsResponse();
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const { result, unmount } = renderDiscoveryResources();
    act(() => {
      result.current.setProjectResources([projectResource("proj_1")]);
    });

    let firstPass!: Promise<boolean>;
    await act(async () => {
      firstPass = result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
      });
    });
    expect(catalogCalls).toBe(1);
    let reconnect!: Promise<boolean>;
    await act(async () => {
      reconnect = result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
        reconnect: true,
        accelerate: true,
      });
    });

    // The pre-gap request succeeds, then the fresh post-reconnect scan fails
    // and schedules a backoff retry; the reconnect pass refreshes session
    // resources before the retry commits.
    await act(async () => {
      releasePreGap?.();
      await Promise.all([firstPass, reconnect]);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(catalogCalls).toBe(2);
    expect(sessionCalls).toBe(1);

    // The backoff retry fires and is still in flight when the hook unmounts.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CATALOG_BASE_MS);
    });
    expect(catalogCalls).toBe(3);

    unmount();
    // The retry still commits, but the unmounted hook must never schedule a
    // session resource refresh.
    await act(async () => {
      releaseRetry?.();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(25);
    });
    expect(retryCommitted).toBe(true);
    expect(sessionCalls).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(catalogCalls).toBe(3);
    expect(sessionCalls).toBe(1);
  });

  it("treats a post-reconnect rerun incomplete as terminal after the pre-gap request succeeded", async () => {
    vi.useFakeTimers();
    let catalogCalls = 0;
    let releasePreGap: (() => void) | undefined;
    const preGap = new Promise<void>((resolve) => {
      releasePreGap = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (/^\/api\/resources\/projects\/[^/]+\/sessions/.test(url)) {
        catalogCalls++;
        if (catalogCalls === 1) {
          await preGap;
          return catalogResponse();
        }
        // The fresh post-reconnect scan returns a truncated-without-cursor
        // catalog: deterministic terminal for this activation.
        return new Response(
          JSON.stringify({
            items: [{ id: "ses_incomplete", directory: "/workspace/proj_1" }],
            preferenceRevision: 1,
            archivedCount: 0,
            truncated: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/resources/sessions") return sessionsResponse();
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const { result, unmount } = renderDiscoveryResources();
    act(() => {
      result.current.setProjectResources([projectResource("proj_1")]);
    });

    let firstPass!: Promise<boolean>;
    await act(async () => {
      firstPass = result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
      });
    });
    expect(catalogCalls).toBe(1);

    let reconnect!: Promise<boolean>;
    await act(async () => {
      reconnect = result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
        reconnect: true,
        accelerate: true,
      });
    });
    expect(catalogCalls).toBe(1);

    // The pre-gap request succeeds, then the fresh post-reconnect scan is
    // incomplete. The pre-gap success must not mask it as complete: the rerun
    // incomplete is terminal and must not be hot-looped.
    await act(async () => {
      releasePreGap?.();
      await Promise.all([firstPass, reconnect]);
    });
    expect(catalogCalls).toBe(2);

    // No repeated scans at the capped backoff interval.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(120_000);
    });
    expect(catalogCalls).toBe(2);

    // A later reconnect may attempt the incomplete catalog once again.
    await act(async () => {
      const complete = await result.current.discoverRecentDeviceSessions(
        "dev_1",
        { signal: controller.signal, reconnect: true },
      );
      expect(complete).toBe(true);
    });
    expect(catalogCalls).toBe(3);

    controller.abort();
    unmount();
  });

  it("surfaces a session persisted only by the post-reconnect rerun in session resources", async () => {
    vi.useFakeTimers();
    let catalogCalls = 0;
    let sessionCalls = 0;
    let releasePreGap: (() => void) | undefined;
    let releaseRerun: (() => void) | undefined;
    const preGap = new Promise<void>((resolve) => {
      releasePreGap = resolve;
    });
    const rerunGate = new Promise<void>((resolve) => {
      releaseRerun = resolve;
    });
    let rerunCommitted = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (/^\/api\/resources\/projects\/[^/]+\/sessions/.test(url)) {
        catalogCalls++;
        if (catalogCalls === 1) {
          await preGap;
          return catalogResponse();
        }
        // The fresh post-reconnect scan commits only once released.
        await rerunGate;
        rerunCommitted = true;
        return catalogResponse([
          { id: "ses_gap_created", directory: "/workspace/proj_1" },
        ]);
      }
      if (url === "/api/resources/sessions") {
        sessionCalls++;
        return new Response(
          JSON.stringify({
            sessions: rerunCommitted
              ? [{ id: "ses_gap_created", deviceId: "dev_1" }]
              : [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const { result, unmount } = renderDiscoveryResources();
    act(() => {
      result.current.setProjectResources([projectResource("proj_1")]);
    });

    // First pass starts the pre-gap catalog request and leaves it in flight.
    let firstPass!: Promise<boolean>;
    await act(async () => {
      firstPass = result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
      });
    });
    expect(catalogCalls).toBe(1);

    // A reconnect lands while the pre-gap request is still in flight.
    let reconnect!: Promise<boolean>;
    await act(async () => {
      reconnect = result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
        reconnect: true,
        accelerate: true,
      });
    });
    expect(catalogCalls).toBe(1);

    // Settle the pre-gap request; the rerun fires but has not committed yet.
    await act(async () => {
      releasePreGap?.();
      for (let i = 0; i < 10; i++) {
        await vi.advanceTimersByTimeAsync(0);
      }
    });
    expect(catalogCalls).toBe(2);

    // Let the fresh rerun scan commit, then complete the reconnect pass.
    await act(async () => {
      releaseRerun?.();
      await Promise.all([firstPass, reconnect]);
      for (let i = 0; i < 10; i++) {
        await vi.advanceTimersByTimeAsync(0);
      }
    });
    // The reconnect pass refreshed session resources only after the rerun
    // committed, so the session persisted only by the rerun is visible.
    expect(result.current.sessionResources.map((session) => session.id)).toEqual(
      ["ses_gap_created"],
    );
    expect(sessionCalls).toBeGreaterThanOrEqual(1);

    controller.abort();
    unmount();
  });

  it("does not cancel a queued reconnect rerun when an ordinary same-activation invocation lands", async () => {
    vi.useFakeTimers();
    let catalogCalls = 0;
    let sessionCalls = 0;
    let releasePreGap: (() => void) | undefined;
    let releaseRerun: (() => void) | undefined;
    const preGap = new Promise<void>((resolve) => {
      releasePreGap = resolve;
    });
    const rerunGate = new Promise<void>((resolve) => {
      releaseRerun = resolve;
    });
    let rerunCommitted = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (/^\/api\/resources\/projects\/[^/]+\/sessions/.test(url)) {
        catalogCalls++;
        if (catalogCalls === 1) {
          await preGap;
          return catalogResponse();
        }
        // The fresh post-reconnect scan commits only once released.
        await rerunGate;
        rerunCommitted = true;
        return catalogResponse([
          { id: "ses_gap_created", directory: "/workspace/proj_1" },
        ]);
      }
      if (url === "/api/resources/sessions") {
        sessionCalls++;
        return new Response(
          JSON.stringify({
            sessions: rerunCommitted
              ? [{ id: "ses_gap_created", deviceId: "dev_1" }]
              : [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const { result, unmount } = renderDiscoveryResources();
    act(() => {
      result.current.setProjectResources([projectResource("proj_1")]);
    });

    // First pass starts the pre-gap catalog request and leaves it in flight.
    let firstPass!: Promise<boolean>;
    await act(async () => {
      firstPass = result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
      });
    });
    expect(catalogCalls).toBe(1);

    // A reconnect queues a rerun, then an ordinary same-activation discovery
    // invocation arrives before the pre-gap request settles. The ordinary
    // invocation must not cancel the queued rerun.
    let reconnect!: Promise<boolean>;
    let ordinary!: Promise<boolean>;
    await act(async () => {
      reconnect = result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
        reconnect: true,
        accelerate: true,
      });
      ordinary = result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
      });
    });
    expect(catalogCalls).toBe(1);

    // Settle the pre-gap request: the queued rerun still fires exactly once.
    await act(async () => {
      releasePreGap?.();
      for (let i = 0; i < 10; i++) {
        await vi.advanceTimersByTimeAsync(0);
      }
    });
    expect(catalogCalls).toBe(2);

    // Let the fresh rerun scan commit, then complete all passes. The reconnect
    // pass waited for the rerun, so it (not the earlier ordinary refresh) is
    // the one to surface the session persisted only by the rerun.
    await act(async () => {
      releaseRerun?.();
      await Promise.all([firstPass, reconnect, ordinary]);
      for (let i = 0; i < 10; i++) {
        await vi.advanceTimersByTimeAsync(0);
      }
    });
    expect(result.current.sessionResources.map((session) => session.id)).toEqual(
      ["ses_gap_created"],
    );
    expect(sessionCalls).toBeGreaterThanOrEqual(1);

    // No hot-looping afterwards.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(catalogCalls).toBe(2);

    controller.abort();
    unmount();
  });

  it("cancels the post-reconnect rerun when the activation ends before the pre-gap request settles", async () => {
    vi.useFakeTimers();
    let catalogCalls = 0;
    let releasePreGap: (() => void) | undefined;
    const preGap = new Promise<void>((resolve) => {
      releasePreGap = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (/^\/api\/resources\/projects\/[^/]+\/sessions/.test(url)) {
        catalogCalls++;
        if (catalogCalls === 1) {
          await preGap;
          if (controller.signal.aborted) {
            throw new DOMException("aborted", "AbortError");
          }
          return catalogResponse();
        }
        return catalogResponse();
      }
      if (url === "/api/resources/sessions") return sessionsResponse();
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const { result, unmount } = renderDiscoveryResources();
    act(() => {
      result.current.setProjectResources([projectResource("proj_1")]);
    });

    let firstPass!: Promise<boolean>;
    await act(async () => {
      firstPass = result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
      });
    });
    expect(catalogCalls).toBe(1);
    await act(async () => {
      void result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
        reconnect: true,
        accelerate: true,
      });
    });

    // The activation ends while the pre-gap request is still in flight: the
    // recorded rerun must be cancelled, not fired after the old request settles.
    controller.abort();
    await act(async () => {
      releasePreGap?.();
      await firstPass;
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(catalogCalls).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(catalogCalls).toBe(1);

    unmount();
  });

  it("cancels the post-reconnect rerun when the device switches before the pre-gap request settles", async () => {
    vi.useFakeTimers();
    let catalogCalls = 0;
    let releasePreGap: (() => void) | undefined;
    const preGap = new Promise<void>((resolve) => {
      releasePreGap = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (/^\/api\/resources\/projects\/[^/]+\/sessions/.test(url)) {
        catalogCalls++;
        if (catalogCalls === 1) {
          await preGap;
          return catalogResponse();
        }
        return catalogResponse();
      }
      if (url === "/api/resources/sessions") return sessionsResponse();
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const { result, rerender } = renderHook(
      (props: { selectedDeviceId: string }) =>
        useDeviceResources({
          selectedDeviceId: props.selectedDeviceId,
          setBusyAction: vi.fn(),
          setSessionStatusValue: vi.fn(),
          setSessionStatusDetailValue: vi.fn(),
          refreshProjects: vi.fn(() => Promise.resolve()),
        }),
      { initialProps: { selectedDeviceId: "dev_1" } },
    );
    act(() => {
      result.current.setProjectResources([projectResource("proj_1")]);
    });

    let firstPass!: Promise<boolean>;
    await act(async () => {
      firstPass = result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
      });
    });
    expect(catalogCalls).toBe(1);
    await act(async () => {
      void result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
        reconnect: true,
        accelerate: true,
      });
    });

    // The selected device switches before the pre-gap request settles: the
    // recorded rerun is cancelled, not fired for the stale device.
    rerender({ selectedDeviceId: "dev_2" });
    await act(async () => {
      releasePreGap?.();
      await firstPass;
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(catalogCalls).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(catalogCalls).toBe(1);

    controller.abort();
  });

  it("cancels the post-reconnect rerun on unmount before the pre-gap request settles", async () => {
    vi.useFakeTimers();
    let catalogCalls = 0;
    let releasePreGap: (() => void) | undefined;
    const preGap = new Promise<void>((resolve) => {
      releasePreGap = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (/^\/api\/resources\/projects\/[^/]+\/sessions/.test(url)) {
        catalogCalls++;
        if (catalogCalls === 1) {
          await preGap;
          return catalogResponse();
        }
        return catalogResponse();
      }
      if (url === "/api/resources/sessions") return sessionsResponse();
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const { result, unmount } = renderDiscoveryResources();
    act(() => {
      result.current.setProjectResources([projectResource("proj_1")]);
    });

    let firstPass!: Promise<boolean>;
    await act(async () => {
      firstPass = result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
      });
    });
    expect(catalogCalls).toBe(1);
    await act(async () => {
      void result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
        reconnect: true,
        accelerate: true,
      });
    });

    // The hook unmounts before the pre-gap request settles: the recorded rerun
    // is cancelled, not fired after the old request settles.
    unmount();
    await act(async () => {
      releasePreGap?.();
      await firstPass;
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(catalogCalls).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(catalogCalls).toBe(1);
  });

  it("dedupes a project metadata refresh re-trigger without refetching completed projects", async () => {
    const catalogCalls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (/^\/api\/resources\/projects\/[^/]+\/sessions/.test(url)) {
        catalogCalls.push(url.split("/")[4] || "");
        return catalogResponse();
      }
      if (url === "/api/resources/sessions") return sessionsResponse();
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const { result, unmount } = renderDiscoveryResources();
    act(() => {
      result.current.setProjectResources([projectResource("proj_1")]);
    });

    await act(async () => {
      await result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
      });
    });
    expect(catalogCalls).toEqual(["proj_1"]);

    // A metadata refresh reveals a second project; only it is discovered.
    act(() => {
      result.current.setProjectResources([
        projectResource("proj_1"),
        projectResource("proj_2"),
      ]);
    });
    await act(async () => {
      await result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
      });
    });
    expect(catalogCalls).toEqual(["proj_1", "proj_2"]);

    // Repeating the same metadata snapshot re-fetches nothing.
    act(() => {
      result.current.setProjectResources([
        projectResource("proj_1"),
        projectResource("proj_2"),
      ]);
    });
    await act(async () => {
      const complete = await result.current.discoverRecentDeviceSessions(
        "dev_1",
        { signal: controller.signal },
      );
      expect(complete).toBe(true);
    });
    expect(catalogCalls).toEqual(["proj_1", "proj_2"]);

    controller.abort();
    unmount();
  });

  it("cancels pending discovery retries on unmount", async () => {
    vi.useFakeTimers();
    let catalogCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (/^\/api\/resources\/projects\/[^/]+\/sessions/.test(url)) {
        catalogCalls++;
        throw new Error("network offline");
      }
      if (url === "/api/resources/sessions") return sessionsResponse();
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const { result, unmount } = renderDiscoveryResources();
    act(() => {
      result.current.setProjectResources([projectResource("proj_1")]);
    });
    await act(async () => {
      await result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
      });
    });
    expect(catalogCalls).toBe(1);

    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(catalogCalls).toBe(1);
  });

  it("cancels pending discovery retries when the selected device switches", async () => {
    vi.useFakeTimers();
    let catalogCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (/^\/api\/resources\/projects\/[^/]+\/sessions/.test(url)) {
        catalogCalls++;
        throw new Error("network offline");
      }
      if (url === "/api/resources/sessions") return sessionsResponse();
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const { result, rerender } = renderHook(
      (props: { selectedDeviceId: string }) =>
        useDeviceResources({
          selectedDeviceId: props.selectedDeviceId,
          setBusyAction: vi.fn(),
          setSessionStatusValue: vi.fn(),
          setSessionStatusDetailValue: vi.fn(),
          refreshProjects: vi.fn(() => Promise.resolve()),
        }),
      { initialProps: { selectedDeviceId: "dev_1" } },
    );
    act(() => {
      result.current.setProjectResources([projectResource("proj_1")]);
    });
    await act(async () => {
      await result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
      });
    });
    expect(catalogCalls).toBe(1);

    rerender({ selectedDeviceId: "dev_2" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(catalogCalls).toBe(1);
    controller.abort();
  });

  it("serializes recent catalog discovery to protect the Agent heavy queue", async () => {
    const projects = ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"].map(
      (id) => projectResource(id),
    );
    let started = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const releases: Array<() => void> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (/^\/api\/resources\/projects\/[^/]+\/sessions/.test(url)) {
        started++;
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return new Promise<Response>((resolve) => {
          releases.push(() => {
            inFlight--;
            resolve(catalogResponse());
          });
        });
      }
      if (url === "/api/resources/sessions") return sessionsResponse();
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const { result, unmount } = renderDiscoveryResources();
    act(() => {
      result.current.setProjectResources(projects);
    });

    let pass: Promise<boolean>;
    act(() => {
      pass = result.current.discoverRecentDeviceSessions("dev_1", {
        signal: controller.signal,
      });
    });
    await vi.waitFor(() => expect(started).toBe(1));
    expect(maxInFlight).toBe(1);

    await act(async () => {
      releases.shift()?.();
    });
    for (let expected = 2; expected <= projects.length; expected++) {
      await vi.waitFor(() => expect(started).toBe(expected));
      await act(async () => {
        releases.shift()?.();
      });
    }
    await act(async () => {
      await pass;
    });
    expect(maxInFlight).toBe(1);

    controller.abort();
    unmount();
  });
});

describe("useDeviceResources purge signal integration", () => {
  function renderResources(selectedDeviceId = "dev_1") {
    return renderHook(() =>
      useDeviceResources({
        selectedDeviceId,
        setBusyAction: vi.fn(),
        setSessionStatusValue: vi.fn(),
        setSessionStatusDetailValue: vi.fn(),
        refreshProjects: vi.fn(() => Promise.resolve()),
      }),
    );
  }

  const session = (id: string, deviceId = "dev_1") => ({
    id,
    deviceId,
    ownerUserId: "user",
    seenAt: "",
  });
  const project = (id: string, deviceId = "dev_1") => ({
    id,
    deviceId,
    ownerUserId: "user",
    directory: `/workspace/${id}`,
    createdAt: "",
    updatedAt: "",
  });

  it("removes a purged session from hook-visible resource state while preserving unrelated sessions", () => {
    const { result } = renderResources();
    act(() => {
      result.current.setSessionResources([
        session("ses_purged"),
        session("ses_kept"),
      ]);
      result.current.setMySharedSessions([session("ses_purged")]);
    });
    act(() => {
      publishIndexedDbPurgeSignal({
        scope: "session",
        deviceId: "dev_1",
        sessionId: "ses_purged",
      });
    });
    expect(result.current.sessionResources.map((item) => item.id)).toEqual([
      "ses_kept",
    ]);
    expect(result.current.mySharedSessions).toEqual([]);
  });

  it("removes a purged session from hook-visible resources when IndexedDB is unavailable", async () => {
    // With IndexedDB unavailable the durable tombstone cannot be written, but
    // deleteCachedSessionMessages must still publish the session purge signal
    // so mounted same-tab subscribers remove the session from hook-visible
    // resources instead of leaving revoked data visible.
    vi.stubGlobal("indexedDB", undefined);
    const { result } = renderResources();
    act(() => {
      result.current.setSessionResources([
        session("ses_purged"),
        session("ses_kept"),
      ]);
      result.current.setMySharedSessions([session("ses_purged")]);
    });
    await act(async () => {
      await deleteCachedSessionMessages("dev_1:ses_purged");
    });
    expect(result.current.sessionResources.map((item) => item.id)).toEqual([
      "ses_kept",
    ]);
    expect(result.current.mySharedSessions).toEqual([]);
  });

  it("removes a purged device's sessions and projects while preserving unrelated entries", () => {
    const { result } = renderResources("dev_1");
    act(() => {
      result.current.setSessionResources([
        session("ses_gone", "dev_gone"),
        session("ses_kept", "dev_kept"),
      ]);
      result.current.setMySharedSessions([
        session("shared_gone", "dev_gone"),
        session("shared_kept", "dev_kept"),
      ]);
      result.current.setProjectResources([
        project("proj_gone", "dev_gone"),
        project("proj_kept", "dev_kept"),
      ]);
      result.current.setMySharedProjects([
        project("shared_proj_gone", "dev_gone"),
        project("shared_proj_kept", "dev_kept"),
      ]);
    });
    act(() => {
      publishIndexedDbPurgeSignal({ scope: "device", deviceId: "dev_gone" });
    });
    expect(result.current.sessionResources.map((item) => item.id)).toEqual([
      "ses_kept",
    ]);
    expect(result.current.mySharedSessions.map((item) => item.id)).toEqual([
      "shared_kept",
    ]);
    expect(result.current.projectResources.map((item) => item.id)).toEqual([
      "proj_kept",
    ]);
    expect(result.current.mySharedProjects.map((item) => item.id)).toEqual([
      "shared_proj_kept",
    ]);
  });

  it("removes only the purged project's directory on the purged device across all resource lists", () => {
    const { result } = renderResources();
    const projectAt = (id: string, deviceId: string, directory: string) => ({
      ...project(id, deviceId),
      directory,
    });
    const sessionAt = (id: string, deviceId: string, directory: string) => ({
      ...session(id, deviceId),
      directory,
    });
    act(() => {
      result.current.setProjectResources([
        projectAt("proj_gone", "dev_1", "/workspace/gone"),
        projectAt("proj_other_dir", "dev_1", "/workspace/other"),
        projectAt("proj_other_dev", "dev_2", "/workspace/gone"),
      ]);
      result.current.setMySharedProjects([
        projectAt("shared_proj_gone", "dev_1", "/workspace/gone"),
        projectAt("shared_proj_other_dir", "dev_1", "/workspace/other"),
        projectAt("shared_proj_other_dev", "dev_2", "/workspace/gone"),
      ]);
      result.current.setSessionResources([
        sessionAt("ses_gone", "dev_1", "/workspace/gone"),
        sessionAt("ses_other_dir", "dev_1", "/workspace/other"),
        sessionAt("ses_other_dev", "dev_2", "/workspace/gone"),
      ]);
      result.current.setMySharedSessions([
        sessionAt("shared_ses_gone", "dev_1", "/workspace/gone"),
        sessionAt("shared_ses_other_dir", "dev_1", "/workspace/other"),
        sessionAt("shared_ses_other_dev", "dev_2", "/workspace/gone"),
      ]);
    });
    act(() => {
      publishIndexedDbPurgeSignal({
        scope: "project",
        deviceId: "dev_1",
        projectPath: "/workspace/gone",
      });
    });
    // Only the matching device + directory is dropped. A same-device other
    // directory and the same directory on another device stay visible: a
    // project purge is not a device-wide or account-wide revocation.
    expect(result.current.projectResources.map((item) => item.id)).toEqual([
      "proj_other_dir",
      "proj_other_dev",
    ]);
    expect(result.current.mySharedProjects.map((item) => item.id)).toEqual([
      "shared_proj_other_dir",
      "shared_proj_other_dev",
    ]);
    expect(result.current.sessionResources.map((item) => item.id)).toEqual([
      "ses_other_dir",
      "ses_other_dev",
    ]);
    expect(result.current.mySharedSessions.map((item) => item.id)).toEqual([
      "shared_ses_other_dir",
      "shared_ses_other_dev",
    ]);
  });

  it("clears hook-visible resource state on a global purge signal", () => {
    const { result } = renderResources();
    act(() => {
      result.current.setSessionResources([session("ses_a"), session("ses_b")]);
      result.current.setMySharedSessions([session("shared_a")]);
      result.current.setProjectResources([project("proj_a")]);
      result.current.setMySharedProjects([project("shared_proj_a")]);
    });
    act(() => {
      publishIndexedDbPurgeSignal({ scope: "global" });
    });
    expect(result.current.sessionResources).toEqual([]);
    expect(result.current.mySharedSessions).toEqual([]);
    expect(result.current.projectResources).toEqual([]);
    expect(result.current.mySharedProjects).toEqual([]);
  });

  it("does not let an in-flight session response commit after a purge signal lands between eligibility read and set state", async () => {
    let releaseEligibility!: (keys: string[]) => void;
    const eligibilityGate = new Promise<string[]>((resolve) => {
      releaseEligibility = resolve;
    });
    const eligibility = vi.spyOn(
      indexedDbStorage,
      "getIndexedDbSessionTombstoneKeys",
    );
    eligibility.mockReturnValue(eligibilityGate);
    mockFetch(
      [
        {
          path: "/api/resources/sessions",
          body: { sessions: [session("ses_purged")] },
        },
      ],
      { matchByPath: true },
    );
    const { result } = renderResources();
    act(() => {
      // The response would show ses_purged, so the eligibility snapshot below
      // precedes the purge. An unrelated session stays visible throughout.
      result.current.setSessionResources([
        session("ses_purged"),
        session("ses_kept"),
      ]);
    });

    let refreshing: Promise<void>;
    act(() => {
      refreshing = result.current.refreshSessionResources();
    });
    // Let the session list request resolve so the eligibility read is pending.
    await vi.waitFor(() => expect(eligibility).toHaveBeenCalled());

    // The eligibility read (tombstone snapshot) completes, then the purge
    // signal arrives before the response's setState: the generation bump makes
    // the stale response fail its post-eligibility check.
    act(() => {
      releaseEligibility([]);
      publishIndexedDbPurgeSignal({
        scope: "session",
        deviceId: "dev_1",
        sessionId: "ses_purged",
      });
    });
    await act(async () => {
      await refreshing;
    });
    expect(result.current.sessionResources.map((item) => item.id)).toEqual([
      "ses_kept",
    ]);
  });

  it("does not let a pre-session-purge my-shares response repopulate, but a newer response may", async () => {
    let releaseShares: (() => void) | undefined;
    const sharesGate = new Promise<void>((resolve) => {
      releaseShares = resolve;
    });
    let shareCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/shares/mine")) {
        shareCalls++;
        if (shareCalls === 1) {
          await sharesGate;
          return new Response(
            JSON.stringify({
              projects: [project("shared_proj", "dev_1")],
              sessions: [
                session("ses_purged", "dev_1"),
                session("ses_kept", "dev_1"),
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            projects: [project("shared_proj_new", "dev_1")],
            sessions: [session("ses_kept", "dev_1")],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderResources();
    act(() => {
      result.current.setMySharedProjects([project("shared_proj", "dev_1")]);
      result.current.setMySharedSessions([
        session("ses_purged", "dev_1"),
        session("ses_kept", "dev_1"),
      ]);
    });

    let refreshing!: Promise<void>;
    act(() => {
      refreshing = result.current.refreshMyShares();
    });
    // The session purge lands while the pre-purge share list response is still
    // in flight, then the stale response resolves.
    act(() => {
      publishIndexedDbPurgeSignal({
        scope: "session",
        deviceId: "dev_1",
        sessionId: "ses_purged",
      });
      releaseShares?.();
    });
    await act(async () => {
      await refreshing;
    });
    // The pre-purge response cannot repopulate the purged session.
    expect(result.current.mySharedSessions.map((item) => item.id)).toEqual([
      "ses_kept",
    ]);
    expect(result.current.mySharedProjects.map((item) => item.id)).toEqual([
      "shared_proj",
    ]);

    // A newer refresh started after the purge may apply its response.
    await act(async () => {
      await result.current.refreshMyShares();
    });
    expect(result.current.mySharedSessions.map((item) => item.id)).toEqual([
      "ses_kept",
    ]);
    expect(result.current.mySharedProjects.map((item) => item.id)).toEqual([
      "shared_proj_new",
    ]);
  });

  it("does not let a pre-device-purge my-shares response repopulate, but a newer response may", async () => {
    let releaseShares: (() => void) | undefined;
    const sharesGate = new Promise<void>((resolve) => {
      releaseShares = resolve;
    });
    let shareCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/shares/mine")) {
        shareCalls++;
        if (shareCalls === 1) {
          await sharesGate;
          return new Response(
            JSON.stringify({
              projects: [
                project("shared_proj_gone", "dev_gone"),
                project("shared_proj_kept", "dev_kept"),
              ],
              sessions: [
                session("shared_ses_gone", "dev_gone"),
                session("shared_ses_kept", "dev_kept"),
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            projects: [project("shared_proj_kept", "dev_kept")],
            sessions: [session("shared_ses_kept", "dev_kept")],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderResources();
    act(() => {
      result.current.setMySharedProjects([
        project("shared_proj_gone", "dev_gone"),
        project("shared_proj_kept", "dev_kept"),
      ]);
      result.current.setMySharedSessions([
        session("shared_ses_gone", "dev_gone"),
        session("shared_ses_kept", "dev_kept"),
      ]);
    });

    let refreshing!: Promise<void>;
    act(() => {
      refreshing = result.current.refreshMyShares();
    });
    // The device purge lands while the pre-purge share list response is still
    // in flight, then the stale response resolves.
    act(() => {
      publishIndexedDbPurgeSignal({ scope: "device", deviceId: "dev_gone" });
      releaseShares?.();
    });
    await act(async () => {
      await refreshing;
    });
    // The pre-purge response cannot repopulate the purged device's resources.
    expect(result.current.mySharedSessions.map((item) => item.id)).toEqual([
      "shared_ses_kept",
    ]);
    expect(result.current.mySharedProjects.map((item) => item.id)).toEqual([
      "shared_proj_kept",
    ]);

    // A newer refresh started after the purge may apply its response.
    await act(async () => {
      await result.current.refreshMyShares();
    });
    expect(result.current.mySharedSessions.map((item) => item.id)).toEqual([
      "shared_ses_kept",
    ]);
    expect(result.current.mySharedProjects.map((item) => item.id)).toEqual([
      "shared_proj_kept",
    ]);
  });

  it("does not let a pre-global-purge my-shares response repopulate, but a newer response may", async () => {
    let releaseShares: (() => void) | undefined;
    const sharesGate = new Promise<void>((resolve) => {
      releaseShares = resolve;
    });
    let shareCalls = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/shares/mine")) {
        shareCalls++;
        if (shareCalls === 1) {
          await sharesGate;
          return new Response(
            JSON.stringify({
              projects: [project("shared_proj", "dev_1")],
              sessions: [session("shared_ses", "dev_1")],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            projects: [project("shared_proj_after", "dev_1")],
            sessions: [session("shared_ses_after", "dev_1")],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderResources();
    act(() => {
      result.current.setMySharedProjects([project("shared_proj", "dev_1")]);
      result.current.setMySharedSessions([session("shared_ses", "dev_1")]);
    });

    let refreshing!: Promise<void>;
    act(() => {
      refreshing = result.current.refreshMyShares();
    });
    // The global purge lands while the pre-purge share list response is still
    // in flight, then the stale response resolves.
    act(() => {
      publishIndexedDbPurgeSignal({ scope: "global" });
      releaseShares?.();
    });
    await act(async () => {
      await refreshing;
    });
    // The pre-purge response cannot repopulate the cleared shared lists.
    expect(result.current.mySharedSessions).toEqual([]);
    expect(result.current.mySharedProjects).toEqual([]);

    // A newer refresh started after the purge may apply its response.
    await act(async () => {
      await result.current.refreshMyShares();
    });
    expect(result.current.mySharedSessions.map((item) => item.id)).toEqual([
      "shared_ses_after",
    ]);
    expect(result.current.mySharedProjects.map((item) => item.id)).toEqual([
      "shared_proj_after",
    ]);
  });

  it("removes its purge signal subscription on unmount", () => {
    const { result, unmount } = renderResources();
    act(() => {
      result.current.setSessionResources([session("ses_a")]);
    });
    unmount();
    expect(() =>
      publishIndexedDbPurgeSignal({
        scope: "session",
        deviceId: "dev_1",
        sessionId: "ses_a",
      }),
    ).not.toThrow();
  });
});
