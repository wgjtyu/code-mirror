import { MessageBundle } from "./api";
import { formattedPartValue, formatJSON, stringPartValue, truncateText } from "./messageUtils";

export type ToolDetailData = {
  tool: string;
  title: string;
  status: string;
  output: string;
  input: Record<string, unknown>;
  metadata: Record<string, unknown>;
  blobSource: Record<string, unknown>;
};

export function sessionMessagesKey(deviceId: string, sessionId: string) {
  return deviceId && sessionId ? `${deviceId}:${sessionId}` : "";
}

export function subAgentMessageListenerKey(deviceId: string, sessionId: string) {
  return deviceId && sessionId ? `${deviceId}:${sessionId}` : "";
}

export function findMessagePart(messages: MessageBundle[], messageId: string, partId: string) {
  for (const message of messages) {
    if (message.info.id !== messageId) continue;
    if (!Array.isArray(message.parts)) continue;
    for (const part of message.parts) {
      if (stringPartValue((part as Record<string, unknown>).id) === partId) {
        return { message, part };
      }
    }
  }
  return undefined;
}

export function collectSessionMessages(
  messagesBySessionKey: Record<string, MessageBundle[]>,
  currentMessages: MessageBundle[],
  currentSessionId: string,
  deviceId: string,
  sessionId: string,
): MessageBundle[] {
  if (!sessionId) return [];
  const directKey = sessionMessagesKey(deviceId, sessionId);
  if (directKey && messagesBySessionKey[directKey]?.length) {
    return messagesBySessionKey[directKey];
  }
  if (!deviceId) {
    for (const [key, value] of Object.entries(messagesBySessionKey)) {
      if (key.endsWith(`:${sessionId}`) && value?.length) return value;
    }
  }
  if (sessionId === currentSessionId && currentMessages.length > 0) {
    return currentMessages;
  }
  return [];
}

export function extractToolDetail(part: MessageBundle["parts"][number]): ToolDetailData | null {
  if (!part || typeof part !== "object") return null;
  const record = part as Record<string, unknown>;
  const type = stringPartValue(record.type);
  if (type !== "tool") return null;
  const tool = stringPartValue(record.tool) || "tool";
  const state = isObject(record.state) ? record.state as Record<string, unknown> : {};
  const status = stringPartValue(state.status) || "completed";
  const input = isObject(state.input) ? state.input as Record<string, unknown> : isObject(record.input) ? record.input as Record<string, unknown> : {};
  const output = formattedPartValue(state.output ?? record.output);
  const metadata = isObject(state.metadata) ? state.metadata : isObject(record.metadata) ? record.metadata : {};
  const title = stringPartValue(state.title) || toolTitle(tool, input);
  return { tool, title, status, output, input, metadata, blobSource: record };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function toolTitle(tool: string, input: Record<string, unknown>) {
  if (tool === "read") return `Read ${shortPath(stringPartValue(input.filePath) || stringPartValue(input.path))}`;
  if (tool === "grep") return `Search ${shortPath(stringPartValue(input.path) || ".")}`;
  if (tool === "find") return `Find files in ${shortPath(stringPartValue(input.path) || ".")}`;
  if (tool === "ls") return `List ${shortPath(stringPartValue(input.path) || ".")}`;
  if (tool === "apply_patch") return "Edited files";
  if (tool === "bash") return stringPartValue(input.description) || truncateText(stringPartValue(input.command), 90);
  if (tool === "todowrite") return "Updated task list";
  if (tool === "skill") return `Loaded ${stringPartValue(input.name) || "skill"}`;
  if (tool === "task") return stringPartValue(input.description) || "Ran subagent task";
  return `Used ${tool}`;
}

function shortPath(path: string) {
  if (!path) return "file";
  const marker = "/code-mirror/";
  const markerIndex = path.indexOf(marker);
  if (markerIndex >= 0) return path.slice(markerIndex + marker.length);
  return path.split("/").filter(Boolean).slice(-3).join("/") || path;
}

export function formatToolInput(input: Record<string, unknown>) {
  return formatJSON(input);
}
