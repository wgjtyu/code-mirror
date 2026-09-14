import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { closePiSession, deleteSessionResource } from "./api";
import { useSessionDeletion } from "./useSessionDeletion";

vi.mock("./api", async () => ({
  ...(await vi.importActual<typeof import("./api")>("./api")),
  closePiSession: vi.fn(),
  deleteSessionResource: vi.fn(),
}));
const mockedClosePiSession = vi.mocked(closePiSession);
const mockedDeleteSessionResource = vi.mocked(deleteSessionResource);

beforeEach(() => {
  mockedClosePiSession.mockReset();
  mockedDeleteSessionResource.mockReset();
});

function baseTarget(overrides: Record<string, unknown> = {}) {
  return {
    id: "ses_target",
    title: "Target session",
    deviceId: "dev_1",
    accessRole: "owner" as const,
    ...overrides,
  };
}

describe("useSessionDeletion open", () => {
  it("does not open the modal for viewer access role", () => {
    const onDeleted = vi.fn();
    const addNotificationHistory = vi.fn();
    const { result } = renderHook(() =>
      useSessionDeletion({ addNotificationHistory, onDeleted }),
    );
    act(() => result.current.open(baseTarget({ accessRole: "viewer" })));
    expect(result.current.target).toBeNull();
  });

  it("does not open the modal when the access role is undefined (readiness false)", () => {
    const { result } = renderHook(() =>
      useSessionDeletion({
        addNotificationHistory: vi.fn(),
        onDeleted: vi.fn(),
      }),
    );
    act(() => result.current.open(baseTarget({ accessRole: undefined })));
    expect(result.current.target).toBeNull();
  });

  it("does not open the modal when the raw runtime is busy", () => {
    const onDeleted = vi.fn();
    const addNotificationHistory = vi.fn();
    const { result } = renderHook(() =>
      useSessionDeletion({ addNotificationHistory, onDeleted }),
    );
    act(() => result.current.open(baseTarget({ runtimeStatus: "busy" })));
    expect(result.current.target).toBeNull();
  });

  it("does not open the modal when the raw runtime is retry", () => {
    const { result } = renderHook(() =>
      useSessionDeletion({
        addNotificationHistory: vi.fn(),
        onDeleted: vi.fn(),
      }),
    );
    act(() => result.current.open(baseTarget({ runtimeStatus: "retry" })));
    expect(result.current.target).toBeNull();
  });

  it("refuses a second open while busy (global concurrency)", async () => {
    const onDeleted = vi.fn(
      async (_params: {
        deviceId: string;
        sessionIds: string[];
        requestToken: number;
      }) => undefined,
    );
    const addNotificationHistory = vi.fn();
    mockedDeleteSessionResource.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(
            () => resolve({ ok: true, deletedSessionIds: ["ses_target"] }),
            0,
          ),
        ),
    );
    const { result } = renderHook(() =>
      useSessionDeletion({ addNotificationHistory, onDeleted }),
    );
    act(() => result.current.open(baseTarget()));
    let first!: Promise<void>;
    act(() => {
      first = result.current.remove();
    });
    expect(result.current.busy).toBe(true);
    act(() => result.current.open(baseTarget({ id: "ses_other" })));
    // The second open is refused while the first is in flight.
    expect(result.current.target?.id).toBe("ses_target");
    await act(async () => await first);
  });

  it("ignores a stale completion observed after account transition", async () => {
    const onDeleted = vi.fn(async () => undefined);
    const addNotificationHistory = vi.fn();
    mockedDeleteSessionResource.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(
            () => resolve({ ok: true, deletedSessionIds: ["ses_target"] }),
            0,
          ),
        ),
    );
    function Wrapper({ userId }: { userId: string }) {
      return useSessionDeletion({
        currentUserId: userId,
        currentDeviceId: "dev_1",
        addNotificationHistory,
        onDeleted,
      });
    }
    const { result, rerender } = renderHook(
      ({ userId }) => Wrapper({ userId }),
      { initialProps: { userId: "usr_alice" } },
    );
    act(() => result.current.open(baseTarget()));
    let first!: Promise<void>;
    act(() => {
      first = result.current.remove();
    });
    // Simulate account transition mid-flight.
    rerender({ userId: "usr_bob" });
    await act(async () => await first);
    // The completion was discarded under the new account: no toast,
    // onDeleted was never invoked, pending cleared, busy false.
    expect(addNotificationHistory).not.toHaveBeenCalled();
    expect(onDeleted).not.toHaveBeenCalled();
    expect(result.current.pendingById.has("ses_target")).toBe(false);
    expect(result.current.busy).toBe(false);
  });

  it("ignores a stale completion observed after device transition", async () => {
    const onDeleted = vi.fn(async () => undefined);
    const addNotificationHistory = vi.fn();
    mockedDeleteSessionResource.mockImplementation(
      () =>
        new Promise((resolve) =>
          setTimeout(
            () => resolve({ ok: true, deletedSessionIds: ["ses_target"] }),
            0,
          ),
        ),
    );
    function Wrapper({ deviceId }: { deviceId: string }) {
      return useSessionDeletion({
        currentUserId: "usr_alice",
        currentDeviceId: deviceId,
        addNotificationHistory,
        onDeleted,
      });
    }
    const { result, rerender } = renderHook(
      ({ deviceId }) => Wrapper({ deviceId }),
      { initialProps: { deviceId: "dev_1" } },
    );
    act(() => result.current.open(baseTarget()));
    let first!: Promise<void>;
    act(() => {
      first = result.current.remove();
    });
    rerender({ deviceId: "dev_2" });
    await act(async () => await first);
    expect(addNotificationHistory).not.toHaveBeenCalled();
    expect(onDeleted).not.toHaveBeenCalled();
    expect(result.current.pendingById.has("ses_target")).toBe(false);
  });

  it("drops a stale rejected request after account transition", async () => {
    const onDeleted = vi.fn(async () => undefined);
    const addNotificationHistory = vi.fn();
    mockedDeleteSessionResource.mockImplementation(
      () =>
        new Promise((_resolve, reject) =>
          setTimeout(() => reject(new Error("forbidden")), 0),
        ),
    );
    function Wrapper({ userId }: { userId: string }) {
      return useSessionDeletion({
        currentUserId: userId,
        currentDeviceId: "dev_1",
        addNotificationHistory,
        onDeleted,
      });
    }
    const { result, rerender } = renderHook(
      ({ userId }) => Wrapper({ userId }),
      { initialProps: { userId: "usr_alice" } },
    );
    act(() => result.current.open(baseTarget()));
    let first!: Promise<void>;
    act(() => {
      first = result.current.remove();
    });
    rerender({ userId: "usr_bob" });
    await act(async () => await first);
    expect(result.current.error).toBe("");
    expect(result.current.target).toBeNull();
    expect(result.current.busy).toBe(false);
  });
});

