import { afterEach, describe, expect, it, vi } from "vitest";
import { opencode } from "./api";
import { DIRECT_HEADER_BYTES, DIRECT_MAX_STUN_URLS, DirectFrameReassembler, closeAllDirectTransports, closeDirectTransport, decodeDirectEnvelope, directConnectionInfo, directTransportState, isEligibleDirectRequest, parseDirectFrame, selectReachableSTUNServers, subscribeDirectEventStream, tryDirectOpencode, warmDirectTransport } from "./directTransport";

function frame(kind: number, id: number, index: number, total: number, final: boolean, payload: Uint8Array) {
  const bytes = new Uint8Array(DIRECT_HEADER_BYTES + payload.length);
  const view = new DataView(bytes.buffer);
  bytes[0] = 1; bytes[1] = kind; bytes[2] = final ? 1 : 0;
  view.setBigUint64(4, BigInt(id), false); view.setUint32(12, index, false); view.setUint32(16, total, false);
  bytes.set(payload, DIRECT_HEADER_BYTES); return bytes;
}
async function gzip(value: unknown) {
  const stream = new ReadableStream<BufferSource>({ start(controller) { controller.enqueue(new TextEncoder().encode(JSON.stringify(value))); controller.close(); } }).pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

afterEach(() => { closeAllDirectTransports(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("direct framing", () => {
  it("matches the Go big-endian frame fixture", () => {
    const bytes = frame(1, 0x01020304050607, 0x08090a0b, 3, true, new Uint8Array([1, 2, 3]));
    expect([...bytes.slice(0, DIRECT_HEADER_BYTES)]).toEqual([1, 1, 1, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 0, 0, 0, 3]);
    expect(parseDirectFrame(bytes)).toMatchObject({ kind: 1, streamId: 0x01020304050607, chunkIndex: 0x08090a0b, total: 3, final: true });
  });

  it("reassembles gzip payloads and rejects malformed ordering", async () => {
    const payload = await gzip({ id: "7", ok: true, status: 200, body: { value: 1 } });
    const reassembler = new DirectFrameReassembler();
    expect(reassembler.push(frame(1, 7, 0, payload.length, false, payload.slice(0, 4)))).toBeNull();
    const complete = reassembler.push(frame(1, 7, 1, payload.length, true, payload.slice(4)));
    expect(complete?.bytes).toEqual(payload);
    expect(() => reassembler.push(frame(1, 8, 1, 1, true, new Uint8Array([1])))).toThrow();
    expect(() => parseDirectFrame(frame(1, 2, 0, 1, true, new Uint8Array(16 * 1024 + 1)))).toThrow();
  });

  it("limits decompressed envelopes before concatenating them", async () => {
    const cancel = vi.spyOn(ReadableStreamDefaultReader.prototype, "cancel");
    await expect(decodeDirectEnvelope(await gzip({ body: "too large" }), 4)).rejects.toThrow("decompressed size limit");
    expect(cancel).toHaveBeenCalledOnce();
  });
});

class MockChannel {
  readyState: RTCDataChannelState = "open";
  binaryType: BinaryType = "arraybuffer";
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: Event) => void) | null = null;
  sent: string[] = [];
  send(value: string) { this.sent.push(value); }
  close() { this.readyState = "closed"; }
}
class MockPeer {
  localDescription: RTCSessionDescription | null = { type: "offer", sdp: "offer" } as RTCSessionDescription;
  iceGatheringState: RTCIceGatheringState = "complete";
  connectionState: RTCPeerConnectionState = "connected";
  onicegatheringstatechange: ((event: Event) => void) | null = null;
  onconnectionstatechange: ((event: Event) => void) | null = null;
  channel = new MockChannel();
  createDataChannel = vi.fn(() => this.channel);
  createOffer = vi.fn(async () => ({ type: "offer" as RTCSdpType, sdp: "offer" }));
  setLocalDescription = vi.fn(async () => undefined);
  setRemoteDescription = vi.fn(async () => undefined);
  close = vi.fn();
  addEventListener = vi.fn();
  removeEventListener = vi.fn();
  getStats = vi.fn(async (): Promise<RTCStatsReport> => new Map() as unknown as RTCStatsReport);
}

// ProbePeer 模拟单服务器 ICE 收集：可达时先给出 srflx 候选，不可达时直接完成收集。
class ProbePeer {
  iceGatheringState: RTCIceGatheringState = "gathering";
  closed = false;
  private listeners = new Map<string, Set<(event: unknown) => void>>();
  constructor(private readonly reachable: boolean) {}
  createDataChannel() { return new MockChannel(); }
  async createOffer() { return { type: "offer" as RTCSdpType, sdp: "offer" }; }
  async setLocalDescription() {
    queueMicrotask(() => {
      if (this.reachable) this.emit("icecandidate", { candidate: { type: "srflx" } });
      this.iceGatheringState = "complete";
      this.emit("icegatheringstatechange", {});
    });
  }
  addEventListener(type: string, listener: (event: unknown) => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }
  removeEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.get(type)?.delete(listener);
  }
  close() { this.closed = true; }
  private emit(type: string, event: unknown) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }
}

// stubProbePeers 用给定的可达性表替换 RTCPeerConnection，并返回每次构造的服务器列表。
function stubProbePeers(reachability: Record<string, boolean>) {
  const constructions: string[][] = [];
  vi.stubGlobal("RTCPeerConnection", vi.fn(function (configuration: { iceServers?: { urls?: string[] }[] }) {
    const servers = (configuration?.iceServers ?? []).flatMap((server) => server.urls ?? []);
    constructions.push(servers);
    return new ProbePeer(Boolean(reachability[servers[0] ?? ""]));
  }));
  return constructions;
}

