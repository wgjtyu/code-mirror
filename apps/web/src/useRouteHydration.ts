import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import {
  isNotFoundOrForbiddenError,
  resolveProject,
  resolveSession,
  type ProjectResource,
  type SessionResource,
} from "./api";
import { AppRoute, WorkspaceRoute, isWorkspaceRoute, parseRoute, parentRoute, routeToPath } from "./routes";
import type { LoadSessionsOptions } from "./useProjectSessions";
import { useWebStore } from "./store";

type RouteHydrationOptions = {
  devices: Array<{ id: string; name: string }>;
  currentUserId?: string;
  devicesLoaded: boolean;
  isMobileConsole: boolean;
  resourcesReady: boolean;
  projectResources: ProjectResource[];
  sessionResources: SessionResource[];
  activeDirectory: string;
  selectedDeviceId: string;
  selectedSessionId: string;
  loadProjects: (deviceId: string, options?: { signal?: AbortSignal }) => Promise<void>;
  loadSessions: (directory: string, options?: LoadSessionsOptions) => Promise<void>;
  revalidateSessions: (directory: string, options?: { deviceId?: string; preserveSessionId?: string; signal?: AbortSignal }) => Promise<void>;
  loadMessages: (sessionId?: string, options?: { deviceId?: string; requestDirectory?: string; silent?: boolean; scrollToEnd?: boolean; force?: boolean; signal?: AbortSignal }) => Promise<void>;
  setSelectedDeviceId: (deviceId: string) => void;
  setActiveProjectPath: (path: string) => void;
  setProjectPath: (path: string) => void;
  bindSelectedSession: (deviceId: string, sessionId: string) => void;
  setError: (error: string) => void;
  clearDeviceWorkspaceState: () => void;
  purgeSessionData: (deviceId: string, sessionId: string) => Promise<void>;
  purgeProjectSessions: (deviceId: string, sessionIds: string[]) => Promise<void>;
};

