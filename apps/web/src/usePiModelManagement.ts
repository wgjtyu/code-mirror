import { useCallback, useEffect, useRef, useState } from "react";
import {
  isAbortError,
  isValidPiSessionId,
  listPiModels,
  ModelInfo,
  PiModelCatalog,
  isPiThinkingLevel,
  RequestError,
} from "./api";
import { SelectedModel } from "./store";

export type PiModelCatalogStatus = "idle" | "loading" | "ready" | "unsupported" | "error";

type UsePiModelManagementOptions = {
  accountId: string;
  auth: string;
  selectedDeviceId: string;
  selectedSessionId: string;
  setSelectedSessionModel: (sessionId: string, model: SelectedModel | undefined) => void;
};

type CatalogState = {
  identity: string;
  models: ModelInfo[];
  status: PiModelCatalogStatus;
};

export function usePiModelManagement({
  accountId,
  auth,
  selectedDeviceId,
  selectedSessionId,
  setSelectedSessionModel,
}: UsePiModelManagementOptions) {
  const isPiSelection = isValidPiSessionId(selectedSessionId);
  const identity = `${accountId}\0${selectedDeviceId}\0${selectedSessionId}`;
  const requestIdentity = `${auth}\0${identity}`;
  const identityRef = useRef({ key: requestIdentity, generation: 0 });
  if (identityRef.current.key !== requestIdentity) {
    identityRef.current = { key: requestIdentity, generation: identityRef.current.generation + 1 };
  }
  const retryRef = useRef({ key: requestIdentity, attempts: 0 });
  if (retryRef.current.key !== requestIdentity) retryRef.current = { key: requestIdentity, attempts: 0 };
  const [fetchRevision, setFetchRevision] = useState(0);
  const [catalog, setCatalog] = useState<CatalogState>({ identity: "", models: [], status: "idle" });
  const catalogRef = useRef(catalog);
  const updateCatalog = useCallback((next: CatalogState) => {
    catalogRef.current = next;
    setCatalog(next);
  }, []);
  const refresh = useCallback(() => {
    setFetchRevision((revision) => revision + 1);
  }, []);

  useEffect(() => {
    const generation = identityRef.current.generation;
    const requestIsCurrent = () => identityRef.current.key === requestIdentity
      && identityRef.current.generation === generation;

    if (auth !== "authenticated" || !accountId || !selectedDeviceId || !isPiSelection) {
      updateCatalog({ identity, models: [], status: "idle" });
      return;
    }

    // Preserve the previous catalog while refreshing the same identity so an
    // explicit refresh (e.g. model picker open) does not flash an empty list.
    const previous = catalogRef.current;
    const isRefresh = previous.identity === identity && previous.models.length > 0;
    const controller = new AbortController();
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    updateCatalog(isRefresh ? { identity, models: previous.models, status: "loading" } : { identity, models: [], status: "loading" });
    void listPiModels(selectedDeviceId, selectedSessionId, { signal: controller.signal })
      .then((response) => {
        if (!requestIsCurrent()) return;
        const normalized = normalizePiModelCatalog(response);
        if (!normalized) {
          updateCatalog(isRefresh ? { identity, models: previous.models, status: "error" } : { identity, models: [], status: "error" });
          return;
        }
        retryRef.current.attempts = 0;
        setSelectedSessionModel(selectedSessionId, normalized.current);
        updateCatalog({ identity, models: normalized.models, status: "ready" });
      })
      .catch((error: unknown) => {
        if (!requestIsCurrent() || isAbortError(error)) return;
        const unsupported = error instanceof RequestError && error.status === 501 && error.code === "model_operation_unsupported";
        updateCatalog(isRefresh ? { identity, models: previous.models, status: "error" } : { identity, models: [], status: unsupported ? "unsupported" : "error" });
        if (!unsupported && retryRef.current.attempts < 3) {
          const delay = 1000 * (2 ** retryRef.current.attempts);
          retryRef.current.attempts += 1;
          retryTimer = setTimeout(() => {
            if (requestIsCurrent()) setFetchRevision((revision) => revision + 1);
          }, delay);
        }
      });

    return () => {
      controller.abort();
      if (retryTimer !== undefined) clearTimeout(retryTimer);
    };
  }, [accountId, auth, identity, isPiSelection, requestIdentity, fetchRevision, selectedDeviceId, selectedSessionId, setSelectedSessionModel, updateCatalog]);

  return auth === "authenticated" && accountId && selectedDeviceId && isPiSelection && catalog.identity === identity
    ? { models: catalog.models, status: catalog.status, refresh }
    : { models: [] as ModelInfo[], status: "idle" as PiModelCatalogStatus, refresh };
}

