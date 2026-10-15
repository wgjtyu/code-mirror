import { useMemo } from "react";
import { Badge, Box, Button, Group, Modal, Stack, Text, Title } from "@mantine/core";
import { IconInbox } from "@tabler/icons-react";
import { InboxSingleInteraction, type NavbarInboxContentProps } from "./NavbarInbox";
import { InboxInteraction, inboxInteractionKeyForItem } from "./inboxPresentation";
import { OpencodeProject, ProjectResource, type PiApprovalDecision } from "./api";
import { PendingPermission, PendingPiApproval, PendingQuestion, SessionProjectInfo } from "./store";
import { ApprovingPermissionAction, PermissionResponse } from "./NavbarInbox";
import type { ApprovingPiApprovalAction } from "./usePiApprovalResponses";
import { interactionBusyKeyMatches } from "./interactionIdentity";

export type InboxInteractionModalProps = {
  interaction: InboxInteraction | null;
  /** auto：自动弹出（队列推进）；manual：用户从 Inbox 列表点击打开。 */
  mode?: "auto" | "manual";
  answeringQuestionId: string;
  approvingPermissionAction: ApprovingPermissionAction;
  approvingPiApprovalAction?: ApprovingPiApprovalAction;
  projectResources: readonly ProjectResource[];
  opencodeProjects: readonly OpencodeProject[];
  sessionProjectIndex: Record<string, SessionProjectInfo>;
  sessionTitles?: Record<string, string>;
  pendingQueueCount: number;
  onRespondQuestion: (question: PendingQuestion, answers: string[][]) => void;
  onRejectQuestion: (question: PendingQuestion) => void;
  onRespondPermission: (permission: PendingPermission, response: PermissionResponse) => void;
  onRespondPiApproval?: (approval: PendingPiApproval, decision: PiApprovalDecision) => void;
  onLater: () => void;
  dismissDisabled?: boolean;
  readOnly?: boolean;
};

