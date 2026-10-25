import { useEffect, useRef, useState } from "react";
import {
  Device,
  IncompleteCatalogError,
  ProjectResource,
  RequestError,
  SessionResource,
  isAbortError,
  listDevices,
  listMyShares,
  listResourceProjects,
  listResourceSessions,
  listProjectSessionCatalog,
  logFrontend,
} from "./api";
import { BusyAction } from "./appTypes";
import { errorMessage } from "./appHelpers";
import {
  getIndexedDbSessionTombstoneKeys,
  highResNow,
  subscribeToIndexedDbPurgeSignals,
} from "./indexedDbStorage";
import { SessionStatusDetail, SessionStatusType } from "./sessionStatus";
import { mergePiSessionMetadata, subscribePiSessionMetadata } from "./piSessionMetadata";
import { useWebStore } from "./store";

type UseDeviceResourcesOptions = {
  selectedDeviceId: string;
  setBusyAction: (action: BusyAction | null) => void;
  setSessionStatusValue: (status: SessionStatusType) => void;
  setSessionStatusDetailValue: (detail: SessionStatusDetail) => void;
  refreshProjects: (
    deviceId?: string,
    options?: ProjectRefreshOptions,
  ) => Promise<void>;
};

type ProjectRefreshOptions = {
  signal?: AbortSignal;
  throwOnError?: boolean;
};

type RecentDiscoveryOptions = {
  signal?: AbortSignal;
  activationKey?: string;
  accelerate?: boolean;
  reconnect?: boolean;
};

// A post-reconnect rerun attempt is recorded by the reconnect invocation and
// launched from the pre-gap invocation's settle closure: it inherits the
// reconnect activation's generation and signal so a rerun backoff retry that
// persists a session schedules its session resource refresh for that reconnect
// activation (and cancels when it ends, the device switches, or the hook
// unmounts), never the stale pre-gap invocation's.
type ReconnectRerunContext = {
  activationGeneration: number;
  signal?: AbortSignal;
};

const CATALOG_MAX_CONCURRENCY = 1;
const CATALOG_MAX_RETRIES = 4;
const CATALOG_RETRY_BASE_MS = 150;
const CATALOG_RETRY_MAX_MS = 10_000;
const CATALOG_REFRESH_DEBOUNCE_MS = 25;

function isTerminalCatalogError(error: unknown): boolean {
  return error instanceof RequestError && (
    error.code === "invalid_session_catalog" ||
    error.code === "project_not_found" ||
    error.code === "project_scope_invalid" ||
    error.code === "session_catalog_unsupported" ||
    error.status === 403 ||
    error.status === 404
  );
}

