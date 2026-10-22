import { MessageBundle, TokenUsage } from "./api";
import { formatCalendarTime, formatLocalTime } from "./timeUtils";

export function safeParts(message: MessageBundle) {
  return Array.isArray(message.parts) ? message.parts : [];
}

export function sessionHasTerminalError(messages: MessageBundle[]) {
  const lastAssistant = [...messages].reverse().find((message) => message.info?.role === "assistant");
  if (!lastAssistant) return false;
  if (stringPartValue((lastAssistant.info as Record<string, unknown>).finish) === "error") return true;
  return safeParts(lastAssistant).some((part) => {
    const type = stringPartValue(part.type);
    // pi 的截断（length）不是错误，只有失败（error）才让标题栏显示 Error。
    if (type === "pi-error") return stringPartValue(part.reason) === "error";
    return type === "step-finish" && stringPartValue(part.reason) === "error";
  });
}

export function sessionTerminalErrorSummary(messages: MessageBundle[]) {
  const lastAssistant = [...messages].reverse().find((message) => message.info?.role === "assistant");
  const parts = lastAssistant ? safeParts(lastAssistant) : [];
  const lastPart = parts.at(-1) || {};
  const lastStep = [...parts].reverse().find((part) => stringPartValue(part.type) === "step-finish") || {};
  return {
    finish: stringPartValue((lastAssistant?.info as Record<string, unknown> | undefined)?.finish),
    lastPartType: stringPartValue(lastPart.type),
    lastStepReason: stringPartValue(lastStep.reason),
    messageID: lastAssistant?.info.id || "",
  };
}

export function printableMessageMarkdown(message: MessageBundle) {
  return safeParts(message)
    // 压缩摘要也是可复制的正文内容。
    .filter((part) => ["text", "compaction"].includes(stringPartValue(part.type)))
    .map(partText)
    .map((text) => text.trim())
    .filter(Boolean)
    .join("\n\n");
}

export function partText(part: MessageBundle["parts"][number]) {
  const directText = stringPartValue(part.text)
    || stringPartValue(part.content)
    || stringPartValue(part.message)
    || stringPartValue(part.summary)
    || stringPartValue(part.description)
    || stringPartValue(part.title)
    || stringPartValue(part.output)
    || stringPartValue(part.result);
  if (directText) return directText;

  const nestedText = nestedPartText(part.content)
    || nestedPartText(part.message)
    || nestedPartText(part.data)
    || nestedPartText(part.output)
    || nestedPartText(part.result)
    || nestedPartText(part.error);
  if (nestedText) return nestedText;

  return "";
}

export function shouldLogUnsupportedPart(part: MessageBundle["parts"][number]) {
  const type = stringPartValue(part.type);
  if (type === "reasoning" && !partText(part).trim()) return false;
  if (type === "step-start" || type === "snapshot") return false;
  if (["step-finish", "patch", "tool", "file", "subtask", "agent", "retry", "compaction"].includes(type)) return false;
  if (partText(part).trim()) return false;
  return true;
}

export function stringPartValue(value: unknown) {
  return typeof value === "string" ? value : "";
}

