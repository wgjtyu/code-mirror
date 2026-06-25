import { describe, expect, it } from "vitest";
import { decodeCompressedValues } from "./compressedValue";

describe("compressedValue", () => {
  it("decodes gzip base64 wrapped values with DecompressionStream", async () => {
    const text = "Index: app.bin\n".repeat(100);
    const bytes = new TextEncoder().encode(text);
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    const stream = new ReadableStream<BufferSource>({
      start(controller) {
        controller.enqueue(buffer);
        controller.close();
      },
    }).pipeThrough(new CompressionStream("gzip"));
    const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
    const data = btoa(String.fromCharCode(...compressed));

    const decoded = await decodeCompressedValues({
      patch: {
        __cmCompressed: true,
        encoding: "gzip+base64",
        originalBytes: text.length,
        compressedBytes: compressed.byteLength,
        data,
      },
    });

    expect(decoded.patch).toBe(text);
  });
});
