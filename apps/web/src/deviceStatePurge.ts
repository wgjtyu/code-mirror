type StateRecord = Record<string, unknown>;

// This module deliberately has no store imports so IndexedDB persistence can use it too.
export function purgeDeviceState<T extends StateRecord>(
  state: T,
  deviceId: string,
  additionalSessionIds: Iterable<string> = [],
): T {
  if (!deviceId || !state || typeof state !== "object") return state;
  const prefix = `${deviceId}:`;
  const sessionIds = new Set<string>();
  for (const sessionId of additionalSessionIds) {
    if (typeof sessionId === "string" && sessionId) sessionIds.add(sessionId);
  }
  const addSessions = (value: unknown) => {
    if (!Array.isArray(value)) return;
    for (const session of value) {
      if (isRecord(session) && typeof session.id === "string" && session.id)
        sessionIds.add(session.id);
    }
  };
  const sessionsByProjectKey = record(state.sessionsByProjectKey);
  for (const [key, sessions] of Object.entries(sessionsByProjectKey)) {
    if (key.startsWith(prefix)) addSessions(sessions);
  }
  if (state.selectedDeviceId === deviceId) addSessions(state.sessions);
  for (const [sessionId, project] of Object.entries(
    record(state.sessionProjectIndex),
  )) {
    if (isRecord(project) && project.deviceId === deviceId)
      sessionIds.add(sessionId);
  }
  for (const task of Object.values(record(state.pendingTaskSessions))) {
    if (
      isRecord(task) &&
      task.deviceId === deviceId &&
      typeof task.sessionID === "string"
    )
      sessionIds.add(task.sessionID);
  }
  for (const value of [
    state.messagesBySessionKey,
    state.todosBySessionKey,
    state.messageSyncAnchorBySessionKey,
    state.messageNextCursorBySessionKey,
  ]) {
    for (const key of Object.keys(record(value)))
      if (key.startsWith(prefix) && key.length > prefix.length)
        sessionIds.add(key.slice(prefix.length));
  }
  for (const item of [
    ...array(state.pendingPermissions),
    ...array(state.pendingQuestions),
  ]) {
    if (
      isRecord(item) &&
      item.deviceId === deviceId &&
      typeof item.sessionID === "string"
    )
      sessionIds.add(item.sessionID);
  }
  const removeDeviceKeys = (value: unknown) =>
    Object.fromEntries(
      Object.entries(record(value)).filter(([key]) => !key.startsWith(prefix)),
    );
  const removeSessionKeys = (value: unknown) =>
    Object.fromEntries(
      Object.entries(record(value)).filter(([key]) => !sessionIds.has(key)),
    );
  const notificationHistory = array(state.notificationHistory);
  const unreadCount = normalizeUnreadCount(
    state.notificationUnreadCount,
    notificationHistory.length,
  );
  let removedUnreadCount = 0;
  const retainedNotificationHistory = notificationHistory.filter(
    (item, index) => {
      const target =
        isRecord(item) && isRecord(item.target) ? item.target : undefined;
      const remove =
        target?.deviceId === deviceId ||
        (typeof target?.sessionID === "string" &&
          sessionIds.has(target.sessionID));
      if (remove && index < unreadCount) removedUnreadCount += 1;
      return !remove;
    },
  );
  const selected = state.selectedDeviceId === deviceId;
  return {
    ...state,
    devices: array(state.devices).filter(
      (device) => !isRecord(device) || device.id !== deviceId,
    ),
    ...(selected
      ? {
          selectedDeviceId: "",
          projectPath: "",
          activeProjectPath: "",
          sessions: [],
          selectedSessionId: "",
          messages: [],
          modelLimits: {},
        }
      : {}),
    sessionsByProjectKey: removeDeviceKeys(state.sessionsByProjectKey),
    selectedSessionIdByProjectKey: removeDeviceKeys(
      state.selectedSessionIdByProjectKey,
    ),
    hasOlderSessionsByProjectKey: removeDeviceKeys(
      state.hasOlderSessionsByProjectKey,
    ),
    projectsByDeviceId: Object.fromEntries(
      Object.entries(record(state.projectsByDeviceId)).filter(
        ([key]) => key !== deviceId,
      ),
    ),
    sessionRuntimeStatusByProjectKey: removeDeviceKeys(
      state.sessionRuntimeStatusByProjectKey,
    ),
    mainSessionIDsByProjectKey: removeDeviceKeys(
      state.mainSessionIDsByProjectKey,
    ),
    sessionProjectIndex: removeSessionKeys(state.sessionProjectIndex),
    messagesBySessionKey: removeDeviceKeys(state.messagesBySessionKey),
    messageSyncAnchorBySessionKey: removeDeviceKeys(
      state.messageSyncAnchorBySessionKey,
    ),
    messageNextCursorBySessionKey: removeDeviceKeys(
      state.messageNextCursorBySessionKey,
    ),
    todosBySessionKey: removeDeviceKeys(state.todosBySessionKey),
    olderMessagesAvailableBySessionId: removeSessionKeys(
      state.olderMessagesAvailableBySessionId,
    ),
    selectedModelBySessionId: removeSessionKeys(state.selectedModelBySessionId),
    promptDraftBySessionId: removeSessionKeys(state.promptDraftBySessionId),
    promptAgentBySessionId: removeSessionKeys(state.promptAgentBySessionId),
    pendingTaskSessionIds: array(state.pendingTaskSessionIds).filter(
      (id) => typeof id !== "string" || !sessionIds.has(id),
    ),
    pendingTaskSessions: Object.fromEntries(
      Object.entries(record(state.pendingTaskSessions)).filter(
        ([id, task]) =>
          !sessionIds.has(id) &&
          (!isRecord(task) || task.deviceId !== deviceId),
      ),
    ),
    recentIdleSessions: removeSessionKeys(state.recentIdleSessions),
    pendingPermissions: array(state.pendingPermissions).filter(
      (item) => !isRecord(item) || item.deviceId !== deviceId,
    ),
    pendingQuestions: array(state.pendingQuestions).filter(
      (item) => !isRecord(item) || item.deviceId !== deviceId,
    ),
    notificationHistory: retainedNotificationHistory,
    notificationUnreadCount: Math.max(0, unreadCount - removedUnreadCount),
    inboxHistory: array(state.inboxHistory).filter(
      (item) =>
        !isRecord(item) ||
        !isRecord(item.item) ||
        item.item.deviceId !== deviceId,
    ),
    deferredInboxKeys: array(state.deferredInboxKeys).filter(
      (key) =>
        typeof key !== "string" ||
        !key.includes(`:${encodeURIComponent(deviceId)}:`),
    ),
  } as T;
}

export function sanitizePersistedState(
  value: string,
  deletedDeviceIds: Iterable<string>,
): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return value;
  }
  if (!isRecord(parsed) || !isRecord(parsed.state)) return value;
  let state = parsed.state;
  for (const deviceId of deletedDeviceIds)
    state = purgeDeviceState(state, deviceId);
  return JSON.stringify({ ...parsed, state });
}

function record(value: unknown): StateRecord {
  return isRecord(value) ? value : {};
}
function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
function isRecord(value: unknown): value is StateRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function normalizeUnreadCount(value: unknown, historyLength: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.min(historyLength, Math.max(0, Math.round(value)));
}
