import { MessageBundle } from "./api";
import { messageTimeValue, withMessageTimes } from "./messageUtils";

export function upsertMessageInfo(messages: MessageBundle[], info: Record<string, unknown>) {
  const id = stringPartValue(info.id);
  if (!id) return messages;
  const normalized = normalizeMessageInfo(info, id);
  const index = messages.findIndex((message) => message.info.id === id);
  if (index < 0) return canonicalMessageOrder([...messages, { info: normalized, parts: [] }]);
  return canonicalMessageOrder(messages.map((message, messageIndex) => (
    messageIndex === index ? { ...message, info: { ...message.info, ...normalized } } : message
  )));
}

export function upsertMessagePart(messages: MessageBundle[], part: Record<string, unknown>, delta?: string) {
  const messageID = stringPartValue(part.messageID);
  const partID = stringPartValue(part.id);
  if (!messageID || !partID) return messages;

  const nextPart = { ...part };
  const messageIndex = messages.findIndex((message) => message.info.id === messageID);
  if (messageIndex < 0) {
    return canonicalMessageOrder([...messages, { info: { id: messageID }, parts: [nextPart] }]);
  }

  return canonicalMessageOrder(messages.map((message, index) => {
    if (index !== messageIndex) return message;
    const partIndex = message.parts.findIndex((item) => stringPartValue(item.id) === partID);
    if (partIndex < 0) return { ...message, parts: [...message.parts, nextPart] };

    const existing = message.parts[partIndex];
    const merged = mergePart(existing, nextPart, delta);
    return {
      ...message,
      parts: message.parts.map((item, itemIndex) => itemIndex === partIndex ? merged : item),
    };
  }));
}

export function removeMessagePart(messages: MessageBundle[], messageID: string, partID: string) {
  return canonicalMessageOrder(messages.map((message) => {
    if (message.info.id !== messageID) return message;
    return { ...message, parts: message.parts.filter((part) => stringPartValue(part.id) !== partID) };
  }));
}

export function mergeMessageBundles(current: MessageBundle[], next: MessageBundle[]) {
  const currentById = new Map(current.map((message) => [message.info.id, message]));
  const nextIds = new Set(next.map((message) => message.info.id));
  const mergedNext = next.map((message) => mergeMessageBundle(currentById.get(message.info.id), message));
  return canonicalMessageOrder([...mergedNext, ...current.filter((message) => !nextIds.has(message.info.id))]);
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
  return canonicalMessageOrder(result);
}

