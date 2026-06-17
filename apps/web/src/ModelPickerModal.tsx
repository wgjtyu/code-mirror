import { Badge, Button, Card, Group, Modal, ScrollArea, SimpleGrid, Stack, Text, Title } from "@mantine/core";
import { ModelInfo } from "./api";

export function ModelPickerModal({
  disabled,
  models,
  onChange,
  onClose,
  opened,
  selectedModelKey,
}: {
  disabled: boolean;
  models: ModelInfo[];
  onChange: (modelKey: string) => void;
  onClose: () => void;
  opened: boolean;
  selectedModelKey: string;
}) {
  const providers = groupedProviders(models);
  return (
    <Modal opened={opened} onClose={onClose} title="Choose model" size="xl" radius="lg" centered>
      <Stack gap="md">
        {providers.length === 0 && <Text c="dimmed">No model metadata is available for this device yet.</Text>}
        {providers.map((provider) => (
          <Stack key={provider.id} gap="xs">
            <Group justify="space-between" align="baseline">
              <Title order={3} size="h5">{provider.name || provider.id}</Title>
              <Text size="xs" c="dimmed">{provider.models.length} models</Text>
            </Group>
            <ScrollArea.Autosize mah={360} type="auto">
              <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm">
                {provider.models.map((model) => {
                  const active = model.key === selectedModelKey;
                  return (
                    <Card key={model.key} className={active ? "model-card active" : "model-card"} withBorder radius="lg" padding="md">
                      <Stack gap="xs">
                        <Group justify="space-between" align="flex-start" gap="xs">
                          <div>
                            <Text fw={800}>{model.name || model.modelID}</Text>
                            <Text size="xs" c="dimmed">{model.key}</Text>
                          </div>
                          {active && <Badge color="blue">Selected</Badge>}
                        </Group>
                        <Group gap={6} wrap="wrap">
                          {model.status && <Badge variant="light" color="green">{model.status}</Badge>}
                          {model.attachment && <Badge variant="light">attachments</Badge>}
                          {model.reasoning && <Badge variant="light">reasoning</Badge>}
                          {model.toolCall && <Badge variant="light">tools</Badge>}
                          {model.temperature && <Badge variant="light">temperature</Badge>}
                        </Group>
                        <Text size="sm" c="dimmed">Context {formatCount(model.context)} · Output {formatCount(model.output)}</Text>
                        <Text size="xs" c="dimmed">Input: {formatList(model.inputModalities)} · Output: {formatList(model.outputModalities)}</Text>
                        <Button disabled={disabled || active} size="xs" variant={active ? "light" : "filled"} onClick={() => onChange(model.key)}>
                          {active ? "Current model" : "Use this model"}
                        </Button>
                      </Stack>
                    </Card>
                  );
                })}
              </SimpleGrid>
            </ScrollArea.Autosize>
          </Stack>
        ))}
      </Stack>
    </Modal>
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