describe("direct STUN selection", () => {
  it("keeps only the servers that return a srflx candidate", async () => {
    const urls = ["stun:one.select-a.test", "stun:two.select-a.test", "stun:three.select-a.test"];
    stubProbePeers({ [urls[0]]: true, [urls[2]]: true });
    await expect(selectReachableSTUNServers(urls, new AbortController().signal)).resolves.toEqual([urls[0], urls[2]]);
  });

  it("keeps the full list when no server responds", async () => {
    const urls = ["stun:one.select-b.test", "stun:two.select-b.test"];
    stubProbePeers({});
    await expect(selectReachableSTUNServers(urls, new AbortController().signal)).resolves.toEqual(urls);
  });

  it("caches a reachable selection and bounds the probe count", async () => {
    const urls = ["stun:one.select-c.test", "stun:two.select-c.test"];
    const constructions = stubProbePeers({ [urls[0]]: true });
    await selectReachableSTUNServers(urls, new AbortController().signal);
    expect(constructions).toHaveLength(2);
    // 第二次命中缓存，不再探测。
    await selectReachableSTUNServers(urls, new AbortController().signal);
    expect(constructions).toHaveLength(2);

    const many = Array.from({ length: DIRECT_MAX_STUN_URLS + 3 }, (_, index) => `stun:bound-${index}.select-c.test`);
    const bounded = stubProbePeers({});
    await selectReachableSTUNServers(many, new AbortController().signal);
    expect(bounded).toHaveLength(DIRECT_MAX_STUN_URLS);
  });

  it("creates the real connection with only the reachable servers", async () => {
    const urls = ["stun:one.select-d.test", "stun:two.select-d.test"];
    const constructions: string[][] = [];
    const real = new MockPeer();
    vi.stubGlobal("RTCPeerConnection", vi.fn(function (this: unknown, configuration: { iceServers?: { urls?: string[] }[] }) {
      const servers = (configuration?.iceServers ?? []).flatMap((server) => server.urls ?? []);
      constructions.push(servers);
      // 前 N 次构造是探测，之后才是真实连接。
      return constructions.length <= urls.length ? new ProbePeer(servers[0] === urls[1]) : real;
    }));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/config")) return new Response(JSON.stringify({ enabled: true, stunUrls: urls }), { status: 200 });
      return new Response(JSON.stringify({ leaseId: "lease_1", answerSdp: "answer", expiresAt: new Date(Date.now() + 60_000).toISOString() }), { status: 200 });
    }));
    warmDirectTransport("dev/select");
    await vi.waitFor(() => expect(constructions).toHaveLength(urls.length + 1));
    // 只有第二个经过探测的服务器可达。
    expect(constructions[urls.length]).toEqual([urls[1]]);
    closeAllDirectTransports();
  });
});