function mergeMessageRace(current: MessageBundle, response: MessageBundle): MessageBundle {
  const responseParts = identifiedParts(response.parts);
  const currentParts = identifiedParts(current.parts);
  const parts = response.parts.map((part) => {
    const partID = stringPartValue(part.id);
    const currentPart = partID ? currentParts.get(partID) : undefined;
    return currentPart ? mergeRestPart(responseParts.get(partID), currentPart) : part;
  });
  for (const part of current.parts) {
    const partID = stringPartValue(part.id);
    if (!partID || !responseParts.has(partID)) parts.push(part);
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
  const modifiedOmittedIds = new Set(current.filter((message) => {
    const id = message.info.id;
    return baselineIds.has(id) && !tailIds.has(id) && !sameValue(message, baselineById.get(id));
  }).map((message) => message.info.id));
  const omittedInCurrentOrder = current.filter((message) => modifiedOmittedIds.has(message.info.id));
  return canonicalMessageOrder(uniqueMessages([...omittedInCurrentOrder, ...authoritative, ...currentOnly]));
}

// Canonicalization runs on every realtime update, so it preserves the identity
// of messages and parts that are already canonical. The UI memoizes per message
// group and would otherwise re-render the whole transcript on each event.
export function canonicalMessageOrder(messages: MessageBundle[]) {
  let changed = false;
  const canonical = messages.map((message) => {
    const parts = canonicalPartOrder(message.parts);
    if (parts === message.parts) return message;
    changed = true;
    return { ...message, parts };
  });
  if (isCanonicalMessageOrder(canonical)) return changed ? canonical : messages;
  return [...canonical].sort(compareCanonicalMessages);
}

function isCanonicalMessageOrder(messages: MessageBundle[]) {
  for (let index = 1; index < messages.length; index++) {
    if (compareCanonicalMessages(messages[index - 1], messages[index]) > 0) return false;
  }
  return true;
}

export function compareCanonicalMessages(left: MessageBundle, right: MessageBundle) {
  const leftCreated = validCreatedTime(left.info.createdTime);
  const rightCreated = validCreatedTime(right.info.createdTime);
  if (leftCreated === undefined && rightCreated === undefined) return 0;
  if (leftCreated === undefined) return 1;
  if (rightCreated === undefined) return -1;
  if (leftCreated !== rightCreated) return leftCreated - rightCreated;
  if (left.info.id === right.info.id) return 0;
  return left.info.id < right.info.id ? -1 : 1;
}

export function canonicalPartOrder(parts: MessageBundle["parts"]) {
  if (!Array.isArray(parts)) return [];
  for (let index = 1; index < parts.length; index++) {
    if (compareCanonicalParts(parts[index - 1], parts[index]) > 0) return [...parts].sort(compareCanonicalParts);
  }
  return parts;
}

function compareCanonicalParts(left: MessageBundle["parts"][number], right: MessageBundle["parts"][number]) {
  const leftID = validPartID(left.id);
  const rightID = validPartID(right.id);
  if (leftID === rightID) return 0;
  if (!leftID) return 1;
  if (!rightID) return -1;
  return leftID < rightID ? -1 : 1;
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
  const baselineParts = identifiedParts(baseline.parts);
  const currentParts = identifiedParts(current.parts);
  const changedPartIDs = new Set<string>();
  for (const part of current.parts) {
    const partID = stringPartValue(part.id);
    if (partID && !sameValue(part, baselineParts.get(partID))) changedPartIDs.add(partID);
  }
  const removed = new Set([...baselineParts.keys()].filter((id) => !currentParts.has(id)));
  const serverParts = authoritative.parts.filter((part) => !removed.has(stringPartValue(part.id)));
  const serverIds = new Set(serverParts.map((part) => stringPartValue(part.id)));
  const parts = serverParts.map((part) => {
    const partID = stringPartValue(part.id);
    return changedPartIDs.has(partID) ? currentParts.get(partID)! : part;
  });
  for (const part of current.parts) {
    const partID = stringPartValue(part.id);
    const isCurrentOnly = !partID || (!serverIds.has(partID) && !removed.has(partID));
    if (isCurrentOnly) parts.push(part);
  }
  return { info: { ...authoritative.info, ...(sameValue(current.info, baseline.info) ? {} : current.info) }, parts };
}

function sameValue(left: unknown, right: unknown) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function normalizeMessageInfo(info: Record<string, unknown>, fallbackId: string): MessageBundle["info"] {
  const parentID = stringValue(info.parentID, stringValue(info.parentId, stringValue(info.parent_id, "")));
  const role = stringValue(info.role, "");
  const time = messageTimeValue(info.time);
  return withMessageTimes({
    id: stringValue(info.id, fallbackId),
    ...(parentID ? { parentID } : {}),
    ...(role ? { role } : {}),
    ...(time !== undefined ? { time } : {}),
  }, info.time);
}

function validCreatedTime(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function validPartID(value: unknown) {
  return typeof value === "string" && value.length > 0 ? value : "";
}

function identifiedParts(parts: MessageBundle["parts"]) {
  const result = new Map<string, Record<string, unknown>>();
  for (const part of parts) {
    const id = stringPartValue(part.id);
    if (id) result.set(id, part);
  }
  return result;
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
  const nextPartsById = new Set(identifiedParts(next.parts).keys());
  const currentPartsById = identifiedParts(current.parts);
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