export function InboxInteractionModal({
  interaction,
  mode = "auto",
  answeringQuestionId,
  approvingPermissionAction,
  approvingPiApprovalAction = null,
  projectResources,
  opencodeProjects,
  sessionProjectIndex,
  sessionTitles,
  pendingQueueCount,
  onRespondQuestion,
  onRejectQuestion,
  onRespondPermission,
  onRespondPiApproval,
  onLater,
  dismissDisabled = false,
  readOnly = false,
}: InboxInteractionModalProps) {
  const question = interaction?.kind === "question" ? interaction.item : null;
  const permission = interaction?.kind === "permission" ? interaction.item : null;
  const piApproval = interaction?.kind === "pi-approval" ? interaction.item : null;
  const title = useMemo(() => {
    if (permission) return permission.title || "opencode requests permission";
    if (piApproval) return "Pi requests tool approval";
    if (question) return question.questions[0]?.header || "opencode needs input";
    return "Inbox";
  }, [permission, piApproval, question]);
  const isManual = mode === "manual";
  const isBusy = Boolean(
    (question && interactionBusyKeyMatches(answeringQuestionId, "question", question)) ||
    (permission && interactionBusyKeyMatches(approvingPermissionAction?.interactionKey || approvingPermissionAction?.id, "permission", permission)) ||
    (piApproval && interactionBusyKeyMatches(approvingPiApprovalAction?.interactionKey || approvingPiApprovalAction?.id, "pi-approval", piApproval)),
  );
  return (
    <Modal
      opened={Boolean(interaction)}
      onClose={dismissDisabled ? () => undefined : onLater}
      withCloseButton
      closeButtonProps={{ "aria-label": "Close inbox interaction" }}
      closeOnClickOutside={!dismissDisabled}
      closeOnEscape={!dismissDisabled}
      size="lg"
      centered
      title={
        <Group gap="xs" align="center" wrap="nowrap">
          <Box className="inbox-modal-icon" aria-hidden="true">
            <IconInbox size={20} stroke={2.2} />
          </Box>
          <Stack gap={2} className="inbox-modal-title-stack">
            <Title order={3} className="inbox-modal-title">{title}</Title>
            <Group gap={6}>
              <Badge color="blue" variant="light">Inbox</Badge>
              {!isManual && pendingQueueCount > 0 && (
                <Badge color="orange" variant="light" data-testid="inbox-modal-queue-badge">
                  {pendingQueueCount} more queued
                </Badge>
              )}
              {isBusy && <Badge color="cyan" variant="light">Working</Badge>}
            </Group>
          </Stack>
        </Group>
      }
      classNames={{ content: "inbox-interaction-modal", title: "inbox-interaction-modal-title" }}
    >
      <Stack gap="md" className="inbox-interaction-modal-body">
        <Text size="sm" c="dimmed">
          {isManual
            ? "Review the request, then approve it, allow it for the session, or reject it."
            : "Approve or answer the most recent request, or pick Later to keep it in the Inbox."}
        </Text>
        <InboxSingleInteraction
          question={question}
          permission={permission}
          piApproval={piApproval}
          answeringQuestionId={answeringQuestionId}
          approvingPermissionAction={approvingPermissionAction}
          approvingPiApprovalAction={approvingPiApprovalAction}
          projectResources={projectResources}
          opencodeProjects={opencodeProjects}
          sessionProjectIndex={sessionProjectIndex}
          sessionTitles={sessionTitles}
          onRespondQuestion={onRespondQuestion}
          onRejectQuestion={onRejectQuestion}
          onRespondPermission={onRespondPermission}
          onRespondPiApproval={onRespondPiApproval}
          readOnly={readOnly}
        />
        <Group justify="flex-end" gap="xs" className="inbox-interaction-modal-actions">
          <Button
            color="blue"
            variant="light"
            size="sm"
            onClick={onLater}
            disabled={dismissDisabled}
            data-testid={isManual ? "inbox-modal-close-button" : "inbox-modal-later-button"}
            className="inbox-modal-later-button"
          >
            {isManual ? "Close" : "Later"}
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

/**
 * 从 Inbox 列表点击条目后显示的审批弹窗。
 * 每次渲染都会按 key 回查仍在 pending 列表里的最新条目；条目被响应或移除后弹窗自动关闭。
 */
export function InboxManualApprovalDialog({ interaction, inboxProps, onClose }: {
  interaction: InboxInteraction | null;
  inboxProps: NavbarInboxContentProps;
  onClose: () => void;
}) {
  const { permissions, piApprovals = [], questions, canRespondPiApproval } = inboxProps;
  const freshInteraction = useMemo<InboxInteraction | null>(() => {
    if (!interaction) return null;
    const key = inboxInteractionKeyForItem(interaction);
    if (interaction.kind === "permission") {
      const item = permissions.find((candidate) => inboxInteractionKeyForItem({ kind: "permission", item: candidate }) === key);
      return item ? { kind: "permission", item } : null;
    }
    if (interaction.kind === "pi-approval") {
      const item = piApprovals.find((candidate) => inboxInteractionKeyForItem({ kind: "pi-approval", item: candidate }) === key);
      return item ? { kind: "pi-approval", item } : null;
    }
    const item = questions.find((candidate) => inboxInteractionKeyForItem({ kind: "question", item: candidate }) === key);
    return item ? { kind: "question", item } : null;
  }, [interaction, permissions, piApprovals, questions]);
  const readOnly = freshInteraction?.kind === "pi-approval" && canRespondPiApproval
    ? !canRespondPiApproval(freshInteraction.item)
    : false;
  const busy = Boolean(
    (freshInteraction?.kind === "question" && interactionBusyKeyMatches(inboxProps.answeringQuestionId, "question", freshInteraction.item)) ||
    (freshInteraction?.kind === "permission" && interactionBusyKeyMatches(inboxProps.approvingPermissionAction?.interactionKey || inboxProps.approvingPermissionAction?.id, "permission", freshInteraction.item)) ||
    (freshInteraction?.kind === "pi-approval" && interactionBusyKeyMatches(inboxProps.approvingPiApprovalAction?.interactionKey || inboxProps.approvingPiApprovalAction?.id, "pi-approval", freshInteraction.item)),
  );
  return (
    <InboxInteractionModal
      mode="manual"
      interaction={freshInteraction}
      answeringQuestionId={inboxProps.answeringQuestionId}
      approvingPermissionAction={inboxProps.approvingPermissionAction}
      approvingPiApprovalAction={inboxProps.approvingPiApprovalAction}
      projectResources={inboxProps.projectResources}
      opencodeProjects={inboxProps.opencodeProjects}
      sessionProjectIndex={inboxProps.sessionProjectIndex}
      sessionTitles={inboxProps.sessionTitles}
      pendingQueueCount={0}
      onRespondQuestion={inboxProps.onRespondQuestion}
      onRejectQuestion={inboxProps.onRejectQuestion}
      onRespondPermission={inboxProps.onRespondPermission}
      onRespondPiApproval={inboxProps.onRespondPiApproval}
      onLater={onClose}
      dismissDisabled={busy}
      readOnly={readOnly}
    />
  );
}
