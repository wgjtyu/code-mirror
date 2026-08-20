import { renderHook, act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useConsoleBootstrap } from "./useConsoleBootstrap";
import { useWebStore } from "./store";
import { resetStore } from "./App.testUtils";

const setVisibilityState = (state: string) => {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state,
  });
};

function makeOptions(overrides: {
  backendKind?: "opencode" | "pi" | "hybrid";
  backendResolved?: boolean;
  selectedDeviceId?: string;
  auth?: string;
}) {
  return {
    auth: overrides.auth ?? "authenticated",
    backendKind: overrides.backendKind,
    backendResolved: overrides.backendResolved ?? true,
    refreshDevices: vi.fn().mockResolvedValue(undefined),
    refreshMyShares: vi.fn().mockResolvedValue(undefined),
    refreshPendingPermissions: vi.fn().mockResolvedValue(false),
    refreshPendingQuestions: vi.fn().mockResolvedValue(false),
    refreshProjectResources: vi.fn().mockResolvedValue(undefined),
    refreshProjects: vi.fn().mockResolvedValue(undefined),
    refreshSessionResources: vi.fn().mockResolvedValue(undefined),
    selectedDeviceId: overrides.selectedDeviceId ?? "dev_1",
    sessionsLength: 0,
    setError: vi.fn(),
    setAccessResourcesReady: vi.fn(),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  resetStore();
});

