import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import {
  isNotFoundOrForbiddenError,
  getPiSession,
  isPiProjectWorkspaceKey,
  isValidPiSessionId,
  listPiProjects,
  logFrontend,
  piProjectWorkspaceKey,
  resolveProject,
  resolveSession,
  supportsOpenCode,
  supportsPi,
  type PiProject,
  type ProjectResource,
  type SessionResource,
} from "./api";
import { AppRoute, WorkspaceRoute, isWorkspaceRoute, parseRoute, parentRoute, routeToPath } from "./routes";
import type { LoadSessionsOptions } from "./useProjectSessions";
import { useWebStore } from "./store";
import { sessionProjectIndexKey, sessionProjectIndexSessionId } from "./pending";
import {
  bumpAuthorizationScopeGeneration,
  deleteUnauthorizedProjectAttachmentDrafts,
} from "./promptAttachmentDraftDb";
import { normalizeTimestamp, sessionActivityTime } from "./sessionActivity";

type RouteHydrationOptions = {
  devices: Array<{ id: string; name: string; backendKind?: "opencode" | "pi" | "hybrid" }>;
  currentUserId?: string;
  devicesLoaded: boolean;
  isMobileConsole: boolean;
  resourcesReady: boolean;
  // True only after each resource fetch has actually returned authoritative
  // data (not a swallowed 503). The first-snapshot attachment cleanup deletes
  // durable drafts by absence from authorization and must never run unless
  // both project and session fetches have authoritatively succeeded.
  projectsAuthoritativelyFetched: boolean;
  sessionsAuthoritativelyFetched: boolean;
  projectResources: ProjectResource[];
  sessionResources: SessionResource[];
  activeDirectory: string;
  selectedDeviceId: string;
  selectedSessionId: string;
  loadProjects: (deviceId: string, options?: { signal?: AbortSignal }) => Promise<void>;
  loadSessions: (directory: string, options?: LoadSessionsOptions) => Promise<void>;
  revalidateSessions: (directory: string, options?: { deviceId?: string; preserveSessionId?: string; signal?: AbortSignal; throwOnError?: boolean }) => Promise<void>;
  loadMessages: (sessionId?: string, options?: { deviceId?: string; requestDirectory?: string; silent?: boolean; scrollToEnd?: boolean; force?: boolean; signal?: AbortSignal }) => Promise<void>;
  setSelectedDeviceId: (deviceId: string) => void;
  setActiveProjectPath: (path: string) => void;
  setProjectPath: (path: string) => void;
  bindSelectedSession: (deviceId: string, sessionId: string) => void;
  setError: (error: string) => void;
  clearDeviceWorkspaceState: () => void;
  purgeSessionData: (deviceId: string, sessionId: string) => Promise<void>;
  purgeProjectSessions: (deviceId: string, sessionIds: string[], projectPath?: string, currentUserId?: string) => Promise<void>;
};

