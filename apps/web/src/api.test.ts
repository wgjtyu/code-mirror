import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AbortError,
  IncompleteCatalogError,
  MESSAGE_BLOB_CHUNK_BYTES,
  OpencodeError,
  RequestError,
  decodeMessageBlobUtf8,
  deleteDevice,
  deleteProjectResource,
  deletePushSubscription,
  deleteSessionResource,
  fetchCurrentProject,
  fetchMessageBlobChunk,
  getPushConfig,
  isAbortError,
  isIncompleteCatalog,
  isMessageBlobDescriptor,
  listProjectSessionCatalog,
  listResourceProjects,
  opencode,
  opencodeWithMeta,
  registerDevice,
  reportPushActivity,
  resolveProject,
  resolveSession,
  rotateDeviceCredentials,
  supportsOpenCode,
  supportsPi,
  listPiApprovals,
  listPiChatHistory,
  listPiSessions,
  respondPiApproval,
  updateSessionPreference,
  upsertPushSubscription,
  clearNotifications,
  createNotification,
  deleteNotification,
  listNotifications,
  markNotificationsRead,
  notificationEventsURL,
  opencodeControlEventsWSURL,
} from "./api";
import { closeAllDirectTransports, directTransportState, warmDirectTransport } from "./directTransport";
import { useWebStore } from "./store";

const gzipJSONContentType = "application/x-code-mirror-gzip-json";

// directTestChannel 是一个最小的 DataChannel 假实现，用于直连 Pi 请求测试。
class DirectTestChannel {
  readyState: RTCDataChannelState = "open";
  binaryType: BinaryType = "arraybuffer";
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: Event) => void) | null = null;
  sent: string[] = [];
  send(value: string) { this.sent.push(value); }
  close() { this.readyState = "closed"; }
}
class DirectTestPeer {
  localDescription: RTCSessionDescription | null = { type: "offer", sdp: "offer" } as RTCSessionDescription;
  iceGatheringState: RTCIceGatheringState = "complete";
  connectionState: RTCPeerConnectionState = "connected";
  onicegatheringstatechange: ((event: Event) => void) | null = null;
  onconnectionstatechange: ((event: Event) => void) | null = null;
  channel = new DirectTestChannel();
  createDataChannel = vi.fn(() => this.channel);
  createOffer = vi.fn(async () => ({ type: "offer" as RTCSdpType, sdp: "offer" }));
  setLocalDescription = vi.fn(async () => undefined);
  setRemoteDescription = vi.fn(async () => undefined);
  close = vi.fn();
  addEventListener = vi.fn();
  removeEventListener = vi.fn();
}

async function warmDirectPeer(peer: DirectTestPeer, fetchMock: ReturnType<typeof vi.fn>, deviceId = "dev_1") {
  vi.stubGlobal("RTCPeerConnection", vi.fn(function () { return peer; }));
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockImplementation(async (url: string) => url.endsWith("/config")
    ? new Response(JSON.stringify({ enabled: true, stunUrls: [], readOnly: false }))
    : url.endsWith("/offer")
      ? new Response(JSON.stringify({ leaseId: "lease_1", answerSdp: "answer", expiresAt: new Date(Date.now() + 60_000).toISOString() }))
      : new Response(JSON.stringify({ ok: true })));
  warmDirectTransport(deviceId);
  await vi.waitFor(() => expect(peer.setRemoteDescription).toHaveBeenCalled());
  peer.channel.onmessage?.({ data: JSON.stringify({ type: "ready" }) } as MessageEvent);
  await vi.waitFor(() => expect(directTransportState(deviceId)).toBe("ready"));
}

