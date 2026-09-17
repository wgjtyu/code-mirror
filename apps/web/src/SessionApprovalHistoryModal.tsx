import { useEffect, useMemo, useState } from "react";
import { ActionIcon, Alert, Badge, Card, Code, Group, Loader, Modal, Pagination, Stack, Text, Tooltip } from "@mantine/core";
import { IconHistory } from "@tabler/icons-react";
import { listPiApprovalHistory, PiApprovalHistoryItem } from "./api";
import type { InboxHistoryItem } from "./store";
import { formatLocalDateTime } from "./timeUtils";

const APPROVAL_HISTORY_PAGE_SIZE = 10;

type ApprovalHistoryItem = Extract<InboxHistoryItem, { kind: "permission" | "pi-approval" }>;

export function SessionApprovalHistoryModal({
  agentHistory = false,
  deviceId,
  history,
  sessionId,
}: {
  agentHistory?: boolean;
  deviceId: string;
  history: InboxHistoryItem[];
  sessionId: string;
}) {
  const [opened, setOpened] = useState(false);
  const [page, setPage] = useState(1);
  const [remoteItems, setRemoteItems] = useState<PiApprovalHistoryItem[]>([]);
  const [remoteTotal, setRemoteTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const approvals = useMemo(() => sessionApprovalHistory(history, deviceId, sessionId), [deviceId, history, sessionId]);
  const total = agentHistory ? remoteTotal : approvals.length;
  const totalPages = Math.max(1, Math.ceil(total / APPROVAL_HISTORY_PAGE_SIZE));
  const visibleApprovals = approvals.slice((page - 1) * APPROVAL_HISTORY_PAGE_SIZE, page * APPROVAL_HISTORY_PAGE_SIZE);

  useEffect(() => {
    if (page > totalPages) setPage(totalPages);
  }, [page, totalPages]);

  useEffect(() => {
    if (!opened || !agentHistory) return;
    const controller = new AbortController();
    setLoading(true);
    setLoadError("");
    listPiApprovalHistory(deviceId, sessionId, (page - 1) * APPROVAL_HISTORY_PAGE_SIZE, APPROVAL_HISTORY_PAGE_SIZE, { signal: controller.signal })
      .then((result) => {
        setRemoteItems(result.items);
        setRemoteTotal(result.total);
      })
      .catch((error: unknown) => {
        if ((error as { name?: string })?.name !== "AbortError") {
          setLoadError(error instanceof Error ? error.message : "Failed to load approval history");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [agentHistory, deviceId, opened, page, sessionId]);

  const empty = !loading && !loadError && total === 0;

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
            setRemoteItems([]);
            setRemoteTotal(0);
            setOpened(true);
          }}
        >
          <IconHistory size={16} stroke={2} />
        </ActionIcon>
      </Tooltip>
      <Modal opened={opened} onClose={() => setOpened(false)} title="Session approval history" centered size="xl">
        {loading ? (
          <Group justify="center" py="xl"><Loader aria-label="Loading approval history" size="sm" /></Group>
        ) : loadError ? (
          <Alert color="red" title="Unable to load approval history">{loadError}</Alert>
        ) : empty ? (
          <div className="empty-state compact">
            <strong>No approval records</strong>
            <span>Tool calls governed by approval for this session will appear here.</span>
          </div>
        ) : (
          <Stack gap="sm">
            <Text c="dimmed" size="xs">Newest requests are shown first. Commands and target paths are stored on the Agent; file contents and tool output are not retained.</Text>
            {agentHistory
              ? remoteItems.map((item) => <AgentApprovalHistoryCard key={item.id} item={item} />)
              : visibleApprovals.map((approval) => <ApprovalHistoryCard key={approval.id} approval={approval} />)}
            {totalPages > 1 && (
              <Group justify="space-between" align="center" mt="xs">
                <Text c="dimmed" size="xs">
                  {(page - 1) * APPROVAL_HISTORY_PAGE_SIZE + 1}–{Math.min(page * APPROVAL_HISTORY_PAGE_SIZE, total)} of {total}
                </Text>
                <Pagination aria-label="Approval history pages" total={totalPages} value={page} onChange={setPage} size="sm" />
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

function AgentApprovalHistoryCard({ item }: { item: PiApprovalHistoryItem }) {
  const scope = item.command || item.path || "";
  return (
    <Card className="permission-card" padding="sm" withBorder>
      <Stack gap="xs">
        <Group justify="space-between" align="flex-start" gap="sm" wrap="nowrap">
          <Group gap="xs">
            <Badge color="gray" variant="filled">Pi {item.tool}</Badge>
            <Badge color={approvalStatusColor(item.status)} variant="light">{approvalStatusLabel(item.status)}</Badge>
            {item.decision && <Badge color={item.decision === "reject" ? "red" : "green"} variant="light">{approvalResponseLabel(item.decision)}</Badge>}
          </Group>
          <Text c="dimmed" size="xs" style={{ whiteSpace: "nowrap" }}>{formatLocalDateTime(Date.parse(item.requestedAt))}</Text>
        </Group>
        <Text size="xs" fw={700}>{item.command ? "Command" : "Target path"}</Text>
        <Code block style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>{scope}</Code>
        <Group gap="md">
          <HistoryField label="Decision source" value={decisionSourceLabel(item.decisionSource)} />
          <HistoryField label="Duration" value={item.durationMs === undefined ? "—" : `${item.durationMs} ms`} />
          <HistoryField label="Request ID" value={item.id} />
        </Group>
        {(item.providerId || item.modelId || item.policy || item.reason || item.reviewerOutcome) && (
          <Stack gap={2}>
            {(item.providerId || item.modelId) && <Text size="xs">Automation: {[item.providerId, item.modelId].filter(Boolean).join(" / ")}</Text>}
            {item.reviewerOutcome && (
              <Text size="xs">
                Reviewer outcome: {item.reviewerOutcome}
                {item.reviewerDurationMs !== undefined && ` · LLM duration: ${formatReviewerDuration(item.reviewerDurationMs)}`}
              </Text>
            )}
            {item.policy && <Text size="xs">Policy: {item.policy}</Text>}
            {item.reason && item.reviewerOutcome === "error"
              ? <Text c="orange" size="xs">Reviewer error: {reviewerErrorLabel(item.reason)}</Text>
              : item.reason && <Text size="xs">Reason: {item.reason}</Text>}
          </Stack>
        )}
        {item.error && <Text c="red" size="xs">Result: <Code>{item.error}</Code></Text>}
        <Text c="dimmed" size="xs">
          Requested {formatHistoryTime(item.requestedAt)}
          {item.decidedAt ? ` · Decided ${formatHistoryTime(item.decidedAt)}` : ""}
          {item.startedAt ? ` · Started ${formatHistoryTime(item.startedAt)}` : ""}
          {item.finishedAt ? ` · Finished ${formatHistoryTime(item.finishedAt)}` : ""}
        </Text>
      </Stack>
    </Card>
  );
}

function HistoryField({ label, value }: { label: string; value: string }) {
  return <Text size="xs"><Text component="span" c="dimmed">{label}: </Text>{value}</Text>;
}

function ApprovalHistoryCard({ approval }: { approval: ApprovalHistoryItem }) {
  const details = approval.kind === "pi-approval"
    ? <Text fw={700} size="sm">Pi {approval.item.tool} request handled</Text>
    : (
      <>
        <Text fw={700} size="sm">{approval.item.title || "opencode permission handled"}</Text>
        {approval.item.pattern && <Text size="xs">Pattern: <Code>{Array.isArray(approval.item.pattern) ? approval.item.pattern.join(", ") : approval.item.pattern}</Code></Text>}
      </>
    );
  return (
    <Card className="permission-card" padding="sm" withBorder>
      <Group justify="space-between" align="flex-start" gap="sm" wrap="nowrap">
        <Stack gap={4}>
          <Group gap="xs">
            <Badge color="gray" variant="filled">{approval.kind === "pi-approval" ? "Pi approval" : "approval"}</Badge>
            <Badge color={approval.response === "reject" ? "red" : "green"} variant="light">{approvalResponseLabel(approval.response)}</Badge>
          </Group>
          {details}
        </Stack>
        <Text c="dimmed" size="xs" style={{ whiteSpace: "nowrap" }}>{formatLocalDateTime(approval.respondedAt)}</Text>
      </Group>
    </Card>
  );
}

function approvalResponseLabel(response: ApprovalHistoryItem["response"] | PiApprovalHistoryItem["decision"]): string {
  if (response === "once") return "Allowed once";
  if (response === "always") return "Always allowed";
  if (response === "session") return "Allowed for session";
  return "Rejected";
}

function approvalStatusLabel(status: PiApprovalHistoryItem["status"]): string {
  return status.replace("_", " ");
}

function approvalStatusColor(status: PiApprovalHistoryItem["status"]): string {
  if (status === "succeeded") return "green";
  if (status === "pending" || status === "running") return "blue";
  if (status === "canceled" || status === "expired") return "orange";
  return "red";
}

export function formatReviewerDuration(durationMs: number): string {
  if (durationMs < 1000) return `${durationMs} ms`;
  return `${(durationMs / 1000).toFixed(2)} s`;
}

export function reviewerErrorLabel(code: string): string {
  const labels: Record<string, string> = {
    reviewer_timed_out: "The configured review timeout elapsed",
    reviewer_canceled: "The review was canceled",
    reviewer_unavailable: "The reviewer runtime was unavailable (legacy)",
    reviewer_failed: "The reviewer failed for an unspecified reason (legacy)",
    reviewer_invalid_response: "The model returned an invalid structured decision",
    reviewer_runtime_unavailable: "The Pi reviewer runtime was not ready",
    reviewer_model_unavailable: "The configured reviewer model was unavailable",
    reviewer_model_conflict: "The reviewer model matched the active conversation model",
    reviewer_auth_failed: "The reviewer provider rejected its credentials",
    reviewer_rate_limited: "The reviewer provider rate-limited the request",
    reviewer_provider_unavailable: "The reviewer provider was temporarily unavailable",
    reviewer_provider_timed_out: "The provider request timed out before the Agent deadline",
    reviewer_network_failed: "The reviewer provider could not be reached",
    reviewer_extension_failed: "A reviewer request-header extension failed",
    reviewer_provider_failed: "The reviewer provider failed for another reason",
    reviewer_capacity_limited: "The Pi sidecar reviewer concurrency limit was reached",
    reviewer_transport_failed: "The Agent could not complete the Pi sidecar request",
  };
  return labels[code] || `Unknown reviewer failure (${code})`;
}

function decisionSourceLabel(source: PiApprovalHistoryItem["decisionSource"]): string {
  if (source === "user") return "User";
  if (source === "session_rule") return "Session authorization";
  if (source === "llm") return "Third-party LLM";
  if (source === "policy") return "Policy";
  return "Awaiting decision";
}

function formatHistoryTime(value: string): string {
  return formatLocalDateTime(Date.parse(value));
}
