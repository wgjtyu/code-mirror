import { useCallback, useEffect, useRef, useState } from "react";
import {
  ServerChanConfig,
  deleteServerChanConfig,
  getServerChanConfig,
  sendServerChanTestPush,
  updateServerChanConfig,
} from "./api";

export type ServerChanTestState = "idle" | "sending" | "sent" | "failed";

export type ServerChanController = {
  config: ServerChanConfig | null;
  loading: boolean;
  busy: boolean;
  error: string;
  testState: ServerChanTestState;
  saveSendKey: (sendkey: string) => Promise<boolean>;
  removeSendKey: () => Promise<boolean>;
  setEnabled: (enabled: boolean) => Promise<boolean>;
  sendTest: () => Promise<boolean>;
  refresh: () => Promise<void>;
};

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

// useServerChan owns the ServerChan³ phone push configuration for the current
// account. It is the single state source for the settings section and the
// console header switch, so both write the same server-side enabled flag
// (ADR-0082).
export function useServerChan({ currentUserId }: { currentUserId: string }): ServerChanController {
  const [config, setConfig] = useState<ServerChanConfig | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [testState, setTestState] = useState<ServerChanTestState>("idle");
  const userIdRef = useRef(currentUserId);
  userIdRef.current = currentUserId;

  const refresh = useCallback(async () => {
    const identity = userIdRef.current;
    if (!identity) {
      setConfig(null);
      setLoading(false);
      setError("");
      setTestState("idle");
      return;
    }
    setLoading(true);
    try {
      const next = await getServerChanConfig();
      if (userIdRef.current !== identity) return;
      setConfig(next);
      setError("");
    } catch (err) {
      if (userIdRef.current !== identity) return;
      setError(errorMessage(err));
    } finally {
      if (userIdRef.current === identity) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh, currentUserId]);

  const apply = useCallback(async (operation: () => Promise<ServerChanConfig>): Promise<boolean> => {
    const identity = userIdRef.current;
    if (!identity) return false;
    setBusy(true);
    setError("");
    try {
      const next = await operation();
      if (userIdRef.current !== identity) return false;
      setConfig(next);
      setTestState("idle");
      return true;
    } catch (err) {
      if (userIdRef.current === identity) setError(errorMessage(err));
      return false;
    } finally {
      if (userIdRef.current === identity) setBusy(false);
    }
  }, []);

  const saveSendKey = useCallback((sendkey: string) => apply(() => updateServerChanConfig({ sendkey })), [apply]);
  const removeSendKey = useCallback(() => apply(() => deleteServerChanConfig()), [apply]);
  const setEnabled = useCallback((enabled: boolean) => apply(() => updateServerChanConfig({ enabled })), [apply]);

  const sendTest = useCallback(async (): Promise<boolean> => {
    const identity = userIdRef.current;
    if (!identity) return false;
    setTestState("sending");
    setError("");
    try {
      await sendServerChanTestPush();
      if (userIdRef.current !== identity) return false;
      setTestState("sent");
      return true;
    } catch (err) {
      if (userIdRef.current !== identity) return false;
      setTestState("failed");
      setError(errorMessage(err));
      return false;
    }
  }, []);

  return {
    config,
    loading,
    busy,
    error,
    testState,
    saveSendKey,
    removeSendKey,
    setEnabled,
    sendTest,
    refresh,
  };
}