describe("useConsoleBootstrap pending refresh gating", () => {
  describe("initial bootstrap effect", () => {
    it("calls refreshPendingPermissions and refreshPendingQuestions for hybrid backend", async () => {
      const options = makeOptions({ backendKind: "hybrid" });
      renderHook(() => useConsoleBootstrap(options));
      await act(async () => {});
      expect(options.refreshPendingPermissions).toHaveBeenCalledTimes(1);
      expect(options.refreshPendingQuestions).toHaveBeenCalledTimes(1);
      expect(options.refreshPendingQuestions).toHaveBeenCalledWith("bootstrap");
    });

    it("calls refreshPendingPermissions and refreshPendingQuestions for opencode backend", async () => {
      const options = makeOptions({ backendKind: "opencode" });
      renderHook(() => useConsoleBootstrap(options));
      await act(async () => {});
      expect(options.refreshPendingPermissions).toHaveBeenCalledTimes(1);
      expect(options.refreshPendingQuestions).toHaveBeenCalledTimes(1);
    });

    it("calls refreshPendingPermissions and refreshPendingQuestions for legacy (undefined) backend", async () => {
      const options = makeOptions({ backendKind: undefined });
      renderHook(() => useConsoleBootstrap(options));
      await act(async () => {});
      expect(options.refreshPendingPermissions).toHaveBeenCalledTimes(1);
      expect(options.refreshPendingQuestions).toHaveBeenCalledTimes(1);
    });

    it("does NOT call refreshPendingPermissions or refreshPendingQuestions for pi backend", async () => {
      const options = makeOptions({ backendKind: "pi" });
      renderHook(() => useConsoleBootstrap(options));
      await act(async () => {});
      expect(options.refreshPendingPermissions).not.toHaveBeenCalled();
      expect(options.refreshPendingQuestions).not.toHaveBeenCalled();
    });

    it("waits until the selected device backend is resolved", async () => {
      const options = makeOptions({ backendResolved: false });
      renderHook(() => useConsoleBootstrap(options));
      await act(async () => {});
      expect(options.refreshProjects).not.toHaveBeenCalled();
      expect(options.refreshPendingPermissions).not.toHaveBeenCalled();
      expect(options.refreshPendingQuestions).not.toHaveBeenCalled();
    });
  });

  describe("pageshow handler", () => {
    beforeEach(() => {
      setVisibilityState("hidden");
    });

    it("calls refresh on pageshow for hybrid backend", async () => {
      const options = makeOptions({ backendKind: "hybrid" });
      renderHook(() => useConsoleBootstrap(options));
      await act(async () => {});
      options.refreshPendingPermissions.mockClear();
      options.refreshPendingQuestions.mockClear();
      await act(async () => {
        window.dispatchEvent(new Event("pageshow"));
      });
      expect(options.refreshPendingPermissions).toHaveBeenCalledTimes(1);
      expect(options.refreshPendingQuestions).toHaveBeenCalledTimes(1);
      expect(options.refreshPendingQuestions).toHaveBeenCalledWith("pageshow");
    });

    it("does NOT call refresh on pageshow for pi backend", async () => {
      const options = makeOptions({ backendKind: "pi" });
      renderHook(() => useConsoleBootstrap(options));
      await act(async () => {});
      options.refreshPendingPermissions.mockClear();
      options.refreshPendingQuestions.mockClear();
      await act(async () => {
        window.dispatchEvent(new Event("pageshow"));
      });
      expect(options.refreshPendingPermissions).not.toHaveBeenCalled();
      expect(options.refreshPendingQuestions).not.toHaveBeenCalled();
    });
  });

  describe("visibilitychange handler", () => {
    beforeEach(() => {
      setVisibilityState("hidden");
    });

    it("calls refresh on visibilitychange to visible for hybrid backend", async () => {
      const options = makeOptions({ backendKind: "hybrid" });
      renderHook(() => useConsoleBootstrap(options));
      await act(async () => {});
      options.refreshPendingPermissions.mockClear();
      options.refreshPendingQuestions.mockClear();
      setVisibilityState("visible");
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(options.refreshPendingPermissions).toHaveBeenCalledTimes(1);
      expect(options.refreshPendingQuestions).toHaveBeenCalledTimes(1);
      expect(options.refreshPendingQuestions).toHaveBeenCalledWith("visibility-visible");
    });

    it("does NOT call refresh on visibilitychange to visible for pi backend", async () => {
      const options = makeOptions({ backendKind: "pi" });
      renderHook(() => useConsoleBootstrap(options));
      await act(async () => {});
      options.refreshPendingPermissions.mockClear();
      options.refreshPendingQuestions.mockClear();
      setVisibilityState("visible");
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(options.refreshPendingPermissions).not.toHaveBeenCalled();
      expect(options.refreshPendingQuestions).not.toHaveBeenCalled();
    });

    it("does NOT call refresh on visibilitychange to hidden for hybrid backend", async () => {
      setVisibilityState("visible");
      const options = makeOptions({ backendKind: "hybrid" });
      renderHook(() => useConsoleBootstrap(options));
      await act(async () => {});
      options.refreshPendingPermissions.mockClear();
      options.refreshPendingQuestions.mockClear();
      setVisibilityState("hidden");
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(options.refreshPendingPermissions).not.toHaveBeenCalled();
      expect(options.refreshPendingQuestions).not.toHaveBeenCalled();
    });
  });

  describe("stale pending state clearing on pi backend", () => {
    it("clears pending permissions and questions for the selected device when backend is pi", async () => {
      useWebStore.setState({
        pendingPermissions: [
          { id: "perm_1", deviceId: "dev_1", projectPath: "/proj", sessionID: "ses_1", title: "Perm", createdAt: 1 },
          { id: "perm_2", deviceId: "dev_2", projectPath: "/proj", sessionID: "ses_1", title: "Perm Other", createdAt: 1 },
        ],
        pendingQuestions: [
          { id: "q_1", deviceId: "dev_1", projectPath: "/proj", sessionID: "ses_1", questions: [], createdAt: 1 },
          { id: "q_2", deviceId: "dev_2", projectPath: "/proj", sessionID: "ses_1", questions: [], createdAt: 1 },
        ],
      });
      const options = makeOptions({ backendKind: "pi" });
      renderHook(() => useConsoleBootstrap(options));
      await act(async () => {});
      const state = useWebStore.getState();
      expect(state.pendingPermissions.map((p) => p.id)).toEqual(["perm_2"]);
      expect(state.pendingQuestions.map((q) => q.id)).toEqual(["q_2"]);
    });

    it("does NOT clear pending state for hybrid backend", async () => {
      useWebStore.setState({
        pendingPermissions: [
          { id: "perm_1", deviceId: "dev_1", projectPath: "/proj", sessionID: "ses_1", title: "Perm", createdAt: 1 },
        ],
        pendingQuestions: [
          { id: "q_1", deviceId: "dev_1", projectPath: "/proj", sessionID: "ses_1", questions: [], createdAt: 1 },
        ],
      });
      const options = makeOptions({ backendKind: "hybrid" });
      renderHook(() => useConsoleBootstrap(options));
      await act(async () => {});
      const state = useWebStore.getState();
      expect(state.pendingPermissions.map((p) => p.id)).toEqual(["perm_1"]);
      expect(state.pendingQuestions.map((q) => q.id)).toEqual(["q_1"]);
    });

    it("clears stale state when switching from hybrid to pi", async () => {
      useWebStore.setState({
        pendingPermissions: [
          { id: "perm_1", deviceId: "dev_1", projectPath: "/proj", sessionID: "ses_1", title: "Perm", createdAt: 1 },
        ],
        pendingQuestions: [
          { id: "q_1", deviceId: "dev_1", projectPath: "/proj", sessionID: "ses_1", questions: [], createdAt: 1 },
        ],
      });
      const options = makeOptions({ backendKind: "hybrid" });
      const { rerender } = renderHook(() => useConsoleBootstrap(options));
      await act(async () => {});
      expect(useWebStore.getState().pendingPermissions).toHaveLength(1);
      expect(useWebStore.getState().pendingQuestions).toHaveLength(1);
      options.refreshPendingPermissions.mockClear();
      rerender();
      await act(async () => {});
      expect(useWebStore.getState().pendingPermissions).toHaveLength(1);
      expect(useWebStore.getState().pendingQuestions).toHaveLength(1);
    });
  });
});
