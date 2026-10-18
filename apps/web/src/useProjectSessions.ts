import { useEffect, useRef, useState, type SetStateAction } from "react";
import {
  IncompleteCatalogError,
  isPiProjectWorkspaceKey,
  isValidPiSessionId,
  MessageBundle,
  ModelLimits,
  OpencodeProject,
  RequestError,
  Session,
  SessionPreference,
  Todo,
  isAbortError,
  listPiSessions,
  listPiProjects,
  listProjectSessionCatalog,
  logFrontend,
  opencode,
  opencodeWithMeta,
  piProjectWorkspaceKey,
  supportsOpenCode,
  supportsPi,
  updateSessionPreference,
} from "./api";
import { capturePiChatRequest, commitPiChatHistoryResult, fetchPiChatHistoryDelta, getPiChatCursor, isPiChatScopeCurrent } from "./piChatCache";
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
const PREFERENCE_REPLAY_BASE_DELAY_MS = 100;
const PREFERENCE_REPLAY_MAX_DELAY_MS = 30_000;

type BusyAction = "loadSessions" | "loadMessages" | null;

type CachedMessageRestore = {
  baseline: MessageBundle[];
  messages: MessageBundle[];
};

type PendingPreferenceRevision = {
  scope: string;
  generation: number;
  deviceId: string;
  projectId: string;
  revision: string;
  attempts: number;
  activeConfirmed: boolean;
};

type SessionPaginationSnapshot = {
  activeCursor: string;
  archivedCursor: string;
  hasOlderActive: boolean;
  hasOlderArchived: boolean;
  activeLoading: boolean;
  archivedLoading: boolean;
  activeRequestId: number;
  archivedRequestId: number;
};

type SessionCatalogSnapshot = {
  activeSessions: Session[];
  archivedSessions: Session[];
  archivedCount: number;
  pagination: SessionPaginationSnapshot;
};

type RefreshProjectsOptions = {
  force?: boolean;
  signal?: AbortSignal;
  throwOnError?: boolean;
};

export type LoadSessionsOptions = RefreshProjectsOptions & {
  activateSession?: boolean;
  deviceId?: string;
  piProjectId?: string;
  skipCacheRestore?: boolean;
};

export type PreferenceRevision = string | number;

export function normalizePreferenceRevision(value: unknown): string | undefined {
  if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
    return String(value);
  return undefined;
}