export function useRouteHydration({
  devices,
  currentUserId = "",
  devicesLoaded,
  isMobileConsole,
  resourcesReady,
  projectsAuthoritativelyFetched,
  sessionsAuthoritativelyFetched,
  projectResources,
  sessionResources,
  activeDirectory,
  selectedDeviceId,
  selectedSessionId,
  loadProjects,
  loadSessions,
  revalidateSessions,
  loadMessages,
  setSelectedDeviceId,
  setActiveProjectPath,
  setProjectPath,
  bindSelectedSession,
  setError,
  clearDeviceWorkspaceState,
  purgeSessionData,
  purgeProjectSessions,
}: RouteHydrationOptions) {
  const rawNavigate = useNavigate();
  const navigate = rawNavigate;
  const location = useLocation();
  const requestIdRef = useRef(0);
  const previousPathnameRef = useRef<string | undefined>(undefined);
  const previousAuthorizedResourcesRef = useRef<{
    projects: Set<string>;
    sessions: Set<string>;
  } | null>(null);
  // Authoritative snapshots from the run before the current one, used to know
  // which sessions belonged to a project that just lost authorization.
  const previousProjectResourcesRef = useRef<ProjectResource[]>([]);
  const previousSessionResourcesRef = useRef<SessionResource[]>([]);
  // Accumulates every session id ever seen authorized per project on a device,
  // so a revocation still purges sessions whose grants were dropped by the same
  // refresh that revoked the project (the previous snapshot is then empty).
  const knownProjectSessionsRef = useRef(new Map<string, Set<string>>());
  // An initial unauthorized deep link can resolve a session before the
  // authoritative resource lists are ready. Defer the purge/navigation decision
  // until they are, so a transient bootstrap miss is never treated as a
  // definitive revocation.
  const pendingDefinitiveSessionRef = useRef<{
    deviceId: string;
    sessionId: string;
  } | null>(null);
  // The same deferral applies to a definitive project resolution failure: a
  // deep project/session route that resolves 403/404 before the authoritative
  // lists are ready must wait so a transient bootstrap miss is never treated
  // as a definitive project revocation.
  const pendingDefinitiveProjectRef = useRef<{
    deviceId: string;
    projectId: string;
  } | null>(null);
  // Projects confirmed authorized through a direct resolution (a deep link that
  // resolved while the resource lists were still empty or stale). They are
  // granted a single authoritative-list grace cycle for list propagation: the
  // first successful project snapshot treats them as authorized (baseline), and
  // the next successful project snapshot either confirms them (clearing the
  // grace) or revokes them. Scoped by user/device/project and cleared on
  // route/user change so a stale resolution never authorizes a project
  // indefinitely.
  const resolvedProjectGraceRef = useRef(
    new Map<string, { project: ProjectResource; baselineSeen: boolean }>(),
  );
  // Pi projects are authorized by the coding-agent catalog rather than the
  // generic project resource list. Keep the latest successful catalog per
  // user/device so first-snapshot cleanup does not revoke a cold Pi route.
  const piCatalogProjectsRef = useRef(new Map<string, ProjectResource[]>());
  const graceKeyFor = (deviceId: string, projectId: string) =>
    `${currentUserId}:${deviceId}:${projectId}`;
  const piCatalogKeyFor = (deviceId: string) => `${currentUserId}:${deviceId}`;
  const previousGracePathnameRef = useRef<string | undefined>(undefined);
  const previousGraceUserRef = useRef<string | undefined>(undefined);
  // The last authoritative project snapshot reference, so only genuine project
  // snapshots advance the direct-resolution grace cycle (a session-only refresh
  // or route-settle run never burns the window).
  const lastProjectSnapshotRef = useRef<ProjectResource[] | undefined>(
    undefined,
  );
  // The first authoritative snapshot's revocation cleanup must wait until route
  // hydration has settled for the current pathname: a deep project/session link
  // may still be resolving its project, and that resolution is authoritative
  // even when the resource lists are momentarily empty.
  const firstSnapshotPurgeDoneRef = useRef(false);
  const firstSnapshotPurgeInFlightRef = useRef(false);
  const settledPathnameRef = useRef<string | undefined>(undefined);
  // Retry trigger for a superseded first-snapshot sweep: when a sweep aborts
  // because a newer authorization scope arrived between enqueue and execution,
  // it did not emit tombstones or signals and the cleanup is incomplete, so
  // the same effect must run once against the current closure/state. A real
  // IndexedDB/cleanup error leaves firstSnapshotPurgeDoneRef false and lets
  // the next authoritative resource snapshot retry (no tight retry loop on
  // persistent failure). The trigger is bumped only when the in-flight guard
  // is fully cleared in finally, so a superseded run cannot schedule a retry
  // before its own in-flight state is visible to the next effect run.
  const firstSnapshotPurgeRetryPendingRef = useRef(false);
  const [firstSnapshotPurgeRetryTrigger, setFirstSnapshotPurgeRetryTrigger] = useState(0);
  // Hydration retry revision: bumped when a deferred initial-deep-link decision
  // discovers the routed resource IS in the authoritative list (a transient
  // bootstrap miss). Including it in hydrationKey forces the main hydration
  // effect to run once more against the current authoritative list, so the
  // session gets bound/loaded without requiring a fresh pathname change.
  // Bumped at most once per pending marker — repeated resource-list refreshes
  // while no pending marker is set must not loop.
  const [hydrationRetryRevision, setHydrationRetryRevision] = useState(0);
  // Stable signature of the current effective authorization (user + projects +
  // sessions + grace). Used to bump the authorization-scope generation only
  // when the set actually changed, so a no-op render does not invalidate an
  // in-flight sweep.
  const previousAuthSigRef = useRef<string>("");
  const [routeSettledPathname, setRouteSettledPathname] = useState<
    string | undefined
  >(undefined);
  const markRouteSettled = (pathname: string) => {
    settledPathnameRef.current = pathname;
    setRouteSettledPathname(pathname);
  };
  // The hydration effect must read the current readiness, not a stale closure,
  // because the deep-link resolution races the bootstrap resource lists.
  const resourcesReadyRef = useRef(resourcesReady);
  resourcesReadyRef.current = resourcesReady;
  const projectsAuthoritativelyFetchedRef = useRef(projectsAuthoritativelyFetched);
  projectsAuthoritativelyFetchedRef.current = projectsAuthoritativelyFetched;
  const sessionsAuthoritativelyFetchedRef = useRef(sessionsAuthoritativelyFetched);
  sessionsAuthoritativelyFetchedRef.current = sessionsAuthoritativelyFetched;
  // Refs the runtime authorization sweep uses to read the CURRENT
  // project/session/grace/user scope, not a stale closure. A runtime sweep
  // can be queued (enqueued but not yet executed) when a newer authorization
  // scope is established; the DB layer reports `{ superseded: true }` and the
  // helper below re-runs once against the latest scope via these refs. This
  // mirrors the first-snapshot retry trigger but stays inline to the runtime
  // path so a revoked project cannot sit with a half-cleaned attachment
  // record until the next revocation.
  const piCatalogProjects = Array.from(piCatalogProjectsRef.current.entries())
    .filter(([key]) => key.startsWith(`${currentUserId}:`))
    .flatMap(([, projects]) => projects);
  const authorizedProjectResources = [...projectResources, ...piCatalogProjects];
  const currentProjectResourcesRef = useRef(authorizedProjectResources);
  currentProjectResourcesRef.current = authorizedProjectResources;
  const currentSessionResourcesRef = useRef(sessionResources);
  currentSessionResourcesRef.current = sessionResources;
  const currentResolvedProjectGraceRef = useRef(resolvedProjectGraceRef.current);
  currentResolvedProjectGraceRef.current = resolvedProjectGraceRef.current;
  const currentUserIdRef = useRef(currentUserId);
  currentUserIdRef.current = currentUserId;
  const revocationSweepRef = useRef<Map<string, { inFlight: boolean; retryPending: boolean }>>(
    new Map(),
  );
  const route = parseRoute(location.pathname);
  const routedDeviceId = route && "deviceId" in route ? route.deviceId : "";
  const routedDevicePresent = routedDeviceId ? devices.some((device) => device.id === routedDeviceId) : false;
    const showDeviceList = location.state?.showDeviceList === true;
    const hydrationKey = `${location.pathname}|${devicesLoaded ? "ready" : "loading"}|${routedDevicePresent ? "present" : "missing"}|${isMobileConsole ? "mobile" : "desktop"}|device-list:${showDeviceList}|hydration:${hydrationRetryRevision}`;

  // Purges every locally-known session of a project that just lost
  // authorization (or a never-authorized project resolved as definitively
  // revoked), while preserving sessions this tab explicitly created and is
  // still propagating. Backs both the definitive project-resolution path and
  // the deferred initial-deep-link decision.
  //
  // When exact session grants remain in the revoked project's directory:
  //   - Preserve those sessions and their drafts (session-only grants).
  //   - Exclude propagating sessions from the purge set.
  //   - Do NOT use project-wide projectPath cleanup (it would delete the
  //     retained sessions' drafts).
  //   - Run the authorization-aware attachment sweep instead, so
  //     attachment-only revoked drafts are removed without deleting retained
  //     session-only drafts.
  // When no exceptions exist, exact sweep may still remove all unauthorized
  // records — it is equivalent to the project-wide path when nothing is
  // retained.
  const purgeProject = (
    deviceId: string,
    projectId: string,
    options?: { prevProjects?: ProjectResource[]; prevSessions?: SessionResource[]; forcePurgeSessionIds?: string[] },
  ) => {
    const prevProjects = options?.prevProjects ?? previousProjectResourcesRef.current;
    const prevSessions = options?.prevSessions ?? previousSessionResourcesRef.current;
    const forcePurge = new Set(options?.forcePurgeSessionIds ?? []);
    const allProjectSessionIds = collectProjectSessionIds(
      deviceId,
      projectId,
      prevProjects,
      prevSessions,
      knownProjectSessionsRef.current,
    );
    const propagatingSessionIds = new Set(
      allProjectSessionIds.filter((sessionId) =>
        useWebStore.getState().isCreatedSessionPropagating(deviceId, sessionId),
      ),
    );
    const retainedSessionIds = new Set<string>();
    const revokedProject = [...prevProjects, ...authorizedProjectResources].find(
      (p) => p.deviceId === deviceId && p.id === projectId,
    );
    const projectDir = revokedProject?.directory || "";
    if (projectDir) {
      for (const session of sessionResources) {
        if (session.deviceId === deviceId && session.directory === projectDir) {
          retainedSessionIds.add(session.id);
        }
      }
    }
    const revokedSessionIds = allProjectSessionIds.filter(
      (sessionId) =>
        (forcePurge.has(sessionId) ||
          (!retainedSessionIds.has(sessionId) && !propagatingSessionIds.has(sessionId))),
    );
    const allProjects = [
      ...prevProjects,
      ...Array.from(resolvedProjectGraceRef.current.values()).map((e) => e.project),
    ];
    const project = allProjects.find(
      (p) => p.deviceId === deviceId && p.id === projectId,
    );
    let projectPath = project?.directory;
    if (!projectPath) {
      const store = useWebStore.getState();
      const indexInfo = store.sessionProjectIndex?.[revokedSessionIds[0] || ""];
      if (indexInfo?.projectPath && indexInfo.deviceId === deviceId) {
        projectPath = indexInfo.projectPath;
      }
    }
    const hasExceptions = retainedSessionIds.size > 0 || propagatingSessionIds.size > 0;
    if (!hasExceptions) {
      if (projectPath || revokedSessionIds.length > 0) {
        void purgeProjectSessions(deviceId, revokedSessionIds, projectPath, currentUserId);
      }
    } else {
      if (revokedSessionIds.length > 0) {
        void purgeProjectSessions(deviceId, revokedSessionIds);
      }
      if (projectPath && currentUserId) {
        scheduleRevocationAttachmentSweep(deviceId);
      }
    }
  };

  // Runtime authorization-attachment sweep. The DB layer captures the
  // authorization-scope generation at call time and rechecks it inside the
  // IDB transaction; if a newer grant arrived between enqueue and execution,
  // the sweep aborts and returns `{ superseded: true }` with no tombstones
  // or session signals.
  //
  // Single-flight per-device retry: repeated triggers coalesce into one
  // pending retry. A fulfilled superseded result ALWAYS asynchronously
  // reruns against the latest refs, even when retryPending was not set by a
  // second schedule call (e.g. when a grant-only authorization-scope
  // generation bump supersedes without an additional schedule event). The
  // loop terminates only on a non-superseded success, user/device
  // invalidation, or a real DB error. There is no arbitrary attempt cap.
  // Each retry is promise-chained (asynchronous via Promise.resolve().then)
  // so we never spin the event loop synchronously.
  const scheduleRevocationAttachmentSweep = (deviceId: string) => {
    const state = revocationSweepRef.current;
    const existing = state.get(deviceId);
    if (existing?.inFlight) {
      existing.retryPending = true;
      return;
    }
    state.set(deviceId, { inFlight: true, retryPending: false });
    const runOne = () => {
      const userId = currentUserIdRef.current;
      if (!userId) {
        state.delete(deviceId);
        return;
      }
      const graceProjects = Array.from(
        currentResolvedProjectGraceRef.current.values(),
      ).map((e) => e.project);
      const scope = buildDeviceAuthorizationScope(
        deviceId,
        currentProjectResourcesRef.current,
        currentSessionResourcesRef.current,
        graceProjects,
      );
      deleteUnauthorizedProjectAttachmentDrafts(deviceId, scope, userId)
        .then((result) => {
          if (result.superseded) {
            // A grant-only authorization-scope generation bump can supersede
            // an in-flight sweep without a second scheduleRevocation call.
            // In that case retryPending is still false, but the sweep must
            // still asynchronously rerun against the latest refs until the
            // scope stabilizes. Clear any pending flag and chain a fresh
            // run; the loop terminates only when the run is not superseded
            // or a real DB error fires.
            const current = state.get(deviceId);
            if (current) current.retryPending = false;
            Promise.resolve().then(runOne);
            return;
          }
          state.delete(deviceId);
        })
        .catch((err) => {
          state.delete(deviceId);
          void logFrontend("error", "project revocation attachment sweep failed", {
            deviceId,
            message: String((err as Error)?.message || err),
          });
        });
    };
    Promise.resolve().then(runOne);
  };

  // First authoritative snapshot after reload/login: purges every locally-known
  // session of a project absent from authorization (tombstones/cross-tab
  // signals) before the live-refresh baseline is used for later revocations.
  // Directly-resolved projects count as authorized so a cold deep link is not
  // destroyed by an empty/transient resource list.
  //
  // The attachment sweep uses two distinct authorization scopes:
  //   - Project-level grants: every draft in the directory is retained.
  //   - Session-level grants: only the exact (deviceId, sessionId) draft is
  //     retained. A session-only grant does NOT authorize every draft in its
  //     directory.
  // Propagating created sessions are added as exact authorized sessions so
  // their drafts survive the first snapshot (they have not yet appeared in
  // the authoritative list but this tab created them and they are still
  // propagating).
  const runFirstSnapshotPurge = async (): Promise<void> => {
    const graceProjects = Array.from(resolvedProjectGraceRef.current.values()).map(
      (entry) => entry.project,
    );
    const purgePromises: Promise<unknown>[] = [];
    for (const purge of firstSnapshotRevokedSessionPurges(
      authorizedProjectResources,
      sessionResources,
      graceProjects,
    )) {
      if (purge.sessionIds.length > 0) {
        purgePromises.push(purgeProjectSessions(purge.deviceId, purge.sessionIds));
      }
    }
    if (currentUserId && devicesLoaded) {
      for (const device of devices) {
        const scope = buildDeviceAuthorizationScope(device.id, authorizedProjectResources, sessionResources, graceProjects);
        purgePromises.push(
          deleteUnauthorizedProjectAttachmentDrafts(device.id, scope, currentUserId),
        );
      }
    }
    const results = await Promise.allSettled(purgePromises);
    let firstError: unknown;
    for (const result of results) {
      if (result.status === "rejected" && !firstError) {
        firstError = result.reason;
        void logFrontend("error", "first snapshot cleanup failed", {
          message: String((firstError as Error)?.message || firstError),
        });
      }
    }
    // A superseded sweep (the authorization-scope generation changed between
    // enqueue and execution) means a new grant arrived; the sweep's deletes
    // were rolled back and no tombstones or session signals were emitted. The
    // caller distinguishes this from a real IndexedDB/cleanup error and
    // schedules one retry against the current closure/state. A persistent
    // real error leaves firstSnapshotPurgeDoneRef false so the next
    // authoritative resource snapshot retries naturally without a tight loop.
    if (results.some(
      (r) =>
        r.status === "fulfilled" &&
        typeof r.value === "object" &&
        r.value !== null &&
        (r.value as { superseded?: boolean }).superseded === true,
    )) {
      throw new FirstSnapshotSupersededError();
    }
    if (firstError) throw firstError;
  };

  // The grace is scoped to the current user/device/project resolution: a route
  // or user change must never let a stale direct resolution authorize a
  // project, so clear it as soon as either changes.
  useEffect(() => {
    if (
      previousGracePathnameRef.current !== undefined &&
      previousGracePathnameRef.current !== location.pathname
    ) {
      resolvedProjectGraceRef.current.clear();
    }
    previousGracePathnameRef.current = location.pathname;
  }, [location.pathname]);
  useEffect(() => {
    if (
      previousGraceUserRef.current !== undefined &&
      previousGraceUserRef.current !== currentUserId
    ) {
      resolvedProjectGraceRef.current.clear();
    }
    previousGraceUserRef.current = currentUserId;
  }, [currentUserId]);

  useEffect(() => {
    const controller = new AbortController();
    const currentRequestId = ++requestIdRef.current;
    const signal = controller.signal;
    let piCatalogRetryTimer: ReturnType<typeof setTimeout> | undefined;

    setError("");
    if (route?.name === "inboxInteraction") {
      previousPathnameRef.current = location.pathname;
      void hydrateInboxDevice(route.deviceId).finally(() => {
        if (isCurrentHydration()) markRouteSettled(location.pathname);
      });
      return cancelHydration;
    }
    if (!route || !isWorkspaceRoute(route)) {
      if (!route) {
        const legacyMatch = location.pathname.match(/^\/sessions\/([^/]+)\/?$/);
        if (legacyMatch) {
          resolveLegacySession(legacyMatch[1]);
        }
      }
      markRouteSettled(location.pathname);
      return cancelHydration;
    }

    // Do not consume this pathname until device discovery can hydrate it.
    if (!devicesLoaded) return cancelHydration;

    const enteredTopLevel = previousPathnameRef.current !== location.pathname && (route.name === "projects" || route.name === "recentSessions");
    previousPathnameRef.current = location.pathname;

    void hydrateWorkspaceRoute(route).finally(() => {
      if (isCurrentHydration()) markRouteSettled(location.pathname);
    });
    return cancelHydration;

    function cancelHydration() {
      ++requestIdRef.current;
      controller.abort();
      if (piCatalogRetryTimer !== undefined) clearTimeout(piCatalogRetryTimer);
    }

    function isCurrentHydration() {
      return !signal.aborted && currentRequestId === requestIdRef.current;
    }

    function retryPiCatalog() {
      if (piCatalogRetryTimer !== undefined) return;
      piCatalogRetryTimer = setTimeout(() => {
        if (isCurrentHydration()) setHydrationRetryRevision((revision) => revision + 1);
      }, 1000);
    }

    function rememberPiCatalog(deviceId: string, projects: PiProject[]) {
      if (!isCurrentHydration()) return;
      const deviceProjects = projects.filter((project) => project.deviceId === deviceId);
      piCatalogProjectsRef.current.set(
        piCatalogKeyFor(deviceId),
        deviceProjects.map((project) => ({
          id: project.id,
          deviceId: project.deviceId,
          ownerUserId: "",
          directory: piProjectWorkspaceKey(project.id),
          title: project.title,
          accessRole: project.accessRole,
          createdAt: "",
          updatedAt: project.updatedAt || "",
        })),
      );
      const store = useWebStore.getState();
      store.setDeviceProjects(deviceId, [
        ...(store.projectsByDeviceId[deviceId] || []).filter(
          (project) => !isPiProjectWorkspaceKey(project.worktree),
        ),
        ...deviceProjects.map((project) => ({
          id: project.id,
          worktree: piProjectWorkspaceKey(project.id),
          title: project.title,
          accessRole: project.accessRole,
          ...(project.updatedAt ? {
            time: { initialized: Date.parse(project.updatedAt) || undefined },
          } : {}),
        })),
      ]);
    }

    async function resolveLegacySession(sessionId: string) {
      try {
        const session = await resolveSession(sessionId, { signal });
        if (!isCurrentHydration()) return;

        const projectId = session.projectId;
        if (!projectId) {
          navigate(routeToPath({ name: "devices" }), { replace: true });
          return;
        }

        navigate(routeToPath({
          name: "chat",
          deviceId: session.deviceId,
          projectId,
          sessionId: session.id,
        }), { replace: true });
      } catch {
        if (isCurrentHydration()) {
          setError("Session not found or you don't have access");
          navigate(routeToPath({ name: "devices" }), { replace: true });
        }
      }
    }

    async function hydrateInboxDevice(deviceId: string) {
      if (!devicesLoaded || !devices.some((device) => device.id === deviceId)) return;
      if (selectedDeviceId !== deviceId) {
        clearDeviceWorkspaceState();
        setSelectedDeviceId(deviceId);
      }
      if (!isCurrentHydration()) return;
      try {
        await loadProjects(deviceId, { signal });
      } catch {
        if (isCurrentHydration()) setError("Unable to load this device");
      }
    }

    async function hydrateWorkspaceRoute(route: WorkspaceRoute) {
      try {
        if (!devicesLoaded) return;

        if (devices.length === 0) {
          // An authoritatively empty device list means no device-scoped route
          // can resolve. Stay on the device list (or land there deterministically)
          // instead of waiting forever for a device that will never arrive.
          if (route.name === "devices") {
            clearDeviceWorkspaceState();
            return;
          }
          setError("Device not found or you don't have access");
          navigate(routeToPath({ name: "devices" }), { replace: true });
          return;
        }

        if (route.name === "devices") {
          if (isMobileConsole && devices.length === 1 && !showDeviceList) {
            navigate(routeToPath({ name: "recentSessions", deviceId: devices[0].id }), { replace: true });
            return;
          }
          clearDeviceWorkspaceState();
          return;
        }

        if (!routedDevicePresent) {
          setError("Device not found or you don't have access");
          navigate(routeToPath({ name: "devices" }), { replace: true });
          return;
        }

        const deviceChanged = selectedDeviceId !== route.deviceId;
        if (deviceChanged) {
          clearDeviceWorkspaceState();
          setSelectedDeviceId(route.deviceId);
        }

        if (route.name === "projects" || route.name === "recentSessions") {
          if (enteredTopLevel) {
            setProjectPath("");
            setActiveProjectPath("");
            bindSelectedSession(route.deviceId, "");
          }
          if (deviceChanged || projectResources.every((p) => p.deviceId !== route.deviceId)) {
            await loadProjects(route.deviceId, { signal });
            if (!isCurrentHydration()) return;
          }
          if (selectedSessionId) {
            bindSelectedSession(route.deviceId, "");
          }
          return;
        }

        const backendKind = devices.find((device) => device.id === route.deviceId)?.backendKind;
        let project = supportsOpenCode(backendKind)
          ? projectResources.find((entry) => entry.id === route.projectId && entry.deviceId === route.deviceId)
          : undefined;
        let piProject;
        let piCatalogFailed = false;
        if (!project && supportsOpenCode(backendKind) && supportsPi(backendKind)) {
          try {
            const candidate = await Promise.any([
              listPiProjects(route.deviceId, { signal }).then((entries) => {
                rememberPiCatalog(route.deviceId, entries);
                const match = entries.find((entry) => entry.id === route.projectId);
                if (!match) throw new Error("Pi project not found");
                return { kind: "pi" as const, project: match };
              }),
              resolveProject(route.projectId, { signal }).then((entry) => {
                if (entry.deviceId !== route.deviceId) throw new Error("Project belongs to different device");
                return { kind: "opencode" as const, project: entry };
              }),
            ]);
            if (!isCurrentHydration()) return;
            if (candidate.kind === "pi") {
              piProject = candidate.project;
            } else {
              project = candidate.project;
              resolvedProjectGraceRef.current.set(
                graceKeyFor(route.deviceId, project.id),
                { project, baselineSeen: false },
              );
            }
          } catch {
            // Preserve the detailed authorization and retry classification below
            // when neither backend can resolve the project.
          }
        }
        if (!project && !piProject && supportsPi(backendKind)) {
          try {
            const entries = await listPiProjects(route.deviceId, { signal });
            rememberPiCatalog(route.deviceId, entries);
            piProject = entries.find(
              (entry) => entry.id === route.projectId,
            );
            if (!isCurrentHydration()) return;
          } catch (err) {
            if (!supportsOpenCode(backendKind)) {
              if (isCurrentHydration()) {
                if (isNotFoundOrForbiddenError(err)) {
                  setError("Pi project not found or you don't have access");
                  navigate(routeToPath(parentRoute(route)), { replace: true });
                } else {
                  setError("Pi project catalog is temporarily unavailable");
                  retryPiCatalog();
                }
              }
              return;
            }
            piCatalogFailed = true;
            retryPiCatalog();
          }
        }
        project = piProject
          ? {
              id: piProject.id,
              deviceId: piProject.deviceId,
              ownerUserId: "",
              directory: piProjectWorkspaceKey(piProject.id),
              title: piProject.title,
              accessRole: piProject.accessRole,
              createdAt: "",
              updatedAt: piProject.updatedAt || "",
            }
          : project;
        if (!project) {
          if (supportsOpenCode(backendKind)) {
            try {
              project = await resolveProject(route.projectId, { signal });
              if (!isCurrentHydration()) return;
              if (project.deviceId !== route.deviceId) {
                throw new Error("Project belongs to different device");
              }
              // The project is confirmed authorized even though the resource list
              // did not name it (cold deep link): grant it a single authoritative
              // snapshot grace cycle so the first snapshot never purges its cached
              // sessions while the list is still propagating.
              resolvedProjectGraceRef.current.set(
                graceKeyFor(route.deviceId, project.id),
                { project, baselineSeen: false },
              );
            } catch (err) {
              if (isCurrentHydration()) {
                // Explicit error classification: only a definitive
                // not-found/forbidden resolution is treated as an authorization
                // revocation. Transient network/agent errors are never definitive.
                const definitive = isNotFoundOrForbiddenError(err);
                if (definitive && piCatalogFailed) {
                  setError("Unable to verify this project while the Pi catalog is unavailable");
                  retryPiCatalog();
                  return;
                }
                if (
                  definitive &&
                  (!resourcesReadyRef.current || !projectsAuthoritativelyFetchedRef.current)
                ) {
                  // Initial unauthorized deep link: either the UI-side resources
                  // ready flag is still false or the project list has not been
                  // authoritatively fetched yet, so defer the decision. A
                  // transient bootstrap miss must never purge or navigate;
                  // the deferred effect runs once both flags are true.
                  pendingDefinitiveProjectRef.current = {
                    deviceId: route.deviceId,
                    projectId: route.projectId,
                  };
                  return;
                }
                setError("Project not found or you don't have access");
                if (definitive) {
                  // A definitively revoked project loses every known session,
                  // not just the routed selection, so stale message/draft/todo
                  // data cannot resurface on a later route.
                  purgeProject(route.deviceId, route.projectId);
                }
                navigate(routeToPath(parentRoute(route)), { replace: true });
              }
              return;
            }
          } else {
            setError("Pi project not found or you don't have access");
            navigate(routeToPath(parentRoute(route)), { replace: true });
            return;
          }
        }

        const directoryChanged = activeDirectory !== project.directory;
        if (directoryChanged) {
          setProjectPath(project.directory);
          setActiveProjectPath(project.directory);
        }

        if (route.name === "sessions") {
          await loadSessions(project.directory, {
            activateSession: isMobileConsole,
            deviceId: route.deviceId,
            piProjectId: piProject ? route.projectId : undefined,
            signal,
          });
          if (!isCurrentHydration()) return;
          return;
        }

        let session = sessionResources.find((s) => s.id === route.sessionId && s.deviceId === route.deviceId);
        const sessionFromResource = Boolean(session);
        if (!session) {
          try {
            if (isValidPiSessionId(route.sessionId)) {
              const piSession = await getPiSession(route.deviceId, route.sessionId, { signal });
              session = {
                id: piSession.id,
                deviceId: piSession.deviceId,
                projectId: piSession.projectId,
                directory: piProjectWorkspaceKey(piSession.projectId),
                title: piSession.title,
                accessRole: piSession.accessRole,
                ownerUserId: "",
                seenAt: "",
                updatedAt: piSession.modifiedAt,
                lastActivityTime: normalizeTimestamp(piSession.modifiedAt),
              };
            } else {
              session = await resolveSession(route.sessionId, { signal });
            }
            if (!isCurrentHydration()) return;
            if (session.deviceId !== route.deviceId) {
              throw new Error("Session belongs to different device");
            }
          } catch (err) {
            if (isCurrentHydration()) {
              // Explicit error classification: only a definitive
              // not-found/forbidden resolution is treated as an authorization
              // revocation. Transient network/agent errors are never definitive.
              const definitive = isNotFoundOrForbiddenError(err);
              if (
                definitive &&
                (!resourcesReadyRef.current || !sessionsAuthoritativelyFetchedRef.current)
              ) {
                // Initial unauthorized deep link: either the UI-side resources
                // ready flag is still false or the session list has not been
                // authoritatively fetched yet, so defer the decision. A
                // transient bootstrap miss must never purge or navigate;
                // the deferred effect runs once both flags are true.
                pendingDefinitiveSessionRef.current = {
                  deviceId: route.deviceId,
                  sessionId: route.sessionId,
                };
                return;
              }
              setError("Session not found or you don't have access");
              if (
                definitive &&
                !useWebStore
                  .getState()
                  .isCreatedSessionPropagating(
                    route.deviceId,
                    route.sessionId,
                  )
              ) {
                // A session this tab explicitly created and is still
                // propagating is not a revocation and must not be purged.
                // A persisted selection is never treated as in-flight, so a
                // now-revoked deep link always purges/tombstones/broadcasts.
                void purgeSessionData(route.deviceId, route.sessionId);
              }
              navigate(routeToPath(parentRoute(route)), { replace: true });
            }
            return;
          }
        }
        // The routed session is confirmed authorized: cancel any deferred
        // definitive-not-found decision so a now-valid session is never purged,
        // and stop treating it as a locally-created in-flight session.
        pendingDefinitiveSessionRef.current = null;
        useWebStore.getState().unmarkCreatedSession(route.deviceId, route.sessionId);

        if ((session.directory && session.directory !== project.directory)
          || (!session.directory && session.projectId && session.projectId !== route.projectId)) {
          setError("Session does not belong to this project");
          navigate(routeToPath(parentRoute(route)), { replace: true });
          return;
        }

        if (isValidPiSessionId(route.sessionId)) {
          const store = useWebStore.getState();
          const projectKey = `${route.deviceId}:${project.directory}`;
          const currentSessions = store.sessionsByProjectKey[projectKey] || [];
          const existingIndex = currentSessions.findIndex((candidate) => candidate.id === session.id);
          const existingSession = existingIndex >= 0 ? currentSessions[existingIndex] : undefined;
          const existingTime = normalizeTimestamp(existingSession?.lastActivityTime) ?? sessionActivityTime(existingSession || {}) ?? 0;
          const resolvedTime = normalizeTimestamp(session.lastActivityTime) ?? sessionActivityTime(session) ?? 0;
          const lastActivityTime = Math.max(
            existingTime,
            resolvedTime,
          ) || undefined;
          const resolvedMetadataIsCurrent = resolvedTime > existingTime || (!sessionFromResource && resolvedTime === existingTime);
          const currentMetadata = !existingSession || resolvedMetadataIsCurrent ? session : existingSession;
          const fallbackMetadata = currentMetadata === session ? existingSession : session;
          const routedSession = {
            ...fallbackMetadata,
            ...currentMetadata,
            accessRole: session.accessRole || existingSession?.accessRole,
            deviceId: session.deviceId,
            projectId: session.projectId,
            projectID: session.projectId,
            ...(lastActivityTime !== undefined ? { lastActivityTime } : {}),
          };
          const nextSessions = existingIndex >= 0
            ? currentSessions.map((candidate, index) => index === existingIndex ? routedSession : candidate)
            : sortSessionsByActivity([...currentSessions, routedSession]);
          store.rememberSessionProjects([routedSession], project.directory, route.deviceId);
          store.setProjectSessionCache(
            projectKey,
            nextSessions,
            session.id,
            store.hasOlderSessionsByProjectKey[projectKey] || false,
          );
          store.setSessions(nextSessions);
        }

        const sessionChanged = selectedSessionId !== route.sessionId;
        if (sessionChanged) {
          bindSelectedSession(route.deviceId, route.sessionId);
        }

        if (!isValidPiSessionId(route.sessionId)) {
          void revalidateSessions(project.directory, {
            deviceId: route.deviceId,
            preserveSessionId: route.sessionId,
            signal,
          });
        }

        if (route.name === "chat" || route.name === "todos" || route.name === "toolDetail" || route.name === "subAgent") {
          await loadMessages(route.sessionId, {
            deviceId: route.deviceId,
            requestDirectory: session.directory || project.directory,
            scrollToEnd: true,
            force: sessionChanged,
            signal,
          });
        }
      } catch (err) {
        if (isCurrentHydration()) {
          setError(err instanceof Error ? err.message : "Failed to load resource");
        }
      }
    }
  }, [hydrationKey]);

  // Authorization enforcement: react to resource-list refreshes so that a
  // revoked project/session grant evicts the active route immediately, even
  // when the device stays visible through another grant. It only treats a
  // missing resource as a revocation when that resource was previously
  // authorized (or there is no baseline yet after the first resource load),
  // which avoids redirecting freshly created sessions that have not been
  // reflected in the resource lists yet.
  useEffect(() => {
    if (!resourcesReady || !devicesLoaded) return;
    // First-snapshot cleanup deletes durable drafts by absence from
    // authorization, so it must only run after both resource fetches have
    // returned authoritative data. A 503 leaves `resourcesReady` true but
    // leaves both `*AuthoritativelyFetched` flags false; the live-refresh
    // branch below still updates baselines correctly.
    if (!projectsAuthoritativelyFetched || !sessionsAuthoritativelyFetched) return;
    // Bump the authorization-scope generation for every visible device ONLY
    // when the effective authorization set actually changed (new array refs
    // with different project/session/grace content). This protects drafts
    // that become newly authorized when a grant arrives between sweep
    // enqueue and execution, without looping on no-op renders.
    const projectSig = authorizedProjectResources
      .map((p) => `${p.deviceId}:${p.id}:${p.directory}`)
      .sort()
      .join("|");
    const sessionSig = sessionResources
      .map((s) => `${s.deviceId}:${s.id}`)
      .sort()
      .join("|");
    const graceSig = Array.from(resolvedProjectGraceRef.current.values())
      .map((e) => `${e.project.deviceId}:${e.project.id}:${e.project.directory}:${e.baselineSeen ? "b" : "p"}`)
      .sort()
      .join("|");
    const authSig = `${currentUserId}|${projectSig}|${sessionSig}|${graceSig}`;
    if (previousAuthSigRef.current !== authSig) {
      previousAuthSigRef.current = authSig;
      for (const device of devices) {
        if (device?.id) bumpAuthorizationScopeGeneration(device.id);
      }
    }
    const projectKeys = new Set(
      authorizedProjectResources.map((project) => `${project.deviceId}:${project.id}`),
    );
    const sessionKeys = new Set(
      sessionResources.map((session) => `${session.deviceId}:${session.id}`),
    );
    for (const session of sessionResources) {
      if (!session.deviceId || !session.id) continue;
      const sessionProjectId = session.projectId || session.opencodeProjectId;
      if (!sessionProjectId) continue;
      const key = `${session.deviceId}:${sessionProjectId}`;
      let sessionIds = knownProjectSessionsRef.current.get(key);
      if (!sessionIds) {
        sessionIds = new Set();
        knownProjectSessionsRef.current.set(key, sessionIds);
      }
      sessionIds.add(session.id);
    }
    const previous = previousAuthorizedResourcesRef.current;
    const previousProjects = previousProjectResourcesRef.current;
    const previousSessions = previousSessionResourcesRef.current;

    // A directly-resolved project (a cold deep link that resolved 200 while
    // the resource lists were still empty/stale) is granted a single
    // authoritative-list grace cycle for list propagation: the first successful
    // project snapshot after the resolution treats it as authorized (baseline),
    // and the next successful project snapshot either confirms it (clearing the
    // grace) or revokes it (every known session and tombstone is purged before
    // navigation). Only genuine project snapshots advance the cycle, so a
    // session-only refresh or route-settle run never burns the window. The
    // revocation is decided here, not through the general baseline comparison,
    // so a session-only refresh can never revoke a still-propagating project.
    const projectSnapshotChanged =
      lastProjectSnapshotRef.current !== projectResources;
    lastProjectSnapshotRef.current = projectResources;
    const graceCurrentRoute = parseRoute(location.pathname);
    const revokeGraceProject = (project: ProjectResource) => {
      const sessionIds = collectProjectSessionIds(
        project.deviceId,
        project.id,
        [...previousProjects, project],
        previousSessions,
        knownProjectSessionsRef.current,
      );
      if (project.directory || sessionIds.length > 0) {
        void purgeProjectSessions(project.deviceId, sessionIds, project.directory, currentUserId);
      }
      if (
        graceCurrentRoute &&
        isWorkspaceRoute(graceCurrentRoute) &&
        "projectId" in graceCurrentRoute &&
        graceCurrentRoute.deviceId === project.deviceId &&
        graceCurrentRoute.projectId === project.id
      ) {
        bindSelectedSession(project.deviceId, "");
        clearDeviceWorkspaceState();
        navigate(
          routeToPath(
            nearestAuthorizedDeviceRoute(
              project.deviceId,
              isMobileConsole,
              devices,
            ),
          ),
          { replace: true },
        );
      }
    };
    for (const [key, entry] of Array.from(
      resolvedProjectGraceRef.current,
    )) {
      if (
        projectResources.some(
          (project) =>
            project.deviceId === entry.project.deviceId &&
            project.id === entry.project.id,
        )
      ) {
        // The project reached the authoritative list: it is authorized, so
        // the earlier direct resolution is confirmed and the grace is cleared.
        resolvedProjectGraceRef.current.delete(key);
        continue;
      }
      if (!projectSnapshotChanged) continue;
      if (!entry.baselineSeen) {
        // First successful project snapshot after the resolution: this is the
        // one-cycle grace baseline. Treat it as authorized so the cached
        // sessions survive, and let the next snapshot decide.
        entry.baselineSeen = true;
      } else {
        // The next successful project snapshot still omits it: revoked. Drop
        // the grace and purge every known session/tombstone before navigating
        // away from a routed project.
        resolvedProjectGraceRef.current.delete(key);
        revokeGraceProject(entry.project);
      }
    }
    previousAuthorizedResourcesRef.current = {
      projects: projectKeys,
      sessions: sessionKeys,
    };
    previousProjectResourcesRef.current = authorizedProjectResources;
    previousSessionResourcesRef.current = sessionResources;
    const launchFirstSnapshotPurge = () => {
      firstSnapshotPurgeInFlightRef.current = true;
      firstSnapshotPurgeRetryPendingRef.current = false;
      void runFirstSnapshotPurge()
        .then(() => {
          // Only mark done for a non-superseded successful current sweep so
          // a superseded run (its deletes were rolled back) cannot short-
          // circuit the retry the finally clause schedules below.
          firstSnapshotPurgeDoneRef.current = true;
        })
        .catch((err: unknown) => {
          if (isFirstSnapshotSupersededError(err)) {
            // Schedule exactly one retry against the current closure/state.
            // The trigger is bumped only after the in-flight guard clears,
            // so the next effect run can consume it without racing the
            // finally clause of the superseded run. A real IndexedDB/cleanup
            // error leaves firstSnapshotPurgeDoneRef false so the next
            // authoritative resource snapshot retries naturally without a
            // tight loop.
            firstSnapshotPurgeRetryPendingRef.current = true;
            return;
          }
          // Leave firstSnapshotPurgeDoneRef false so the next resource
          // snapshot can retry. The in-flight guard is cleared below.
        })
        .finally(() => {
          firstSnapshotPurgeInFlightRef.current = false;
          if (firstSnapshotPurgeRetryPendingRef.current) {
            setFirstSnapshotPurgeRetryTrigger((n) => n + 1);
          }
        });
    };
    if (!previous) {
      // First authoritative snapshot after reload/login: purge every
      // locally-known session of a project absent from authorization before the
      // live-refresh baseline takes over, so a project revoked while the tab
      // was closed cannot resurface through cached sessions/messages/drafts.
      // Wait until route hydration has settled so a deep link that is still
      // resolving its project is never misread as revoked. Each purge writes
      // per-session tombstones and cross-tab signals; sessions this tab
      // explicitly created and is still propagating are preserved.
      if (
        !firstSnapshotPurgeDoneRef.current &&
        !firstSnapshotPurgeInFlightRef.current &&
        settledPathnameRef.current === location.pathname
      ) {
        launchFirstSnapshotPurge();
      }
      return;
    }
    if (
      !firstSnapshotPurgeDoneRef.current &&
      !firstSnapshotPurgeInFlightRef.current &&
      settledPathnameRef.current === location.pathname
    ) {
      // The baseline was established before route hydration settled (for
      // example resources became ready while a deep project link was still
      // resolving). Run the deferred cleanup now that authorization is known.
      launchFirstSnapshotPurge();
    }

    const currentRoute = parseRoute(location.pathname);
    if (!currentRoute || !isWorkspaceRoute(currentRoute)) return;
    if (
      currentRoute.name === "devices" ||
      !currentRoute.deviceId ||
      !devices.some((device) => device.id === currentRoute.deviceId)
    ) {
      return;
    }

    const revokedProjectKeys = Array.from(previous.projects).filter(
      (key) =>
        key.startsWith(`${currentRoute.deviceId}:`) &&
        !projectKeys.has(key),
    );
    let routedProjectRevoked = false;
    for (const revokedKey of revokedProjectKeys) {
      const projectId = revokedKey.slice(revokedKey.indexOf(":") + 1);
      const forcePurgeSessionIds =
        "sessionId" in currentRoute && currentRoute.sessionId
          ? [currentRoute.sessionId]
          : [];
      purgeProject(currentRoute.deviceId, projectId, { prevProjects: previousProjects, prevSessions: previousSessions, forcePurgeSessionIds });
      if ("projectId" in currentRoute && currentRoute.projectId === projectId) {
        routedProjectRevoked = true;
      }
    }
    if (routedProjectRevoked) {
      bindSelectedSession(currentRoute.deviceId, "");
      clearDeviceWorkspaceState();
      navigate(
        routeToPath(
          nearestAuthorizedDeviceRoute(
            currentRoute.deviceId,
            isMobileConsole,
            devices,
          ),
        ),
        { replace: true },
      );
      return;
    }

    if (currentRoute.name === "sessions") return;

    if (!("sessionId" in currentRoute) || !currentRoute.sessionId) return;

    const sessionKey = `${currentRoute.deviceId}:${currentRoute.sessionId}`;
    const sessionWasAuthorized = previous.sessions.has(sessionKey);
    const sessionAuthorized = sessionKeys.has(sessionKey);
    if (!sessionAuthorized && sessionWasAuthorized) {
      void purgeSessionData(currentRoute.deviceId, currentRoute.sessionId);
      bindSelectedSession(currentRoute.deviceId, "");
      const target = projectKeys.has(
        `${currentRoute.deviceId}:${currentRoute.projectId}`,
      )
        ? {
            name: "sessions" as const,
            deviceId: currentRoute.deviceId,
            projectId: currentRoute.projectId,
          }
        : nearestAuthorizedDeviceRoute(
            currentRoute.deviceId,
            isMobileConsole,
            devices,
          );
      navigate(routeToPath(target), { replace: true });
    }
  }, [
    resourcesReady,
    devicesLoaded,
    projectsAuthoritativelyFetched,
    sessionsAuthoritativelyFetched,
    currentUserId,
    location.pathname,
    projectResources,
    sessionResources,
    devices,
    isMobileConsole,
    routeSettledPathname,
    firstSnapshotPurgeRetryTrigger,
  ]);

  // Deferred initial-deep-link decision. Once the authoritative resource lists
  // are ready AND the UI's resource readiness flag is true, a routed session
  // that resolved as definitively not-found loses access: purge its stale local
  // data and navigate away, unless this tab explicitly created it and it is
  // still propagating (authoritative appearance, failure, or timeout clears
  // that protection). Both flags must be true: a 503 leaves
  // sessionsAuthoritativelyFetched false, and a pending-first-snapshot state
  // leaves resourcesReady false — either way, we must not act yet.
  useEffect(() => {
    if (!resourcesReady || !sessionsAuthoritativelyFetched) return;
    const pending = pendingDefinitiveSessionRef.current;
    if (!pending) return;
    pendingDefinitiveSessionRef.current = null;
    const currentRoute = parseRoute(location.pathname);
    if (
      !currentRoute ||
      !("sessionId" in currentRoute) ||
      currentRoute.sessionId !== pending.sessionId ||
      currentRoute.deviceId !== pending.deviceId
    ) {
      return;
    }
    // The session reached the authoritative resource list: it is authorized, so
    // the earlier definitive miss was a transient bootstrap race. Never purge
    // an authorized session; the pending decision is simply stale. Bump the
    // hydration retry revision so the main hydration effect runs again with
    // the current authoritative list and binds/loads messages for this
    // session without requiring a fresh navigation. Bumped only once per
    // pending marker so repeated resource-list refreshes never loop.
    if (
      sessionResources.some(
        (session) =>
          session.deviceId === pending.deviceId &&
          session.id === pending.sessionId,
      )
    ) {
      setHydrationRetryRevision((n) => n + 1);
      return;
    }
    setError("Session not found or you don't have access");
    const propagating = useWebStore
      .getState()
      .isCreatedSessionPropagating(pending.deviceId, pending.sessionId);
    if (!propagating) {
      void purgeSessionData(pending.deviceId, pending.sessionId);
    }
    navigate(
      routeToPath(parentRoute(currentRoute as WorkspaceRoute)),
      { replace: true },
    );
  }, [resourcesReady, sessionsAuthoritativelyFetched, location.pathname, sessionResources]);

  // Deferred initial-deep-link decision for a definitively revoked project.
  // Once the authoritative resource lists are ready AND the UI's resource
  // readiness flag is true, a routed project that resolved as not-found loses
  // access: purge every known session of that project and navigate away,
  // unless the project reached the authoritative list (the earlier miss was a
  // transient bootstrap race). Both flags must be true: a 503 leaves
  // projectsAuthoritativelyFetched false, and a pending-first-snapshot state
  // leaves resourcesReady false — either way, we must not act yet.
  useEffect(() => {
    if (!resourcesReady || !projectsAuthoritativelyFetched) return;
    const pending = pendingDefinitiveProjectRef.current;
    if (!pending) return;
    pendingDefinitiveProjectRef.current = null;
    const currentRoute = parseRoute(location.pathname);
    if (
      !currentRoute ||
      !isWorkspaceRoute(currentRoute) ||
      !("projectId" in currentRoute) ||
      currentRoute.projectId !== pending.projectId ||
      currentRoute.deviceId !== pending.deviceId
    ) {
      return;
    }
    // The project reached the authoritative resource list: it is authorized, so
    // the earlier definitive miss was a transient bootstrap race. Never purge
    // an authorized project; the pending decision is simply stale. Bump the
    // hydration retry revision so the main hydration effect runs again with
    // the current authoritative list and binds/loads messages for this
    // project without requiring a fresh navigation. Bumped only once per
    // pending marker so repeated resource-list refreshes never loop.
    if (
      projectResources.some(
        (project) =>
          project.deviceId === pending.deviceId &&
          project.id === pending.projectId,
      )
    ) {
      setHydrationRetryRevision((n) => n + 1);
      return;
    }
    setError("Project not found or you don't have access");
    purgeProject(pending.deviceId, pending.projectId);
    navigate(
      routeToPath(parentRoute(currentRoute as WorkspaceRoute)),
      { replace: true },
    );
  }, [resourcesReady, projectsAuthoritativelyFetched, location.pathname, projectResources]);
}

