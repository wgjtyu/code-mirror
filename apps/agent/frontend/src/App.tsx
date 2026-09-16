import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { Navigate, Route, Routes } from "react-router";
import { CheckForUpdate, ConfigPath, GetConfig, ListPiApprovalReviewerModels, LogPath, SaveConfig, SetWindowFocused, Status, Version } from "../wailsjs/go/main/DesktopApp";
import { EventsOn } from "../wailsjs/runtime/runtime";
import { emptyConfig } from "./constants";
import { DashboardPage } from "./pages/DashboardPage";
import { SettingsPage } from "./pages/SettingsPage";
import type { AgentConfig, AgentStatus, MessageState, PiReviewerModelOption, PiRuntimeStatus, UpdateProgress } from "./types";
import { safeURLHost, isClearingDeviceCredential, CLEAR_CREDENTIAL_CONFIRM_MESSAGE } from "./utils/config";

export function App() {
  const [config, setConfig] = useState<AgentConfig>(emptyConfig);
  const [workspaceRoots, setWorkspaceRoots] = useState("");
  const [configPath, setConfigPath] = useState("");
  const [logPath, setLogPath] = useState("");
  const [version, setVersion] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<AgentStatus>({});
  const [saving, setSaving] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [message, setMessage] = useState<MessageState | null>(null);
  const [reviewerModels, setReviewerModels] = useState<PiReviewerModelOption[]>([]);
  const [reviewerModelsLoading, setReviewerModelsLoading] = useState(false);
  const [reviewerModelsError, setReviewerModelsError] = useState("");
  const [reviewerModelsRevision, setReviewerModelsRevision] = useState(0);
  const reviewerModelsRequest = useRef(0);

  const [updating, setUpdating] = useState(false);
  const [updateProgress, setUpdateProgress] = useState<UpdateProgress | null>(null);
  const loadedCredentials = useRef({ cloudUrl: "", deviceId: "", deviceToken: "" });

  useEffect(() => {
    void reload();
  }, []);

  useEffect(() => {
    return EventsOn("agent-status", (nextStatus: AgentStatus) => {
      setStatus(nextStatus);
    });
  }, []);

  useEffect(() => EventsOn("update-progress", (progress: UpdateProgress) => {
    setUpdateProgress(progress);
    if (progress.stage === "error") setUpdating(false);
  }), []);

  const piRuntime = status.piRuntime as PiRuntimeStatus | undefined;
  const piReviewerCatalogAvailable = Boolean(
    (config.backendKind === "pi" || config.backendKind === "hybrid")
      && piRuntime?.state === "ready"
      && piRuntime.capabilities?.modelCatalog
      && piRuntime.capabilities?.modelInvocation,
  );

  useEffect(() => {
    const request = ++reviewerModelsRequest.current;
    if (!piReviewerCatalogAvailable) {
      setReviewerModels([]);
      setReviewerModelsLoading(false);
      setReviewerModelsError("");
      return;
    }
    setReviewerModelsLoading(true);
    setReviewerModelsError("");
    void ListPiApprovalReviewerModels().then((models) => {
      if (reviewerModelsRequest.current !== request) return;
      setReviewerModels([...models].sort((a, b) => a.providerId.localeCompare(b.providerId) || a.modelId.localeCompare(b.modelId)));
    }).catch((error) => {
      if (reviewerModelsRequest.current !== request) return;
      setReviewerModels([]);
      setReviewerModelsError(error instanceof Error ? error.message : String(error));
    }).finally(() => {
      if (reviewerModelsRequest.current === request) setReviewerModelsLoading(false);
    });
  }, [piReviewerCatalogAvailable, reviewerModelsRevision]);

  useEffect(() => {
    function handleFocus() {
      void SetWindowFocused(true);
    }

    function handleBlur() {
      void SetWindowFocused(false);
    }

    window.addEventListener("focus", handleFocus);
    window.addEventListener("blur", handleBlur);

    return () => {
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener("blur", handleBlur);
    };
  }, []);

  async function reload(): Promise<void> {
    setReloading(true);
    try {
      const [nextConfig, nextPath, nextLogPath, nextVersion, nextStatus] = await Promise.all([
        GetConfig() as Promise<AgentConfig>,
        ConfigPath(),
        LogPath(),
        Version(),
        Status() as Promise<AgentStatus>,
      ]);
      setConfig({ ...emptyConfig, ...nextConfig });
      setWorkspaceRoots((nextConfig.workspaceRoots ?? []).join("\n"));
      loadedCredentials.current = {
        cloudUrl: nextConfig.cloudUrl ?? "",
        deviceId: nextConfig.deviceId ?? "",
        deviceToken: nextConfig.deviceToken ?? "",
      };
      setConfigPath(nextPath);
      setLogPath(nextLogPath);
      setVersion(nextVersion);
      setStatus(nextStatus);
      setMessage(null);
    } catch (error) {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : String(error) });
    } finally {
      setReloading(false);
    }
  }

  async function save(event: FormEvent): Promise<boolean> {
    event.preventDefault();
    setSaving(true);
    setMessage(null);
    try {
      const nextConfig = {
        ...config,
        portBase: Number(config.portBase) || 4096,
        workspaceRoots: workspaceRoots
          .split("\n")
          .map((root) => root.trim())
          .filter(Boolean),
      };
      if (isClearingDeviceCredential(loadedCredentials.current, nextConfig)) {
        if (!window.confirm(CLEAR_CREDENTIAL_CONFIRM_MESSAGE)) {
          return false;
        }
      }
      const restarted = await SaveConfig(nextConfig);
      loadedCredentials.current = {
        cloudUrl: nextConfig.cloudUrl ?? "",
        deviceId: nextConfig.deviceId ?? "",
        deviceToken: nextConfig.deviceToken ?? "",
      };
      setConfig(nextConfig);
      setMessage({
        tone: "success",
        text: restarted
          ? "Saved. Tunnel restarted with the latest configuration."
          : "Saved. Pi approval reviewer applied without restarting the tunnel.",
      });
      setStatus(await Status() as AgentStatus);
      return true;
    } catch (error) {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : String(error) });
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function checkForUpdate(): Promise<void> {
    setUpdating(true);
    setUpdateProgress({ stage: "checking", downloaded: 0, total: 0, percent: 0, speed: 0 });
    try {
      const result = await CheckForUpdate();
      if (result.status === "up_to_date") {
        setUpdateProgress({ stage: "up_to_date", downloaded: 0, total: 0, percent: 100, speed: 0 });
        setUpdating(false);
      } else if (result.status === "restarting") {
        setUpdateProgress({ stage: "restarting", downloaded: 0, total: 0, percent: 100, speed: 0 });
      }
    } catch (error) {
      setUpdateProgress({ stage: "error", downloaded: 0, total: 0, percent: 0, speed: 0, error: error instanceof Error ? error.message : String(error) });
      setUpdating(false);
    }
  }

  const configured = Boolean(status.configured);
  const rootCount = workspaceRoots.split("\n").map((root) => root.trim()).filter(Boolean).length;
  const cloudHost = safeURLHost(config.cloudUrl) || "not linked";
  const connectionReady = Boolean(config.cloudUrl && config.deviceId && config.deviceToken);
  const connectionStatus = status.connectionStatus || (configured ? "connecting" : "not_configured");
  const runtimeAvailable = status.runtimeAvailable !== false;
  const opencodeServes = Array.isArray(status.opencodeServes) ? status.opencodeServes : [];

  const dashboardProps = {
    cloudHost,
    config,
    configPath,
    configured,
    connectionReady,
    connectionStatus,
    runtimeAvailable,
    logPath,
    message,
    reloading,
    reload,
    rootCount,
    opencodeServes,
    piRuntime,
    version,
  };

  const settingsProps = {
    cloudHost,
    config,
    configured,
    connectionReady,
    connectionStatus,
    runtimeAvailable,
    message,
    reloading,
    reload,
    version,
    workspaceRoots,
    updating,
    updateProgress,
    checkForUpdate,
    reviewerModels,
    reviewerModelsLoading,
    reviewerModelsError,
    piReviewerCatalogAvailable,
    reloadReviewerModels: () => setReviewerModelsRevision((revision) => revision + 1),
  };

  return (
    <Routes>
      <Route path="/" element={<DashboardPage {...dashboardProps} />} />
      <Route
        path="/settings"
        element={
          <SettingsPage
            {...settingsProps}
            saving={saving}
            save={save}
            setConfig={setConfig}
            setWorkspaceRoots={setWorkspaceRoots}
            updating={updating}
            updateProgress={updateProgress}
            checkForUpdate={checkForUpdate}
          />
        }
      />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
