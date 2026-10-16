import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BackendKind } from "./api";
import { canonicalPiSessionId, subscribePiSessionEvents, translatePiDirectEvent } from "./piEventStream";
import { useWebStore } from "./store";

// piEventStream 的来源选择测试：直连可用时优先走 STUN 隧道，否则回退中继
// SSE；直连事件在浏览器侧完成原生 id 到公开 id 的翻译（ADR-0098）。
const directMock = vi.hoisted(() => ({
  calls: [] as Array<{ deviceId: string; target?: string; options: { onOpen: () => void; onEvent: (data: string) => void; onUnavailable: () => void; onActivity: () => void } }>,
}));

vi.mock("./directTransport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./directTransport")>();
  return {
    ...actual,
    subscribeDirectEventStream: vi.fn((deviceId: string, options: (typeof directMock.calls)[number]["options"], target?: string) => {
      directMock.calls.push({ deviceId, target, options });
      return () => {};
    }),
  };
});

const chatFrame = (overrides: Record<string, unknown> = {}) => JSON.stringify({
  event: "pi",
  projectPath: "/work/app",
  body: {
    type: "chat.replaced",
    sessionId: "native_1",
    cwd: "/work/app",
    epoch: "abcdefghijklmnop",
    sequence: 3,
    status: "busy",
    messages: [{ id: "m1", role: "user", text: "hi", createdAt: "2026-08-21T09:00:00Z" }],
    ...overrides,
  },
});

const approvalFrame = () => JSON.stringify({
  event: "pi-approval",
  projectPath: "/work/app",
  body: {
    type: "approval.replaced",
    sessionId: "native_1",
    cwd: "/work/app",
    epoch: "abcdefghijklmnop",
    sequence: 2,
    approvals: [{ id: "pia_first", sessionId: "native_1", tool: "write", path: "/work/app/a.ts", createdAt: "2026-08-21T09:00:00Z" }],
  },
});

