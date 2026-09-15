import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { listPiModels, opencode, RequestError } from "./api";
import { useModelManagement } from "./useModelManagement";
import { usePiModelManagement } from "./usePiModelManagement";

vi.mock("./api", async () => ({
  ...await vi.importActual<typeof import("./api")>("./api"),
  listPiModels: vi.fn(),
  opencode: vi.fn(),
}));

const mockedListPiModels = vi.mocked(listPiModels);
const mockedOpencode = vi.mocked(opencode);

function options() {
  return {
    accountId: "usr_1",
    auth: "authenticated",
    selectedDeviceId: "dev_1",
    selectedSessionId: "pis_1",
    setSelectedSessionModel: vi.fn(),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((complete, fail) => {
    resolve = complete;
    reject = fail;
  });
  return { promise, reject, resolve };
}

describe("usePiModelManagement", () => {
  beforeEach(() => {
    mockedListPiModels.mockReset();
    mockedOpencode.mockReset();
  });

  it("loads Pi-only and hybrid Pi sessions without OpenCode model requests", async () => {
    mockedListPiModels.mockResolvedValue({ models: [], current: null });
    let current = options();
    const { rerender } = renderHook(() => usePiModelManagement(current));

    await waitFor(() => expect(mockedListPiModels).toHaveBeenCalledWith(
      "dev_1",
      "pis_1",
      { signal: expect.any(AbortSignal) },
    ));
    current = { ...current, selectedDeviceId: "hybrid_dev", selectedSessionId: "pis_hybrid" };
    rerender();
    await waitFor(() => expect(mockedListPiModels).toHaveBeenCalledWith(
      "hybrid_dev",
      "pis_hybrid",
      { signal: expect.any(AbortSignal) },
    ));
    expect(mockedOpencode).not.toHaveBeenCalled();
  });

  it("does not load without a selected Pi session", async () => {
    const current = { ...options(), selectedSessionId: "ses_opencode" };
    const { result } = renderHook(() => usePiModelManagement(current));
    await act(async () => {});
    expect(result.current).toEqual({ models: [], status: "idle", refresh: expect.any(Function) });
    expect(mockedListPiModels).not.toHaveBeenCalled();
  });

  it("refresh preserves existing models while reloading the catalog", async () => {
    const first = { models: [{ providerId: "p", modelId: "m", name: "Old" }], current: null };
    const second = { models: [{ providerId: "p", modelId: "m2", name: "New" }], current: null };
    const slow = deferred<typeof second>();
    mockedListPiModels.mockResolvedValueOnce(first).mockReturnValueOnce(slow.promise);
    const current = options();
    const { result } = renderHook(() => usePiModelManagement(current));

    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(result.current.models.map((model) => model.modelID)).toEqual(["m"]);

    let refreshed!: () => void;
    act(() => {
      refreshed = result.current.refresh;
    });
    act(() => {
      refreshed();
    });
    expect(result.current.status).toBe("loading");
    expect(result.current.models.map((model) => model.modelID)).toEqual(["m"]);

    await act(async () => {
      slow.resolve(second);
      await slow.promise;
    });
    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(result.current.models.map((model) => model.modelID)).toEqual(["m2"]);
  });

  it("maps safe metadata and applies authoritative current selection", async () => {
    mockedListPiModels.mockResolvedValue({
      models: [
        {
          providerId: "anthropic",
          providerName: " Anthropic ",
          modelId: "claude-sonnet",
          name: " Sonnet ",
          contextWindow: 200000,
          maxOutputTokens: 8192,
          reasoning: true,
        },
      ],
      current: { providerId: "anthropic", modelId: "claude-sonnet", thinkingLevel: "high" },
    });
    const current = options();
    const { result } = renderHook(() => usePiModelManagement(current));

    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(result.current.models).toEqual([{
      key: "anthropic/claude-sonnet",
      providerID: "anthropic",
      providerName: "Anthropic",
      modelID: "claude-sonnet",
      name: "Sonnet",
      context: 200000,
      output: 8192,
      reasoning: true,
    }]);
    expect(result.current.models[0]).not.toHaveProperty("attachment");
    expect(result.current.models[0]).not.toHaveProperty("toolCall");
    expect(current.setSelectedSessionModel).toHaveBeenCalledWith("pis_1", {
      providerID: "anthropic",
      modelID: "claude-sonnet",
      thinkingLevel: "high",
    });
  });

  it("preserves legal model IDs up to the protocol byte limit", async () => {
    const modelId = "m".repeat(512);
    mockedListPiModels.mockResolvedValue({
      models: [{ providerId: "local", modelId }],
      current: { providerId: "local", modelId },
    });
    const current = options();
    const { result } = renderHook(() => usePiModelManagement(current));

    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(result.current.models[0]?.modelID).toBe(modelId);
    expect(current.setSelectedSessionModel).toHaveBeenCalledWith("pis_1", { providerID: "local", modelID: modelId });
  });

  it.each([
    ["noncanonical IDs", { models: [{ providerId: " local", modelId: "model" }], current: null }],
    ["overlong multibyte IDs", { models: [{ providerId: "local", modelId: "界".repeat(171) }], current: null }],
    ["unknown catalog fields", { models: [], current: null, cwd: "/private/workspace" }],
    ["unknown model fields", { models: [{ providerId: "local", modelId: "model", baseUrl: "https://secret.invalid" }], current: null }],
    ["unknown current fields", { models: [{ providerId: "local", modelId: "model" }], current: { providerId: "local", modelId: "model", nativeId: "hidden" } }],
    ["invalid thinking level", { models: [{ providerId: "local", modelId: "model" }], current: { providerId: "local", modelId: "model", thinkingLevel: "ultra" } }],
    ["unlisted current", { models: [{ providerId: "local", modelId: "model" }], current: { providerId: "local", modelId: "missing" } }],
    ["duplicate models", { models: [{ providerId: "local", modelId: "model" }, { providerId: "local", modelId: "model" }], current: null }],
  ])("rejects %s", async (_name, response) => {
    mockedListPiModels.mockResolvedValue(response as never);
    const current = options();
    const { result } = renderHook(() => usePiModelManagement(current));
    await waitFor(() => expect(result.current.status).toBe("error"));
    expect(result.current.models).toEqual([]);
    expect(current.setSelectedSessionModel).not.toHaveBeenCalled();
  });

  it("clears a persisted choice that is absent from an authoritative catalog", async () => {
    mockedListPiModels.mockResolvedValue({
      models: [{ providerId: "openai", modelId: "gpt-5" }],
      current: null,
    });
    const current = options();
    renderHook(() => usePiModelManagement(current));
    await waitFor(() => expect(current.setSelectedSessionModel).toHaveBeenCalledWith("pis_1", undefined));
  });

  it("ignores stale account, device, and session responses", async () => {
    const stale = deferred<Awaited<ReturnType<typeof listPiModels>>>();
    const active = deferred<Awaited<ReturnType<typeof listPiModels>>>();
    mockedListPiModels.mockReturnValueOnce(stale.promise).mockReturnValueOnce(active.promise);
    let current = options();
    const staleSetter = current.setSelectedSessionModel;
    const { rerender, result } = renderHook(() => usePiModelManagement(current));
    await waitFor(() => expect(mockedListPiModels).toHaveBeenCalledTimes(1));

    current = {
      ...current,
      accountId: "usr_2",
      selectedDeviceId: "dev_2",
      selectedSessionId: "pis_2",
      setSelectedSessionModel: vi.fn(),
    };
    rerender();
    await waitFor(() => expect(mockedListPiModels).toHaveBeenCalledTimes(2));
    await act(async () => stale.resolve({
      models: [{ providerId: "stale", modelId: "stale" }],
      current: { providerId: "stale", modelId: "stale" },
    }));
    expect(staleSetter).not.toHaveBeenCalled();
    expect(result.current.models).toEqual([]);

    await act(async () => active.resolve({
      models: [{ providerId: "current", modelId: "current" }],
      current: { providerId: "current", modelId: "current" },
    }));
    await waitFor(() => expect(result.current.models[0]?.key).toBe("current/current"));
  });

  it("uses generations to reject a stale account ABA response", async () => {
    const first = deferred<Awaited<ReturnType<typeof listPiModels>>>();
    mockedListPiModels.mockReturnValueOnce(first.promise).mockResolvedValue({ models: [], current: null });
    let current = options();
    const { rerender } = renderHook(() => usePiModelManagement(current));
    await waitFor(() => expect(mockedListPiModels).toHaveBeenCalledTimes(1));
    current = { ...current, accountId: "usr_2" };
    rerender();
    current = { ...current, accountId: "usr_1" };
    rerender();
    await waitFor(() => expect(mockedListPiModels.mock.calls.length).toBeGreaterThanOrEqual(2));
    await act(async () => first.resolve({
      models: [{ providerId: "stale", modelId: "stale" }],
      current: { providerId: "stale", modelId: "stale" },
    }));
    expect(current.setSelectedSessionModel).not.toHaveBeenCalledWith("pis_1", {
      providerID: "stale",
      modelID: "stale",
    });
  });

  it.each([
    ["malformed", {} as never, "error"],
    ["error", new Error("offline"), "error"],
    ["unsupported 501", new RequestError("unsupported", 501, "model_operation_unsupported"), "unsupported"],
    ["transient 502", new RequestError("bad gateway", 502, "coding_agent_failed"), "error"],
  ])("leaves the picker non-actionable for %s responses", async (_name, response, status) => {
    if (response instanceof Error) mockedListPiModels.mockRejectedValue(response);
    else mockedListPiModels.mockResolvedValue(response);
    const current = options();
    const { result } = renderHook(() => usePiModelManagement(current));
    await waitFor(() => expect(result.current.status).toBe(status));
    expect(result.current.models).toEqual([]);
    expect(current.setSelectedSessionModel).not.toHaveBeenCalled();
  });

  it("accepts an authoritative empty catalog but leaves no actions", async () => {
    mockedListPiModels.mockResolvedValue({ models: [], current: null });
    const current = options();
    const { result } = renderHook(() => usePiModelManagement(current));
    await waitFor(() => expect(result.current.status).toBe("ready"));
    expect(result.current.models).toEqual([]);
    expect(current.setSelectedSessionModel).toHaveBeenCalledWith("pis_1", undefined);
  });

  it("retries transient failures with bounded exponential backoff", async () => {
    vi.useFakeTimers();
    try {
      mockedListPiModels
        .mockRejectedValueOnce(new RequestError("bad gateway", 502, "coding_agent_failed"))
        .mockRejectedValueOnce(new Error("offline"))
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValueOnce({ models: [], current: null });
      const current = options();
      const { result, unmount } = renderHook(() => usePiModelManagement(current));
      await act(async () => {});
      expect(mockedListPiModels).toHaveBeenCalledTimes(1);

      for (const delay of [1000, 2000, 4000]) {
        await act(async () => { await vi.advanceTimersByTimeAsync(delay); });
      }
      expect(mockedListPiModels).toHaveBeenCalledTimes(4);
      expect(result.current.status).toBe("ready");
      await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
      expect(mockedListPiModels).toHaveBeenCalledTimes(4);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry an unsupported sidecar", async () => {
    vi.useFakeTimers();
    try {
      mockedListPiModels.mockRejectedValue(new RequestError("unsupported", 501, "model_operation_unsupported"));
      const current = options();
      const { result, unmount } = renderHook(() => usePiModelManagement(current));
      await act(async () => {});
      expect(result.current.status).toBe("unsupported");
      await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
      expect(mockedListPiModels).toHaveBeenCalledTimes(1);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("OpenCode model regression", () => {
  beforeEach(() => mockedOpencode.mockReset());

  it("keeps OpenCode /cm/models loading unchanged", async () => {
    mockedOpencode.mockResolvedValue([]);
    renderHook(() => useModelManagement({
      activeDirectory: "/workspace/app",
      auth: "authenticated",
      enabled: true,
      modelLimits: {},
      refreshModelLimits: vi.fn(async () => {}),
      selectedDeviceId: "dev_1",
    }));
    await waitFor(() => expect(mockedOpencode).toHaveBeenCalledWith("dev_1", {
      method: "GET",
      path: "/cm/models",
      projectPath: "/workspace/app",
    }));
  });

  it("does not call /cm/models when the OpenCode hook is disabled for Pi", async () => {
    renderHook(() => useModelManagement({
      activeDirectory: "pi-project:pip_1",
      auth: "authenticated",
      enabled: false,
      modelLimits: {},
      refreshModelLimits: vi.fn(async () => {}),
      selectedDeviceId: "dev_1",
    }));
    await act(async () => {});
    expect(mockedOpencode).not.toHaveBeenCalled();
  });
});
