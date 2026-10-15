import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { ActionIcon, Alert, Badge, Box, Button, Card, Code, Group, Kbd, Popover, ScrollArea, Stack, Text, TextInput } from "@mantine/core";
import { IconChevronRight, IconInbox } from "@tabler/icons-react";
import { isEditableTarget } from "./appHelpers";
import { MessageBundle, logFrontend, OpencodeProject, ProjectResource, type PiApprovalDecision } from "./api";
import { getCachedSessionMessages } from "./messageCacheDb";
import { formattedPartValue, partText, redactMessagePart, truncateText as truncateLongText } from "./messageUtils";
import { formatCalendarTime } from "./timeUtils";
import { getExactSessionProjectInfo, getSessionProjectInfo } from "./pending";
import { sessionKey } from "./sessionKeys";
import { InboxHistoryItem, PendingPermission, PendingPiApproval, PendingQuestion, PendingQuestionInfo, SessionProjectInfo, useWebStore } from "./store";
import type { ApprovingPiApprovalAction } from "./usePiApprovalResponses";
import { interactionBusyKeyMatches, interactionCompositeKeyForItem } from "./interactionIdentity";
import type { InboxInteraction } from "./inboxPresentation";

const INBOX_HISTORY_PAGE_SIZE = 50;

export type PermissionResponse = "once" | "always" | "reject";
export type ApprovingPermissionAction = { id: string; response: PermissionResponse; interactionKey?: string } | null;

const EMPTY_MESSAGES: MessageBundle[] = [];

function permissionResponseLabel(response: PermissionResponse) {
  if (response === "once") return "Allowed once";
  if (response === "always") return "Always allowed";
  return "Rejected";
}

export type NavbarInboxContentProps = {
  count: number;
  questions: PendingQuestion[];
  permissions: PendingPermission[];
  piApprovals?: PendingPiApproval[];
  inboxHistory: InboxHistoryItem[];
  projectResources: readonly ProjectResource[];
  answeringQuestionId: string;
  approvingPermissionAction: ApprovingPermissionAction;
  approvingPiApprovalAction?: ApprovingPiApprovalAction;
  opencodeProjects: readonly OpencodeProject[];
  sessionProjectIndex: Record<string, SessionProjectInfo>;
  sessionTitles?: Record<string, string>;
  onRespondQuestion: (question: PendingQuestion, answers: string[][]) => void;
  onRejectQuestion: (question: PendingQuestion) => void;
  onRespondPermission: (permission: PendingPermission, response: PermissionResponse) => void;
  onRespondPiApproval?: (approval: PendingPiApproval, decision: PiApprovalDecision) => void;
  canRespondPiApproval?: (approval: PendingPiApproval) => boolean;
  // 点击待审批条目时请求上层打开审批弹窗；不传时列表不提供点击入口。
  onOpenInteraction?: (interaction: InboxInteraction) => void;
  // 点击已处理的历史条目时请求上层打开只读明细弹窗。
  onOpenHistory?: (entry: InboxHistoryItem) => void;
};

export function NavbarInboxContent({
  count,
  questions,
  permissions,
  piApprovals = [],
  inboxHistory,
  projectResources,
  answeringQuestionId,
  approvingPermissionAction,
  approvingPiApprovalAction = null,
  opencodeProjects,
  sessionProjectIndex,
  sessionTitles,
  onRespondQuestion,
  onRejectQuestion,
  onRespondPermission,
  onRespondPiApproval,
  canRespondPiApproval,
  onOpenInteraction,
  onOpenHistory,
}: NavbarInboxContentProps) {
  const pendingIds = useMemo(() => new Set([
    ...questions.map((question) => interactionCompositeKeyForItem("question", question)),
    ...permissions.map((permission) => interactionCompositeKeyForItem("permission", permission)),
  ]), [permissions, questions]);
  const visibleHistory = inboxHistory.filter((item) => !pendingIds.has(item.id));
  const hasContent = count > 0 || visibleHistory.length > 0;
  if (!hasContent) {
    return (
      <div className="empty-state compact">
        <strong>No pending interactions</strong>
        <span>Questions and permission requests will appear here.</span>
      </div>
    );
  }
  return (
    <Stack gap="md" className="inbox-content-stack">
      <QuestionInbox
        questions={questions}
        answeringQuestionId={answeringQuestionId}
        sessionProjectIndex={sessionProjectIndex}
        sessionTitles={sessionTitles}
        onRespond={onRespondQuestion}
        onReject={onRejectQuestion}
      />
      <PermissionInbox
        permissions={permissions}
        approvingPermissionAction={approvingPermissionAction}
        opencodeProjects={opencodeProjects}
        projectResources={projectResources}
        sessionProjectIndex={sessionProjectIndex}
        sessionTitles={sessionTitles}
        onRespond={onRespondPermission}
        onOpenInteraction={onOpenInteraction}
      />
      <PiApprovalInbox
        approvals={piApprovals}
        approvingAction={approvingPiApprovalAction}
        projectResources={projectResources}
        opencodeProjects={opencodeProjects}
        sessionProjectIndex={sessionProjectIndex}
        sessionTitles={sessionTitles}
        onRespond={onRespondPiApproval}
        canRespond={canRespondPiApproval}
        onOpenInteraction={onOpenInteraction}
      />
      <InboxHistory history={visibleHistory} opencodeProjects={opencodeProjects} projectResources={projectResources} sessionProjectIndex={sessionProjectIndex} sessionTitles={sessionTitles} onOpenHistory={onOpenHistory} />
    </Stack>
  );
}