export function acceptsSessionPreferenceRevision(
  revisions: Map<string, string | number>,
  deviceId: string,
  projectId: string,
  revision: PreferenceRevision,
) {
  const normalized = normalizePreferenceRevision(revision);
  if (normalized === undefined) return false;
  const key = `${deviceId}:${projectId}`;
  const previous = normalizePreferenceRevision(revisions.get(key)) || "0";
  if (BigInt(normalized) <= BigInt(previous)) return false;
  revisions.set(key, normalized);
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
  onSessionPreferenceCommitted,
  preferenceUserId,
  sessionResources = [],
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
  onSessionPreferenceCommitted?: () => void | Promise<void>;
  preferenceUserId?: string;
  sessionResources?: { id: string; deviceId: string }[];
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
  const [olderSessionsLoading, setOlderSessionsLoadingState] = useState(false);
  const [messagesRefreshing, setMessagesRefreshing] = useState(false);
  const [projectsRefreshing, setProjectsRefreshing] = useState(false);
  const [sessionsRefreshing, setSessionsRefreshing] = useState(false);
  const [hasOlderSessions, setHasOlderSessionsState] = useState(false);
  const [archivedSessions, setArchivedSessionsState] = useState<Session[]>([]);
  const [archivedCount, setArchivedCountState] = useState(0);
  const [archivedExpanded, setArchivedExpanded] = useState(false);
  const archivedExpandedRef = useRef(false);
  archivedExpandedRef.current = archivedExpanded;
  const [archivedLoading, setArchivedLoadingState] = useState(false);
  const [hasOlderArchivedSessions, setHasOlderArchivedSessionsState] =
    useState(false);
  const [preferencePendingSessionIds, setPreferencePendingSessionIds] =
    useState<Set<string>>(new Set());
  const [incompleteActive, setIncompleteActiveState] = useState(false);
  const incompleteActiveRef = useRef(false);
  const [incompleteArchived, setIncompleteArchivedState] = useState(false);
  const incompleteArchivedRef = useRef(false);
  const olderSessionsLoadingRef = useRef(false);
  const hasOlderSessionsRef = useRef(false);
  const archivedSessionsRef = useRef<Session[]>([]);
  const archivedCountRef = useRef(0);
  const archivedLoadingRef = useRef(false);
  const hasOlderArchivedSessionsRef = useRef(false);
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
  const sessionPreferenceRevisionRef = useRef(new Map<string, string>());
  const activePreferenceRevisionRef = useRef<string | undefined>(undefined);
  const archivedPreferenceRevisionRef = useRef<string | undefined>(undefined);
  const sessionPreferenceMutationRef = useRef(new Map<string, number>());
  const pendingPreferenceMutationRef = useRef(new Set<string>());
  const preferenceScopeRef = useRef("");
  const preferenceScopeGenerationRef = useRef(0);
  const pendingPreferenceRevisionRef = useRef<PendingPreferenceRevision | undefined>(undefined);
  const preferenceReplayTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const preferenceReplayRunningRef = useRef(false);
  const preferenceReplayRunningTokenRef = useRef(0);
  const preferenceReplayTokenRef = useRef(0);
  const preferenceReplayHighWaterRef = useRef(new Map<string, string>());
  const sessionCatalogGenerationRef = useRef(0);
  const archivedRequestIdRef = useRef(0);
  const mountedRef = useRef(true);
  const requestAbortRef = useRef<AbortController | null>(null);
  const preferenceUserIdRef = useRef<string | undefined>(undefined);
  preferenceUserIdRef.current = preferenceUserId;
  const preferenceReplayRef = useRef<() => void>(() => undefined);
  function setOlderSessionsLoading(value: boolean) {
    olderSessionsLoadingRef.current = value;
    setOlderSessionsLoadingState(value);
  }
  function setHasOlderSessions(value: boolean) {
    hasOlderSessionsRef.current = value;
    setHasOlderSessionsState(value);
  }
  function setArchivedSessions(value: SetStateAction<Session[]>) {
    const next =
      typeof value === "function" ? value(archivedSessionsRef.current) : value;
    archivedSessionsRef.current = next;
    setArchivedSessionsState(next);
  }
  function setArchivedCount(value: SetStateAction<number>) {
    const next =
      typeof value === "function" ? value(archivedCountRef.current) : value;
    archivedCountRef.current = next;
    setArchivedCountState(next);
  }
  function setArchivedLoading(value: boolean) {
    archivedLoadingRef.current = value;
    setArchivedLoadingState(value);
  }
  function setHasOlderArchivedSessions(value: boolean) {
    hasOlderArchivedSessionsRef.current = value;
    setHasOlderArchivedSessionsState(value);
  }
  function setIncompleteActive(value: boolean) {
    incompleteActiveRef.current = value;
    setIncompleteActiveState(value);
  }
  function setIncompleteArchived(value: boolean) {
    incompleteArchivedRef.current = value;
    setIncompleteArchivedState(value);
  }
  const preferenceScope = `${preferenceUserId || "anonymous"}:${selectedDeviceId}:${projectResourceId || ""}`;
  if (preferenceScopeRef.current !== preferenceScope) {
    ++preferenceScopeGenerationRef.current;
    preferenceScopeRef.current = preferenceScope;
    sessionPreferenceRevisionRef.current.clear();
    activePreferenceRevisionRef.current = undefined;
    archivedPreferenceRevisionRef.current = undefined;
    sessionPreferenceMutationRef.current.clear();
    pendingPreferenceMutationRef.current.clear();
    pendingPreferenceRevisionRef.current = undefined;
    ++preferenceReplayTokenRef.current;
    preferenceReplayRunningRef.current = false;
    preferenceReplayRunningTokenRef.current = 0;
    preferenceReplayHighWaterRef.current.clear();
    if (preferenceReplayTimerRef.current !== undefined) clearTimeout(preferenceReplayTimerRef.current);
    preferenceReplayTimerRef.current = undefined;
    setPreferencePendingSessionIds(new Set());
    ++olderSessionsRequestIdRef.current;
    ++archivedRequestIdRef.current;
    ++sessionCatalogGenerationRef.current;
    sessionLoadPendingRef.current = false;
    sessionRevalidationPendingRef.current = false;
    activeNextCursorRef.current = "";
    archivedNextCursorRef.current = "";
    archivedIdentityRef.current = "";
    archivedSessionsRef.current = [];
    archivedCountRef.current = 0;
    olderSessionsLoadingRef.current = false;
    archivedLoadingRef.current = false;
    hasOlderSessionsRef.current = false;
    hasOlderArchivedSessionsRef.current = false;
    setSessionsRefreshing(false);
    setOlderSessionsLoading(false);
    setArchivedLoading(false);
    setArchivedSessions([]);
    setArchivedCount(0);
    setHasOlderSessions(false);
    setHasOlderArchivedSessions(false);
    setIncompleteActive(false);
    setIncompleteArchived(false);
    setError("");
  }
  useEffect(() => {
    mountedRef.current = true;
    requestAbortRef.current = new AbortController();
    return () => {
      mountedRef.current = false;
      requestAbortRef.current?.abort();
      requestAbortRef.current = null;
      ++preferenceScopeGenerationRef.current;
      ++preferenceReplayTokenRef.current;
      preferenceReplayRunningRef.current = false;
      preferenceReplayRunningTokenRef.current = 0;
      if (preferenceReplayTimerRef.current !== undefined)
        clearTimeout(preferenceReplayTimerRef.current);
      preferenceReplayTimerRef.current = undefined;
      pendingPreferenceRevisionRef.current = undefined;
      ++sessionLoadRequestIdRef.current;
      ++sessionRevalidationRequestIdRef.current;
      ++olderSessionsRequestIdRef.current;
      ++archivedRequestIdRef.current;
      ++messageRequestIdRef.current;
      ++olderMessagesRequestIdRef.current;
      ++projectsRequestIdRef.current;
      ++modelLimitsRequestIdRef.current;
      ++todoRequestIdRef.current;
      sessionLoadPendingRef.current = false;
      sessionRevalidationPendingRef.current = false;
    };
  }, []);
  function isCurrentPreferenceScope(scope: string, generation: number) {
    return (
      mountedRef.current &&
      scope === preferenceScopeRef.current &&
      generation === preferenceScopeGenerationRef.current
    );
  }
  function requestSignal(external?: AbortSignal): AbortSignal | undefined {
    if (external) return external;
    if (!requestAbortRef.current) requestAbortRef.current = new AbortController();
    return requestAbortRef.current.signal;
  }
  function commitSynchronizedPreferenceRevision(
    deviceId: string,
    projectId: string,
    preferenceRevisionKey: string,
  ) {
    const active = activePreferenceRevisionRef.current;
    const archived = archivedPreferenceRevisionRef.current;
    if (active === undefined) return;
    if (archivedExpandedRef.current) {
      if (archived === undefined) return;
      if (BigInt(archived) < BigInt(active)) return;
    }
    const previousCommitted =
      sessionPreferenceRevisionRef.current.get(preferenceRevisionKey);
    const committed =
      previousCommitted && BigInt(active) < BigInt(previousCommitted)
        ? previousCommitted
        : active;
    sessionPreferenceRevisionRef.current.set(preferenceRevisionKey, committed);
  }
  function queuePreferenceRevision(
    deviceId: string,
    projectId: string,
    revision: string,
  ) {
    const scope = preferenceScopeRef.current;
    const generation = preferenceScopeGenerationRef.current;
    const current = pendingPreferenceRevisionRef.current;
    if (
      current &&
      current.scope === scope &&
      current.generation === generation
    ) {
      if (BigInt(revision) <= BigInt(current.revision)) {
        if (
          current.activeConfirmed &&
          preferenceReplayTimerRef.current !== undefined
        ) {
          clearTimeout(preferenceReplayTimerRef.current);
          preferenceReplayTimerRef.current = undefined;
          pendingPreferenceRevisionRef.current = {
            scope,
            generation,
            deviceId,
            projectId,
            revision: current.revision,
            attempts: 0,
            activeConfirmed: false,
          };
        }
        return;
      }
      preferenceReplayHighWaterRef.current.set(scope, revision);
      ++preferenceReplayTokenRef.current;
      if (preferenceReplayTimerRef.current !== undefined) {
        clearTimeout(preferenceReplayTimerRef.current);
        preferenceReplayTimerRef.current = undefined;
      }
      pendingPreferenceRevisionRef.current = {
        scope,
        generation,
        deviceId,
        projectId,
        revision,
        attempts: 0,
        activeConfirmed: false,
      };
      return;
    }
    const highWater = preferenceReplayHighWaterRef.current.get(scope);
    if (highWater !== undefined && BigInt(revision) <= BigInt(highWater))
      return;
    preferenceReplayHighWaterRef.current.set(scope, revision);
    ++preferenceReplayTokenRef.current;
    if (preferenceReplayTimerRef.current !== undefined) {
      clearTimeout(preferenceReplayTimerRef.current);
      preferenceReplayTimerRef.current = undefined;
    }
    pendingPreferenceRevisionRef.current = {
      scope,
      generation,
      deviceId,
      projectId,
      revision,
      attempts: 0,
      activeConfirmed: false,
    };
  }
  function clearPendingPreferenceRevisionForScope(
    scope: string,
    generation: number,
  ) {
    const current = pendingPreferenceRevisionRef.current;
    if (
      current &&
      current.scope === scope &&
      current.generation === generation
    ) {
      pendingPreferenceRevisionRef.current = undefined;
      if (preferenceReplayRunningTokenRef.current !== 0) {
        preferenceReplayRunningRef.current = false;
        preferenceReplayRunningTokenRef.current = 0;
      }
      if (preferenceReplayTimerRef.current !== undefined) {
        clearTimeout(preferenceReplayTimerRef.current);
        preferenceReplayTimerRef.current = undefined;
      }
    }
  }
  async function replayPendingPreferenceRevision() {
    if (!mountedRef.current || preferenceReplayRunningRef.current) return;
    if (preferenceReplayTimerRef.current !== undefined) return;
    const pending = pendingPreferenceRevisionRef.current;
    if (
      !pending ||
      !isCurrentPreferenceScope(pending.scope, pending.generation) ||
      sessionLoadPendingRef.current
    )
      return;
    const scope = pending.scope;
    const generation = pending.generation;
    const attempt = pending.attempts + 1;
    const runningToken = ++preferenceReplayTokenRef.current;
    preferenceReplayRunningTokenRef.current = runningToken;
    pendingPreferenceRevisionRef.current = { ...pending, attempts: attempt };
    preferenceReplayRunningRef.current = true;
    try {
      await refreshSessionPreferences(pending.deviceId, pending.projectId, pending.revision, true);
      if (!isCurrentPreferenceScope(scope, generation) || runningToken !== preferenceReplayTokenRef.current) return;
      const revisionKey = `${preferenceScope}:${pending.deviceId}:${pending.projectId}`;
      const committed = BigInt(sessionPreferenceRevisionRef.current.get(revisionKey) || "0");
      if (BigInt(pending.revision) <= committed) {
        clearPendingPreferenceRevisionForScope(scope, generation);
      } else {
        schedulePreferenceReplayRetry(scope, generation, attempt);
      }
    } catch {
      if (!isCurrentPreferenceScope(scope, generation) || runningToken !== preferenceReplayTokenRef.current) return;
      schedulePreferenceReplayRetry(scope, generation, attempt);
    } finally {
      if (preferenceReplayRunningTokenRef.current === runningToken) {
        preferenceReplayRunningRef.current = false;
        preferenceReplayRunningTokenRef.current = 0;
        const current = pendingPreferenceRevisionRef.current;
        if (
          current &&
          isCurrentPreferenceScope(current.scope, current.generation) &&
          !preferenceReplayTimerRef.current
        )
          queueMicrotask(() => preferenceReplayRef.current());
      }
    }
  }
  function schedulePreferenceReplayRetry(
    scope: string,
    generation: number,
    attempt: number,
  ) {
    if (preferenceReplayTimerRef.current !== undefined) return;
    const delay = Math.min(
      PREFERENCE_REPLAY_MAX_DELAY_MS,
      PREFERENCE_REPLAY_BASE_DELAY_MS * 2 ** (attempt - 1),
    );
    preferenceReplayTimerRef.current = setTimeout(() => {
      preferenceReplayTimerRef.current = undefined;
      preferenceReplayRef.current();
    }, delay);
  }
  preferenceReplayRef.current = () => { void replayPendingPreferenceRevision(); };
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
  function recordCatalogRevision(catalog: { preferenceRevision: number | string }, deviceId?: string, projectId?: string, requestUserId = currentUserIdRef.current) {
    if (!deviceId || !projectId || !requestUserId || requestUserId !== currentUserIdRef.current) return;
    const revision = normalizePreferenceRevision(catalog.preferenceRevision);
    if (revision === undefined) return;
    const key = `${preferenceScopeRef.current}:${deviceId}:${projectId}`;
    const current = sessionPreferenceRevisionRef.current.get(key);
    if (current === undefined || BigInt(revision) > BigInt(current))
      sessionPreferenceRevisionRef.current.set(key, revision);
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
    const signal = requestSignal(options.signal);
    const requestPreferenceScope = preferenceScopeRef.current;
    const requestScopeGeneration = preferenceScopeGenerationRef.current;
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
      const backendKind = useWebStore.getState().devices.find(
        (device) => device.id === deviceId,
      )?.backendKind;
      const openCodeEnabled = supportsOpenCode(backendKind);
      const piEnabled = supportsPi(backendKind);
      let openCodeFailed = false;
      let piFailed = false;
      const [opencodeProjects, piProjects] = await Promise.all([
        openCodeEnabled
          ? opencode<unknown>(deviceId, { method: "GET", path: "/project" }, { signal }).catch((err) => {
              if (isAbortError(err) || !piEnabled) throw err;
              openCodeFailed = true;
              void logFrontend("warn", "OpenCode project discovery failed on hybrid device", { deviceID: deviceId, error: errorMessage(err) });
              return [];
            })
          : Promise.resolve([]),
        piEnabled
          ? listPiProjects(deviceId, { signal }).catch((err) => {
              if (isAbortError(err) || !openCodeEnabled) throw err;
              piFailed = true;
              void logFrontend("warn", "Pi project discovery failed on hybrid device", { deviceID: deviceId, error: errorMessage(err) });
              return [];
            })
          : Promise.resolve([]),
      ]);
      const projects = [
        ...normalizeProjects(opencodeProjects),
        ...piProjects.map((project) => ({
          id: project.id,
          worktree: piProjectWorkspaceKey(project.id),
          title: project.title,
          ...(project.updatedAt ? {
            time: { initialized: Date.parse(project.updatedAt) || undefined },
          } : {}),
          accessRole: project.accessRole,
        })),
        ...normalizeProjects(useWebStore.getState().projectsByDeviceId[deviceId] || []).filter((project) =>
          (openCodeFailed && !isPiProjectWorkspaceKey(project.worktree)) ||
          (piFailed && isPiProjectWorkspaceKey(project.worktree)),
        ),
      ];
      if (generation !== projectsRequestIdRef.current || !mountedRef.current)
        return;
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
      if (generation === projectsRequestIdRef.current && mountedRef.current) {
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
    const requestPiProjectId = options.piProjectId;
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
    const signal = requestSignal(options.signal);
    const activateSession = options.activateSession !== false;
    if (signal?.aborted) return;
    const generation = ++sessionLoadRequestIdRef.current;
    sessionLoadPendingRef.current = true;
    const requestPreferenceScope = requestProjectResourceId
      ? preferenceScopeRef.current
      : undefined;
    const requestScopeGeneration = requestProjectResourceId
      ? preferenceScopeGenerationRef.current
      : undefined;
    const requestPreferenceUserId = requestProjectResourceId
      ? undefined
      : { value: preferenceUserId };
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
    const requestBackendKind = useWebStore
      .getState()
      .devices.find((device) => device.id === requestDeviceId)?.backendKind;
    if (supportsOpenCode(requestBackendKind) && !requestPiProjectId) {
      void refreshPendingPermissions({
        deviceId: requestDeviceId,
        projectPath: requestDirectory,
        reason: "project_open",
        signal,
      });
    }
    if (pathOverride !== undefined) setProjectPath(requestDirectory);
    const key = projectKey(requestDeviceId, requestDirectory);
    const store = useWebStore.getState();
    const cachedSessions = (options.force || options.skipCacheRestore)
      ? []
      : safeSessions(store.sessionsByProjectKey[key]).filter((session) =>
          !projectResourceId || sessionResources.some((resource) => resource.deviceId === requestDeviceId && resource.id === session.id),
        );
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
                requestPreferenceScope,
                requestScopeGeneration,
                requestPreferenceUserId,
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
        if (!isValidPiSessionId(cachedSessionId)) {
          void loadTodos(cachedSessionId, {
            deviceId: requestDeviceId,
            requestDirectory,
            signal,
          });
        }
      }
      void logFrontend("info", "frontend project sessions cache restored", {
        count: cachedSessions.length,
        deviceID: requestDeviceId,
        hasOlderSessions: cachedHasOlderSessions,
        requestDirectory,
        selectedSessionID: cachedSessionId,
      });
    } else if (!options.skipCacheRestore) {
      setActiveProjectPath(requestDirectory);
      setSessions([]);
      if (!projectResourceId || !selectedSessionId) {
        setMessages([]);
        setSelectedSessionId("");
      }
      setHasOlderSessions(false);
    }
    if (cachedSessions.length === 0 && !options.skipCacheRestore) setBusyAction("loadSessions");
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
      const piSessions = !catalog && requestPiProjectId
        ? await listPiSessions(requestDeviceId, requestPiProjectId, { signal })
        : undefined;
      const data = catalog
        ? catalog.items
        : piSessions
          ? piSessions.map((session) => ({
              ...session,
              directory: piProjectWorkspaceKey(session.projectId),
              projectID: session.projectId,
              updatedAt: session.modifiedAt,
              createdAt: session.createdAt,
            }))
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
          requestPreferenceScope,
          requestScopeGeneration,
          requestPreferenceUserId,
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
      let catalogRevision: string | undefined;
      if (catalog) {
        catalogRevision = normalizePreferenceRevision(catalog.preferenceRevision);
        activePreferenceRevisionRef.current = catalogRevision;
        if (archivedExpandedRef.current && catalogRevision) {
          await loadArchivedSessions({
            reset: true,
            throwOnError: true,
            onSuccess: (revision) => {
              archivedPreferenceRevisionRef.current = revision;
            },
          });
          if (!isCurrentSessionLoad(generation, requestDeviceId, requestDirectory, undefined, signal, requestProjectIdentity, requestPreferenceScope, requestScopeGeneration)) return;
        }
      }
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
          requestPreferenceScope,
          requestScopeGeneration,
          requestPreferenceUserId,
        )
      )
        return;
      setActiveProjectPath(requestDirectory);
      setSessions(nextSessions);
      if (catalog) {
        ++sessionCatalogGenerationRef.current;
        invalidateActivePagination();
      }
      if (catalogRevision) {
        const preferenceRevisionKey = `${preferenceScope}:${requestDeviceId}:${requestProjectResourceId}`;
        commitSynchronizedPreferenceRevision(
          requestDeviceId,
          requestProjectResourceId || "",
          preferenceRevisionKey,
        );
      }
      setHasOlderSessions(hasOlder);
      setIncompleteActive(false);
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
      if (!mountedRef.current) return;
      if (
        requestPreferenceScope !== undefined &&
        !isCurrentPreferenceScope(requestPreferenceScope, requestScopeGeneration ?? -1)
      )
        return;
      if (options.throwOnError) throw err;
      if (err instanceof IncompleteCatalogError) setIncompleteActive(true);
      setError(errorMessage(err));
    } finally {
      if (
        mountedRef.current &&
        generation === sessionLoadRequestIdRef.current &&
        (requestPreferenceScope === undefined ||
          isCurrentPreferenceScope(requestPreferenceScope, requestScopeGeneration ?? -1))
      ) {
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
        queueMicrotask(() => void replayPendingPreferenceRevision());
      }
    }
  }

  async function revalidateSessions(
    requestDirectory: string,
    options: {
      deviceId?: string;
      preserveSessionId?: string;
      signal?: AbortSignal;
      onSuccess?: (revision: string | undefined) => void;
      recordRevision?: boolean;
      throwOnError?: boolean;
      onBusy?: () => void;
    } = {},
  ) {
    const requestDeviceId = options.deviceId || selectedDeviceId;
    if (!requestDeviceId || !requestDirectory) return;
    const signal = requestSignal(options.signal);
    const requestPreferenceScope = preferenceScopeRef.current;
    const requestScopeGeneration = preferenceScopeGenerationRef.current;
    if (signal?.aborted) return;
    if (sessionLoadPendingRef.current) {
      options.onBusy?.();
      return;
    }
    sessionRevalidationPendingRef.current = true;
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
          { signal, throwOnError: true },
        );
        if (
          !isCurrentCatalogRequest(
            generation,
            requestDeviceId,
            requestDirectory,
            requestProjectResourceId,
            signal,
            requestPreferenceScope,
            requestScopeGeneration,
            normalizedCurrentUserId,
          )
        )
          return;
        const sessions = normalizeCatalogSessions(catalog.items);
        activeNextCursorRef.current = catalog.nextCursor || "";
        if (typeof catalog.archivedCount === "number")
          setArchivedCount(catalog.archivedCount);
        setSessions(sessions);
        ++olderSessionsRequestIdRef.current;
        setOlderSessionsLoading(false);
        ++sessionCatalogGenerationRef.current;
        invalidateActivePagination();
        setHasOlderSessions(Boolean(catalog.nextCursor));
        setProjectSessionCache(
          projectKey(requestDeviceId, requestDirectory),
          sessions,
          options.preserveSessionId || useWebStore.getState().selectedSessionId,
          Boolean(catalog.nextCursor),
        );
        const catalogRevision = normalizePreferenceRevision(catalog.preferenceRevision);
        activePreferenceRevisionRef.current = catalogRevision;
        if (catalogRevision) {
          const preferenceRevisionKey = `${preferenceScopeRef.current}:${requestDeviceId}:${requestProjectResourceId}`;
          commitSynchronizedPreferenceRevision(
            requestDeviceId,
            requestProjectResourceId,
            preferenceRevisionKey,
          );
        }
        setIncompleteActive(false);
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
        options.onSuccess?.(catalogRevision);
      } catch (err) {
        if (!isAbortError(err) && !signal?.aborted)
          void logFrontend(
            "warn",
            "frontend session catalog background refresh failed",
            {
              error: errorMessage(err),
            },
          );
        if (err instanceof IncompleteCatalogError) setIncompleteActive(true);
        if (options.throwOnError) throw err;
      } finally {
        if (
          generation === sessionRevalidationRequestIdRef.current &&
          mountedRef.current
        )
          setSessionsRefreshing(false);
      }
      return;
    }
    const generation = ++sessionRevalidationRequestIdRef.current;
    const key = projectKey(requestDeviceId, requestDirectory);
    const requestPreferenceUserId = { value: preferenceUserIdRef.current };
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
          requestPreferenceUserId,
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
          requestPreferenceUserId,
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
      ++olderSessionsRequestIdRef.current;
      setOlderSessionsLoading(false);
      setHasOlderSessions(hasOlder);
      options.onSuccess?.(undefined);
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
      if (options.throwOnError) throw err;
      } finally {
        if (
          generation === sessionRevalidationRequestIdRef.current &&
          mountedRef.current
        ) {
          sessionRevalidationPendingRef.current = false;
          if (!sessionLoadPendingRef.current) setSessionsRefreshing(false);
          void replayPendingPreferenceRevision();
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
      olderSessionsLoadingRef.current ||
      incompleteActiveRef.current ||
      !hasOlderSessionsRef.current
    )
      return;
    const signal = requestSignal(options.signal);
    const requestPreferenceScope = preferenceScopeRef.current;
    const requestScopeGeneration = preferenceScopeGenerationRef.current;
    if (signal?.aborted) return;
    const snapshot: SessionPaginationSnapshot = {
      activeCursor: activeNextCursorRef.current,
      archivedCursor: archivedNextCursorRef.current,
      hasOlderActive: hasOlderSessionsRef.current,
      hasOlderArchived: hasOlderArchivedSessionsRef.current,
      activeLoading: olderSessionsLoadingRef.current,
      archivedLoading: archivedLoadingRef.current,
      activeRequestId: olderSessionsRequestIdRef.current,
      archivedRequestId: archivedRequestIdRef.current,
    };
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
      hasOlderSessions: snapshot.hasOlderActive,
      olderSessionsLoading: snapshot.activeLoading,
      query,
      requestDirectory,
      beforeSessionID: beforeSessionId,
      currentSessionCount: currentSessions.length,
    });
    setOlderSessionsLoading(true);
    setError("");
    try {
      const cursorSnapshot = snapshot.activeCursor;
      const catalog = projectResourceId
        ? await listProjectSessionCatalog(
            projectResourceId,
            requestDeviceId,
            "active",
            cursorSnapshot,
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
          requestPreferenceScope,
          requestScopeGeneration,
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
      setIncompleteActive(false);
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) return;
      if (generation !== olderSessionsRequestIdRef.current) return;
      if (!mountedRef.current) return;
      if (
        projectResourceId &&
        err instanceof RequestError &&
        err.status === 409
      ) {
        activeNextCursorRef.current = "";
        setHasOlderSessions(false);
        await loadSessions(requestDirectory, {
          deviceId: requestDeviceId,
          signal,
          skipCacheRestore: true,
        });
        return;
      }
      if (err instanceof IncompleteCatalogError) setIncompleteActive(true);
      activeNextCursorRef.current = snapshot.activeCursor;
      setHasOlderSessions(snapshot.hasOlderActive);
      setError(errorMessage(err));
    } finally {
      if (generation === olderSessionsRequestIdRef.current && mountedRef.current) {
        setOlderSessionsLoading(false);
      }
    }
  }

  async function toggleArchived() {
    if (!projectResourceId) return;
    const nextExpanded = !archivedExpanded;
    archivedExpandedRef.current = nextExpanded;
    setArchivedExpanded(nextExpanded);
    if (!nextExpanded) return;
    const activeRevision = activePreferenceRevisionRef.current;
    const archivedRevision = archivedPreferenceRevisionRef.current;
    const archivedLagsActive =
      activeRevision !== undefined &&
      (archivedRevision === undefined ||
        BigInt(archivedRevision) < BigInt(activeRevision));
    if (archivedSessionsRef.current.length === 0 || archivedLagsActive)
      await loadArchivedSessions({ reset: true });
  }

  async function loadArchivedSessions(
    options: {
      more?: boolean;
      reset?: boolean;
      onSuccess?: (revision: string | undefined) => void;
      recordRevision?: boolean;
      throwOnError?: boolean;
    } = {},
  ) {
    if (
      !projectResourceId ||
      (archivedLoadingRef.current && !options.reset) ||
      (options.more && incompleteArchivedRef.current) ||
      (options.more && !hasOlderArchivedSessionsRef.current)
    )
      return;
    const generation = ++archivedRequestIdRef.current;
    const scope = preferenceScopeRef.current;
    const scopeGeneration = preferenceScopeGenerationRef.current;
    const requestDeviceId = selectedDeviceId;
    const requestDirectory = activeDirectory || projectPathInput.trim();
    const requestProjectResourceId = projectResourceId;
    const signal = requestSignal(undefined);
    if (signal?.aborted) return;
    setArchivedLoading(true);
    try {
      const catalog = await listProjectSessionCatalog(
        requestProjectResourceId,
        requestDeviceId,
        "archived",
        options.more ? archivedNextCursorRef.current : undefined,
        { signal, throwOnError: options.throwOnError },
      );
      if (
        !isCurrentPreferenceScope(scope, scopeGeneration) ||
        !isCurrentArchivedRequest(
          generation,
          requestDeviceId,
          requestDirectory,
          requestProjectResourceId,
          scope,
          scopeGeneration,
          normalizedCurrentUserId,
        )
      )
        return;
      const next = normalizeCatalogSessions(catalog.items);
      const catalogPreferenceRevision = normalizePreferenceRevision(
        catalog.preferenceRevision,
      );
      archivedPreferenceRevisionRef.current = catalogPreferenceRevision;
      if (catalogPreferenceRevision) {
        const preferenceRevisionKey = `${scope}:${requestDeviceId}:${requestProjectResourceId}`;
        commitSynchronizedPreferenceRevision(
          requestDeviceId,
          requestProjectResourceId,
          preferenceRevisionKey,
        );
      }
      if (archivedExpandedRef.current) {
        const activeRevision = activePreferenceRevisionRef.current;
        const archivedRevision = catalogPreferenceRevision;
        if (
          activeRevision !== undefined &&
          archivedRevision !== undefined &&
          BigInt(archivedRevision) < BigInt(activeRevision)
        ) {
          const preferenceRevisionKey = `${scope}:${requestDeviceId}:${requestProjectResourceId}`;
          const previousCommitted =
            sessionPreferenceRevisionRef.current.get(preferenceRevisionKey);
          if (
            previousCommitted === undefined ||
            BigInt(archivedRevision) < BigInt(previousCommitted)
          ) {
            sessionPreferenceRevisionRef.current.set(
              preferenceRevisionKey,
              archivedRevision,
            );
          }
          queuePreferenceRevision(
            requestDeviceId,
            requestProjectResourceId,
            activeRevision,
          );
          void replayPendingPreferenceRevision();
        }
      }
      archivedNextCursorRef.current = catalog.nextCursor || "";
      if (typeof catalog.archivedCount === "number")
        setArchivedCount(catalog.archivedCount);
      setHasOlderArchivedSessions(Boolean(catalog.nextCursor));
      setIncompleteArchived(false);
      setArchivedSessions((current) =>
        options.more ? appendUniqueSessions(current, next) : next,
      );
      ++sessionCatalogGenerationRef.current;
      options.onSuccess?.(catalogPreferenceRevision);
      if (options.recordRevision !== false && isCatalogRevisionNewer(catalog, requestDeviceId, requestProjectResourceId, normalizedCurrentUserId)) {
        const pendingArchived = catalog;
        const pendingDeviceId = requestDeviceId;
        const pendingProjectId = requestProjectResourceId;
        void revalidateSessions(requestDirectory, {
          deviceId: requestDeviceId,
          recordRevision: false,
          onSuccess: () => {
            if (isCurrentCatalogIdentity(pendingDeviceId, pendingProjectId, normalizedCurrentUserId))
              recordCatalogRevision(pendingArchived, pendingDeviceId, pendingProjectId, normalizedCurrentUserId);
          },
        });
      }
    } catch (err) {
      if (
        isCurrentPreferenceScope(scope, scopeGeneration) &&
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
      if (
        isCurrentPreferenceScope(scope, scopeGeneration) &&
        generation === archivedRequestIdRef.current &&
        err instanceof IncompleteCatalogError
      )
        setIncompleteArchived(true);
      if (isCurrentPreferenceScope(scope, scopeGeneration) && generation === archivedRequestIdRef.current) setError(errorMessage(err));
      if (options.throwOnError) throw err;
    } finally {
      if (isCurrentPreferenceScope(scope, scopeGeneration) && generation === archivedRequestIdRef.current) setArchivedLoading(false);
    }
  }

  function rollbackSingleSessionPreference(
    sessionId: string,
    previousSession: Session,
    priorSection: "active" | "archived",
    priorActiveIndex: number,
    priorArchivedIndex: number,
    snapshot: SessionCatalogSnapshot,
    archivedCountDelta: number,
  ) {
    const existedBefore = priorSection === "archived"
      ? priorArchivedIndex >= 0
      : priorActiveIndex >= 0;
    setSessions((items) => {
      const withoutSession = items.filter((item) => item.id !== sessionId);
      if (!existedBefore || priorSection !== "active") return withoutSession;
      return sortSessionsByServerOrder(
        insertAtIndex(withoutSession, previousSession, priorActiveIndex),
      );
    });
    setArchivedSessions((items) => {
      const withoutSession = items.filter((item) => item.id !== sessionId);
      if (!existedBefore || priorSection !== "archived") return withoutSession;
      return insertAtIndex(withoutSession, previousSession, priorArchivedIndex);
    });
    if (snapshot.pagination.hasOlderActive && !hasOlderSessionsRef.current) {
      activeNextCursorRef.current = snapshot.pagination.activeCursor;
      setHasOlderSessions(true);
    }
    if (snapshot.pagination.hasOlderArchived && !hasOlderArchivedSessionsRef.current) {
      archivedNextCursorRef.current = snapshot.pagination.archivedCursor;
      setHasOlderArchivedSessions(true);
    }
    if (archivedCountDelta !== 0)
      setArchivedCount((count) => Math.max(0, count - archivedCountDelta));
  }

  async function setSessionPreference(
    session: Session,
    state: SessionPreference,
  ) {
    if (!projectResourceId) return;
    const mutationKey = `${preferenceScope}:${session.id}`;
    if (pendingPreferenceMutationRef.current.has(mutationKey)) return;
    pendingPreferenceMutationRef.current.add(mutationKey);
    const capturedPreferenceScope = preferenceScopeRef.current;
    const capturedScopeGeneration = preferenceScopeGenerationRef.current;
    const scopeIsCurrent = () =>
      isCurrentPreferenceScope(capturedPreferenceScope, capturedScopeGeneration);
    const mutationGeneration =
      (sessionPreferenceMutationRef.current.get(mutationKey) || 0) + 1;
    sessionPreferenceMutationRef.current.set(mutationKey, mutationGeneration);
    const catalogGeneration = sessionCatalogGenerationRef.current;
    const projectIdentity = projectResourceIdentityRef.current;
    const snapshot: SessionCatalogSnapshot = {
      activeSessions: useWebStore.getState().sessions.slice(),
      archivedSessions: archivedSessionsRef.current.slice(),
      archivedCount: archivedCountRef.current,
      pagination: {
        activeCursor: activeNextCursorRef.current,
        archivedCursor: archivedNextCursorRef.current,
        hasOlderActive: hasOlderSessionsRef.current,
        hasOlderArchived: hasOlderArchivedSessionsRef.current,
        activeLoading: olderSessionsLoadingRef.current,
        archivedLoading: archivedLoadingRef.current,
        activeRequestId: olderSessionsRequestIdRef.current,
        archivedRequestId: archivedRequestIdRef.current,
      },
    };
    ++olderSessionsRequestIdRef.current;
    ++archivedRequestIdRef.current;
    activeNextCursorRef.current = "";
    archivedNextCursorRef.current = "";
    setHasOlderSessions(false);
    setHasOlderArchivedSessions(false);
    setOlderSessionsLoading(false);
    setArchivedLoading(false);
    const previous =
      snapshot.activeSessions.find((item) => item.id === session.id) ||
      snapshot.archivedSessions.find((item) => item.id === session.id) ||
      session;
    const wasArchived = previous.preferenceState === "archived";
    const priorSection: "active" | "archived" =
      snapshot.archivedSessions.some((item) => item.id === session.id) &&
      !snapshot.activeSessions.some((item) => item.id === session.id)
        ? "archived"
        : "active";
    const priorActiveIndex = snapshot.activeSessions.findIndex(
      (item) => item.id === session.id,
    );
    const priorArchivedIndex = snapshot.archivedSessions.findIndex(
      (item) => item.id === session.id,
    );
    const nextSession = { ...previous, preferenceState: state };
    const archivedCountDelta =
      wasArchived && state !== "archived"
        ? -1
        : state === "archived" && !wasArchived
          ? 1
          : 0;
    setPreferencePendingSessionIds((current) =>
      new Set(current).add(session.id),
    );
    if (state === "archived") {
      setSessions((items) => items.filter((item) => item.id !== session.id));
      if (!wasArchived) setArchivedCount((count) => count + 1);
      if (archivedExpanded)
        setArchivedSessions((items) =>
          insertSessionByActivity(
            items.filter((item) => item.id !== session.id),
            nextSession,
          ),
        );
    } else if (state === "starred") {
      setSessions((items) =>
        sortSessionsByServerOrder(
          items.some((item) => item.id === session.id)
            ? items.map((item) =>
                item.id === session.id ? nextSession : item,
              )
            : [...items.filter((item) => item.id !== session.id), nextSession],
        ),
      );
      setArchivedSessions((items) =>
        items.filter((item) => item.id !== session.id),
      );
      if (wasArchived) setArchivedCount((count) => Math.max(0, count - 1));
    } else {
      setArchivedSessions((items) =>
        items.filter((item) => item.id !== session.id),
      );
      setSessions((items) =>
        sortSessionsByServerOrder([
          ...items.filter((item) => item.id !== session.id),
          nextSession,
        ]),
      );
      if (wasArchived) setArchivedCount((count) => Math.max(0, count - 1));
    }
    try {
      let mutationRevision: string | undefined;
      try {
        const updateResult = await updateSessionPreference(
          session.id,
          selectedDeviceId,
          state,
          { signal: requestSignal(undefined) },
        );
        if (!scopeIsCurrent()) return;
        mutationRevision = normalizePreferenceRevision(updateResult.revision);
        try {
          await onSessionPreferenceCommitted?.();
          if (!scopeIsCurrent()) return;
        } catch (err) {
          void logFrontend(
            "warn",
            "session preference resource refresh failed",
            { error: errorMessage(err) },
          );
        }
      } catch (err) {
        const isLatestMutationForSession =
          mutationGeneration ===
          sessionPreferenceMutationRef.current.get(mutationKey);
        const scopeAndProjectStillCurrent =
          scopeIsCurrent() &&
          projectIdentity === projectResourceIdentityRef.current;
        const catalogUnchanged =
          catalogGeneration === sessionCatalogGenerationRef.current;
        if (scopeAndProjectStillCurrent && isLatestMutationForSession) {
          if (catalogUnchanged) {
            rollbackSingleSessionPreference(
              session.id,
              previous,
              priorSection,
              priorActiveIndex,
              priorArchivedIndex,
              snapshot,
              archivedCountDelta,
            );
          } else {
            void loadSessions(undefined, {
              deviceId: selectedDeviceId,
              activateSession: true,
              skipCacheRestore: true,
            }).catch((refreshErr) => {
              void logFrontend(
                "warn",
                "session preference authoritative refresh failed",
                { error: errorMessage(refreshErr), sessionID: session.id },
              );
            });
            if (archivedExpandedRef.current)
              void loadArchivedSessions({ reset: true }).catch((refreshErr) => {
                void logFrontend(
                  "warn",
                  "session preference archived refresh failed",
                  { error: errorMessage(refreshErr), sessionID: session.id },
                );
              });
          }
        }
        if (!scopeIsCurrent()) return;
        setError(errorMessage(err));
        return;
      }
      try {
        if (!scopeIsCurrent()) return;
        await loadSessions(undefined, {
          deviceId: selectedDeviceId,
          activateSession: true,
          skipCacheRestore: true,
          throwOnError: true,
        });
        if (!scopeIsCurrent()) return;
        if (archivedExpandedRef.current) await loadArchivedSessions({ throwOnError: true });
      } catch (err) {
        void logFrontend("warn", "session preference catalog refresh failed", {
          error: errorMessage(err),
          sessionID: session.id,
        });
        if (scopeIsCurrent() && mutationRevision !== undefined) {
          queuePreferenceRevision(selectedDeviceId, projectResourceId || "", mutationRevision);
          void replayPendingPreferenceRevision();
        }
      }
    } finally {
      pendingPreferenceMutationRef.current.delete(mutationKey);
      if (!scopeIsCurrent()) return;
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
    revision: PreferenceRevision,
    fromReplay = false,
  ) {
    const normalizedRevision = normalizePreferenceRevision(revision);
    if (
      !projectResourceId ||
      deviceId !== selectedDeviceId ||
      projectId !== projectResourceId ||
      normalizedRevision === undefined
    )
      return;
    const revisionKey = `${preferenceScope}:${deviceId}:${projectId}`;
    if (
      BigInt(normalizedRevision) <=
      BigInt(sessionPreferenceRevisionRef.current.get(revisionKey) || "0")
    )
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
        BigInt(normalizedRevision) > BigInt(String(pending.revision))
      )
        pendingPreferenceRefreshRef.current = {
          userId: normalizedCurrentUserId,
          deviceId,
          projectId,
          revision: Number(normalizedRevision),
        };
      return;
    }
    let activeRevision: string | undefined;
    let archivedRevision: string | undefined;
    const capturedPreferenceScope = preferenceScopeRef.current;
    const capturedScopeGeneration = preferenceScopeGenerationRef.current;
    const scopeIsCurrent = () =>
      isCurrentPreferenceScope(capturedPreferenceScope, capturedScopeGeneration);
    queuePreferenceRevision(deviceId, projectId, normalizedRevision);
    if (!fromReplay) {
      void replayPendingPreferenceRevision();
      return;
    }
    try {
      await revalidateSessions(directory, {
        deviceId,
        recordRevision: false,
        throwOnError: true,
        onSuccess: (revision) => {
          activeRevision = revision;
        },
      });
      if (activeRevision !== undefined) {
        const current = pendingPreferenceRevisionRef.current;
        if (
          current &&
          current.scope === capturedPreferenceScope &&
          current.generation === capturedScopeGeneration &&
          BigInt(current.revision) >= BigInt(normalizedRevision)
        )
          pendingPreferenceRevisionRef.current = {
            ...current,
            activeConfirmed: true,
          };
      }
      if (
        !scopeIsCurrent() ||
        deviceId !== useWebStore.getState().selectedDeviceId ||
        projectId !== projectResourceId ||
        projectResourceIdentityRef.current !== `${deviceId}:${projectId}`
      )
        return;
      if (archivedExpandedRef.current) {
        await loadArchivedSessions({
          reset: true,
          recordRevision: false,
          throwOnError: true,
          onSuccess: (revision) => {
            archivedRevision = revision;
          },
        });
      }
      if (
        !scopeIsCurrent() ||
        deviceId !== useWebStore.getState().selectedDeviceId ||
        projectId !== projectResourceId ||
        projectResourceIdentityRef.current !== `${deviceId}:${projectId}` ||
        activeRevision === undefined ||
        (archivedExpandedRef.current && archivedRevision === undefined)
      )
        return;
      if (
        BigInt(activeRevision) < BigInt(normalizedRevision) ||
        (archivedExpandedRef.current && BigInt(archivedRevision as string) < BigInt(normalizedRevision))
      )
        return;
      const previousCommitted = sessionPreferenceRevisionRef.current.get(
        revisionKey,
      );
      const committedRevision =
        previousCommitted && BigInt(activeRevision) < BigInt(previousCommitted)
          ? previousCommitted
          : activeRevision;
      sessionPreferenceRevisionRef.current.set(revisionKey, committedRevision);
      const currentPending = pendingPreferenceRevisionRef.current;
      if (
        currentPending &&
        currentPending.scope === capturedPreferenceScope &&
        currentPending.generation === capturedScopeGeneration &&
        BigInt(currentPending.revision) <= BigInt(normalizedRevision)
      ) {
        clearPendingPreferenceRevisionForScope(
          capturedPreferenceScope,
          capturedScopeGeneration,
        );
      }
    } catch (err) {
      if (isAbortError(err)) return;
      if (!scopeIsCurrent()) return;
      throw err;
    }
  }
  refreshSessionPreferencesRef.current = refreshSessionPreferences;

  async function refreshModelLimits(
    requestDirectory = activeDirectory || projectPathInput.trim(),
    options: { deviceId?: string; signal?: AbortSignal } = {},
  ) {
    const requestDeviceId = options.deviceId || selectedDeviceId;
    if (!requestDeviceId || !requestDirectory) return;
    const generation = ++modelLimitsRequestIdRef.current;
    const requestBackendKind = useWebStore
      .getState()
      .devices.find((device) => device.id === requestDeviceId)?.backendKind;
    if (
      !supportsOpenCode(requestBackendKind) ||
      isPiProjectWorkspaceKey(requestDirectory) ||
      isValidPiSessionId(useWebStore.getState().selectedSessionId)
    ) {
      setModelLimits({});
      return;
    }
    const signal = requestSignal(options.signal);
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
      if (!mountedRef.current) return;
      const currentState = useWebStore.getState();
      if (
        !identityMatches(currentState.selectedDeviceId, requestDeviceId) ||
        isValidPiSessionId(currentState.selectedSessionId) ||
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
      return {
        baseline: diskMessages,
        messages: mergeMessageDelta(
          safeMessages(latestState.messagesBySessionKey[key]),
          diskMessages,
        ),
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
  type RealtimeSnapshotBoundary = { epoch: string; sequence: number; status?: "busy" | "idle" };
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
    const signal = requestSignal(options.signal);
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
    const piUserId = initialState.currentUserId;
    const piRequest = isValidPiSessionId(sessionId) ? capturePiChatRequest(piUserId, requestDeviceId, sessionId) : undefined;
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
    if (piRequest && !isPiChatScopeCurrent(piRequest)) return;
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
    if (piRequest && getPiChatCursor(piUserId, requestDeviceId, sessionId)) {
        const current = useWebStore.getState().messagesBySessionKey[sessionKey(requestDeviceId, sessionId)];
        if (current) setMessages(current);
    } else if (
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
    if (!isValidPiSessionId(sessionId)) {
      void loadTodos(sessionId, {
        deviceId: requestDeviceId,
        requestDirectory,
        signal,
      });
    }
    const isSilent = Boolean(options.silent);
    const shouldShowMessageLoading = !isSilent && !hadCache;
    setMessagesLoading(shouldShowMessageLoading);
    if (!isSilent) setMessagesRefreshing(true);
    if (shouldShowMessageLoading) {
      setBusyAction("loadMessages");
      setError("");
    }
    try {
      if (isValidPiSessionId(sessionId)) {
        // 有本地锚点时只拉增量；没有缓存或锚点失效时 bridge 返回尾部窗口。
        // 先完成请求代际校验，再提交，避免过期响应改写缓存。
        const loaded = await fetchPiChatHistoryDelta(piUserId, requestDeviceId, sessionId, { signal, request: piRequest });
        if (!loaded) return;
        if (!isCurrentMessageRequest(generation, requestDeviceId, requestDirectory, sessionId, signal)) return;
        if (!piRequest || !isPiChatScopeCurrent(piRequest)) return;
        const history = loaded.history;
        const committed = commitPiChatHistoryResult(piUserId, requestDeviceId, sessionId, loaded, { select: true });
        const cursor = getPiChatCursor(piUserId, requestDeviceId, sessionId);
        if (!committed) {
            if (cursor) setSessionStatus(cursor.status);
            return options.realtimeSnapshot && cursor?.epoch === history.cursor.epoch ? cursor : undefined;
        }
        setOlderMessagesAvailable(sessionId, false);
        setSessionStatus(history.status);
        useWebStore.getState().setPiSessionRuntimeStatus(requestDeviceId, requestDirectory, sessionId, history.status);
        if (options.scrollToEnd !== false) scrollMessagesToEnd();
        if (options.realtimeSnapshot) return cursor;
        return;
      }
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
      if (options.realtimeSnapshot)
        return realtimeSnapshotBoundary(result.headers);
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
      if (generation === messageRequestIdRef.current && mountedRef.current) {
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
    const signal = requestSignal(options.signal);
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
        !mountedRef.current ||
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
      if (
        generation === olderMessagesRequestIdRef.current &&
        mountedRef.current
      ) {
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
    const signal = requestSignal(options.signal);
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
        !mountedRef.current ||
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
    incompleteActive,
    incompleteArchived,
    activePreferenceRevision: activePreferenceRevisionRef.current,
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
    scope?: string,
    scopeGeneration?: number,
    requestPreferenceUserId?: { value: string | undefined },
  ) {
    const state = useWebStore.getState();
    return (
      generation === sessionLoadRequestIdRef.current &&
      mountedRef.current &&
      !signal?.aborted &&
      identityMatches(state.selectedDeviceId, deviceId) &&
      (!sessionId || identityMatches(state.selectedSessionId, sessionId)) &&
      (!directory || identityMatches(state.activeProjectPath, directory)) &&
      (!projectIdentity || projectResourceIdentityRef.current === projectIdentity) &&
      (scope === undefined || isCurrentPreferenceScope(scope, scopeGeneration ?? -1)) &&
      (requestPreferenceUserId === undefined || preferenceUserIdRef.current === requestPreferenceUserId.value)
    );
  }

  function isCurrentSessionRevalidation(
    generation: number,
    deviceId: string,
    directory: string,
    signal?: AbortSignal,
    requestPreferenceUserId?: { value: string | undefined },
  ) {
    const state = useWebStore.getState();
    return (
      generation === sessionRevalidationRequestIdRef.current &&
      mountedRef.current &&
      !sessionLoadPendingRef.current &&
      !signal?.aborted &&
      identityMatches(state.selectedDeviceId, deviceId) &&
      identityMatches(state.activeProjectPath, directory) &&
      (requestPreferenceUserId === undefined || preferenceUserIdRef.current === requestPreferenceUserId.value)
    );
  }

  function isCurrentCatalogRequest(
    generation: number,
    deviceId: string,
    directory: string,
    projectId: string,
    signal?: AbortSignal,
    scope = preferenceScopeRef.current,
    scopeGeneration = preferenceScopeGenerationRef.current,
    requestUserId = "",
  ) {
    return (
      generation === sessionRevalidationRequestIdRef.current &&
      mountedRef.current &&
      scope === preferenceScopeRef.current &&
      scopeGeneration === preferenceScopeGenerationRef.current &&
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
    scope = preferenceScopeRef.current,
    scopeGeneration = preferenceScopeGenerationRef.current,
    requestUserId = "",
  ) {
    return (
      generation === archivedRequestIdRef.current &&
      mountedRef.current &&
      scope === preferenceScopeRef.current &&
      scopeGeneration === preferenceScopeGenerationRef.current &&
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
    catalog: { preferenceRevision: number | string },
    deviceId: string,
    projectId: string,
    requestUserId: string,
  ) {
    if (!isCurrentCatalogIdentity(deviceId, projectId, requestUserId)) return false;
    const revision = normalizePreferenceRevision(catalog.preferenceRevision);
    if (revision === undefined) return false;
    const key = `${preferenceScopeRef.current}:${deviceId}:${projectId}`;
    const previous = sessionPreferenceRevisionRef.current.get(key);
    return previous === undefined || BigInt(revision) > BigInt(previous);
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
      mountedRef.current &&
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
    scope = preferenceScopeRef.current,
    scopeGeneration = preferenceScopeGenerationRef.current,
    requestUserId = "",
  ) {
    const state = useWebStore.getState();
    return (
      generation === olderSessionsRequestIdRef.current &&
      mountedRef.current &&
      scope === preferenceScopeRef.current &&
      scopeGeneration === preferenceScopeGenerationRef.current &&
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
      right.id.localeCompare(left.id),
  );
}

function sortSessionsByServerOrder(sessions: Session[]) {
  return [...sessions].sort((left, right) => {
    const leftStarred = left.preferenceState === "starred";
    const rightStarred = right.preferenceState === "starred";
    if (leftStarred !== rightStarred) return leftStarred ? -1 : 1;
    return (
      (right.lastActivityTime || 0) - (left.lastActivityTime || 0) ||
      right.id.localeCompare(left.id)
    );
  });
}

function insertAtIndex<T>(items: T[], value: T, index: number) {
  if (index < 0 || index >= items.length) return [...items, value];
  const next = items.slice();
  next.splice(index, 0, value);
  return next;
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
        title: stringPartValue(project.title),
        accessRole:
          project.accessRole === "owner" ||
          project.accessRole === "operator" ||
          project.accessRole === "viewer"
            ? project.accessRole
            : undefined,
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
              status === "busy" || status === "retry" || status === "attention" || status === "idle",
          ),
        ) as Record<string, "busy" | "retry" | "attention" | "idle">;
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