afterEach(() => {
  closeAllDirectTransports();
  useWebStore.setState({ piRoutingBySessionKey: {} });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("pi coding-agent over the direct data plane", () => {
  it("routes a session-scoped operation over the channel with the native command", async () => {
    const fetchMock = vi.fn();
    useWebStore.getState().rememberPiRouting("dev_1", [{ id: "pis_1", nativeId: "native_1", directory: "/work/app", projectId: "proj_1" }]);
    const peer = new DirectTestPeer();
    await warmDirectPeer(peer, fetchMock);

    const request = listPiChatHistory("dev_1", "pis_1");
    await vi.waitFor(() => expect(peer.channel.sent).toHaveLength(1));
    const sent = JSON.parse(peer.channel.sent[0]);
    expect(sent).toMatchObject({
      type: "request",
      target: "pi",
      method: "POST",
      path: "/cm/coding-agent",
      projectPath: "/work/app",
      projectID: "proj_1",
      body: { operation: "chat.history", cwd: "/work/app", nativeId: "native_1" },
    });
    const response = await gzipEnvelope({ id: String(sent.id), ok: true, status: 200, body: { messages: [], status: "idle", cursor: { epoch: "abcdefghijklmnop", sequence: 0 } } });
    peer.channel.onmessage?.({ data: response } as MessageEvent);
    await expect(request).resolves.toEqual({ messages: [], status: "idle", cursor: { epoch: "abcdefghijklmnop", sequence: 0 } });
    expect(fetchMock.mock.calls.map(([url]) => String(url))).not.toContain("/api/devices/dev_1/coding-agent");
  });

  it("translates native session ids in direct approval responses", async () => {
    const fetchMock = vi.fn();
    useWebStore.getState().rememberPiRouting("dev_1", [{ id: "pis_1", nativeId: "native_1", directory: "/work/app", projectId: "proj_1" }]);
    const peer = new DirectTestPeer();
    await warmDirectPeer(peer, fetchMock);

    const request = listPiApprovals("dev_1", "pis_1");
    await vi.waitFor(() => expect(peer.channel.sent).toHaveLength(1));
    const sent = JSON.parse(peer.channel.sent[0]);
    // 侧车响应里的 sessionId 是原生 id，中继上由 Cloud 改写，这里由浏览器翻译。
    const response = await gzipEnvelope({
      id: String(sent.id),
      ok: true,
      status: 200,
      body: { approvals: [{ id: "pia_read_1", sessionId: "native_1", tool: "read", path: "/work/app/a.txt", createdAt: "2026-10-16T01:00:00Z" }], cursor: { epoch: "abcdefghijklmnop", sequence: 0 } },
    });
    peer.channel.onmessage?.({ data: response } as MessageEvent);
    await expect(request).resolves.toEqual({ approvals: [expect.objectContaining({ id: "pia_read_1", sessionId: "pis_1" })], cursor: { epoch: "abcdefghijklmnop", sequence: 0 } });
  });

  it("keeps catalog operations and unrouted sessions on the relay", async () => {
    const fetchMock = vi.fn(async (url: string) => url.endsWith("/coding-agent")
      ? new Response(JSON.stringify({ sessions: [] }))
      : new Response(JSON.stringify({ enabled: true, stunUrls: [], readOnly: false })));
    const peer = new DirectTestPeer();
    await warmDirectPeer(peer, fetchMock);

    // session.list 没有 sessionId，永远走中继。
    await expect(listPiSessions("dev_1", "proj_1")).resolves.toEqual([]);
    // 路由表里没有的会话也走中继。
    await expect(listPiChatHistory("dev_1", "pis_unknown")).resolves.toEqual({ ok: true });
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/coding-agent"))).toHaveLength(2);
    expect(peer.channel.sent).toHaveLength(0);
  });

  it("does not replay a pi write after an ambiguous direct failure", async () => {
    const fetchMock = vi.fn();
    useWebStore.getState().rememberPiRouting("dev_1", [{ id: "pis_1", nativeId: "native_1", directory: "/work/app", projectId: "proj_1" }]);
    const peer = new DirectTestPeer();
    await warmDirectPeer(peer, fetchMock);

    vi.useFakeTimers();
    const request = respondPiApproval("dev_1", "pis_1", "pitr_1", "once");
    const failed = expect(request).rejects.toMatchObject({ name: "DirectTransportUnavailableError", attempted: true });
    await vi.advanceTimersByTimeAsync(240_000);
    await failed;
    vi.useRealTimers();
    expect(fetchMock.mock.calls.map(([url]) => String(url))).not.toContain("/api/devices/dev_1/coding-agent");
  });

  it("populates the routing table from catalog responses", async () => {
    const session = { id: "pis_1", deviceId: "dev_1", projectId: "proj_1", accessRole: "operator", messageCount: 0, persisted: true, active: true, nativeId: "native_1", directory: "/work/app" };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/coding-agent")
      ? new Response(JSON.stringify({ sessions: [session] }))
      : new Response(JSON.stringify({ ok: true }))));
    await expect(listPiSessions("dev_1", "proj_1")).resolves.toEqual([session]);
    expect(useWebStore.getState().piRoutingBySessionKey["dev_1:pis_1"]).toEqual({ nativeId: "native_1", directory: "/work/app", projectId: "proj_1" });
  });
});