function sortSessionsByActivity<T extends { id: string; lastActivityTime?: number; preferenceState?: string }>(sessions: T[]): T[] {
  return [...sessions].sort((left, right) => {
    const leftStarred = left.preferenceState === "starred";
    const rightStarred = right.preferenceState === "starred";
    if (leftStarred !== rightStarred) return leftStarred ? -1 : 1;
    if ((right.lastActivityTime || 0) !== (left.lastActivityTime || 0)) {
      return (right.lastActivityTime || 0) - (left.lastActivityTime || 0);
    }
    if (left.id === right.id) return 0;
    return left.id < right.id ? 1 : -1;
  });
}

// Marker error thrown by runFirstSnapshotPurge when its authorization-scope
// sweep was superseded (a newer authorization scope arrived between enqueue
// and execution). Distinct from real IndexedDB/cleanup failures so the caller
// can schedule a single retry against the current closure/state instead of
// waiting for a new authoritative resource snapshot.
class FirstSnapshotSupersededError extends Error {
  constructor() {
    super("authorization scope superseded");
    this.name = "FirstSnapshotSupersededError";
  }
}

function isFirstSnapshotSupersededError(err: unknown): err is FirstSnapshotSupersededError {
  return err instanceof FirstSnapshotSupersededError;
}

function nearestAuthorizedDeviceRoute(
  deviceId: string,
  isMobileConsole: boolean,
  devices: Array<{ id: string }>,
): AppRoute {
  return devices.some((device) => device.id === deviceId)
    ? isMobileConsole
      ? { name: "recentSessions", deviceId }
      : { name: "projects", deviceId }
    : { name: "devices" };
}

