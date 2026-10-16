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
  for (const [indexKey, project] of Object.entries(
    record(state.sessionProjectIndex),
  )) {
    if (isRecord(project) && project.deviceId === deviceId) {
      const sessionId = indexedSessionId(indexKey, deviceId);
      if (sessionId) sessionIds.add(sessionId);
    }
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
    state.piContextUsageBySessionKey,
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
  const encodedDevicePrefix = `${encodeURIComponent(deviceId)}:`;
  const removeEncodedDeviceKeys = (value: unknown) =>
    Object.fromEntries(
      Object.entries(record(value)).filter(([key]) => !key.startsWith(encodedDevicePrefix)),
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
    ...(state.piFallbackRuntimeStatusByProjectKey !== undefined
      ? { piFallbackRuntimeStatusByProjectKey: removeDeviceKeys(state.piFallbackRuntimeStatusByProjectKey) }
      : {}),
    ...(state.piRoutingBySessionKey !== undefined
      ? { piRoutingBySessionKey: removeDeviceKeys(state.piRoutingBySessionKey) }
      : {}),
    ...(state.piAccountStatusDeviceIds !== undefined
      ? { piAccountStatusDeviceIds: array(state.piAccountStatusDeviceIds).filter((id) => id !== deviceId) }
      : {}),
    mainSessionIDsByProjectKey: removeDeviceKeys(
      state.mainSessionIDsByProjectKey,
    ),
    sessionProjectIndex: Object.fromEntries(
      Object.entries(record(state.sessionProjectIndex)).filter(([, info]) => !isRecord(info) || info.deviceId !== deviceId),
    ),
    messagesBySessionKey: removeDeviceKeys(state.messagesBySessionKey),
    ...(state.piContextUsageBySessionKey !== undefined
      ? { piContextUsageBySessionKey: removeDeviceKeys(state.piContextUsageBySessionKey) }
      : {}),
    messageSyncAnchorBySessionKey: removeDeviceKeys(
      state.messageSyncAnchorBySessionKey,
    ),
    messageNextCursorBySessionKey: removeDeviceKeys(
      state.messageNextCursorBySessionKey,
    ),
    todosBySessionKey: removeDeviceKeys(state.todosBySessionKey),
    observedSessionActivityByKey: removeDeviceKeys(
      state.observedSessionActivityByKey,
    ),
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
    pendingPiApprovals: array(state.pendingPiApprovals).filter(
      (item) => !isRecord(item) || item.deviceId !== deviceId,
    ),
    piApprovalCursors: removeEncodedDeviceKeys(state.piApprovalCursors),
    piApprovalRetiredEpochs: removeEncodedDeviceKeys(state.piApprovalRetiredEpochs),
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

// Removes a single session (and only that session) from a state snapshot. This
// backs both the in-memory Zustand strip on a session purge signal and the
// durable sanitization of whole-store persists against session tombstones.
export function purgeSessionState<T extends StateRecord>(
  state: T,
  deviceId: string,
  sessionId: string,
): T {
  if (!deviceId || !sessionId || !state || typeof state !== "object")
    return state;
  const key = `${deviceId}:${sessionId}`;
  const prefix = `${deviceId}:`;
  const removeKey = (value: unknown): StateRecord =>
    Object.fromEntries(
      Object.entries(record(value)).filter(([candidate]) => candidate !== key),
    );
  const removeSessionId = (value: unknown): StateRecord =>
    Object.fromEntries(
      Object.entries(record(value)).filter(
        ([candidate]) => candidate !== sessionId,
      ),
    );
  const compositeSessionIndexKey = `${encodeURIComponent(deviceId)}:${encodeURIComponent(sessionId)}`;
  const removeCompositeSessionKey = (value: unknown): StateRecord =>
    Object.fromEntries(
      Object.entries(record(value)).filter(([candidate]) => candidate !== compositeSessionIndexKey),
    );
  const removeSessionProjectIndex = (value: unknown): StateRecord =>
    Object.fromEntries(
      Object.entries(record(value)).filter(([candidate, info]) => {
        if (candidate === compositeSessionIndexKey) return false;
        if (candidate !== sessionId) return true;
        return isRecord(info) && typeof info.deviceId === "string" && info.deviceId !== deviceId;
      }),
    );
  const removeSessionIdFromMap = (value: unknown): StateRecord => {
    const map = record(value);
    const next: StateRecord = {};
    let mutated = false;
    for (const [mapKey, statuses] of Object.entries(map)) {
      if (mapKey.startsWith(prefix) && isRecord(statuses) && sessionId in statuses) {
        const pruned = { ...statuses };
        delete pruned[sessionId];
        if (Object.keys(pruned).length > 0) next[mapKey] = pruned;
        mutated = true;
      } else {
        next[mapKey] = statuses;
      }
    }
    return mutated ? next : map;
  };
  const removeSessionIdFromMainIDs = (value: unknown): StateRecord => {
    const map = record(value);
    const next: StateRecord = {};
    let mutated = false;
    for (const [mapKey, ids] of Object.entries(map)) {
      if (mapKey.startsWith(prefix) && Array.isArray(ids)) {
        const pruned = ids.filter(
          (id) => typeof id !== "string" || id !== sessionId,
        );
        if (pruned.length !== ids.length) {
          if (pruned.length > 0) next[mapKey] = pruned;
          mutated = true;
        } else {
          next[mapKey] = ids;
        }
      } else {
        next[mapKey] = ids;
      }
    }
    return mutated ? next : map;
  };
  const removeFromSessionLists = (value: unknown): unknown => {
    if (!Array.isArray(value)) return value;
    return value.filter(
      (session) => !isRecord(session) || session.id !== sessionId,
    );
  };
  const selected =
    state.selectedDeviceId === deviceId && state.selectedSessionId === sessionId;
  const notificationHistory = array(state.notificationHistory);
  let removedUnreadCount = 0;
  const retainedNotificationHistory = notificationHistory.filter((item) => {
    if (!isRecord(item)) return true;
    const target = isRecord(item.target) ? item.target : undefined;
    if (!target || typeof target.sessionID !== "string" || target.sessionID !== sessionId)
      return true;
    // When the notification target has a deviceId, it must also match the
    // purged device; otherwise a session-only match is sufficient.
    if (target.deviceId !== undefined && target.deviceId !== deviceId) return true;
    if (!item.readAt) removedUnreadCount += 1;
    return false;
  });
  const notificationHistoryChanged =
    retainedNotificationHistory.length !== notificationHistory.length;
  const adjustedUnreadCount = Math.max(
    0,
    normalizeUnreadCount(
      state.notificationUnreadCount,
      notificationHistory.length,
    ) - removedUnreadCount,
  );
  return {
    ...state,
    ...(selected ? { messages: [], selectedSessionId: "" } : {}),
    sessions: removeFromSessionLists(state.sessions),
    sessionsByProjectKey: Object.fromEntries(
      Object.entries(record(state.sessionsByProjectKey)).map(
        ([projectKey, sessions]) => [
          projectKey,
          projectKey.startsWith(prefix)
            ? removeFromSessionLists(sessions)
            : sessions,
        ],
      ),
    ),
    selectedSessionIdByProjectKey: Object.fromEntries(
      Object.entries(record(state.selectedSessionIdByProjectKey)).map(
        ([projectKey, selectedSession]) => [
          projectKey,
          projectKey.startsWith(prefix) && selectedSession === sessionId
            ? ""
            : selectedSession,
        ],
      ),
    ),
    sessionProjectIndex: removeSessionProjectIndex(state.sessionProjectIndex),
    messagesBySessionKey: removeKey(state.messagesBySessionKey),
    ...(state.piContextUsageBySessionKey !== undefined
      ? { piContextUsageBySessionKey: removeKey(state.piContextUsageBySessionKey) }
      : {}),
    messageSyncAnchorBySessionKey: removeKey(
      state.messageSyncAnchorBySessionKey,
    ),
    messageNextCursorBySessionKey: removeKey(
      state.messageNextCursorBySessionKey,
    ),
    todosBySessionKey: removeKey(state.todosBySessionKey),
    // Pi 直连路由表使用同一个 `${deviceId}:${sessionId}` 键（ADR-0097）。
    ...(state.piRoutingBySessionKey !== undefined
      ? { piRoutingBySessionKey: removeKey(state.piRoutingBySessionKey) }
      : {}),
    olderMessagesAvailableBySessionId: removeSessionId(
      state.olderMessagesAvailableBySessionId,
    ),
    selectedModelBySessionId: removeSessionId(
      state.selectedModelBySessionId,
    ),
    promptDraftBySessionId: removeSessionId(state.promptDraftBySessionId),
    promptAgentBySessionId: removeSessionId(state.promptAgentBySessionId),
    observedSessionActivityByKey: removeKey(state.observedSessionActivityByKey),
    recentIdleSessions: removeSessionId(state.recentIdleSessions),
    sessionRuntimeStatusByProjectKey: removeSessionIdFromMap(
      state.sessionRuntimeStatusByProjectKey,
    ),
    ...(state.piFallbackRuntimeStatusByProjectKey !== undefined
      ? { piFallbackRuntimeStatusByProjectKey: removeSessionIdFromMap(state.piFallbackRuntimeStatusByProjectKey) }
      : {}),
    mainSessionIDsByProjectKey: removeSessionIdFromMainIDs(
      state.mainSessionIDsByProjectKey,
    ),
    pendingTaskSessionIds: array(state.pendingTaskSessionIds).filter(
      (id) => typeof id !== "string" || id !== sessionId,
    ),
    pendingTaskSessions: removeSessionId(state.pendingTaskSessions),
    pendingPermissions: array(state.pendingPermissions).filter(
      (item) =>
        !isRecord(item) ||
        item.deviceId !== deviceId ||
        item.sessionID !== sessionId,
    ),
    pendingPiApprovals: array(state.pendingPiApprovals).filter(
      (item) =>
        !isRecord(item) ||
        item.deviceId !== deviceId ||
        item.sessionId !== sessionId,
    ),
    piApprovalCursors: removeCompositeSessionKey(state.piApprovalCursors),
    piApprovalRetiredEpochs: removeCompositeSessionKey(state.piApprovalRetiredEpochs),
    pendingQuestions: array(state.pendingQuestions).filter(
      (item) =>
        !isRecord(item) ||
        item.deviceId !== deviceId ||
        item.sessionID !== sessionId,
    ),
    ...(notificationHistoryChanged
      ? {
          notificationHistory: retainedNotificationHistory,
          notificationUnreadCount: adjustedUnreadCount,
        }
      : {}),
    inboxHistory: array(state.inboxHistory).filter((item) => {
      if (!isRecord(item) || !isRecord(item.item)) return true;
      return item.item.deviceId !== deviceId
        || (item.item.sessionID !== sessionId && item.item.sessionId !== sessionId);
    }),
    deferredInboxKeys: array(state.deferredInboxKeys).filter((key) => {
      if (typeof key !== "string") return true;
      const identity = deferredInteractionIdentity(key);
      return !identity || identity.deviceId !== deviceId || identity.sessionId !== sessionId;
    }),
  } as T;
}

export function sanitizePersistedState(
  value: string,
  deletedDeviceIds: Iterable<string>,
  deletedSessionKeys?: Iterable<string>,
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
  if (deletedSessionKeys) {
    for (const sessionKey of deletedSessionKeys) {
      const separator = sessionKey.indexOf(":");
      if (separator < 1) continue;
      state = purgeSessionState(
        state,
        sessionKey.slice(0, separator),
        sessionKey.slice(separator + 1),
      );
    }
  }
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

function indexedSessionId(key: string, deviceId: string): string {
  const prefix = `${encodeURIComponent(deviceId)}:`;
  if (!key.startsWith(prefix)) return key;
  try {
    return decodeURIComponent(key.slice(prefix.length));
  } catch {
    return "";
  }
}

function deferredInteractionIdentity(key: string): { deviceId: string; sessionId: string } | undefined {
  const parts = key.split(":");
  if (parts.length !== 6) return undefined;
  try {
    const deviceId = decodeURIComponent(parts[1]);
    const sessionId = decodeURIComponent(parts[3]);
    if (!deviceId || deviceId === "_" || !sessionId || sessionId === "_") return undefined;
    return { deviceId, sessionId };
  } catch {
    return undefined;
  }
}