async function gzipEnvelope(value: unknown) {
  const stream = new ReadableStream<BufferSource>({ start(controller) { controller.enqueue(new TextEncoder().encode(JSON.stringify(value))); controller.close(); } }).pipeThrough(new CompressionStream("gzip"));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  const frame = new Uint8Array(20 + bytes.length);
  const view = new DataView(frame.buffer);
  frame[0] = 1; frame[1] = 1; frame[2] = 1;
  view.setBigUint64(4, BigInt((value as { id: string }).id ? Number((value as { id: string }).id) : 0), false);
  view.setUint32(12, 0, false); view.setUint32(16, bytes.length, false);
  frame.set(bytes, 20);
  return frame.buffer;
}

describe("opencode api", () => {
  const descriptor = {
    type: "code-mirror-message-blob-v1" as const,
    blobID: "a".repeat(64),
    size: 3,
    field: "diff" as const,
  };

  it("strictly validates message blob descriptors", () => {
    expect(isMessageBlobDescriptor(descriptor)).toBe(true);
    for (const value of [
      { ...descriptor, blobID: "A".repeat(64) },
      { ...descriptor, blobID: "a" },
      { ...descriptor, size: -1 },
      { ...descriptor, size: Infinity },
      { ...descriptor, field: "other" },
      { ...descriptor, preview: 1 },
    ])
      expect(isMessageBlobDescriptor(value)).toBe(false);
  });

  it("fetches and validates a message blob chunk", async () => {
    const signal = new AbortController().signal;
    const fetchMock = vi.fn(async () =>
      gzipJSONResponse({
        ok: true,
        status: 200,
        body: {
          ...descriptor,
          field: "patch",
          offset: 0,
          nextOffset: 3,
          totalBytes: 3,
          eof: true,
          encoding: "base64",
          dataBase64: btoa("abc"),
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      fetchMessageBlobChunk(
        "dev_1",
        {
          projectPath: "/work",
          sessionId: "ses_a",
          messageId: "msg_b",
          partId: "part_1",
          descriptor,
          offset: 0,
        },
        { signal },
      ),
    ).resolves.toMatchObject({
      blobID: descriptor.blobID,
      bytes: new Uint8Array([97, 98, 99]),
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/devices/dev_1/opencode",
      expect.objectContaining({ signal }),
    );
    const call = fetchMock.mock.calls[0] as unknown as [
      RequestInfo,
      RequestInit,
    ];
    const body = JSON.parse(String(call[1].body));
    expect(body).toMatchObject({
      method: "GET",
      projectPath: "/work",
      path: "/session/ses_a/message/msg_b/part/part_1/blob/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      query: `offset=0&limit=${MESSAGE_BLOB_CHUNK_BYTES}`,
    });
  });

  it("rejects malformed blob ranges, identity, base64, and byte lengths", async () => {
    for (const body of [
      { blobID: "b".repeat(64) },
      { blobID: descriptor.blobID, totalBytes: 2 },
      { blobID: descriptor.blobID, totalBytes: 3, offset: 1 },
      {
        blobID: descriptor.blobID,
        totalBytes: 3,
        offset: 0,
        nextOffset: 0,
        eof: false,
      },
      {
        blobID: descriptor.blobID,
        totalBytes: 3,
        offset: 0,
        nextOffset: 3,
        eof: true,
        dataBase64: "%%%",
      },
      {
        blobID: descriptor.blobID,
        totalBytes: 3,
        offset: 0,
        nextOffset: 2,
        eof: false,
        dataBase64: btoa("a"),
      },
    ]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          gzipJSONResponse({
            ok: true,
            status: 200,
            body: {
              ...descriptor,
              field: "patch",
              encoding: "base64",
              ...body,
            },
          }),
        ),
      );
      await expect(
        fetchMessageBlobChunk("dev", {
          projectPath: "/w",
          sessionId: "s",
          messageId: "m",
          partId: "p",
          descriptor,
          offset: 0,
        }),
      ).rejects.toThrow();
    }
  });

  it("decodes split UTF-8 at a safe boundary", () => {
    const emoji = new TextEncoder().encode("😀");
    expect(
      decodeMessageBlobUtf8(new Uint8Array([97, ...emoji.slice(0, 2)]), false),
    ).toEqual({ text: "a", nextOffset: 1 });
    expect(decodeMessageBlobUtf8(emoji, true).text).toBe("😀");
    expect(() => decodeMessageBlobUtf8(emoji.slice(0, 2), true)).toThrow();
  });

  it("parses gzip binary envelopes", async () => {
    const fetchMock = vi.fn(
      async (
        _input: RequestInfo | URL,
        _init?: RequestInit,
      ): Promise<Response> =>
        gzipJSONResponse({ ok: true, status: 200, body: { ready: true } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await opencode<{ ready: boolean }>("dev_1", {
      method: "GET",
      path: "/global/health",
    });

    expect(result).toEqual({ ready: true });
    expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({
      Accept: gzipJSONContentType,
    });
  });

  it("returns envelope headers from gzip binary envelopes", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        gzipJSONResponse({
          ok: true,
          status: 200,
          body: ["message"],
          headers: { "X-Next-Cursor": "cur_next" },
        }),
      ),
    );

    await expect(
      opencodeWithMeta<string[]>("dev_1", {
        method: "GET",
        path: "/session/ses_1/message",
      }),
    ).resolves.toEqual({
      body: ["message"],
      headers: { "X-Next-Cursor": "cur_next" },
      status: 200,
    });
  });

  it("falls back to JSON envelopes", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ ok: true, status: 200, body: ["model"] }),
            {
              status: 200,
              headers: { "Content-Type": "application/json" },
            },
          ),
      ),
    );

    await expect(
      opencode<string[]>("dev_1", { method: "GET", path: "/cm/models" }),
    ).resolves.toEqual(["model"]);
  });

  it("throws opencode errors from gzip binary envelopes", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        gzipJSONResponse({
          ok: false,
          status: 502,
          error: "bad upstream",
          body: null,
        }),
      ),
    );

    await expect(
      opencode("dev_1", { method: "GET", path: "/session/ses_1/message" }),
    ).rejects.toMatchObject({
      name: "OpencodeError",
      message: "bad upstream",
      status: 502,
    } satisfies Partial<OpencodeError>);
  });
});