function buildDeviceAuthorizationScope(
  deviceId: string,
  projectResources: ProjectResource[],
  sessionResources: SessionResource[],
  graceProjects: ProjectResource[],
): { authorizedProjects: Array<{ deviceId: string; directory: string }>; authorizedSessions: Array<{ deviceId: string; sessionId: string }> } {
  const store = useWebStore.getState();
  const authorizedProjects: Array<{ deviceId: string; directory: string }> = [];
  const seenProjectKeys = new Set<string>();
  for (const project of [...projectResources, ...graceProjects]) {
    if (project.deviceId !== deviceId || !project.directory) continue;
    const key = `${deviceId}:${project.directory}`;
    if (seenProjectKeys.has(key)) continue;
    seenProjectKeys.add(key);
    authorizedProjects.push({ deviceId, directory: project.directory });
  }
  const authorizedSessions: Array<{ deviceId: string; sessionId: string }> = [];
  const seenSessionKeys = new Set<string>();
  for (const session of sessionResources) {
    if (session.deviceId !== deviceId || !session.id) continue;
    const key = `${deviceId}:${session.id}`;
    if (seenSessionKeys.has(key)) continue;
    seenSessionKeys.add(key);
    authorizedSessions.push({ deviceId, sessionId: session.id });
  }
  for (const [sessionId, info] of Object.entries(store.createdSessionIds)) {
    if (!info?.deviceId || !sessionId) continue;
    if (info.deviceId !== deviceId) continue;
    if (!store.isCreatedSessionPropagating(deviceId, sessionId)) continue;
    const key = `${deviceId}:${sessionId}`;
    if (seenSessionKeys.has(key)) continue;
    seenSessionKeys.add(key);
    authorizedSessions.push({ deviceId, sessionId });
  }
  return { authorizedProjects, authorizedSessions };
}