export function NavbarInboxPopover(props: NavbarInboxContentProps & { compact?: boolean }) {
  const { count, compact = false, onOpenInteraction, onOpenHistory } = props;
  const [opened, setOpened] = useState(false);
  // 打开审批弹窗前先收起下拉框，避免弹窗与下拉框叠加；待审批条目和历史条目一致处理。
  const contentProps = {
    ...props,
    onOpenInteraction: onOpenInteraction
      ? (interaction: InboxInteraction) => {
          setOpened(false);
          onOpenInteraction(interaction);
        }
      : undefined,
    onOpenHistory: onOpenHistory
      ? (entry: InboxHistoryItem) => {
          setOpened(false);
          onOpenHistory(entry);
        }
      : undefined,
  };
  return (
    <Popover opened={opened} onChange={setOpened} width={420} position="bottom-end" shadow="xl" withArrow>
      <Popover.Target>
        {compact ? (
          <ActionIcon aria-label={`Inbox (${count})`} className={count > 0 ? "navbar-icon-button active" : "navbar-icon-button"} variant={count > 0 ? "filled" : "light"} color={count > 0 ? "orange" : "blue"} size="lg" onClick={() => setOpened((value) => !value)}>
            <IconInbox size={20} stroke={2.2} />
            {count > 0 && <Badge className="navbar-icon-badge" color="orange" size="xs" variant="filled">{count}</Badge>}
          </ActionIcon>
        ) : (
          <Button className={count > 0 ? "navbar-inbox-button active" : "navbar-inbox-button"} variant={count > 0 ? "filled" : "light"} color={count > 0 ? "orange" : "blue"} onClick={() => setOpened((value) => !value)}>
            Inbox({count})
          </Button>
        )}
      </Popover.Target>
      <Popover.Dropdown className="navbar-inbox-dropdown">
        <ScrollArea.Autosize mah={520} type="auto" offsetScrollbars>
          <NavbarInboxContent {...contentProps} />
        </ScrollArea.Autosize>
      </Popover.Dropdown>
    </Popover>
  );
}

export function InboxSingleInteraction({
  question,
  permission,
  piApproval = null,
  answeringQuestionId,
  approvingPermissionAction,
  approvingPiApprovalAction = null,
  projectResources,
  opencodeProjects,
  sessionProjectIndex,
  sessionTitles,
  onRespondQuestion,
  onRejectQuestion,
  onRespondPermission,
  onRespondPiApproval,
  emptyState = "No pending interaction",
  readOnly = false,
}: {
  question: PendingQuestion | null;
  permission: PendingPermission | null;
  piApproval?: PendingPiApproval | null;
  answeringQuestionId: string;
  approvingPermissionAction: ApprovingPermissionAction;
  approvingPiApprovalAction?: ApprovingPiApprovalAction;
  projectResources: readonly ProjectResource[];
  opencodeProjects: readonly OpencodeProject[];
  sessionProjectIndex: Record<string, SessionProjectInfo>;
  sessionTitles?: Record<string, string>;
  onRespondQuestion: (question: PendingQuestion, answers: string[][]) => void;
  onRejectQuestion: (question: PendingQuestion) => void;
  onRespondPermission: (permission: PendingPermission, response: PermissionResponse) => void;
  onRespondPiApproval?: (approval: PendingPiApproval, decision: PiApprovalDecision) => void;
  emptyState?: string;
  readOnly?: boolean;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const submittedRef = useRef(false);
  const projectResourcesByDirectory = useMemo(() => new Map(projectResources.map((project) => [project.directory, project])), [projectResources]);
  const opencodeProjectsByWorktree = useMemo(() => new Map(opencodeProjects.map((project) => [project.worktree, project])), [opencodeProjects]);

  useEffect(() => {
    submittedRef.current = false;
  }, [permission?.deviceId, permission?.id, piApproval?.deviceId, piApproval?.id]);

  useEffect(() => {
    if (!approvingPermissionAction && !approvingPiApprovalAction) submittedRef.current = false;
  }, [approvingPermissionAction, approvingPiApprovalAction]);

  useEffect(() => {
    if ((!permission && !piApproval) || readOnly || approvingPermissionAction || approvingPiApprovalAction) return;

    function handleKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      if (event.repeat) return;
      if (event.isComposing) return;
      if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key !== "1" && event.key !== "2" && event.key !== "3") return;
      if (event.target instanceof Element && isEditableTarget(event.target)) return;
      if (submittedRef.current) return;

      const overlaySelector = "[role='dialog']:not([aria-hidden='true']), [role='menu']:not([aria-hidden='true']), [data-mantine-modal-root]:not([aria-hidden='true'])";
      const overlays = Array.from(document.querySelectorAll(overlaySelector));
      const root = rootRef.current;
      if (overlays.length > 0 && !overlays.every((overlay) => root && overlay.contains(root))) return;

      const response = event.key === "1" ? "once" : event.key === "2" ? (piApproval ? "session" : "always") : "reject";
      submittedRef.current = true;
      event.preventDefault();
      event.stopPropagation();
      if (piApproval) onRespondPiApproval?.(piApproval, response as PiApprovalDecision);
      else if (permission) onRespondPermission(permission, response as PermissionResponse);
    }

    window.addEventListener("keydown", handleKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", handleKeyDown, { capture: true });
  }, [permission, piApproval, readOnly, approvingPermissionAction, approvingPiApprovalAction, onRespondPermission, onRespondPiApproval]);

  if (question) {
    return (
      <Stack ref={rootRef} gap="md" className="inbox-single-interaction">
          <QuestionCard key={`question:${question.deviceId}:${question.id}`} question={question} busy={interactionBusyKeyMatches(answeringQuestionId, "question", question)} sessionName={interactionSessionName(question, sessionProjectIndex, sessionTitles)} onRespond={onRespondQuestion} onReject={onRejectQuestion} readOnly={readOnly} />
      </Stack>
    );
  }
  if (permission) {
    return (
      <Stack ref={rootRef} gap="md" className="inbox-single-interaction">
        <PermissionCard
          busyResponse={interactionBusyKeyMatches(approvingPermissionAction?.interactionKey || approvingPermissionAction?.id, "permission", permission) ? approvingPermissionAction?.response : undefined}
          context={interactionDisplayContext(permission, sessionProjectIndex, projectResourcesByDirectory, opencodeProjectsByWorktree, sessionTitles)}
          permission={permission}
          onRespond={onRespondPermission}
          readOnly={readOnly}
          showShortcuts
        />
      </Stack>
    );
  }
  if (piApproval) {
    return (
      <Stack ref={rootRef} gap="md" className="inbox-single-interaction">
        <PiPermissionCard
          approval={piApproval}
          busyDecision={interactionBusyKeyMatches(approvingPiApprovalAction?.interactionKey || approvingPiApprovalAction?.id, "pi-approval", piApproval) ? approvingPiApprovalAction?.decision : undefined}
          context={interactionDisplayContext(piApproval, sessionProjectIndex, projectResourcesByDirectory, opencodeProjectsByWorktree, sessionTitles)}
          onRespond={onRespondPiApproval}
          readOnly={readOnly}
          showSensitiveDetails
          showShortcuts
        />
      </Stack>
    );
  }
  return (
    <div className="empty-state compact">
      <strong>{emptyState}</strong>
      <span>Once opencode requests input or approval, it will appear here.</span>
    </div>
  );
}

