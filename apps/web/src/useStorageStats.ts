import { useEffect, useState } from "react";
import { notifications } from "@mantine/notifications";
import { canUseIndexedDB } from "./indexedDbStorage";
import { clearCachedSessionMessages, getSessionMessageCacheStats } from "./messageCacheDb";
import { clearAttachmentDraftsForCache, getPromptAttachmentDraftStats } from "./promptAttachmentDraftDb";
import { emptyStorageStats, StorageStats } from "./SettingsModal";
import { useWebStore } from "./store";

type UseStorageStatsOptions = {
  settingsModalOpen?: boolean;
};

export function useStorageStats({ settingsModalOpen = false }: UseStorageStatsOptions) {
  const [storageBusy, setStorageBusy] = useState(false);
  const [storageStats, setStorageStats] = useState<StorageStats>(() => emptyStorageStats());

  async function refreshStorageStats() {
    // Partial failure is fine for stats reporting: surface whatever succeeded
    // and never lie about availability. Promise.all reports partial failures
    // here but we don't override success — read-only stats are not a write.
    const [estimate, messageCache, attachmentDrafts] = await Promise.all([
      navigator.storage?.estimate?.().catch(() => undefined) || Promise.resolve(undefined),
      getSessionMessageCacheStats(),
      getPromptAttachmentDraftStats(),
    ]);
    setStorageStats({
      indexedDbAvailable: canUseIndexedDB() && messageCache.available,
      usageBytes: estimate?.usage || 0,
      quotaBytes: estimate?.quota || 0,
      messageCacheSessions: messageCache.sessionCount,
      messageCacheMessages: messageCache.messageCount,
      messageCacheUpdatedAt: messageCache.updatedAt,
      attachmentDraftSessions: attachmentDrafts.sessionCount,
      attachmentDraftBytes: attachmentDrafts.totalBytes,
      attachmentDraftUpdatedAt: attachmentDrafts.updatedAt,
    });
  }

  async function clearMessageCache() {
    setStorageBusy(true);
    let clearedMessages = false;
    let clearedDrafts = false;
    try {
      // Sequential awaits so that a failure in either clear operation surfaces
      // immediately; Promise.all would short-circuit the failure reporting on
      // the first rejection while still letting the other settle and emit its
      // layer-specific cross-tab signal. Each clear function publishes its
      // OWN layer-specific signal (message-cache-clear or
      // attachment-cache-clear) only AFTER its own durable transaction
      // commits, so a failed transaction cannot cross-invalidate the other
      // layer's in-memory state during partial failure.
      try {
        await clearCachedSessionMessages();
        clearedMessages = true;
      } catch (err) {
        void err;
      }
      try {
        await clearAttachmentDraftsForCache();
        clearedDrafts = true;
      } catch (err) {
        void err;
      }
      if (!clearedMessages || !clearedDrafts) {
        const message = !clearedMessages && !clearedDrafts
          ? "Both IndexedDB message cache and attachment drafts failed to clear."
          : !clearedMessages
          ? "IndexedDB message cache failed to clear; attachment drafts were cleared."
          : "Attachment drafts failed to clear; IndexedDB message cache was cleared.";
        notifications.show({
          title: "Could not clear local caches",
          message,
          color: "red",
        });
        // Partial failure: only clear the Zustand message-cache slice when the
        // message layer actually committed. A failed message clear leaves the
        // existing message cache state intact (its own durable barrier and
        // cross-tab signal were not emitted), so we must not wipe the
        // Zustand view either — that would lie about availability.
        if (clearedMessages) {
          useWebStore.setState({
            messagesBySessionKey: {},
            messageSyncAnchorBySessionKey: {},
            messageNextCursorBySessionKey: {},
          });
        }
        return;
      }
      // Both layers committed; clear the message-cache Zustand slice as a
      // same-tab UI reflection. The attachment hook handles its own in-memory
      // clear on receipt of the attachment-cache-clear signal (the same
      // publisher is in this tab; both subscribers run, idempotently).
      // This MUST NOT touch text drafts, project/session resource lists,
      // selected identity, or any non-cache Zustand field.
      useWebStore.setState({
        messagesBySessionKey: {},
        messageSyncAnchorBySessionKey: {},
        messageNextCursorBySessionKey: {},
      });
      await refreshStorageStats();
      notifications.show({
        title: "Local caches cleared",
        message: "IndexedDB message cache and attachment drafts were cleared.",
        color: "blue",
      });
    } finally {
      setStorageBusy(false);
    }
  }

  useEffect(() => {
    if (settingsModalOpen) void refreshStorageStats();
  }, [settingsModalOpen]);

  return { clearMessageCache, refreshStorageStats, storageBusy, storageStats };
}
