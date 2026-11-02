// Pi 会话存储信息缓存。
//
// 每次打开 Session storage 弹层都会请求 Pi 的 session.get。网络较慢或设备
// 离线时，先用上次成功读取的结果填充 Pi 区块，再刷新实时值。
const STORAGE_KEY_PREFIX = "code-mirror:pi-session-storage:";

export type PiStorageStats = {
  messageCount: number;
  sizeBytes?: number;
};

export function readCachedPiStorageStats(
  deviceId: string,
  sessionId: string,
): PiStorageStats | undefined {
  if (!deviceId || !sessionId || typeof window === "undefined") return undefined;
  try {
    const raw = window.localStorage.getItem(cacheKey(deviceId, sessionId));
    if (!raw) return undefined;
    return normalizePiStorageStats(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

export function writeCachedPiStorageStats(
  deviceId: string,
  sessionId: string,
  stats: PiStorageStats,
): void {
  if (!deviceId || !sessionId || typeof window === "undefined") return;
  const normalized = normalizePiStorageStats(stats);
  if (!normalized) return;
  try {
    window.localStorage.setItem(cacheKey(deviceId, sessionId), JSON.stringify(normalized));
  } catch {
    // 隐私模式或配额不足时缓存写入失败；实时数据仍可正常显示。
  }
}

function cacheKey(deviceId: string, sessionId: string): string {
  return `${STORAGE_KEY_PREFIX}${encodeURIComponent(deviceId)}:${encodeURIComponent(sessionId)}`;
}

function normalizePiStorageStats(value: unknown): PiStorageStats | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.messageCount !== "number" ||
    !Number.isFinite(record.messageCount) ||
    record.messageCount < 0
  ) {
    return undefined;
  }
  const stats: PiStorageStats = { messageCount: Math.floor(record.messageCount) };
  if (
    typeof record.sizeBytes === "number" &&
    Number.isFinite(record.sizeBytes) &&
    record.sizeBytes >= 0
  ) {
    stats.sizeBytes = Math.floor(record.sizeBytes);
  }
  return stats;
}
