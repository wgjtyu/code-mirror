import { useState } from "react";
import { ProjectResource, SessionResource, listDevices, listMyShares, listResourceProjects, listResourceSessions, logFrontend } from "./api";
import { BusyAction } from "./appTypes";
import { errorMessage } from "./appHelpers";
import { MobilePane } from "./MobileDeviceList";
import { SessionStatusDetail, SessionStatusType } from "./useOpencodeEvents";
import { useWebStore } from "./store";

type UseDeviceResourcesOptions = {
  selectedDeviceId: string;
  isMobileConsole: boolean;
  setBusyAction: (action: BusyAction | null) => void;
  setMobilePane: (pane: MobilePane | ((current: MobilePane) => MobilePane)) => void;
  setSessionStatusValue: (status: SessionStatusType) => void;
  setSessionStatusDetailValue: (detail: SessionStatusDetail) => void;
  refreshProjects: () => Promise<void>;
};

export function useDeviceResources({
  selectedDeviceId,
  isMobileConsole,
  setBusyAction,
  setMobilePane,
  setSessionStatusValue,
  setSessionStatusDetailValue,
  refreshProjects,
}: UseDeviceResourcesOptions) {
  const [devicesRefreshing, setDevicesRefreshing] = useState(false);
  const [projectResources, setProjectResources] = useState<ProjectResource[]>([]);
  const [sessionResources, setSessionResources] = useState<SessionResource[]>([]);
  const [mySharedProjects, setMySharedProjects] = useState<ProjectResource[]>([]);
  const [mySharedSessions, setMySharedSessions] = useState<SessionResource[]>([]);

  const setDevices = useWebStore((state) => state.setDevices);
  const setSelectedDeviceId = useWebStore((state) => state.setSelectedDeviceId);
  const setProjectPath = useWebStore((state) => state.setProjectPath);
  const setActiveProjectPath = useWebStore((state) => state.setActiveProjectPath);
  const setSessions = useWebStore((state) => state.setSessions);
  const setSelectedSessionId = useWebStore((state) => state.setSelectedSessionId);
  const setMessages = useWebStore((state) => state.setMessages);
  const setModelLimits = useWebStore((state) => state.setModelLimits);
  const devices = useWebStore((state) => state.devices);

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
    const cachedDevices = useWebStore.getState().devices;
    void logFrontend("info", "frontend devices cache checked", {
      cacheCount: cachedDevices.length,
      cacheHit: cachedDevices.length > 0,
      selectedDeviceID: selectedDeviceId,
    });
    if (!options.silent && cachedDevices.length === 0) setBusyAction("refreshDevices");
    setDevicesRefreshing(true);
    try {
      const data = await listDevices();
      const nextDevices = Array.isArray(data.devices) ? data.devices : [];
      const nextSelectedDeviceId = nextDevices.some((device) => device.id === selectedDeviceId) ? selectedDeviceId : nextDevices[0]?.id || "";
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
      void logFrontend("warn", "session resources refresh failed", { error: errorMessage(err) });
      setSessionResources([]);
    }
  }

  async function refreshProjectResources() {
    try {
      const data = await listResourceProjects();
      setProjectResources(Array.isArray(data.projects) ? data.projects : []);
    } catch (err) {
      void logFrontend("warn", "project resources refresh failed", { error: errorMessage(err) });
      setProjectResources([]);
    }
  }

  async function refreshMyShares() {
    try {
      const data = await listMyShares();
      setMySharedProjects(Array.isArray(data.projects) ? data.projects : []);
      setMySharedSessions(Array.isArray(data.sessions) ? data.sessions : []);
    } catch (err) {
      void logFrontend("warn", "my shares refresh failed", { error: errorMessage(err) });
      setMySharedProjects([]);
      setMySharedSessions([]);
    }
  }

  async function refreshProjectsAndResources() {
    await refreshProjects();
    await refreshProjectResources();
  }

  function selectDevice(deviceId: string) {
    if (deviceId !== selectedDeviceId) {
      clearDeviceWorkspaceState();
    }
    setSelectedDeviceId(deviceId);
    if (isMobileConsole) setMobilePane("projects");
  }

  function goBackMobilePane() {
    setMobilePane((current) => {
      if (current === "messages") return "sessions";
      if (current === "sessions") return "projects";
      if (current === "projects" && devices.length !== 1) return "devices";
      return current;
    });
  }

  return {
    clearDeviceWorkspaceState,
    devicesRefreshing,
    goBackMobilePane,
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
