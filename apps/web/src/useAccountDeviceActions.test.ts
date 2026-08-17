import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBKeyRange, indexedDB } from "fake-indexeddb";
import type { FormEvent } from "react";
import { notifications } from "@mantine/notifications";
import { registerDevice } from "./api";
import { useWebStore } from "./store";
import { useAccountDeviceActions } from "./useAccountDeviceActions";
import { resetPromptAttachmentDraftStateForTests } from "./promptAttachmentDraftDb";

vi.mock("@mantine/notifications", () => ({
  notifications: {
    show: vi.fn(),
  },
}));

vi.mock("./api", () => ({
  logFrontend: vi.fn(),
  registerDevice: vi.fn(),
}));

const clearAllPromptAttachmentDraftsMock = vi.fn(() => Promise.resolve());
vi.mock("./promptAttachmentDraftDb", async () => {
  const actual = await vi.importActual<typeof import("./promptAttachmentDraftDb")>("./promptAttachmentDraftDb");
  return {
    ...actual,
    clearAllPromptAttachmentDrafts: (...args: Parameters<typeof actual.clearAllPromptAttachmentDrafts>) =>
      clearAllPromptAttachmentDraftsMock(...args),
  };
});

async function deleteDatabaseForTests(): Promise<void> {
  const request = indexedDB.deleteDatabase("code-mirror-web-state");
  await new Promise<void>((resolve, reject) => {
    request.onsuccess = () => resolve();
    request.onerror = () => reject(new Error("Failed to delete test database"));
    request.onblocked = () => reject(new Error("Test database delete blocked"));
  });
}

function makeOptions(overrides: Partial<Parameters<typeof useAccountDeviceActions>[0]> = {}) {
  return {
    clearLocalAuth: vi.fn(),
    refreshDevices: vi.fn(async () => {}),
    resetAuthForms: vi.fn(),
    resetPasswordForm: vi.fn(),
    resetWorkspaceState: vi.fn(),
    setBusyAction: vi.fn(),
    setError: vi.fn(),
    setEventState: vi.fn(),
    setMySharedProjects: vi.fn(),
    setMySharedSessions: vi.fn(),
    setProjectResources: vi.fn(),
    setSelectedDeviceId: vi.fn(),
    setSessionResources: vi.fn(),
    setSessionStatus: vi.fn(),
    setSessionStatusDetailValue: vi.fn(),
    signOut: vi.fn(async () => {}),
    ...overrides,
  };
}

beforeEach(async () => {
  vi.stubGlobal("indexedDB", indexedDB);
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  resetPromptAttachmentDraftStateForTests();
  await deleteDatabaseForTests();
  vi.mocked(notifications.show).mockReset();
  clearAllPromptAttachmentDraftsMock.mockReset();
  clearAllPromptAttachmentDraftsMock.mockResolvedValue(undefined);
  useWebStore.setState({});
});

afterEach(async () => {
  resetPromptAttachmentDraftStateForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await deleteDatabaseForTests();
});

