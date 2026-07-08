import { useCallback, useRef } from "react";
import { RegisterSubAgentMessageListener, SubAgentMessageListener, subAgentMessageListenerKey } from "./messageRendering";

export function useSubAgentMessageListeners() {
  const subAgentMessageListenersRef = useRef<Map<string, Set<SubAgentMessageListener>>>(new Map());

  const registerSubAgentMessageListener = useCallback<RegisterSubAgentMessageListener>((deviceId, sessionId, listener) => {
    const key = subAgentMessageListenerKey(deviceId, sessionId);
    if (!key) return () => undefined;
    const listeners = subAgentMessageListenersRef.current.get(key) || new Set<SubAgentMessageListener>();
    listeners.add(listener);
    subAgentMessageListenersRef.current.set(key, listeners);
    return () => {
      const current = subAgentMessageListenersRef.current.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) subAgentMessageListenersRef.current.delete(key);
    };
  }, []);

  return { registerSubAgentMessageListener, subAgentMessageListenersRef };
}
