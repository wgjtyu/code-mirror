import { useEffect, useRef } from "react";
import { Alert, Badge, Box, Card, Group, Loader, Stack, Text } from "@mantine/core";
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

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const handleScroll = () => {
      stickToBottomRef.current = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 80;
    };
    viewport.addEventListener("scroll", handleScroll, { passive: true });
    return () => viewport.removeEventListener("scroll", handleScroll);
  }, []);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !stickToBottomRef.current) return;
    viewport.scrollTop = viewport.scrollHeight;
  }, [messages]);

  const parentSession = sessions.find((s) => s.id === parentSessionId);
  const title = parentSession?.title ? `Sub-agent · ${parentSession.title}` : "Sub-agent messages";

  return (
    <StandalonePage title={title}>
      <Stack gap="sm">
        <Group justify="space-between" gap="xs">
          <Text size="xs" c="dimmed">Sub-agent session {shortSessionID(subAgentSessionId)}</Text>
          {loading && <Badge color="blue" variant="light">loading</Badge>}
        </Group>
        {loading && messages.length === 0 && (
          <div className="empty-state">
            <Loader color="blue" size="sm" />
            <Text size="sm" c="dimmed">Loading sub-agent messages...</Text>
          </div>
        )}
        {error && <Alert color="red" title="Failed to load sub-agent messages">{error}</Alert>}
        {!loading && !error && messages.length === 0 && <Text size="sm" c="dimmed">No sub-agent messages loaded.</Text>}
        {!error && messages.length > 0 && (
          <Box ref={viewportRef} className="sub-agent-page-viewport">
            <Stack gap="sm">
              {messages.map((message) => {
                const blocks = messageBlocks(message, selectedDeviceId, selectedProjectId, activeDirectory, registerSubAgentMessageListener, subAgentSessionId).filter(Boolean);
                if (blocks.length === 0) return null;
                return (
                  <Card key={message.info.id} className={`message-card role-${message.info.role || "message"}`} withBorder>
                    <Badge className="message-role-badge" color={message.info.role === "assistant" ? "blue" : "cyan"} mb="xs" variant="light">{message.info.role || "message"}</Badge>
                    <Stack gap="xs">{blocks}</Stack>
                  </Card>
                );
              })}
            </Stack>
          </Box>
        )}
      </Stack>
    </StandalonePage>
  );
}
