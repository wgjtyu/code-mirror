import { useRef, useState } from "react";
import {
  MessageBundle,
  ModelLimits,
  OpencodeProject,
  RequestError,
  Session,
  SessionPreference,
  Todo,
  isAbortError,
  listProjectSessionCatalog,
  logFrontend,
  opencode,
  opencodeWithMeta,
  updateSessionPreference,
} from "./api";
import { getCachedSessionMessages } from "./messageCacheDb";
import type { RefreshPendingPermissionsOptions } from "./usePendingInteractions";
import { useWebStore } from "./store";
import { normalizeSession, normalizeTodos } from "./opencodeEventParser";
import { SessionStatusType } from "./useOpencodeEvents";
import { displaySessions } from "./sessionFilters";
import {
  canonicalMessageOrder,
  mergeMessageDelta,
  rebaseMessageBundles,
} from "./messageReducers";
import { normalizeMessageBundles } from "./messageNormalization";
import {
  isMessageAnchorFound,
  messageRefreshQuery,
  nextMessageSyncAnchor,
  validatedMessageSyncAnchor,
} from "./messageSync";
import { sessionKey } from "./sessionKeys";
import { sortProjectsByActivity } from "./resourceMerging";

const MESSAGE_TAIL_LIMIT = 30;
const MESSAGE_PAGE_LIMIT = 30;
const SESSION_PAGE_LIMIT = 30;

type BusyAction = "loadSessions" | "loadMessages" | null;

type CachedMessageRestore = {
  baseline: MessageBundle[];
  messages: MessageBundle[];
};

type RefreshProjectsOptions = {
  force?: boolean;
  signal?: AbortSignal;
  throwOnError?: boolean;
};

export type LoadSessionsOptions = RefreshProjectsOptions & {
  activateSession?: boolean;
  deviceId?: string;
};

export function acceptsSessionPreferenceRevision(
  revisions: Map<string, number>,
  deviceId: string,
  projectId: string,
  revision: number,
) {
  const key = `${deviceId}:${projectId}`;
  if (revision <= (revisions.get(key) || 0)) return false;
  revisions.set(key, revision);
  return true;
}