export function normalizePiModelCatalog(value: unknown): { models: ModelInfo[]; current: SelectedModel | undefined } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const catalog = value as Partial<PiModelCatalog> & Record<string, unknown>;
  if (!hasExactKeys(catalog, ["models", "current"]) || !Array.isArray(catalog.models) || catalog.models.length > 4096) return null;

  let current: SelectedModel | undefined;
  if (catalog.current !== null) {
    if (!catalog.current || typeof catalog.current !== "object" || Array.isArray(catalog.current)
      || !hasAllowedKeys(catalog.current as unknown as Record<string, unknown>, ["providerId", "modelId", "thinkingLevel"])) return null;
    const providerID = validProviderId(catalog.current.providerId);
    const modelID = validModelId(catalog.current.modelId);
    if (!providerID || !modelID) return null;
    if (catalog.current.thinkingLevel !== undefined && !isPiThinkingLevel(catalog.current.thinkingLevel)) return null;
    current = { providerID, modelID, ...(catalog.current.thinkingLevel ? { thinkingLevel: catalog.current.thinkingLevel } : {}) };
  }

  const models = new Map<string, ModelInfo>();
  for (const value of catalog.models) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const model = value as Record<string, unknown>;
    if (!hasAllowedKeys(model, ["providerId", "providerName", "modelId", "name", "contextWindow", "maxOutputTokens", "reasoning"])) return null;
    const providerID = validProviderId(model.providerId);
    const modelID = validModelId(model.modelId);
    if (!providerID || !modelID) return null;
    const key = `${providerID}/${modelID}`;
    if (models.has(key)) return null;
    const providerName = optionalDisplayName(model.providerName);
    const name = optionalDisplayName(model.name);
    const context = optionalTokenCount(model.contextWindow);
    const output = optionalTokenCount(model.maxOutputTokens);
    if (providerName === null || name === null || context === null || output === null
      || (model.reasoning !== undefined && typeof model.reasoning !== "boolean")) return null;
    models.set(key, {
      key,
      providerID,
      providerName,
      modelID,
      name,
      context,
      output,
      reasoning: typeof model.reasoning === "boolean" ? model.reasoning : undefined,
    });
  }

  if (current && !models.has(`${current.providerID}/${current.modelID}`)) return null;
  return { models: Array.from(models.values()), current };
}

function validProviderId(value: unknown) {
  return typeof value === "string" && byteLength(value) >= 1 && byteLength(value) <= 128 && !/[\s/\\\p{Cc}]/u.test(value) ? value : "";
}

function validModelId(value: unknown) {
  return typeof value === "string" && byteLength(value) >= 1 && value.trim() === value && byteLength(value) <= 512 && !/[\p{Cc}]/u.test(value) ? value : "";
}

function optionalDisplayName(value: unknown): string | undefined | null {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string" || byteLength(value) > 256 || /[\p{Cc}]/u.test(value)) return null;
  return value.trim() || undefined;
}

function optionalTokenCount(value: unknown): number | undefined | null {
  if (value === undefined) return undefined;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 0x7fffffff ? value : null;
}

function byteLength(value: string) {
  return new TextEncoder().encode(value).length;
}

function hasExactKeys(value: Record<string, unknown>, expected: string[]) {
  const keys = Object.keys(value).sort();
  const sortedExpected = [...expected].sort();
  return keys.length === sortedExpected.length && keys.every((key, index) => key === sortedExpected[index]);
}

function hasAllowedKeys(value: Record<string, unknown>, allowed: string[]) {
  return Object.keys(value).every((key) => allowed.includes(key));
}
