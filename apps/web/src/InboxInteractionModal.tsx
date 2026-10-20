import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Badge, Button, Group, Modal, Stack, Text, Title } from "@mantine/core";
import { IconInbox } from "@tabler/icons-react";
import { InboxSingleInteraction, interactionSessionName, type NavbarInboxContentProps } from "./NavbarInbox";
import { InboxInteraction, InboxHistorySettlement, historyInteraction, historySettlement, inboxInteractionKeyForItem, matchPiApprovalHistory } from "./inboxPresentation";
import { listPiApprovalHistory, PiApprovalHistoryItem, type PiApprovalDecision } from "./api";
import { InboxHistoryItem, PendingPiApproval, SessionProjectInfo } from "./store";
import type { ApprovingPiApprovalAction } from "./usePiApprovalResponses";
import { interactionBusyKeyMatches } from "./interactionIdentity";
import { formatCalendarTime } from "./timeUtils";

export type InboxInteractionModalProps = {
  interaction: InboxInteraction | null;
  mode?: "auto" | "manual";
  approvingPiApprovalAction?: ApprovingPiApprovalAction;
  sessionProjectIndex: Record<string, SessionProjectInfo>;
  sessionTitles?: Record<string, string>;
  pendingQueueCount: number;
  onRespondPiApproval?: (approval: PendingPiApproval, decision: PiApprovalDecision) => void;
  onLater: () => void;
  dismissDisabled?: boolean;
  readOnly?: boolean;
  settled?: InboxHistorySettlement;
  settledNote?: ReactNode;
};

export function InboxInteractionModal({
  interaction,
  mode = "auto",
  approvingPiApprovalAction = null,
  sessionProjectIndex,
  sessionTitles,
  pendingQueueCount,
  onRespondPiApproval,
  onLater,
  dismissDisabled = false,
  readOnly = false,
  settled,
  settledNote,
}: InboxInteractionModalProps) {
  const opened = Boolean(interaction);
  return (
    <Modal opened={opened} onClose={dismissDisabled ? () => undefined : onLater} title="Pi approval" centered closeButtonProps={{ "aria-label": "Close approval" }}>
      <Stack gap="md">
        <Group gap="xs">
          <IconInbox size={18} />
          <Title order={4}>Approval required</Title>
          <Badge color="gray" variant="light">{mode === "auto" ? "Next" : "Selected"}</Badge>
          {pendingQueueCount > 0 && <Badge color="orange" variant="light">{pendingQueueCount} more</Badge>}
        </Group>
        {settled ? (
          <Stack gap={6}>
            <Text fw={700}>{settled.label}</Text>
            {settled.detail ? <Text size="sm">{settled.detail}</Text> : null}
            <Text size="xs" c="dimmed">{formatCalendarTime(settled.respondedAt)}</Text>
            {settledNote}
            <Group justify="flex-end"><Button variant="light" onClick={onLater}>Close</Button></Group>
          </Stack>
        ) : (
          <InboxSingleInteraction
            piApproval={interaction?.item || null}
            approvingPiApprovalAction={approvingPiApprovalAction}
            sessionProjectIndex={sessionProjectIndex}
            sessionTitles={sessionTitles}
            onRespondPiApproval={onRespondPiApproval}
            readOnly={readOnly}
          />
        )}
        {!settled && (
          <Group justify="flex-end">
            <Button variant="subtle" onClick={onLater} disabled={dismissDisabled}>Later</Button>
          </Group>
        )}
      </Stack>
    </Modal>
  );
}

export function InboxManualApprovalDialog({ interaction, inboxProps, onClose }: {
  interaction: InboxInteraction | null;
  inboxProps: NavbarInboxContentProps;
  onClose: () => void;
}) {
  const freshInteraction = useMemo<InboxInteraction | null>(() => {
    if (!interaction) return null;
    const key = inboxInteractionKeyForItem(interaction);
    const item = (inboxProps.piApprovals || []).find(
      (candidate) => inboxInteractionKeyForItem({ kind: "pi-approval", item: candidate }) === key,
    );
    return item ? { kind: "pi-approval", item } : null;
  }, [interaction, inboxProps.piApprovals]);
  const readOnly = freshInteraction && inboxProps.canRespondPiApproval
    ? !inboxProps.canRespondPiApproval(freshInteraction.item)
    : false;
  const busy = Boolean(
    freshInteraction && inboxProps.approvingPiApprovalAction
    && (interactionBusyKeyMatches(inboxProps.approvingPiApprovalAction.interactionKey, "pi-approval", freshInteraction.item)
      || inboxProps.approvingPiApprovalAction.id === freshInteraction.item.id),
  );
  return (
    <InboxInteractionModal
      mode="manual"
      interaction={freshInteraction}
      approvingPiApprovalAction={inboxProps.approvingPiApprovalAction}
      sessionProjectIndex={inboxProps.sessionProjectIndex}
      sessionTitles={inboxProps.sessionTitles}
      pendingQueueCount={0}
      onRespondPiApproval={inboxProps.onRespondPiApproval}
      onLater={onClose}
      dismissDisabled={busy}
      readOnly={readOnly}
    />
  );
}

export function InboxHistoryApprovalDialog({ entry, inboxProps, onClose }: {
  entry: InboxHistoryItem | null;
  inboxProps: NavbarInboxContentProps;
  onClose: () => void;
}) {
  const [piDetail, setPiDetail] = useState<PiApprovalHistoryItem | null>(null);
  const [piDetailState, setPiDetailState] = useState<"idle" | "loading" | "unavailable">("idle");

  useEffect(() => {
    setPiDetail(null);
    if (!entry || entry.kind !== "pi-approval") {
      setPiDetailState("idle");
      return;
    }
    const controller = new AbortController();
    setPiDetailState("loading");
    listPiApprovalHistory(entry.item.deviceId, entry.item.sessionId, 0, 100, { signal: controller.signal })
      .then((history) => {
        if (controller.signal.aborted) return;
        const match = matchPiApprovalHistory(history.items, entry);
        setPiDetail(match);
        setPiDetailState(match ? "idle" : "unavailable");
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted || (error as { name?: string })?.name === "AbortError") return;
        setPiDetailState("unavailable");
      });
    return () => controller.abort();
  }, [entry]);

  const interaction = entry ? historyInteraction(entry) : null;
  const settlement = entry ? historySettlement(entry) : undefined;
  const sessionName = interaction
    ? interactionSessionName(interaction.item.deviceId, interaction.item.sessionId, inboxProps.sessionProjectIndex, inboxProps.sessionTitles)
    : "";
  return (
    <InboxInteractionModal
      mode="manual"
      interaction={interaction}
      approvingPiApprovalAction={null}
      sessionProjectIndex={inboxProps.sessionProjectIndex}
      sessionTitles={inboxProps.sessionTitles}
      pendingQueueCount={0}
      onLater={onClose}
      readOnly
      settled={settlement}
      settledNote={(
        <Stack gap={4}>
          <Text size="sm">{sessionName}</Text>
          {piDetailState === "loading" ? <Text size="xs" c="dimmed">Loading approval detail...</Text> : null}
          {piDetail?.path ? <Text size="xs" className="mono-wrap">{piDetail.path}</Text> : null}
          {piDetail?.command ? <Text size="xs" className="mono-wrap">{piDetail.command}</Text> : null}
        </Stack>
      )}
    />
  );
}
