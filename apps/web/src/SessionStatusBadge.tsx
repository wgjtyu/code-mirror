import { Badge, Tooltip } from "@mantine/core";
import { SessionCardStatus } from "./sessionCardStatus";

export function SessionStatusBadge({ status }: { status: SessionCardStatus }) {
  return (
    <Tooltip label={status.detail} openDelay={300} withArrow>
      <Badge
        className={`session-status-badge ${status.kind === "busy" ? "animate-pulse-unless-reduced" : ""}`}
        color={status.color}
        variant={status.kind === "busy" || status.kind === "idle" ? "light" : "filled"}
        size="xs"
        radius="xl"
        aria-label={status.detail}
      >
        {status.label}
      </Badge>
    </Tooltip>
  );
}
