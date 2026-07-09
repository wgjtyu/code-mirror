import { MessageBundle } from "./api";
import { messageTimeValue } from "./messageUtils";

export function upsertMessageInfo(messages: MessageBundle[], info: Record<string, unknown>) {
  const id = stringPartValue(info.id);
  if (!id) return messages;
  const normalized = normalizeMessageInfo(info, id);
  const index = messages.findIndex((message) => message.info.id === id);
  if (index < 0) return [...messages, { info: normalized, parts: [] }];
  return messages.map((message, messageIndex) => (
    messageIndex === index ? { ...message, info: { ...message.info, ...normalized } } : message
  ));
}

export function upsertMessagePart(messages: MessageBundle[], part: Record<string, unknown>, delta?: string) {
  const messageID = stringPartValue(part.messageID);
  const partID = stringPartValue(part.id);
  if (!messageID || !partID) return messages;

  const nextPart = { ...part };
  const messageIndex = messages.findIndex((message) => message.info.id === messageID);
  if (messageIndex < 0) {
    return [...messages, { info: { id: messageID }, parts: [nextPart] }];
  }

  return messages.map((message, index) => {
    if (index !== messageIndex) return message;
    const partIndex = message.parts.findIndex((item) => stringPartValue(item.id) === partID);
    if (partIndex < 0) return { ...message, parts: [...message.parts, nextPart] };

    const existing = message.parts[partIndex];
    const merged = mergePart(existing, nextPart, delta);
    return {
      ...message,
      parts: message.parts.map((item, itemIndex) => itemIndex === partIndex ? merged : item),
    };
  });
}

export function removeMessagePart(messages: MessageBundle[], messageID: string, partID: string) {
  return messages.map((message) => {
    if (message.info.id !== messageID) return message;
    return { ...message, parts: message.parts.filter((part) => stringPartValue(part.id) !== partID) };
  });
}

export function mergeMessageBundles(current: MessageBundle[], next: MessageBundle[]) {
  const currentById = new Map(current.map((message) => [message.info.id, message]));
  const nextIds = new Set(next.map((message) => message.info.id));
  const lastNextId = next[next.length - 1]?.info.id || "";
  const merged = next.map((message) => mergeMessageBundle(currentById.get(message.info.id), message));
  return [...merged, ...current.filter((message) => !nextIds.has(message.info.id) && isAfterMessageID(message.info.id, lastNextId))];
}

function normalizeMessageInfo(info: Record<string, unknown>, fallbackId: string): MessageBundle["info"] {
  return {
    id: stringValue(info.id, fallbackId),
    parentID: stringValue(info.parentID, stringValue(info.parentId, stringValue(info.parent_id, ""))) || undefined,
    role: typeof info.role === "string" ? info.role : undefined,
    time: messageTimeValue(info.time),
  };
}

function mergePart(existing: Record<string, unknown>, next: Record<string, unknown>, delta?: string) {
  if (!delta) return next;
  const type = stringPartValue(next.type) || stringPartValue(existing.type);
  if (type !== "text" && type !== "reasoning") return next;
  const currentText = stringPartValue(existing.text);
  return { ...existing, ...next, text: `${currentText}${delta}` };
}

function mergeMessageBundle(current: MessageBundle | undefined, next: MessageBundle): MessageBundle {
  if (!current) return next;
  const nextPartsById = new Set(next.parts.map((part) => stringPartValue(part.id)).filter(Boolean));
  const currentPartsById = new Map<string, Record<string, unknown>>();
  for (const part of current.parts) {
    const id = stringPartValue(part.id);
    if (id) currentPartsById.set(id, part);
  }
  return {
    info: { ...current.info, ...next.info },
    parts: [
      ...next.parts.map((part) => mergeRestPart(currentPartsById.get(stringPartValue(part.id)), part)),
      ...current.parts.filter((part) => !nextPartsById.has(stringPartValue(part.id))),
    ],
  };
}

function mergeRestPart(current: Record<string, unknown> | undefined, next: Record<string, unknown>) {
  if (!current) return next;
  const type = stringPartValue(next.type) || stringPartValue(current.type);
  const merged = { ...current, ...next };
  if (type !== "text" && type !== "reasoning") return merged;
  const currentText = stringPartValue(current.text);
  const nextText = stringPartValue(next.text);
  return { ...merged, text: currentText.length > nextText.length ? currentText : nextText };
}

function stringValue(value: unknown, fallback: string) {
  return typeof value === "string" && value ? value : fallback;
}

function isAfterMessageID(id: string, referenceId: string) {
  return !referenceId || id > referenceId;
}

function stringPartValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}