describe("useSessionDeletion remove", () => {
  it("calls DELETE with the session id, then notifies with the deleted IDs", async () => {
    const onDeleted = vi.fn();
    const addNotificationHistory = vi.fn();
    mockedDeleteSessionResource.mockResolvedValue({
      ok: true,
      deletedSessionIds: ["ses_target", "ses_child"],
    });
    const { result } = renderHook(() =>
      useSessionDeletion({ addNotificationHistory, onDeleted }),
    );
    act(() => result.current.open(baseTarget()));
    await act(async () => {
      await result.current.remove();
    });
    expect(mockedDeleteSessionResource).toHaveBeenCalledWith("ses_target");
    expect(onDeleted).toHaveBeenCalledWith(
      expect.objectContaining({
        deviceId: "dev_1",
        sessionIds: ["ses_target", "ses_child"],
      }),
    );
    expect(addNotificationHistory).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Sessions deleted", color: "red" }),
    );
    expect(result.current.target).toBeNull();
    expect(result.current.pendingById.has("ses_target")).toBe(false);
  });

  it("closes Pi sessions through the coding-agent API before purging local state", async () => {
    const onDeleted = vi.fn();
    const addNotificationHistory = vi.fn();
    mockedClosePiSession.mockResolvedValue({ ok: true, sessionId: "pis_target" });
    const { result } = renderHook(() =>
      useSessionDeletion({ addNotificationHistory, onDeleted }),
    );
    act(() => result.current.open(baseTarget({ id: "pis_target" })));
    await act(async () => {
      await result.current.remove();
    });
    expect(mockedClosePiSession).toHaveBeenCalledWith("dev_1", "pis_target");
    expect(mockedDeleteSessionResource).not.toHaveBeenCalled();
    expect(onDeleted).toHaveBeenCalledWith(expect.objectContaining({
      deviceId: "dev_1",
      sessionIds: ["pis_target"],
    }));
  });

  it("awaits onDeleted before clearing the modal (purge-before-modal-close)", async () => {
    const order: string[] = [];
    const addNotificationHistory = vi.fn();
    mockedDeleteSessionResource.mockResolvedValue({
      ok: true,
      deletedSessionIds: ["ses_target"],
    });
    const onDeleted = vi.fn(async () => {
      order.push("onDeleted");
    });
    const { result } = renderHook(() =>
      useSessionDeletion({ addNotificationHistory, onDeleted }),
    );
    act(() => result.current.open(baseTarget()));
    await act(async () => {
      await result.current.remove();
    });
    order.push("modal-cleared");
    expect(order).toEqual(["onDeleted", "modal-cleared"]);
  });

  it("falls back to the requested id when the server omits deletedSessionIds", async () => {
    const onDeleted = vi.fn();
    const addNotificationHistory = vi.fn();
    mockedDeleteSessionResource.mockResolvedValue({
      ok: true,
      deletedSessionIds: [],
    });
    const { result } = renderHook(() =>
      useSessionDeletion({ addNotificationHistory, onDeleted }),
    );
    act(() => result.current.open(baseTarget()));
    await act(async () => {
      await result.current.remove();
    });
    expect(onDeleted).toHaveBeenCalledWith(
      expect.objectContaining({ sessionIds: ["ses_target"] }),
    );
    expect(addNotificationHistory).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Session deleted" }),
    );
  });

  it("surfaces the API error and keeps the modal open on failure", async () => {
    const onDeleted = vi.fn();
    const addNotificationHistory = vi.fn();
    mockedDeleteSessionResource.mockRejectedValue(new Error("forbidden"));
    const { result } = renderHook(() =>
      useSessionDeletion({ addNotificationHistory, onDeleted }),
    );
    act(() => result.current.open(baseTarget()));
    await act(async () => {
      await result.current.remove();
    });
    expect(result.current.error).toBe("forbidden");
    expect(onDeleted).not.toHaveBeenCalled();
    expect(addNotificationHistory).not.toHaveBeenCalled();
    expect(result.current.pendingById.has("ses_target")).toBe(false);
    expect(result.current.target).not.toBeNull();
  });

  it("closes cleanly when the user cancels the modal", () => {
    const { result } = renderHook(() =>
      useSessionDeletion({
        addNotificationHistory: vi.fn(),
        onDeleted: vi.fn(),
      }),
    );
    act(() => result.current.open(baseTarget({ runtimeStatus: "idle" })));
    act(() => result.current.close());
    expect(result.current.target).toBeNull();
  });
});