export function useProjectSessions({
  activeProjectPath: activeDirectory,
  projectPath: projectPathInput,
  preserveMessagesScrollPosition,
  scrollMessagesToEnd,
  selectedDeviceId,
  selectedSessionId,
  projectResourceId,
  setBusyAction,
  setError,
  setMessagesLoading,
  setSessionStatus,
  refreshPendingPermissions,
  currentUserId,
}: {
  activeProjectPath: string;
  projectPath: string;
  preserveMessagesScrollPosition: () => void;
  scrollMessagesToEnd: () => void;
  selectedDeviceId: string;
  selectedSessionId: string;
  projectResourceId?: string;
  setBusyAction: (value: BusyAction) => void;
  setError: (value: string) => void;
  setMessagesLoading: (value: boolean) => void;
  setSessionStatus: (value: SessionStatusType) => void;
  refreshPendingPermissions: (
    options?: RefreshPendingPermissionsOptions,
  ) => Promise<boolean>;
  currentUserId?: string;
}) {
  const normalizedCurrentUserId = currentUserId || "";
  const projectsByDeviceId = useWebStore((state) => state.projectsByDeviceId);
  const setActiveProjectPath = useWebStore(
    (state) => state.setActiveProjectPath,
  );
  const setDeviceProjects = useWebStore((state) => state.setDeviceProjects);
  const setMessages = useWebStore((state) => state.setMessages);
  const setSessionMessageCache = useWebStore(
    (state) => state.setSessionMessageCache,
  );
  const setMessageSyncAnchor = useWebStore(
    (state) => state.setMessageSyncAnchor,
  );
  const setSessionMessageNextCursor = useWebStore(
    (state) => state.setSessionMessageNextCursor,
  );
  const setSessionTodos = useWebStore((state) => state.setSessionTodos);
  const setModelLimits = useWebStore((state) => state.setModelLimits);
  const setProjectPath = useWebStore((state) => state.setProjectPath);
  const setSelectedSessionId = useWebStore(
    (state) => state.setSelectedSessionId,
  );
  const bindSelectedSession = useWebStore((state) => state.bindSelectedSession);
  const bindProjectContext = useWebStore((state) => state.bindProjectContext);
  const setSessions = useWebStore((state) => state.setSessions);
  const setProjectSessionCache = useWebStore(
    (state) => state.setProjectSessionCache,
  );
  const setOlderMessagesAvailable = useWebStore(
    (state) => state.setOlderMessagesAvailable,
  );
  const rememberSessionProjects = useWebStore(
    (state) => state.rememberSessionProjects,
  );
  const [olderMessagesLoading, setOlderMessagesLoading] = useState(false);
  const [olderSessionsLoading, setOlderSessionsLoading] = useState(false);
  const [messagesRefreshing, setMessagesRefreshing] = useState(false);
  const [projectsRefreshing, setProjectsRefreshing] = useState(false);
  const [sessionsRefreshing, setSessionsRefreshing] = useState(false);
  const [hasOlderSessions, setHasOlderSessions] = useState(false);
  const [archivedSessions, setArchivedSessions] = useState<Session[]>([]);
  const [archivedCount, setArchivedCount] = useState(0);
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  const [archivedLoading, setArchivedLoading] = useState(false);
  const [hasOlderArchivedSessions, setHasOlderArchivedSessions] =
    useState(false);
  const [preferencePendingSessionIds, setPreferencePendingSessionIds] =
    useState<Set<string>>(new Set());
  const messageRequestIdRef = useRef(0);
  const sessionLoadRequestIdRef = useRef(0);
  const sessionLoadPendingRef = useRef(false);
  const sessionRevalidationRequestIdRef = useRef(0);
  const sessionRevalidationPendingRef = useRef(false);
  const olderMessagesRequestIdRef = useRef(0);
  const olderSessionsRequestIdRef = useRef(0);
  const activeNextCursorRef = useRef("");
  const archivedNextCursorRef = useRef("");
  const archivedIdentityRef = useRef("");
  const projectResourceIdentityRef = useRef("");
  const sessionPreferenceRevisionRef = useRef(new Map<string, number>());
  const sessionPreferenceMutationRef = useRef(new Map<string, number>());
  const sessionCatalogGenerationRef = useRef(0);
  const archivedRequestIdRef = useRef(0);
  const projectsRequestIdRef = useRef(0);
  const modelLimitsRequestIdRef = useRef(0);
  const todoRequestIdRef = useRef(0);
  const currentUserIdRef = useRef(currentUserId || "");
  currentUserIdRef.current = currentUserId || "";
  const selectedDeviceIdRef = useRef(selectedDeviceId);
  selectedDeviceIdRef.current = selectedDeviceId;
  const projectResourceIdRef = useRef(projectResourceId || "");
  projectResourceIdRef.current = projectResourceId || "";
  const refreshSessionPreferencesRef = useRef<typeof refreshSessionPreferences | undefined>(undefined);
  const pendingPreferenceRefreshRef = useRef<{ userId: string; deviceId: string; projectId: string; revision: number } | null>(null);
  const invalidateActivePagination = () => {
    ++olderSessionsRequestIdRef.current;
    setOlderSessionsLoading(false);
  };
  function recordCatalogRevision(catalog: { preferenceRevision: number }, deviceId?: string, projectId?: string, requestUserId = currentUserIdRef.current) {
    if (!deviceId || !projectId || !requestUserId || requestUserId !== currentUserIdRef.current || !Number.isFinite(catalog.preferenceRevision)) return;
    const key = `${requestUserId}:${deviceId}:${projectId}`;
    const current = sessionPreferenceRevisionRef.current.get(key) || 0;
    if (catalog.preferenceRevision > current) sessionPreferenceRevisionRef.current.set(key, catalog.preferenceRevision);
  }
  const olderMessagesAvailableBySessionId = useWebStore(
    (state) => state.olderMessagesAvailableBySessionId,
  );
  const messageNextCursorBySessionKey = useWebStore(
    (state) => state.messageNextCursorBySessionKey,
  );
  const currentMessages = useWebStore((state) => state.messages);
  const selectedSessionKey = sessionKey(selectedDeviceId, selectedSessionId);
  projectResourceIdentityRef.current = projectResourceId
    ? `${selectedDeviceId}:${projectResourceId}`
    : "";
  const hasOlderMessages =
    Boolean(messageNextCursorBySessionKey[selectedSessionKey]) ||
    (olderMessagesAvailableBySessionId[selectedSessionId] ??
      (currentMessages.length >= MESSAGE_TAIL_LIMIT &&
        currentMessages[0]?.info?.id !== undefined));

  const recentProjects = normalizeProjects(
    projectsByDeviceId[selectedDeviceId] || [],
  );

  async function refreshProjects(
    deviceId = selectedDeviceId,
    options: RefreshProjectsOptions = {},
  ) {
    if (!deviceId) return;
    const generation = ++projectsRequestIdRef.current;
    const signal = options.signal;
    if (signal?.aborted) return;
    const cachedProjects = options.force
      ? []
      : normalizeProjects(
          useWebStore.getState().projectsByDeviceId[deviceId] || [],
        );
    void logFrontend("info", "frontend projects cache checked", {
      cacheCount: cachedProjects.length,
      cacheHit: cachedProjects.length > 0,
      deviceID: deviceId,
      force: Boolean(options.force),
    });
    setProjectsRefreshing(true);
    try {
      const projects = await opencode<unknown>(
        deviceId,
        { method: "GET", path: "/project" },
        { signal },
      );
      if (generation !== projectsRequestIdRef.current) return;
      const nextProjects = sortProjectsByActivity(normalizeProjects(projects));
      setDeviceProjects(deviceId, nextProjects);
      void logFrontend("info", "frontend projects loaded", {
        count: nextProjects.length,
        deviceID: deviceId,
        projectIDs: nextProjects.map((project) => project.id),
        worktrees: nextProjects.map((project) => project.worktree),
      });
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) return;
      if (generation !== projectsRequestIdRef.current) return;
      void logFrontend("warn", "recent projects refresh failed", {
        deviceID: deviceId,
        error: errorMessage(err),
      });
      if (options.throwOnError) throw err;
    } finally {
      if (generation === projectsRequestIdRef.current) {
        setProjectsRefreshing(false);
      }
    }
  }

  async function loadSessions(
    pathOverride?: string,
    options: LoadSessionsOptions = {},
  ) {
    const requestDeviceId = options.deviceId || selectedDeviceId;
    if (!requestDeviceId) return;
    const requestDirectory = (pathOverride ?? projectPathInput).trim();
    const requestProjectResourceId = projectResourceId;
    if (!requestDirectory) return;
    const requestProjectIdentity = requestProjectResourceId
      ? `${requestDeviceId}:${requestProjectResourceId}`
      : "";
    // A stale preference follow-up must not restore its former project context.
    if (
      requestProjectIdentity &&
      projectResourceIdentityRef.current !== requestProjectIdentity
    )
      return;
    const archivedIdentity = projectResourceId ? `${requestDeviceId}:${projectResourceId}` : "";
    const archivedIdentityChanged = Boolean(archivedIdentity) && archivedIdentityRef.current !== archivedIdentity;
    if (archivedIdentityChanged) {
      archivedIdentityRef.current = archivedIdentity;
      setArchivedCount(0);
      setArchivedSessions([]);
      setArchivedExpanded(false);
      setHasOlderArchivedSessions(false);
      archivedNextCursorRef.current = "";
    }
    const signal = options.signal;
    const activateSession = options.activateSession !== false;
    if (signal?.aborted) return;
    const generation = ++sessionLoadRequestIdRef.current;
    sessionLoadPendingRef.current = true;
    ++sessionRevalidationRequestIdRef.current;
    sessionRevalidationPendingRef.current = false;
    ++olderSessionsRequestIdRef.current;
    setOlderSessionsLoading(false);
    const currentState = useWebStore.getState();
    if (
      currentState.selectedDeviceId !== requestDeviceId ||
      currentState.activeProjectPath !== requestDirectory
    ) {
      bindProjectContext(requestDeviceId, requestDirectory);
    }
    if (!activateSession) {
      bindSelectedSession(requestDeviceId, "");
      setMessages([]);
    }
    void refreshPendingPermissions({
      deviceId: requestDeviceId,
      projectPath: requestDirectory,
      reason: "project_open",
      signal,
    });
    if (pathOverride !== undefined) setProjectPath(requestDirectory);
    const key = projectKey(requestDeviceId, requestDirectory);
    const store = useWebStore.getState();
    const cachedSessions = options.force
      ? []
      : safeSessions(store.sessionsByProjectKey[key]);
    const cachedSelectedSessionId =
      store.selectedSessionIdByProjectKey[key] || "";
    const cachedHasOlderSessions =
      store.hasOlderSessionsByProjectKey[key] ??
      cachedSessions.length >= SESSION_PAGE_LIMIT;
    void logFrontend("info", "frontend project sessions cache checked", {
      cacheCount: cachedSessions.length,
      cacheHit: cachedSessions.length > 0,
      deviceID: requestDeviceId,
      force: Boolean(options.force),
      requestDirectory,
    });
    if (
      cachedSessions.length > 0 &&
      generation === sessionLoadRequestIdRef.current &&
      identityMatches(useWebStore.getState().selectedDeviceId, requestDeviceId)
    ) {
      const cachedSessionId = cachedSessions.some(
        (session) => session.id === cachedSelectedSessionId,
      )
        ? cachedSelectedSessionId
        : cachedSessions[0]?.id || "";
      rememberSessionProjects(cachedSessions, requestDirectory, requestDeviceId);
      setActiveProjectPath(requestDirectory);
      setSessions(cachedSessions);
      setHasOlderSessions(cachedHasOlderSessions);
      if (
        activateSession &&
        (!projectResourceId || cachedSessionId === selectedSessionId)
      ) {
        bindSelectedSession(requestDeviceId, cachedSessionId);
        setSessionStatus("unknown");
        const messageGeneration = messageRequestIdRef.current;
        void restoreCachedMessages(requestDeviceId, cachedSessionId).then(
          (cachedMessages) => {
            if (
              !isCurrentSessionLoad(
                generation,
                requestDeviceId,
                requestDirectory,
              cachedSessionId,
              signal,
              requestProjectIdentity,
              ) ||
              messageGeneration !== messageRequestIdRef.current
            )
              return;
            applyCachedMessages(
              requestDeviceId,
              cachedSessionId,
              cachedMessages,
            );
          },
        );
        void loadTodos(cachedSessionId, {
          deviceId: requestDeviceId,
          requestDirectory,
          signal,
        });
      }
      void logFrontend("info", "frontend project sessions cache restored", {
        count: cachedSessions.length,
        deviceID: requestDeviceId,
        hasOlderSessions: cachedHasOlderSessions,
        requestDirectory,
        selectedSessionID: cachedSessionId,
      });
    } else {
      setActiveProjectPath(requestDirectory);
      setSessions([]);
      if (!projectResourceId || !selectedSessionId) {
        setMessages([]);
        setSelectedSessionId("");
      }
      setHasOlderSessions(false);
    }
    if (cachedSessions.length === 0) setBusyAction("loadSessions");
    setSessionsRefreshing(true);
    setError("");
    void logFrontend("info", "frontend project sessions refresh started", {
      deviceID: requestDeviceId,
      requestID: generation,
      requestDirectory,
    });
    try {
      const catalog = requestProjectResourceId
        ? await listProjectSessionCatalog(
            requestProjectResourceId,
            requestDeviceId,
            "active",
            undefined,
            { signal },
          )
        : undefined;
      const data = catalog
        ? catalog.items
        : await opencode<Session[]>(
            requestDeviceId,
            {
              method: "GET",
              path: "/session",
              query: new URLSearchParams({
                directory: requestDirectory,
                cmLimit: String(SESSION_PAGE_LIMIT),
              }).toString(),
              projectPath: requestDirectory,
            },
            { signal },
          );
      if (
        !isCurrentSessionLoad(
          generation,
          requestDeviceId,
          requestDirectory,
          undefined,
          signal,
          requestProjectIdentity,
        ) ||
        currentUserIdRef.current !== normalizedCurrentUserId ||
        (catalog &&
          projectResourceIdentityRef.current !==
            `${requestDeviceId}:${requestProjectResourceId}`)
      )
        return;
      const nextSessions = catalog
        ? normalizeCatalogSessions(catalog.items)
        : normalizeSessions(data);
      void logFrontend("info", "frontend project sessions loaded", {
        deviceID: requestDeviceId,
        requestDirectory,
        rawSessionIDs: sessionIDsFromValue(data),
        normalizedSessionIDs: nextSessions.map((session) => session.id),
        count: nextSessions.length,
        hasOlderSessions: nextSessions.length >= SESSION_PAGE_LIMIT,
      });
      rememberSessionProjects(nextSessions, requestDirectory, requestDeviceId);
      const hasOlder = catalog
        ? Boolean(catalog.nextCursor)
        : nextSessions.length >= SESSION_PAGE_LIMIT;
      activeNextCursorRef.current = catalog?.nextCursor || "";
      if (catalog && typeof catalog.archivedCount === "number")
        setArchivedCount(catalog.archivedCount);
      const currentState = useWebStore.getState();
      const preferredSessionId =
        activateSession &&
        currentState.activeProjectPath === requestDirectory &&
        nextSessions.some(
          (session) => session.id === currentState.selectedSessionId,
        )
          ? currentState.selectedSessionId
          : cachedSelectedSessionId;
      const firstSessionId = nextSessions.some(
        (session) => session.id === preferredSessionId,
      )
        ? preferredSessionId
        : projectResourceId && currentState.selectedSessionId
          ? currentState.selectedSessionId
          : nextSessions[0]?.id || "";
      setProjectSessionCache(key, nextSessions, firstSessionId, hasOlder);
      if (
        !isCurrentSessionLoad(
          generation,
          requestDeviceId,
          requestDirectory,
          undefined,
          undefined,
          requestProjectIdentity,
        )
      )
        return;
      setActiveProjectPath(requestDirectory);
      setSessions(nextSessions);
      if (catalog) {
        ++sessionCatalogGenerationRef.current;
        invalidateActivePagination();
      }
      setHasOlderSessions(hasOlder);
      setSessionStatus("unknown");
      if (activateSession) {
        if (firstSessionId !== currentState.selectedSessionId) {
          setMessages([]);
        }
        if (firstSessionId) {
          setOlderMessagesAvailable(firstSessionId, false);
          bindSelectedSession(requestDeviceId, firstSessionId);
        }
      } else {
        bindSelectedSession(requestDeviceId, "");
        setMessages([]);
      }
      if (catalog && requestProjectResourceId && isCatalogRevisionNewer(catalog, requestDeviceId, requestProjectResourceId, normalizedCurrentUserId)) {
        let counterpartRefreshed = !archivedExpanded;
        if (archivedExpanded)
          await loadArchivedSessions({
            reset: true,
            recordRevision: false,
            onSuccess: () => {
              counterpartRefreshed = true;
            },
          });
        if (counterpartRefreshed && isCurrentCatalogIdentity(requestDeviceId, requestProjectResourceId, normalizedCurrentUserId))
          recordCatalogRevision(catalog, requestDeviceId, requestProjectResourceId, normalizedCurrentUserId);
      }
      setBusyAction(null);
      void refreshModelLimits(requestDirectory, {
        deviceId: requestDeviceId,
        signal,
      });
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) {
        void logFrontend("info", "frontend project sessions refresh aborted", {
          deviceID: requestDeviceId,
          requestID: generation,
          requestDirectory,
        });
        return;
      }
      if (generation !== sessionLoadRequestIdRef.current) return;
      if (options.throwOnError) throw err;
      setError(errorMessage(err));
    } finally {
      if (generation === sessionLoadRequestIdRef.current) {
        sessionLoadPendingRef.current = false;
        if (!sessionRevalidationPendingRef.current)
          setSessionsRefreshing(false);
        setBusyAction(null);
        const pendingPreference = pendingPreferenceRefreshRef.current;
        if (
          pendingPreference &&
          pendingPreference.userId === currentUserIdRef.current &&
          pendingPreference.deviceId === selectedDeviceIdRef.current &&
          pendingPreference.projectId === projectResourceIdRef.current
        ) {
          void refreshSessionPreferencesRef.current?.(
            pendingPreference.deviceId,
            pendingPreference.projectId,
            pendingPreference.revision,
          );
          if (pendingPreferenceRefreshRef.current === pendingPreference)
            pendingPreferenceRefreshRef.current = null;
        } else if (pendingPreference) {
          pendingPreferenceRefreshRef.current = null;
        }
      }
    }
  }

  async function revalidateSessions(
    requestDirectory: string,
    options: {
      deviceId?: string;
      preserveSessionId?: string;
      signal?: AbortSignal;
      onSuccess?: () => void;
      recordRevision?: boolean;
    } = {},
  ) {
    const requestDeviceId = options.deviceId || selectedDeviceId;
    if (!requestDeviceId || !requestDirectory) return;
    const signal = options.signal;
    if (signal?.aborted) return;
    if (sessionLoadPendingRef.current) return;
    if (projectResourceId) {
      const generation = ++sessionRevalidationRequestIdRef.current;
      const requestProjectResourceId = projectResourceId;
      setSessionsRefreshing(true);
      try {
        const catalog = await listProjectSessionCatalog(
          requestProjectResourceId,
          requestDeviceId,
          "active",
          undefined,
          { signal },
        );
        if (!isCurrentCatalogRequest(
          generation,
          requestDeviceId,
          requestDirectory,
          requestProjectResourceId,
          signal,
          normalizedCurrentUserId,
        ))
          return;
        const sessions = normalizeCatalogSessions(catalog.items);
        activeNextCursorRef.current = catalog.nextCursor || "";
        if (typeof catalog.archivedCount === "number")
          setArchivedCount(catalog.archivedCount);
        setSessions(sessions);
        ++sessionCatalogGenerationRef.current;
        invalidateActivePagination();
        setHasOlderSessions(Boolean(catalog.nextCursor));
        setProjectSessionCache(
          projectKey(requestDeviceId, requestDirectory),
          sessions,
          options.preserveSessionId || useWebStore.getState().selectedSessionId,
          Boolean(catalog.nextCursor),
        );
        if (options.recordRevision !== false && isCatalogRevisionNewer(catalog, requestDeviceId, requestProjectResourceId, normalizedCurrentUserId)) {
          let counterpartRefreshed = !archivedExpanded;
          if (archivedExpanded)
            await loadArchivedSessions({
              reset: true,
              recordRevision: false,
              onSuccess: () => {
                counterpartRefreshed = true;
              },
            });
          if (counterpartRefreshed && isCurrentCatalogIdentity(requestDeviceId, requestProjectResourceId, normalizedCurrentUserId))
            recordCatalogRevision(catalog, requestDeviceId, requestProjectResourceId, normalizedCurrentUserId);
        }
        options.onSuccess?.();
      } catch (err) {
        if (!isAbortError(err) && !signal?.aborted)
          void logFrontend(
            "warn",
            "frontend session catalog background refresh failed",
            {
              error: errorMessage(err),
            },
          );
      } finally {
        if (generation === sessionRevalidationRequestIdRef.current)
          setSessionsRefreshing(false);
      }
      return;
    }
    const generation = ++sessionRevalidationRequestIdRef.current;
    sessionRevalidationPendingRef.current = true;
    const key = projectKey(requestDeviceId, requestDirectory);
    void logFrontend("info", "frontend project sessions refresh started", {
      deviceID: requestDeviceId,
      requestID: generation,
      requestDirectory,
    });
    setSessionsRefreshing(true);
    try {
      const data = await opencode<Session[]>(
        requestDeviceId,
        {
          method: "GET",
          path: "/session",
          query: new URLSearchParams({
            directory: requestDirectory,
            cmLimit: String(SESSION_PAGE_LIMIT),
          }).toString(),
          projectPath: requestDirectory,
        },
        { signal },
      );
      if (
        !isCurrentSessionRevalidation(
          generation,
          requestDeviceId,
          requestDirectory,
          signal,
        )
      )
        return;
      const nextSessions = normalizeSessions(data);
      const hasOlder = nextSessions.length >= SESSION_PAGE_LIMIT;
      const currentState = useWebStore.getState();
      const cacheSelectedSessionId =
        options.preserveSessionId || currentState.selectedSessionId;
      void logFrontend("info", "frontend project sessions loaded", {
        deviceID: requestDeviceId,
        requestDirectory,
        rawSessionIDs: sessionIDsFromValue(data),
        normalizedSessionIDs: nextSessions.map((session) => session.id),
        count: nextSessions.length,
        hasOlderSessions: hasOlder,
      });
      rememberSessionProjects(nextSessions, requestDirectory, requestDeviceId);
      setProjectSessionCache(
        key,
        nextSessions,
        cacheSelectedSessionId,
        hasOlder,
      );
      if (
        !isCurrentSessionRevalidation(
          generation,
          requestDeviceId,
          requestDirectory,
          signal,
        )
      )
        return;
      void refreshModelLimits(requestDirectory, {
        deviceId: requestDeviceId,
        signal,
      });
      if (
        cacheSelectedSessionId &&
        !nextSessions.some((session) => session.id === cacheSelectedSessionId)
      )
        return;
      setSessions(nextSessions);
      setHasOlderSessions(hasOlder);
      options.onSuccess?.();
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) {
        void logFrontend("info", "frontend project sessions refresh aborted", {
          deviceID: requestDeviceId,
          requestID: generation,
          requestDirectory,
        });
        return;
      }
      if (generation !== sessionRevalidationRequestIdRef.current) return;
      void logFrontend(
        "warn",
        "frontend project sessions background refresh failed",
        {
          deviceID: requestDeviceId,
          requestID: generation,
          requestDirectory,
          error: errorMessage(err),
        },
      );
    } finally {
      if (generation === sessionRevalidationRequestIdRef.current) {
        sessionRevalidationPendingRef.current = false;
        if (!sessionLoadPendingRef.current) setSessionsRefreshing(false);
      }
    }
  }

  async function loadMoreSessions(
    options: { deviceId?: string; signal?: AbortSignal } = {},
  ) {
    const requestDeviceId = options.deviceId || selectedDeviceId;
    const requestDirectory = activeDirectory || projectPathInput.trim();
    const currentSessions = useWebStore.getState().sessions;
    const beforeSessionId =
      currentSessions[currentSessions.length - 1]?.id || "";
    if (
      !requestDeviceId ||
      !requestDirectory ||
      (!projectResourceId && !beforeSessionId) ||
      olderSessionsLoading ||
      !hasOlderSessions
    )
      return;
    const signal = options.signal;
    if (signal?.aborted) return;
    const generation = ++olderSessionsRequestIdRef.current;
    const query = new URLSearchParams({
      directory: requestDirectory,
      cmLimit: String(SESSION_PAGE_LIMIT),
      cmBefore: beforeSessionId,
    }).toString();
    void logFrontend("info", "frontend session load more triggered", {
      currentFirstSessionIDs: compactIDs(
        currentSessions.slice(0, 3).map((session) => session.id),
      ),
      currentLastSessionIDs: compactIDs(
        currentSessions.slice(-3).map((session) => session.id),
      ),
      deviceID: requestDeviceId,
      hasOlderSessions,
      olderSessionsLoading,
      query,
      requestDirectory,
      beforeSessionID: beforeSessionId,
      currentSessionCount: currentSessions.length,
    });
    setOlderSessionsLoading(true);
    setError("");
    try {
      const catalog = projectResourceId
        ? await listProjectSessionCatalog(
            projectResourceId,
            requestDeviceId,
            "active",
            activeNextCursorRef.current,
            { signal },
          )
        : undefined;
      const data = catalog
        ? catalog.items
        : await opencode<Session[]>(
            requestDeviceId,
            {
              method: "GET",
              path: "/session",
              query,
              projectPath: requestDirectory,
            },
            { signal },
          );
      if (
        !isCurrentPaginationRequest(
          generation,
          requestDeviceId,
          requestDirectory,
          signal,
          projectResourceId,
          normalizedCurrentUserId,
        )
      )
        return;
      const olderSessions = catalog
        ? normalizeCatalogSessions(catalog.items)
        : normalizeSessions(data);
      void logFrontend("info", "frontend session load more loaded", {
        deviceID: requestDeviceId,
        requestDirectory,
        beforeSessionID: beforeSessionId,
        returnedFirstSessionIDs: compactIDs(
          olderSessions.slice(0, 3).map((session) => session.id),
        ),
        returnedLastSessionIDs: compactIDs(
          olderSessions.slice(-3).map((session) => session.id),
        ),
        rawSessionIDs: sessionIDsFromValue(data),
        normalizedSessionIDs: olderSessions.map((session) => session.id),
        count: olderSessions.length,
        hasOlderSessions: olderSessions.length >= SESSION_PAGE_LIMIT,
      });
      rememberSessionProjects(olderSessions, requestDirectory, requestDeviceId);
      setSessions((current) => {
        const merged = appendUniqueSessions(current, olderSessions);
        const currentIDs = new Set(current.map((session) => session.id));
        const duplicateIDs = olderSessions
          .map((session) => session.id)
          .filter((id) => id && currentIDs.has(id));
        void logFrontend("info", "frontend session load more merged", {
          beforeSessionID: beforeSessionId,
          currentFirstSessionIDs: compactIDs(
            current.slice(0, 3).map((session) => session.id),
          ),
          currentLastSessionIDs: compactIDs(
            current.slice(-3).map((session) => session.id),
          ),
          currentSessionCount: current.length,
          deviceID: requestDeviceId,
          duplicateSessionCount: duplicateIDs.length,
          duplicateSessionIDs: duplicateIDs,
          mergedFirstSessionIDs: compactIDs(
            merged.slice(0, 3).map((session) => session.id),
          ),
          mergedLastSessionIDs: compactIDs(
            merged.slice(-3).map((session) => session.id),
          ),
          mergedSessionCount: merged.length,
          newSessionCount: olderSessions.length,
          requestDirectory,
        });
        return merged;
      });
      activeNextCursorRef.current = catalog?.nextCursor || "";
      setHasOlderSessions(
        catalog
          ? Boolean(catalog.nextCursor)
          : olderSessions.length >= SESSION_PAGE_LIMIT,
      );
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) return;
      if (generation !== olderSessionsRequestIdRef.current) return;
      if (
        projectResourceId &&
        err instanceof RequestError &&
        err.status === 409
      ) {
        activeNextCursorRef.current = "";
        await loadSessions(requestDirectory, {
          deviceId: requestDeviceId,
          signal,
        });
        return;
      }
      setError(errorMessage(err));
    } finally {
      if (generation === olderSessionsRequestIdRef.current) {
        setOlderSessionsLoading(false);
      }
    }
  }

  async function toggleArchived() {
    if (!projectResourceId) return;
    const nextExpanded = !archivedExpanded;
    setArchivedExpanded(nextExpanded);
    if (nextExpanded && archivedSessions.length === 0)
      await loadArchivedSessions();
  }

  async function loadArchivedSessions(
    options: { more?: boolean; reset?: boolean; onSuccess?: () => void; recordRevision?: boolean } = {},
  ) {
    if (
      !projectResourceId ||
      (archivedLoading && !options.reset) ||
      (options.more && !hasOlderArchivedSessions)
    )
      return;
    const generation = ++archivedRequestIdRef.current;
    const requestDeviceId = selectedDeviceId;
    const requestDirectory = activeDirectory || projectPathInput.trim();
    const requestProjectResourceId = projectResourceId;
    setArchivedLoading(true);
    try {
      const catalog = await listProjectSessionCatalog(
        requestProjectResourceId,
        requestDeviceId,
        "archived",
        options.more ? archivedNextCursorRef.current : undefined,
      );
      if (!isCurrentArchivedRequest(
        generation,
        requestDeviceId,
        requestDirectory,
        requestProjectResourceId,
        normalizedCurrentUserId,
      ))
        return;
      const next = normalizeCatalogSessions(catalog.items);
      archivedNextCursorRef.current = catalog.nextCursor || "";
      if (typeof catalog.archivedCount === "number")
        setArchivedCount(catalog.archivedCount);
      setHasOlderArchivedSessions(Boolean(catalog.nextCursor));
       setArchivedSessions((current) =>
         options.more ? appendUniqueSessions(current, next) : next,
       );
       ++sessionCatalogGenerationRef.current;
       options.onSuccess?.();
      if (options.recordRevision !== false && isCatalogRevisionNewer(catalog, requestDeviceId, requestProjectResourceId, normalizedCurrentUserId)) {
        let activeRefreshed = false;
        await revalidateSessions(requestDirectory, {
          deviceId: requestDeviceId,
          recordRevision: false,
          onSuccess: () => {
            activeRefreshed = true;
          },
        });
        if (activeRefreshed && isCurrentCatalogIdentity(requestDeviceId, requestProjectResourceId, normalizedCurrentUserId))
          recordCatalogRevision(catalog, requestDeviceId, requestProjectResourceId, normalizedCurrentUserId);
      }
    } catch (err) {
      if (
        generation === archivedRequestIdRef.current &&
        err instanceof RequestError &&
        err.status === 409 &&
        !options.reset
      ) {
        archivedNextCursorRef.current = "";
        setHasOlderArchivedSessions(false);
        await loadArchivedSessions({ reset: true });
        return;
      }
      if (generation === archivedRequestIdRef.current) setError(errorMessage(err));
    } finally {
      if (generation === archivedRequestIdRef.current) setArchivedLoading(false);
    }
  }

  async function setSessionPreference(
    session: Session,
    state: SessionPreference,
  ) {
    if (!projectResourceId || preferencePendingSessionIds.has(session.id))
      return;
    const mutationKey = `${selectedDeviceId}:${projectResourceId}:${session.id}`;
    const mutationGeneration =
      (sessionPreferenceMutationRef.current.get(mutationKey) || 0) + 1;
    sessionPreferenceMutationRef.current.set(mutationKey, mutationGeneration);
    const catalogGeneration = sessionCatalogGenerationRef.current;
    const projectIdentity = projectResourceIdentityRef.current;
    const activeBefore = useWebStore.getState().sessions;
    const archivedBefore = archivedSessions;
    const archivedCountBefore = archivedCount;
    const previous = activeBefore.find((item) => item.id === session.id) || archivedBefore.find((item) => item.id === session.id) || session;
    const wasArchived = previous.preferenceState === "archived";
    const nextSession = { ...previous, preferenceState: state };
    const archivedCountDelta =
      state === "archived" && !wasArchived ? 1 : wasArchived ? -1 : 0;
    setPreferencePendingSessionIds((current) =>
      new Set(current).add(session.id),
    );
    if (state === "archived") {
      setSessions((items) => items.filter((item) => item.id !== session.id));
      if (!wasArchived) setArchivedCount((count) => count + 1);
      if (archivedExpanded) setArchivedSessions((items) => insertSessionByActivity(items.filter((item) => item.id !== session.id), nextSession));
    } else if (state === "starred") {
      setSessions((items) => [
        nextSession,
        ...items.filter((item) => item.id !== session.id),
      ]);
      setArchivedSessions((items) =>
        items.filter((item) => item.id !== session.id),
      );
      if (wasArchived) setArchivedCount((count) => Math.max(0, count - 1));
    } else {
      setArchivedSessions((items) =>
        items.filter((item) => item.id !== session.id),
      );
      setSessions((items) => {
        const withoutSession = items.filter((item) => item.id !== session.id);
        return wasArchived ? insertSessionByActivity(withoutSession, nextSession) : [...withoutSession, nextSession];
      });
      if (wasArchived) setArchivedCount((count) => Math.max(0, count - 1));
    }
    try {
      try {
        await updateSessionPreference(session.id, selectedDeviceId, state);
      } catch (err) {
        const canRollback =
          projectIdentity === projectResourceIdentityRef.current &&
          catalogGeneration === sessionCatalogGenerationRef.current &&
          mutationGeneration === sessionPreferenceMutationRef.current.get(mutationKey);
        if (canRollback) {
          setSessions((items) =>
            state === "archived"
              ? previous.preferenceState === "archived" || items.some((item) => item.id === session.id)
                ? items
                : insertSessionByActivity(items, previous)
              : items.map((item) =>
                  item.id === session.id && item.preferenceState === state
                    ? previous
                    : item,
                ),
          );
          setArchivedSessions((items) => {
            if (state === "archived")
              return items.map((item) =>
                item.id === session.id && item.preferenceState === state
                  ? previous
                  : item,
              );
            return wasArchived && !items.some((item) => item.id === session.id)
              ? insertSessionByActivity(items, previous)
              : items.filter(
                  (item) =>
                    item.id !== session.id || item.preferenceState !== state,
                );
          });
          if (archivedCountDelta)
            setArchivedCount((count) =>
              count === archivedCountBefore + archivedCountDelta
                ? archivedCountBefore
                : count,
            );
        }
        setError(errorMessage(err));
        return;
      }
      try {
        await loadSessions(undefined, {
          deviceId: selectedDeviceId,
          activateSession: true,
          throwOnError: true,
        });
        if (archivedExpanded) await loadArchivedSessions();
      } catch (err) {
        void logFrontend("warn", "session preference catalog refresh failed", {
          error: errorMessage(err),
          sessionID: session.id,
        });
      }
    } finally {
      setPreferencePendingSessionIds((current) => {
        const next = new Set(current);
        next.delete(session.id);
        return next;
      });
    }
  }

  async function refreshSessionPreferences(
    deviceId: string,
    projectId: string,
    revision: number,
  ) {
    if (
      !projectResourceId ||
      deviceId !== selectedDeviceId ||
      projectId !== projectResourceId ||
      !Number.isFinite(revision)
    )
      return;
    const revisionKey = `${normalizedCurrentUserId}:${deviceId}:${projectId}`;
    if (revision <= (sessionPreferenceRevisionRef.current.get(revisionKey) || 0))
      return;
    const directory = activeDirectory || projectPathInput.trim();
    if (!directory) return;
    if (sessionLoadPendingRef.current) {
      const pending = pendingPreferenceRefreshRef.current;
      if (
        !pending ||
        pending.userId !== normalizedCurrentUserId ||
        pending.deviceId !== deviceId ||
        pending.projectId !== projectId ||
        revision > pending.revision
      )
        pendingPreferenceRefreshRef.current = {
          userId: normalizedCurrentUserId,
          deviceId,
          projectId,
          revision,
        };
      return;
    }
    let activeRefreshed = false;
    await revalidateSessions(directory, {
      deviceId,
      recordRevision: false,
      onSuccess: () => {
        activeRefreshed = true;
      },
    });
    if (
      deviceId !== useWebStore.getState().selectedDeviceId ||
      currentUserIdRef.current !== normalizedCurrentUserId ||
      projectId !== projectResourceId ||
      projectResourceIdentityRef.current !== `${deviceId}:${projectId}`
    )
      return;
    let archivedRefreshed = !archivedExpanded;
    if (archivedExpanded)
      await loadArchivedSessions({
        reset: true,
        recordRevision: false,
        onSuccess: () => {
          archivedRefreshed = true;
        },
      });
    if (
      deviceId === useWebStore.getState().selectedDeviceId &&
      currentUserIdRef.current === normalizedCurrentUserId &&
      projectId === projectResourceId &&
      activeRefreshed &&
      archivedRefreshed &&
      revision > (sessionPreferenceRevisionRef.current.get(revisionKey) || 0)
    )
      sessionPreferenceRevisionRef.current.set(revisionKey, Math.max(revision, sessionPreferenceRevisionRef.current.get(revisionKey) || 0));
  }
  refreshSessionPreferencesRef.current = refreshSessionPreferences;

  async function refreshModelLimits(
    requestDirectory = activeDirectory || projectPathInput.trim(),
    options: { deviceId?: string; signal?: AbortSignal } = {},
  ) {
    const requestDeviceId = options.deviceId || selectedDeviceId;
    if (!requestDeviceId || !requestDirectory) return;
    const generation = ++modelLimitsRequestIdRef.current;
    const signal = options.signal;
    if (signal?.aborted) return;
    void logFrontend("info", "model limits refresh started", {
      deviceID: requestDeviceId,
      requestDirectory,
      selectedSessionID: selectedSessionId,
    });
    try {
      const limits = await opencode<ModelLimits>(
        requestDeviceId,
        {
          method: "GET",
          path: "/cm/model-limits",
          projectPath: requestDirectory,
        },
        { signal },
      );
      if (generation !== modelLimitsRequestIdRef.current) return;
      const currentState = useWebStore.getState();
      if (
        !identityMatches(currentState.selectedDeviceId, requestDeviceId) ||
        (requestDirectory &&
          !identityMatches(currentState.activeProjectPath, requestDirectory))
      )
        return;
      setModelLimits(limits || {});
      void logFrontend("info", "model limits refresh loaded", {
        deviceID: requestDeviceId,
        requestDirectory,
        modelLimitCount: Object.keys(limits || {}).length,
        selectedSessionID: selectedSessionId,
      });
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) return;
      if (generation !== modelLimitsRequestIdRef.current) return;
      void logFrontend("warn", "model limits refresh failed", {
        deviceID: requestDeviceId,
        requestDirectory,
        selectedSessionID: selectedSessionId,
        error: errorMessage(err),
      });
    }
  }

  function restoreMemoryMessages(deviceId: string, sessionId: string) {
    return safeMessages(
      useWebStore.getState().messagesBySessionKey[
        sessionKey(deviceId, sessionId)
      ],
    );
  }

  async function restoreCachedMessages(deviceId: string, sessionId: string) {
    return (await restoreCachedMessageState(deviceId, sessionId)).messages;
  }

  async function restoreCachedMessageState(
    deviceId: string,
    sessionId: string,
  ): Promise<CachedMessageRestore> {
    if (!deviceId || !sessionId) {
      return { baseline: [], messages: [] };
    }
    const key = sessionKey(deviceId, sessionId);
    const initialState = useWebStore.getState();
    if (
      Object.prototype.hasOwnProperty.call(
        initialState.messagesBySessionKey,
        key,
      )
    ) {
      const runtimeMessages = safeMessages(
        initialState.messagesBySessionKey[key],
      );
      return { baseline: runtimeMessages, messages: runtimeMessages };
    }
    const diskMessages = safeMessages(await getCachedSessionMessages(key));
    const latestState = useWebStore.getState();
    if (
      Object.prototype.hasOwnProperty.call(
        latestState.messagesBySessionKey,
        key,
      )
    ) {
      const runtimeMessages = safeMessages(
        latestState.messagesBySessionKey[key],
      );
      return {
        baseline: diskMessages,
        messages: mergeMessageDelta(runtimeMessages, diskMessages),
      };
    }
    return { baseline: diskMessages, messages: diskMessages };
  }

  type LoadMessagesOptions = {
    deviceId?: string;
    requestDirectory?: string;
    silent?: boolean;
    scrollToEnd?: boolean;
    force?: boolean;
    signal?: AbortSignal;
  };
  type RealtimeSnapshotBoundary = { epoch: string; sequence: number };
  function loadMessages(sessionId: string | undefined, options: LoadMessagesOptions & { realtimeSnapshot: true }): Promise<RealtimeSnapshotBoundary>;
  function loadMessages(sessionId?: string, options?: LoadMessagesOptions): Promise<void>;
  async function loadMessages(
    sessionId = selectedSessionId,
    options: LoadMessagesOptions & {
      realtimeSnapshot?: boolean;
    } = {},
  ): Promise<RealtimeSnapshotBoundary | void> {
    const requestDeviceId = options.deviceId || selectedDeviceId;
    if (!requestDeviceId || !sessionId) return;
    const requestDirectory =
      options.requestDirectory || activeDirectory || projectPathInput.trim();
    const generation = ++messageRequestIdRef.current;
    const signal = options.signal;
    if (signal?.aborted) return;
    void logFrontend("info", "frontend session messages load started", {
      activeProjectPath: useWebStore.getState().activeProjectPath,
      deviceID: requestDeviceId,
      force: Boolean(options.force),
      requestDirectory,
      selectedSessionID: useWebStore.getState().selectedSessionId,
      sessionID: sessionId,
      silent: Boolean(options.silent),
    });
    rememberSelectedSessionForProject(
      requestDeviceId,
      requestDirectory,
      sessionId,
    );
    const initialState = useWebStore.getState();
    const exactActive =
      initialState.selectedDeviceId === requestDeviceId &&
      initialState.selectedSessionId === sessionId;
    bindSelectedSession(requestDeviceId, sessionId);
    const memoryMessages =
      exactActive && initialState.messages.length > 0
        ? safeMessages(initialState.messages)
        : restoreMemoryMessages(requestDeviceId, sessionId);
    const cachedRestore =
      memoryMessages.length > 0
        ? { baseline: memoryMessages, messages: memoryMessages }
        : await restoreCachedMessageState(requestDeviceId, sessionId);
    const cachedMessages = cachedRestore.messages;
    if (
      !isCurrentMessageRequest(
        generation,
        requestDeviceId,
        requestDirectory,
        sessionId,
        signal,
      )
    )
      return;
    const hadCache = cachedMessages.length > 0;
    if (
      exactActive &&
      memoryMessages.length === 0 &&
      cachedMessages.length > 0
    ) {
      setSessionMessageCache(
        sessionKey(requestDeviceId, sessionId),
        cachedMessages,
      );
      setMessages(cachedMessages);
    } else if (exactActive) setMessages(cachedMessages);
    else applyCachedMessages(requestDeviceId, sessionId, cachedMessages);
    const key = sessionKey(requestDeviceId, sessionId);
    const storedAnchor =
      useWebStore.getState().messageSyncAnchorBySessionKey[key] || "";
    const requestAnchor = validatedMessageSyncAnchor(
      storedAnchor,
      cachedMessages,
    );
    if (storedAnchor && !requestAnchor) setMessageSyncAnchor(key, "");
    const query = messageRefreshQuery(requestAnchor, MESSAGE_TAIL_LIMIT);
    void logFrontend("info", "frontend session messages cache restored", {
      cacheCount: cachedMessages.length,
      cacheHit: hadCache,
      cacheLastMessageID: lastMessageID(cachedMessages),
      cacheLastRole: lastMessageRole(cachedMessages),
      deviceID: requestDeviceId,
      requestDirectory,
      requestAnchor,
      sessionID: sessionId,
    });
    void loadTodos(sessionId, {
      deviceId: requestDeviceId,
      requestDirectory,
      signal,
    });
    const isSilent = Boolean(options.silent);
    const shouldShowMessageLoading = !isSilent && !hadCache;
    setMessagesLoading(shouldShowMessageLoading);
    if (!isSilent) setMessagesRefreshing(true);
    if (shouldShowMessageLoading) {
      setBusyAction("loadMessages");
      setError("");
    }
    try {
      const result = await opencodeWithMeta<MessageBundle[]>(
        requestDeviceId,
        {
          method: "GET",
          path: `/session/${sessionId}/message`,
          query,
          projectPath: requestDirectory,
          headers: options.realtimeSnapshot ? { "X-Code-Mirror-Realtime-Snapshot": "true" } : undefined,
        },
        { signal },
      );
      if (
        !isCurrentMessageRequest(
          generation,
          requestDeviceId,
          requestDirectory,
          sessionId,
          signal,
        )
      )
        return;
      const data = result.body;
      if (!Array.isArray(data)) {
        void logFrontend("warn", "message response was not an array", {
          deviceID: requestDeviceId,
          sessionID: sessionId,
          responseType: data === null ? "null" : typeof data,
        });
      }
      const nextMessages = normalizeMessageBundles(data);
      const currentState = useWebStore.getState();
      const exactActive =
        currentState.selectedDeviceId === requestDeviceId &&
        currentState.selectedSessionId === sessionId;
      const currentMessages = exactActive
        ? currentState.messages
        : safeMessages(currentState.messagesBySessionKey[key]);
      void logFrontend("info", "frontend session messages loaded", {
        currentActiveProjectPath: currentState.activeProjectPath,
        currentSelectedSessionID: currentState.selectedSessionId,
        deviceID: requestDeviceId,
        requestDirectory,
        returnedCount: nextMessages.length,
        returnedFirstMessageID: firstMessageID(nextMessages),
        returnedLastMessageID: lastMessageID(nextMessages),
        returnedLastRole: lastMessageRole(nextMessages),
        sessionID: sessionId,
      });
      const anchorFound = isMessageAnchorFound(result.headers);
      const nextAnchor = nextMessageSyncAnchor(
        requestAnchor,
        nextMessages,
        anchorFound,
      );
      setMessageSyncAnchor(key, nextAnchor);
      const mergedMessages = anchorFound
        ? mergeMessageDelta(currentMessages, nextMessages)
        : rebaseMessageBundles(
            currentMessages,
            nextMessages,
            cachedRestore.baseline,
          );
      void logFrontend("info", "frontend session messages merged", {
        currentCount: currentMessages.length,
        currentLastMessageID: lastMessageID(currentMessages),
        currentLastRole: lastMessageRole(currentMessages),
        deviceID: requestDeviceId,
        mergedCount: mergedMessages.length,
        mergedLastMessageID: lastMessageID(mergedMessages),
        mergedLastRole: lastMessageRole(mergedMessages),
        nextAnchor,
        requestAnchor,
        requestDirectory,
        returnedCount: nextMessages.length,
        returnedLastMessageID: lastMessageID(nextMessages),
        returnedLastRole: lastMessageRole(nextMessages),
        sessionID: sessionId,
      });
      const nextCursor = nextMessageCursor(result.headers);
      void logFrontend("info", "frontend session messages cursor saved", {
        deviceID: requestDeviceId,
        hasNextCursor: Boolean(nextCursor),
        nextCursor,
        requestDirectory,
        sessionID: sessionId,
      });
      setSessionMessageCache(key, mergedMessages);
      if (!anchorFound) setSessionMessageNextCursor(key, nextCursor);
      if (
        !identityMatches(currentState.selectedDeviceId, requestDeviceId) ||
        !identityMatches(currentState.selectedSessionId, sessionId) ||
        (requestDirectory &&
          !identityMatches(currentState.activeProjectPath, requestDirectory))
      ) {
        void logFrontend("info", "frontend session messages load ignored", {
          currentActiveProjectPath: currentState.activeProjectPath,
          currentSelectedSessionID: currentState.selectedSessionId,
          deviceID: requestDeviceId,
          reason:
            currentState.selectedSessionId !== sessionId
              ? "session_changed"
              : "project_changed",
          requestDirectory,
          sessionID: sessionId,
        });
        return;
      }
      setMessages(mergedMessages);
      if (!anchorFound)
        setOlderMessagesAvailable(
          sessionId,
          Boolean(nextCursor) || nextMessages.length >= MESSAGE_TAIL_LIMIT,
        );
      setSessionStatus("unknown");
      void logFrontend("info", "frontend session messages applied", {
        deviceID: requestDeviceId,
        messageCount: mergedMessages.length,
        lastMessageID: lastMessageID(mergedMessages),
        lastRole: lastMessageRole(mergedMessages),
        requestDirectory,
        sessionID: sessionId,
      });
       if (options.scrollToEnd !== false) scrollMessagesToEnd();
       if (options.realtimeSnapshot) return realtimeSnapshotBoundary(result.headers);
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) return;
      if (generation !== messageRequestIdRef.current) return;
      void logFrontend("warn", "frontend session messages load failed", {
        deviceID: requestDeviceId,
        error: errorMessage(err),
        requestDirectory,
        sessionID: sessionId,
      });
      if (!isSilent) setError(errorMessage(err));
    } finally {
      if (generation === messageRequestIdRef.current) {
        setMessagesRefreshing(false);
        setMessagesLoading(false);
        if (shouldShowMessageLoading) setBusyAction(null);
      }
    }
  }

  async function loadOlderMessages(
    sessionId = selectedSessionId,
    options: {
      deviceId?: string;
      requestDirectory?: string;
      signal?: AbortSignal;
    } = {},
  ) {
    const requestDeviceId = options.deviceId || selectedDeviceId;
    const initialState = useWebStore.getState();
    const requestSessionKey = sessionKey(requestDeviceId, sessionId);
    const exactActive =
      initialState.selectedDeviceId === requestDeviceId &&
      initialState.selectedSessionId === sessionId;
    const currentMessages = exactActive
      ? initialState.messages
      : safeMessages(initialState.messagesBySessionKey[requestSessionKey]);
    const cursor =
      useWebStore.getState().messageNextCursorBySessionKey[requestSessionKey] ||
      "";
    const oldestMessageId = currentMessages[0]?.info?.id || "";
    if (
      !requestDeviceId ||
      !sessionId ||
      !oldestMessageId ||
      olderMessagesLoading ||
      !hasOlderMessages
    )
      return;
    const signal = options.signal;
    if (signal?.aborted) return;
    const generation = ++olderMessagesRequestIdRef.current;
    setOlderMessagesLoading(true);
    setError("");
    try {
      const query = cursor
        ? new URLSearchParams({
            cmLimit: String(MESSAGE_PAGE_LIMIT),
            cmCursor: cursor,
          }).toString()
        : new URLSearchParams({
            cmLimit: String(MESSAGE_PAGE_LIMIT),
            cmBefore: oldestMessageId,
            cmWindow: String(currentMessages.length + MESSAGE_PAGE_LIMIT),
          }).toString();
      void logFrontend("info", "frontend older messages request prepared", {
        currentCount: currentMessages.length,
        deviceID: requestDeviceId,
        hasCursor: Boolean(cursor),
        oldestMessageID: oldestMessageId,
        query,
        sessionID: sessionId,
        usedFallback: !cursor,
      });
      const result = await opencodeWithMeta<MessageBundle[]>(
        requestDeviceId,
        {
          method: "GET",
          path: `/session/${sessionId}/message`,
          query,
          projectPath:
            options.requestDirectory ||
            activeDirectory ||
            projectPathInput.trim(),
        },
        { signal },
      );
      const currentState = useWebStore.getState();
      if (
        generation !== olderMessagesRequestIdRef.current ||
        signal?.aborted ||
        !identityMatches(currentState.selectedDeviceId, requestDeviceId) ||
        !identityMatches(currentState.selectedSessionId, sessionId)
      )
        return;
      const data = result.body;
      if (!Array.isArray(data)) {
        void logFrontend("warn", "older message response was not an array", {
          deviceID: requestDeviceId,
          sessionID: sessionId,
          beforeMessageID: oldestMessageId,
          responseType: data === null ? "null" : typeof data,
        });
      }
      const olderMessages = normalizeMessageBundles(data);
      const key = requestSessionKey;
      const active =
        currentState.selectedDeviceId === requestDeviceId &&
        currentState.selectedSessionId === sessionId;
      const existingMessages = active
        ? currentState.messages
        : safeMessages(currentState.messagesBySessionKey[key]);
      const mergedMessages = prependUniqueMessages(
        olderMessages,
        existingMessages,
      );
      const nextCursor = nextMessageCursor(result.headers);
      void logFrontend("info", "frontend older messages cursor saved", {
        deviceID: requestDeviceId,
        hasNextCursor: Boolean(nextCursor),
        nextCursor,
        returnedCount: olderMessages.length,
        sessionID: sessionId,
        usedFallback: !cursor,
      });
      preserveMessagesScrollPosition();
      setSessionMessageCache(key, mergedMessages);
      setMessages(mergedMessages);
      setSessionMessageNextCursor(key, nextCursor);
      setOlderMessagesAvailable(
        sessionId,
        Boolean(nextCursor) ||
          (!cursor && olderMessages.length >= MESSAGE_PAGE_LIMIT),
      );
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) return;
      if (generation !== olderMessagesRequestIdRef.current) return;
      setError(errorMessage(err));
    } finally {
      if (generation === olderMessagesRequestIdRef.current) {
        setOlderMessagesLoading(false);
      }
    }
  }

  async function loadTodos(
    sessionId: string,
    options: {
      deviceId?: string;
      requestDirectory?: string;
      signal?: AbortSignal;
    } = {},
  ) {
    const requestDeviceId = options.deviceId || selectedDeviceId;
    if (!requestDeviceId || !sessionId) return;
    const requestDirectory =
      options.requestDirectory || activeDirectory || projectPathInput.trim();
    const signal = options.signal;
    if (signal?.aborted) return;
    const generation = ++todoRequestIdRef.current;
    try {
      const data = await opencode<Todo[]>(
        requestDeviceId,
        {
          method: "GET",
          path: `/session/${sessionId}/todo`,
          projectPath: requestDirectory,
        },
        { signal },
      );
      const currentState = useWebStore.getState();
      if (
        generation !== todoRequestIdRef.current ||
        signal?.aborted ||
        !identityMatches(currentState.selectedDeviceId, requestDeviceId) ||
        !identityMatches(currentState.activeProjectPath, requestDirectory) ||
        !identityMatches(currentState.selectedSessionId, sessionId)
      )
        return;
      setSessionTodos(
        sessionKey(requestDeviceId, sessionId),
        normalizeTodos(data),
      );
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) return;
      void logFrontend("warn", "todo refresh failed", {
        deviceID: requestDeviceId,
        sessionID: sessionId,
        error: errorMessage(err),
      });
    }
  }

  return {
    hasOlderMessages,
    loadMessages,
    loadMoreSessions,
    loadOlderMessages,
    messagesRefreshing,
    loadSessions,
    hasOlderSessions,
    archivedCount,
    archivedSessions,
    archivedExpanded,
    archivedLoading,
    hasOlderArchivedSessions,
    loadMoreArchivedSessions: () => loadArchivedSessions({ more: true }),
    toggleArchived,
    setSessionPreference,
    preferencePendingSessionIds,
    olderMessagesLoading,
    olderSessionsLoading,
    projectsRefreshing,
    recentProjects,
    refreshModelLimits,
    refreshSessionPreferences,
    refreshProjects,
    revalidateSessions,
    sessionsRefreshing,
  };

  function isCurrentSessionLoad(
    generation: number,
    deviceId: string,
    directory: string,
    sessionId?: string,
    signal?: AbortSignal,
    projectIdentity = "",
  ) {
    const state = useWebStore.getState();
    return (
      generation === sessionLoadRequestIdRef.current &&
      !signal?.aborted &&
      identityMatches(state.selectedDeviceId, deviceId) &&
      (!sessionId || identityMatches(state.selectedSessionId, sessionId)) &&
      (!directory || identityMatches(state.activeProjectPath, directory)) &&
      (!projectIdentity || projectResourceIdentityRef.current === projectIdentity)
    );
  }

  function isCurrentSessionRevalidation(
    generation: number,
    deviceId: string,
    directory: string,
    signal?: AbortSignal,
  ) {
    const state = useWebStore.getState();
    return (
      generation === sessionRevalidationRequestIdRef.current &&
      !sessionLoadPendingRef.current &&
      !signal?.aborted &&
      identityMatches(state.selectedDeviceId, deviceId) &&
      identityMatches(state.activeProjectPath, directory)
    );
  }

  function isCurrentCatalogRequest(
    generation: number,
    deviceId: string,
    directory: string,
    projectId: string,
    signal?: AbortSignal,
    requestUserId = "",
  ) {
    return (
      generation === sessionRevalidationRequestIdRef.current &&
      !signal?.aborted &&
      (!requestUserId || currentUserIdRef.current === requestUserId) &&
      identityMatches(useWebStore.getState().selectedDeviceId, deviceId) &&
      identityMatches(useWebStore.getState().activeProjectPath, directory) &&
      projectResourceIdentityRef.current === `${deviceId}:${projectId}`
    );
  }

  function isCurrentArchivedRequest(
    generation: number,
    deviceId: string,
    directory: string,
    projectId: string,
    requestUserId = "",
  ) {
    return (
      generation === archivedRequestIdRef.current &&
      (!requestUserId || currentUserIdRef.current === requestUserId) &&
      identityMatches(useWebStore.getState().selectedDeviceId, deviceId) &&
      identityMatches(useWebStore.getState().activeProjectPath, directory) &&
      projectResourceIdentityRef.current === `${deviceId}:${projectId}`
    );
  }

  function isCurrentCatalogIdentity(
    deviceId: string,
    projectId: string,
    requestUserId: string,
  ) {
    return (
      currentUserIdRef.current === requestUserId &&
      useWebStore.getState().selectedDeviceId === deviceId &&
      projectResourceIdentityRef.current === `${deviceId}:${projectId}`
    );
  }

  function isCatalogRevisionNewer(
    catalog: { preferenceRevision: number },
    deviceId: string,
    projectId: string,
    requestUserId: string,
  ) {
    if (!isCurrentCatalogIdentity(deviceId, projectId, requestUserId)) return false;
    const key = `${requestUserId}:${deviceId}:${projectId}`;
    return catalog.preferenceRevision > (sessionPreferenceRevisionRef.current.get(key) || 0);
  }

  function isCurrentMessageRequest(
    generation: number,
    deviceId: string,
    directory: string,
    sessionId: string,
    signal?: AbortSignal,
  ) {
    return (
      generation === messageRequestIdRef.current &&
      !signal?.aborted &&
      identityMatches(useWebStore.getState().selectedDeviceId, deviceId) &&
      identityMatches(useWebStore.getState().selectedSessionId, sessionId) &&
      identityMatches(useWebStore.getState().activeProjectPath, directory)
    );
  }

  function isCurrentPaginationRequest(
    generation: number,
    deviceId: string,
    directory: string,
    signal?: AbortSignal,
    projectId?: string,
    requestUserId = "",
  ) {
    const state = useWebStore.getState();
    return (
      generation === olderSessionsRequestIdRef.current &&
      !signal?.aborted &&
      (!requestUserId || currentUserIdRef.current === requestUserId) &&
      identityMatches(state.selectedDeviceId, deviceId) &&
      identityMatches(state.activeProjectPath, directory) &&
      (!projectId || projectResourceIdentityRef.current === `${deviceId}:${projectId}`)
    );
  }

  function applyCachedMessages(
    deviceId: string,
    sessionId: string,
    messages: MessageBundle[],
  ) {
    const key = sessionKey(deviceId, sessionId);
    const state = useWebStore.getState();
    setSessionMessageCache(key, messages);
    if (
      state.selectedDeviceId === deviceId &&
      state.selectedSessionId === sessionId
    ) {
      setMessages(messages);
      setOlderMessagesAvailable(
        sessionId,
        messages.length >= MESSAGE_TAIL_LIMIT,
      );
    }
  }
}

