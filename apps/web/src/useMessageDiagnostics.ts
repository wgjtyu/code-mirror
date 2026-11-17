import { useEffect, useMemo, useRef } from "react";
import { MessageBundle, ResourceAccessRole, Session, SessionResource, logFrontend } from "./api";
import { formatJSON, redactMessagePart, safeParts, sessionTerminalErrorSummary, shouldLogUnsupportedPart, stringPartValue, truncateText } from "./messageUtils";
import { accessRoleCounts, compactIDs, resourceOnlySessions } from "./resourceMerging";

type UseMessageDiagnosticsOptions = {
  activeDirectory: string;
  activeDeviceProjectId: string;
  auth: string;
  messages: MessageBundle[];
  projectPathInput: string;
  selectedDeviceId: string;
  selectedSession?: Session;
  selectedSessionId: string;
  selectedSessionTerminalError: boolean;
  sessionAccessRoles: Record<string, ResourceAccessRole>;
  sessionResources: SessionResource[];
  sessions: Session[];
  sessionStatus: string;
  visibleSessions: Session[];
};

export function useMessageDiagnostics({
  activeDirectory,
  activeDeviceProjectId,
  auth,
  messages,
  projectPathInput,
  selectedDeviceId,
  selectedSession,
  selectedSessionId,
  selectedSessionTerminalError,
  sessionAccessRoles,
  sessionResources,
  sessions,
  sessionStatus,
  visibleSessions,
}: UseMessageDiagnosticsOptions) {
  const terminalErrorLogKeyRef = useRef("");
  const unsupportedPartLogKeysRef = useRef<Set<string>>(new Set());
  // 上一次诊断扫描的会话与消息数组。流式输出只替换最后一条消息，按引用
  // 比对可以跳过未变更的消息，避免每个 token 全量重扫整个会话。
  const scannedSessionIdRef = useRef("");
  const scannedMessagesRef = useRef<MessageBundle[]>([]);

  useEffect(() => {
    if (!selectedSessionTerminalError || !selectedSessionId) return;
    const summary = sessionTerminalErrorSummary(messages);
    const logKey = `${selectedDeviceId}:${selectedSessionId}:${summary.messageID}`;
    if (terminalErrorLogKeyRef.current === logKey) return;
    terminalErrorLogKeyRef.current = logKey;
    void logFrontend("warn", "frontend session terminal error detected", {
      deviceID: selectedDeviceId,
      finish: summary.finish,
      lastPartType: summary.lastPartType,
      messageID: summary.messageID,
      projectPath: selectedSession?.directory || activeDirectory || projectPathInput.trim(),
      sessionID: selectedSessionId,
      sessionStatus,
    });
  }, [activeDirectory, messages, projectPathInput, selectedDeviceId, selectedSession?.directory, selectedSessionId, selectedSessionTerminalError, sessionStatus]);

  const sessionMergeDebug = useMemo(() => {
    const resourceOnly = resourceOnlySessions(visibleSessions, sessions, sessionResources);
    return {
      selectedDeviceID: selectedDeviceId,
      activeDirectory,
      activeDeviceProjectId,
      rawSessionIDs: compactIDs(sessions.map((session) => session.id)),
      rawSessionFirstIDs: compactIDs(sessions.slice(0, 5).map((session) => session.id)),
      rawSessionLastIDs: compactIDs(sessions.slice(-5).map((session) => session.id)),
      resourceOnlySessionAccessRoles: accessRoleCounts(resourceOnly),
      resourceOnlySessionIDs: compactIDs(resourceOnly.map((session) => session.id)),
      resourceSessionIDs: compactIDs(sessionResources.filter((session) => session.deviceId === selectedDeviceId).map((session) => session.id)),
      visibleSessionIDs: compactIDs(visibleSessions.map((session) => session.id)),
      visibleSessionFirstIDs: compactIDs(visibleSessions.slice(0, 5).map((session) => session.id)),
      visibleSessionLastIDs: compactIDs(visibleSessions.slice(-5).map((session) => session.id)),
      rawSessionCount: sessions.length,
      resourceSessionCount: sessionResources.filter((session) => session.deviceId === selectedDeviceId).length,
      visibleSessionCount: visibleSessions.length,
      sessionAccessRoleIDs: Object.keys(sessionAccessRoles),
    };
  }, [activeDeviceProjectId, activeDirectory, selectedDeviceId, sessionAccessRoles, sessionResources, sessions, visibleSessions]);
  const sessionMergeDebugKey = useMemo(
    () => JSON.stringify(sessionMergeDebug),
    [sessionMergeDebug],
  );

  useEffect(() => {
    if (auth !== "authenticated" || !selectedDeviceId) return;
    void logFrontend("info", "frontend visible sessions merged", sessionMergeDebug);
  }, [auth, selectedDeviceId, sessionMergeDebugKey]);

  useEffect(() => {
    if (!selectedSessionId || messages.length === 0) return;
    const previous = scannedSessionIdRef.current === selectedSessionId
      ? scannedMessagesRef.current
      : [];
    scannedSessionIdRef.current = selectedSessionId;
    scannedMessagesRef.current = messages;
    for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
      const message = messages[messageIndex];
      if (previous.length === messages.length && previous[messageIndex] === message) continue;
      for (const [partIndex, part] of safeParts(message).entries()) {
        if (!shouldLogUnsupportedPart(part)) continue;
        const type = stringPartValue(part.type) || "unknown";
        const messageID = message.info.id;
        const partID = stringPartValue(part.id) || `part_${partIndex}`;
        const logKey = `${selectedSessionId}:${messageID}:${partID}:${type}`;
        if (unsupportedPartLogKeysRef.current.has(logKey)) continue;
        unsupportedPartLogKeysRef.current.add(logKey);
        void logFrontend("warn", "unsupported message part", {
          sessionID: selectedSessionId,
          messageID,
          partID,
          type,
          keys: Object.keys(part),
          preview: truncateText(formatJSON(redactMessagePart(part)), 3000),
        });
      }
    }
  }, [messages, selectedSessionId]);
}