function InboxHistory({ history, opencodeProjects, projectResources, sessionProjectIndex, sessionTitles, onOpenHistory }: { history: InboxHistoryItem[]; opencodeProjects: readonly OpencodeProject[]; projectResources: readonly ProjectResource[]; sessionProjectIndex: Record<string, SessionProjectInfo>; sessionTitles?: Record<string, string>; onOpenHistory?: (entry: InboxHistoryItem) => void }) {
  const [visibleCount, setVisibleCount] = useState(INBOX_HISTORY_PAGE_SIZE);
  const projectResourcesByDirectory = useMemo(() => new Map(projectResources.map((project) => [project.directory, project])), [projectResources]);
  const opencodeProjectsByWorktree = useMemo(() => new Map(opencodeProjects.map((project) => [project.worktree, project])), [opencodeProjects]);
  const visibleHistory = history.slice(0, visibleCount);
  const hasMore = visibleHistory.length < history.length;
  if (history.length === 0) return null;
  return (
    <Stack gap="sm" mb="md">
      <Text size="xs" c="dimmed" fw={800} tt="uppercase">Recent interactions</Text>
      {visibleHistory.map((item) => item.kind === "permission" ? (
        <PermissionHistoryCard
          key={item.id}
          context={interactionDisplayContext(item.item, sessionProjectIndex, projectResourcesByDirectory, opencodeProjectsByWorktree, sessionTitles)}
          item={item}
          onOpen={onOpenHistory ? () => onOpenHistory(item) : undefined}
        />
      ) : item.kind === "pi-approval" ? (
        <PiApprovalHistoryCard key={item.id} item={item} onOpen={onOpenHistory ? () => onOpenHistory(item) : undefined} />
      ) : (
        <QuestionHistoryCard
          key={item.id}
          sessionName={interactionSessionName(item.item, sessionProjectIndex, sessionTitles)}
          item={item}
          onOpen={onOpenHistory ? () => onOpenHistory(item) : undefined}
        />
      ))}
      {hasMore && (
        <Button
          variant="light"
          size="xs"
          onClick={() => setVisibleCount((current) => current + INBOX_HISTORY_PAGE_SIZE)}
          aria-label={`Load ${Math.min(INBOX_HISTORY_PAGE_SIZE, history.length - visibleHistory.length)} more past interactions`}
        >
          Load more ({history.length - visibleHistory.length} remaining)
        </Button>
      )}
    </Stack>
  );
}

function QuestionHistoryCard({ sessionName, item, onOpen }: { sessionName: string; item: Extract<InboxHistoryItem, { kind: "question" }>; onOpen?: () => void }) {
  return (
    <Card
      className={onOpen ? "question-card inbox-history-card--openable" : "question-card"}
      withBorder
      data-openable={onOpen ? "" : undefined}
      onClick={onOpen ? (event) => handleHistoryCardClick(event, onOpen) : undefined}
    >
      <Group justify="space-between" align="flex-start" gap="sm">
        <Box>
          <Group gap="xs" mb={6}>
            <Badge color="gray" variant="filled">question</Badge>
            <Badge color={item.rejected ? "red" : "green"} variant="light">{item.rejected ? "Rejected" : "Answered"}</Badge>
          </Group>
          <Text fw={800}>opencode input handled</Text>
          <Text size="xs" c="dimmed" mt={4}>Session <Code>{sessionName}</Code></Text>
        </Box>
        <Text size="xs" c="dimmed">{formatCalendarTime(item.respondedAt)}</Text>
      </Group>
      <Stack gap="sm" mt="md">
        {item.item.questions.map((question, index) => (
          <Card key={`${item.id}_${index}`} className="question-item" withBorder>
            <Group gap="xs" mb="xs">
              <Badge color="blue" variant="light">{question.header || `Question ${index + 1}`}</Badge>
            </Group>
            <Text fw={700} size="sm">{question.question}</Text>
            <Text size="sm" mt="xs">
              {item.rejected ? "Rejected" : (item.answers?.[index] || []).join(", ") || "No answer recorded"}
            </Text>
          </Card>
        ))}
      </Stack>
      {onOpen && <HistoryDetailsButton onOpen={onOpen} />}
    </Card>
  );
}