function appendUniqueSessions(
  currentSessions: Session[],
  nextSessions: Session[],
) {
  const seen = new Set(currentSessions.map((session) => session.id));
  return [
    ...currentSessions,
    ...nextSessions.filter((session) => session.id && !seen.has(session.id)),
  ];
}

function insertSessionByActivity(sessions: Session[], session: Session) {
  return [...sessions, session].sort(
    (left, right) =>
      (right.lastActivityTime || 0) - (left.lastActivityTime || 0) ||
      left.id.localeCompare(right.id),
  );
}

function projectKey(deviceId: string, projectPath: string) {
  return `${deviceId}:${projectPath}`;
}

function safeSessions(value: Session[] | undefined) {
  return Array.isArray(value) ? value : [];
}

function safeMessages(value: MessageBundle[] | undefined) {
  return Array.isArray(value) ? value : [];
}

function rememberSelectedSessionForProject(
  deviceId: string,
  projectPath: string,
  sessionId: string,
) {
  if (!deviceId || !projectPath || !sessionId) return;
  const store = useWebStore.getState();
  const sessions = safeSessions(store.sessions);
  if (
    (store.activeProjectPath && store.activeProjectPath !== projectPath) ||
    sessions.length === 0 ||
    !sessions.some((session) => session.id === sessionId)
  )
    return;
  const key = projectKey(deviceId, projectPath);
  const hasOlder =
    store.hasOlderSessionsByProjectKey[key] ??
    sessions.length >= SESSION_PAGE_LIMIT;
  store.setProjectSessionCache(key, sessions, sessionId, hasOlder);
}

