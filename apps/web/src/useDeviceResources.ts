import { useRef, useState } from "react";
import {
  ProjectResource,
  SessionResource,
  isAbortError,
  listDevices,
  listMyShares,
  listResourceProjects,
  listResourceSessions,
  logFrontend,
} from "./api";
import { BusyAction } from "./appTypes";
import { errorMessage } from "./appHelpers";
import { SessionStatusDetail, SessionStatusType } from "./useOpencodeEvents";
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

export function useDeviceResources({
  selectedDeviceId,
  setBusyAction,
  setSessionStatusValue,
  setSessionStatusDetailValue,
  refreshProjects,
}: UseDeviceResourcesOptions) {
  const [devicesRefreshing, setDevicesRefreshing] = useState(false);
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
  const latestVisibleDeviceIds = useRef(
    new Set(useWebStore.getState().devices.map((device) => device.id)),
  );
  const deviceCleanupChain = useRef(Promise.resolve());

  const setDevices = useWebStore((state) => state.setDevices);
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
    const authoritativeListStartedAt = Date.now();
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
      const nextVisibleDeviceIds = new Set(
        nextDevices.map((device) => device.id),
      );
      const removedDeviceIds = Array.from(previousVisibleDeviceIds).filter(
        (deviceId) => !nextVisibleDeviceIds.has(deviceId),
      );
      latestVisibleDeviceIds.current = nextVisibleDeviceIds;
      const nextSelectedDeviceId = nextDevices.some(
        (device) => device.id === selectedDeviceId,
      )
        ? selectedDeviceId
        : nextDevices[0]?.id || "";
      setDevices(nextDevices);
      setSelectedDeviceId(nextSelectedDeviceId);
      void logFrontend("info", "frontend devices loaded", {
        count: nextDevices.length,
        deviceIDs: nextDevices.map((device) => device.id),
        selectedDeviceID: nextSelectedDeviceId,
      });
      if (selectedDeviceId && nextSelectedDeviceId !== selectedDeviceId) {
        clearDeviceWorkspaceState();
      }
      const cleanup = deviceCleanupChain.current.then(async () => {
        // Re-check against the newest authoritative response after every queued
        // operation so an older removal cannot win over a later re-share.
        for (const deviceId of removedDeviceIds) {
          if (!latestVisibleDeviceIds.current.has(deviceId))
            await purgeDeviceData(deviceId);
        }
        for (const deviceId of nextVisibleDeviceIds) {
          if (latestVisibleDeviceIds.current.has(deviceId))
            await restoreDeviceData(deviceId, authoritativeListStartedAt);
        }
      });
      deviceCleanupChain.current = cleanup.catch(() => undefined);
      await cleanup;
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

  async function refreshSessionResources() {
    try {
      const data = await listResourceSessions();
      setSessionResources(Array.isArray(data.sessions) ? data.sessions : []);
    } catch (err) {
      void logFrontend("warn", "session resources refresh failed", {
        error: errorMessage(err),
      });
      setSessionResources([]);
    }
  }

  async function refreshProjectResources(options: ProjectRefreshOptions = {}) {
    const signal = options.signal;
    if (signal?.aborted) return [];
    try {
      const data = await listResourceProjects({ signal });
      const nextProjects = Array.isArray(data.projects) ? data.projects : [];
      setProjectResources(nextProjects);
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
    try {
      const data = await listMyShares();
      setMySharedProjects(Array.isArray(data.projects) ? data.projects : []);
      setMySharedSessions(Array.isArray(data.sessions) ? data.sessions : []);
    } catch (err) {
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
    devicesRefreshing,
    mySharedProjects,
    mySharedSessions,
    projectResources,
    refreshDevices,
    refreshMyShares,
    refreshProjectResources,
    refreshProjectsAndResources,
    refreshSessionResources,
    selectDevice,
    sessionResources,
    setMySharedProjects,
    setMySharedSessions,
    setProjectResources,
    setSessionResources,
  };
}
