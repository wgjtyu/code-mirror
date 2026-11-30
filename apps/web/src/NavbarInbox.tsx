import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { ActionIcon, Alert, Badge, Box, Button, Card, Code, Group, Kbd, PasswordInput, Popover, Radio, ScrollArea, Stack, Text, Textarea, TextInput } from "@mantine/core";
import { IconChevronRight, IconInbox } from "@tabler/icons-react";
import { isEditableTarget } from "./appHelpers";
import { ProjectResource, type PiApprovalDecision } from "./api";
import { sessionBackendLabel } from "./sessionBackend";
import { formatCalendarTime } from "./timeUtils";
import { getExactSessionProjectInfo, getSessionProjectInfo } from "./pending";
import { sessionKey } from "./sessionKeys";
import { InboxHistoryItem, PendingPiApproval, SessionProjectInfo } from "./store";
import type { ApprovingPiApprovalAction } from "./usePiApprovalResponses";
import { interactionBusyKeyMatches, interactionCompositeKeyForItem } from "./interactionIdentity";
import type { InboxInteraction } from "./inboxPresentation";

const INBOX_HISTORY_PAGE_SIZE = 50;
const PI_APPROVAL_NOTE_MAX_BYTES = 1024;

function approvalNoteBytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

export type NavbarInboxContentProps = {
  count: number;
  piApprovals?: PendingPiApproval[];
  inboxHistory: InboxHistoryItem[];
  projectResources?: readonly ProjectResource[];
  approvingPiApprovalAction?: ApprovingPiApprovalAction;
  sessionProjectIndex: Record<string, SessionProjectInfo>;
  sessionTitles?: Record<string, string>;
  onRespondPiApproval?: (approval: PendingPiApproval, decision: PiApprovalDecision, note?: string, answers?: Record<string, string[]>) => void;
  canRespondPiApproval?: (approval: PendingPiApproval) => boolean;
  // 点击待审批条目时请求上层打开审批弹窗；不传时列表不提供点击入口。
  onOpenInteraction?: (interaction: InboxInteraction) => void;
  // 点击已处理的历史条目时请求上层打开只读明细弹窗。
  onOpenHistory?: (entry: InboxHistoryItem) => void;
};

function approvalResponseLabel(response: PiApprovalDecision): string {
    if (response === "once") return "Allowed once";
    if (response === "session") return "Allowed for session";
    return "Rejected";
}