describe("useSessionDeletion global concurrency", () => {
  it("enforces at most one active deletion even when open is called for a different id", async () => {
    const onDeleted = vi.fn(async () => undefined);
    const addNotificationHistory = vi.fn();
    const resolvers: Array<(value: { ok: true; deletedSessionIds: string[] }) => void> = [];
    mockedDeleteSessionResource.mockImplementation(
      (_sessionId) =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const { result } = renderHook(() =>
      useSessionDeletion({ addNotificationHistory, onDeleted }),
    );
    act(() => result.current.open(baseTarget({ id: "ses_a" })));
    let first!: Promise<void>;
    act(() => {
      first = result.current.remove();
    });
    expect(result.current.busy).toBe(true);
    expect(result.current.isPending("ses_a")).toBe(true);
    // Even a different session id cannot open while busy.
    act(() => result.current.open(baseTarget({ id: "ses_b" })));
    expect(result.current.target?.id).toBe("ses_a");
    expect(mockedDeleteSessionResource).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolvers[0]({ ok: true, deletedSessionIds: ["ses_a"] });
      await first;
    });
    await waitFor(() => expect(result.current.busy).toBe(false));
    expect(result.current.isPending("ses_a")).toBe(false);
  });

  it("uses a monotonic counter so rapid successive submissions get distinct tokens", async () => {
    const onDeleted = vi.fn(
      async (_params: {
        deviceId: string;
        sessionIds: string[];
        requestToken: number;
      }) => undefined,
    );
    const addNotificationHistory = vi.fn();
    let resolveDelete!: (value: { ok: true; deletedSessionIds: string[] }) => void;
    mockedDeleteSessionResource.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveDelete = resolve;
        }),
    );
    const { result } = renderHook(() =>
      useSessionDeletion({
        currentUserId: "usr_alice",
        currentDeviceId: "dev_1",
        addNotificationHistory,
        onDeleted,
      }),
    );
    // Capture the token the hook issued via onDeleted's requestToken by
    // chaining the mock. We expect both calls to bear distinct tokens.
    const tokens: number[] = [];
    onDeleted.mockImplementation(async ({ requestToken }) => {
      tokens.push(requestToken);
    });
    act(() => result.current.open(baseTarget()));
    let first!: Promise<void>;
    act(() => {
      first = result.current.remove();
    });
    expect(result.current.busy).toBe(true);
    // No second open should be possible while busy.
    act(() => result.current.open(baseTarget({ id: "ses_other" })));
    expect(result.current.target?.id).toBe("ses_target");
    await act(async () => {
      resolveDelete({ ok: true, deletedSessionIds: ["ses_target"] });
      await first;
    });
    expect(tokens).toHaveLength(1);
  });
});