describe("fetchCurrentProject", () => {
  const fetchMock = (...responses: unknown[]) => {
    const queue = [...responses];
    const fn = vi.fn(
      async (
        _input: RequestInfo | URL,
        _init?: RequestInit,
      ): Promise<Response> => {
        const next = queue.shift();
        return new Response(JSON.stringify(next ?? {}), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    );
    vi.stubGlobal("fetch", fn);
    return fn;
  };

  it("calls /project/current with projectPath and returns the canonical worktree", async () => {
    const fetchFn = fetchMock({
      ok: true,
      status: 200,
      body: { id: "proj_x", worktree: "/canonical", vcs: "git" },
    });

    const project = await fetchCurrentProject("dev_1", "/entered");

    expect(project).toEqual({ id: "proj_x", worktree: "/canonical", vcs: "git" });
    const [, init] = fetchFn.mock.calls[0];
    expect(JSON.parse(String(init?.body))).toMatchObject({
      method: "GET",
      path: "/project/current",
      projectPath: "/entered",
    });
  });

  it("trims whitespace from id and worktree", async () => {
    fetchMock({
      ok: true,
      status: 200,
      body: { id: "  proj_x  ", worktree: "  /canonical  ", vcs: "git" },
    });

    await expect(fetchCurrentProject("dev_1", "/entered")).resolves.toEqual({
      id: "proj_x",
      worktree: "/canonical",
      vcs: "git",
    });
  });

  it("rejects when the response body is missing a non-empty id", async () => {
    fetchMock({
      ok: true,
      status: 200,
      body: { id: "  ", worktree: "/canonical", vcs: "git" },
    });

    await expect(fetchCurrentProject("dev_1", "/entered")).rejects.toThrow(
      /missing a required id or canonical worktree/,
    );
  });

  it("rejects when the response body is missing a non-empty worktree", async () => {
    fetchMock({
      ok: true,
      status: 200,
      body: { id: "proj_x", vcs: "git" },
    });

    await expect(fetchCurrentProject("dev_1", "/entered")).rejects.toThrow(
      /missing a required id or canonical worktree/,
    );
  });

  it("does not fall back to a directory field for worktree", async () => {
    fetchMock({
      ok: true,
      status: 200,
      body: { id: "proj_x", directory: "/canonical", vcs: "git" },
    });

    await expect(fetchCurrentProject("dev_1", "/entered")).rejects.toThrow(
      /missing a required id or canonical worktree/,
    );
  });

  it("rejects when the response body is not an object", async () => {
    fetchMock({ ok: true, status: 200, body: [{ id: "x", worktree: "/x" }] });

    await expect(fetchCurrentProject("dev_1", "/entered")).rejects.toThrow(
      /missing a required id or canonical worktree/,
    );
  });

  it("rejects when the response body is null", async () => {
    fetchMock({ ok: true, status: 200, body: null });

    await expect(fetchCurrentProject("dev_1", "/entered")).rejects.toThrow(
      /missing a required id or canonical worktree/,
    );
  });

  it("preserves optional OpencodeProject fields and unknown extra fields", async () => {
    fetchMock({
      ok: true,
      status: 200,
      body: {
        id: "proj_x",
        worktree: "/canonical",
        vcs: "git",
        vcsDir: "/canonical/.git",
        lastActivityAt: "2026-08-08T00:00:00Z",
        lastActivityTime: 1700000000,
        time: { created: 100, initialized: 200 },
        sessionStatuses: { ses_1: "busy", ses_2: "ignored" },
        mainSessionIDs: ["ses_main", "", null, "ses_other"],
        unknownExtraField: "survives",
      },
    });

    const project = await fetchCurrentProject("dev_1", "/entered");
    expect(project.id).toBe("proj_x");
    expect(project.worktree).toBe("/canonical");
    expect(project.vcs).toBe("git");
    expect(project.vcsDir).toBe("/canonical/.git");
    expect(project.lastActivityAt).toBe("2026-08-08T00:00:00Z");
    expect(project.lastActivityTime).toBe(1700000000);
    expect(project.time).toEqual({ created: 100, initialized: 200 });
    expect(project.sessionStatuses).toEqual({ ses_1: "busy", ses_2: "ignored" });
    expect(project.mainSessionIDs).toEqual(["ses_main", "", null, "ses_other"]);
    expect((project as Record<string, unknown>).unknownExtraField).toBe("survives");
  });
});

describe("session preferences api", () => {
  it("requests a composed project catalog with the cursor contract", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(
          JSON.stringify({
            items: [],
            catalogRevision: "c1",
            preferenceRevision: 1,
            archivedCount: 2,
            truncated: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      listProjectSessionCatalog("proj 1", "dev_1", "archived", "cursor 1"),
    ).resolves.toMatchObject({ archivedCount: 2 });
    expect(fetchMock.mock.calls[0][0]).toBe(
      "/api/resources/projects/proj%201/sessions?deviceId=dev_1&section=archived&limit=30&cursor=cursor+1",
    );
  });

  it("sends preference mutations and retains HTTP error status", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ error: { message: "stale" } }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      updateSessionPreference("ses_1", "dev_1", "archived"),
    ).rejects.toEqual(
      expect.objectContaining({
        name: "RequestError",
        status: 409,
      } satisfies Partial<RequestError>),
    );
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: "PUT",
      body: JSON.stringify({ deviceId: "dev_1", state: "archived" }),
    });
  });

  it("decodes preference mutation revisions as numbers", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      JSON.stringify({ preference: { state: "archived" }, revision: 7 }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )));
    await expect(updateSessionPreference("ses_1", "dev_1", "archived")).resolves.toMatchObject({ revision: 7 });
  });

  it("accepts a wire string preference revision and a legacy number revision", async () => {
    for (const revision of ["17", 17]) {
      const fetchMock = vi.fn(
        async (_input: RequestInfo | URL, _init?: RequestInit) =>
          new Response(
            JSON.stringify({
              preference: { state: "starred" },
              revision,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      );
      vi.stubGlobal("fetch", fetchMock);
      const result = await updateSessionPreference("ses_1", "dev_1", "starred");
      expect(result.revision).toBe(revision);
      expect(typeof result.revision === "string" || typeof result.revision === "number").toBe(true);
    }
  });

  it("rejects a truncated catalog without a cursor as incomplete", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(
          JSON.stringify({
            items: [{ id: "ses_1" }],
            catalogRevision: "c1",
            preferenceRevision: 1,
            archivedCount: 0,
            truncated: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      listProjectSessionCatalog("proj 1", "dev_1", "active", undefined),
    ).rejects.toBeInstanceOf(IncompleteCatalogError);
    expect(fetchMock.mock.calls[0][0]).toBe(
      "/api/resources/projects/proj%201/sessions?deviceId=dev_1&section=active&limit=30",
    );
  });

  it("allows a truncated catalog that still carries a cursor", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            items: [{ id: "ses_1" }],
            nextCursor: "cursor-2",
            catalogRevision: "c1",
            preferenceRevision: 1,
            archivedCount: 0,
            truncated: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );
    await expect(
      listProjectSessionCatalog("proj 1", "dev_1", "active", "cursor-1"),
    ).resolves.toMatchObject({ nextCursor: "cursor-2", truncated: true });
  });

  it("recognizes only a truncated catalog without a cursor as incomplete", () => {
    expect(
      isIncompleteCatalog({ truncated: true, nextCursor: "cursor-2" }),
    ).toBe(false);
    expect(isIncompleteCatalog({ truncated: false })).toBe(false);
    expect(isIncompleteCatalog({ truncated: true })).toBe(true);
    expect(isIncompleteCatalog({ truncated: true, nextCursor: "" })).toBe(true);
  });
});

