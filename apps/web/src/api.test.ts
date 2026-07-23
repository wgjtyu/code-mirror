import { afterEach, describe, expect, it, vi } from "vitest";
import { AbortError, OpencodeError, isAbortError, listResourceProjects, opencode, opencodeWithMeta, resolveProject, resolveSession } from "./api";

const gzipJSONContentType = "application/x-code-mirror-gzip-json";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("opencode api", () => {
  it("parses gzip binary envelopes", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => gzipJSONResponse({ ok: true, status: 200, body: { ready: true } }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await opencode<{ ready: boolean }>("dev_1", { method: "GET", path: "/global/health" });

    expect(result).toEqual({ ready: true });
    expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({ Accept: gzipJSONContentType });
  });

  it("returns envelope headers from gzip binary envelopes", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => gzipJSONResponse({ ok: true, status: 200, body: ["message"], headers: { "X-Next-Cursor": "cur_next" } })));

    await expect(opencodeWithMeta<string[]>("dev_1", { method: "GET", path: "/session/ses_1/message" })).resolves.toEqual({
      body: ["message"],
      headers: { "X-Next-Cursor": "cur_next" },
      status: 200,
    });
  });

  it("falls back to JSON envelopes", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: true, status: 200, body: ["model"] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })));

    await expect(opencode<string[]>("dev_1", { method: "GET", path: "/cm/models" })).resolves.toEqual(["model"]);
  });

  it("throws opencode errors from gzip binary envelopes", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => gzipJSONResponse({ ok: false, status: 502, error: "bad upstream", body: null })));

    await expect(opencode("dev_1", { method: "GET", path: "/session/ses_1/message" })).rejects.toMatchObject({
      name: "OpencodeError",
      message: "bad upstream",
      status: 502,
    } satisfies Partial<OpencodeError>);
  });
});

describe("opencode api abort handling", () => {
  it("forwards AbortSignal to fetch for opencode", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> =>
      gzipJSONResponse({ ok: true, status: 200, body: ["message"] }));
    vi.stubGlobal("fetch", fetchMock);

    const controller = new AbortController();
    await opencode<string[]>("dev_1", { method: "GET", path: "/session/ses_1/message" }, { signal: controller.signal });

    expect(fetchMock.mock.calls[0][1]?.signal).toBe(controller.signal);
  });

  it("forwards AbortSignal to fetch for opencodeWithMeta", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => gzipJSONResponse({ ok: true, status: 200, body: [] }));
    vi.stubGlobal("fetch", fetchMock);

    const controller = new AbortController();
    await opencodeWithMeta<Message[]>("dev_1", { method: "GET", path: "/session/ses_1/message" }, { signal: controller.signal });

    expect(fetchMock.mock.calls[0][1]?.signal).toBe(controller.signal);
  });

  it("never serializes signal into the RPC payload", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => gzipJSONResponse({ ok: true, status: 200, body: [] }));
    vi.stubGlobal("fetch", fetchMock);

    const controller = new AbortController();
    await opencode("dev_1", { method: "GET", path: "/session/ses_1/message" }, { signal: controller.signal });

    const body = String(fetchMock.mock.calls[0][1]?.body ?? "");
    expect(body).not.toContain("AbortSignal");
    expect(body).not.toContain("signal");
    expect(body).not.toContain("aborted");
  });

  it("throws AbortError when the signal aborts before fetch resolves", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal as AbortSignal | undefined;
      if (!signal) throw new Error("missing signal");
      await new Promise<void>((_, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      });
      return gzipJSONResponse({ ok: true, status: 200, body: [] });
    }));

    const controller = new AbortController();
    const pending = opencode("dev_1", { method: "GET", path: "/session/ses_1/message" }, { signal: controller.signal });
    queueMicrotask(() => controller.abort());

    await expect(pending).rejects.toBeInstanceOf(AbortError);
    expect(isAbortError(new AbortError())).toBe(true);
  });

  it("rejects resolveProject and resolveSession with AbortError when aborted", async () => {
    vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal as AbortSignal | undefined;
      if (!signal) throw new Error("missing signal");
      await new Promise<void>((_, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      });
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }));

    const controller = new AbortController();
    const projectPending = resolveProject("proj_1", { signal: controller.signal });
    const sessionPending = resolveSession("ses_1", { signal: controller.signal });
    queueMicrotask(() => controller.abort());

    await expect(projectPending).rejects.toBeInstanceOf(AbortError);
    await expect(sessionPending).rejects.toBeInstanceOf(AbortError);
  });

  it("rejects listResourceProjects when response JSON decoding is aborted", async () => {
    const abortError = new AbortError();
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => { throw abortError; },
    })));

    await expect(listResourceProjects()).rejects.toBe(abortError);
  });
});

async function gzipJSONResponse(value: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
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