export function NavbarInboxContent({
  count,
  piApprovals = [],
  inboxHistory,
  projectResources = [],
  approvingPiApprovalAction = null,
  sessionProjectIndex,
  sessionTitles,
  onRespondPiApproval,
  canRespondPiApproval,
  onOpenInteraction,
  onOpenHistory,
}: NavbarInboxContentProps) {
  const projectResourcesByDirectory = useMemo(
    () => new Map(projectResources.map((project) => [project.directory, project])),
    [projectResources],
  );
  if (count === 0 && inboxHistory.length === 0) {
    return (
      <div className="empty-state compact">
        <strong>No pending approvals</strong>
        <span>Pi tool approvals will appear here.</span>
      </div>
    );
  }
  return (
    <Stack gap="md" className="inbox-content-stack">
      <PiApprovalInbox
        approvals={piApprovals}
        approvingAction={approvingPiApprovalAction}
        projectResourcesByDirectory={projectResourcesByDirectory}
        sessionProjectIndex={sessionProjectIndex}
        sessionTitles={sessionTitles}
        canRespond={canRespondPiApproval}
        onOpenInteraction={onOpenInteraction}
      />
      <InboxHistory history={inboxHistory} onOpenHistory={onOpenHistory} />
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
  piApproval = null,
  approvingPiApprovalAction = null,
  projectResources = [],
  sessionProjectIndex,
  sessionTitles,
  onRespondPiApproval,
  emptyState = "No pending interaction",
  readOnly = false,
}: {
  piApproval?: PendingPiApproval | null;
  approvingPiApprovalAction?: ApprovingPiApprovalAction;
  projectResources?: readonly ProjectResource[];
  sessionProjectIndex: Record<string, SessionProjectInfo>;
  sessionTitles?: Record<string, string>;
  onRespondPiApproval?: (approval: PendingPiApproval, decision: PiApprovalDecision, note?: string, answers?: Record<string, string[]>) => void;
  emptyState?: string;
  readOnly?: boolean;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const submittedRef = useRef(false);
  const [note, setNote] = useState("");
  const noteError = approvalNoteBytes(note) > PI_APPROVAL_NOTE_MAX_BYTES
    ? `Note must be ${PI_APPROVAL_NOTE_MAX_BYTES} bytes or less.`
    : undefined;
  const projectResourcesByDirectory = useMemo(
    () => new Map(projectResources.map((project) => [project.directory, project])),
    [projectResources],
  );

  useEffect(() => {
    submittedRef.current = false;
    setNote("");
  }, [piApproval?.deviceId, piApproval?.id]);

  useEffect(() => {
    if (!approvingPiApprovalAction) submittedRef.current = false;
  }, [approvingPiApprovalAction]);

  useEffect(() => {
    if (!piApproval || readOnly || approvingPiApprovalAction || piApproval.tool === "question") return;

    // 仅在没有其他浮层遮挡时响应 1/2/3，避免弹窗内快捷键影响背后的页面。
    function handleKeyDown(event: KeyboardEvent) {
      if (!piApproval) return;
      if (event.defaultPrevented) return;
      if (event.repeat) return;
      if (event.isComposing) return;
      if (event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key !== "1" && event.key !== "2" && event.key !== "3") return;
      // Antigravity 只有一次性允许，快捷键 2 不生效（ADR-0165）。
      if (event.key === "2" && piApproval.backend === "agy") return;
      if (event.target instanceof Element && isEditableTarget(event.target)) return;
      if (submittedRef.current || noteError) return;

      const overlaySelector = "[role='dialog']:not([aria-hidden='true']), [role='menu']:not([aria-hidden='true']), [data-mantine-modal-root]:not([aria-hidden='true'])";
      const overlays = Array.from(document.querySelectorAll(overlaySelector));
      const root = rootRef.current;
      if (overlays.length > 0 && !overlays.every((overlay) => root && overlay.contains(root))) return;

      const decision = event.key === "1" ? "once" : event.key === "2" ? "session" : "reject";
      submittedRef.current = true;
      event.preventDefault();
      event.stopPropagation();
      onRespondPiApproval?.(piApproval, decision, note.trim() || undefined);
    }

    window.addEventListener("keydown", handleKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", handleKeyDown, { capture: true });
  }, [piApproval, readOnly, approvingPiApprovalAction, onRespondPiApproval, note, noteError]);

  if (!piApproval) {
    return (
      <div className="empty-state compact">
        <strong>{emptyState}</strong>
        <span>Pi tool approvals will appear here.</span>
      </div>
    );
  }
  return (
    <Stack ref={rootRef} gap="md" className="inbox-single-interaction">
      <PiPermissionCard
        approval={piApproval}
        busyDecision={interactionBusyKeyMatches(approvingPiApprovalAction?.interactionKey || approvingPiApprovalAction?.id, "pi-approval", piApproval) ? approvingPiApprovalAction?.decision : undefined}
        context={interactionDisplayContext(piApproval, sessionProjectIndex, projectResourcesByDirectory, sessionTitles)}
        note={note}
        noteError={noteError}
        onNoteChange={setNote}
        onRespond={onRespondPiApproval}
        readOnly={readOnly}
        showSensitiveDetails
        showShortcuts
      />
    </Stack>
  );
}

function PiApprovalInbox({
  approvals,
  approvingAction,
  projectResourcesByDirectory,
  sessionProjectIndex,
  sessionTitles,
  canRespond,
  onOpenInteraction,
}: {
  approvals: PendingPiApproval[];
  approvingAction: ApprovingPiApprovalAction;
  projectResourcesByDirectory: Map<string, ProjectResource>;
  sessionProjectIndex: Record<string, SessionProjectInfo>;
  sessionTitles?: Record<string, string>;
  canRespond?: (approval: PendingPiApproval) => boolean;
  onOpenInteraction?: (interaction: InboxInteraction) => void;
}) {
  if (approvals.length === 0) return null;
  return (
    <Stack gap="sm" mb="md">
      <Text size="xs" c="dimmed" fw={800} tt="uppercase">Waiting for you</Text>
      {approvals.map((approval) => {
        const operable = canRespond ? canRespond(approval) : true;
        return (
          <PiPermissionCard
            key={interactionCompositeKeyForItem("pi-approval", approval)}
            approval={approval}
            busyDecision={interactionBusyKeyMatches(approvingAction?.interactionKey || approvingAction?.id, "pi-approval", approval) ? approvingAction?.decision : undefined}
            context={interactionDisplayContext(approval, sessionProjectIndex, projectResourcesByDirectory, sessionTitles)}
            readOnly
            onOpen={onOpenInteraction && operable ? () => onOpenInteraction({ kind: "pi-approval", item: approval }) : undefined}
          />
        );
      })}
    </Stack>
  );
}

function InboxHistory({ history, onOpenHistory }: {
  history: InboxHistoryItem[];
  onOpenHistory?: (entry: InboxHistoryItem) => void;
}) {
  const [visibleCount, setVisibleCount] = useState(INBOX_HISTORY_PAGE_SIZE);
  const visibleHistory = history.slice(0, visibleCount);
  const hasMore = visibleHistory.length < history.length;
  if (history.length === 0) return null;
  return (
    <Stack gap="sm" mb="md">
      <Text size="xs" c="dimmed" fw={800} tt="uppercase">Recent interactions</Text>
      {visibleHistory.map((item) => (
        <PiApprovalHistoryCard key={item.id} item={item} onOpen={onOpenHistory ? () => onOpenHistory(item) : undefined} />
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

function PiApprovalHistoryCard({ item, onOpen }: { item: InboxHistoryItem; onOpen?: () => void }) {
  const approval = item.item;
  return (
    <Card
      className={onOpen ? "permission-card inbox-history-card--openable" : "permission-card"}
      withBorder
      data-openable={onOpen ? "" : undefined}
      {...historyCardBehavior(onOpen)}
    >
      <Group justify="space-between" align="flex-start" gap="sm">
        <Box>
          <Group gap="xs" mb={6}>
            <Badge color="gray" variant="filled">Pi approval</Badge>
            <Badge color={item.response === "reject" ? "red" : "green"} variant="light">
              {approvalResponseLabel(item.response)}
            </Badge>
          </Group>
          <Text fw={800}>Pi {approval.tool} request handled</Text>
        </Box>
        <Text size="xs" c="dimmed">{formatCalendarTime(item.respondedAt)}</Text>
      </Group>
    </Card>
  );
}

// 历史卡片整体可点击并支持键盘打开；按钮、链接、表单控件和 details 展开区域保留自身交互。
function historyCardBehavior(onOpen?: () => void): {
  role?: "button";
  tabIndex?: number;
  onClick?: (event: MouseEvent<HTMLDivElement>) => void;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
} {
  if (!onOpen) return {};
  return {
    role: "button",
    tabIndex: 0,
    onClick: (event) => {
      const target = event.target;
      if (target instanceof Element && target.closest("button, a, input, textarea, select, summary, details, [role='link']")) return;
      onOpen();
    },
    onKeyDown: (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      if (event.target !== event.currentTarget) return;
      event.preventDefault();
      onOpen();
    },
  };
}

type InteractionDisplayContext = {
  projectName: string;
  projectPath: string;
  sessionName: string;
};

function PiPermissionCard({ approval, busyDecision, context, note = "", noteError, onNoteChange, onRespond, onOpen, readOnly = false, showSensitiveDetails = false, showShortcuts = false }: {
  approval: PendingPiApproval;
  busyDecision?: PiApprovalDecision;
  context: InteractionDisplayContext;
  note?: string;
  noteError?: string;
  onNoteChange?: (value: string) => void;
  onRespond?: (approval: PendingPiApproval, decision: PiApprovalDecision, note?: string, answers?: Record<string, string[]>) => void;
  onOpen?: () => void;
  readOnly?: boolean;
  showSensitiveDetails?: boolean;
  showShortcuts?: boolean;
}) {
  const isAgy = approval.backend === "agy";
  const sourceLabel = sessionBackendLabel(approval.backend);
  if (approval.tool === "question") {
      return (
          <QuestionInteractionCard
              approval={approval}
              busyDecision={busyDecision}
              context={context}
              onRespond={onRespond}
              onOpen={onOpen}
              readOnly={readOnly}
              showSensitiveDetails={showSensitiveDetails}
              sourceLabel={sourceLabel}
          />
      );
  }
  return (
    <PermissionCardLayout
      busyResponse={busyDecision}
      context={context}
      createdAt={Date.parse(approval.createdAt)}
      note={note}
      noteError={noteError}
      onNoteChange={onNoteChange}
      onRespond={(decision) => onRespond?.(approval, decision as PiApprovalDecision, note.trim() || undefined)}
      onOpen={onOpen}
      readOnly={readOnly}
      secondDecision="session"
      secondLabel="Allow for session"
      showProjectPath={false}
      showSecond={!isAgy}
      showShortcuts={showShortcuts}
      source={sourceLabel}
      title={`${sourceLabel} requests tool approval`}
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

const QUESTION_OTHER_SENTINEL = "__code_mirror_other__";

function QuestionInteractionCard({
    approval,
    busyDecision,
    context,
    onRespond,
    onOpen,
    readOnly,
    showSensitiveDetails,
    sourceLabel,
}: {
    approval: PendingPiApproval;
    busyDecision?: PiApprovalDecision;
    context: InteractionDisplayContext;
    onRespond?: (approval: PendingPiApproval, decision: PiApprovalDecision, note?: string, answers?: Record<string, string[]>) => void;
    onOpen?: () => void;
    readOnly: boolean;
    showSensitiveDetails: boolean;
    sourceLabel: string;
}) {
    const questions = approval.questions || [];
    const [selectedById, setSelectedById] = useState<Record<string, string>>(() => {
        const initial: Record<string, string> = {};
        for (const q of questions) {
            if (q.options && q.options.length > 0) initial[q.id] = q.options[0].label;
        }
        return initial;
    });
    const [customById, setCustomById] = useState<Record<string, string>>({});

    useEffect(() => {
        const next: Record<string, string> = {};
        for (const q of approval.questions || []) {
            if (q.options && q.options.length > 0) next[q.id] = q.options[0].label;
        }
        setSelectedById(next);
        setCustomById({});
    }, [approval.deviceId, approval.id]);

    function submitAnswers() {
        const answers: Record<string, string[]> = {};
        for (const q of questions) {
            const hasOptions = Boolean(q.options && q.options.length > 0);
            const selected = selectedById[q.id] || "";
            const custom = (customById[q.id] || "").trim();
            if (hasOptions && selected && selected !== QUESTION_OTHER_SENTINEL) {
                answers[q.id] = [selected];
            } else if (custom) {
                answers[q.id] = [custom];
            }
        }
        onRespond?.(approval, "once", undefined, answers);
    }

    const openable = Boolean(onOpen);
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
            <div className="permission-card-content">
                <Group justify="space-between" align="flex-start" gap="sm">
                    <Box>
                        <Group gap="xs" mb={6}>
                            <Badge color="violet" variant="filled">question</Badge>
                            <Badge color="gray" variant="light">{sourceLabel}</Badge>
                        </Group>
                        <Text fw={800}>{`${sourceLabel} asks for your input`}</Text>
                        <Stack gap={2} mt={4}>
                            <Text size="xs" c="dimmed">Project <Code>{context.projectName}</Code></Text>
                            <Text size="xs" c="dimmed">Session <Code>{context.sessionName}</Code></Text>
                        </Stack>
                    </Box>
                    <Text size="xs" c="dimmed">{formatCalendarTime(Date.parse(approval.createdAt))}</Text>
                </Group>
                {showSensitiveDetails && (
                    <Stack gap="md" mt="md">
                        {questions.map((q) => {
                            const hasOptions = Boolean(q.options && q.options.length > 0);
                            const selected = selectedById[q.id] || "";
                            const showCustomInput = !hasOptions || (q.isOther && selected === QUESTION_OTHER_SENTINEL);
                            return (
                                <Box key={q.id}>
                                    {q.header && <Text size="xs" fw={700} c="dimmed" tt="uppercase">{q.header}</Text>}
                                    <Text size="sm" fw={600} mt={2}>{q.question}</Text>
                                    {hasOptions && (
                                        <Radio.Group
                                            mt="xs"
                                            value={selected}
                                            onChange={(value) => setSelectedById((prev) => ({ ...prev, [q.id]: value }))}
                                        >
                                            <Stack gap="xs">
                                                {q.options!.map((opt) => (
                                                    <Radio
                                                        key={opt.label}
                                                        value={opt.label}
                                                        label={opt.label}
                                                        description={opt.description}
                                                        disabled={readOnly || Boolean(busyDecision)}
                                                    />
                                                ))}
                                                {q.isOther && (
                                                    <Radio
                                                        value={QUESTION_OTHER_SENTINEL}
                                                        label="Other"
                                                        disabled={readOnly || Boolean(busyDecision)}
                                                    />
                                                )}
                                            </Stack>
                                        </Radio.Group>
                                    )}
                                    {showCustomInput && !readOnly && (
                                        q.isSecret ? (
                                            <PasswordInput
                                                mt="xs"
                                                placeholder="Enter your answer"
                                                value={customById[q.id] || ""}
                                                onChange={(event) => setCustomById((prev) => ({ ...prev, [q.id]: event.currentTarget.value }))}
                                                disabled={Boolean(busyDecision)}
                                            />
                                        ) : (
                                            <TextInput
                                                mt="xs"
                                                placeholder="Enter your answer"
                                                value={customById[q.id] || ""}
                                                onChange={(event) => setCustomById((prev) => ({ ...prev, [q.id]: event.currentTarget.value }))}
                                                disabled={Boolean(busyDecision)}
                                            />
                                        )
                                    )}
                                </Box>
                            );
                        })}
                    </Stack>
                )}
            </div>
            {!readOnly && (
                <Box className="permission-actions" role="group" aria-label="Question response">
                    <Button
                        className="permission-action permission-action--once"
                        size="sm"
                        radius="xl"
                        color="violet"
                        loading={busyDecision === "once"}
                        disabled={Boolean(busyDecision && busyDecision !== "once")}
                        onClick={submitAnswers}
                    >
                        <span className="permission-action-label">Submit answer</span>
                    </Button>
                    <Button
                        className="permission-action permission-action--reject"
                        size="sm"
                        radius="xl"
                        color="red"
                        variant="light"
                        loading={busyDecision === "reject"}
                        disabled={Boolean(busyDecision && busyDecision !== "reject")}
                        onClick={() => onRespond?.(approval, "reject")}
                    >
                        <span className="permission-action-label">Decline</span>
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
                    Answer question
                </Button>
            )}
        </Card>
    );
}

function PermissionCardLayout({ busyResponse, children, context, createdAt, note = "", noteError, onNoteChange, onRespond, onOpen, readOnly, secondDecision, secondLabel, showProjectPath = true, showSecond = true, showShortcuts, source, title, type }: {
  busyResponse?: PiApprovalDecision;
  children?: ReactNode;
  context: InteractionDisplayContext;
  createdAt: number;
  note?: string;
  noteError?: string;
  onNoteChange?: (value: string) => void;
  onRespond: (decision: PiApprovalDecision) => void;
  onOpen?: () => void;
  readOnly: boolean;
  secondDecision: "session";
  secondLabel: string;
  showSecond?: boolean;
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
      <div className="permission-card-content">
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
        {!readOnly && onNoteChange && (
          <Textarea
            mt="sm"
            label="Note for the model (optional)"
            description={`${approvalNoteBytes(note)}/${PI_APPROVAL_NOTE_MAX_BYTES} bytes. Sent with this decision only.`}
            value={note}
            onChange={(event) => onNoteChange(event.currentTarget.value)}
            error={noteError}
            autosize
            minRows={2}
            maxRows={4}
            maxLength={PI_APPROVAL_NOTE_MAX_BYTES}
            disabled={Boolean(busyResponse)}
          />
        )}
      </div>
      {!readOnly && (
        <Box className="permission-actions" role="group" aria-label="Permission response">
          <Button className="permission-action permission-action--once" size="sm" radius="xl" color="green" loading={busyResponse === "once"} disabled={Boolean(noteError) || Boolean(busyResponse && busyResponse !== "once")} onClick={() => onRespond("once")} aria-keyshortcuts={showShortcuts ? "1" : undefined}>
            <span className="permission-action-label">Allow once</span>
            {showShortcuts && <Kbd className="permission-action-key" aria-hidden="true">1</Kbd>}
          </Button>
          {showSecond && (
            <Button className="permission-action permission-action--always" size="sm" radius="xl" color="blue" variant="light" loading={busyResponse === secondDecision} disabled={Boolean(noteError) || Boolean(busyResponse && busyResponse !== secondDecision)} onClick={() => onRespond(secondDecision)} aria-keyshortcuts={showShortcuts ? "2" : undefined}>
              <span className="permission-action-label">{secondLabel}</span>
              {showShortcuts && <Kbd className="permission-action-key" aria-hidden="true">2</Kbd>}
            </Button>
          )}
          <Button className="permission-action permission-action--reject" size="sm" radius="xl" color="red" variant="light" loading={busyResponse === "reject"} disabled={Boolean(noteError) || Boolean(busyResponse && busyResponse !== "reject")} onClick={() => onRespond("reject")} aria-keyshortcuts={showShortcuts ? "3" : undefined}>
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

export function interactionSessionName(
  item: Pick<PendingPiApproval, "deviceId" | "sessionId" | "projectPath">,
  sessionProjectIndex: Record<string, SessionProjectInfo>,
  sessionTitles?: Record<string, string>,
): string {
  const info = getExactSessionProjectInfo(getSessionProjectInfo(sessionProjectIndex, item.sessionId, item.deviceId), item.deviceId, item.projectPath?.trim());
  const indexedTitle = info?.title?.trim();
  if (indexedTitle) return indexedTitle;
  const scopedTitle = sessionTitles?.[sessionKey(item.deviceId, item.sessionId)]?.trim();
  if (scopedTitle) return scopedTitle;
  return sessionTitles?.[item.sessionId]?.trim() || shortID(item.sessionId);
}

function interactionDisplayContext(
  item: PendingPiApproval,
  sessionProjectIndex: Record<string, SessionProjectInfo>,
  projectResourcesByDirectory: Map<string, ProjectResource>,
  sessionTitles?: Record<string, string>,
): InteractionDisplayContext {
  const deviceInfo = getExactSessionProjectInfo(getSessionProjectInfo(sessionProjectIndex, item.sessionId, item.deviceId), item.deviceId, item.projectPath);
  const projectPath = item.projectPath || deviceInfo?.projectPath || "";
  const resource = projectPath ? projectResourcesByDirectory.get(projectPath) : undefined;
  const projectName = resource?.title?.trim() || basename(projectPath) || "Unknown project";
  const sessionName = interactionSessionName(item, sessionProjectIndex, sessionTitles);
  return { projectName, projectPath, sessionName };
}

function basename(path: string) {
  return path.split(/[\\/]/).filter(Boolean).at(-1) || path;
}

function shortID(value: string) {
  if (!value) return "";
  return value.length <= 12 ? value : `${value.slice(0, 8)}...${value.slice(-4)}`;
}

function truncateText(value: string, limit: number) {
  if (value.length <= limit) return value;
  return `${value.slice(0, limit)}...`;
}