// Enumerates every session this tab knows belongs to a project that just lost
// authorization: the previous authoritative session resources plus the runtime
// session caches (project-keyed lists, session-project index, and the selected
// session). Sessions of other projects and devices are never included.
function collectProjectSessionIds(
  deviceId: string,
  projectId: string,
  previousProjects: ProjectResource[],
  previousSessions: SessionResource[],
  knownProjectSessionIds: Map<string, Set<string>>,
): string[] {
  const sessionIds = new Set<string>();
  const store = useWebStore.getState();
  const project = previousProjects.find(
    (candidate) => candidate.deviceId === deviceId && candidate.id === projectId,
  );
  const directory = project?.directory || "";
  // When the authoritative list no longer names the project (it was revoked in
  // the same refresh, or the baseline is not established yet), recover the
  // project directory from the session-project index so the project-keyed
  // caches can still be attributed.
  const indexedDirectory =
    directory ||
    Object.values(store.sessionProjectIndex).find(
      (info) => info.deviceId === deviceId && info.projectID === projectId,
    )?.projectPath ||
    "";
  const belongs = (
    sessionDeviceId: string | undefined,
    sessionProjectId: string | undefined,
    sessionDirectory: string | undefined,
  ) =>
    sessionDeviceId === deviceId &&
    (sessionProjectId === projectId ||
      (sessionDirectory &&
        sessionDirectory === (directory || indexedDirectory)));

  for (const session of previousSessions) {
    if (belongs(session.deviceId, session.projectId || session.opencodeProjectId, session.directory)) {
      sessionIds.add(session.id);
    }
  }
  for (const sessionId of knownProjectSessionIds.get(
    `${deviceId}:${projectId}`,
  ) || []) {
    sessionIds.add(sessionId);
  }
  for (const [key, sessions] of Object.entries(store.sessionsByProjectKey)) {
    if (!key.startsWith(`${deviceId}:`)) continue;
    const keyDirectory = key.slice(key.indexOf(":") + 1);
    const keyMatches =
      (Boolean(directory) && keyDirectory === directory) ||
      (Boolean(indexedDirectory) && keyDirectory === indexedDirectory);
    for (const session of sessions || []) {
      if (!session?.id) continue;
      if (keyMatches || session.projectID === projectId) {
        sessionIds.add(session.id);
      }
    }
  }
  const selectedKey = `${deviceId}:${directory || indexedDirectory}`;
  if (directory || indexedDirectory) {
    if (
      store.selectedDeviceId === deviceId &&
      store.selectedSessionId &&
      store.selectedSessionIdByProjectKey[selectedKey] === store.selectedSessionId
    ) {
      sessionIds.add(store.selectedSessionId);
    }
  }
  for (const [key, info] of Object.entries(store.sessionProjectIndex)) {
    if (belongs(info.deviceId, info.projectID, info.projectPath)) {
      const sessionId = sessionProjectIndexSessionId(key, info);
      if (sessionId) sessionIds.add(sessionId);
    }
  }
  return Array.from(sessionIds);
}