function prependUniqueMessages(
  olderMessages: MessageBundle[],
  currentMessages: MessageBundle[],
) {
  const seen = new Set(currentMessages.map((message) => message.info.id));
  return [
    ...olderMessages.filter((message) => !seen.has(message.info.id)),
    ...currentMessages,
  ];
}

function nextMessageCursor(headers: Record<string, string>) {
  return headers["X-Next-Cursor"] || headers["x-next-cursor"] || "";
}

function realtimeSnapshotBoundary(headers: Record<string, string>) {
  const epoch = headers["X-Code-Mirror-Event-Epoch"] || headers["x-code-mirror-event-epoch"];
  const rawSequence = headers["X-Code-Mirror-Event-Sequence"] || headers["x-code-mirror-event-sequence"];
  const sequence = Number(rawSequence);
  if (!epoch || !/^[A-Za-z0-9_-]{16,128}$/.test(epoch) || !Number.isSafeInteger(sequence) || sequence < 0) {
    throw new Error("realtime snapshot response is missing its event boundary");
  }
  return { epoch, sequence };
}

function normalizeSessions(value: unknown): Session[] {
  if (!Array.isArray(value)) return [];
  return displaySessions(
    value.filter(isObject).map((session, index) => ({
      ...normalizeSession(session),
      id: stringValue(session.id, `session_${index}`),
    })),
  );
}

