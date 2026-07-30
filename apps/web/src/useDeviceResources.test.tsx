import { act, renderHook } from "@testing-library/react";
import { IDBKeyRange, indexedDB } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch, resetStore } from "./App.testUtils";
import { DELETED_DEVICES_STORE, withCodeMirrorStore } from "./indexedDbStorage";
import {
  flushPendingMessageCacheWrites,
  getCachedSessionMessages,
  setCachedSessionMessages,
} from "./messageCacheDb";
import { useDeviceResources } from "./useDeviceResources";
import { useWebStore } from "./store";

const realPurgeDeviceData = useWebStore.getState().purgeDeviceData;
const realRestoreDeviceData = useWebStore.getState().restoreDeviceData;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetStore();
});

describe("useDeviceResources project metadata refresh", () => {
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
    const restoreDeviceData = vi.fn(async () => undefined);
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

    now = 400;
    await useWebStore.getState().purgeDeviceData("dev_deleted");
    const hardDeleted = setCachedSessionMessages("dev_deleted:absent", [
      { info: { id: "absent", createdTime: 1 }, parts: [] },
    ]);
    await flushPendingMessageCacheWrites();
    await hardDeleted;
    expect(await getCachedSessionMessages("dev_deleted:absent")).toEqual([]);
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
});
