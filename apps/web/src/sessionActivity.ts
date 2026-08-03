type SessionTime = { updated?: unknown; created?: unknown };

export function normalizeTimestamp(value: unknown) {
  const timestamp = typeof value === "string" ? Date.parse(value) : value;
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) return undefined;
  const milliseconds = timestamp < 100_000_000_000 ? timestamp * 1_000 : timestamp;
  return Number.isFinite(new Date(milliseconds).getTime()) ? milliseconds : undefined;
}

export function sessionActivityTime(value: { updatedAt?: unknown; createdAt?: unknown; seenAt?: unknown; time?: unknown }) {
  const time: SessionTime | undefined = isObject(value.time) ? value.time : undefined;
  return normalizeTimestamp(value.updatedAt)
    ?? normalizeTimestamp(value.createdAt)
    ?? normalizeTimestamp(time?.updated)
    ?? normalizeTimestamp(time?.created)
    ?? normalizeTimestamp(typeof value.time === "number" ? value.time : undefined);
}

export function sessionActivityTimeWithoutSeenAt(value: { updatedAt?: unknown; createdAt?: unknown; time?: unknown }) {
  return normalizeTimestamp(value.updatedAt)
    ?? normalizeTimestamp(value.createdAt)
    ?? normalizeTimestamp(
      isObject(value.time) ? value.time.updated : value.time,
    )
    ?? normalizeTimestamp(isObject(value.time) ? value.time.created : undefined);
}

export function normalizeSessionTime(value: unknown) {
  if (typeof value === "number") return normalizeTimestamp(value);
  if (!isObject(value)) return undefined;
  const updated = normalizeTimestamp(value.updated);
  const created = normalizeTimestamp(value.created);
  return updated !== undefined || created !== undefined ? {
    ...(updated !== undefined ? { updated } : {}),
    ...(created !== undefined ? { created } : {}),
  } : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