function PiApprovalHistoryCard({ item, onOpen }: { item: Extract<InboxHistoryItem, { kind: "pi-approval" }>; onOpen?: () => void }) {
  const approval = item.item;
  return (
    <Card
      className={onOpen ? "permission-card inbox-history-card--openable" : "permission-card"}
      withBorder
      data-openable={onOpen ? "" : undefined}
      onClick={onOpen ? (event) => handleHistoryCardClick(event, onOpen) : undefined}
    >
      <Group justify="space-between" align="flex-start" gap="sm">
        <Box>
          <Group gap="xs" mb={6}>
            <Badge color="gray" variant="filled">Pi approval</Badge>
            <Badge color={item.response === "reject" ? "red" : "green"} variant="light">
              {item.response === "session" ? "Allowed for session" : permissionResponseLabel(item.response)}
            </Badge>
          </Group>
          <Text fw={800}>Pi {approval.tool} request handled</Text>
        </Box>
        <Text size="xs" c="dimmed">{formatCalendarTime(item.respondedAt)}</Text>
      </Group>
      {onOpen && <HistoryDetailsButton onOpen={onOpen} />}
    </Card>
  );
}

function PermissionHistoryCard({ context, item, onOpen }: { context: InteractionDisplayContext; item: Extract<InboxHistoryItem, { kind: "permission" }>; onOpen?: () => void }) {
  const permission = item.item;
  return (
    <Card
      className={onOpen ? "permission-card inbox-history-card--openable" : "permission-card"}
      withBorder
      data-openable={onOpen ? "" : undefined}
      onClick={onOpen ? (event) => handleHistoryCardClick(event, onOpen) : undefined}
    >
      <Group justify="space-between" align="flex-start" gap="sm">
        <Box>
          <Group gap="xs" mb={6}>
            <Badge color="gray" variant="filled">approval</Badge>
            <Badge color={item.response === "reject" ? "red" : "green"} variant="light">{permissionResponseLabel(item.response)}</Badge>
          </Group>
          <Text fw={800}>{permission.title || "opencode permission handled"}</Text>
          <Stack gap={2} mt={4}>
            <Text size="xs" c="dimmed">Project <Code>{context.projectName}</Code></Text>
            <Text size="xs" c="dimmed">Session <Code>{context.sessionName}</Code></Text>
          </Stack>
        </Box>
        <Text size="xs" c="dimmed">{formatCalendarTime(item.respondedAt)}</Text>
      </Group>
      {permission.pattern && (
        <Text size="sm" mt="sm">Pattern: <Code>{Array.isArray(permission.pattern) ? permission.pattern.join(", ") : permission.pattern}</Code></Text>
      )}
      <PermissionRequestSummary permission={permission} />
      {onOpen && <HistoryDetailsButton onOpen={onOpen} />}
    </Card>
  );
}

// 历史卡片整体可点击，但按钮、链接、表单控件和 details 展开区域保留自身交互。
function handleHistoryCardClick(event: MouseEvent<HTMLDivElement>, onOpen: () => void) {
  const target = event.target;
  if (target instanceof Element && target.closest("button, a, input, textarea, select, summary, details, [role='button'], [role='link']")) return;
  onOpen();
}

function HistoryDetailsButton({ onOpen }: { onOpen: () => void }) {
  return (
    <Button
      className="permission-review-button"
      fullWidth
      mt="sm"
      radius="xl"
      size="sm"
      variant="light"
      rightSection={<IconChevronRight size={16} stroke={2.2} aria-hidden="true" />}
      onClick={(event) => {
        event.stopPropagation();
        onOpen();
      }}
    >
      View details
    </Button>
  );
}

function QuestionInbox({
  questions,
  answeringQuestionId,
  sessionProjectIndex,
  sessionTitles,
  onRespond,
  onReject,
}: {
  questions: PendingQuestion[];
  answeringQuestionId: string;
  sessionProjectIndex: Record<string, SessionProjectInfo>;
  sessionTitles?: Record<string, string>;
  onRespond: (question: PendingQuestion, answers: string[][]) => void;
  onReject: (question: PendingQuestion) => void;
}) {
  if (questions.length === 0) return null;

  return (
    <Stack gap="sm" mb="md">
      {questions.map((question) => (
        <QuestionCard
          key={interactionCompositeKeyForItem("question", question)}
          question={question}
          busy={interactionBusyKeyMatches(answeringQuestionId, "question", question)}
          sessionName={interactionSessionName(question, sessionProjectIndex, sessionTitles)}
          onRespond={onRespond}
          onReject={onReject}
        />
      ))}
    </Stack>
  );
}