describe("device lifecycle api", () => {
  it("uses encoded device IDs and exact lifecycle methods", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await rotateDeviceCredentials("dev/a b");
    await deleteDevice("dev/a b");

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "/api/devices/dev%2Fa%20b/credentials/rotate",
      expect.objectContaining({ method: "POST" }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "/api/devices/dev%2Fa%20b",
      expect.objectContaining({ method: "DELETE" }),
    );
    const rotateCall = fetchMock.mock.calls[0] as unknown as [
      RequestInfo,
      RequestInit,
    ];
    expect(rotateCall[1]).toMatchObject({ cache: "no-store" });
  });

  it("does not cache registration tokens", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await registerDevice("Mac");

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/devices",
      expect.objectContaining({ method: "POST", cache: "no-store" }),
    );
  });

  it("sends backendKind on the register request", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await registerDevice("Pi box", "pi");

    const call = fetchMock.mock.calls[0] as unknown as [RequestInfo, RequestInit];
    const body = JSON.parse(call[1].body as string);
    expect(body).toMatchObject({ name: "Pi box", backendKind: "pi" });
  });

  it("sends hybrid backendKind on the register request", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await registerDevice("Hybrid box", "hybrid");

    const call = fetchMock.mock.calls[0] as unknown as [RequestInfo, RequestInit];
    const body = JSON.parse(call[1].body as string);
    expect(body).toMatchObject({ name: "Hybrid box", backendKind: "hybrid" });
  });

  it("defaults backendKind to opencode when omitted", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await registerDevice("Mac");

    const call = fetchMock.mock.calls[0] as unknown as [RequestInfo, RequestInit];
    const body = JSON.parse(call[1].body as string);
    expect(body.backendKind).toBe("opencode");
  });
});

