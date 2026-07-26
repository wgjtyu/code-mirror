import { Alert, Box, Card, Loader, Stack, Text, VisuallyHidden } from "@mantine/core";
import { IconCircleDashed, IconRobot, IconX } from "@tabler/icons-react";
import { useParams } from "react-router";
import { StandalonePage } from "./StandalonePage";
import { useConsoleContext } from "./ConsoleContext";
import { useSubAgentMessages } from "./useSubAgentMessages";
import { messageBlocks } from "./messageRendering";
import { shortSessionID } from "./messageUtils";
import { useWebStore } from "./store";

export function SubAgentPage() {
  const { sessionId: parentSessionId = "", subAgentSessionId = "" } = useParams();
  const { registerSubAgentMessageListener, selectedDeviceId, selectedProjectId, activeDirectory } = useConsoleContext();
  const sessions = useWebStore((s) => s.sessions);

  const { messages, loading, error } = useSubAgentMessages({
    active: true,
    deviceId: selectedDeviceId,
    projectPath: activeDirectory,
    sessionId: subAgentSessionId,
    registerSubAgentMessageListener,
  });

  const parentSession = sessions.find((s) => s.id === parentSessionId);
  const title = parentSession?.title ? `Sub-agent · ${parentSession.title}` : "Sub-agent messages";

  const hasMessages = messages.length > 0;
  const isRefreshing = loading && hasMessages;
  const statusLabel = error ? "Error" : isRefreshing ? "Refreshing" : loading ? "Loading" : hasMessages ? "Loaded" : "No messages";
  const statusClass = error ? "status-failed" : (loading || isRefreshing) ? "status-running" : "status-neutral";
  const StatusIcon = error ? IconX : IconCircleDashed;

  return (
    <StandalonePage title={title}>
      <Box className="sub-agent-page-panel">
        <VisuallyHidden role="status" aria-live="polite">
          {loading && !hasMessages && "Loading sub-agent messages"}
          {isRefreshing && "Refreshing sub-agent messages"}
          {error && `Error loading sub-agent messages: ${error}`}
          {!loading && !error && !hasMessages && "No sub-agent messages"}
          {!loading && !error && hasMessages && `${messages.length} sub-agent messages loaded`}
        </VisuallyHidden>

        <Box className="sub-agent-page-header">
          <Box className="sub-agent-eyebrow">
            <span className="sub-agent-eyebrow-icon">
              <IconRobot size={12} stroke={2.4} />
            </span>
            Sub-agent session
          </Box>
          <Box className="sub-agent-page-status-row">
            <span className={`sub-agent-status-dot ${statusClass}`} aria-hidden="true" />
            <StatusIcon
              size={12}
              stroke={2.2}
              style={{ color: error ? "#dc2626" : loading ? "#2563eb" : "#64748b" }}
            />
            <span className={`sub-agent-status-text ${statusClass}`}>{statusLabel}</span>
            {isRefreshing && (
              <span className="sub-agent-refresh-indicator">
                <span className="sub-agent-refresh-dot" aria-hidden="true" />
              </span>
            )}
          </Box>
          <Text className="sub-agent-page-session">
            session {shortSessionID(subAgentSessionId)}
          </Text>
        </Box>

        {loading && !hasMessages && (
          <div className="sub-agent-loading-state">
            <Loader color="blue" size="sm" />
            <Text size="sm" c="dimmed">Loading sub-agent messages...</Text>
          </div>
        )}

        {error && (
          <Alert color="red" title="Failed to load sub-agent messages" variant="light">
            {error}
          </Alert>
        )}

        {!loading && !error && !hasMessages && (
          <div className="sub-agent-empty-state">
            <Text size="sm" c="dimmed">No sub-agent messages loaded.</Text>
          </div>
        )}

        {!error && hasMessages && (
          <Box className="sub-agent-execution-list">
            {messages.map((message) => {
              const blocks = messageBlocks(message, selectedDeviceId, selectedProjectId, activeDirectory, registerSubAgentMessageListener, subAgentSessionId).filter(Boolean);
              if (blocks.length === 0) return null;
              const role = message.info.role || "message";
              return (
                <Box key={message.info.id} className={`sub-agent-message-item role-${role}`}>
                  <span className="sub-agent-message-dot" aria-hidden="true" />
                  <Card className="sub-agent-message-card" withBorder>
                    <Box className="sub-agent-message-role-tag">
                      {role === "assistant" ? "Assistant" : role === "user" ? "User" : "Message"}
                    </Box>
                    <Stack gap="xs">{blocks}</Stack>
                  </Card>
                </Box>
              );
            })}
          </Box>
        )}
      </Box>
    </StandalonePage>
  );
}
