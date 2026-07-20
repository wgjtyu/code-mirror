import { Badge, Tooltip } from "@mantine/core";
import { ProjectCardStatus } from "./projectCardStatus";

type ProjectStatusBadgeProps = {
  status: ProjectCardStatus;
  mobile?: boolean;
};

export function ProjectStatusBadge({ status, mobile = false }: ProjectStatusBadgeProps) {
  const className = mobile ? "mobile-project-status-badge" : "project-status-badge";
  return (
    <Tooltip label={status.detail} openDelay={300} withArrow>
      <Badge
        className={`${className} ${status.kind === "busy" ? "animate-pulse-unless-reduced" : ""}`}
        color={status.color}
        variant={status.kind === "busy" ? "light" : "filled"}
        size={mobile ? "xs" : "sm"}
        radius="xl"
        aria-label={status.detail}
      >
        {status.label}
      </Badge>
    </Tooltip>
  );
}
