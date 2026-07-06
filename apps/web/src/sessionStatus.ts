import { optionalNumberValue, stringPartValue } from "./messageUtils";
import { SessionStatusDetail, SessionStatusType } from "./useOpencodeEvents";

export function normalizeSessionStatus(value: string): SessionStatusType {
  if (value === "idle" || value === "busy" || value === "retry" || value === "attention") return value;
  return "unknown";
}

export function normalizeSessionStatusDetail(value: unknown): SessionStatusDetail {
  if (!isObject(value)) return { type: normalizeSessionStatus(stringPartValue(value)) };
  return {
    type: normalizeSessionStatus(stringPartValue(value.type)),
    attempt: optionalNumberValue(value.attempt),
    message: stringPartValue(value.message),
    next: optionalNumberValue(value.next),
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
