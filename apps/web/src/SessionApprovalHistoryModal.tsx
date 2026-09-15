import { useEffect, useMemo, useState } from "react";
import { ActionIcon, Badge, Card, Code, Group, Modal, Pagination, Stack, Text, Tooltip } from "@mantine/core";
import { IconHistory } from "@tabler/icons-react";
import type { InboxHistoryItem } from "./store";
import { formatLocalDateTime } from "./timeUtils";

const APPROVAL_HISTORY_PAGE_SIZE = 10;

type ApprovalHistoryItem = Extract<InboxHistoryItem, { kind: "permission" | "pi-approval" }>;

export function SessionApprovalHistoryModal({
  deviceId,
  history,
  sessionId,
}: {
  deviceId: string;
  history: InboxHistoryItem[];
  sessionId: string;
}) {
  const [opened, setOpened] = useState(false);
  const [page, setPage] = useState(1);
  const approvals = useMemo(() => sessionApprovalHistory(history, deviceId, sessionId), [deviceId, history, sessionId]);
  const totalPages = Math.max(1, Math.ceil(approvals.length / APPROVAL_HISTORY_PAGE_SIZE));
  const visibleApprovals = approvals.slice((page - 1) * APPROVAL_HISTORY_PAGE_SIZE, page * APPROVAL_HISTORY_PAGE_SIZE);

  useEffect(() => {
    if (page > totalPages) setPage(totalPages);
  }, [page, totalPages]);

  return (
    <>
      <Tooltip label="Approval history" openDelay={300} withArrow>
        <ActionIcon
          aria-label="View session approval history"
          color="gray"
          size="sm"
          variant="subtle"
          onClick={() => {
            setPage(1);
            setOpened(true);
          }}
        >
          <IconHistory size={16} stroke={2} />
        </ActionIcon>
      </Tooltip>
      <Modal
        opened={opened}
        onClose={() => setOpened(false)}
        title="Session approval history"
        centered
        size="lg"
      >
        {approvals.length === 0 ? (
          <div className="empty-state compact">
            <strong>No approval records</strong>
            <span>Handled approval requests for this session will appear here.</span>
          </div>
        ) : (
          <Stack gap="sm">
            <Text c="dimmed" size="xs">Newest decisions are shown first.</Text>
            {visibleApprovals.map((approval) => <ApprovalHistoryCard key={approval.id} approval={approval} />)}
            {totalPages > 1 && (
              <Group justify="space-between" align="center" mt="xs">
                <Text c="dimmed" size="xs">
                  {(page - 1) * APPROVAL_HISTORY_PAGE_SIZE + 1}–{Math.min(page * APPROVAL_HISTORY_PAGE_SIZE, approvals.length)} of {approvals.length}
                </Text>
                <Pagination
                  aria-label="Approval history pages"
                  total={totalPages}
                  value={page}
                  onChange={setPage}
                  size="sm"
                />
              </Group>
            )}
          </Stack>
        )}
      </Modal>
    </>
  );
}

export function sessionApprovalHistory(history: InboxHistoryItem[], deviceId: string, sessionId: string): ApprovalHistoryItem[] {
  if (!Array.isArray(history) || !deviceId || !sessionId) return [];
  return history
    .filter((item): item is ApprovalHistoryItem => {
      if (!item?.item || item.item.deviceId !== deviceId) return false;
      if (item.kind === "permission") return item.item.sessionID === sessionId;
      if (item.kind === "pi-approval") return item.item.sessionId === sessionId;
      return false;
    })
    .sort((left, right) => right.respondedAt - left.respondedAt || right.id.localeCompare(left.id));
}

function ApprovalHistoryCard({ approval }: { approval: ApprovalHistoryItem }) {
  const details = approval.kind === "pi-approval"
    ? (
      <Text fw={700} size="sm">Pi {approval.item.tool} request handled</Text>
    )
    : (
      <>
        <Text fw={700} size="sm">{approval.item.title || "opencode permission handled"}</Text>
        {approval.item.pattern && (
          <Text size="xs">Pattern: <Code>{Array.isArray(approval.item.pattern) ? approval.item.pattern.join(", ") : approval.item.pattern}</Code></Text>
        )}
      </>
    );
  return (
    <Card className="permission-card" padding="sm" withBorder>
      <Group justify="space-between" align="flex-start" gap="sm" wrap="nowrap">
        <Stack gap={4}>
          <Group gap="xs">
            <Badge color="gray" variant="filled">{approval.kind === "pi-approval" ? "Pi approval" : "approval"}</Badge>
            <Badge color={approval.response === "reject" ? "red" : "green"} variant="light">
              {approvalResponseLabel(approval.response)}
            </Badge>
          </Group>
          {details}
        </Stack>
        <Text c="dimmed" size="xs" style={{ whiteSpace: "nowrap" }}>
          {formatLocalDateTime(approval.respondedAt)}
        </Text>
      </Group>
    </Card>
  );
}

function approvalResponseLabel(response: ApprovalHistoryItem["response"]): string {
  if (response === "once") return "Allowed once";
  if (response === "always") return "Always allowed";
  if (response === "session") return "Allowed for session";
  return "Rejected";
}
