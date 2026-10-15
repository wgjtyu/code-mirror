import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWebStore } from "./store";
import { useCloudNotifications } from "./useCloudNotifications";

const { listNotifications, createNotification, markNotificationsRead, deleteNotification, clearNotifications, streams } = vi.hoisted(() => ({
  listNotifications: vi.fn(), createNotification: vi.fn(), markNotificationsRead: vi.fn(), deleteNotification: vi.fn(), clearNotifications: vi.fn(), streams: [] as FakeEventSource[],
}));

vi.mock("./api", async (importOriginal) => ({
  ...await importOriginal<typeof import("./api")>(),
  listNotifications: (...args: unknown[]) => listNotifications(...args),
  createNotification: (...args: unknown[]) => createNotification(...args),
  markNotificationsRead: (...args: unknown[]) => markNotificationsRead(...args),
  deleteNotification: (...args: unknown[]) => deleteNotification(...args),
  clearNotifications: (...args: unknown[]) => clearNotifications(...args),
  notificationEventsURL: () => "/api/notifications/events",
}));

class FakeEventSource {
  listeners = new Map<string, (event: MessageEvent<string>) => void>();
  onerror: (() => void) | null = null;
  constructor() { streams.push(this); }
  addEventListener(name: string, listener: (event: MessageEvent<string>) => void) { this.listeners.set(name, listener); }
  close() {}
  emitRevision(revision: number) { this.listeners.get("revision")?.({ data: JSON.stringify({ revision }) } as MessageEvent<string>); }
  emit(data: string) { this.listeners.get("revision")?.({ data } as MessageEvent<string>); }
}

beforeEach(() => vi.stubGlobal("EventSource", FakeEventSource));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function snapshot(revision: number, notifications: any[] = []) { return { revision, unreadCount: notifications.filter((item) => !item.readAt).length, notifications }; }
function remote(id: string, sourceKey: string, revision: number) { return { id, sourceKey, kind: "info", title: id, message: "", createdAt: "2026-01-01T00:00:00Z", createdRevision: revision }; }
function approvalRemote(id: string, revision: number) { return { id, sourceKey: `opencode:dev_1:%2Fworkspace%2Fapp:ses_1:permission:${id}`, kind: "warning", title: "opencode needs approval", message: "app: Approve needs approval.", createdAt: "2026-01-01T00:00:00Z", createdRevision: revision }; }
const userA = { id: "a", username: "a", role: "member" };

afterEach(() => {
  vi.restoreAllMocks(); streams.length = 0;
  listNotifications.mockReset(); createNotification.mockReset(); markNotificationsRead.mockReset(); deleteNotification.mockReset(); clearNotifications.mockReset();
  useWebStore.setState({ notificationHistory: [], notificationUnreadCount: 0 });
});

