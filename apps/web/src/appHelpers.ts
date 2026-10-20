import { Session } from "./api";
import { normalizeSession } from "./sessionNormalization";

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function normalizeCreatedSession(value: unknown, fallbackDirectory: string): Session {
  const rawSession = isObject(value) && isObject(value.session) ? value.session : value;
  const session = normalizeSession(isObject(rawSession) ? rawSession : {});
  return { ...session, directory: session.directory || fallbackDirectory };
}

export function pendingTaskDebugInfo(tasks: Record<string, { title?: string; projectPath?: string; createdAt?: number }>) {
  return Object.entries(tasks).map(([sessionID, task]) => ({
    sessionID,
    title: task.title || "",
    projectPath: task.projectPath || "",
    createdAt: task.createdAt || 0,
  }));
}

export function projectName(path: string) {
  return path.split("/").filter(Boolean).pop() || path || "project";
}

export function upsertSession(sessions: Session[], session: Session) {
  if (!session.id) return sessions;
  const index = sessions.findIndex((item) => item.id === session.id);
  if (index < 0) return [session, ...sessions];
  return sessions.map((item, itemIndex) => itemIndex === index ? { ...item, ...session } : item);
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "unknown error";
}

export function shouldFocusPromptFromKey(event: KeyboardEvent) {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return false;
  if (event.key.length !== 1) return false;
  if (event.target instanceof Element && isEditableTarget(event.target)) return false;
  if (document.querySelector("[role='dialog'], [role='menu'], [data-mantine-modal-root]")) return false;
  return true;
}

export function isEditableTarget(target: Element) {
  const editable = target.closest("input, textarea, select, [contenteditable='true']");
  return Boolean(editable);
}

export async function decodeGzipBuffer(data: ArrayBuffer) {
  if (typeof DecompressionStream === "undefined") return new TextDecoder().decode(data);
  const stream = new ReadableStream<BufferSource>({
    start(controller) {
      controller.enqueue(data);
      controller.close();
    },
  }).pipeThrough(new DecompressionStream("gzip"));
  const buffer = await new Response(stream).arrayBuffer();
  return new TextDecoder().decode(buffer);
}