describe("direct transport lifecycle", () => {
  it("negotiates once, waits for ready, sends GET and cancels aborted work", async () => {
    const peer = new MockPeer();
    vi.stubGlobal("RTCPeerConnection", vi.fn(function () { return peer; }));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/config")) return new Response(JSON.stringify({ enabled: true, stunUrls: ["stun:example.test"] }), { status: 200 });
      if (url.endsWith("/offer")) return new Response(JSON.stringify({ leaseId: "lease_1", answerSdp: "answer", expiresAt: new Date(Date.now() + 60_000).toISOString() }), { status: 200 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));
    warmDirectTransport("dev/a");
    await vi.waitFor(() => expect(peer.setRemoteDescription).toHaveBeenCalled());
    expect(directTransportState("dev/a")).toBe("warming");
    peer.channel.onmessage?.({ data: JSON.stringify({ type: "ready" }) } as MessageEvent);
    await vi.waitFor(() => expect(directTransportState("dev/a")).toBe("ready"));
    const request = opencode<{ healthy: boolean }>("dev/a", { method: "GET", path: "/global/health" });
    await vi.waitFor(() => expect(peer.channel.sent).toHaveLength(1));
    const sent = JSON.parse(peer.channel.sent[0]);
    const response = await gzip({ id: String(sent.id), ok: true, status: 200, body: { healthy: true } });
    peer.channel.onmessage?.({ data: frame(1, sent.id, 0, response.length, true, response).buffer } as MessageEvent);
    await expect(request).resolves.toEqual({ healthy: true });
    expect((fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.map((call) => String(call[0]))).not.toContain("/api/dev/a/opencode");
    const controller = new AbortController();
    const pending = tryDirectOpencode("dev/a", { method: "GET", path: "/global/health" }, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(peer.channel.sent.map((value) => JSON.parse(value))).toContainEqual(expect.objectContaining({ type: "cancel" }));
    const canceled = JSON.parse(peer.channel.sent.find((value) => JSON.parse(value).type === "cancel")!);
    const lateResponse = await gzip({ id: String(canceled.id), ok: true, status: 200, body: { stale: true } });
    peer.channel.onmessage?.({ data: frame(1, canceled.id, 0, lateResponse.length, true, lateResponse).buffer } as MessageEvent);
    await vi.waitFor(() => expect(directTransportState("dev/a")).toBe("ready"));
    closeAllDirectTransports();
    expect(peer.close).toHaveBeenCalled();
  });

  // Cloud 默认签发 30 分钟租约（ADR-0094），浏览器必须接受这个长度的应答；
  // 旧的 15 分钟上限会把每条正常应答判为非法并立刻关闭，造成反复重连。
  it("accepts a thirty-minute lease answer without closing it", async () => {
    const peer = new MockPeer();
    vi.stubGlobal("RTCPeerConnection", vi.fn(function () { return peer; }));
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      calls.push(String(url));
      if (url.endsWith("/config")) return new Response(JSON.stringify({ enabled: true, stunUrls: [] }), { status: 200 });
      if (url.endsWith("/offer")) return new Response(JSON.stringify({ leaseId: "lease_30m", answerSdp: "answer", expiresAt: new Date(Date.now() + 30 * 60_000).toISOString() }), { status: 200 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));
    warmDirectTransport("dev/lease-cap");
    await vi.waitFor(() => expect(peer.setRemoteDescription).toHaveBeenCalled());
    peer.channel.onmessage?.({ data: JSON.stringify({ type: "ready" }) } as MessageEvent);
    await vi.waitFor(() => expect(directTransportState("dev/lease-cap")).toBe("ready"));
    expect(calls.filter((url) => url.endsWith("/direct/close"))).toHaveLength(0);
  });

  it("rejects an aborted request when closing the channel makes cancel fail", async () => {
    const peer = new MockPeer();
    vi.stubGlobal("RTCPeerConnection", vi.fn(function () { return peer; }));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/config")
      ? new Response(JSON.stringify({ enabled: true, stunUrls: [] }))
      : new Response(JSON.stringify({ leaseId: "lease_1", answerSdp: "answer", expiresAt: new Date(Date.now() + 60_000).toISOString() }))));
    warmDirectTransport("dev");
    await vi.waitFor(() => expect(peer.setRemoteDescription).toHaveBeenCalled());
    peer.channel.onmessage?.({ data: JSON.stringify({ type: "ready" }) } as MessageEvent);
    await vi.waitFor(() => expect(directTransportState("dev")).toBe("ready"));
    const controller = new AbortController();
    const request = tryDirectOpencode("dev", { method: "GET", path: "/global/health" }, controller.signal);
    await vi.waitFor(() => expect(peer.channel.sent).toHaveLength(1));

    peer.channel.readyState = "closed";
    controller.abort();

    await expect(request).rejects.toMatchObject({ name: "AbortError" });
  });

  it("ignores a late response after a direct request timeout", async () => {
    const peer = new MockPeer();
    vi.stubGlobal("RTCPeerConnection", vi.fn(function () { return peer; }));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/config")
      ? new Response(JSON.stringify({ enabled: true, stunUrls: [] }))
      : new Response(JSON.stringify({ leaseId: "lease_1", answerSdp: "answer", expiresAt: new Date(Date.now() + 60_000).toISOString() }))));
    warmDirectTransport("dev");
    await vi.waitFor(() => expect(peer.setRemoteDescription).toHaveBeenCalled());
    peer.channel.onmessage?.({ data: JSON.stringify({ type: "ready" }) } as MessageEvent);
    await vi.waitFor(() => expect(directTransportState("dev")).toBe("ready"));
    vi.useFakeTimers();
    const request = tryDirectOpencode("dev", { method: "GET", path: "/global/health" });
    const timedOut = expect(request).rejects.toThrow("timed out");
    const sent = JSON.parse(peer.channel.sent[0]);
    await vi.advanceTimersByTimeAsync(240_000);
    await timedOut;
    const lateResponse = await gzip({ id: String(sent.id), ok: true, status: 200, body: { stale: true } });
    peer.channel.onmessage?.({ data: frame(1, sent.id, 0, lateResponse.length, true, lateResponse).buffer } as MessageEvent);
    await Promise.resolve();
    expect(directTransportState("dev")).toBe("ready");
    vi.useRealTimers();
  });

  it("returns null while unavailable and keeps metadata in relay", async () => {
    vi.stubGlobal("RTCPeerConnection", undefined);
    await expect(tryDirectOpencode("dev", { method: "GET", path: "/global/health" })).resolves.toBeNull();
    // 生成 Cloud 元数据的读取始终走中继（ADR-0028）。
    expect(isEligibleDirectRequest("opencode", { method: "GET", path: "/session" }, "writable")).toBe(false);
    expect(isEligibleDirectRequest("opencode", { method: "GET", path: "/project" }, "writable")).toBe(false);
    expect(isEligibleDirectRequest("opencode", { method: "GET", path: "/session/ses_1" }, "writable")).toBe(false);
    expect(isEligibleDirectRequest("opencode", { method: "GET", path: "/session/ses_1/message" }, "writable")).toBe(true);
    expect(isEligibleDirectRequest("opencode", { method: "GET", path: "/session/ses_1/message/msg_1" }, "writable")).toBe(true);
  });

  it("measures the request body in UTF-8 bytes", () => {
    const write = (text: string) => ({ method: "POST", path: "/session/ses_1/permissions/per_1", body: { response: text } });
    // 每个汉字占 3 个 UTF-8 字节，所以 12k 个汉字超过 32 KiB 上限。
    expect(isEligibleDirectRequest("opencode", write("汉".repeat(12_000)), "writable")).toBe(false);
    expect(isEligibleDirectRequest("opencode", write("汉".repeat(8_000)), "writable")).toBe(true);
  });

  it("allows only the writes Cloud does not need to observe", async () => {
    const write = { method: "POST", path: "/session/ses_1/permissions/per_1", body: { response: "once" } };
    expect(isEligibleDirectRequest("opencode", write, "readOnly")).toBe(false);
    expect(isEligibleDirectRequest("opencode", write, "writable")).toBe(true);
    expect(isEligibleDirectRequest("opencode", { method: "POST", path: "/cm/restart" }, "writable")).toBe(true);
    expect(isEligibleDirectRequest("opencode", { method: "POST", path: "/session/ses_1/abort" }, "writable")).toBe(true);
    expect(isEligibleDirectRequest("opencode", { method: "PUT", path: "/session/ses_1/message/msg_1" }, "writable")).toBe(false);
    // 会话创建与标题重生成会生成 Cloud 元数据。
    expect(isEligibleDirectRequest("opencode", { method: "POST", path: "/session" }, "writable")).toBe(false);
    expect(isEligibleDirectRequest("opencode", { method: "POST", path: "/session/ses_1/title/regenerate" }, "writable")).toBe(false);
    // prompt_async 和阻塞式 message 触发 Cloud 失败即拒的完成通知挂载。
    expect(isEligibleDirectRequest("opencode", { method: "POST", path: "/session/ses_1/prompt_async" }, "writable")).toBe(false);
    expect(isEligibleDirectRequest("opencode", { method: "POST", path: "/session/ses_1/message", body: { parts: [] } }, "writable")).toBe(false);
    // 会话删除必须走 Cloud 的专用路由，提问回复由 Cloud 先校验。
    expect(isEligibleDirectRequest("opencode", { method: "DELETE", path: "/session/ses_1" }, "writable")).toBe(false);
    expect(isEligibleDirectRequest("opencode", { method: "POST", path: "/question/que_1/reply" }, "writable")).toBe(false);
    // 正文超过单帧上限的写入退回中继。
    expect(isEligibleDirectRequest("opencode", { method: "POST", path: "/session/ses_1/permissions/per_1", body: { response: "x".repeat(40 * 1024) } }, "writable")).toBe(false);
    expect(isEligibleDirectRequest("opencode", { method: "GET", path: "/global/health", body: {} }, "writable")).toBe(false);
    expect(isEligibleDirectRequest("opencode", { method: "GET", path: "/session/../secret" }, "writable")).toBe(false);
  });

  it("admits only routing-complete pi operations and never the catalog set", () => {
    const cmd = (operation: string) => ({
      method: "POST",
      path: "/cm/coding-agent",
      projectPath: "/work/app",
      projectID: "proj_1",
      body: { operation, cwd: "/work/app", nativeId: "native_1" },
    });
    // 目录同步必须留在中继（ADR-0097）；提示与取消在通知改为 Agent 主动上报后
    // 可以直连（ADR-0099）。
    for (const operation of ["project.list", "session.list", "session.get", "session.create", "session.close", "session.name.regenerate"]) {
      expect(isEligibleDirectRequest("pi", cmd(operation), "writable")).toBe(false);
    }
    expect(isEligibleDirectRequest("pi", cmd("chat.history"), "readOnly")).toBe(true);
    expect(isEligibleDirectRequest("pi", cmd("approval.list"), "readOnly")).toBe(true);
    expect(isEligibleDirectRequest("pi", cmd("chat.prompt"), "readOnly")).toBe(false);
    expect(isEligibleDirectRequest("pi", cmd("chat.prompt"), "writable")).toBe(true);
    expect(isEligibleDirectRequest("pi", cmd("chat.cancel"), "writable")).toBe(true);
    expect(isEligibleDirectRequest("pi", cmd("approval.respond"), "readOnly")).toBe(false);
    expect(isEligibleDirectRequest("pi", cmd("approval.respond"), "writable")).toBe(true);
    expect(isEligibleDirectRequest("pi", cmd("model.set"), "writable")).toBe(true);
    // 路由信息不完整或与 projectPath 不一致时拒绝。
    expect(isEligibleDirectRequest("pi", { method: "POST", path: "/cm/coding-agent", projectPath: "/other", body: { operation: "chat.history", cwd: "/work/app", nativeId: "native_1" } }, "writable")).toBe(false);
    expect(isEligibleDirectRequest("pi", { method: "POST", path: "/cm/coding-agent", projectPath: "/work/app", body: { operation: "chat.history", cwd: "/work/app" } }, "writable")).toBe(false);
    expect(isEligibleDirectRequest("pi", { method: "GET", path: "/cm/coding-agent", body: cmd("chat.history").body }, "writable")).toBe(false);
  });

  it("carries the target and the body on the direct request frame", async () => {
    const peer = new MockPeer();
    vi.stubGlobal("RTCPeerConnection", vi.fn(function () { return peer; }));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/config")
      ? new Response(JSON.stringify({ enabled: true, stunUrls: [], readOnly: false }))
      : new Response(JSON.stringify({ leaseId: "lease_1", answerSdp: "answer", expiresAt: new Date(Date.now() + 60_000).toISOString() }))));
    warmDirectTransport("dev");
    await vi.waitFor(() => expect(peer.setRemoteDescription).toHaveBeenCalled());
    peer.channel.onmessage?.({ data: JSON.stringify({ type: "ready" }) } as MessageEvent);
    await vi.waitFor(() => expect(directTransportState("dev")).toBe("ready"));
    const request = tryDirectOpencode("dev", { method: "POST", path: "/session/ses_1/abort", body: { reason: "user" } });
    await vi.waitFor(() => expect(peer.channel.sent).toHaveLength(1));
    expect(JSON.parse(peer.channel.sent[0])).toMatchObject({ type: "request", target: "opencode", method: "POST", path: "/session/ses_1/abort", body: { reason: "user" } });
    const sent = JSON.parse(peer.channel.sent[0]);
    const response = await gzip({ id: String(sent.id), ok: true, status: 200, body: { aborted: true } });
    peer.channel.onmessage?.({ data: frame(1, sent.id, 0, response.length, true, response).buffer } as MessageEvent);
    await expect(request).resolves.toMatchObject({ body: { aborted: true } });
  });

  it("renews the lease before it expires", async () => {
    const peer = new MockPeer();
    vi.stubGlobal("RTCPeerConnection", vi.fn(function () { return peer; }));
    const renewBodies: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/config")) return new Response(JSON.stringify({ enabled: true, stunUrls: [] }));
      if (url.endsWith("/offer")) return new Response(JSON.stringify({ leaseId: "lease_1", answerSdp: "answer", expiresAt: new Date(Date.now() + 600_000).toISOString() }));
      renewBodies.push(String(init?.body));
      return new Response(JSON.stringify({ leaseId: "lease_1", expiresAt: new Date(Date.now() + 1_800_000).toISOString() }));
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    warmDirectTransport("dev");
    await vi.waitFor(() => expect(peer.setRemoteDescription).toHaveBeenCalled());
    peer.channel.onmessage?.({ data: JSON.stringify({ type: "ready" }) } as MessageEvent);
    await vi.waitFor(() => expect(directTransportState("dev")).toBe("ready"));
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/renew"))).toBe(false);
    await vi.advanceTimersByTimeAsync(330_000);
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/renew"))).toBe(true));
    expect(String(fetchMock.mock.calls.find(([url]) => String(url).endsWith("/renew"))![0])).toBe("/api/devices/dev/direct/renew");
    expect(renewBodies).toEqual([JSON.stringify({ leaseId: "lease_1" })]);
    // 续期成功后连接保持就绪，并安排下一次续期。
    expect(directTransportState("dev")).toBe("ready");
    await vi.advanceTimersByTimeAsync(900_000);
    await vi.waitFor(() => expect(renewBodies).toHaveLength(2));
    expect(directTransportState("dev")).toBe("ready");
    vi.useRealTimers();
  });

  it("closes the transport when the lease cannot be renewed", async () => {
    const peer = new MockPeer();
    vi.stubGlobal("RTCPeerConnection", vi.fn(function () { return peer; }));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/config")) return new Response(JSON.stringify({ enabled: true, stunUrls: [] }));
      if (url.endsWith("/offer")) return new Response(JSON.stringify({ leaseId: "lease_1", answerSdp: "answer", expiresAt: new Date(Date.now() + 600_000).toISOString() }));
      return new Response(JSON.stringify({ error: "expired" }), { status: 404 });
    }));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    warmDirectTransport("dev");
    await vi.waitFor(() => expect(peer.setRemoteDescription).toHaveBeenCalled());
    peer.channel.onmessage?.({ data: JSON.stringify({ type: "ready" }) } as MessageEvent);
    await vi.waitFor(() => expect(directTransportState("dev")).toBe("ready"));
    await vi.advanceTimersByTimeAsync(330_000);
    await vi.waitFor(() => expect(directTransportState("dev")).toBe("closed"));
    vi.useRealTimers();
  });

  it("aborts warming work and ignores continuations after close", async () => {
    const peer = new MockPeer();
    vi.stubGlobal("RTCPeerConnection", vi.fn(function () { return peer; }));
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      (init?.signal as AbortSignal).addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
    })));
    warmDirectTransport("dev");
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    closeDirectTransport("dev");
    await Promise.resolve();
    expect(peer.createDataChannel).not.toHaveBeenCalled();
    expect(directTransportState("dev")).toBe("closed");
  });

  it("acknowledges one shared event subscription, converts envelopes, and reports activity", async () => {
    const peer = new MockPeer();
    vi.stubGlobal("RTCPeerConnection", vi.fn(function () { return peer; }));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/config")
      ? new Response(JSON.stringify({ enabled: true, stunUrls: [] }))
      : new Response(JSON.stringify({ leaseId: "lease_1", answerSdp: "answer", expiresAt: new Date(Date.now() + 60_000).toISOString() }))));
    warmDirectTransport("dev");
    await vi.waitFor(() => expect(peer.setRemoteDescription).toHaveBeenCalled());
    peer.channel.onmessage?.({ data: JSON.stringify({ type: "ready" }) } as MessageEvent);
    await vi.waitFor(() => expect(directTransportState("dev")).toBe("ready"));
    const onOpen = vi.fn(), onEvent = vi.fn(), onActivity = vi.fn(), onUnavailable = vi.fn();
    const cleanup = subscribeDirectEventStream("dev", { onOpen, onEvent, onActivity, onUnavailable });
    await vi.waitFor(() => expect(peer.channel.sent).toHaveLength(1));
    const subscribe = JSON.parse(peer.channel.sent[0]);
    expect(subscribe).toMatchObject({ type: "subscribe", id: expect.any(Number) });
    peer.channel.onmessage?.({ data: JSON.stringify({ type: "subscribe", id: subscribe.id, ok: true, status: 200, subscriptionId: subscribe.subscriptionId }) } as MessageEvent);
    await vi.waitFor(() => expect(onOpen).toHaveBeenCalledTimes(1));
    const payload = await gzip({ subscriptionId: subscribe.subscriptionId, event: "session.updated", projectId: "p1", projectPath: "/work", body: { id: "ses_1" }, headers: { "X-Code-Mirror-Event-Epoch": "abcdefghijklmnop", "X-Code-Mirror-Event-Sequence": "42" } });
    peer.channel.onmessage?.({ data: frame(2, 9, 0, payload.length, true, payload).buffer } as MessageEvent);
    await vi.waitFor(() => expect(onEvent).toHaveBeenCalledWith(JSON.stringify({ event: "session.updated", projectId: "p1", projectPath: "/work", body: { id: "ses_1" }, epoch: "abcdefghijklmnop", sequence: 42 })));
    peer.channel.onmessage?.({ data: JSON.stringify({ type: "pong" }) } as MessageEvent);
    await vi.waitFor(() => expect(onActivity).toHaveBeenCalled());
    cleanup();
    expect(peer.channel.sent.map((value) => JSON.parse(value))).toContainEqual(expect.objectContaining({ type: "unsubscribe", subscriptionId: subscribe.subscriptionId }));
    expect(onUnavailable).not.toHaveBeenCalled();
  });

	it("closes the transport when queued decode frames exceed the bound", async () => {
		const peer = new MockPeer();
		vi.stubGlobal("RTCPeerConnection", vi.fn(function () { return peer; }));
		vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/config")
			? new Response(JSON.stringify({ enabled: true, stunUrls: [] }))
			: new Response(JSON.stringify({ leaseId: "lease_1", answerSdp: "answer", expiresAt: new Date(Date.now() + 60_000).toISOString() }))));
		warmDirectTransport("overflow");
		await vi.waitFor(() => expect(peer.setRemoteDescription).toHaveBeenCalled());
		peer.channel.onmessage?.({ data: JSON.stringify({ type: "ready" }) } as MessageEvent);
		await vi.waitFor(() => expect(directTransportState("overflow")).toBe("ready"));
		for (let index = 0; index < 129; index++) peer.channel.onmessage?.({ data: JSON.stringify({ type: "pong" }) } as MessageEvent);
		await vi.waitFor(() => expect(directTransportState("overflow")).toBe("closed"));
	});

  it("unsubscribes when a subscription ACK arrives after its consumer stopped", async () => {
    const peer = new MockPeer();
    vi.stubGlobal("RTCPeerConnection", vi.fn(function () { return peer; }));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/config")
      ? new Response(JSON.stringify({ enabled: true, stunUrls: [] }))
      : new Response(JSON.stringify({ leaseId: "lease_1", answerSdp: "answer", expiresAt: new Date(Date.now() + 60_000).toISOString() }))));
    warmDirectTransport("dev");
    await vi.waitFor(() => expect(peer.setRemoteDescription).toHaveBeenCalled());
    peer.channel.onmessage?.({ data: JSON.stringify({ type: "ready" }) } as MessageEvent);
    await vi.waitFor(() => expect(directTransportState("dev")).toBe("ready"));
    const cleanup = subscribeDirectEventStream("dev", { onOpen: vi.fn(), onEvent: vi.fn(), onActivity: vi.fn(), onUnavailable: vi.fn() });
    await vi.waitFor(() => expect(peer.channel.sent).toHaveLength(1));
    const subscribe = JSON.parse(peer.channel.sent[0]);
    cleanup();
    peer.channel.onmessage?.({ data: JSON.stringify({ type: "subscribe", id: subscribe.id, ok: true, status: 200, subscriptionId: subscribe.subscriptionId }) } as MessageEvent);
    await vi.waitFor(() => expect(peer.channel.sent.map((value) => JSON.parse(value))).toContainEqual(expect.objectContaining({ type: "unsubscribe", subscriptionId: subscribe.subscriptionId })));
  });

  it("unsubscribes when a timed-out subscription ACK arrives late", async () => {
    const peer = new MockPeer();
    vi.stubGlobal("RTCPeerConnection", vi.fn(function () { return peer; }));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/config")
      ? new Response(JSON.stringify({ enabled: true, stunUrls: [] }))
      : new Response(JSON.stringify({ leaseId: "lease_1", answerSdp: "answer", expiresAt: new Date(Date.now() + 60_000).toISOString() }))));
    warmDirectTransport("dev");
    await vi.waitFor(() => expect(peer.setRemoteDescription).toHaveBeenCalled());
    peer.channel.onmessage?.({ data: JSON.stringify({ type: "ready" }) } as MessageEvent);
    await vi.waitFor(() => expect(directTransportState("dev")).toBe("ready"));
    vi.useFakeTimers();
    const cleanup = subscribeDirectEventStream("dev", { onOpen: vi.fn(), onEvent: vi.fn(), onActivity: vi.fn(), onUnavailable: vi.fn() });
    const subscribe = JSON.parse(peer.channel.sent[0]);
    await vi.advanceTimersByTimeAsync(15_000);
    peer.channel.onmessage?.({ data: JSON.stringify({ type: "subscribe", id: subscribe.id, ok: true, status: 200, subscriptionId: subscribe.subscriptionId }) } as MessageEvent);
    await vi.waitFor(() => expect(peer.channel.sent.map((value) => JSON.parse(value))).toContainEqual(expect.objectContaining({ type: "unsubscribe", subscriptionId: subscribe.subscriptionId })));
    cleanup();
    vi.useRealTimers();
  });

  it("does not relay-retry a direct application error", async () => {
    const peer = new MockPeer();
    vi.stubGlobal("RTCPeerConnection", vi.fn(function () { return peer; }));
    const fetchMock = vi.fn(async (url: string) => url.endsWith("/config")
      ? new Response(JSON.stringify({ enabled: true, stunUrls: [] }))
      : url.endsWith("/offer")
        ? new Response(JSON.stringify({ leaseId: "lease_1", answerSdp: "answer", expiresAt: new Date(Date.now() + 60_000).toISOString() }))
        : new Response(JSON.stringify({ ok: true })));
    vi.stubGlobal("fetch", fetchMock);
    warmDirectTransport("dev");
    await vi.waitFor(() => expect(peer.setRemoteDescription).toHaveBeenCalled());
    peer.channel.onmessage?.({ data: JSON.stringify({ type: "ready" }) } as MessageEvent);
    await vi.waitFor(() => expect(directTransportState("dev")).toBe("ready"));
    const request = opencode("dev", { method: "GET", path: "/session/ses_1/message/msg_1" });
    await vi.waitFor(() => expect(peer.channel.sent).toHaveLength(1));
    const sent = JSON.parse(peer.channel.sent[0]);
    const response = await gzip({ id: String(sent.id), ok: false, status: 404, error: "missing" });
    peer.channel.onmessage?.({ data: frame(1, sent.id, 0, response.length, true, response).buffer } as MessageEvent);
    await expect(request).rejects.toMatchObject({ name: "OpencodeError", status: 404 });
    expect(fetchMock.mock.calls.map(([url]) => String(url))).not.toContain("/api/devices/dev/opencode");
  });

  it("retries a direct GET through the relay when the fallback header requests it", async () => {
    const peer = new MockPeer();
    vi.stubGlobal("RTCPeerConnection", vi.fn(function () { return peer; }));
    const fetchMock = vi.fn(async (url: string) => url.endsWith("/config")
      ? new Response(JSON.stringify({ enabled: true, stunUrls: [] }))
      : url.endsWith("/offer")
        ? new Response(JSON.stringify({ leaseId: "lease_1", answerSdp: "answer", expiresAt: new Date(Date.now() + 60_000).toISOString() }))
        : new Response(JSON.stringify({ ok: true, status: 200, body: { relay: true } })));
    vi.stubGlobal("fetch", fetchMock);
    warmDirectTransport("dev");
    await vi.waitFor(() => expect(peer.setRemoteDescription).toHaveBeenCalled());
    peer.channel.onmessage?.({ data: JSON.stringify({ type: "ready" }) } as MessageEvent);
    await vi.waitFor(() => expect(directTransportState("dev")).toBe("ready"));
    const request = opencode("dev", { method: "GET", path: "/global/health" });
    await vi.waitFor(() => expect(peer.channel.sent).toHaveLength(1));
    const sent = JSON.parse(peer.channel.sent[0]);
    const response = await gzip({ id: String(sent.id), ok: false, status: 503, error: "relay", headers: { "x-code-mirror-direct-fallback": "TRUE" } });
    peer.channel.onmessage?.({ data: frame(1, sent.id, 0, response.length, true, response).buffer } as MessageEvent);
    await expect(request).resolves.toEqual({ relay: true });
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toContain("/api/devices/dev/opencode");
  });

  it("sends a write over the ready channel", async () => {
    const peer = new MockPeer();
    vi.stubGlobal("RTCPeerConnection", vi.fn(function () { return peer; }));
    const fetchMock = vi.fn(async (url: string) => url.endsWith("/config")
      ? new Response(JSON.stringify({ enabled: true, stunUrls: [], readOnly: false }))
      : url.endsWith("/offer")
        ? new Response(JSON.stringify({ leaseId: "lease_1", answerSdp: "answer", expiresAt: new Date(Date.now() + 60_000).toISOString() }))
        : new Response(JSON.stringify({ ok: true, status: 200, body: { relay: true } })));
    vi.stubGlobal("fetch", fetchMock);
    warmDirectTransport("dev");
    await vi.waitFor(() => expect(peer.setRemoteDescription).toHaveBeenCalled());
    peer.channel.onmessage?.({ data: JSON.stringify({ type: "ready" }) } as MessageEvent);
    await vi.waitFor(() => expect(directTransportState("dev")).toBe("ready"));
    const request = opencode("dev", { method: "POST", path: "/session/ses_1/permissions/per_1", body: { response: "once" } });
    await vi.waitFor(() => expect(peer.channel.sent).toHaveLength(1));
    const sent = JSON.parse(peer.channel.sent[0]);
    expect(sent).toMatchObject({ target: "opencode", method: "POST", path: "/session/ses_1/permissions/per_1", body: { response: "once" } });
    const response = await gzip({ id: String(sent.id), ok: true, status: 200, body: {} });
    peer.channel.onmessage?.({ data: frame(1, sent.id, 0, response.length, true, response).buffer } as MessageEvent);
    await expect(request).resolves.toEqual({});
    expect(fetchMock.mock.calls.map(([url]) => String(url))).not.toContain("/api/devices/dev/opencode");
  });

  it("replays a write only when the direct plane did not execute it", async () => {
    const peer = new MockPeer();
    vi.stubGlobal("RTCPeerConnection", vi.fn(function () { return peer; }));
    const fetchMock = vi.fn(async (url: string) => url.endsWith("/config")
      ? new Response(JSON.stringify({ enabled: true, stunUrls: [], readOnly: false }))
      : url.endsWith("/offer")
        ? new Response(JSON.stringify({ leaseId: "lease_1", answerSdp: "answer", expiresAt: new Date(Date.now() + 60_000).toISOString() }))
        : new Response(JSON.stringify({ ok: true, status: 200, body: { relay: true } })));
    vi.stubGlobal("fetch", fetchMock);
    warmDirectTransport("dev");
    await vi.waitFor(() => expect(peer.setRemoteDescription).toHaveBeenCalled());
    peer.channel.onmessage?.({ data: JSON.stringify({ type: "ready" }) } as MessageEvent);
    await vi.waitFor(() => expect(directTransportState("dev")).toBe("ready"));
    const write = () => opencode("dev", { method: "POST", path: "/session/ses_1/permissions/per_1", body: { response: "once" } });
    const relayWrites = () => fetchMock.mock.calls.filter(([url]) => String(url) === "/api/devices/dev/opencode").length;

    // Agent 声明无法服务：请求没有执行，打上回退标记，在中继上重放。
    const rejected = write();
    await vi.waitFor(() => expect(peer.channel.sent).toHaveLength(1));
    const sent = JSON.parse(peer.channel.sent[0]);
    const failed = await gzip({ id: String(sent.id), ok: false, status: 429, error: "direct request is unavailable", headers: { "x-code-mirror-direct-fallback": "true" } });
    peer.channel.onmessage?.({ data: frame(1, sent.id, 0, failed.length, true, failed).buffer } as MessageEvent);
    await expect(rejected).resolves.toEqual({ relay: true });
    expect(relayWrites()).toBe(1);

    // 通道在写入发出前就关闭：没有副作用风险，回退中继。
    peer.channel.readyState = "closed";
    await expect(write()).resolves.toEqual({ relay: true });
    expect(relayWrites()).toBe(2);
  });

  it("does not replay a write whose outcome is unknown", async () => {
    const peer = new MockPeer();
    vi.stubGlobal("RTCPeerConnection", vi.fn(function () { return peer; }));
    const fetchMock = vi.fn(async (url: string) => url.endsWith("/config")
      ? new Response(JSON.stringify({ enabled: true, stunUrls: [], readOnly: false }))
      : url.endsWith("/offer")
        ? new Response(JSON.stringify({ leaseId: "lease_1", answerSdp: "answer", expiresAt: new Date(Date.now() + 60_000).toISOString() }))
        : new Response(JSON.stringify({ ok: true, status: 200, body: { relay: true } })));
    vi.stubGlobal("fetch", fetchMock);
    warmDirectTransport("dev");
    await vi.waitFor(() => expect(peer.setRemoteDescription).toHaveBeenCalled());
    peer.channel.onmessage?.({ data: JSON.stringify({ type: "ready" }) } as MessageEvent);
    await vi.waitFor(() => expect(directTransportState("dev")).toBe("ready"));
    vi.useFakeTimers();
    const request = opencode("dev", { method: "POST", path: "/session/ses_1/permissions/per_1", body: { response: "once" } });
    const failed = expect(request).rejects.toMatchObject({ name: "DirectTransportUnavailableError", attempted: true });
    await vi.advanceTimersByTimeAsync(240_000);
    await failed;
    vi.useRealTimers();
    expect(fetchMock.mock.calls.map(([url]) => String(url))).not.toContain("/api/devices/dev/opencode");
  });
});

