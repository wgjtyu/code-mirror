import { useCallback, useEffect, useRef } from "react";
import { ProjectResource, Session, SessionResource } from "./api";

type UseAppRuntimeRefsOptions = {
  activeDirectory: string;
  selectedDeviceId: string;
  selectedSessionId: string;
  sessions: Session[];
};

export function useAppRuntimeRefs({ activeDirectory, selectedDeviceId, selectedSessionId, sessions }: UseAppRuntimeRefsOptions) {
  const selectedDeviceIdRef = useRef(selectedDeviceId);
  const activeDirectoryRef = useRef(activeDirectory);
  const activeOpencodeProjectIdRef = useRef("");
  const selectedSessionIdRef = useRef(selectedSessionId);
  const visibleSessionKeysRef = useRef<Set<string>>(new Set());
  const sessionsRef = useRef<Session[]>([]);
  const pendingTaskSessionsRef = useRef<Record<string, { title?: string; projectPath?: string; createdAt?: number }>>({});
  const sessionResourcesRef = useRef<SessionResource[]>([]);
  const projectResourcesRef = useRef<ProjectResource[]>([]);

  const handleVisibleSessionKeysChange = useCallback((keys: string[]) => {
    visibleSessionKeysRef.current = new Set(keys);
  }, []);

  useEffect(() => {
    selectedDeviceIdRef.current = selectedDeviceId;
    activeDirectoryRef.current = activeDirectory;
    selectedSessionIdRef.current = selectedSessionId;
  }, [selectedDeviceId, activeDirectory, selectedSessionId]);

  useEffect(() => {
    sessionsRef.current = sessions;
  }, [sessions]);

  return {
    activeDirectoryRef,
    activeOpencodeProjectIdRef,
    handleVisibleSessionKeysChange,
    pendingTaskSessionsRef,
    projectResourcesRef,
    selectedDeviceIdRef,
    selectedSessionIdRef,
    sessionResourcesRef,
    sessionsRef,
    visibleSessionKeysRef,
  };
}