export function numberPartValue(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function booleanPartValue(value: unknown) {
  return typeof value === "boolean" ? value : undefined;
}

export function stringArrayPartValue(value: unknown) {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;
}

export function numberValue(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function optionalNumberValue(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function messageTimeValue(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (!isObject(value)) return undefined;
  return optionalNumberValue(value.updated)
    ?? optionalNumberValue(value.created)
    ?? optionalNumberValue(value.initialized);
}

export function createdTimeValue(value: unknown) {
  const created = isObject(value) ? optionalNumberValue(value.created) : optionalNumberValue(value);
  return created !== undefined && created > 0 ? created : undefined;
}

export function completedTimeValue(value: unknown) {
  if (!isObject(value)) return undefined;
  const completed = optionalNumberValue(value.completed);
  return completed !== undefined && completed > 0 ? completed : undefined;
}

export function withMessageTimes<T extends object>(info: T, rawTime: unknown): T & { createdTime?: number; completedTime?: number } {
  const createdTime = createdTimeValue(rawTime);
  const completedTime = completedTimeValue(rawTime);
  return {
    ...info,
    ...(createdTime !== undefined ? { createdTime } : {}),
    ...(completedTime !== undefined ? { completedTime } : {}),
  };
}

export function tokenTotal(tokens?: TokenUsage) {
  if (!tokens) return 0;
  if (tokens.total && tokens.total > 0) return tokens.total;
  return (tokens.input || 0) + (tokens.output || 0) + (tokens.reasoning || 0) + (tokens.cache?.read || 0) + (tokens.cache?.write || 0);
}

export function formatCompletedTime(value?: number, referenceTime = Date.now()) {
  return formatCalendarTime(value, referenceTime);
}

export function formatTime(value: number) {
  if (!value) return "";
  return formatLocalTime(value);
}

export function normalizeTokens(value: unknown): TokenUsage | undefined {
  if (!isObject(value)) return undefined;
  const cache = isObject(value.cache) ? value.cache : undefined;
  const tokens: TokenUsage = {
    total: optionalNumberValue(value.total),
    input: optionalNumberValue(value.input),
    output: optionalNumberValue(value.output),
    reasoning: optionalNumberValue(value.reasoning),
    cache: cache ? {
      read: optionalNumberValue(cache.read),
      write: optionalNumberValue(cache.write),
    } : undefined,
  };
  return tokenTotal(tokens) ? tokens : undefined;
}

export function truncateText(text: string, maxLength: number) {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength)}\n… truncated ${text.length - maxLength} characters`;
}

export function formatJSON(value: unknown) {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function formattedPartValue(value: unknown) {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value) || isObject(value)) return formatJSON(value);
  return "";
}

export function redactMessagePart(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactMessagePart);
  if (!isObject(value)) return value;

  const redacted: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (isSensitiveKey(key)) {
      redacted[key] = typeof item === "string" ? `[redacted, ${item.length} chars]` : "[redacted]";
      continue;
    }
    if (key === "reasoningEncryptedContent") {
      redacted[key] = typeof item === "string" ? `[redacted encrypted reasoning, ${item.length} chars]` : "[redacted encrypted reasoning]";
      continue;
    }
    redacted[key] = redactMessagePart(item);
  }
  return redacted;
}

export function shortSessionID(sessionID: string) {
  if (!sessionID) return "unknown";
  return sessionID.length > 12 ? `${sessionID.slice(0, 8)}...${sessionID.slice(-4)}` : sessionID;
}

// Shared tool-card title shown while a tool part is collapsed; Pi parts carry
// their own sanitized state.title, so this covers OpenCode and raw parts.
export function toolTitle(tool: string, input: Record<string, unknown>) {
  if (tool === "read") {
    const range = [
      typeof input.offset === "number" ? `line ${input.offset}` : "",
      typeof input.limit === "number" ? `limit ${input.limit}` : "",
    ].filter(Boolean).join(", ");
    return `Read ${shortPath(stringPartValue(input.filePath) || stringPartValue(input.path))}${range ? ` (${range})` : ""}`;
  }
  if (tool === "grep") {
    const pattern = stringPartValue(input.pattern).replace(/\s+/g, " ");
    const preview = pattern.length > 90 ? `${pattern.slice(0, 90)}...` : pattern;
    const path = shortPath(stringPartValue(input.path) || ".");
    return preview ? `Search ${preview} in ${path}` : `Search ${path}`;
  }
  if (tool === "find") return `Find files in ${shortPath(stringPartValue(input.path) || ".")}`;
  if (tool === "ls") return `List ${shortPath(stringPartValue(input.path) || ".")}`;
  if (tool === "apply_patch") return "Edited files";
  if (tool === "bash") return stringPartValue(input.description) || truncateText(stringPartValue(input.command), 90);
  if (tool === "write") return input.external === true ? "Write file (path hidden)" : `Write ${shortPath(stringPartValue(input.filePath) || stringPartValue(input.path))}`;
  if (tool === "edit") return input.external === true ? "Edit file (path hidden)" : `Edit ${shortPath(stringPartValue(input.filePath) || stringPartValue(input.path))}`;
  if (tool === "todowrite") return "Updated task list";
  if (tool === "skill") return `Loaded ${stringPartValue(input.name) || "skill"}`;
  if (tool === "task") return stringPartValue(input.description) || "Ran subagent task";
  return `Used ${tool}`;
}

export function shortPath(path: string) {
  if (!path) return "file";
  const marker = "/code-mirror/";
  const markerIndex = path.indexOf(marker);
  if (markerIndex >= 0) return path.slice(markerIndex + marker.length);
  return path.split("/").filter(Boolean).slice(-3).join("/") || path;
}

function nestedPartText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map(nestedPartText).filter(Boolean).join("\n");
  }
  if (!isObject(value)) return "";

  const directText = stringPartValue(value.text)
    || stringPartValue(value.content)
    || stringPartValue(value.message)
    || stringPartValue(value.summary)
    || stringPartValue(value.description)
    || stringPartValue(value.title)
    || stringPartValue(value.output)
    || stringPartValue(value.result);
  if (directText) return directText;
  const error = isObject(value.error) ? nestedPartText(value.error) : stringPartValue(value.error);
  if (error) return error;
  return "";
}

function isSensitiveKey(key: string) {
  return /password|passwd|secret|token|api[_-]?key|authorization|credential/i.test(key);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