export function useDeviceResources({
  selectedDeviceId,
  setBusyAction,
  setSessionStatusValue,
  setSessionStatusDetailValue,
  refreshProjects,
}: UseDeviceResourcesOptions) {
  const [devicesRefreshing, setDevicesRefreshing] = useState(false);
  const devicesLoaded = useWebStore((state) => state.devicesLoaded);
  const [projectResources, setProjectResources] = useState<ProjectResource[]>(
    [],
  );
  const [sessionResources, setSessionResources] = useState<SessionResource[]>(
    [],
  );
  const [mySharedProjects, setMySharedProjects] = useState<ProjectResource[]>(
    [],
  );
  const [mySharedSessions, setMySharedSessions] = useState<SessionResource[]>(
    [],
  );
  const refreshGeneration = useRef(0);
  const projectResourcesGenerationRef = useRef(0);
  const sessionResourcesGenerationRef = useRef(0);
  // Each resource list resets on refresh start and sets only on authoritative
  // success, so callers can distinguish "a real authoritative snapshot landed"
  // from "a swallowed failure left the stale list in place". First-snapshot
  // purge (which deletes durable drafts by absence from authorization) must
  // gate on this so a 503 cannot be misread as "no projects authorized".
  const [projectsAuthoritativelyFetched, setProjectsAuthoritativelyFetched] = useState(false);
  const [sessionsAuthoritativelyFetched, setSessionsAuthoritativelyFetched] = useState(false);
  const recentDiscoveryGenerationRef = useRef(0);
  // A reconnect rerun is valid only for the active device/route activation, not
  // for the latest discovery invocation: ordinary same-activation discovery and
  // project metadata refreshes must never cancel a queued reconnect rerun, while
  // a device switch or route reactivation invalidates it.
  const recentDiscoveryActivationGenerationRef = useRef(0);
  // In-flight /api/shares/mine responses are valid only for the latest
  // refresh: purge signals, explicit setters, and scope resets invalidate them
  // so a pre-purge response can never repopulate the shared resource lists.
  const mySharedGenerationRef = useRef(0);
  const recentDiscoveryCompletedRef = useRef(new Set<string>());
  const recentDiscoveryIncompleteRef = useRef(new Set<string>());
  const recentDiscoveryActivationKeyRef = useRef("");
  const recentDiscoveryInFlightRef = useRef(new Map<string, Promise<boolean>>());
  const recentDiscoveryRetryCountsRef = useRef(new Map<string, number>());
  const recentDiscoveryTimersRef = useRef(
    new Map<
      string,
      { timer: ReturnType<typeof setTimeout>; signal?: AbortSignal }
    >(),
  );
  const recentDiscoveryQueueRef = useRef<Array<() => void>>([]);
  const recentDiscoveryActiveRef = useRef(0);
  const recentDiscoveryRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recentDiscoveryDisposedRef = useRef(false);
  // Keys whose pre-gap catalog request was still in flight when a reconnect
  // arrived: a fresh scan must run once that request settles instead of merely
  // reusing it and marking the reconnect complete. The rerun is launched from
  // the pre-gap invocation's settle closure but belongs to the reconnect
  // activation that recorded it: that activation's generation and signal
  // govern its abort handling, backoff retries, and the session resource
  // refresh scheduled by a retry that persists a session, never the stale
  // pre-gap invocation's.
  const recentDiscoveryRerunRef = useRef(
    new Map<
      string,
      {
        activationGeneration: number;
        signal?: AbortSignal;
      }
    >(),
  );
  const latestVisibleDeviceIds = useRef(
    new Set(useWebStore.getState().devices.map((device) => device.id)),
  );
  const deviceCleanupChain = useRef(Promise.resolve());

  const clearRecentDiscoveryTimers = () => {
    for (const entry of recentDiscoveryTimersRef.current.values()) {
      clearTimeout(entry.timer);
    }
    recentDiscoveryTimersRef.current.clear();
  };

  const clearRecentDiscoveryCompleted = (deviceId: string) => {
    const prefix = `${deviceId}:`;
    for (const key of recentDiscoveryCompletedRef.current) {
      if (key.startsWith(prefix)) recentDiscoveryCompletedRef.current.delete(key);
    }
  };

  const clearRecentDiscoveryIncomplete = (deviceId: string) => {
    const prefix = `${deviceId}:`;
    for (const key of recentDiscoveryIncompleteRef.current) {
      if (key.startsWith(prefix)) recentDiscoveryIncompleteRef.current.delete(key);
    }
  };

  const acquireCatalogSlot = () => {
    if (recentDiscoveryActiveRef.current < CATALOG_MAX_CONCURRENCY) {
      recentDiscoveryActiveRef.current += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) =>
      recentDiscoveryQueueRef.current.push(resolve),
    );
  };

  const releaseCatalogSlot = () => {
    const next = recentDiscoveryQueueRef.current.shift();
    if (next) next();
    else recentDiscoveryActiveRef.current -= 1;
  };

  const scheduleSessionResourcesRefresh = (signal?: AbortSignal) => {
    if (recentDiscoveryDisposedRef.current || signal?.aborted) return;
    if (recentDiscoveryRefreshTimerRef.current) {
      clearTimeout(recentDiscoveryRefreshTimerRef.current);
    }
    recentDiscoveryRefreshTimerRef.current = setTimeout(() => {
      recentDiscoveryRefreshTimerRef.current = null;
      if (!recentDiscoveryDisposedRef.current && !signal?.aborted) {
        void refreshSessionResources({ signal });
      }
    }, CATALOG_REFRESH_DEBOUNCE_MS);
  };

  // Keep authorized resource cards current from the device status index. This
  // is a display-only merge: it never adds a session or changes its grant.
  useEffect(() => {
    return subscribePiSessionMetadata((event) => {
      if (!event.refs.length) return;
      if (useWebStore.getState().currentUserId !== event.userId) return;
      setSessionResources((current) => mergePiSessionMetadata(current, event.refs));
    });
  }, []);

  useEffect(() => {
    return () => {
      recentDiscoveryDisposedRef.current = true;
      clearRecentDiscoveryTimers();
      if (recentDiscoveryRefreshTimerRef.current) {
        clearTimeout(recentDiscoveryRefreshTimerRef.current);
        recentDiscoveryRefreshTimerRef.current = null;
      }
      recentDiscoveryInFlightRef.current.clear();
      recentDiscoveryRerunRef.current.clear();
    };
  }, []);

  const previousSelectedDeviceRef = useRef(selectedDeviceId);
  useEffect(() => {
    if (previousSelectedDeviceRef.current === selectedDeviceId) return;
    previousSelectedDeviceRef.current = selectedDeviceId;
    // A device switch invalidates any in-flight discovery pass and its
    // per-project retry timers so stale work can never update the new device.
    recentDiscoveryGenerationRef.current += 1;
    recentDiscoveryActivationGenerationRef.current += 1;
    clearRecentDiscoveryTimers();
    if (recentDiscoveryRefreshTimerRef.current) {
      clearTimeout(recentDiscoveryRefreshTimerRef.current);
      recentDiscoveryRefreshTimerRef.current = null;
    }
  }, [selectedDeviceId]);

  // A purge (local or cross-tab) must synchronously invalidate the resource-list
  // generation before the durable tombstone transaction commits so an in-flight
  // response whose eligibility snapshot preceded the purge cannot commit
  // afterward, and must immediately drop the affected entries from hook-visible
  // resource state while preserving unrelated entries. The subscriber only
  // mutates local hook state, so it can never broadcast a loop back into a purge.
  useEffect(() => {
    return subscribeToIndexedDbPurgeSignals((signal) => {
      // Owner-scoped attachment purge signals carry `ownerUserId` and target
      // only the attachment store. They must NOT strip resource lists or
      // shared lists on the same device/session of another owner.
      const isAttachmentOwnerScoped =
        typeof (signal as { ownerUserId?: string }).ownerUserId === "string" &&
        (signal as { ownerUserId?: string }).ownerUserId !== "";
      if (isAttachmentOwnerScoped && signal.scope !== "global" && signal.scope !== "message-cache-clear" && signal.scope !== "attachment-cache-clear") {
        return;
      }
      if (signal.scope === "session") {
        sessionResourcesGenerationRef.current += 1;
        mySharedGenerationRef.current += 1;
        const { deviceId, sessionId } = signal;
        setSessionResources((current) =>
          current.filter(
            (session) =>
              !(session.deviceId === deviceId && session.id === sessionId),
          ),
        );
        setMySharedSessions((current) =>
          current.filter(
            (session) =>
              !(session.deviceId === deviceId && session.id === sessionId),
          ),
        );
        return;
      }
      if (signal.scope === "device") {
        sessionResourcesGenerationRef.current += 1;
        projectResourcesGenerationRef.current += 1;
        mySharedGenerationRef.current += 1;
        const deviceId = signal.deviceId;
        setSessionResources((current) =>
          current.filter((session) => session.deviceId !== deviceId),
        );
        setMySharedSessions((current) =>
          current.filter((session) => session.deviceId !== deviceId),
        );
        setProjectResources((current) =>
          current.filter((project) => project.deviceId !== deviceId),
        );
        setMySharedProjects((current) =>
          current.filter((project) => project.deviceId !== deviceId),
        );
        return;
      }
      if (signal.scope === "project") {
        sessionResourcesGenerationRef.current += 1;
        projectResourcesGenerationRef.current += 1;
        mySharedGenerationRef.current += 1;
        const { deviceId, projectPath } = signal;
        // A project purge is scoped to one directory on one device: only that
        // project and the sessions living under it are dropped. Same-device
        // other directories and every other device stay visible, so a project
        // deletion can never be misread as a device-wide or account-wide
        // revocation.
        setProjectResources((current) =>
          current.filter(
            (project) =>
              !(
                project.deviceId === deviceId &&
                project.directory === projectPath
              ),
          ),
        );
        setMySharedProjects((current) =>
          current.filter(
            (project) =>
              !(
                project.deviceId === deviceId &&
                project.directory === projectPath
              ),
          ),
        );
        setSessionResources((current) =>
          current.filter(
            (session) =>
              !(
                session.deviceId === deviceId &&
                session.directory === projectPath
              ),
          ),
        );
        setMySharedSessions((current) =>
          current.filter(
            (session) =>
              !(
                session.deviceId === deviceId &&
                session.directory === projectPath
              ),
          ),
        );
        return;
      }
      // Only an explicit global purge clears every list: an unknown future
      // scope must fall through untouched rather than wipe all resources.
      if (signal.scope === "global") {
        sessionResourcesGenerationRef.current += 1;
        projectResourcesGenerationRef.current += 1;
        mySharedGenerationRef.current += 1;
        setSessionResources([]);
        setMySharedSessions([]);
        setMySharedProjects([]);
        setProjectResources([]);
      }
    });
  }, []);

  const setDevices = useWebStore((state) => state.setDevices);
  const setDevicesLoaded = useWebStore((state) => state.setDevicesLoaded);
  const setSelectedDeviceId = useWebStore((state) => state.setSelectedDeviceId);
  const setProjectPath = useWebStore((state) => state.setProjectPath);
  const setActiveProjectPath = useWebStore(
    (state) => state.setActiveProjectPath,
  );
  const setSessions = useWebStore((state) => state.setSessions);
  const setSelectedSessionId = useWebStore(
    (state) => state.setSelectedSessionId,
  );
  const setMessages = useWebStore((state) => state.setMessages);
  const setModelLimits = useWebStore((state) => state.setModelLimits);
  const purgeDeviceData = useWebStore((state) => state.purgeDeviceData);
  const restoreDeviceData = useWebStore((state) => state.restoreDeviceData);
  const restoreSessionData = useWebStore((state) => state.restoreSessionData);

  function clearDeviceWorkspaceState() {
    setProjectPath("");
    setActiveProjectPath("");
    setSessions([]);
    setSelectedSessionId("");
    setMessages([]);
    setModelLimits({});
    setSessionStatusValue("unknown");
    setSessionStatusDetailValue({ type: "unknown" });
  }

  async function refreshDevices(options: { silent?: boolean } = {}) {
    const generation = ++refreshGeneration.current;
    const authoritativeListStartedAt = highResNow();
    const cachedDevices = useWebStore.getState().devices;
    void logFrontend("info", "frontend devices cache checked", {
      cacheCount: cachedDevices.length,
      cacheHit: cachedDevices.length > 0,
      selectedDeviceID: selectedDeviceId,
    });
    if (!options.silent && cachedDevices.length === 0)
      setBusyAction("refreshDevices");
    setDevicesRefreshing(true);
    try {
      const data = await listDevices();
      if (generation !== refreshGeneration.current) return;
      const nextDevices = Array.isArray(data.devices) ? data.devices : [];
      const previousVisibleDeviceIds = latestVisibleDeviceIds.current;
      const rawVisibleDeviceIds = new Set(
        nextDevices.map((device) => device.id),
      );
      const removedDeviceIds = Array.from(previousVisibleDeviceIds).filter(
        (deviceId) => !rawVisibleDeviceIds.has(deviceId),
      );
      // Await tombstone eligibility before applying the visible list, chained
      // after any still-queued purge so an older removal cannot write a newer
      // tombstone after our eligibility read. Devices whose newer tombstone
      // cannot be lifted stay filtered instead of exposing stale authorization.
      const apply = deviceCleanupChain.current.then(async () => {
        if (generation !== refreshGeneration.current) return;
        const nextVisible: Device[] = [];
        for (const device of nextDevices) {
          const eligible = await restoreDeviceData(
            device.id,
            authoritativeListStartedAt,
          );
          if (eligible !== false) nextVisible.push(device);
        }
        const nextVisibleDeviceIds = new Set(
          nextVisible.map((device) => device.id),
        );
        latestVisibleDeviceIds.current = nextVisibleDeviceIds;
        const nextSelectedDeviceId = nextVisible.some(
          (device) => device.id === selectedDeviceId,
        )
          ? selectedDeviceId
          : nextVisible[0]?.id || "";
        setDevices(nextVisible);
        setSelectedDeviceId(nextSelectedDeviceId);
        setDevicesLoaded(true);
        void logFrontend("info", "frontend devices loaded", {
          count: nextVisible.length,
          deviceIDs: nextVisible.map((device) => device.id),
          selectedDeviceID: nextSelectedDeviceId,
        });
        if (selectedDeviceId && nextSelectedDeviceId !== selectedDeviceId) {
          clearDeviceWorkspaceState();
        }
        for (const deviceId of removedDeviceIds) {
          if (!latestVisibleDeviceIds.current.has(deviceId))
            await purgeDeviceData(deviceId);
        }
      });
      deviceCleanupChain.current = apply.catch(() => undefined);
      await apply;
    } catch (err) {
      void logFrontend("warn", "frontend devices refresh failed", {
        cacheCount: useWebStore.getState().devices.length,
        error: errorMessage(err),
        selectedDeviceID: selectedDeviceId,
      });
      throw err;
    } finally {
      setDevicesRefreshing(false);
      if (!options.silent && cachedDevices.length === 0) setBusyAction(null);
    }
  }

  async function refreshSessionResources(options: { signal?: AbortSignal } = {}) {
    const generation = ++sessionResourcesGenerationRef.current;
    setSessionsAuthoritativelyFetched(false);
    // Capture the authoritative request start time before the list request so a
    // tombstone written after this request began can never be removed by its
    // (potentially stale) response.
    const authoritativeListStartedAt = highResNow();
    try {
      const data = await listResourceSessions({ signal: options.signal });
      if (generation !== sessionResourcesGenerationRef.current || options.signal?.aborted) return;
      const nextSessions = Array.isArray(data.sessions) ? data.sessions : [];
      // Await tombstone eligibility before applying the visible list: a session
      // whose newer tombstone cannot be lifted stays filtered instead of
      // exposing stale authorization, and its created-session mark is kept.
      const visibleSessions = await sessionRestoreEligibility(
        nextSessions,
        authoritativeListStartedAt,
      );
      if (generation !== sessionResourcesGenerationRef.current || options.signal?.aborted) return;
      setSessionResources(visibleSessions);
      // A session listed by the authoritative resource list is authorized again:
      // lift any earlier session tombstone (only if this list predates it) and
      // stop treating it as a locally-created in-flight session.
      const store = useWebStore.getState();
      for (const session of visibleSessions) {
        if (session.deviceId && session.id) {
          store.unmarkCreatedSession(session.deviceId, session.id);
        }
      }
      setSessionsAuthoritativelyFetched(true);
    } catch (err) {
      if (isAbortError(err) || options.signal?.aborted) return;
      void logFrontend("warn", "session resources refresh failed", {
        error: errorMessage(err),
      });
    }
  }

  // Filters a resource list to entries the authoritative response is allowed
  // to show, awaiting each tombstone restoration so a newer tombstone written
  // after this request began keeps its session filtered and fail-closed. When
  // the tombstone eligibility lookup itself fails, the caller fails closed too:
  // it preserves the current snapshot and created-session marks instead of
  // applying or filtering this (potentially stale) response.
  async function sessionRestoreEligibility(
    sessions: SessionResource[],
    authoritativeListStartedAt: number,
  ): Promise<SessionResource[]> {
    let tombstoneKeys: string[];
    try {
      tombstoneKeys = await getIndexedDbSessionTombstoneKeys();
    } catch (err) {
      throw new Error(
        `session tombstone eligibility lookup failed: ${errorMessage(err)}`,
        { cause: err },
      );
    }
    if (tombstoneKeys.length === 0) return sessions;
    const tombstoned = new Set(tombstoneKeys);
    const visible: SessionResource[] = [];
    for (const session of sessions) {
      if (!session.deviceId || !session.id) {
        visible.push(session);
        continue;
      }
      const key = `${session.deviceId}:${session.id}`;
      if (!tombstoned.has(key)) {
        visible.push(session);
        continue;
      }
      const eligible = await restoreSessionData(
        session.deviceId,
        session.id,
        authoritativeListStartedAt,
      );
      // A failed restore leaves the tombstone in place, so the session stays
      // fail-closed until a later authoritative refresh.
      if (eligible !== false) visible.push(session);
    }
    return visible;
  }

  async function discoverRecentDeviceSessions(deviceId = selectedDeviceId, options: RecentDiscoveryOptions = {}) {
    const generation = ++recentDiscoveryGenerationRef.current;
    const signal = options.signal;
    const activationKey = options.activationKey || "manual";
    const projects = projectResources.filter((project) => project.deviceId === deviceId);
    // Set when this pass waited for a post-reconnect fresh scan to settle, so a
    // reconnect superseded by a newer same-activation invocation can still
    // surface sessions persisted only by its rerun.
    let awaitedRerun = false;

    if (activationKey !== recentDiscoveryActivationKeyRef.current) {
      recentDiscoveryActivationKeyRef.current = activationKey;
      // A manual route reactivation may attempt a terminal-incomplete catalog
      // once again; genuinely completed projects stay deduped.
      clearRecentDiscoveryIncomplete(deviceId);
      // A route reactivation is a new activation: queued reconnect reruns of
      // the previous activation must not fire for it.
      recentDiscoveryActivationGenerationRef.current += 1;
    }
    // Captured after any reactivation bump: it stays stable across ordinary
    // same-activation discovery invocations, so a session resource refresh
    // scheduled by this invocation's (or a rerun's) attempt remains valid
    // across them.
    const activationGeneration = recentDiscoveryActivationGenerationRef.current;
    if (options.reconnect) {
      // A genuine Agent/event reconnect refetches each completed project once
      // for this activation/device and may attempt a terminal-incomplete
      // catalog once again. In-flight requests remain single-flighted.
      clearRecentDiscoveryCompleted(deviceId);
      clearRecentDiscoveryIncomplete(deviceId);
    }

    // When this activation ends (route change, unmount, or device switch) its
    // pending retry timers must be cleared rather than left to fire no-ops.
    signal?.addEventListener(
      "abort",
      () => {
        for (const [key, entry] of recentDiscoveryTimersRef.current) {
          if (entry.signal === signal) {
            clearTimeout(entry.timer);
            recentDiscoveryTimersRef.current.delete(key);
          }
        }
      },
      { once: true },
    );

    const beginProjectAttempt = (
      key: string,
      project: ProjectResource,
      isRetry: boolean,
      rerun?: ReconnectRerunContext,
    ): Promise<boolean> => {
      const promise = runProjectAttempt(key, project, isRetry, rerun);
      recentDiscoveryInFlightRef.current.set(key, promise);
      void promise.finally(() => {
        if (recentDiscoveryInFlightRef.current.get(key) === promise) {
          recentDiscoveryInFlightRef.current.delete(key);
        }
        maybeRunReconnectRerun(key, project);
      });
      return promise;
    };

    const runProjectAttempt = (
      key: string,
      project: ProjectResource,
      isRetry: boolean,
      rerun?: ReconnectRerunContext,
    ): Promise<boolean> => {
      // A rerun attempt follows the reconnect activation that recorded it; a
      // normal attempt follows the invocation running it.
      const attemptSignal = rerun?.signal ?? signal;
      const attemptActivationGeneration =
        rerun?.activationGeneration ?? activationGeneration;
      // A success or incomplete that persists a session schedules a session
      // resource refresh only while the attempt still belongs to the active
      // route/device activation and its signal is live: a device switch,
      // activation end, or unmount suppresses it, while an ordinary
      // same-activation discovery invocation (which never bumps the activation
      // generation) must not, so a reconnect rerun's backoff retry still
      // surfaces the session it persists even after a newer ordinary invocation
      // landed. The global discovery invocation generation must never gate this.
      const attemptRefreshIsCurrent = () =>
        !recentDiscoveryDisposedRef.current &&
        !attemptSignal?.aborted &&
        attemptActivationGeneration ===
          recentDiscoveryActivationGenerationRef.current;
      const attempt = async () => {
        if (recentDiscoveryDisposedRef.current || attemptSignal?.aborted) return false;
        await acquireCatalogSlot();
        try {
          if (recentDiscoveryDisposedRef.current || attemptSignal?.aborted) return false;
          await listProjectSessionCatalog(project.id, deviceId, "active", undefined, { signal: attemptSignal });
          recentDiscoveryCompletedRef.current.add(key);
          recentDiscoveryRetryCountsRef.current.delete(key);
          if (isRetry && attemptRefreshIsCurrent()) {
            scheduleSessionResourcesRefresh(attemptSignal);
          }
          return true;
        } catch (err) {
          if (recentDiscoveryDisposedRef.current || attemptSignal?.aborted || isAbortError(err)) return false;
          if (recentDiscoveryCompletedRef.current.has(key)) return true;
          if (err instanceof IncompleteCatalogError) {
            // A truncated-without-cursor catalog is deterministic terminal for
            // this project/activation: stop exponential retries, retain the
            // safe partial resources Cloud already persisted by refreshing
            // session resources once, and never hot-loop the expensive scan.
            // A later manual route reactivation or reconnect may attempt once
            // again.
            recentDiscoveryIncompleteRef.current.add(key);
            recentDiscoveryRetryCountsRef.current.delete(key);
            const pending = recentDiscoveryTimersRef.current.get(key);
            if (pending) {
              clearTimeout(pending.timer);
              recentDiscoveryTimersRef.current.delete(key);
            }
            void logFrontend("warn", "recent session catalog discovery incomplete", {
              error: errorMessage(err),
              projectID: project.id,
              activationKey,
            });
            if (attemptRefreshIsCurrent()) {
              scheduleSessionResourcesRefresh(attemptSignal);
            }
            return true;
          }
          if (isTerminalCatalogError(err)) {
            recentDiscoveryIncompleteRef.current.add(key);
            recentDiscoveryRetryCountsRef.current.delete(key);
            const pending = recentDiscoveryTimersRef.current.get(key);
            if (pending) {
              clearTimeout(pending.timer);
              recentDiscoveryTimersRef.current.delete(key);
            }
            void logFrontend("warn", "recent session catalog discovery rejected", {
              error: errorMessage(err),
              projectID: project.id,
              activationKey,
            });
            return true;
          }
          void logFrontend("warn", "recent session catalog discovery failed", {
            error: errorMessage(err),
            projectID: project.id,
            activationKey,
          });
          scheduleProjectRetry(key, project, rerun);
          return false;
        } finally {
          releaseCatalogSlot();
        }
      };
      return attempt();
    };

    const scheduleProjectRetry = (
      key: string,
      project: ProjectResource,
      rerun?: ReconnectRerunContext,
    ) => {
      const attemptSignal = rerun?.signal ?? signal;
      if (recentDiscoveryDisposedRef.current || attemptSignal?.aborted) return;
      const attempt = (recentDiscoveryRetryCountsRef.current.get(key) || 0) + 1;
      if (attempt > CATALOG_MAX_RETRIES) {
        recentDiscoveryIncompleteRef.current.add(key);
        recentDiscoveryRetryCountsRef.current.delete(key);
        void logFrontend("warn", "recent session catalog discovery retries exhausted", {
          projectID: project.id,
          activationKey,
        });
        return;
      }
      recentDiscoveryRetryCountsRef.current.set(key, attempt);
      const delay = Math.min(
        CATALOG_RETRY_BASE_MS * 2 ** (attempt - 1),
        CATALOG_RETRY_MAX_MS,
      );
      const existing = recentDiscoveryTimersRef.current.get(key);
      if (existing) clearTimeout(existing.timer);
      const timer = setTimeout(() => {
        if (recentDiscoveryTimersRef.current.get(key)?.timer === timer) {
          recentDiscoveryTimersRef.current.delete(key);
        }
        if (recentDiscoveryDisposedRef.current || attemptSignal?.aborted) return;
        if (recentDiscoveryInFlightRef.current.has(key)) return;
        void beginProjectAttempt(key, project, true, rerun);
      }, delay);
      recentDiscoveryTimersRef.current.set(key, { timer, signal: attemptSignal });
    };

    // Runs exactly one fresh catalog scan for a project whose pre-gap request
    // was still in flight when a reconnect arrived, coalescing every reconnect
    // that landed during that window. Cancelled on unmount, activation end, or
    // device switch, and superseded attempts stay single-flighted.
    const maybeRunReconnectRerun = (
      key: string,
      project: ProjectResource,
    ) => {
      const rerun = recentDiscoveryRerunRef.current.get(key);
      if (!rerun) return;
      recentDiscoveryRerunRef.current.delete(key);
      if (recentDiscoveryDisposedRef.current || rerun.signal?.aborted) return;
      // The rerun belongs to the active device/route activation only: a device
      // switch or route reactivation cancels it, while an ordinary same-activation
      // discovery invocation must not.
      if (rerun.activationGeneration !== recentDiscoveryActivationGenerationRef.current) return;
      if (recentDiscoveryInFlightRef.current.has(key)) return;
      const pending = recentDiscoveryTimersRef.current.get(key);
      if (pending) {
        clearTimeout(pending.timer);
        recentDiscoveryTimersRef.current.delete(key);
      }
      // Completion is per attempt/epoch: the pre-gap request settling as success
      // after the reconnect was recorded must not mark this fresh scan complete.
      // Clear it so the rerun's own outcome governs the current epoch: a failure
      // stays retryable via backoff and an incomplete stays terminal, instead of
      // being masked by the older request's success.
      recentDiscoveryCompletedRef.current.delete(key);
      // The rerun and any backoff retry it spawns belong to the reconnect
      // activation that recorded it, not the pre-gap invocation whose closure
      // is running this. A retry that persists a session schedules its session
      // resource refresh with the reconnect activation's generation and signal,
      // so the session is surfaced even after the reconnect pass itself already
      // completed and even after an ordinary same-activation invocation landed,
      // and the retry is cancelled when the reconnect activation ends, the
      // device switches, or the hook unmounts.
      void beginProjectAttempt(key, project, false, {
        activationGeneration: rerun.activationGeneration,
        signal: rerun.signal,
      });
    };

    const discover = (project: ProjectResource): Promise<boolean> => {
      const key = `${deviceId}:${project.id}`;
      const existing = recentDiscoveryInFlightRef.current.get(key);
      if (existing) {
        if (options.reconnect && !signal?.aborted) {
          // A reconnect while the pre-gap catalog request is still in flight
          // must not merely reuse that request (it may predate the disconnect)
          // and mark the reconnect complete: record that a fresh scan is
          // required once the in-flight request settles. Multiple reconnects in
          // the same window coalesce into the single rerun.
          recentDiscoveryRerunRef.current.set(key, {
            activationGeneration:
              recentDiscoveryActivationGenerationRef.current,
            signal,
          });
          // The reconnect pass completes only once the required fresh scan
          // settles: the pre-gap request's settle handler fires the rerun, so
          // wait for it here before this pass refreshes session resources.
          // Otherwise the pass would refresh before the rerun and stop, never
          // surfacing sessions persisted only by the rerun. The pass reports
          // the rerun's own outcome (a cancelled rerun defers to the pre-gap
          // request's).
          return existing.then(async () => {
            const rerun = recentDiscoveryInFlightRef.current.get(key);
            if (rerun && rerun !== existing) {
              awaitedRerun = true;
              return await rerun;
            }
            return existing;
          });
        }
        return existing;
      }
      if (recentDiscoveryCompletedRef.current.has(key)) return Promise.resolve(true);
      if (recentDiscoveryIncompleteRef.current.has(key)) return Promise.resolve(true);
      const pending = recentDiscoveryTimersRef.current.get(key);
      if (pending) {
        clearTimeout(pending.timer);
        recentDiscoveryTimersRef.current.delete(key);
      }
      if (options.accelerate) {
        recentDiscoveryRetryCountsRef.current.delete(key);
      }
      return beginProjectAttempt(key, project, false);
    };

    if (projects.length === 0) return !signal?.aborted;
    let allComplete = true;
    let next = 0;
    const worker = async () => {
      while (next < projects.length && !signal?.aborted) {
        const completed = await discover(projects[next++]);
        if (!completed) allComplete = false;
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(CATALOG_MAX_CONCURRENCY, projects.length) },
        worker,
      ),
    );
    if (
      !signal?.aborted &&
      (generation === recentDiscoveryGenerationRef.current || awaitedRerun)
    ) {
      await refreshSessionResources({ signal });
    }
    return !signal?.aborted && allComplete;
  }

  async function refreshProjectResources(options: ProjectRefreshOptions = {}) {
    const signal = options.signal;
    if (signal?.aborted) return [];
    const generation = ++projectResourcesGenerationRef.current;
    setProjectsAuthoritativelyFetched(false);
    try {
      const data = await listResourceProjects({ signal });
      if (generation !== projectResourcesGenerationRef.current || signal?.aborted) return [];
      const nextProjects = Array.isArray(data.projects) ? data.projects : [];
      setProjectResources(nextProjects);
      setProjectsAuthoritativelyFetched(true);
      return nextProjects;
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) return projectResources;
      void logFrontend("warn", "project resources refresh failed", {
        error: errorMessage(err),
      });
      if (options.throwOnError) throw err;
      return projectResources;
    }
  }

  async function refreshMyShares() {
    const generation = ++mySharedGenerationRef.current;
    try {
      const data = await listMyShares();
      if (generation !== mySharedGenerationRef.current) return;
      setMySharedProjects(Array.isArray(data.projects) ? data.projects : []);
      setMySharedSessions(Array.isArray(data.sessions) ? data.sessions : []);
    } catch (err) {
      if (generation !== mySharedGenerationRef.current) return;
      void logFrontend("warn", "my shares refresh failed", {
        error: errorMessage(err),
      });
      setMySharedProjects([]);
      setMySharedSessions([]);
    }
  }

  async function refreshProjectsAndResources(
    options: ProjectRefreshOptions = {},
  ) {
    await refreshProjects(undefined, options);
    return refreshProjectResources(options);
  }

  function selectDevice(deviceId: string) {
    if (deviceId !== selectedDeviceId) {
      clearDeviceWorkspaceState();
    }
    setSelectedDeviceId(deviceId);
  }

  return {
    clearDeviceWorkspaceState,
    devicesLoaded,
    devicesRefreshing,
    mySharedProjects,
    mySharedSessions,
    projectsAuthoritativelyFetched,
    sessionsAuthoritativelyFetched,
    projectResources,
    refreshDevices,
    refreshMyShares,
    refreshProjectResources,
    refreshProjectsAndResources,
    refreshSessionResources,
    discoverRecentDeviceSessions,
    selectDevice,
    sessionResources,
    setMySharedProjects: (projects: ProjectResource[]) => {
      // An explicit setter (logout, scope reset) supersedes any in-flight
      // share list response so it can never repopulate the cleared lists.
      ++mySharedGenerationRef.current;
      setMySharedProjects(projects);
    },
    setMySharedSessions: (sessions: SessionResource[]) => {
      ++mySharedGenerationRef.current;
      setMySharedSessions(sessions);
    },
    setProjectResources: (projects: ProjectResource[], options?: { authoritative?: boolean }) => {
      ++projectResourcesGenerationRef.current;
      if (options?.authoritative) {
        // A known-authoritative list came from a caller that fetched the
        // resource list itself (e.g. manual project open) — the snapshot is
        // already valid, so the first-snapshot purge gate can rely on it.
        // Logout/reset callers must NOT pass this flag, so the cleared
        // state is never misread as a positive authorization.
        setProjectsAuthoritativelyFetched(true);
      }
      setProjectResources(projects);
    },
    setSessionResources: (sessions: SessionResource[]) => {
      ++sessionResourcesGenerationRef.current;
      setSessionResources(sessions);
    },
  };
}