function QuestionCard({
  question,
  busy,
  sessionName,
  onRespond,
  onReject,
  readOnly = false,
}: {
  question: PendingQuestion;
  busy: boolean;
  sessionName: string;
  onRespond: (question: PendingQuestion, answers: string[][]) => void;
  onReject: (question: PendingQuestion) => void;
  readOnly?: boolean;
}) {
  const [selected, setSelected] = useState<Record<number, string[]>>({});
  const [custom, setCustom] = useState<Record<number, string>>({});
  const answers = question.questions.map((item, index) => {
    const values = selected[index] || [];
    const customValue = item.custom ? (custom[index] || "").trim() : "";
    return customValue ? [...values, customValue] : values;
  });
  const canSubmit = answers.every((answer) => answer.length > 0);

  function toggleOption(item: PendingQuestionInfo, index: number, label: string) {
    setSelected((current) => {
      const values = current[index] || [];
      if (!item.multiple) return { ...current, [index]: [label] };
      return values.includes(label)
        ? { ...current, [index]: values.filter((value) => value !== label) }
        : { ...current, [index]: [...values, label] };
    });
  }

  return (
    <Card className="question-card" withBorder>
      <Group justify="space-between" align="flex-start" gap="sm">
        <Box>
          <Group gap="xs" mb={6}>
            <Badge color="orange" variant="filled">question</Badge>
            <Badge color="blue" variant="light">{question.questions.length} prompt{question.questions.length === 1 ? "" : "s"}</Badge>
          </Group>
          <Text fw={800}>opencode needs input</Text>
          <Text size="xs" c="dimmed" mt={4}>Session <Code>{sessionName}</Code></Text>
        </Box>
        <Text size="xs" c="dimmed">{formatCalendarTime(question.createdAt)}</Text>
      </Group>
      <Stack gap="sm" mt="md">
        {question.questions.map((item, index) => (
          <Card key={`${question.id}_${index}`} className="question-item" withBorder>
            <Group gap="xs" mb="xs">
              <Badge color="blue" variant="light">{item.header || `Question ${index + 1}`}</Badge>
              {item.multiple && <Badge color="cyan" variant="light">multi-select</Badge>}
              {item.custom && <Badge color="gray" variant="light">custom</Badge>}
            </Group>
            <Text fw={700} size="sm">{item.question}</Text>
            <Stack gap={6} mt="sm">
              {item.options.map((option) => {
                const checked = (selected[index] || []).includes(option.label);
                return (
                  <label key={option.label} className={checked ? "question-option active" : "question-option"}>
                    <input
                      type={item.multiple ? "checkbox" : "radio"}
                      checked={checked}
                      onChange={() => toggleOption(item, index, option.label)}
                      disabled={readOnly || busy}
                    />
                    <span>
                      <strong>{option.label}</strong>
                      <small>{option.description}</small>
                    </span>
                  </label>
                );
              })}
            </Stack>
            {item.custom && (
              <TextInput
                mt="sm"
                size="xs"
                label="Custom answer"
                value={custom[index] || ""}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setCustom((current) => ({ ...current, [index]: value }));
                }}
                placeholder="Type your answer"
                disabled={readOnly || busy}
              />
            )}
          </Card>
        ))}
      </Stack>
      <Group gap="xs" mt="md">
        {!readOnly && <Button size="xs" color="green" loading={busy} disabled={!canSubmit} onClick={() => onRespond(question, answers)}>Submit answer</Button>}
        {!readOnly && <Button size="xs" color="red" variant="light" loading={busy} onClick={() => onReject(question)}>Reject</Button>}
      </Group>
    </Card>
  );
}

function PermissionInbox({
  permissions,
  approvingPermissionAction,
  opencodeProjects,
  projectResources,
  sessionProjectIndex,
  sessionTitles,
  onRespond,
  onOpenInteraction,
}: {
  permissions: PendingPermission[];
  approvingPermissionAction: ApprovingPermissionAction;
  opencodeProjects: readonly OpencodeProject[];
  projectResources: readonly ProjectResource[];
  sessionProjectIndex: Record<string, SessionProjectInfo>;
  sessionTitles?: Record<string, string>;
  onRespond: (permission: PendingPermission, response: PermissionResponse) => void;
  onOpenInteraction?: (interaction: InboxInteraction) => void;
}) {
  const projectResourcesByDirectory = useMemo(() => new Map(projectResources.map((project) => [project.directory, project])), [projectResources]);
  const opencodeProjectsByWorktree = useMemo(() => new Map(opencodeProjects.map((project) => [project.worktree, project])), [opencodeProjects]);
  if (permissions.length === 0) return null;

  return (
    <Stack gap="sm" mb="md">
      {permissions.map((permission) => {
        const context = interactionDisplayContext(permission, sessionProjectIndex, projectResourcesByDirectory, opencodeProjectsByWorktree, sessionTitles);
        return (
          <PermissionCard
            key={interactionCompositeKeyForItem("permission", permission)}
            busyResponse={interactionBusyKeyMatches(approvingPermissionAction?.interactionKey || approvingPermissionAction?.id, "permission", permission) ? approvingPermissionAction?.response : undefined}
            context={context}
            permission={permission}
            onRespond={onRespond}
            readOnly
            onOpen={onOpenInteraction ? () => onOpenInteraction({ kind: "permission", item: permission }) : undefined}
          />
        );
      })}
    </Stack>
  );
}

function PiApprovalInbox({
  approvals,
  approvingAction,
  opencodeProjects,
  projectResources,
  sessionProjectIndex,
  sessionTitles,
  onRespond,
  canRespond,
  onOpenInteraction,
}: {
  approvals: PendingPiApproval[];
  approvingAction: ApprovingPiApprovalAction;
  opencodeProjects: readonly OpencodeProject[];
  projectResources: readonly ProjectResource[];
  sessionProjectIndex: Record<string, SessionProjectInfo>;
  sessionTitles?: Record<string, string>;
  onRespond?: (approval: PendingPiApproval, decision: PiApprovalDecision) => void;
  canRespond?: (approval: PendingPiApproval) => boolean;
  onOpenInteraction?: (interaction: InboxInteraction) => void;
}) {
  const projectResourcesByDirectory = useMemo(() => new Map(projectResources.map((project) => [project.directory, project])), [projectResources]);
  const opencodeProjectsByWorktree = useMemo(() => new Map(opencodeProjects.map((project) => [project.worktree, project])), [opencodeProjects]);
  if (approvals.length === 0) return null;
  return (
    <Stack gap="sm" mb="md">
      {approvals.map((approval) => {
        const operable = canRespond ? canRespond(approval) : true;
        return (
          <PiPermissionCard
            key={interactionCompositeKeyForItem("pi-approval", approval)}
            approval={approval}
            busyDecision={interactionBusyKeyMatches(approvingAction?.interactionKey || approvingAction?.id, "pi-approval", approval) ? approvingAction?.decision : undefined}
            context={interactionDisplayContext(approval, sessionProjectIndex, projectResourcesByDirectory, opencodeProjectsByWorktree, sessionTitles)}
            onRespond={onRespond}
            readOnly
            onOpen={onOpenInteraction && operable ? () => onOpenInteraction({ kind: "pi-approval", item: approval }) : undefined}
          />
        );
      })}
    </Stack>
  );
}

