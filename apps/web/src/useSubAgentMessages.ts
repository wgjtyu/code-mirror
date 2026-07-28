import { useEffect, useRef, useState } from "react";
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
  const messagesRef = useRef<MessageBundle[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const selectedDeviceId = useWebStore((state) => state.selectedDeviceId);
  const requestDeviceId = deviceId || selectedDeviceId;
  const cacheKey = subAgentMessageListenerKey(requestDeviceId, sessionId);
  const runtimeCachedMessages = useWebStore((state) => (
    cacheKey && Object.prototype.hasOwnProperty.call(state.messagesBySessionKey, cacheKey)
      ? state.messagesBySessionKey[cacheKey]
      : undefined
  ));

  useEffect(() => {
    if (!active || !runtimeCachedMessages) return;
    const nextMessages = canonicalMessageOrder(runtimeCachedMessages);
    messagesRef.current = nextMessages;
    setMessages(nextMessages);
  }, [active, runtimeCachedMessages]);

  useEffect(() => {
    if (!active) return;
    if (!requestDeviceId || !sessionId) return;
    const initialState = useWebStore.getState();
    const hasRuntimeKey = Object.prototype.hasOwnProperty.call(initialState.messagesBySessionKey, cacheKey);
    const initialRuntimeMessages = hasRuntimeKey ? initialState.messagesBySessionKey[cacheKey] || [] : [];
    if (!hasRuntimeKey) initialState.ensureSessionMessageRuntimeCache(cacheKey);
    const initialMessages = canonicalMessageOrder(initialRuntimeMessages);
    messagesRef.current = initialMessages;
    setMessages(initialMessages);
    let cancelled = false;
    const controller = new AbortController();
    async function load() {
      setLoading(true);
      setError("");
      try {
        let baseline = hasRuntimeKey ? initialRuntimeMessages : await getCachedSessionMessages(cacheKey);
        if (!hasRuntimeKey) {
          const latestState = useWebStore.getState();
          if (Object.prototype.hasOwnProperty.call(latestState.messagesBySessionKey, cacheKey)) {
            baseline = mergeMessageDelta(baseline, latestState.messagesBySessionKey[cacheKey] || []);
          }
        }
        if (!cancelled && !hasRuntimeKey && baseline.length > 0) {
          const restored = mergeMessageDelta(messagesRef.current, baseline);
          messagesRef.current = restored;
          setMessages(restored);
        }
        const storedAnchor = useWebStore.getState().messageSyncAnchorBySessionKey[cacheKey] || "";
        const requestAnchor = validatedMessageSyncAnchor(storedAnchor, baseline);
        if (storedAnchor && !requestAnchor) useWebStore.getState().setMessageSyncAnchor(cacheKey, "");
        const result = await opencodeWithMeta<MessageBundle[]>(requestDeviceId, {
          method: "GET",
          path: `/session/${sessionId}/message`,
          query: messageRefreshQuery(requestAnchor),
          projectPath,
        }, { signal: controller.signal });
        if (cancelled) return;
        const fetchedMessages = normalizeSubAgentMessages(result.body);
        const anchorFound = isMessageAnchorFound(result.headers);
        useWebStore.getState().setMessageSyncAnchor(cacheKey, nextMessageSyncAnchor(requestAnchor, fetchedMessages, anchorFound));
        const nextMessages = anchorFound
          ? mergeMessageDelta(messagesRef.current, fetchedMessages)
          : rebaseMessageBundles(messagesRef.current, fetchedMessages, baseline);
        messagesRef.current = nextMessages;
        setMessages(nextMessages);
        useWebStore.getState().setSessionMessageCache(cacheKey, nextMessages);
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
  }, [active, cacheKey, projectPath, requestDeviceId, sessionId]);

  useEffect(() => {
    if (!active || !requestDeviceId || !sessionId || !registerSubAgentMessageListener) return;
    const updateMessages = (updater: (messages: MessageBundle[]) => MessageBundle[]) => {
      const current = messagesRef.current;
      const nextMessages = updater(current);
      if (nextMessages === current) return;
      messagesRef.current = nextMessages;
      setMessages(nextMessages);
      if (cacheKey) useWebStore.getState().setSessionMessageCache(cacheKey, nextMessages);
    };
    return registerSubAgentMessageListener(requestDeviceId, sessionId, (event) => {
      if (event.type === "message.updated" && event.messageInfo) {
        updateMessages((current) => upsertMessageInfo(current, event.messageInfo!));
        return;
      }
      if (event.type === "message.part.updated" && event.part) {
        const part = normalizedSubAgentMessagePart(event);
        const messageID = stringPartValue(part.messageID);
        updateMessages((current) => {
          const parent = current.find((message) => message.info.id === messageID);
          return hasTrustedCreatedTime(parent) ? upsertMessagePart(current, part, event.delta) : current;
        });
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
  }, [active, cacheKey, registerSubAgentMessageListener, requestDeviceId, sessionId]);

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
  if (!stringPartValue(part.sessionID) && event.sessionID) part.sessionID = event.sessionID;
  if (!stringPartValue(part.messageID) && event.messageID) part.messageID = event.messageID;
  if (!stringPartValue(part.id) && event.partID) part.id = event.partID;
  return part;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function hasTrustedCreatedTime(message: MessageBundle | undefined) {
  return typeof message?.info.createdTime === "number" && Number.isFinite(message.info.createdTime) && message.info.createdTime > 0;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "unknown error";
}
