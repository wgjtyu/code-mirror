import { useEffect, useState } from "react";
import { notifications } from "@mantine/notifications";
import { canUseIndexedDB } from "./indexedDbStorage";
import { clearCachedSessionMessages, getSessionMessageCacheStats } from "./messageCacheDb";
import { emptyStorageStats, StorageStats } from "./SettingsModal";

type UseStorageStatsOptions = {
  settingsModalOpen?: boolean;
};

export function useStorageStats({ settingsModalOpen = false }: UseStorageStatsOptions) {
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
    let clearedMessages = false;
    try {
      await clearCachedSessionMessages();
      clearedMessages = true;
    } catch (err) {
      void err;
    }
    if (!clearedMessages) {
      notifications.show({
        title: "Could not clear local cache",
        message: "IndexedDB message cache failed to clear.",
        color: "red",
      });
    } else {
      notifications.show({ title: "Local cache cleared", message: "Message cache was cleared.", color: "blue" });
      await refreshStorageStats();
    }
    setStorageBusy(false);
  }

  useEffect(() => {
    if (settingsModalOpen) void refreshStorageStats();
  }, [settingsModalOpen]);

  return { storageBusy, storageStats, refreshStorageStats, clearMessageCache };
}
