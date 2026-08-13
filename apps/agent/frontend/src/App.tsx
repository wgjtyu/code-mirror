import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { Navigate, Route, Routes } from "react-router";
import { ConfigPath, GetConfig, LogPath, SaveConfig, SetWindowFocused, Status, Version } from "../wailsjs/go/main/DesktopApp";
import { EventsOn } from "../wailsjs/runtime/runtime";
import { emptyConfig } from "./constants";
import { DashboardPage } from "./pages/DashboardPage";
import { SettingsPage } from "./pages/SettingsPage";
import type { AgentConfig, AgentStatus, MessageState, PiRuntimeStatus } from "./types";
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
  const loadedCredentials = useRef({ cloudUrl: "", deviceId: "", deviceToken: "" });

  useEffect(() => {
    void reload();
  }, []);

  useEffect(() => {
    return EventsOn("agent-status", (nextStatus: AgentStatus) => {
      setStatus(nextStatus);
    });
  }, []);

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
      await SaveConfig(nextConfig);
      loadedCredentials.current = {
        cloudUrl: nextConfig.cloudUrl ?? "",
        deviceId: nextConfig.deviceId ?? "",
        deviceToken: nextConfig.deviceToken ?? "",
      };
      setConfig(nextConfig);
      setMessage({ tone: "success", text: "Saved. Tunnel restarted with the latest configuration." });
      setStatus(await Status() as AgentStatus);
      return true;
    } catch (error) {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : String(error) });
      return false;
    } finally {
      setSaving(false);
    }
  }

  const configured = Boolean(status.configured);
  const rootCount = workspaceRoots.split("\n").map((root) => root.trim()).filter(Boolean).length;
  const cloudHost = safeURLHost(config.cloudUrl) || "not linked";
  const connectionReady = Boolean(config.cloudUrl && config.deviceId && config.deviceToken);
  const connectionStatus = status.connectionStatus || (configured ? "connecting" : "not_configured");
  const runtimeAvailable = status.runtimeAvailable !== false;
  const opencodeServes = Array.isArray(status.opencodeServes) ? status.opencodeServes : [];

  const piRuntime = status.piRuntime as PiRuntimeStatus | undefined;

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
          />
        }
      />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
