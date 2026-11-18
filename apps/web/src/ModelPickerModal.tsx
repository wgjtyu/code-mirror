import { useEffect, useState } from "react";
import { Alert, Badge, Button, Divider, Group, Modal, NativeSelect, ScrollArea, Stack, Text, TextInput, Title } from "@mantine/core";
import { ModelInfo, PiThinkingLevel } from "./api";
import { useMobileOverlay } from "./useMobileOverlayHistory";
import type { PiModelCatalogStatus } from "./usePiModelManagement";

export function ModelPickerModal({
    catalogStatus = "ready",
  disabled,
  models,
  onChange,
  onClose,
    onRetry,
  opened,
  selectedModelKey,
  thinkingLevel,
  thinkingLevelEnabled = false,
}: {
    catalogStatus?: PiModelCatalogStatus;
  disabled: boolean;
  models: ModelInfo[];
  onChange: (modelKey: string, thinkingLevel?: PiThinkingLevel) => void;
  onClose: () => void;
    onRetry?: () => void;
  opened: boolean;
  selectedModelKey: string;
  thinkingLevel?: PiThinkingLevel;
  thinkingLevelEnabled?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [activeProviderID, setActiveProviderID] = useState("");
  const [draftModelKey, setDraftModelKey] = useState(selectedModelKey);
  const [draftThinkingLevel, setDraftThinkingLevel] = useState<PiThinkingLevel>(thinkingLevel || "medium");
  const { handleClose, isMobile } = useMobileOverlay("model-picker", opened, onClose);
  const providers = groupedProviders(models);
  const visibleModels = filterModels(models, query, activeProviderID);
  const selectedModel = models.find((model) => model.key === selectedModelKey);
  const draftModel = models.find((model) => model.key === draftModelKey) || selectedModel;
  const initialProviderID = selectedModel?.providerID || providers[0]?.id || "";

  useEffect(() => {
    if (!opened) return;
    setQuery("");
    setDraftModelKey(selectedModelKey);
    setDraftThinkingLevel(thinkingLevel || "medium");
    setActiveProviderID(initialProviderID);
  }, [initialProviderID, opened, selectedModelKey, thinkingLevel]);

  function confirmSelection() {
    const nextThinkingLevel = draftModel?.reasoning === false ? "off" : draftThinkingLevel;
    if (!draftModelKey || (draftModelKey === selectedModelKey && (!thinkingLevelEnabled || nextThinkingLevel === thinkingLevel))) {
      handleClose();
      return;
    }
    onChange(draftModelKey, thinkingLevelEnabled ? nextThinkingLevel : undefined);
  }

  const title = <ModelPickerTitle selectedModel={selectedModel} totalModels={models.length} />;
  const closeButtonProps = { "aria-label": "Close model picker" };
    const catalogFeedback = <ModelCatalogFeedback status={catalogStatus} hasModels={models.length > 0} onRetry={onRetry} />;

  if (isMobile) {
    return (
      <Modal
        classNames={{
          content: "model-picker-modal model-picker-modal-mobile",
          header: "model-picker-header model-picker-header-mobile",
          body: "model-picker-body model-picker-body-mobile",
        }}
        opened={opened}
        onClose={handleClose}
        title={title}
        fullScreen
        closeButtonProps={closeButtonProps}
      >
        <div className="model-picker-mobile-shell">
          <div className="model-picker-mobile-top">
            <TextInput
              aria-label="Search models"
              className="model-search"
              placeholder="Search by model, provider, or key"
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
            />
            {catalogFeedback}
            {providers.length > 0 && (
              <div className="model-provider-rail-mobile" role="list" aria-label="Model providers">
                <ProviderButton
                  active={!activeProviderID}
                  count={models.length}
                  label="All models"
                  onClick={() => setActiveProviderID("")}
                />
                {providers.map((provider) => (
                  <ProviderButton
                    key={provider.id}
                    active={provider.id === activeProviderID}
                    count={provider.models.length}
                    label={provider.name || provider.id}
                    meta={provider.id}
                    onClick={() => setActiveProviderID(provider.id)}
                  />
                ))}
              </div>
            )}
          </div>

          {providers.length === 0 ? (
            <ScrollArea.Autosize type="auto" className="model-picker-mobile-scroll" scrollbarSize={6}>
              <div className="model-picker-mobile-list">
                {catalogStatus === "ready" && <EmptyModelCatalog />}
              </div>
            </ScrollArea.Autosize>
          ) : (
            <ScrollArea.Autosize type="auto" className="model-picker-mobile-scroll" scrollbarSize={6}>
              <Stack gap="xs" className="model-picker-mobile-list">
                {visibleModels.length === 0 && (
                  <div className="model-empty-state compact">
                    <Text fw={800}>No matching models</Text>
                    <Text size="sm" c="dimmed">Try a different provider or search term.</Text>
                  </div>
                )}
                {visibleModels.map((model) => (
                  <ModelRow
                    key={model.key}
                    active={model.key === draftModelKey}
                    current={model.key === selectedModelKey}
                    model={model}
                    onClick={() => setDraftModelKey(model.key)}
                  />
                ))}
              </Stack>
            </ScrollArea.Autosize>
          )}

          <div className="model-picker-footer model-picker-footer-mobile">
            <div className="model-selected-summary">
              <Text size="xs" c="dimmed" tt="uppercase" fw={800}>Selected model</Text>
              <Text fw={900}>{draftModel ? modelLabel(draftModel) : "None"}</Text>
              {draftModel && <Text size="xs" c="dimmed" className="model-key-text">{draftModel.key}</Text>}
            </div>
            {thinkingLevelEnabled && <ThinkingLevelSelect model={draftModel} value={draftThinkingLevel} onChange={setDraftThinkingLevel} />}
            <Group gap="xs" wrap="nowrap" className="model-picker-footer-actions">
              <Button variant="subtle" color="gray" onClick={handleClose}>Cancel</Button>
              <Button disabled={disabled || !draftModelKey} onClick={confirmSelection}>Use selected model</Button>
            </Group>
          </div>
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      classNames={{ content: "model-picker-modal", header: "model-picker-header", body: "model-picker-body" }}
      opened={opened}
      onClose={handleClose}
      title={title}
      size="min(1040px, calc(100vw - 24px))"
      radius="xl"
      centered
      closeButtonProps={closeButtonProps}
    >
      <Stack gap="md">
        <TextInput
          aria-label="Search models"
          className="model-search"
          placeholder="Search by model, provider, or key"
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
        />

        {catalogFeedback}
        {providers.length === 0 ? (
            catalogStatus === "ready" ? <EmptyModelCatalog /> : null
        ) : (
          <div className="model-picker-grid">
            <ScrollArea.Autosize mah={440} type="auto" className="model-provider-rail">
              <div className="model-provider-list" role="list" aria-label="Model providers">
                <ProviderButton
                  active={!activeProviderID}
                  count={models.length}
                  label="All models"
                  onClick={() => setActiveProviderID("")}
                />
                {providers.map((provider) => (
                  <ProviderButton
                    key={provider.id}
                    active={provider.id === activeProviderID}
                    count={provider.models.length}
                    label={provider.name || provider.id}
                    meta={provider.id}
                    onClick={() => setActiveProviderID(provider.id)}
                  />
                ))}
              </div>
            </ScrollArea.Autosize>

            <ScrollArea.Autosize mah={440} type="auto" className="model-results-panel">
              <Stack gap="xs">
                {visibleModels.length === 0 && (
                  <div className="model-empty-state compact">
                    <Text fw={800}>No matching models</Text>
                    <Text size="sm" c="dimmed">Try a different provider or search term.</Text>
                  </div>
                )}
                {visibleModels.map((model) => (
                  <ModelRow
                    key={model.key}
                    active={model.key === draftModelKey}
                    current={model.key === selectedModelKey}
                    model={model}
                    onClick={() => setDraftModelKey(model.key)}
                  />
                ))}
              </Stack>
            </ScrollArea.Autosize>
          </div>
        )}

        <Divider />
        <div className="model-picker-footer">
          <div className="model-selected-summary">
            <Text size="xs" c="dimmed" tt="uppercase" fw={800}>Selected model</Text>
            <Text fw={900}>{draftModel ? modelLabel(draftModel) : "None"}</Text>
            {draftModel && <Text size="xs" c="dimmed" className="model-key-text">{draftModel.key}</Text>}
          </div>
          <Group gap="xs" wrap="nowrap">
            {thinkingLevelEnabled && <ThinkingLevelSelect model={draftModel} value={draftThinkingLevel} onChange={setDraftThinkingLevel} />}
            <Button variant="subtle" color="gray" onClick={handleClose}>Cancel</Button>
            <Button disabled={disabled || !draftModelKey} onClick={confirmSelection}>Use selected model</Button>
          </Group>
        </div>
      </Stack>
    </Modal>
  );
}

function ModelCatalogFeedback({ status, hasModels, onRetry }: {
    status: PiModelCatalogStatus;
    hasModels: boolean;
    onRetry?: () => void;
}) {
    if (status === "loading") {
        return <Text role="status" size="sm" c="dimmed">{hasModels ? "Refreshing models…" : "Loading models…"}</Text>;
    }
    if (status === "idle") {
        return <Text role="status" size="sm" c="dimmed">Select a session to load models.</Text>;
    }
    if (status === "unsupported") {
        return (
            <Alert color="yellow" title="Model list is not supported" role="alert">
                <Text size="sm">Update the Agent to load and select models.</Text>
            </Alert>
        );
    }
    if (status !== "error") return null;
    // 只展示固定错误说明，避免把供应商配置或底层异常带到页面。
    return (
        <Alert color="red" title="Could not load models" role="alert">
            <Stack gap="xs" align="flex-start">
                <Text size="sm">{hasModels
                    ? "The last loaded list is shown. Retry to check for model updates."
                    : "The Agent could not return the model list. Try again."}</Text>
                {onRetry && <Button size="xs" variant="light" onClick={onRetry}>Retry loading models</Button>}
            </Stack>
        </Alert>
    );
}

function EmptyModelCatalog() {
    return (
        <div className="model-empty-state">
            <Text fw={800}>No models found</Text>
            <Text size="sm" c="dimmed">The Agent returned no available models. Check the model configuration on the Agent.</Text>
        </div>
    );
}

const thinkingLevelOptions = ["off", "minimal", "low", "medium", "high", "xhigh", "max"].map((value) => ({ value, label: value === "xhigh" ? "Extra high" : value[0].toUpperCase() + value.slice(1) }));

function ThinkingLevelSelect({ model, value, onChange }: { model?: ModelInfo; value: PiThinkingLevel; onChange: (value: PiThinkingLevel) => void }) {
  const reasoningDisabled = model?.reasoning === false;
  return (
    <NativeSelect
      aria-label="Thinking level"
      className="thinking-level-select"
      label="Thinking level"
      data={thinkingLevelOptions}
      value={reasoningDisabled ? "off" : value}
      disabled={reasoningDisabled}
      w={150}
      onChange={(event) => onChange(event.currentTarget.value as PiThinkingLevel)}
    />
  );
}

function ModelPickerTitle({ selectedModel, totalModels }: { selectedModel?: ModelInfo; totalModels: number }) {
  return (
    <div className="model-picker-title">
      <Text className="eyebrow" mb={4}>Model routing</Text>
      <Title order={2} size="h3">Choose model</Title>
      <Text size="sm" c="dimmed">
        {selectedModel ? `Current: ${modelLabel(selectedModel)}` : "Select the model used for the next prompt."} · {totalModels} available
      </Text>
    </div>
  );
}

function ProviderButton({ active, count, label, meta, onClick }: { active: boolean; count: number; label: string; meta?: string; onClick: () => void }) {
  return (
    <button type="button" className={active ? "model-provider-button active" : "model-provider-button"} onClick={onClick}>
      <span>
        <span className="model-provider-name">{label}</span>
        {meta && <span className="model-provider-meta">{meta}</span>}
      </span>
      <span className="model-provider-count">{count}</span>
    </button>
  );
}

function ModelRow({ active, current, model, onClick }: { active: boolean; current: boolean; model: ModelInfo; onClick: () => void }) {
  return (
    <button type="button" className={active ? "model-row active" : "model-row"} onClick={onClick}>
      <span className="model-row-main">
        <span className="model-row-title-line">
          <span className="model-row-title">{modelLabel(model)}</span>
          {current && <Badge color="blue" variant="filled">Current</Badge>}
          {model.status && <Badge color="green" variant="light">{model.status}</Badge>}
        </span>
        <span className="model-row-key">{model.key}</span>
        <span className="model-capabilities">
          {model.attachment && <span>attachments</span>}
          {model.reasoning && <span>reasoning</span>}
          {model.toolCall && <span>tools</span>}
          {model.temperature && <span>temperature</span>}
          {formatList(model.inputModalities) !== "unknown" && <span>input {formatList(model.inputModalities)}</span>}
        </span>
      </span>
      <span className="model-metrics" aria-label="Model limits">
        <span><strong>{formatCount(model.context)}</strong><small>context</small></span>
        <span><strong>{formatCount(model.output)}</strong><small>output</small></span>
      </span>
    </button>
  );
}

function groupedProviders(models: ModelInfo[]) {
  const providers = new Map<string, { id: string; name: string; models: ModelInfo[] }>();
  for (const model of models) {
    const provider = providers.get(model.providerID) || { id: model.providerID, name: model.providerName || "", models: [] };
    provider.models.push(model);
    providers.set(model.providerID, provider);
  }
  return Array.from(providers.values())
    .map((provider) => ({ ...provider, models: provider.models.sort((left, right) => modelLabel(left).localeCompare(modelLabel(right))) }))
    .sort((left, right) => (left.name || left.id).localeCompare(right.name || right.id));
}

function filterModels(models: ModelInfo[], query: string, providerID: string) {
  const normalizedQuery = query.trim().toLowerCase();
  return models
    .filter((model) => !providerID || model.providerID === providerID)
    .filter((model) => {
      if (!normalizedQuery) return true;
      return [model.key, model.name, model.modelID, model.providerID, model.providerName].some((value) => (value || "").toLowerCase().includes(normalizedQuery));
    })
    .sort((left, right) => modelLabel(left).localeCompare(modelLabel(right)));
}

function modelLabel(model: ModelInfo) {
  return model.name || model.modelID || model.key;
}

function formatCount(value?: number) {
  if (!value) return "unknown";
  return Intl.NumberFormat("en", { notation: "compact" }).format(value);
}

function formatList(value?: string[]) {
  return value && value.length > 0 ? value.join(", ") : "unknown";
}