function normalizeCatalogSessions(value: unknown): Session[] {
  if (!Array.isArray(value)) return [];
  return displaySessions(
    value.filter(isObject).map((card, index) => {
      const session = normalizeSession(card);
      return {
        ...session,
        id: stringValue(card.id, `session_${index}`),
        lastActivityTime:
          optionalNumberValue(card.lastActivityTime) ?? session.lastActivityTime,
        preferenceState:
          card.preferenceState === "starred" || card.preferenceState === "archived"
            ? card.preferenceState
            : "normal",
        cached: card.cached === true,
      };
    }),
  );
}

function normalizeProjects(value: unknown): OpencodeProject[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(isObject)
    .map((project, index) => {
      const time = isObject(project.time) ? project.time : {};
      const normalized: OpencodeProject = {
        id: stringValue(project.id, `project_${index}`),
        worktree: stringValue(
          project.worktree,
          stringPartValue(project.directory),
        ),
        vcsDir: stringPartValue(project.vcsDir),
        vcs: stringPartValue(project.vcs),
        lastActivityAt: stringPartValue(project.lastActivityAt),
        lastActivityTime: optionalNumberValue(project.lastActivityTime),
        time: {
          created: optionalNumberValue(time.created),
          initialized: optionalNumberValue(time.initialized),
        },
      };
      if (isObject(project.sessionStatuses)) {
        normalized.sessionStatuses = Object.fromEntries(
          Object.entries(project.sessionStatuses).filter(
            ([, status]) =>
              status === "busy" || status === "retry" || status === "attention",
          ),
        ) as Record<string, "busy" | "retry" | "attention">;
      }
      if (Array.isArray(project.mainSessionIDs)) {
        normalized.mainSessionIDs = project.mainSessionIDs.filter(
          (id): id is string => typeof id === "string" && Boolean(id),
        );
      }
      return normalized;
    })
    .filter((project) => project.worktree);
}

function sessionIDsFromValue(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value
    .filter(isObject)
    .map((session) => stringValue(session.id, ""))
    .filter(Boolean);
}

function compactIDs(ids: string[]) {
  return ids.filter(Boolean);
}

function firstMessageID(messages: MessageBundle[]) {
  return messages[0]?.info?.id || "";
}

function lastMessageID(messages: MessageBundle[]) {
  return messages[messages.length - 1]?.info?.id || "";
}

function lastMessageRole(messages: MessageBundle[]) {
  return messages[messages.length - 1]?.info?.role || "";
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function stringValue(value: unknown, fallback: string) {
  return typeof value === "string" && value ? value : fallback;
}

function stringPartValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean")
    return String(value);
  return "";
}

function optionalNumberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "unknown error";
}

function identityMatches(actual: string, expected: string) {
  return Boolean(actual) && actual === expected;
}