describe("notification api", () => {
  it("uses authenticated notification endpoints and revision payloads", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ notifications: [], unreadCount: 0, revision: 4 }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    await listNotifications();
    await createNotification({ sourceKey: "permission:dev_1:perm_1", kind: "warning", title: "Approval", message: "Needed" });
    await markNotificationsRead(4);
    await deleteNotification("notification_1");
    await clearNotifications(4);
    const calls = fetchMock.mock.calls as unknown as Array<[RequestInfo, RequestInit]>;
    expect(calls.map((call) => call[0])).toEqual([
      "/api/notifications", "/api/notifications", "/api/notifications/read", "/api/notifications/notification_1", "/api/notifications?throughRevision=4",
    ]);
    expect(JSON.parse(String(calls[1]?.[1]?.body))).toMatchObject({ sourceKey: "permission:dev_1:perm_1" });
    expect(JSON.parse(String(calls[2]?.[1]?.body))).toEqual({ throughRevision: 4 });
    expect(notificationEventsURL()).toBe("/api/notifications/events");
  });
});

describe("opencode event urls", () => {
  it("builds the control event websocket URL", () => {
    expect(opencodeControlEventsWSURL("dev/a")).toBe(`ws://${window.location.host}/api/devices/dev/a/control/events/ws`);
  });
});