describe("useCloudNotifications", () => {
  it("silently applies bootstrap before SSE and ignores its current revision", async () => {
    const boot = deferred<ReturnType<typeof snapshot>>();
    listNotifications.mockReturnValueOnce(boot.promise);
    const present = vi.fn();
    renderHook(() => useCloudNotifications({ currentUser: userA, presentRef: { current: present } }));
    expect(streams).toHaveLength(0);
    await act(async () => boot.resolve(snapshot(3, [remote("old", "task:old", 3)])));
    await waitFor(() => expect(streams).toHaveLength(1));
    expect(present).not.toHaveBeenCalled();
    act(() => streams[0].emitRevision(3));
    expect(listNotifications).toHaveBeenCalledTimes(1);
  });

  it("retries a failed bootstrap from lifecycle events before opening one stream", async () => {
    listNotifications.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(snapshot(2, [remote("old", "task:old", 2)]));
    const present = vi.fn();
    renderHook(() => useCloudNotifications({ currentUser: userA, presentRef: { current: present } }));
    await waitFor(() => expect(listNotifications).toHaveBeenCalledTimes(1));
    expect(streams).toHaveLength(0);
    act(() => window.dispatchEvent(new Event("online")));
    await waitFor(() => expect(streams).toHaveLength(1));
    expect(present).not.toHaveBeenCalled();
  });

  it("queues an online bootstrap retry while the first bootstrap is starting", async () => {
    const boot = deferred<ReturnType<typeof snapshot>>();
    listNotifications.mockReturnValueOnce(boot.promise).mockResolvedValueOnce(snapshot(2));
    renderHook(() => useCloudNotifications({ currentUser: userA, presentRef: { current: vi.fn() } }));
    await waitFor(() => expect(listNotifications).toHaveBeenCalledTimes(1));
    act(() => window.dispatchEvent(new Event("online")));
    await act(async () => boot.reject(new Error("offline")));
    await waitFor(() => expect(streams).toHaveLength(1));
    expect(listNotifications).toHaveBeenCalledTimes(2);
  });

  it("does not allow an older overlapping snapshot to overwrite a newer one", async () => {
    const first = deferred<ReturnType<typeof snapshot>>();
    const second = deferred<ReturnType<typeof snapshot>>();
    listNotifications.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { result } = renderHook(() => useCloudNotifications({ currentUser: userA, presentRef: { current: vi.fn() } }));
    await act(async () => first.resolve(snapshot(1)));
    await waitFor(() => expect(streams).toHaveLength(1));
    act(() => streams[0].emitRevision(2));
    await act(async () => second.resolve(snapshot(2, [remote("new", "task:new", 2)])));
    expect(useWebStore.getState().notificationHistory.map((item) => item.id)).toEqual(["new"]);
    expect(result.current).toBeTruthy();
  });

  it("does not send a stale captured create after an account switch", async () => {
    listNotifications.mockResolvedValue(snapshot(1));
    const create = deferred<any>();
    createNotification.mockReturnValue(create.promise);
    const { result, rerender } = renderHook(({ user }) => useCloudNotifications({ currentUser: user, presentRef: { current: vi.fn() } }), { initialProps: { user: userA } });
    await waitFor(() => expect(streams).toHaveLength(1));
    const request = result.current.createNotification({ sourceKey: "task:x", kind: "success", title: "x", message: "" });
    rerender({ user: { ...userA, id: "b" } });
    await act(async () => create.resolve({ created: true, revision: 2, notification: remote("n", "task:x", 2) }));
    await request;
    expect(createNotification).toHaveBeenCalledTimes(1);
    expect(useWebStore.getState().notificationHistory).toEqual([]);
  });

  it("rejects a create callback captured for a previous account", async () => {
    listNotifications.mockResolvedValue(snapshot(1));
    const present = vi.fn();
    const { result, rerender } = renderHook(({ user }) => useCloudNotifications({ currentUser: user, presentRef: { current: present } }), { initialProps: { user: userA } });
    await waitFor(() => expect(streams).toHaveLength(1));
    const createForA = result.current.createNotification;
    rerender({ user: { ...userA, id: "b" } });
    await act(() => createForA({ sourceKey: "task:x", kind: "success", title: "x", message: "" }));
    expect(createNotification).not.toHaveBeenCalled();
    expect(present).not.toHaveBeenCalled();
  });

  it("dedupes a local create and its SSE refresh", async () => {
    listNotifications.mockResolvedValueOnce(snapshot(1)).mockResolvedValueOnce(snapshot(2, [remote("n", "task:x", 2)]));
    createNotification.mockResolvedValue({ created: true, revision: 2, notification: remote("n", "task:x", 2) });
    const present = vi.fn();
    const { result } = renderHook(() => useCloudNotifications({ currentUser: userA, presentRef: { current: present } }));
    await waitFor(() => expect(streams).toHaveLength(1));
    await act(() => result.current.createNotification({ sourceKey: "task:x", kind: "success", title: "x", message: "" }));
    act(() => streams[0].emitRevision(3));
    await waitFor(() => expect(useWebStore.getState().notificationHistory).toHaveLength(1));
    expect(present).toHaveBeenCalledTimes(1);
  });

  it("suppresses presentation for a locally presented create", async () => {
    listNotifications.mockResolvedValue(snapshot(1));
    createNotification.mockResolvedValue({ created: true, revision: 2, notification: remote("n", "task:x", 2) });
    const present = vi.fn();
    const { result } = renderHook(() => useCloudNotifications({ currentUser: userA, presentRef: { current: present } }));
    await waitFor(() => expect(streams).toHaveLength(1));
    await act(() => result.current.createNotification({ sourceKey: "task:x", kind: "success", title: "x", message: "" }, { suppressPresent: true }));
    expect(createNotification).toHaveBeenCalledTimes(1);
    expect(useWebStore.getState().notificationHistory).toHaveLength(1);
    expect(present).not.toHaveBeenCalled();
  });

  it("keeps approval notifications out of the history and unread count but presents them live", async () => {
    listNotifications.mockResolvedValueOnce(snapshot(1, [remote("task", "task:x", 1)])).mockResolvedValueOnce(snapshot(2, [approvalRemote("per", 2)]));
    const present = vi.fn();
    renderHook(() => useCloudNotifications({ currentUser: userA, presentRef: { current: present } }));
    await waitFor(() => expect(streams).toHaveLength(1));
    expect(useWebStore.getState().notificationHistory.map((item) => item.id)).toEqual(["task"]);
    act(() => streams[0].emitRevision(2));
    await waitFor(() => expect(useWebStore.getState().notificationHistory).toEqual([]));
    expect(useWebStore.getState().notificationUnreadCount).toBe(0);
    expect(present.mock.calls.map(([item]) => item.sourceKey)).toContain("opencode:dev_1:%2Fworkspace%2Fapp:ses_1:permission:per");
  });

  it("keeps question notifications in the history", async () => {
    const question = { id: "q", sourceKey: "opencode:dev_1:%2Fworkspace%2Fapp:ses_1:question:q_1", kind: "info", title: "opencode needs input", message: "app: Choose an option.", createdAt: "2026-01-01T00:00:00Z", createdRevision: 2 };
    listNotifications.mockResolvedValue(snapshot(2, [question]));
    renderHook(() => useCloudNotifications({ currentUser: userA, presentRef: { current: vi.fn() } }));
    await waitFor(() => expect(streams).toHaveLength(1));
    expect(useWebStore.getState().notificationHistory.map((item) => item.id)).toEqual(["q"]);
    expect(useWebStore.getState().notificationUnreadCount).toBe(1);
  });

  it("does not store a locally created approval notification but still creates it on the server", async () => {
    listNotifications.mockResolvedValue(snapshot(1));
    createNotification.mockResolvedValue({ created: true, revision: 2, notification: approvalRemote("per", 2) });
    const present = vi.fn();
    const { result } = renderHook(() => useCloudNotifications({ currentUser: userA, presentRef: { current: present } }));
    await waitFor(() => expect(streams).toHaveLength(1));
    await act(() => result.current.createNotification({ sourceKey: "opencode:dev_1:%2Fworkspace%2Fapp:ses_1:permission:per", kind: "warning", title: "opencode needs approval", message: "app: Approve needs approval." }));
    expect(createNotification).toHaveBeenCalledTimes(1);
    expect(useWebStore.getState().notificationHistory).toEqual([]);
    expect(useWebStore.getState().notificationUnreadCount).toBe(0);
    expect(present).not.toHaveBeenCalled();
  });

  it("reconciles an SSE revision already returned by a POST against the last snapshot", async () => {
    const local = remote("local", "task:local", 3);
    const remoteItem = remote("remote", "task:remote", 2);
    listNotifications.mockResolvedValueOnce(snapshot(1)).mockResolvedValueOnce(snapshot(3, [local, remoteItem]));
    createNotification.mockResolvedValue({ created: true, revision: 3, notification: local });
    const present = vi.fn();
    const { result } = renderHook(() => useCloudNotifications({ currentUser: userA, presentRef: { current: present } }));
    await waitFor(() => expect(streams).toHaveLength(1));
    await act(() => result.current.createNotification({ sourceKey: "task:local", kind: "success", title: "local", message: "" }));
    act(() => streams[0].emitRevision(3));
    await waitFor(() => expect(useWebStore.getState().notificationHistory.map((item) => item.id).sort()).toEqual(["local", "remote"]));
    expect(present.mock.calls.filter(([item]) => item.sourceKey === "task:local")).toHaveLength(1);
  });

  it("removes only an obsolete optimistic source after a delayed POST result", async () => {
    const create = deferred<any>();
    listNotifications.mockResolvedValueOnce(snapshot(1)).mockResolvedValueOnce(snapshot(3));
    createNotification.mockReturnValue(create.promise);
    const { result } = renderHook(() => useCloudNotifications({ currentUser: userA, presentRef: { current: vi.fn() } }));
    await waitFor(() => expect(streams).toHaveLength(1));
    const request = result.current.createNotification({ sourceKey: "task:x", kind: "success", title: "x", message: "" });
    act(() => streams[0].emitRevision(3));
    await waitFor(() => expect(useWebStore.getState().notificationHistory).toEqual([]));
    await act(async () => create.resolve({ created: true, revision: 2, notification: remote("stale", "task:x", 2) }));
    await request;
    expect(useWebStore.getState().notificationHistory).toEqual([]);
  });

  it("keeps a newer server source after a delayed older POST result", async () => {
    const create = deferred<any>();
    const current = remote("current", "task:x", 3);
    listNotifications.mockResolvedValueOnce(snapshot(1)).mockResolvedValueOnce(snapshot(3, [current]));
    createNotification.mockReturnValue(create.promise);
    const { result } = renderHook(() => useCloudNotifications({ currentUser: userA, presentRef: { current: vi.fn() } }));
    await waitFor(() => expect(streams).toHaveLength(1));
    const request = result.current.createNotification({ sourceKey: "task:x", kind: "success", title: "x", message: "" });
    act(() => streams[0].emitRevision(3));
    await waitFor(() => expect(useWebStore.getState().notificationHistory.map((item) => item.id)).toEqual(["current"]));
    await act(async () => create.resolve({ created: true, revision: 2, notification: remote("stale", "task:x", 2) }));
    await request;
    expect(useWebStore.getState().notificationHistory.map((item) => item.id)).toEqual(["current"]);
  });

  it("restores an optimistic delete from the authoritative refresh on failure", async () => {
    const item = remote("n", "task:x", 2);
    listNotifications.mockResolvedValueOnce(snapshot(2, [item])).mockResolvedValue(snapshot(3, [item]));
    deleteNotification.mockRejectedValue(new Error("offline"));
    const { result } = renderHook(() => useCloudNotifications({ currentUser: userA, presentRef: { current: vi.fn() } }));
    await waitFor(() => expect(useWebStore.getState().notificationHistory).toHaveLength(1));
    act(() => result.current.removeNotificationHistory("n"));
    await waitFor(() => expect(listNotifications).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(useWebStore.getState().notificationHistory.map((entry) => entry.id)).toEqual(["n"]));
  });

  it("restores an optimistic clear from the authoritative refresh on failure", async () => {
    const item = remote("n", "task:x", 2);
    listNotifications.mockResolvedValueOnce(snapshot(2, [item])).mockResolvedValueOnce(snapshot(2, [item]));
    clearNotifications.mockRejectedValue(new Error("offline"));
    const { result } = renderHook(() => useCloudNotifications({ currentUser: userA, presentRef: { current: vi.fn() } }));
    await waitFor(() => expect(useWebStore.getState().notificationHistory).toHaveLength(1));
    act(() => result.current.clearNotificationHistory());
    await waitFor(() => expect(useWebStore.getState().notificationHistory.map((entry) => entry.id)).toEqual(["n"]));
  });

  it("ignores read, remove, and clear callbacks captured for a previous account", async () => {
    const a = remote("a", "task:a", 1);
    const b = remote("b", "task:b", 2);
    listNotifications.mockResolvedValueOnce(snapshot(1, [a])).mockResolvedValueOnce(snapshot(2, [b]));
    const { result, rerender } = renderHook(({ user }) => useCloudNotifications({ currentUser: user, presentRef: { current: vi.fn() } }), { initialProps: { user: userA } });
    await waitFor(() => expect(useWebStore.getState().notificationHistory.map((item) => item.id)).toEqual(["a"]));
    const callbacks = result.current;
    rerender({ user: { ...userA, id: "b" } });
    await waitFor(() => expect(useWebStore.getState().notificationHistory.map((item) => item.id)).toEqual(["b"]));
    act(() => { callbacks.markNotificationsRead(); callbacks.removeNotificationHistory("b"); callbacks.clearNotificationHistory(); });
    expect(markNotificationsRead).not.toHaveBeenCalled();
    expect(deleteNotification).not.toHaveBeenCalled();
    expect(clearNotifications).not.toHaveBeenCalled();
    expect(useWebStore.getState().notificationHistory.map((item) => item.id)).toEqual(["b"]);
  });

  it("does not let failed A mutations change or refetch B", async () => {
    const remove = deferred<any>();
    const clear = deferred<any>();
    const a = remote("a", "task:a", 1);
    const b = remote("b", "task:b", 2);
    listNotifications.mockResolvedValueOnce(snapshot(1, [a])).mockResolvedValueOnce(snapshot(2, [b]));
    deleteNotification.mockReturnValue(remove.promise);
    clearNotifications.mockReturnValue(clear.promise);
    const { result, rerender } = renderHook(({ user }) => useCloudNotifications({ currentUser: user, presentRef: { current: vi.fn() } }), { initialProps: { user: userA } });
    await waitFor(() => expect(useWebStore.getState().notificationHistory.map((item) => item.id)).toEqual(["a"]));
    act(() => { result.current.removeNotificationHistory("a"); result.current.clearNotificationHistory(); });
    rerender({ user: { ...userA, id: "b" } });
    await waitFor(() => expect(useWebStore.getState().notificationHistory.map((item) => item.id)).toEqual(["b"]));
    await act(async () => { remove.reject(new Error("offline")); clear.reject(new Error("offline")); });
    expect(listNotifications).toHaveBeenCalledTimes(2);
    expect(useWebStore.getState().notificationHistory.map((item) => item.id)).toEqual(["b"]);
  });

  it("deletes the server record when a pending local create is removed", async () => {
    listNotifications.mockResolvedValue(snapshot(1));
    const create = deferred<any>();
    createNotification.mockReturnValue(create.promise);
    deleteNotification.mockResolvedValue({});
    const { result } = renderHook(() => useCloudNotifications({ currentUser: userA, presentRef: { current: vi.fn() } }));
    await waitFor(() => expect(streams).toHaveLength(1));
    const request = result.current.createNotification({ sourceKey: "task:x", kind: "success", title: "x", message: "" });
    act(() => result.current.removeNotificationHistory("local:task:x"));
    await act(async () => create.resolve({ created: true, revision: 2, notification: remote("n", "task:x", 2) }));
    await request;
    expect(deleteNotification).toHaveBeenCalledWith("n");
    expect(deleteNotification).not.toHaveBeenCalledWith("local:task:x");
  });

  it("retries a failed compensating delete on lifecycle reconciliation", async () => {
    listNotifications.mockResolvedValue(snapshot(1));
    const create = deferred<any>();
    createNotification.mockReturnValue(create.promise);
    deleteNotification.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({});
    const { result } = renderHook(() => useCloudNotifications({ currentUser: userA, presentRef: { current: vi.fn() } }));
    await waitFor(() => expect(streams).toHaveLength(1));
    const request = result.current.createNotification({ sourceKey: "task:x", kind: "success", title: "x", message: "" });
    act(() => result.current.removeNotificationHistory("local:task:x"));
    await act(async () => create.resolve({ created: true, revision: 2, notification: remote("n", "task:x", 2) }));
    await request;
    await waitFor(() => expect(deleteNotification).toHaveBeenCalledTimes(1));
    expect(useWebStore.getState().notificationHistory).toEqual([]);
    act(() => window.dispatchEvent(new Event("online")));
    await waitFor(() => expect(deleteNotification).toHaveBeenCalledTimes(2));
    expect(useWebStore.getState().notificationHistory).toEqual([]);
  });

  it("suppresses a duplicate soft-deleted create response", async () => {
    listNotifications.mockResolvedValue(snapshot(3));
    createNotification.mockResolvedValue({ created: false, revision: 3, notification: { ...remote("n", "task:x", 2), deletedAt: "2026-01-01T00:00:00Z" } });
    const { result } = renderHook(() => useCloudNotifications({ currentUser: userA, presentRef: { current: vi.fn() } }));
    await waitFor(() => expect(streams).toHaveLength(1));
    await act(() => result.current.createNotification({ sourceKey: "task:x", kind: "success", title: "x", message: "" }));
    expect(useWebStore.getState().notificationHistory).toEqual([]);
  });

  it("keeps one pending create retry per source key", async () => {
    listNotifications.mockResolvedValue(snapshot(1));
    createNotification.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ created: true, revision: 2, notification: remote("n", "task:x", 2) });
    const { result } = renderHook(() => useCloudNotifications({ currentUser: userA, presentRef: { current: vi.fn() } }));
    await waitFor(() => expect(streams).toHaveLength(1));
    await act(() => Promise.all([
      result.current.createNotification({ sourceKey: "task:x", kind: "success", title: "x", message: "" }),
      result.current.createNotification({ sourceKey: "task:x", kind: "success", title: "x", message: "" }),
    ]));
    act(() => window.dispatchEvent(new Event("online")));
    await waitFor(() => expect(createNotification).toHaveBeenCalledTimes(3));
  });

  it("ignores malformed SSE event data", async () => {
    listNotifications.mockResolvedValue(snapshot(1));
    renderHook(() => useCloudNotifications({ currentUser: userA, presentRef: { current: vi.fn() } }));
    await waitFor(() => expect(streams).toHaveLength(1));
    expect(() => act(() => streams[0].emit("not json"))).not.toThrow();
  });

  it("remembers read intent made before bootstrap completes", async () => {
    const boot = deferred<ReturnType<typeof snapshot>>();
    listNotifications.mockReturnValue(boot.promise); markNotificationsRead.mockResolvedValue({});
    const { result } = renderHook(() => useCloudNotifications({ currentUser: userA, presentRef: { current: vi.fn() } }));
    act(() => result.current.markNotificationsRead());
    await act(async () => boot.resolve(snapshot(4, [remote("n", "task:x", 4)])));
    await waitFor(() => expect(markNotificationsRead).toHaveBeenCalledWith(4));
    expect(useWebStore.getState().notificationHistory[0].readAt).toBeTruthy();
  });

  it("does not immediately retry a failed read and retries its original cutoff on lifecycle reconciliation", async () => {
    const boot = deferred<ReturnType<typeof snapshot>>();
    const old = remote("old", "task:old", 4);
    const future = remote("future", "task:future", 5);
    listNotifications.mockReturnValueOnce(boot.promise).mockResolvedValueOnce(snapshot(5, [old, future]));
    markNotificationsRead.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({});
    const { result } = renderHook(() => useCloudNotifications({ currentUser: userA, presentRef: { current: vi.fn() } }));
    act(() => result.current.markNotificationsRead());
    await act(async () => boot.resolve(snapshot(4, [old])));
    await waitFor(() => expect(markNotificationsRead).toHaveBeenCalledTimes(1));
    expect(listNotifications).toHaveBeenCalledTimes(1);
    act(() => window.dispatchEvent(new Event("online")));
    await waitFor(() => expect(markNotificationsRead).toHaveBeenCalledTimes(2));
    expect(markNotificationsRead).toHaveBeenNthCalledWith(1, 4);
    expect(markNotificationsRead).toHaveBeenNthCalledWith(2, 4);
    expect(useWebStore.getState().notificationHistory.find((item) => item.id === "future")?.readAt).toBeUndefined();
  });
});