type InteractionDisplayContext = {
  projectName: string;
  projectPath: string;
  sessionName: string;
};

function PermissionCard({
  busyResponse,
  context,
  permission,
  onRespond,
  onOpen,
  readOnly = false,
  showShortcuts = false,
}: {
  busyResponse?: PermissionResponse;
  context: InteractionDisplayContext;
  permission: PendingPermission;
  onRespond: (permission: PendingPermission, response: PermissionResponse) => void;
  onOpen?: () => void;
  readOnly?: boolean;
  showShortcuts?: boolean;
}) {
  const toolCall = usePermissionToolCall(permission);
  return (
    <PermissionCardLayout
      busyResponse={busyResponse}
      context={context}
      createdAt={permission.createdAt}
      onRespond={(response) => onRespond(permission, response as PermissionResponse)}
      onOpen={onOpen}
      readOnly={readOnly}
      secondDecision="always"
      secondLabel="Always allow"
      showShortcuts={showShortcuts}
      title={permission.title || "opencode requests permission"}
      type={permission.type}
    >
      {permission.pattern && (
        <Text size="sm" mt="sm">Pattern: <Code>{Array.isArray(permission.pattern) ? permission.pattern.join(", ") : permission.pattern}</Code></Text>
      )}
      <PermissionRequestSummary permission={permission} />
      {toolCall && <PermissionToolCallSummary toolCall={toolCall} />}
      {permission.metadata && Object.keys(permission.metadata).length > 0 && (
        <details className="permission-metadata">
          <summary>Details</summary>
          <Code block>{truncateText(formatJSON(redactMessagePart(permission.metadata)), 4000)}</Code>
        </details>
      )}
    </PermissionCardLayout>
  );
}

type ApprovalDecision = PermissionResponse | PiApprovalDecision;

function PiPermissionCard({ approval, busyDecision, context, onRespond, onOpen, readOnly = false, showSensitiveDetails = false, showShortcuts = false }: {
  approval: PendingPiApproval;
  busyDecision?: PiApprovalDecision;
  context: InteractionDisplayContext;
  onRespond?: (approval: PendingPiApproval, decision: PiApprovalDecision) => void;
  onOpen?: () => void;
  readOnly?: boolean;
  showSensitiveDetails?: boolean;
  showShortcuts?: boolean;
}) {
  return (
    <PermissionCardLayout
      busyResponse={busyDecision}
      context={context}
      createdAt={Date.parse(approval.createdAt)}
      onRespond={(decision) => onRespond?.(approval, decision as PiApprovalDecision)}
      onOpen={onOpen}
      readOnly={readOnly}
      secondDecision="session"
      secondLabel="Allow for session"
      showProjectPath={false}
      showShortcuts={showShortcuts}
      source="Pi"
      title="Pi requests tool approval"
      type={approval.tool}
    >
      {showSensitiveDetails && approval.path && <Text size="sm" mt="sm">Target: <Code>{approval.path}</Code></Text>}
      {showSensitiveDetails && approval.command && (
        <Box mt="sm">
          <Text size="xs" c="dimmed" mb={4}>Command</Text>
          <Code block className="permission-command-code">{approval.command}</Code>
        </Box>
      )}
      {showSensitiveDetails && approval.reviewerFeedback && (
        <Alert color="yellow" mt="sm" title="LLM reviewer requested your decision">
          <Text size="sm" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{approval.reviewerFeedback}</Text>
        </Alert>
      )}
    </PermissionCardLayout>
  );
}

