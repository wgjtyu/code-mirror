import { useEffect, useRef } from "react";
import { useLocation, useNavigate, useParams } from "react-router";
import { resolveProject, resolveSession } from "./api";
import { AppRoute, WorkspaceRoute, isWorkspaceRoute, parseRoute, parentRoute, routeToPath } from "./routes";

type RouteHydrationOptions = {
  devices: Array<{ id: string; name: string }>;
  devicesLoaded: boolean;
  isMobileConsole: boolean;
  projectResources: Array<{ id: string; deviceId: string; directory: string; title?: string }>;
  sessions: Array<{ id: string }>;
  sessionResources: Array<{ id: string; deviceId: string; projectId?: string; directory?: string; title?: string }>;
  activeDirectory: string;
  selectedDeviceId: string;
  selectedSessionId: string;
  loadProjects: (deviceId: string, options?: { signal?: AbortSignal }) => Promise<void>;
  loadSessions: (directory: string, options?: { deviceId?: string; signal?: AbortSignal }) => Promise<void>;
  loadMessages: (sessionId?: string, options?: { deviceId?: string; requestDirectory?: string; silent?: boolean; scrollToEnd?: boolean; force?: boolean; signal?: AbortSignal }) => Promise<void>;
  setSelectedDeviceId: (deviceId: string) => void;
  setActiveProjectPath: (path: string) => void;
  setProjectPath: (path: string) => void;
  bindSelectedSession: (deviceId: string, sessionId: string) => void;
  setError: (error: string) => void;
  clearDeviceWorkspaceState: () => void;
};

export function useRouteHydration({
  devices,
  devicesLoaded,
  isMobileConsole,
  projectResources,
  sessions,
  sessionResources,
  activeDirectory,
  selectedDeviceId,
  selectedSessionId,
  loadProjects,
  loadSessions,
  loadMessages,
  setSelectedDeviceId,
  setActiveProjectPath,
  setProjectPath,
  bindSelectedSession,
  setError,
  clearDeviceWorkspaceState,
}: RouteHydrationOptions) {
  const navigate = useNavigate();
  const location = useLocation();
  const requestIdRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const route = parseRoute(location.pathname);
    const currentRequestId = ++requestIdRef.current;

    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    abortControllerRef.current = new AbortController();
    const signal = abortControllerRef.current.signal;

    setError("");

    if (route?.name === "inboxInteraction") {
      hydrateInboxDevice(route.deviceId, signal, currentRequestId);
      return () => abortControllerRef.current?.abort();
    }
    if (!route || !isWorkspaceRoute(route)) {
      if (!route) {
        const legacyMatch = location.pathname.match(/^\/sessions\/([^/]+)\/?$/);
        if (legacyMatch) {
          resolveLegacySession(legacyMatch[1], signal, currentRequestId);
        }
      }
      return;
    }

    hydrateWorkspaceRoute(route, signal, currentRequestId);

    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };

    async function resolveLegacySession(sessionId: string, signal: AbortSignal, requestId: number) {
      try {
        const session = await resolveSession(sessionId, { signal });
        if (signal.aborted || requestId !== requestIdRef.current) return;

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
        if (!signal.aborted && requestId === requestIdRef.current) {
          setError("Session not found or you don't have access");
          navigate(routeToPath({ name: "devices" }), { replace: true });
        }
      }
    }

    async function hydrateInboxDevice(deviceId: string, signal: AbortSignal, requestId: number) {
      if (!devicesLoaded || !devices.some((device) => device.id === deviceId)) return;
      if (selectedDeviceId !== deviceId) {
        clearDeviceWorkspaceState();
        setSelectedDeviceId(deviceId);
      }
      if (signal.aborted || requestId !== requestIdRef.current) return;
      try {
        await loadProjects(deviceId, { signal });
      } catch {
        if (!signal.aborted && requestId === requestIdRef.current) setError("Unable to load this device");
      }
    }

    async function hydrateWorkspaceRoute(route: WorkspaceRoute, signal: AbortSignal, requestId: number) {
      try {
        if (!devicesLoaded) return;

        if (devices.length === 0) {
          return;
        }

        if (route.name === "devices") {
          if (isMobileConsole && devices.length === 1) {
            navigate(routeToPath({ name: "projects", deviceId: devices[0].id }), { replace: true });
          }
          return;
        }

        const deviceExists = devices.some((d) => d.id === route.deviceId);
        if (!deviceExists) {
          setError("Device not found or you don't have access");
          navigate(routeToPath({ name: "devices" }), { replace: true });
          return;
        }

        const deviceChanged = selectedDeviceId !== route.deviceId;
        if (deviceChanged) {
          clearDeviceWorkspaceState();
          setSelectedDeviceId(route.deviceId);
        }

        if (route.name === "projects") {
          if (deviceChanged || projectResources.every((p) => p.deviceId !== route.deviceId)) {
            await loadProjects(route.deviceId, { signal });
            if (signal.aborted || requestId !== requestIdRef.current) return;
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
            if (signal.aborted || requestId !== requestIdRef.current) return;
            if (project.deviceId !== route.deviceId) {
              throw new Error("Project belongs to different device");
            }
          } catch {
            if (!signal.aborted && requestId === requestIdRef.current) {
              setError("Project not found or you don't have access");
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
          if (deviceChanged || directoryChanged) {
            await loadSessions(project.directory, { deviceId: route.deviceId, signal });
            if (signal.aborted || requestId !== requestIdRef.current) return;
          }
          return;
        }

        let session = sessionResources.find((s) => s.id === route.sessionId && s.deviceId === route.deviceId);
        if (!session) {
          try {
            session = await resolveSession(route.sessionId, { signal });
            if (signal.aborted || requestId !== requestIdRef.current) return;
            if (session.deviceId !== route.deviceId) {
              throw new Error("Session belongs to different device");
            }
          } catch {
            if (!signal.aborted && requestId === requestIdRef.current) {
              setError("Session not found or you don't have access");
              navigate(routeToPath(parentRoute(route)), { replace: true });
            }
            return;
          }
        }

        const targetSessionMissing = !sessions.some((item) => item.id === route.sessionId);
        if (deviceChanged || directoryChanged || targetSessionMissing) {
          await loadSessions(project.directory, { deviceId: route.deviceId, signal });
          if (signal.aborted || requestId !== requestIdRef.current) return;
        }

        const sessionChanged = selectedSessionId !== route.sessionId;
        if (sessionChanged) {
          bindSelectedSession(route.deviceId, route.sessionId);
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
        if (!signal.aborted && requestId === requestIdRef.current) {
          setError(err instanceof Error ? err.message : "Failed to load resource");
        }
      }
    }
  }, [
    location.pathname,
    devicesLoaded,
    devices.length,
    devices.map((d) => d.id).join(","),
    projectResources.map((p) => p.id).join(","),
    sessions.map((s) => s.id).join(","),
    sessionResources.map((s) => s.id).join(","),
  ]);
}
