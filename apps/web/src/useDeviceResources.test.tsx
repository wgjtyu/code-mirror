import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockFetch, resetStore } from "./App.testUtils";
import { useDeviceResources } from "./useDeviceResources";

afterEach(() => {
  vi.restoreAllMocks();
  resetStore();
});

describe("useDeviceResources project metadata refresh", () => {
  it("preserves existing metadata on failure and only rejects strict refreshes", async () => {
    const project = { id: "proj_1", deviceId: "dev_1", ownerUserId: "usr_1", directory: "/workspace/app", createdAt: "", updatedAt: "" };
    mockFetch([
      { path: "/api/resources/projects", body: { projects: [project] } },
      { path: "/api/resources/projects", status: 503, body: { error: { message: "metadata unavailable" } } },
      { path: "/api/resources/projects", status: 503, body: { error: { message: "metadata unavailable" } } },
    ], { matchByPath: true });
    const { result } = renderHook(() => useDeviceResources({
      selectedDeviceId: "dev_1",
      setBusyAction: vi.fn(),
      setSessionStatusValue: vi.fn(),
      setSessionStatusDetailValue: vi.fn(),
      refreshProjects: vi.fn(() => Promise.resolve()),
    }));

    await act(async () => { await result.current.refreshProjectResources(); });
    expect(result.current.projectResources).toEqual([project]);

    await act(async () => { await result.current.refreshProjectResources(); });
    expect(result.current.projectResources).toEqual([project]);

    let strictError: unknown;
    await act(async () => {
      try {
        await result.current.refreshProjectResources({ throwOnError: true });
      } catch (err) {
        strictError = err;
      }
    });
    expect(strictError).toEqual(expect.objectContaining({ message: "request failed: 503" }));
    expect(result.current.projectResources).toEqual([project]);
  });

  it("passes strict mode through the OpenCode project refresh before listing metadata", async () => {
    const refreshProjects = vi.fn(() => Promise.reject(new Error("project refresh unavailable")));
    const fetchMock = mockFetch([], { matchByPath: true });
    const { result } = renderHook(() => useDeviceResources({
      selectedDeviceId: "dev_1",
      setBusyAction: vi.fn(),
      setSessionStatusValue: vi.fn(),
      setSessionStatusDetailValue: vi.fn(),
      refreshProjects,
    }));

    let strictError: unknown;
    await act(async () => {
      try {
        await result.current.refreshProjectsAndResources({ throwOnError: true });
      } catch (err) {
        strictError = err;
      }
    });

    expect(strictError).toEqual(expect.objectContaining({ message: "project refresh unavailable" }));
    expect(refreshProjects).toHaveBeenCalledWith(undefined, { throwOnError: true });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
