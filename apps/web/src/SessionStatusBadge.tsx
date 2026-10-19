import { Badge, Tooltip } from "@mantine/core";
import {
  IconAlertTriangle,
  IconCircleCheck,
  IconProgress,
  IconRefresh,
} from "@tabler/icons-react";
import { SessionCardStatus } from "./sessionCardStatus";

// 与 ProjectStatusBadge 一致：状态用静态图标表达，不跑无限动画（ADR-0111）。
const STATUS_ICON_SIZE = 11;

function SessionStatusIcon({ kind }: { kind: SessionCardStatus["kind"] }) {
  if (kind === "attention") {
    return <IconAlertTriangle size={STATUS_ICON_SIZE} stroke={2.4} />;
  }
  if (kind === "retry") {
    return <IconRefresh size={STATUS_ICON_SIZE} stroke={2.4} />;
  }
  if (kind === "idle") {
    return <IconCircleCheck size={STATUS_ICON_SIZE} stroke={2.4} />;
  }
  return <IconProgress size={STATUS_ICON_SIZE} stroke={2.4} />;
}

export function SessionStatusBadge({ status }: { status: SessionCardStatus }) {
  return (
    <Tooltip label={status.detail} openDelay={300} withArrow>
      <Badge
        className="session-status-badge"
        color={status.color}
        variant={status.kind === "busy" || status.kind === "idle" ? "light" : "filled"}
        leftSection={<SessionStatusIcon kind={status.kind} />}
        size="xs"
        radius="xl"
        aria-label={status.detail}
      >
        {status.label}
      </Badge>
    </Tooltip>
  );
}
