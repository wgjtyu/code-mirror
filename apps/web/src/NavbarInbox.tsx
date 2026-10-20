import { useMemo, useState, type ReactNode } from "react";
import { ActionIcon, Badge, Button, Card, Group, Popover, ScrollArea, Stack, Text } from "@mantine/core";
import { IconInbox } from "@tabler/icons-react";
import { logFrontend, type PiApprovalDecision } from "./api";
import { formatCalendarTime } from "./timeUtils";
import { getSessionProjectInfo } from "./pending";
import { InboxHistoryItem, PendingPiApproval, SessionProjectInfo } from "./store";
import type { ApprovingPiApprovalAction } from "./usePiApprovalResponses";
import { interactionBusyKeyMatches } from "./interactionIdentity";
import type { InboxInteraction } from "./inboxPresentation";

export type NavbarInboxContentProps = {
  count: number;
  piApprovals?: PendingPiApproval[];
  inboxHistory: InboxHistoryItem[];
  approvingPiApprovalAction?: ApprovingPiApprovalAction;
  sessionProjectIndex: Record<string, SessionProjectInfo>;
  sessionTitles?: Record<string, string>;
  onRespondPiApproval?: (approval: PendingPiApproval, decision: PiApprovalDecision) => void;
  canRespondPiApproval?: (approval: PendingPiApproval) => boolean;
  onOpenInteraction?: (interaction: InboxInteraction) => void;
  onOpenHistory?: (entry: InboxHistoryItem) => void;
};

export function NavbarInboxContent({
  count,
  piApprovals = [],
  inboxHistory,
  approvingPiApprovalAction = null,
  sessionProjectIndex,
  sessionTitles,
  onRespondPiApproval,
  canRespondPiApproval,
  onOpenInteraction,
  onOpenHistory,
}: NavbarInboxContentProps) {
  const pendingIds = useMemo(() => new Set(piApprovals.map((approval) => `pi-approval:${approval.deviceId}:${approval.id}`)), [piApprovals]);
  const visibleHistory = inboxHistory.filter((item) => !pendingIds.has(item.id));
  if (count === 0 && visibleHistory.length === 0) {
    return (
      <div className="empty-state compact">
        <strong>No pending approvals</strong>
        <span>Pi tool approvals will appear here.</span>
      </div>
    );
  }
  return (
    <Stack gap="md" className="inbox-content-stack">
      {piApprovals.length > 0 && (
        <Stack gap="xs">
          <Text fw={700} size="sm">Waiting for you</Text>
          {piApprovals.map((approval) => (
            <PiApprovalCard
              key={`${approval.deviceId}:${approval.id}`}
              approval={approval}
              busyDecision={approvingPiApprovalAction}
              sessionName={interactionSessionName(approval.deviceId, approval.sessionId, sessionProjectIndex, sessionTitles)}
              canRespond={canRespondPiApproval ? canRespondPiApproval(approval) : true}
              onRespond={onRespondPiApproval}
              onOpen={onOpenInteraction ? () => onOpenInteraction({ kind: "pi-approval", item: approval }) : undefined}
            />
          ))}
        </Stack>
      )}
      {visibleHistory.length > 0 && (
        <Stack gap="xs">
          <Text fw={700} size="sm">Recent decisions</Text>
          {visibleHistory.map((entry) => (
            <Card key={entry.id} withBorder className="inbox-history-card" onClick={onOpenHistory ? () => onOpenHistory(entry) : undefined}>
              <Group justify="space-between" gap="xs" wrap="nowrap">
                <Text size="sm" fw={600}>{entry.kind === "pi-approval" ? `Pi ${entry.item.tool} approval` : "Approval"}</Text>
                <Text size="xs" c="dimmed">{formatCalendarTime(entry.respondedAt)}</Text>
              </Group>
              <Text size="xs" c="dimmed">{entry.kind === "pi-approval" ? entry.response : ""}</Text>
            </Card>
          ))}
        </Stack>
      )}
    </Stack>
  );
}