describe("useAccountDeviceActions submitLogout", () => {
  it("shows orange partial cleanup notification when server succeeds but attachment clear fails", async () => {
    clearAllPromptAttachmentDraftsMock.mockRejectedValueOnce(new Error("indexeddb error"));
    const clearLocalAuth = vi.fn();
    const { result } = renderHook(() =>
      useAccountDeviceActions(makeOptions({ clearLocalAuth })),
    );

    await act(async () => {
      await result.current.submitLogout();
    });

    expect(clearLocalAuth).not.toHaveBeenCalled();
    const call = vi.mocked(notifications.show).mock.calls[0]?.[0] as unknown as Record<string, string>;
    expect(call.title).toBe("Partial cleanup");
    expect(call.color).toBe("orange");
    expect(call.message).toContain("saved attachments could not be cleared");
  });

  it("shows red warning when server sign-out fails but local cleanup still runs", async () => {
    const clearLocalAuth = vi.fn();
    const resetWorkspaceState = vi.fn();
    const signOut = vi.fn(async () => {
      throw new Error("network error");
    });
    const { result } = renderHook(() =>
      useAccountDeviceActions(makeOptions({ clearLocalAuth, resetWorkspaceState, signOut })),
    );

    await act(async () => {
      await result.current.submitLogout();
    });

    expect(clearLocalAuth).toHaveBeenCalled();
    expect(resetWorkspaceState).toHaveBeenCalled();
    const call = vi.mocked(notifications.show).mock.calls[0]?.[0] as unknown as Record<string, string>;
    expect(call.title).toBe("Sign-out incomplete");
    expect(call.title).not.toContain("Signed out");
    expect(call.color).toBe("red");
    expect(call.message).toContain("server sign-out failed");
    expect(call.message).toContain("Local session state was cleared");
    expect(call.message).toContain("Reload the page");
  });

  it("mentions attachment cache failure in server-failure warning when both fail", async () => {
    clearAllPromptAttachmentDraftsMock.mockRejectedValueOnce(new Error("indexeddb error"));
    const clearLocalAuth = vi.fn();
    const signOut = vi.fn(async () => {
      throw new Error("network error");
    });
    const { result } = renderHook(() =>
      useAccountDeviceActions(makeOptions({ clearLocalAuth, signOut })),
    );

    await act(async () => {
      await result.current.submitLogout();
    });

    expect(clearLocalAuth).toHaveBeenCalled();
    const call = vi.mocked(notifications.show).mock.calls[0]?.[0] as unknown as Record<string, string>;
    expect(call.title).toBe("Sign-out incomplete");
    expect(call.color).toBe("red");
    expect(call.message).toContain("server sign-out failed");
    expect(call.message).toContain("attachment cache could not be cleared");
  });

  it("performs local cleanup even when server sign-out fails", async () => {
    const clearLocalAuth = vi.fn();
    const resetWorkspaceState = vi.fn();
    const resetAuthForms = vi.fn();
    const signOut = vi.fn(async () => {
      throw new Error("network error");
    });
    const { result } = renderHook(() =>
      useAccountDeviceActions(
        makeOptions({ clearLocalAuth, resetWorkspaceState, resetAuthForms, signOut }),
      ),
    );

    await act(async () => {
      await result.current.submitLogout();
    });

    expect(clearLocalAuth).toHaveBeenCalled();
    expect(resetWorkspaceState).toHaveBeenCalled();
    expect(resetAuthForms).toHaveBeenCalled();
  });

  it("submitDevice sends the chosen backendKind and resets it afterwards", async () => {
    const registerDeviceMock = vi.mocked(registerDevice);
    registerDeviceMock.mockResolvedValue({
      device: {
        id: "dev_new",
        name: "Pi box",
        backendKind: "pi",
        revoked: false,
        online: false,
        createdAt: "",
      },
      token: "tok_new",
    });
    const setSelectedDeviceId = vi.fn();
    const refreshDevices = vi.fn(async () => {});
    const { result } = renderHook(() =>
      useAccountDeviceActions(makeOptions({ setSelectedDeviceId, refreshDevices })),
    );

    await act(async () => {
      result.current.setDeviceName("Pi box");
      result.current.setDeviceBackendKind("pi");
    });

    await act(async () => {
      await result.current.submitDevice(new Event("submit") as unknown as FormEvent);
    });

    expect(registerDeviceMock).toHaveBeenCalledWith("Pi box", "pi");
    expect(setSelectedDeviceId).toHaveBeenCalledWith("dev_new");
    expect(result.current.deviceBackendKind).toBe("opencode");
  });

  it("submitDevice sends hybrid backendKind and resets it to opencode afterwards", async () => {
    const registerDeviceMock = vi.mocked(registerDevice);
    registerDeviceMock.mockResolvedValue({
      device: {
        id: "dev_new",
        name: "Hybrid box",
        backendKind: "hybrid",
        revoked: false,
        online: false,
        createdAt: "",
      },
      token: "tok_new",
    });
    const setSelectedDeviceId = vi.fn();
    const refreshDevices = vi.fn(async () => {});
    const { result } = renderHook(() =>
      useAccountDeviceActions(makeOptions({ setSelectedDeviceId, refreshDevices })),
    );

    await act(async () => {
      result.current.setDeviceName("Hybrid box");
      result.current.setDeviceBackendKind("hybrid");
    });

    await act(async () => {
      await result.current.submitDevice(new Event("submit") as unknown as FormEvent);
    });

    expect(registerDeviceMock).toHaveBeenCalledWith("Hybrid box", "hybrid");
    expect(setSelectedDeviceId).toHaveBeenCalledWith("dev_new");
    expect(result.current.deviceBackendKind).toBe("opencode");
  });
});
