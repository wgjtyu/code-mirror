import { MessageBundle } from "./api";
import { messageTimeValue, withCompletedTime } from "./messageUtils";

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
  const mergedNext = next.map((message) => mergeMessageBundle(currentById.get(message.info.id), message));
  return [...mergedNext, ...current.filter((message) => !nextIds.has(message.info.id))];
}

export function mergeMessageDelta(current: MessageBundle[], delta: MessageBundle[]) {
  const result = current.map((message) => message);
  const indexes = new Map(result.map((message, index) => [message.info.id, index]));
  for (const message of delta) {
    const index = indexes.get(message.info.id);
    if (index === undefined) {
      indexes.set(message.info.id, result.length);
      result.push(message);
    } else {
      result[index] = mergeMessageRace(result[index], message);
    }
  }
  return result;
}

function mergeMessageRace(current: MessageBundle, response: MessageBundle): MessageBundle {
  const responseParts = new Map(response.parts.map((part) => [stringPartValue(part.id), part]));
  const currentParts = new Map(current.parts.map((part) => [stringPartValue(part.id), part]));
  const parts = response.parts.map((part) => {
    const partID = stringPartValue(part.id);
    const currentPart = currentParts.get(partID);
    return currentPart ? mergeRestPart(responseParts.get(partID), currentPart) : part;
  });
  for (const part of current.parts) {
    if (!responseParts.has(stringPartValue(part.id))) parts.push(part);
  }
  return { info: { ...response.info, ...current.info }, parts };
}

export function rebaseMessageBundles(current: MessageBundle[], next: MessageBundle[], baseline: MessageBundle[]) {
  const baselineIds = new Set(baseline.map((message) => message.info.id));
  const currentById = new Map(current.map((message) => [message.info.id, message]));
  const baselineById = new Map(baseline.map((message) => [message.info.id, message]));
  const currentOnly = current.filter((message) => !baselineIds.has(message.info.id));
  const authoritative = next.flatMap((message) => {
    const baselineMessage = baselineById.get(message.info.id);
    const currentMessage = currentById.get(message.info.id);
    if (baselineMessage && !currentMessage) return [];
    if (!baselineMessage || !currentMessage) return [mergeMessageBundle(currentMessage, message)];
    return [mergeThreeWayMessage(message, baselineMessage, currentMessage)];
  });
  const tailIds = new Set(next.map((message) => message.info.id));
  const modifiedOmitted = current.filter((message) => baselineIds.has(message.info.id) && !tailIds.has(message.info.id)
    && !sameValue(message, baselineById.get(message.info.id)));
  const omittedInCurrentOrder = current.filter((message) => modifiedOmitted.some((omitted) => omitted.info.id === message.info.id));
  return uniqueMessages([...omittedInCurrentOrder, ...authoritative, ...currentOnly]);
}

function uniqueMessages(messages: MessageBundle[]) {
  const seen = new Set<string>();
  return messages.filter((message) => {
    if (seen.has(message.info.id)) return false;
    seen.add(message.info.id);
    return true;
  });
}

function mergeThreeWayMessage(authoritative: MessageBundle, baseline: MessageBundle, current: MessageBundle): MessageBundle {
  const baselineParts = new Map(baseline.parts.map((part) => [stringPartValue(part.id), part]));
  const currentParts = new Map(current.parts.map((part) => [stringPartValue(part.id), part]));
  const currentChanged = new Set(current.parts
    .filter((part) => !sameValue(part, baselineParts.get(stringPartValue(part.id))))
    .map((part) => stringPartValue(part.id)));
  const removed = new Set([...baselineParts.keys()].filter((id) => !currentParts.has(id)));
  const serverParts = authoritative.parts.filter((part) => !removed.has(stringPartValue(part.id)));
  const serverIds = new Set(serverParts.map((part) => stringPartValue(part.id)));
  const parts = serverParts.map((part) => {
    const partID = stringPartValue(part.id);
    return currentChanged.has(partID) ? currentParts.get(partID)! : part;
  });
  for (const part of current.parts) {
    const partID = stringPartValue(part.id);
    if (!serverIds.has(partID) && !removed.has(partID)) parts.push(part);
  }
  return { info: { ...authoritative.info, ...(sameValue(current.info, baseline.info) ? {} : current.info) }, parts };
}

function sameValue(left: unknown, right: unknown) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function normalizeMessageInfo(info: Record<string, unknown>, fallbackId: string): MessageBundle["info"] {
  return withCompletedTime({
    id: stringValue(info.id, fallbackId),
    parentID: stringValue(info.parentID, stringValue(info.parentId, stringValue(info.parent_id, ""))) || undefined,
    role: typeof info.role === "string" ? info.role : undefined,
    time: messageTimeValue(info.time),
  }, info.time);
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

function stringPartValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}
