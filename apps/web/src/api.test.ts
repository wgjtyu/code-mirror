import { afterEach, describe, expect, it, vi } from "vitest";
import { OpencodeError, opencode, opencodeWithMeta } from "./api";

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
