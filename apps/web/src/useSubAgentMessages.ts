import { useEffect, useState } from "react";
import { MessageBundle, opencodeWithMeta } from "./api";
import { getCachedSessionMessages } from "./messageCacheDb";
import { canonicalMessageOrder, mergeMessageDelta, rebaseMessageBundles, removeMessagePart, upsertMessageInfo, upsertMessagePart } from "./messageReducers";
import { isMessageAnchorFound, messageRefreshQuery, nextMessageSyncAnchor, validatedMessageSyncAnchor } from "./messageSync";
import { messageTimeValue, stringPartValue, withMessageTimes } from "./messageUtils";
import { useWebStore } from "./store";
import { OpencodeEvent } from "./useOpencodeEvents";
import { subAgentMessageListenerKey } from "./messagePartLookup";

export type SubAgentMessageListener = (event: OpencodeEvent) => void;
export type RegisterSubAgentMessageListener = (deviceId: string, sessionId: string, listener: SubAgentMessageListener) => () => void;

export type SubAgentMessagesState = {
  messages: MessageBundle[];
  loading: boolean;
  error: string;
};

export function useSubAgentMessages({
  active,
  deviceId,
  projectPath,
  sessionId,
  registerSubAgentMessageListener,
}: {
  active: boolean;
  deviceId: string;
  projectPath: string;
  sessionId: string;
  registerSubAgentMessageListener?: RegisterSubAgentMessageListener;
}): SubAgentMessagesState {
  const [messages, setMessages] = useState<MessageBundle[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!active) return;
    const requestDeviceId = deviceId || useWebStore.getState().selectedDeviceId;
    if (!requestDeviceId || !sessionId) return;
    const cacheKey = subAgentMessageListenerKey(requestDeviceId, sessionId);
    const initialState = useWebStore.getState();
    const hasRuntimeKey = Boolean(cacheKey && Object.prototype.hasOwnProperty.call(initialState.messagesBySessionKey, cacheKey));
    const runtimeCachedMessages = hasRuntimeKey ? initialState.messagesBySessionKey[cacheKey!] || [] : [];
    setMessages(canonicalMessageOrder(runtimeCachedMessages));
    let cancelled = false;
    const controller = new AbortController();
    async function load() {
      setLoading(true);
      setError("");
      try {
        let baseline = hasRuntimeKey ? runtimeCachedMessages : (cacheKey ? await getCachedSessionMessages(cacheKey) : []);
        if (!hasRuntimeKey && cacheKey) {
          const latestState = useWebStore.getState();
          if (Object.prototype.hasOwnProperty.call(latestState.messagesBySessionKey, cacheKey)) {
            baseline = mergeMessageDelta(baseline, latestState.messagesBySessionKey[cacheKey] || []);
          }
        }
        if (!cancelled && !hasRuntimeKey && baseline.length > 0) setMessages((current) => mergeMessageDelta(current, baseline));
        const storedAnchor = cacheKey ? useWebStore.getState().messageSyncAnchorBySessionKey[cacheKey] || "" : "";
        const requestAnchor = validatedMessageSyncAnchor(storedAnchor, baseline);
        if (cacheKey && storedAnchor && !requestAnchor) useWebStore.getState().setMessageSyncAnchor(cacheKey, "");
        const result = await opencodeWithMeta<MessageBundle[]>(requestDeviceId, {
          method: "GET",
          path: `/session/${sessionId}/message`,
          query: messageRefreshQuery(requestAnchor),
          projectPath,
        }, { signal: controller.signal });
        if (cancelled) return;
        const fetchedMessages = normalizeSubAgentMessages(result.body);
        const anchorFound = isMessageAnchorFound(result.headers);
        if (cacheKey) {
          useWebStore.getState().setMessageSyncAnchor(cacheKey, nextMessageSyncAnchor(requestAnchor, fetchedMessages, anchorFound));
        }
        setMessages((current) => {
          const nextMessages = anchorFound
            ? mergeMessageDelta(current, fetchedMessages)
            : rebaseMessageBundles(current, fetchedMessages, baseline);
          if (cacheKey) useWebStore.getState().setSessionMessageCache(cacheKey, nextMessages);
          return nextMessages;
        });
      } catch (err) {
        if (!cancelled) setError(errorMessage(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void load();
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [active, deviceId, projectPath, sessionId]);

  useEffect(() => {
    const requestDeviceId = deviceId || useWebStore.getState().selectedDeviceId;
    if (!active || !requestDeviceId || !sessionId || !registerSubAgentMessageListener) return;
    const cacheKey = subAgentMessageListenerKey(requestDeviceId, sessionId);
    const updateMessages = (updater: (messages: MessageBundle[]) => MessageBundle[]) => {
      setMessages((current) => {
        const nextMessages = updater(current);
        if (cacheKey) useWebStore.getState().setSessionMessageCache(cacheKey, nextMessages);
        return nextMessages;
      });
    };
    return registerSubAgentMessageListener(requestDeviceId, sessionId, (event) => {
      if (event.type === "message.updated" && event.messageInfo) {
        updateMessages((current) => upsertMessageInfo(current, event.messageInfo!));
        return;
      }
      if (event.type === "message.part.updated" && event.part) {
        updateMessages((current) => upsertMessagePart(current, normalizedSubAgentMessagePart(event), event.delta));
        return;
      }
      if (event.type === "message.part.removed" && event.messageID && event.partID) {
        updateMessages((current) => removeMessagePart(current, event.messageID!, event.partID!));
        return;
      }
      if (event.type === "message.removed" && event.messageID) {
        updateMessages((current) => current.filter((message) => message.info.id !== event.messageID));
      }
    });
  }, [active, deviceId, registerSubAgentMessageListener, sessionId]);

  return { messages, loading, error };
}

export function normalizeSubAgentMessages(value: unknown): MessageBundle[] {
  if (!Array.isArray(value)) return [];
  return canonicalMessageOrder(value.flatMap((item) => {
    if (!isObject(item) || !isObject(item.info)) return [];
    const id = stringPartValue(item.info.id);
    if (!id) return [];
    return [{
      info: withMessageTimes({
        id,
        parentID: stringPartValue(item.info.parentID) || stringPartValue(item.info.parentId) || stringPartValue(item.info.parent_id) || undefined,
        role: stringPartValue(item.info.role),
        time: messageTimeValue(item.info.time),
      }, item.info.time),
      parts: Array.isArray(item.parts) ? item.parts : [],
    }];
  }));
}

function normalizedSubAgentMessagePart(event: OpencodeEvent) {
  const part = { ...(event.part || {}) };
  if (!stringPartValue((part as Record<string, unknown>).sessionID) && event.sessionID) (part as Record<string, unknown>).sessionID = event.sessionID;
  if (!stringPartValue((part as Record<string, unknown>).messageID) && event.messageID) (part as Record<string, unknown>).messageID = event.messageID;
  if (!stringPartValue((part as Record<string, unknown>).id) && event.partID) (part as Record<string, unknown>).id = event.partID;
  return part;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "unknown error";
}
