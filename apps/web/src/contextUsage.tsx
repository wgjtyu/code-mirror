import { Loader, RingProgress, Stack, Text, Tooltip, UnstyledButton } from "@mantine/core";
import { ModelLimits, PiContextUsage, Session, TokenUsage } from "./api";
import { tokenTotal } from "./messageUtils";

export type ContextUsage = {
  used: number;
  limit?: number;
  percent?: number;
  tokens?: TokenUsage;
  modelKey?: string;
  modelName?: string;
  cost?: number;
};

export function ContextUsageBadge({
  usage,
  contextWindow,
  unavailableReason,
  onCompact,
  compacting = false,
  compactDisabled = false,
  compactDisabledReason,
}: {
  usage?: ContextUsage | null;
  contextWindow?: number;
  unavailableReason?: string;
  onCompact?: () => void;
  compacting?: boolean;
  compactDisabled?: boolean;
  compactDisabledReason?: string;
}) {
  const color = usage?.percent === undefined ? "blue" : usage.percent >= 90 ? "red" : usage.percent >= 70 ? "orange" : "blue";
  const percent = usage?.percent ?? 0;
  const summary = !usage
    ? contextWindow
      ? `Context window ${formatTokenCount(contextWindow)} tokens${unavailableReason ? `. ${unavailableReason}` : ""}`
      : unavailableReason || "Context usage unavailable"
    : usage.percent === undefined
    ? `${formatTokenCount(usage.used)} tokens`
    : `${formatTokenCount(usage.used)} / ${formatTokenCount(usage.limit || 0)} · ${usage.percent}% used`;
  const compactHint = onCompact
    ? compacting
      ? "Compacting context..."
      : compactDisabled
        ? compactDisabledReason || "Compaction is currently unavailable."
        : "Click to compact context."
    : undefined;
  const ariaLabel = `Context ${usage || contextWindow ? summary : "unavailable"}${compactHint ? `. ${compactHint}` : ""}`;
  const ring = (
    <RingProgress
      size={32}
      thickness={3}
      roundCaps
      sections={[{ value: percent, color }]}
      label={compacting
        ? <Loader color={color} size={12} aria-hidden="true" />
        : !usage ? <Text size="xs" ta="center" aria-hidden="true">{contextWindow ? formatTokenCount(contextWindow) : "?"}</Text> : undefined}
    />
  );
  return (
    <Tooltip
      events={{ hover: true, focus: true, touch: true }}
      withArrow
      multiline
      w={280}
      label={(
        <Stack gap={4}>
          <Text size="xs" fw={800}>Context</Text>
          <Text size="xs">{summary}</Text>
          {usage?.modelKey && <Text size="xs">Model: {usage.modelName || usage.modelKey}</Text>}
          {usage?.tokens && <Text size="xs">Input {formatTokenCount(usage.tokens.input || 0)} · Output {formatTokenCount(usage.tokens.output || 0)} · Reasoning {formatTokenCount(usage.tokens.reasoning || 0)}</Text>}
          {usage?.tokens?.cache && <Text size="xs">Cache read {formatTokenCount(usage.tokens.cache.read || 0)} · write {formatTokenCount(usage.tokens.cache.write || 0)}</Text>}
          {usage?.cost !== undefined && usage.cost > 0 && <Text size="xs">Cost ${usage.cost.toFixed(4)}</Text>}
          {compactHint && <Text size="xs" c="dimmed">{compactHint}</Text>}
        </Stack>
      )}
    >
      <span className="context-usage-trigger">
        {onCompact ? (
          <UnstyledButton
            type="button"
            className={`context-usage-ring${compactDisabled || compacting ? "" : " is-clickable"}`}
            aria-label={ariaLabel}
            aria-busy={compacting || undefined}
            disabled={compactDisabled || compacting}
            onClick={onCompact}
          >
            {ring}
          </UnstyledButton>
        ) : (
          <span className="context-usage-ring" tabIndex={0} aria-label={ariaLabel}>{ring}</span>
        )}
      </span>
    </Tooltip>
  );
}

// contextUsageFromPi 把 Pi 的上下文用量映射成徽标模型。tokens 未知时返回 null，
// 调用方只展示上下文窗口。
export function contextUsageFromPi(usage: PiContextUsage): ContextUsage | null {
  if (usage.tokens === null) return null;
  return {
    used: usage.tokens,
    limit: usage.contextWindow,
    percent: usage.contextWindow > 0 ? Math.round((usage.tokens / usage.contextWindow) * 100) : undefined,
  };
}

export function contextUsage(session: Session | undefined, modelLimits: ModelLimits): ContextUsage | null {
  if (!session) return null;
  const tokens = session.tokens;
  const used = tokenTotal(tokens);
  if (!used) return null;
  const modelKey = session.model?.providerID && session.model?.id ? `${session.model.providerID}/${session.model.id}` : undefined;
  const modelLimit = modelKey ? modelLimits[modelKey] : undefined;
  const limit = modelLimit?.context;
  const percent = limit && limit > 0 ? Math.round((used / limit) * 100) : undefined;
  return {
    used,
    limit,
    percent,
    tokens,
    modelKey,
    modelName: modelLimit?.name,
    cost: session.cost,
  };
}

export function formatTokenCount(value: number) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 1 : 2)}M`;
  if (value >= 10_000) return `${Math.round(value / 1000)}K`;
  return value.toLocaleString();
}

