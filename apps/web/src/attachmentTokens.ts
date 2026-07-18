import { codeMirrorAttachmentType, isCodeMirrorAttachmentEnvelope, type CodeMirrorAttachmentEnvelope } from "./api";

export function extractAttachmentEnvelopes(output: unknown): CodeMirrorAttachmentEnvelope[] {
  const found: CodeMirrorAttachmentEnvelope[] = [];
  walkForAttachments(output, found);
  return found;
}

function walkForAttachments(value: unknown, out: CodeMirrorAttachmentEnvelope[]) {
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      walkForAttachments(parsed, out);
    } catch {}
    return;
  }
  if (Array.isArray(value)) {
    for (const v of value) walkForAttachments(v, out);
    return;
  }
  if (!value || typeof value !== "object") return;
  if (isCodeMirrorAttachmentEnvelope(value)) {
    out.push(value);
    return;
  }
  for (const v of Object.values(value as Record<string, unknown>)) {
    walkForAttachments(v, out);
  }
}

export function formatAttachmentSize(size: number): string {
  if (!size) return "0 B";
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export { codeMirrorAttachmentType };
