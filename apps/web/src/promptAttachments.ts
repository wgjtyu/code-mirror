import type { PiPromptAttachment } from "./api";

// 附件在浏览器端先压缩再上传。Cloud、Agent 和 sidecar 都按这些上限重复校验。
export const MAX_PROMPT_ATTACHMENTS = 4;
export const MAX_PROMPT_ATTACHMENT_BYTES = 4 << 20;
export const MAX_PROMPT_ATTACHMENT_FILE_BYTES = 2 << 20;
export const MAX_PROMPT_ATTACHMENT_TEXT_BYTES = 128 << 10;
export const MAX_PROMPT_ATTACHMENT_NAME_BYTES = 255;

// 单张图片压缩目标。低于服务端 2 MiB 单文件上限，为 base64 之外的开销留出余量。
const TARGET_IMAGE_BYTES = 1.5 << 20;
const MAX_IMAGE_DIMENSION = 2000;

const SUPPORTED_IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const JPEG_QUALITIES = [0.86, 0.7, 0.55];

export type PromptAttachment = PiPromptAttachment & {
  id: string;
  kind: "image" | "text";
  size: number;
  previewURL?: string;
  sourceKey: string;
};

export function promptAttachmentSourceKey(file: File): string {
  return `${file.name}:${file.size}:${file.lastModified}`;
}

export async function preparePromptAttachmentFiles(
  files: File[],
  current: PromptAttachment[],
): Promise<PromptAttachment[]> {
  const next = [...current];
  const known = new Set(current.map((item) => item.sourceKey));
  for (const file of files) {
    if (next.length >= MAX_PROMPT_ATTACHMENTS) throw new Error(`You can attach up to ${MAX_PROMPT_ATTACHMENTS} files.`);
    const key = promptAttachmentSourceKey(file);
    if (known.has(key)) continue;
    const attachment = await preparePromptAttachmentFile(file);
    next.push(attachment);
    known.add(key);
  }
  const total = next.reduce((sum, item) => sum + item.size, 0);
  if (total > MAX_PROMPT_ATTACHMENT_BYTES) throw new Error("Attachments are too large. Keep the total under 4 MB.");
  return next;
}

async function preparePromptAttachmentFile(file: File): Promise<PromptAttachment> {
  const name = safeAttachmentName(file.name || "attachment");
  const imageMime = imageMimeOf(file);
  if (imageMime) return await prepareImageAttachment(file, name, imageMime);
  return await prepareTextAttachment(file, name);
}

async function prepareImageAttachment(file: File, name: string, mime: string): Promise<PromptAttachment> {
  // GIF 不重编码，否则会丢失动画。超过单文件上限时直接拒绝。
  if (mime === "image/gif") {
    if (file.size > TARGET_IMAGE_BYTES) throw new Error(`${name} is too large. GIF images must be under 1.5 MB.`);
    const dataBase64 = bytesToBase64(new Uint8Array(await file.arrayBuffer()));
    return imageAttachment(name, mime, dataBase64, file.size, promptAttachmentSourceKey(file));
  }
  // 已经是 Pi 支持的图片格式、尺寸和大小都合适时保留原文件，避免重编码损失。
  if (SUPPORTED_IMAGE_MIME.has(mime) && file.size <= TARGET_IMAGE_BYTES) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const size = imageDimensions(bytes);
    if (size && size.width <= MAX_IMAGE_DIMENSION && size.height <= MAX_IMAGE_DIMENSION) {
      return imageAttachment(name, mime, bytesToBase64(bytes), file.size, promptAttachmentSourceKey(file));
    }
  }
  const dataURL = await compressImage(file);
  const parsed = parseImageDataURL(dataURL);
  if (!parsed) throw new Error(`${name} could not be converted to a supported image.`);
  if (base64ByteLength(parsed.dataBase64) > MAX_PROMPT_ATTACHMENT_FILE_BYTES) {
    throw new Error(`${name} is too large after compression.`);
  }
  return imageAttachment(name, parsed.mime, parsed.dataBase64, base64ByteLength(parsed.dataBase64), promptAttachmentSourceKey(file));
}

function imageAttachment(name: string, mime: string, dataBase64: string, size: number, sourceKey: string): PromptAttachment {
  return {
    id: `${sourceKey}:${dataBase64.length}`,
    sourceKey,
    name,
    mime,
    dataBase64,
    kind: "image",
    size,
    previewURL: `data:${mime};base64,${dataBase64}`,
  };
}

