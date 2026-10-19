import { Badge, Tooltip } from "@mantine/core";
import {
  IconAlertTriangle,
  IconCircleCheck,
  IconProgress,
  IconRefresh,
} from "@tabler/icons-react";
import { ProjectCardStatus } from "./projectCardStatus";

type ProjectStatusBadgeProps = {
  status: ProjectCardStatus;
  mobile?: boolean;
};

// 状态图标用静态图形表达语义。不要改回无限动画：常驻动画会让浏览器持续
// 重算样式，实测占主线程约 1%（ADR-0111）。
const STATUS_ICON_SIZE = 12;

function ProjectStatusIcon({ kind }: { kind: ProjectCardStatus["kind"] }) {
  if (kind === "attention") {
    return <IconAlertTriangle size={STATUS_ICON_SIZE} stroke={2.4} />;
  }
  if (kind === "retry") {
    return <IconRefresh size={STATUS_ICON_SIZE} stroke={2.4} />;
  }
  return <IconProgress size={STATUS_ICON_SIZE} stroke={2.4} />;
}

export function ProjectStatusBadge({ status, mobile = false }: ProjectStatusBadgeProps) {
  const className = mobile ? "mobile-project-status-badge" : "project-status-badge";
  return (
    <Tooltip label={status.detail} openDelay={300} withArrow>
      <Badge
        className={className}
        color={status.color}
        variant={status.kind === "busy" ? "light" : "filled"}
        leftSection={<ProjectStatusIcon kind={status.kind} />}
        size={mobile ? "xs" : "sm"}
        radius="xl"
        aria-label={status.detail}
      >
        {status.label}
      </Badge>
    </Tooltip>
  );
}
