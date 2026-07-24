import { Badge, Box, Code, Group, Stack, Text } from "@mantine/core";
import { useParams } from "react-router";
import { StandalonePage } from "./StandalonePage";
import { useWebStore } from "./store";
import { collectSessionMessages, extractToolDetail, findMessagePart, formatToolInput } from "./messagePartLookup";
import { truncateText } from "./messageUtils";
import { useConsoleContext } from "./ConsoleContext";
import { MessageBlobViewer } from "./MessageBlobViewer";

export function ToolDetailPage() {
  const { deviceId = "", sessionId = "", messageId = "", partId = "" } = useParams();
  const activeDirectory = useConsoleContext().activeDirectory;
  const storeDeviceId = useWebStore((s) => s.selectedDeviceId);
  const selectedSessionId = useWebStore((s) => s.selectedSessionId);
  const currentMessages = useWebStore((s) => s.messages);
  const messagesBySessionKey = useWebStore((s) => s.messagesBySessionKey);
  const sessionProjectPath = useWebStore((s) => s.sessionProjectIndex[sessionId]?.projectPath || "");
  const selectedDeviceId = deviceId || storeDeviceId;

  const messages = collectSessionMessages(messagesBySessionKey, currentMessages, selectedSessionId, selectedDeviceId, sessionId);
  const found = findMessagePart(messages, messageId, partId);
  const detail = found ? extractToolDetail(found.part) : null;

  if (!detail) {
    return (
      <StandalonePage title="Tool details">
        <Box className="empty-state">
          <strong>Tool details not available</strong>
          <span>The referenced tool call could not be loaded. It may have expired or been cleared from memory.</span>
        </Box>
      </StandalonePage>
    );
  }

  const failed = detail.status === "failed" || detail.status === "error";
  const hasInput = Object.keys(detail.input).length > 0;
  const projectPath = sessionProjectPath || activeDirectory;

  return (
    <StandalonePage title={detail.title}>
      <Stack gap="sm">
        <Group gap="xs">
          <Badge color="gray" variant="light">{detail.tool}</Badge>
          <Badge color={failed ? "red" : "green"} variant="light">{detail.status}</Badge>
        </Group>
        {detail.output && (
          <Box>
            <Text fw={700} size="sm" mb={6}>Output</Text>
            <Code block>{truncateText(detail.output, 12000)}</Code>
          </Box>
        )}
        {hasInput && (
          <Box>
            <Text fw={700} size="sm" mb={6}>Input</Text>
            <Code block>{truncateText(formatToolInput(detail.input), 12000)}</Code>
          </Box>
        )}
        <MessageBlobViewer metadata={detail.blobSource} location={{ deviceId: selectedDeviceId, projectPath, sessionId, messageId, partId }} rootLabel="" />
      </Stack>
    </StandalonePage>
  );
}