async function prepareTextAttachment(file: File, name: string): Promise<PromptAttachment> {
  if (file.size > MAX_PROMPT_ATTACHMENT_TEXT_BYTES) {
    throw new Error(`${name} is too large. Text files must be under 128 KB.`);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.byteLength === 0) throw new Error(`${name} is empty.`);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${name} is not a supported image or text file.`);
  }
  if (text.includes("\u0000")) throw new Error(`${name} is not a supported image or text file.`);
  return {
    id: `${name}:${file.size}:${file.lastModified}:text`,
    sourceKey: promptAttachmentSourceKey(file),
    name,
    mime: "text/plain",
    dataBase64: bytesToBase64(bytes),
    kind: "text",
    size: bytes.byteLength,
  };
}

function imageMimeOf(file: File): string | null {
  const type = file.type.toLowerCase();
  if (type === "image/jpg") return "image/jpeg";
  if (type.startsWith("image/")) return type;
  const extension = file.name.toLowerCase().split(".").pop() || "";
  switch (extension) {
    case "png": return "image/png";
    case "jpg":
    case "jpeg": return "image/jpeg";
    case "webp": return "image/webp";
    case "gif": return "image/gif";
    default: return null;
  }
}

async function compressImage(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const image = await loadImageElement(url);
    for (const maxDimension of [MAX_IMAGE_DIMENSION, 1600, 1280, 1024]) {
      const scale = Math.min(1, maxDimension / Math.max(image.naturalWidth, image.naturalHeight));
      const width = Math.max(1, Math.round(image.naturalWidth * scale));
      const height = Math.max(1, Math.round(image.naturalHeight * scale));
      for (const quality of JPEG_QUALITIES) {
        const webp = renderImage(image, width, height, "image/webp", quality, false);
        if (webp) {
          const size = base64ByteLength(parseImageDataURL(webp)?.dataBase64 || "");
          if (size > 0 && size <= TARGET_IMAGE_BYTES) return webp;
        }
        const jpeg = renderImage(image, width, height, "image/jpeg", quality, true);
        if (jpeg) {
          const size = base64ByteLength(parseImageDataURL(jpeg)?.dataBase64 || "");
          if (size > 0 && size <= TARGET_IMAGE_BYTES) return jpeg;
        }
      }
    }
    throw new Error(`${file.name} is too large after compression.`);
  } finally {
    URL.revokeObjectURL(url);
  }
}

function renderImage(image: HTMLImageElement, width: number, height: number, mime: string, quality: number, fillBackground: boolean): string | null {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) return null;
  if (fillBackground) {
    // JPEG 没有透明通道；填充白色，避免截图透明区域变黑。
    context.fillStyle = "#fff";
    context.fillRect(0, 0, width, height);
  }
  context.drawImage(image, 0, 0, width, height);
  const dataURL = canvas.toDataURL(mime, quality);
  return dataURL.startsWith(`data:${mime}`) ? dataURL : null;
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("This image could not be read."));
    image.src = src;
  });
}

function parseImageDataURL(value: string): { mime: string; dataBase64: string } | null {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(value);
  return match ? { mime: match[1].toLowerCase(), dataBase64: match[2] } : null;
}

// imageDimensions 只读取 PNG/JPEG/GIF/WebP 头部。无法识别时返回 null，让调用方重新编码。
function imageDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length >= 24 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { width: readUint32BE(bytes, 16), height: readUint32BE(bytes, 20) };
  }
  if (bytes.length >= 10 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return { width: bytes[6] | (bytes[7] << 8), height: bytes[8] | (bytes[9] << 8) };
  }
  if (bytes.length >= 30 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    if (chunk === "VP8X") return { width: 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)), height: 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)) };
  }
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) return jpegDimensions(bytes);
  return null;
}

function jpegDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1];
    const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
    if (length < 2) return null;
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      return { height: (bytes[offset + 5] << 8) | bytes[offset + 6], width: (bytes[offset + 7] << 8) | bytes[offset + 8] };
    }
    offset += 2 + length;
  }
  return null;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
}

function base64ByteLength(value: string): number {
  if (!value) return 0;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return Math.floor((value.length * 3) / 4) - padding;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x2000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

function safeAttachmentName(name: string): string {
  // 服务端拒绝路径分隔符和控制字符；这里提前清理，保持文件名可显示。
  const cleaned = name.replace(/[\\/\u0000-\u001f\u007f]/g, "_").trim() || "attachment";
  if (new TextEncoder().encode(cleaned).byteLength > MAX_PROMPT_ATTACHMENT_NAME_BYTES) {
    throw new Error("Attachment file name is too long.");
  }
  return cleaned;
}

export function formatPromptAttachmentSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}