function PermissionCardLayout({ busyResponse, children, context, createdAt, onRespond, onOpen, readOnly, secondDecision, secondLabel, showProjectPath = true, showShortcuts, source, title, type }: {
  busyResponse?: ApprovalDecision;
  children?: ReactNode;
  context: InteractionDisplayContext;
  createdAt: number;
  onRespond: (decision: ApprovalDecision) => void;
  onOpen?: () => void;
  readOnly: boolean;
  secondDecision: "always" | "session";
  secondLabel: string;
  showProjectPath?: boolean;
  showShortcuts: boolean;
  source?: string;
  title: string;
  type?: string;
}) {
  const openable = Boolean(onOpen);
  // 卡片整体可点击，但按钮、链接、表单控件和 details 展开区域保留自己的交互，不再冒泡打开弹窗。
  function handleCardClick(event: MouseEvent<HTMLDivElement>) {
    if (!onOpen) return;
    const target = event.target;
    if (target instanceof Element && target.closest("button, a, input, textarea, select, summary, details, [role='button'], [role='link']")) return;
    onOpen();
  }
  return (
    <Card
      className={openable ? "permission-card permission-card--openable" : "permission-card"}
      withBorder
      data-openable={openable ? "" : undefined}
      onClick={openable ? handleCardClick : undefined}
    >
      <Group justify="space-between" align="flex-start" gap="sm">
        <Box>
          <Group gap="xs" mb={6}>
            <Badge color="orange" variant="filled">approval</Badge>
            {source && <Badge color="gray" variant="light">{source}</Badge>}
            {type && <Badge color="blue" variant="light">{type}</Badge>}
          </Group>
          <Text fw={800}>{title}</Text>
          <Stack gap={2} mt={4}>
            <Text size="xs" c="dimmed">Project <Code>{context.projectName}</Code></Text>
            <Text size="xs" c="dimmed">Session <Code>{context.sessionName}</Code></Text>
            {showProjectPath && context.projectPath && context.projectPath !== context.projectName && (
              <Text size="xs" c="dimmed" title={context.projectPath}>{truncateText(context.projectPath, 88)}</Text>
            )}
          </Stack>
        </Box>
        <Text size="xs" c="dimmed">{formatCalendarTime(createdAt)}</Text>
      </Group>
      {children}
      {!readOnly && (
        <Box className="permission-actions" role="group" aria-label="Permission response">
          <Button className="permission-action permission-action--once" size="sm" radius="xl" color="green" loading={busyResponse === "once"} disabled={Boolean(busyResponse && busyResponse !== "once")} onClick={() => onRespond("once")} aria-keyshortcuts={showShortcuts ? "1" : undefined}>
            <span className="permission-action-label">Allow once</span>
            {showShortcuts && <Kbd className="permission-action-key" aria-hidden="true">1</Kbd>}
          </Button>
          <Button className="permission-action permission-action--always" size="sm" radius="xl" color="blue" variant="light" loading={busyResponse === secondDecision} disabled={Boolean(busyResponse && busyResponse !== secondDecision)} onClick={() => onRespond(secondDecision)} aria-keyshortcuts={showShortcuts ? "2" : undefined}>
            <span className="permission-action-label">{secondLabel}</span>
            {showShortcuts && <Kbd className="permission-action-key" aria-hidden="true">2</Kbd>}
          </Button>
          <Button className="permission-action permission-action--reject" size="sm" radius="xl" color="red" variant="light" loading={busyResponse === "reject"} disabled={Boolean(busyResponse && busyResponse !== "reject")} onClick={() => onRespond("reject")} aria-keyshortcuts={showShortcuts ? "3" : undefined}>
            <span className="permission-action-label">Reject</span>
            {showShortcuts && <Kbd className="permission-action-key" aria-hidden="true">3</Kbd>}
          </Button>
        </Box>
      )}
      {onOpen && (
        <Button
          className="permission-review-button"
          fullWidth
          mt="sm"
          radius="xl"
          size="sm"
          variant="light"
          rightSection={<IconChevronRight size={16} stroke={2.2} aria-hidden="true" />}
          onClick={(event) => {
            event.stopPropagation();
            onOpen();
          }}
        >
          Review request
        </Button>
      )}
    </Card>
  );
}

type PermissionToolCall = {
  input?: unknown;
  output: string;
  status: string;
  title: string;
  tool: string;
};

function usePermissionToolCall(permission: PendingPermission): PermissionToolCall | null {
  const [cachedMessages, setCachedMessages] = useState<MessageBundle[]>([]);
  const key = permission.deviceId && permission.sessionID ? sessionKey(permission.deviceId, permission.sessionID) : "";
  const runtimeMessages = useWebStore((state) => (key ? state.messagesBySessionKey[key] || EMPTY_MESSAGES : EMPTY_MESSAGES));
  const messages = runtimeMessages.length > 0 ? runtimeMessages : cachedMessages;

  useEffect(() => {
    let cancelled = false;
    setCachedMessages([]);
    if (!key || runtimeMessages.length > 0 || !permission.messageID || !permission.callID) return;
    void getCachedSessionMessages(key).then((messages) => {
      if (!cancelled) setCachedMessages(messages);
    });
    return () => { cancelled = true; };
  }, [key, permission.callID, permission.messageID, runtimeMessages.length]);

  if (!permission.messageID || !permission.callID) return null;
  const message = messages.find((message) => message.info?.id === permission.messageID);
  const part = message?.parts?.find((part) => stringPartValue(part.type) === "tool" && toolCallID(part) === permission.callID);
  if (!part) return null;

  const state = isObject(part.state) ? part.state : undefined;
  const input = state?.input ?? part.input;
  const output = formattedPartValue(state?.output ?? part.output ?? part.result ?? partText(part));
  return {
    input,
    output,
    status: stringPartValue(state?.status) || stringPartValue(part.status),
    title: firstStringValue(state?.title, part.title, part.name, part.tool),
    tool: firstStringValue(part.tool, part.name, state?.tool, state?.name, state?.title) || "tool",
  };
}

function PermissionToolCallSummary({ toolCall }: { toolCall: PermissionToolCall }) {
  const input = toolCall.input === undefined ? "" : formatJSON(redactMessagePart(toolCall.input));
  return (
    <Card className="permission-tool-call" mt="sm" withBorder>
      <Group gap="xs" mb={6}>
        <Badge color="violet" variant="light">tool call</Badge>
        <Badge color="blue" variant="light">{toolCall.tool}</Badge>
        {toolCall.status && <Badge color={toolCall.status === "error" ? "red" : "gray"} variant="light">{toolCall.status}</Badge>}
      </Group>
      {toolCall.title && <Text size="sm" fw={700}>{toolCall.title}</Text>}
      {input && (
        <details className="permission-metadata">
          <summary>Tool input</summary>
          <Code block>{truncateLongText(input, 2000)}</Code>
        </details>
      )}
      {toolCall.output && (
        <details className="permission-metadata">
          <summary>Tool output</summary>
          <Code block>{truncateLongText(toolCall.output, 1600)}</Code>
        </details>
      )}
    </Card>
  );
}

function toolCallID(part: MessageBundle["parts"][number]) {
  const state = isObject(part.state) ? part.state : undefined;
  const input = isObject(state?.input) ? state.input : undefined;
  return stringPartValue(part.callID)
    || stringPartValue(part.callId)
    || stringPartValue(part.call_id)
    || stringPartValue(state?.callID)
    || stringPartValue(state?.callId)
    || stringPartValue(input?.callID)
    || stringPartValue(input?.callId);
}