export function useRouteHydration({
  devices,
  currentUserId = "",
  devicesLoaded,
  isMobileConsole,
  resourcesReady,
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
  const navigate = useNavigate();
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
  const graceKeyFor = (deviceId: string, projectId: string) =>
    `${currentUserId}:${deviceId}:${projectId}`;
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
  const settledPathnameRef = useRef<string | undefined>(undefined);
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
  const route = parseRoute(location.pathname);
  const routedDeviceId = route && "deviceId" in route ? route.deviceId : "";
  const routedDevicePresent = routedDeviceId ? devices.some((device) => device.id === routedDeviceId) : false;
  const hydrationKey = `${location.pathname}|${devicesLoaded ? "ready" : "loading"}|${routedDevicePresent ? "present" : "missing"}|${isMobileConsole ? "mobile" : "desktop"}`;

  // Purges every locally-known session of a project that just lost
  // authorization (or a never-authorized project resolved as definitively
  // revoked), while preserving sessions this tab explicitly created and is
  // still propagating. Backs both the definitive project-resolution path and
  // the deferred initial-deep-link decision.
  const purgeProject = (deviceId: string, projectId: string) => {
    const sessionIds = collectProjectSessionIds(
      deviceId,
      projectId,
      previousProjectResourcesRef.current,
      previousSessionResourcesRef.current,
      knownProjectSessionsRef.current,
    ).filter(
      (sessionId) =>
        !useWebStore.getState().isCreatedSessionPropagating(deviceId, sessionId),
    );
    if (sessionIds.length > 0) {
      void purgeProjectSessions(deviceId, sessionIds);
    }
  };

  // First authoritative snapshot after reload/login: purges every locally-known
  // session of a project absent from authorization (tombstones/cross-tab
  // signals) before the live-refresh baseline is used for later revocations.
  // Directly-resolved projects count as authorized so a cold deep link is not
  // destroyed by an empty/transient resource list.
  const runFirstSnapshotPurge = () => {
    const graceProjects = Array.from(resolvedProjectGraceRef.current.values()).map(
      (entry) => entry.project,
    );
    for (const purge of firstSnapshotRevokedSessionPurges(
      projectResources,
      sessionResources,
      graceProjects,
    )) {
      if (purge.sessionIds.length > 0) {
        void purgeProjectSessions(purge.deviceId, purge.sessionIds);
      }
    }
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
    }

    function isCurrentHydration() {
      return !signal.aborted && currentRequestId === requestIdRef.current;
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
          if (isMobileConsole && devices.length === 1) {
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

        let project = projectResources.find((p) => p.id === route.projectId && p.deviceId === route.deviceId);
        if (!project) {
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
              if (definitive && !resourcesReadyRef.current) {
                // Initial unauthorized deep link: the authoritative resource
                // lists are not ready yet, so defer the decision. A transient
                // bootstrap miss must never purge or navigate; the deferred
                // effect runs once resources are ready.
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
        }

        const directoryChanged = activeDirectory !== project.directory;
        if (directoryChanged) {
          setProjectPath(project.directory);
          setActiveProjectPath(project.directory);
        }

        if (route.name === "sessions") {
          await loadSessions(project.directory, { activateSession: isMobileConsole, deviceId: route.deviceId, signal });
          if (!isCurrentHydration()) return;
          return;
        }

        let session = sessionResources.find((s) => s.id === route.sessionId && s.deviceId === route.deviceId);
        if (!session) {
          try {
            session = await resolveSession(route.sessionId, { signal });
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
              if (definitive && !resourcesReadyRef.current) {
                // Initial unauthorized deep link: the authoritative resource
                // lists are not ready yet, so defer the decision. A transient
                // bootstrap miss must never purge or navigate; the deferred
                // effect runs once resources are ready.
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

        const sessionChanged = selectedSessionId !== route.sessionId;
        if (sessionChanged) {
          bindSelectedSession(route.deviceId, route.sessionId);
        }

        void revalidateSessions(project.directory, {
          deviceId: route.deviceId,
          preserveSessionId: route.sessionId,
          signal,
        });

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
    const projectKeys = new Set(
      projectResources.map((project) => `${project.deviceId}:${project.id}`),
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
      if (sessionIds.length > 0) {
        void purgeProjectSessions(project.deviceId, sessionIds);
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
    previousProjectResourcesRef.current = projectResources;
    previousSessionResourcesRef.current = sessionResources;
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
        settledPathnameRef.current === location.pathname
      ) {
        firstSnapshotPurgeDoneRef.current = true;
        runFirstSnapshotPurge();
      }
      return;
    }
    if (
      !firstSnapshotPurgeDoneRef.current &&
      settledPathnameRef.current === location.pathname
    ) {
      // The baseline was established before route hydration settled (for
      // example resources became ready while a deep project link was still
      // resolving). Run the deferred cleanup now that authorization is known.
      firstSnapshotPurgeDoneRef.current = true;
      runFirstSnapshotPurge();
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

    // Every project on the routed device that lost authorization in this
    // refresh. A project list or session list route must purge its sessions
    // too, before any navigation.
    const revokedProjectKeys = Array.from(previous.projects).filter(
      (key) =>
        key.startsWith(`${currentRoute.deviceId}:`) &&
        !projectKeys.has(key),
    );
    let routedProjectRevoked = false;
    for (const revokedKey of revokedProjectKeys) {
      const projectId = revokedKey.slice(revokedKey.indexOf(":") + 1);
      const sessionIds = collectProjectSessionIds(
        currentRoute.deviceId,
        projectId,
        previousProjects,
        previousSessions,
        knownProjectSessionsRef.current,
      );
      if (sessionIds.length > 0) {
        // Creates per-session tombstones/cross-tab signals and strips
        // messages/drafts/todos/models, preserving other projects and devices.
        void purgeProjectSessions(currentRoute.deviceId, sessionIds);
      }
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
    location.pathname,
    projectResources,
    sessionResources,
    devices,
    isMobileConsole,
    routeSettledPathname,
  ]);

  // Deferred initial-deep-link decision. Once the authoritative resource lists
  // are ready, a routed session that resolved as definitively not-found loses
  // access: purge its stale local data and navigate away, unless this tab
  // explicitly created it and it is still propagating (authoritative
  // appearance, failure, or timeout clears that protection).
  useEffect(() => {
    if (!resourcesReady) return;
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
    // an authorized session; the pending decision is simply stale.
    if (
      sessionResources.some(
        (session) =>
          session.deviceId === pending.deviceId &&
          session.id === pending.sessionId,
      )
    ) {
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
  }, [resourcesReady, location.pathname, sessionResources]);

  // Deferred initial-deep-link decision for a definitively revoked project.
  // Once the authoritative resource lists are ready, a routed project that
  // resolved as not-found loses access: purge every known session of that
  // project and navigate away, unless the project reached the authoritative
  // list (the earlier miss was a transient bootstrap race).
  useEffect(() => {
    if (!resourcesReady) return;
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
    // an authorized project; the pending decision is simply stale.
    if (
      projectResources.some(
        (project) =>
          project.deviceId === pending.deviceId &&
          project.id === pending.projectId,
      )
    ) {
      return;
    }
    setError("Project not found or you don't have access");
    purgeProject(pending.deviceId, pending.projectId);
    navigate(
      routeToPath(parentRoute(currentRoute as WorkspaceRoute)),
      { replace: true },
    );
  }, [resourcesReady, location.pathname, projectResources]);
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
  for (const [sessionId, info] of Object.entries(store.sessionProjectIndex)) {
    if (belongs(info.deviceId, info.projectID, info.projectPath)) {
      sessionIds.add(sessionId);
    }
  }
  return Array.from(sessionIds);
}

// Enumerates every locally-known session that is no longer authorized on the
// first authoritative snapshot after reload/login, grouped per device so a
// single purgeProjectSessions pass writes tombstones and cross-tab signals for
// all of them. A session is preserved only when it is listed by the
// authoritative resources, or its project is authorized (including projects
// confirmed through a direct deep-link resolution), or this tab explicitly
// created it and it is still propagating. Never-authorized and orphaned
// persisted sessions fail closed and are purged.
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
    { deviceId: string; projectId?: string; directory?: string }
  >();
  const rememberSession = (
    sessionId: string,
    deviceId: string,
    projectId: string | undefined,
    directory: string | undefined,
  ) => {
    if (!sessionId || !deviceId) return;
    const existing = attribution.get(sessionId);
    attribution.set(sessionId, {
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
      const existing = attribution.get(sessionId);
      rememberSession(sessionId, deviceId, existing?.projectId, existing?.directory);
    }
  }
  for (const [key, sessionId] of Object.entries(store.selectedSessionIdByProjectKey)) {
    const separator = key.indexOf(":");
    if (separator < 1 || !sessionId) continue;
    const deviceId = key.slice(0, separator);
    const directory = key.slice(separator + 1);
    const existing = attribution.get(sessionId);
    rememberSession(sessionId, deviceId, existing?.projectId, directory);
  }
  // Session-project index entries may be missing the device (older persisted
  // data): merge their project identity into the device inferred from the
  // device-keyed caches so the project can still be matched to authorization.
  for (const [sessionId, info] of Object.entries(store.sessionProjectIndex)) {
    if (!info || typeof info !== "object") continue;
    const existing = attribution.get(sessionId);
    const deviceId = info.deviceId || existing?.deviceId;
    if (!deviceId) continue;
    rememberSession(
      sessionId,
      deviceId,
      info.projectID || existing?.projectId,
      info.projectPath || existing?.directory,
    );
  }

  const revokedByDevice = new Map<string, Set<string>>();
  for (const [sessionId, info] of attribution) {
    if (!info || !info.deviceId) continue;
    const sessionKey = `${info.deviceId}:${sessionId}`;
    if (authorizedSessionKeys.has(sessionKey)) continue;
    if (store.isCreatedSessionPropagating(info.deviceId, sessionId)) continue;
    if (projectIsAuthorized(info.deviceId, info.projectId, info.directory)) {
      continue;
    }
    let sessionIds = revokedByDevice.get(info.deviceId);
    if (!sessionIds) {
      sessionIds = new Set();
      revokedByDevice.set(info.deviceId, sessionIds);
    }
    sessionIds.add(sessionId);
  }
  return Array.from(revokedByDevice, ([deviceId, sessionIds]) => ({
    deviceId,
    sessionIds: Array.from(sessionIds),
  }));
}
