import { MessageBundle } from "./api";
import { canonicalMessageOrder } from "./messageReducers";
import { messageTimeValue, stringPartValue, withMessageTimes } from "./messageUtils";

export function normalizeMessageBundle(value: unknown): MessageBundle | undefined {
  if (!isObject(value) || !isObject(value.info)) return undefined;
  const id = stringPartValue(value.info.id);
  if (!id) return undefined;
  return {
    info: withMessageTimes({
      id,
      parentID: stringPartValue(value.info.parentID) || stringPartValue(value.info.parentId) || stringPartValue(value.info.parent_id) || undefined,
      role: stringPartValue(value.info.role) || undefined,
      time: messageTimeValue(value.info.time),
    }, value.info.time),
    parts: Array.isArray(value.parts) ? value.parts.filter(isObject) : [],
  };
}

export function normalizeMessageBundles(value: unknown): MessageBundle[] {
  if (!Array.isArray(value)) return [];
  return canonicalMessageOrder(value.flatMap((message) => {
    const normalized = normalizeMessageBundle(message);
    return normalized ? [normalized] : [];
  }));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