describe("piEventStream", () => {
  const sources: TestEventSource[] = [];

  class TestEventSource extends EventTarget {
    onerror: ((event: Event) => void) | null = null;
    constructor(readonly url: string | URL) {
      super();
      sources.push(this);
    }
    close() {}
  }

  const device = (backendKind: BackendKind) => ({ id: "dev_1", name: "device", backendKind, revoked: false, online: true, createdAt: "" });

  const emitSse = (source: TestEventSource, name: string, data: string) => {
    const event = new MessageEvent(name, { data });
    source.dispatchEvent(event);
  };

  beforeEach(() => {
    sources.length = 0;
    directMock.calls.length = 0;
    useWebStore.getState().resetWorkspaceState();
    useWebStore.setState({ currentUserId: "user-a", devices: [device("pi")], selectedDeviceId: "dev_1", selectedSessionId: "pis_1" });
    vi.stubGlobal("EventSource", TestEventSource);
  });

  afterEach(() => { vi.unstubAllGlobals(); });

  it("keeps the relay when the device backend does not support Pi", () => {
    useWebStore.setState({ devices: [device("opencode")] });
    const onOpen = vi.fn();
    const onChat = vi.fn();
    subscribePiSessionEvents("dev_1", "pis_1", { onOpen, onChat, onApproval: vi.fn(), onError: vi.fn() });
    expect(directMock.calls).toHaveLength(0);
    const source = sources[0];
    emitSse(source, "connected", "{}");
    expect(onOpen).toHaveBeenCalledTimes(1);
    emitSse(source, "pi", JSON.stringify({ body: { sessionId: "pis_1" } }));
    expect(onChat).toHaveBeenCalledWith(JSON.stringify({ body: { sessionId: "pis_1" } }));
  });

  it("takes over the relay once the direct stream opens with known routing", () => {
    useWebStore.getState().rememberPiRouting("dev_1", [{ id: "pis_1", nativeId: "native_1", directory: "/work/app", projectId: "proj_1" }]);
    const onOpen = vi.fn();
    const onChat = vi.fn();
    const onError = vi.fn();
    subscribePiSessionEvents("dev_1", "pis_1", { onOpen, onChat, onApproval: vi.fn(), onError });
    expect(directMock.calls).toHaveLength(1);
    expect(directMock.calls[0].target).toBe("pi");
    const relay = sources[0];
    directMock.calls[0].options.onOpen();
    expect(onOpen).toHaveBeenCalledTimes(1);
    directMock.calls[0].options.onEvent(chatFrame());
    expect(onChat).toHaveBeenCalledTimes(1);
    const translated = JSON.parse(onChat.mock.calls[0][0] as string);
    expect(translated.body.sessionId).toBe("pis_1");
    expect(translated.body.cwd).toBeUndefined();
    // 中继在直连接管后关闭：后续中继事件不再投递。
    emitSse(relay, "pi", JSON.stringify({ body: { sessionId: "pis_1" } }));
    expect(onChat).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it("waits for routing before taking over and translates approval entries", () => {
    const onChat = vi.fn();
    const onApproval = vi.fn();
    subscribePiSessionEvents("dev_1", "pis_1", { onOpen: vi.fn(), onChat, onApproval, onError: vi.fn() });
    directMock.calls[0].options.onOpen();
    directMock.calls[0].options.onEvent(approvalFrame());
    // 路由未知：事件被丢弃，中继保持。
    expect(onApproval).not.toHaveBeenCalled();
    useWebStore.getState().rememberPiRouting("dev_1", [{ id: "pis_1", nativeId: "native_1", directory: "/work/app", projectId: "proj_1" }]);
    directMock.calls[0].options.onEvent(approvalFrame());
    expect(onApproval).toHaveBeenCalledTimes(1);
    const translated = JSON.parse(onApproval.mock.calls[0][0] as string);
    expect(Object.keys(translated.body).sort()).toEqual(["approvals", "epoch", "sequence", "sessionId", "type"]);
    expect(translated.body.sessionId).toBe("pis_1");
    expect(translated.body.approvals[0].sessionId).toBe("pis_1");
  });

  it("falls back to the relay when the direct stream becomes unavailable", () => {
    useWebStore.getState().rememberPiRouting("dev_1", [{ id: "pis_1", nativeId: "native_1", directory: "/work/app", projectId: "proj_1" }]);
    const onOpen = vi.fn();
    const onError = vi.fn();
    subscribePiSessionEvents("dev_1", "pis_1", { onOpen, onChat: vi.fn(), onApproval: vi.fn(), onError });
    directMock.calls[0].options.onOpen();
    directMock.calls[0].options.onUnavailable();
    expect(onError).toHaveBeenCalledTimes(1);
    const relay = sources[sources.length - 1];
    emitSse(relay, "connected", "{}");
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it("rebuilds the direct subscription after a runtime reset", () => {
    useWebStore.getState().rememberPiRouting("dev_1", [{ id: "pis_1", nativeId: "native_1", directory: "/work/app", projectId: "proj_1" }]);
    const onError = vi.fn();
    subscribePiSessionEvents("dev_1", "pis_1", { onOpen: vi.fn(), onChat: vi.fn(), onApproval: vi.fn(), onError });
    const first = directMock.calls[0];
    first.options.onOpen();
    first.options.onEvent(JSON.stringify({ event: "pi.reset" }));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(directMock.calls).toHaveLength(2);
    directMock.calls[1].options.onOpen();
    directMock.calls[1].options.onEvent(chatFrame({ sequence: 1, status: "idle" }));
    const onChat = vi.fn();
    // 旧的订阅不再投递：新订阅独立工作。
    subscribePiSessionEvents("dev_1", "pis_1", { onOpen: vi.fn(), onChat, onApproval: vi.fn(), onError: vi.fn() });
  });

  it("rejects ambiguous native mappings instead of guessing", () => {
    useWebStore.getState().rememberPiRouting("dev_1", [
      { id: "pis_1", nativeId: "native_1", directory: "/work/app", projectId: "proj_1" },
      { id: "pis_2", nativeId: "native_1", directory: "/work/other", projectId: "proj_2" },
    ]);
    expect(canonicalPiSessionId("dev_1", "native_1", "/work/app")).toBe("pis_1");
    expect(canonicalPiSessionId("dev_1", "native_1", "")).toBeNull();
    expect(canonicalPiSessionId("dev_2", "native_1", "/work/app")).toBeNull();
  });

  it("ignores unrelated or malformed direct frames", () => {
    useWebStore.getState().rememberPiRouting("dev_1", [{ id: "pis_1", nativeId: "native_1", directory: "/work/app", projectId: "proj_1" }]);
    expect(translatePiDirectEvent("dev_1", "not json")).toBeNull();
    expect(translatePiDirectEvent("dev_1", JSON.stringify({ event: "pi-session-status-index", body: {} }))).toBeNull();
    expect(translatePiDirectEvent("dev_1", JSON.stringify({ event: "pi", body: null }))).toBeNull();
    expect(translatePiDirectEvent("dev_1", JSON.stringify({ event: "pi", body: { sessionId: "native_missing" } }))).toBeNull();
    useWebStore.getState().rememberPiRouting("dev_1", [{ id: "pis_1", nativeId: "native_1", directory: "/work/other", projectId: "proj_1" }]);
    expect(translatePiDirectEvent("dev_1", chatFrame())).toBeNull();
    expect(translatePiDirectEvent("dev_1", JSON.stringify({ event: "pi.reset" }))).toEqual({ reset: true });
  });
});