export function NavbarInboxPopover(props: NavbarInboxContentProps & { compact?: boolean }) {
  const { count, compact = false, onOpenInteraction, onOpenHistory } = props;
  const [opened, setOpened] = useState(false);
  const contentProps = {
    ...props,
    onOpenInteraction: onOpenInteraction
      ? (interaction: InboxInteraction) => { setOpened(false); onOpenInteraction(interaction); }
      : undefined,
    onOpenHistory: onOpenHistory
      ? (entry: InboxHistoryItem) => { setOpened(false); onOpenHistory(entry); }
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
  sessionProjectIndex,
  sessionTitles,
  onRespondPiApproval,
  emptyState = "No pending interaction",
  readOnly = false,
}: {
  piApproval?: PendingPiApproval | null;
  approvingPiApprovalAction?: ApprovingPiApprovalAction;
  sessionProjectIndex: Record<string, SessionProjectInfo>;
  sessionTitles?: Record<string, string>;
  onRespondPiApproval?: (approval: PendingPiApproval, decision: PiApprovalDecision) => void;
  emptyState?: string;
  readOnly?: boolean;
}) {
  if (!piApproval) {
    return <div className="empty-state compact"><strong>{emptyState}</strong></div>;
  }
  return (
    <PiApprovalCard
      approval={piApproval}
      busyDecision={approvingPiApprovalAction}
      sessionName={interactionSessionName(piApproval.deviceId, piApproval.sessionId, sessionProjectIndex, sessionTitles)}
      canRespond={!readOnly}
      onRespond={onRespondPiApproval}
    />
  );
}

function PiApprovalCard({
  approval,
  busyDecision,
  sessionName,
  canRespond,
  onRespond,
  onOpen,
}: {
  approval: PendingPiApproval;
  busyDecision: ApprovingPiApprovalAction;
  sessionName: ReactNode;
  canRespond: boolean;
  onRespond?: (approval: PendingPiApproval, decision: PiApprovalDecision) => void;
  onOpen?: () => void;
}) {
  const respond = (decision: PiApprovalDecision) => {
    if (!canRespond || !onRespond) return;
    void logFrontend("info", "pi approval decision submitted", { approvalID: approval.id, decision });
    onRespond(approval, decision);
  };
  const target = approval.path || approval.command || "";
  const busy = Boolean(busyDecision && (busyDecision.id === approval.id || interactionBusyKeyMatches(busyDecision.interactionKey, "pi-approval", approval)));
  return (
    <Card withBorder className="permission-card" onClick={onOpen}>
      <Stack gap={6}>
        <Group justify="space-between" gap="xs" wrap="nowrap">
          <Text fw={700} size="sm">Pi needs approval</Text>
          <Badge color="orange" variant="light">{approval.tool}</Badge>
        </Group>
        <Text size="xs" c="dimmed">{sessionName}</Text>
        {target ? <Text size="sm" className="mono-wrap">{target}</Text> : null}
        <Group gap="xs" justify="flex-end">
          <Button size="xs" variant="light" disabled={!canRespond || busy} onClick={(event) => { event.stopPropagation(); respond("reject"); }}>Reject</Button>
          <Button size="xs" variant="light" disabled={!canRespond || busy} onClick={(event) => { event.stopPropagation(); respond("session"); }}>Allow session</Button>
          <Button size="xs" disabled={!canRespond || busy} onClick={(event) => { event.stopPropagation(); respond("once"); }}>Allow once</Button>
        </Group>
      </Stack>
    </Card>
  );
}

export function interactionSessionName(
  deviceId: string,
  sessionId: string,
  sessionProjectIndex: Record<string, SessionProjectInfo>,
  sessionTitles?: Record<string, string>,
): ReactNode {
  const title = sessionTitles?.[sessionId];
  if (title) return title;
  const info = getSessionProjectInfo(sessionProjectIndex, sessionId, deviceId);
  return info?.projectPath || `Session ${sessionId.slice(0, 12)}`;
}