describe("direct connection info", () => {
  // statsReport 用普通 Map 模拟浏览器的 getStats 报告：实现只依赖 forEach。
  function statsReport(entries: Record<string, unknown>[]) {
    return new Map(entries.map((entry) => [entry.id as string, entry])) as unknown as RTCStatsReport;
  }

  async function openReadyTransport(deviceId: string) {
    const peer = new MockPeer();
    vi.stubGlobal("RTCPeerConnection", vi.fn(function () { return peer; }));
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.endsWith("/config")) return new Response(JSON.stringify({ enabled: true, stunUrls: [], readOnly: false }), { status: 200 });
      if (url.endsWith("/offer")) return new Response(JSON.stringify({ leaseId: "lease_1", answerSdp: "answer", expiresAt: new Date(Date.now() + 60_000).toISOString() }), { status: 200 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));
    warmDirectTransport(deviceId);
    await vi.waitFor(() => expect(peer.setRemoteDescription).toHaveBeenCalled());
    peer.channel.onmessage?.({ data: JSON.stringify({ type: "ready" }) } as MessageEvent);
    await vi.waitFor(() => expect(directTransportState(deviceId)).toBe("ready"));
    return peer;
  }

  it("reports the selected ICE candidate pair, addresses and traffic", async () => {
    const peer = await openReadyTransport("dev/info");
    peer.getStats.mockResolvedValue(statsReport([
      { id: "T01", type: "transport", selectedCandidatePairId: "CP01" },
      { id: "CP01", type: "candidate-pair", state: "succeeded", nominated: true, localCandidateId: "L01", remoteCandidateId: "R01", currentRoundTripTime: 0.012, bytesSent: 2048, bytesReceived: 4096 },
      { id: "L01", type: "local-candidate", address: "192.168.0.26", port: 51827, protocol: "udp", candidateType: "host", networkType: "wifi" },
      { id: "R01", type: "remote-candidate", address: "61.241.15.146", port: 53657, protocol: "udp", candidateType: "srflx", url: "stun:stun.example.test" },
    ]));

    const info = await directConnectionInfo("dev/info");
    expect(info.state).toBe("ready");
    expect(info.level).toBe("writable");
    expect(info.local).toMatchObject({ address: "192.168.0.26", port: 51827, protocol: "udp", type: "host", networkType: "wifi" });
    expect(info.remote).toMatchObject({ address: "61.241.15.146", port: 53657, protocol: "udp", type: "srflx", server: "stun:stun.example.test" });
    expect(info.rttMs).toBe(12);
    expect(info.bytesSent).toBe(2048);
    expect(info.bytesReceived).toBe(4096);
  });

  it("falls back to the nominated succeeded pair when no transport stat is present", async () => {
    const peer = await openReadyTransport("dev/fallback");
    peer.getStats.mockResolvedValue(statsReport([
      { id: "CP09", type: "candidate-pair", state: "succeeded", nominated: true, localCandidateId: "L09", remoteCandidateId: "R09" },
      { id: "L09", type: "local-candidate", address: "10.0.0.2", port: 41000, protocol: "udp", candidateType: "host" },
      { id: "R09", type: "remote-candidate", address: "10.0.0.9", port: 42000, protocol: "udp", candidateType: "host" },
    ]));

    const info = await directConnectionInfo("dev/fallback");
    expect(info.local).toMatchObject({ address: "10.0.0.2", port: 41000 });
    expect(info.remote).toMatchObject({ address: "10.0.0.9", port: 42000 });
    expect(info.rttMs).toBeUndefined();
  });

  it("returns a closed snapshot and keeps the last close reason", async () => {
    const peer = await openReadyTransport("dev/closed");
    closeDirectTransport("dev/closed");
    expect(peer.close).toHaveBeenCalled();

    // closeDirectTransport 会移除实例，此时只报告“没有通道”。
    await expect(directConnectionInfo("dev/closed")).resolves.toMatchObject({ state: "closed", stunServers: [] });

    const transportOnlyPeer = await openReadyTransport("dev/reason");
    transportOnlyPeer.channel.onclose?.({} as Event);
    const info = await directConnectionInfo("dev/reason");
    expect(info.state).toBe("closed");
    expect(info.lastCloseReason).toBe("channel_closed");
    expect(info.lastCloseAt).toBeGreaterThan(0);
  });
});
