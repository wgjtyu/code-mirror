import { useEffect, useState } from "react";
import { notifications } from "@mantine/notifications";
import { canUseIndexedDB } from "./indexedDbStorage";
import { clearCachedSessionMessages, getSessionMessageCacheStats } from "./messageCacheDb";
import { emptyStorageStats, StorageStats } from "./SettingsModal";
import { useWebStore } from "./store";

type UseStorageStatsOptions = {
  addNotificationHistory: (notification: { title: string; message: string; color?: string }) => void;
  settingsModalOpen?: boolean;
};

export function useStorageStats({ addNotificationHistory, settingsModalOpen = false }: UseStorageStatsOptions) {
  const [storageBusy, setStorageBusy] = useState(false);
  const [storageStats, setStorageStats] = useState<StorageStats>(() => emptyStorageStats());

  async function refreshStorageStats() {
    const [estimate, messageCache] = await Promise.all([
      navigator.storage?.estimate?.().catch(() => undefined) || Promise.resolve(undefined),
      getSessionMessageCacheStats(),
    ]);
    setStorageStats({
      indexedDbAvailable: canUseIndexedDB() && messageCache.available,
      usageBytes: estimate?.usage || 0,
      quotaBytes: estimate?.quota || 0,
      messageCacheSessions: messageCache.sessionCount,
      messageCacheMessages: messageCache.messageCount,
      messageCacheUpdatedAt: messageCache.updatedAt,
    });
  }

  async function clearMessageCache() {
    setStorageBusy(true);
    try {
      await clearCachedSessionMessages();
      useWebStore.setState({ messagesBySessionKey: {}, messageSyncAnchorBySessionKey: {}, messageNextCursorBySessionKey: {} });
      await refreshStorageStats();
      addNotificationHistory({ title: "Message cache cleared", message: "IndexedDB session message cache was cleared.", color: "blue" });
      notifications.show({ title: "Message cache cleared", message: "IndexedDB session message cache was cleared.", color: "blue" });
    } finally {
      setStorageBusy(false);
    }
  }

  useEffect(() => {
    if (settingsModalOpen) void refreshStorageStats();
  }, [settingsModalOpen]);

  return { clearMessageCache, refreshStorageStats, storageBusy, storageStats };
}