// Enumerates every locally-known session that is no longer authorized on the
// first authoritative snapshot after reload/login, grouped per device so a
// single purgeProjectSessions pass writes tombstones and cross-tab signals for
// all of them. No projectPath is passed: exact stale sessions must never
// trigger project-wide deletion, and attachment-only draft records for revoked
// projects are cleaned separately via deleteUnauthorizedProjectAttachmentDrafts.
// A session is preserved only when it is listed by the authoritative resources,
// or its project is authorized (including projects confirmed through a direct
// deep-link resolution), or this tab explicitly created it and it is still
// propagating. Never-authorized and orphaned persisted sessions fail closed and
// are purged.
function firstSnapshotRevokedSessionPurges(
  projectResources: ProjectResource[],
  sessionResources: SessionResource[],
  resolvedProjects: ProjectResource[] = [],
): Array<{ deviceId: string; sessionIds: string[] }> {
  const store = useWebStore.getState();
  const authorizedSessionKeys = new Set(
    sessionResources
      .filter((session) => session.deviceId && session.id)
      .map((session) => `${session.deviceId}:${session.id}`),
  );
  const authorizedProjectIdsByDevice = new Map<string, Set<string>>();
  const authorizedDirectoriesByDevice = new Map<string, Set<string>>();
  for (const project of [...projectResources, ...resolvedProjects]) {
    if (!project.deviceId || !project.id) continue;
    let ids = authorizedProjectIdsByDevice.get(project.deviceId);
    if (!ids) {
      ids = new Set();
      authorizedProjectIdsByDevice.set(project.deviceId, ids);
    }
    ids.add(project.id);
    if (project.directory) {
      let directories = authorizedDirectoriesByDevice.get(project.deviceId);
      if (!directories) {
        directories = new Set();
        authorizedDirectoriesByDevice.set(project.deviceId, directories);
      }
      directories.add(project.directory);
    }
  }
  const projectIsAuthorized = (
    deviceId: string,
    projectId: string | undefined,
    directory: string | undefined,
  ) =>
    (projectId
      ? authorizedProjectIdsByDevice.get(deviceId)?.has(projectId)
      : false) ||
    (directory
      ? authorizedDirectoriesByDevice.get(deviceId)?.has(directory)
      : false);

  // Attribute every locally-known session to a device and project so sessions
  // of revoked projects (and never-authorized ones) can be purged while
  // authorized projects stay intact.
  const attribution = new Map<
    string,
    { sessionId: string; deviceId: string; projectId?: string; directory?: string }
  >();
  const rememberSession = (
    sessionId: string,
    deviceId: string,
    projectId: string | undefined,
    directory: string | undefined,
  ) => {
    if (!sessionId || !deviceId) return;
    const key = sessionProjectIndexKey(deviceId, sessionId);
    const existing = attribution.get(key);
    attribution.set(key, {
      sessionId,
      deviceId,
      projectId: projectId || existing?.projectId,
      directory: directory || existing?.directory,
    });
  };
  for (const [key, sessions] of Object.entries(store.sessionsByProjectKey)) {
    const separator = key.indexOf(":");
    if (separator < 1) continue;
    const deviceId = key.slice(0, separator);
    const directory = key.slice(separator + 1);
    for (const session of sessions || []) {
      rememberSession(session.id, deviceId, session.projectID, session.directory || directory);
    }
  }
  if (store.selectedDeviceId) {
    for (const session of store.sessions || []) {
      rememberSession(session.id, store.selectedDeviceId, session.projectID, session.directory);
    }
  }
  for (const recordValue of [
    store.messagesBySessionKey,
    store.todosBySessionKey,
    store.messageSyncAnchorBySessionKey,
    store.messageNextCursorBySessionKey,
    store.observedSessionActivityByKey,
  ]) {
    for (const key of Object.keys(recordValue || {})) {
      const separator = key.indexOf(":");
      if (separator < 1) continue;
      const deviceId = key.slice(0, separator);
      const sessionId = key.slice(separator + 1);
      if (!sessionId) continue;
      const existing = attribution.get(sessionProjectIndexKey(deviceId, sessionId));
      rememberSession(sessionId, deviceId, existing?.projectId, existing?.directory);
    }
  }
  for (const [key, sessionId] of Object.entries(store.selectedSessionIdByProjectKey)) {
    const separator = key.indexOf(":");
    if (separator < 1 || !sessionId) continue;
    const deviceId = key.slice(0, separator);
    const directory = key.slice(separator + 1);
    const existing = attribution.get(sessionProjectIndexKey(deviceId, sessionId));
    rememberSession(sessionId, deviceId, existing?.projectId, directory);
  }
  // Session-project index entries may be missing the device (older persisted
  // data): merge their project identity into the device inferred from the
  // device-keyed caches so the project can still be matched to authorization.
  for (const [key, info] of Object.entries(store.sessionProjectIndex)) {
    if (!info || typeof info !== "object") continue;
    const indexedSessionId = sessionProjectIndexSessionId(key, info);
    if (!indexedSessionId) continue;
    const existing = info.deviceId
      ? attribution.get(sessionProjectIndexKey(info.deviceId, indexedSessionId))
      : Array.from(attribution.values()).find((entry) => entry.sessionId === indexedSessionId);
    const deviceId = info.deviceId || existing?.deviceId;
    if (!deviceId) continue;
    rememberSession(
      indexedSessionId,
      deviceId,
      info.projectID || existing?.projectId,
      info.projectPath || existing?.directory,
    );
  }

  const revokedByDevice = new Map<string, { deviceId: string; sessionIds: Set<string> }>();
  for (const info of attribution.values()) {
    if (!info || !info.deviceId) continue;
    const sessionId = info.sessionId;
    const sessionKey = `${info.deviceId}:${sessionId}`;
    if (authorizedSessionKeys.has(sessionKey)) continue;
    if (store.isCreatedSessionPropagating(info.deviceId, sessionId)) continue;
    if (projectIsAuthorized(info.deviceId, info.projectId, info.directory)) {
      continue;
    }
    let group = revokedByDevice.get(info.deviceId);
    if (!group) {
      group = { deviceId: info.deviceId, sessionIds: new Set() };
      revokedByDevice.set(info.deviceId, group);
    }
    group.sessionIds.add(sessionId);
  }
  return Array.from(revokedByDevice.values()).map((group) => ({
    deviceId: group.deviceId,
    sessionIds: Array.from(group.sessionIds),
  }));
}
