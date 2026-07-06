import { Session } from "./api";
import { normalizeSession } from "./opencodeEventParser";
import { isSubAgentSession } from "./sessionFilters";
import { OpencodeEvent } from "./useOpencodeEvents";
import { SubAgentMessageListener, subAgentMessageListenerKey } from "./messageRendering";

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
  if (isSubAgentSession(session)) return sessions.filter((item) => item.id !== session.id);
  const index = sessions.findIndex((item) => item.id === session.id);
  if (index < 0) return [session, ...sessions];
  return sessions.map((item, itemIndex) => itemIndex === index ? { ...item, ...session } : item);
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "unknown error";
}

export function dispatchSubAgentMessageEvent(listeners: Map<string, Set<SubAgentMessageListener>>, deviceId: string, event: OpencodeEvent) {
  if (!event.sessionID) return;
  const key = subAgentMessageListenerKey(deviceId, event.sessionID);
  const current = key ? listeners.get(key) : undefined;
  if (!current) return;
  for (const listener of current) listener(event);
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

export function isIdleRefreshEvent(event: OpencodeEvent) {
  return event.type === "session.idle" || (event.type === "session.status" && event.status === "idle");
}

export async function decodeOpencodeWSMessage(data: unknown) {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return decodeGzipBuffer(data);
  if (data instanceof Blob) return decodeGzipBuffer(await data.arrayBuffer());
  return "";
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