describe("push subscription api", () => {
  it("fetches push config, upserts, and deletes push subscriptions", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/push/config") {
        return new Response(JSON.stringify({ enabled: true, applicationServerKey: "BPsK0SuaPQ" }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (path === "/api/push/subscriptions" && init?.method === "PUT") {
        const body = JSON.parse(String(init.body));
        expect(body).toMatchObject({
          endpoint: "https://push.example.test/sub/1",
          expirationTime: null,
          keys: { p256dh: "p", auth: "a" },
        });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (path === "/api/push/subscriptions" && init?.method === "DELETE") {
        const body = JSON.parse(String(init.body));
        expect(body).toEqual({ endpoint: "https://push.example.test/sub/1" });
        return new Response(JSON.stringify({ deleted: true }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } });
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(getPushConfig()).resolves.toEqual({ enabled: true, applicationServerKey: "BPsK0SuaPQ" });
    await expect(upsertPushSubscription({
      endpoint: "https://push.example.test/sub/1",
      expirationTime: null,
      keys: { p256dh: "p", auth: "a" },
    })).resolves.toEqual({ ok: true });
    await expect(deletePushSubscription("https://push.example.test/sub/1")).resolves.toEqual({ deleted: true });

    const paths = (fetchMock.mock.calls as Array<[RequestInfo, RequestInit]>).map(([path, init]) => `${String(path)} ${init?.method || "GET"}`);
    expect(paths).toEqual([
      "/api/push/config GET",
      "/api/push/subscriptions PUT",
      "/api/push/subscriptions DELETE",
    ]);
  });

  it("posts foreground activity for an endpoint and resolves a 204", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("/api/push/subscriptions/activity");
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual({ endpoint: "https://push.example.test/sub/1" });
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(reportPushActivity("https://push.example.test/sub/1")).resolves.toEqual({});
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("opencode api abort handling", () => {
  it("forwards AbortSignal to fetch for opencode", async () => {
    const fetchMock = vi.fn(
      async (
        _input: RequestInfo | URL,
        _init?: RequestInit,
      ): Promise<Response> =>
        gzipJSONResponse({ ok: true, status: 200, body: ["message"] }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const controller = new AbortController();
    await opencode<string[]>(
      "dev_1",
      { method: "GET", path: "/session/ses_1/message" },
      { signal: controller.signal },
    );

    expect(fetchMock.mock.calls[0][1]?.signal).toBe(controller.signal);
  });

  it("forwards AbortSignal to fetch for opencodeWithMeta", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        gzipJSONResponse({ ok: true, status: 200, body: [] }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const controller = new AbortController();
    await opencodeWithMeta<Message[]>(
      "dev_1",
      { method: "GET", path: "/session/ses_1/message" },
      { signal: controller.signal },
    );

    expect(fetchMock.mock.calls[0][1]?.signal).toBe(controller.signal);
  });

  it("never serializes signal into the RPC payload", async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        gzipJSONResponse({ ok: true, status: 200, body: [] }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const controller = new AbortController();
    await opencode(
      "dev_1",
      { method: "GET", path: "/session/ses_1/message" },
      { signal: controller.signal },
    );

    const body = String(fetchMock.mock.calls[0][1]?.body ?? "");
    expect(body).not.toContain("AbortSignal");
    expect(body).not.toContain("signal");
    expect(body).not.toContain("aborted");
  });

  it("throws AbortError when the signal aborts before fetch resolves", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const signal = init?.signal as AbortSignal | undefined;
        if (!signal) throw new Error("missing signal");
        await new Promise<void>((_, reject) => {
          signal.addEventListener(
            "abort",
            () => reject(new DOMException("aborted", "AbortError")),
            { once: true },
          );
        });
        return gzipJSONResponse({ ok: true, status: 200, body: [] });
      }),
    );

    const controller = new AbortController();
    const pending = opencode(
      "dev_1",
      { method: "GET", path: "/session/ses_1/message" },
      { signal: controller.signal },
    );
    queueMicrotask(() => controller.abort());

    await expect(pending).rejects.toBeInstanceOf(AbortError);
    expect(isAbortError(new AbortError())).toBe(true);
  });

  it("rejects resolveProject and resolveSession with AbortError when aborted", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const signal = init?.signal as AbortSignal | undefined;
        if (!signal) throw new Error("missing signal");
        await new Promise<void>((_, reject) => {
          signal.addEventListener(
            "abort",
            () => reject(new DOMException("aborted", "AbortError")),
            { once: true },
          );
        });
        return new Response("{}", {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );

    const controller = new AbortController();
    const projectPending = resolveProject("proj_1", {
      signal: controller.signal,
    });
    const sessionPending = resolveSession("ses_1", {
      signal: controller.signal,
    });
    queueMicrotask(() => controller.abort());

    await expect(projectPending).rejects.toBeInstanceOf(AbortError);
    await expect(sessionPending).rejects.toBeInstanceOf(AbortError);
  });

  it("rejects listResourceProjects when response JSON decoding is aborted", async () => {
    const abortError = new AbortError();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw abortError;
        },
      })),
    );

    await expect(listResourceProjects()).rejects.toBe(abortError);
  });

  it("issues DELETE for deleteSessionResource and returns the deletedSessionIds list", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: true,
          deletedSessionIds: ["ses_1", "ses_child"],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await deleteSessionResource("ses_1");
    expect(result).toEqual({ ok: true, deletedSessionIds: ["ses_1", "ses_child"] });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const call = fetchMock.mock.calls[0] as unknown as [RequestInfo | URL, RequestInit?];
    expect(String(call[0])).toBe("/api/resources/sessions/ses_1");
    expect(call[1]?.method).toBe("DELETE");
    expect(call[1]?.credentials).toBe("include");
  });

  it("issues DELETE for deleteProjectResource and returns the deleted session IDs", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          ok: true,
          projectId: "proj 1",
          deletedSessionIds: ["ses_1", "ses_child"],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await deleteProjectResource("proj 1");
    expect(result).toEqual({
      ok: true,
      projectId: "proj 1",
      deletedSessionIds: ["ses_1", "ses_child"],
    });
    const call = fetchMock.mock.calls[0] as unknown as [RequestInfo | URL, RequestInit?];
    expect(String(call[0])).toBe("/api/resources/projects/proj%201");
    expect(call[1]?.method).toBe("DELETE");
    expect(call[1]?.credentials).toBe("include");
  });

  it("propagates RequestError on a non-2xx deleteSessionResource response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({ error: { message: "viewer role cannot delete" } }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );

    await expect(deleteSessionResource("ses_1")).rejects.toMatchObject({
      name: "RequestError",
      status: 403,
    });
  });
});

async function gzipJSONResponse(value: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const buffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  const stream = new ReadableStream<BufferSource>({
    start(controller) {
      controller.enqueue(buffer);
      controller.close();
    },
  }).pipeThrough(new CompressionStream("gzip"));
  const compressed = await new Response(stream).arrayBuffer();
  return new Response(compressed, {
    status: 200,
    headers: { "Content-Type": gzipJSONContentType },
  });
}

type Message = { id: string };

describe("backend capability helpers", () => {
  it("treats opencode and hybrid as supporting OpenCode, pi and undefined as not (except legacy undefined)", () => {
    expect(supportsOpenCode("opencode")).toBe(true);
    expect(supportsOpenCode("hybrid")).toBe(true);
    expect(supportsOpenCode("pi")).toBe(false);
    // Legacy/missing backendKind defaults to opencode.
    expect(supportsOpenCode(undefined)).toBe(true);
  });

  it("treats pi and hybrid as supporting Pi, opencode and undefined as not", () => {
    expect(supportsPi("pi")).toBe(true);
    expect(supportsPi("hybrid")).toBe(true);
    expect(supportsPi("opencode")).toBe(false);
    expect(supportsPi(undefined)).toBe(false);
  });
});
