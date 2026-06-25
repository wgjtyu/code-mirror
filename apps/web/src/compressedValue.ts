type CompressedValue = {
  __cmCompressed: true;
  encoding: "gzip+base64";
  data: string;
};

export async function decodeCompressedValues<T>(value: T): Promise<T> {
  return await decodeValue(value) as T;
}

async function decodeValue(value: unknown): Promise<unknown> {
  if (isCompressedValue(value)) return decodeGzipBase64(value.data);
  if (Array.isArray(value)) return Promise.all(value.map(decodeValue));
  if (isObject(value)) {
    const entries = await Promise.all(Object.entries(value).map(async ([key, item]) => [key, await decodeValue(item)] as const));
    return Object.fromEntries(entries);
  }
  return value;
}

function isCompressedValue(value: unknown): value is CompressedValue {
  return isObject(value)
    && value.__cmCompressed === true
    && value.encoding === "gzip+base64"
    && typeof value.data === "string";
}

async function decodeGzipBase64(data: string) {
  if (typeof DecompressionStream === "undefined") throw new Error("gzip decompression is not supported in this browser");
  const bytes = base64ToBytes(data);
  const stream = bytesToStream(bytes).pipeThrough(new DecompressionStream("gzip"));
  const buffer = await new Response(stream).arrayBuffer();
  return new TextDecoder().decode(buffer);
}

function bytesToStream(bytes: Uint8Array) {
  const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  return new ReadableStream<BufferSource>({
    start(controller) {
      controller.enqueue(buffer);
      controller.close();
    },
  });
}

function base64ToBytes(value: string) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
