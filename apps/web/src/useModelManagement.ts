import { useEffect, useRef, useState } from "react";
import { ModelInfo, ModelLimits, Session, logFrontend, opencode } from "./api";
import { errorMessage } from "./appHelpers";
import { normalizeModels } from "./modelUtils";

type UseModelManagementOptions = {
  activeDirectory: string;
  auth: string;
  enabled: boolean;
  modelLimits: ModelLimits;
  refreshModelLimits: (projectPath: string) => Promise<void>;
  selectedDeviceId: string;
  selectedSession?: Session;
};

export function useModelManagement({
  activeDirectory,
  auth,
  enabled,
  modelLimits,
  refreshModelLimits,
  selectedDeviceId,
  selectedSession,
}: UseModelManagementOptions) {
  const [models, setModels] = useState<ModelInfo[]>([]);
  const contextLimitLogKeyRef = useRef("");
  const modelLimitRefreshKeyRef = useRef("");

  useEffect(() => {
    if (!selectedSession?.model?.providerID || !selectedSession.model.id) return;
    const currentModelKey = `${selectedSession.model.providerID}/${selectedSession.model.id}`;
    const hasLimit = Boolean(modelLimits[currentModelKey]?.context);
    const logKey = `${selectedSession.id}:${currentModelKey}:${hasLimit ? "hit" : "missing"}`;
    if (contextLimitLogKeyRef.current === logKey) return;
    contextLimitLogKeyRef.current = logKey;
    void logFrontend(hasLimit ? "info" : "warn", hasLimit ? "context model limit resolved" : "context model limit missing", {
      sessionID: selectedSession.id,
      modelKey: currentModelKey,
      projectPath: activeDirectory,
      loadedModelLimitCount: Object.keys(modelLimits).length,
      contextLimit: modelLimits[currentModelKey]?.context,
    });
  }, [activeDirectory, modelLimits, selectedSession]);

  useEffect(() => {
    if (!enabled || auth !== "authenticated" || !selectedDeviceId || !activeDirectory) return;
    if (!selectedSession?.model?.providerID || !selectedSession.model.id) return;
    const currentModelKey = `${selectedSession.model.providerID}/${selectedSession.model.id}`;
    if (modelLimits[currentModelKey]?.context) return;

    const refreshKey = `${selectedDeviceId}:${activeDirectory}:${currentModelKey}`;
    if (modelLimitRefreshKeyRef.current === refreshKey) return;
    modelLimitRefreshKeyRef.current = refreshKey;
    void refreshModelLimits(activeDirectory);
  }, [activeDirectory, auth, enabled, modelLimits, refreshModelLimits, selectedDeviceId, selectedSession]);

  useEffect(() => {
    if (!enabled || auth !== "authenticated" || !selectedDeviceId || !activeDirectory) {
      setModels((current) => current.length > 0 ? [] : current);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const data = await opencode<ModelInfo[]>(selectedDeviceId, {
          method: "GET",
          path: "/cm/models",
          projectPath: activeDirectory,
        });
        if (!cancelled) setModels(normalizeModels(data));
      } catch (err) {
        if (!cancelled) {
          setModels((current) => current.length > 0 ? [] : current);
          void logFrontend("warn", "models refresh failed", { deviceID: selectedDeviceId, projectPath: activeDirectory, error: errorMessage(err) });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeDirectory, auth, enabled, selectedDeviceId]);

  return models;
}
