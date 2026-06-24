import { MessageBundle } from "./api";
import { canUseIndexedDB, SESSION_MESSAGES_STORE, withCodeMirrorStore } from "./indexedDbStorage";

export const PERSISTED_SESSION_MESSAGE_LIMIT = 500;
export const SESSION_MESSAGE_CACHE_LIMIT = 200;

type SessionMessagesRecord = {
  key: string;
  messages: MessageBundle[];
  updatedAt: number;
};

export async function getCachedSessionMessages(key: string) {
  if (!key || !canUseIndexedDB()) return [];
  try {
    const record = await withCodeMirrorStore<SessionMessagesRecord | undefined>(SESSION_MESSAGES_STORE, "readonly", (store) => store.get(key));
    return normalizeMessages(record?.messages);
  } catch {
    return [];
  }
}

export async function setCachedSessionMessages(key: string, messages: MessageBundle[]) {
  if (!key || !canUseIndexedDB()) return;
  const record: SessionMessagesRecord = {
    key,
    messages: normalizeMessages(messages).slice(-PERSISTED_SESSION_MESSAGE_LIMIT),
    updatedAt: Date.now(),
  };
  try {
    await withCodeMirrorStore<IDBValidKey>(SESSION_MESSAGES_STORE, "readwrite", (store) => store.put(record));
    void pruneCachedSessionMessages(SESSION_MESSAGE_CACHE_LIMIT);
  } catch {
    // Cache writes should never block live UI updates.
  }
}

export async function deleteCachedSessionMessages(key: string) {
  if (!key || !canUseIndexedDB()) return;
  try {
    await withCodeMirrorStore<undefined>(SESSION_MESSAGES_STORE, "readwrite", (store) => store.delete(key));
  } catch {
    // Best-effort cache cleanup.
  }
}

export async function migrateCachedSessionMessages(messagesBySessionKey: unknown) {
  if (!messagesBySessionKey || typeof messagesBySessionKey !== "object" || Array.isArray(messagesBySessionKey)) return;
  await Promise.all(Object.entries(messagesBySessionKey).map(([key, messages]) => (
    Array.isArray(messages) ? setCachedSessionMessages(key, messages as MessageBundle[]) : Promise.resolve()
  )));
}

export async function pruneCachedSessionMessages(limit = SESSION_MESSAGE_CACHE_LIMIT) {
  if (!canUseIndexedDB()) return;
  try {
    const records = await withCodeMirrorStore<SessionMessagesRecord[]>(SESSION_MESSAGES_STORE, "readonly", (store) => store.getAll());
    if (records.length <= limit) return;
    const keysToDelete = records
      .sort((left, right) => (right.updatedAt || 0) - (left.updatedAt || 0))
      .slice(limit)
      .map((record) => record.key)
      .filter(Boolean);
    await Promise.all(keysToDelete.map((key) => deleteCachedSessionMessages(key)));
  } catch {
    // Pruning is best-effort; stale entries can be removed on a later write.
  }
}

function normalizeMessages(value: unknown): MessageBundle[] {
  return Array.isArray(value) ? value.slice(-PERSISTED_SESSION_MESSAGE_LIMIT) as MessageBundle[] : [];
}
