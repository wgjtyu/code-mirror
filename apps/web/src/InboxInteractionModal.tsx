import { useMemo } from "react";
import { Badge, Box, Button, Group, Modal, Stack, Text, Title } from "@mantine/core";
import { IconInbox } from "@tabler/icons-react";
import { InboxSingleInteraction } from "./NavbarInbox";
import { InboxInteraction } from "./inboxPresentation";
import { OpencodeProject, ProjectResource, type PiApprovalDecision } from "./api";
import { PendingPermission, PendingPiApproval, PendingQuestion, SessionProjectInfo } from "./store";
import { ApprovingPermissionAction, PermissionResponse } from "./NavbarInbox";
import type { ApprovingPiApprovalAction } from "./usePiApprovalResponses";
import { interactionBusyKeyMatches } from "./interactionIdentity";

export type InboxInteractionModalProps = {
  interaction: InboxInteraction | null;
  answeringQuestionId: string;
  approvingPermissionAction: ApprovingPermissionAction;
  approvingPiApprovalAction?: ApprovingPiApprovalAction;
  projectResources: ProjectResource[];
  opencodeProjects: OpencodeProject[];
  sessionProjectIndex: Record<string, SessionProjectInfo>;
  sessionTitles?: Record<string, string>;
  pendingQueueCount: number;
  onRespondQuestion: (question: PendingQuestion, answers: string[][]) => void;
  onRejectQuestion: (question: PendingQuestion) => void;
  onRespondPermission: (permission: PendingPermission, response: PermissionResponse) => void;
  onRespondPiApproval?: (approval: PendingPiApproval, decision: PiApprovalDecision) => void;
  onLater: () => void;
  dismissDisabled?: boolean;
};

export function InboxInteractionModal({
  interaction,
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
              {pendingQueueCount > 0 && (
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
          Approve or answer the most recent request, or pick Later to keep it in the Inbox.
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
        />
        <Group justify="flex-end" gap="xs" className="inbox-interaction-modal-actions">
          <Button
            color="blue"
            variant="light"
            size="sm"
            onClick={onLater}
            disabled={dismissDisabled}
            data-testid="inbox-modal-later-button"
            className="inbox-modal-later-button"
          >
            Later
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