export function interactionSessionName(
  item: PendingPermission | PendingPiApproval | PendingQuestion,
  sessionProjectIndex: Record<string, SessionProjectInfo>,
  sessionTitles?: Record<string, string>,
): string {
  const sessionID = "sessionId" in item ? item.sessionId : item.sessionID;
  const info = getExactSessionProjectInfo(getSessionProjectInfo(sessionProjectIndex, sessionID, item.deviceId), item.deviceId, item.projectPath?.trim());
  const indexedTitle = info?.title?.trim();
  if (indexedTitle) return indexedTitle;
  return sessionTitleFallback(sessionTitles, sessionID, item.deviceId) || shortID(sessionID);
}

function sessionTitleFallback(sessionTitles: Record<string, string> | undefined, sessionID: string, deviceId: string): string {
  if (!sessionTitles) return "";
  const scopedTitle = deviceId ? sessionTitles[sessionKey(deviceId, sessionID)]?.trim() : "";
  if (scopedTitle) return scopedTitle;
  return sessionTitles[sessionID]?.trim() || "";
}

function interactionDisplayContext(
  item: PendingPermission | PendingPiApproval | PendingQuestion,
  sessionProjectIndex: Record<string, SessionProjectInfo>,
  projectResourcesByDirectory: Map<string, ProjectResource>,
  opencodeProjectsByWorktree: Map<string, OpencodeProject>,
  sessionTitles?: Record<string, string>,
): InteractionDisplayContext {
  const sessionID = "sessionId" in item ? item.sessionId : item.sessionID;
  const deviceInfo = getExactSessionProjectInfo(getSessionProjectInfo(sessionProjectIndex, sessionID, item.deviceId), item.deviceId, item.projectPath);
  const projectPath = item.projectPath || deviceInfo?.projectPath || "";
  const resource = projectPath ? projectResourcesByDirectory.get(projectPath) : undefined;
  const opencodeProject = projectPath ? opencodeProjectsByWorktree.get(projectPath) : undefined;
  const projectName = resource?.title?.trim() || basename(opencodeProject?.worktree || projectPath) || "Unknown project";
  const sessionName = interactionSessionName(item, sessionProjectIndex, sessionTitles);
  return { projectName, projectPath, sessionName };
}

function PermissionRequestSummary({ permission }: { permission: PendingPermission }) {
  const summary = permissionSummary(permission);
  useEffect(() => {
    if (summary.hasContent) return;
    const metadata = permission.metadata || {};
    void logFrontend("warn", "permission summary empty", {
      permissionID: permission.id,
      sessionID: permission.sessionID,
      type: permission.type,
      title: permission.title,
      hasPattern: Boolean(permission.pattern && (Array.isArray(permission.pattern) ? permission.pattern.length > 0 : permission.pattern)),
      metadataKeys: Object.keys(metadata),
      hasInput: isObject(metadata.input) || isObject(metadata.params) || isObject(metadata.arguments) || isObject(metadata.call),
      hasCommand: Boolean(stringPartValue(metadata.command) || stringPartValue(metadata.cmd)),
      reason: "permission summary empty",
    });
  }, [permission.id, permission.metadata, permission.pattern, permission.sessionID, permission.title, permission.type, summary.hasContent]);
  if (!summary.hasContent) return null;

  return (
    <Stack gap={6} mt="sm">
      {(summary.tool || summary.action) && (
        <Group gap="xs">
          {summary.tool && <Badge color="blue" variant="light">tool: {summary.tool}</Badge>}
          {summary.action && <Badge color="cyan" variant="light">action: {summary.action}</Badge>}
        </Group>
      )}
      {summary.description && <Text size="sm">{summary.description}</Text>}
      {summary.path && <Text size="sm">Target: <Code>{summary.path}</Code></Text>}
      {summary.command && (
        <Box>
          <Text size="xs" c="dimmed" mb={4}>Command</Text>
          <Code block className="permission-command-code">{truncateText(summary.command, 1600)}</Code>
        </Box>
      )}
      {summary.input && (
        <details className="permission-metadata">
          <summary>Request input</summary>
          <Code block>{truncateText(formatJSON(redactMessagePart(summary.input)), 3000)}</Code>
        </details>
      )}
    </Stack>
  );
}

function permissionSummary(permission: PendingPermission) {
  const metadata = permission.metadata || {};
  const input = firstObjectValue(metadata.input, metadata.params, metadata.arguments, metadata.arg, metadata.call);
  const tool = firstStringValue(metadata.tool, metadata.toolName, metadata.name, input?.tool, input?.toolName);
  const action = firstStringValue(metadata.action, metadata.type, input?.action, input?.type);
  const description = firstStringValue(metadata.description, metadata.summary, metadata.message, input?.description, input?.summary, input?.message);
  const command = firstStringValue(metadata.command, input?.command, metadata.cmd, input?.cmd);
  const path = firstStringValue(
    metadata.path,
    metadata.filePath,
    metadata.filename,
    metadata.url,
    input?.path,
    input?.filePath,
    input?.filename,
    input?.url,
  );
  const compactInput = input && Object.keys(input).length > 0 ? input : undefined;

  return {
    tool,
    action,
    description,
    command,
    path,
    input: compactInput,
    hasContent: Boolean(tool || action || description || command || path || compactInput),
  };
}

function firstStringValue(...values: unknown[]) {
  for (const value of values) {
    const text = stringPartValue(value).trim();
    if (text) return text;
  }
  return "";
}

function firstObjectValue(...values: unknown[]) {
  for (const value of values) {
    if (isObject(value)) return value;
  }
  return undefined;
}

function formatJSON(value: unknown) {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function truncateText(value: string, limit: number) {
  if (value.length <= limit) return value;
  return `${value.slice(0, limit)}...`;
}

function basename(path: string) {
  return path.split(/[\\/]/).filter(Boolean).at(-1) || path;
}

function shortID(value: string) {
  if (!value) return "";
  return value.length <= 12 ? value : `${value.slice(0, 8)}...${value.slice(-4)}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function stringPartValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}
